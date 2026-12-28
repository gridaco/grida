import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, protocol, type BrowserWindow } from "electron";
import { bundledModelCatalogue } from "@grida/ai/catalogue";
import { NATIVE_WORKSPACE_CHAT_ARGUMENT } from "../src/bridge/contract";
import {
  BUNDLED_RENDERER_BASE_URL,
  BUNDLED_RENDERER_SCHEME,
  bundledRendererSession,
  installBundledRenderer,
} from "../src/main/bundled-renderer";
import { ChatStartupTiming } from "../src/main/chat-startup-timing";
import { DesktopPersonalization } from "../src/main/desktop-personalization";
import { DesktopPreferences } from "../src/main/desktop-preferences";
import { registerIpcHandlers } from "../src/main/ipc-handlers";
import { NativeChatSelections } from "../src/main/native-chat-selections";
import { NativeChatStore } from "../src/main/native-chat-store";
import { createDesktopChatCatalog } from "../src/main/native-desktop-chat-catalog";
import { NativeWorkspaceAgents } from "../src/main/native-workspace-agents";
import { NativeWorkspaceCatalog } from "../src/main/native-workspace-catalog";
import { servicesSidecarClient } from "../src/main/services-sidecar-client";
import { configureServicesSidecar } from "../src/main/services-sidecar-supervisor";
import { VoiceService } from "../src/main/voice";
import { create_desktop_window, workspaceWindowPath } from "../src/window";
import type { NativeAgentChatLaunch } from "../src/main/native-agent-chat";
import {
  measureFirstChatMessage,
  measureChatSwitch,
  type FixtureChat,
} from "./benchmark-chat-renderer";
import configureHiddenElectron from "./hidden-electron.cjs";

configureHiddenElectron(app);

const args = new Map(
  process.argv.slice(2).map((argument) => {
    const separator = argument.indexOf("=");
    return [argument.slice(0, separator), argument.slice(separator + 1)];
  })
);

function requiredPath(name: string): string {
  const value = args.get(`--${name}`);
  assert(value && path.isAbsolute(value), `--${name} must be an absolute path`);
  return value;
}

const bundle = requiredPath("renderer");
const resourcesPath = requiredPath("resources");
const output = requiredPath("output");
assert.equal(
  requiredPath("preload"),
  path.join(__dirname, "preload.js"),
  "Stage the bundled preload beside the benchmark entry"
);
const iterations = Number(args.get("--iterations") ?? "2");
assert(Number.isInteger(iterations) && iterations >= 1 && iterations <= 20);
const turns = Number(args.get("--turns") ?? "24");
assert(Number.isInteger(turns) && turns >= 1 && turns <= 24);
const view = args.get("--view") ?? "popup";
assert(
  [
    "popup",
    "workspace",
    "remembered-workspace",
    "workspace-switch",
    "home-workspace",
  ].includes(view)
);
const popup = view === "popup";
const viaHome = view === "home-workspace";
const remembered = view === "remembered-workspace" || viaHome;
const switching = view === "workspace-switch";
const holdAttach = args.get("--hold-attach") === "1";
assert(
  !holdAttach || switching,
  "--hold-attach requires --view workspace-switch"
);
const model = "benchmark-fixture";
const endpoint = "https://provider.fixture.invalid/v1";
const reply =
  "Offline benchmark reply. " + "A short synthetic answer. ".repeat(19);
const epoch = () => performance.timeOrigin + performance.now();
const timingFile = process.env.GRIDA_CHAT_STARTUP_TIMING_FILE;
assert(
  timingFile && path.isAbsolute(timingFile),
  "Set GRIDA_CHAT_STARTUP_TIMING_FILE"
);

type Timing = { stage: string; at_ms: number; ms: number };

async function readTimings(start: number, end: number): Promise<Timing[]> {
  const raw = await readFile(timingFile!, "utf8");
  return raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Timing)
    .filter((entry) => entry.at_ms >= start && entry.at_ms <= end);
}

async function waitForAttachedTranscript(startedAt: number): Promise<Timing[]> {
  const deadline = performance.now() + 5000;
  for (;;) {
    await ChatStartupTiming.flush();
    const stages = await readTimings(startedAt, epoch());
    if (stages.some(({ stage }) => stage === "session-transcript"))
      return stages;
    assert(
      performance.now() < deadline,
      "Workspace worker did not finish attaching the transcript"
    );
    await delay(5);
  }
}

function readyForRenderer(window: BrowserWindow) {
  return new Promise<number>((resolve, reject) => {
    window.webContents.once("dom-ready", () => resolve(epoch()));
    window.webContents.once("render-process-gone", () =>
      reject(new Error("Fixture renderer exited"))
    );
  });
}

async function openFromHome(window: BrowserWindow, workspaceName: string) {
  return (await window.webContents.executeJavaScript(
    `(${String.raw`
    async (name) => {
      const deadline = performance.now() + 5_000;
      while (performance.now() < deadline) {
        const home = document.querySelector('[data-testid="desktop-welcome"]');
        const picker = home?.querySelector('[data-testid="desktop-home-workspace-picker"]');
        const action = home?.querySelector('button[aria-label="Open workspace"]');
        if (picker?.textContent.trim() === name && action?.checkVisibility() && !action.disabled) {
          const timeOrigin = performance.timeOrigin;
          const clickedAt = timeOrigin + performance.now();
          action.click();
          return { timeOrigin, clickedAt };
        }
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      throw new Error('Home did not offer Open workspace for ' + name);
    }
  `})(${JSON.stringify(workspaceName)})`
  )) as {
    timeOrigin: number;
    clickedAt: number;
  };
}

function observeWorkbenchChrome(window: BrowserWindow) {
  const installed = window.webContents.executeJavaScript(String.raw`
    (() => {
      const timings = {};
      const preloadErrors = [];
      const trackPreloadError = (event) => preloadErrors.push(String(event.payload));
      window.addEventListener('vite:preloadError', trackPreloadError);
      const watch = {
        quickStart: '[data-testid="workspace-start"][aria-label="Quick Start"]',
        composerEditable: '[data-testid="workspace-workbench"] [data-composer-editor][contenteditable="true"]',
      };
      let frame = 0;
      const observe = () => {
        if (frame) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          for (const [name, selector] of Object.entries(watch)) {
            const node = document.querySelector(selector);
            if (node?.checkVisibility() && node.getClientRects().length)
              timings[name] ??= performance.timeOrigin + performance.now();
          }
        });
      };
      const observer = new MutationObserver(observe);
      observer.observe(document.documentElement, {
        subtree: true, childList: true, attributes: true,
        attributeFilter: ["contenteditable", "hidden", "class"],
      });
      observe();
      window.__gridaBenchmarkWorkbenchChrome = async () => {
        const deadline = performance.now() + 5_000;
        while (Object.keys(timings).length !== Object.keys(watch).length && performance.now() < deadline)
          await new Promise((resolve) => requestAnimationFrame(resolve));
        observer.disconnect();
        window.removeEventListener('vite:preloadError', trackPreloadError);
        cancelAnimationFrame(frame);
        delete window.__gridaBenchmarkWorkbenchChrome;
        if (Object.keys(timings).length !== Object.keys(watch).length) {
          const states = Array.from(document.querySelectorAll('[role="alert"], [role="status"]'),
            (node) => node.getAttribute('aria-label') || node.textContent.trim()).filter(Boolean);
          throw new Error('Expected Quick Start and editable composer. Timing keys: ' + Object.keys(timings) + '. Workbench states: ' + states.join(', ') + '. Chunk errors: ' + preloadErrors.join(', '));
        }
        return timings;
      };
    })()
  `);
  return async (): Promise<Record<string, number>> => {
    await installed;
    return window.webContents.executeJavaScript(
      "window.__gridaBenchmarkWorkbenchChrome()"
    );
  };
}

async function benchmark() {
  const root = mkdtempSync(
    path.join(realpathSync(path.dirname(output)), "profile-")
  );
  const profile = {
    userData: path.join(root, "Browser"),
    nativeChat: "ordinary" as const,
    configHome: path.join(root, "Config"),
    agentData: path.join(root, "Agent"),
    providerHome: path.join(root, "Provider"),
    catalogueDirectory: path.join(root, "Models"),
    projectsRoot: path.join(root, "Projects"),
    mediaRoot: path.join(root, "Media"),
    temp: path.join(root, "Temp"),
    userHome: path.join(root, "Home"),
    editorBaseUrl: "https://editor.fixture.invalid",
    isPackaged: false,
    resourcesPath,
  };
  const admitted = new Set<BrowserWindow>();
  let owners: NativeWorkspaceAgents | undefined;
  let chatCatalog: ReturnType<typeof createDesktopChatCatalog>;
  try {
    for (const dir of [
      profile.userData,
      profile.configHome,
      profile.temp,
      profile.userHome,
    ])
      mkdirSync(dir, { mode: 0o700 });
    // Exercise command preparation with a clean login shell. Existing user
    // startup files may run arbitrary commands or perform network requests.
    const shell = path.join(root, "login-shell");
    writeFileSync(
      shell,
      '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n',
      {
        mode: 0o700,
      }
    );
    process.env.SHELL = shell;
    app.setPath("userData", profile.userData);
    app.setPath("sessionData", profile.userData);
    app.commandLine.appendSwitch("use-mock-keychain");
    app.on("window-all-closed", () => {});
    app.on("web-contents-created", (_event, contents) => {
      contents.on("will-attach-webview", (event) => event.preventDefault());
    });
    protocol.registerSchemesAsPrivileged([BUNDLED_RENDERER_SCHEME]);
    assert(
      app.requestSingleInstanceLock(),
      "Offline fixture could not acquire its profile"
    );
    await app.whenReady();

    installBundledRenderer(bundle);
    bundledRendererSession().webRequest.onBeforeRequest(
      { urls: ["http://*/*", "https://*/*"] },
      (_request, respond) => respond({ cancel: true })
    );
    configureServicesSidecar({ ...profile, catalogue: bundledModelCatalogue });
    const store = await NativeChatStore.prepareOrdinary({
      workspace: [],
      launch: [],
    });
    const workspaceCatalog = new NativeWorkspaceCatalog({
      browserData: profile.userData,
      projectsRoot: profile.projectsRoot,
      protectedPaths: store.protectedPaths,
    });
    await workspaceCatalog.initialize();
    servicesSidecarClient.setWorkspaceCatalog(workspaceCatalog);
    const workspace = await workspaceCatalog.create("Chat Benchmark");
    let seeding = true;
    let seedReply = reply;
    let providerRequests = 0;
    const connection = {
      resourcesPath,
      provider: "responses" as const,
      endpoint,
      model,
      providerNetwork: {
        prepare: (target) => async () => {
          assert.equal(target, `${endpoint}/responses`);
          providerRequests++;
          assert(seeding, "Opening a saved chat dispatched provider work");
          const frames = [
            {
              type: "response.output_item.done",
              output_index: 0,
              item: {
                type: "message",
                id: `reply-${providerRequests}`,
                role: "assistant",
                status: "completed",
                content: [
                  { type: "output_text", text: seedReply, annotations: [] },
                ],
              },
            },
            {
              type: "response.completed",
              response: {
                status: "completed",
                usage: { input_tokens: 5, output_tokens: 3 },
              },
            },
          ];
          return new Response(
            frames
              .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
              .join(""),
            { headers: { "content-type": "text/event-stream" } }
          );
        },
      },
    } satisfies Omit<NativeAgentChatLaunch, "stateDirectory" | "cwd">;

    // Seed the production store before the first browser window or workspace
    // permission profile is created. The provider never receives real input.
    const { chat: writer } = await store.startWorkspace(workspace.id, {
      ...connection,
      cwd: workspace.root,
    });
    const chats: FixtureChat[] = [];
    try {
      const markers = switching
        ? ["Offline switch fixture Alpha.", "Offline switch fixture Bravo."]
        : [reply.trim()];
      for (const marker of markers) {
        const chat = await writer.create();
        chats.push({ id: chat.id, marker });
        seedReply = switching ? `${marker} ${reply}` : reply;
        for (let index = 0; index < turns; index++) {
          const receipt = await writer.submit(
            chat,
            randomUUID(),
            `Offline benchmark prompt ${index + 1}`,
            "act"
          );
          const deadline = performance.now() + 5000;
          for (;;) {
            const state = await writer.observe(chat);
            if (
              state.latest?.turnId === receipt.turnId &&
              state.latest.status === "succeeded"
            )
              break;
            assert(
              performance.now() < deadline,
              "Synthetic turn did not settle"
            );
            await delay(5);
          }
        }
      }
    } finally {
      seeding = false;
      await writer.close();
    }
    const seededProviderRequests = chats.length * turns;
    assert.equal(providerRequests, seededProviderRequests);
    const sessionId = chats[0].id;

    const withWorkspace = (id: string) =>
      ChatStartupTiming.measure("workspace-lookup", () =>
        workspaceCatalog.fileGrant(id)
      );
    const execution = new NativeWorkspaceAgents(
      store,
      async (project, signal) => {
        const grant = await withWorkspace(project.id);
        signal.throwIfAborted();
        return {
          launch: {
            ...connection,
            subagents: true,
            workspace: {
              id: project.id,
              primary: {
                id: "project",
                name: "Project",
                path: grant.root,
                identity: grant.identity,
              },
              additionalReadRoots: [],
              allowScopedAccess: true,
              protectedPaths: [...store.protectedPaths, ...grant.protected],
              launchProtectedPaths: store.launchProtectedPaths,
            },
          },
        };
      }
    );
    owners = execution;
    chatCatalog = createDesktopChatCatalog(
      {
        catalogGeneration: 0,
        catalogRegistryDirectory: store.catalogRegistryDirectory,
        async catalogLocation(id) {
          const { root: cwd } = await withWorkspace(id);
          return { id, cwd, stateDir: await store.workspaceDirectory(id, cwd) };
        },
        async catalogWorkspace(id) {
          const { root } = await withWorkspace(id);
          return { root };
        },
        withCatalogStore(id, expectedRoot, use) {
          return execution.readCatalog(id, async (active) => {
            const { root } = await withWorkspace(id);
            assert.equal(expectedRoot ?? root, root);
            const directory = active
              ? null
              : await store.existingWorkspaceDirectory(id, root);
            return use(active?.chat ?? null, directory, root);
          });
        },
      },
      resourcesPath
    );

    const selections = await NativeChatSelections.open({
      userDataPath: profile.userData,
      choice: async () => ({ connectionId: null, model }),
      query: (id, session, operation, body) => {
        const chat = execution.current(id)?.chat;
        assert(
          chat?.selectionRequest,
          "Fixture workspace worker is unavailable"
        );
        return chat.selectionRequest(operation, session, body);
      },
    });
    const preferences = await DesktopPreferences.open({
      user_data_path: profile.userData,
    });
    registerIpcHandlers({
      chat_navigation: null,
      profile,
      resolve_ipc_role: (window) => (admitted.has(window) ? "main" : null),
      open_settings: () => {},
      open_tools: () => {},
      chat_catalog: chatCatalog,
      personalization: new DesktopPersonalization(
        path.join(store.configHome, "config.toml")
      ),
      voice: new VoiceService(preferences, undefined, async () => {
        throw new Error("Unexpected voice request in Chat benchmark");
      }),
      native_chat_selections: selections,
      resolve_native_chat: (_window, id) => execution.current(id),
      ensure_native_chat: async (id, check) => {
        const grant = await withWorkspace(id);
        await execution.open(
          { id, root: grant.root, identity: grant.identity },
          undefined,
          check
        );
      },
    });

    const workspacePath = workspaceWindowPath({
      workspace_id: workspace.id,
      session_id: remembered ? undefined : sessionId,
      chat_window: popup,
    });
    const entryPath = viaHome
      ? `/desktop/welcome?onboardingWorkspace=${encodeURIComponent(workspace.id)}`
      : workspacePath;
    if (remembered) {
      // Seed only the fixture selection as the measured document starts.
      const preload = path.join(root, "remembered-chat.cjs");
      const url = BUNDLED_RENDERER_BASE_URL + entryPath;
      const key = `grida.nativeChat.${workspace.id}`;
      const value = JSON.stringify({
        selected: sessionId,
        sessions: [sessionId],
      });
      await writeFile(
        preload,
        `if (process.isMainFrame && location.href === ${JSON.stringify(url)})\n` +
          `  localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)});\n`,
        { mode: 0o600 }
      );
      bundledRendererSession().registerPreloadScript({
        type: "frame",
        filePath: preload,
      });
    }

    const samples = [];
    for (let index = 0; index < (switching ? 1 : iterations); index++) {
      const windowStarted = epoch();
      const window = create_desktop_window({
        base_url: BUNDLED_RENDERER_BASE_URL,
        urlPath: null,
        presentation: popup ? "compact" : "main",
        show: false,
        additionalArguments: [`--${NATIVE_WORKSPACE_CHAT_ARGUMENT}=1`],
      });
      window.webContents.backgroundThrottling = false;
      admitted.add(window);
      try {
        const windowCreated = epoch();
        const domReady = readyForRenderer(window);
        let workspaceNavigatedAt: number | undefined;
        if (viaHome) {
          window.webContents.on(
            "did-navigate-in-page",
            (_event, url, isMainFrame) => {
              if (
                isMainFrame &&
                url === BUNDLED_RENDERER_BASE_URL + workspacePath
              )
                workspaceNavigatedAt ??= epoch();
            }
          );
        }
        const loaded = window
          .loadURL(BUNDLED_RENDERER_BASE_URL + entryPath)
          .then(epoch);
        const domReadyAt = await domReady;
        const workbenchChrome = popup
          ? undefined
          : observeWorkbenchChrome(window);
        const observed = measureFirstChatMessage(
          window,
          popup ? "native-chat-window" : "workspace-workbench",
          chats[0].marker
        );
        const [loadEnded, report, home] = await Promise.all([
          loaded,
          observed,
          viaHome ? openFromHome(window, workspace.name) : undefined,
        ]);
        const started = home?.clickedAt ?? windowStarted;
        const first = report.timeOrigin + report.firstChatMessage;
        if (home) {
          assert.equal(report.timeOrigin, home.timeOrigin);
          assert(workspaceNavigatedAt !== undefined);
        }
        const stages = await waitForAttachedTranscript(started);
        const chrome = await workbenchChrome?.();
        if (switching) {
          const reportSwitch = async (
            measurement: Awaited<ReturnType<typeof measureChatSwitch>>,
            visit: number,
            held?: { attachBlockedAt: number; attachReleasedAt: number }
          ) => {
            const {
              startedAt,
              firstChatMessage,
              drawerDismissed,
              drawerClosing,
              drawerAnimationStart,
              drawerAnimationEnd,
              composerEditable,
            } = measurement;
            const switchStages = await waitForAttachedTranscript(startedAt);
            assert.equal(providerRequests, seededProviderRequests);
            if (visit < 2) return;
            const durations: Record<string, number> = {
              firstChatMessage,
              drawerDismissed,
              ...(drawerClosing === undefined ? {} : { drawerClosing }),
              ...(drawerAnimationStart === undefined
                ? {}
                : { drawerAnimationStart }),
              ...(drawerAnimationEnd === undefined
                ? {}
                : { drawerAnimationEnd }),
              ...(composerEditable === undefined ? {} : { composerEditable }),
              ...(held && {
                attachBlockedAt: held.attachBlockedAt - startedAt,
                attachReleasedAt: held.attachReleasedAt - startedAt,
              }),
              transcriptAndDrawerReady: Math.max(
                firstChatMessage,
                drawerDismissed
              ),
            };
            for (const stage of switchStages) {
              durations[stage.stage] ??= stage.ms;
              if (stage.stage === "catalog-admission")
                durations.catalogReadStartedAt ??=
                  stage.at_ms - stage.ms - startedAt;
              if (stage.stage === "catalog-transcript")
                durations.catalogResponseAt ??= stage.at_ms - startedAt;
              if (stage.stage === "session-transcript")
                durations.attachedTranscriptAt ??= stage.at_ms - startedAt;
            }
            samples.push({
              scenario: held
                ? "workspace-switch-held-attach"
                : "workspace-switch",
              direction: visit % 2 === 0 ? "alpha-to-bravo" : "bravo-to-alpha",
              electron: process.versions.electron,
              turns,
              durations,
              stages: switchStages.map(({ stage, at_ms, ms }) => ({
                stage,
                completedAt: at_ms - startedAt,
                ms,
              })),
              providerRequestsDuringOpen:
                providerRequests - seededProviderRequests,
            });
          };
          for (let visit = 0; visit < iterations + 2; visit++) {
            const source = chats[visit % 2];
            const target = chats[(visit + 1) % 2];
            await reportSwitch(
              await measureChatSwitch(window, source, target),
              visit
            );
          }
          if (holdAttach) {
            const visit = iterations + 2;
            const source = chats[visit % 2];
            const target = chats[(visit + 1) % 2];
            const chat = execution.current(workspace.id)?.chat;
            assert(chat, "Expected an active workspace worker");
            const load = chat.load;
            const release = Promise.withResolvers<void>();
            let attachBlockedAt: number | undefined;
            let attachReleasedAt = 0;
            chat.load = async (id) => {
              if (id === target.id) {
                attachBlockedAt ??= epoch();
                await release.promise;
              }
              return load.call(chat, id);
            };
            let measurement: Awaited<ReturnType<typeof measureChatSwitch>>;
            try {
              measurement = await measureChatSwitch(window, source, target);
              assert(
                attachBlockedAt !== undefined,
                "Destination attach did not start"
              );
              await ChatStartupTiming.flush();
              const whileHeld = await readTimings(
                measurement.startedAt,
                epoch()
              );
              assert(
                !whileHeld.some(
                  ({ stage }) =>
                    stage === "session-attach" || stage === "session-transcript"
                ),
                "Destination attached while the fixture held load"
              );
            } finally {
              attachReleasedAt = epoch();
              chat.load = load;
              release.resolve();
            }
            await reportSwitch(measurement, visit, {
              attachBlockedAt,
              attachReleasedAt,
            });
          }
          continue;
        }
        const durations: Record<string, number> =
          workspaceNavigatedAt !== undefined
            ? {
                firstChatMessage: first - started,
                workspaceNavigation: workspaceNavigatedAt - started,
              }
            : {
                windowCreation: windowCreated - started,
                domReady: domReadyAt - started,
                rendererLoad: loadEnded - windowCreated,
                firstChatMessage: first - started,
                ...(report.firstContentfulPaint === null
                  ? {}
                  : {
                      firstContentfulPaint:
                        report.timeOrigin +
                        report.firstContentfulPaint -
                        started,
                    }),
              };
        if (chrome) {
          for (const [name, at] of Object.entries(chrome))
            durations[name] = at - started;
        }
        for (const stage of stages) {
          durations[stage.stage] ??= stage.ms;
          if (stage.stage === "workspace-current") {
            const lookupStarted = stage.at_ms - stage.ms;
            durations.workspaceLookupAt ??= lookupStarted - started;
            durations.workspaceLookupCompleteAt ??= stage.at_ms - started;
            if (!home && lookupStarted >= domReadyAt)
              durations.domReadyToWorkspaceLookup ??=
                lookupStarted - domReadyAt;
          }
          if (stage.stage === "catalog-admission") {
            const readStarted = stage.at_ms - stage.ms - started;
            durations.catalogReadStartedAt ??= readStarted;
            const lookupCompleted = durations.workspaceLookupCompleteAt;
            if (lookupCompleted !== undefined && readStarted >= lookupCompleted)
              durations.workspaceLookupToCatalogRead ??=
                readStarted - lookupCompleted;
          }
          if (stage.stage === "workspace-readiness")
            durations.workspaceReadyAt ??= stage.at_ms - started;
          if (stage.stage === "catalog-transcript" && first >= stage.at_ms)
            durations.catalogReadToFirstMessage ??= first - stage.at_ms;
          if (stage.stage === "session-transcript")
            durations.attachedTranscriptAt ??= stage.at_ms - started;
        }
        samples.push({
          scenario: `${index === 0 ? "cold" : "warm"}-${view}`,
          electron: process.versions.electron,
          turns,
          durations,
          stages: stages.map(({ stage, at_ms, ms }) => ({
            stage,
            completedAt: at_ms - started,
            ms,
          })),
          providerRequestsDuringOpen: providerRequests - seededProviderRequests,
        });
        assert.equal(providerRequests, seededProviderRequests);
      } finally {
        admitted.delete(window);
        window.destroy();
      }
    }
    await writeFile(
      output,
      samples.map((row) => JSON.stringify(row)).join("\n") + "\n",
      {
        mode: 0o600,
      }
    );
  } finally {
    await chatCatalog?.live.reset(true);
    await owners?.close();
    app.releaseSingleInstanceLock();
    await rm(root, { recursive: true, force: true });
  }
}

const deadline = setTimeout(() => {
  console.error("Offline Chat benchmark timed out");
  app.exit(1);
}, 45_000).unref();

benchmark().then(
  () => {
    clearTimeout(deadline);
    app.exit(0);
  },
  (error) => {
    console.error(error);
    clearTimeout(deadline);
    app.exit(1);
  }
);
