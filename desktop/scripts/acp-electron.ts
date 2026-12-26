// Opt-in development app with separate preferences and no Grida account session.
import { isDesktopVoiceReady } from "@grida/desktop-bridge";
import { DesktopPersonalization } from "../src/main/desktop-personalization";
import { NativeAgentConfig } from "../src/main/native-agent-config";
import { NativeAgentProcess } from "../src/main/native-agent-process";
import { DesktopPreferences } from "../src/main/desktop-preferences";
import { VoiceService } from "../src/main/voice";
import { installVoiceMicrophonePolicy } from "../src/main/voice-microphone";
import type { DesktopIpcRole } from "../src/main/ipc-admission";
import { app, clipboard, dialog, ipcMain, Menu, BrowserWindow } from "electron";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  configureVideoEditor,
  create_desktop_window,
  open_settings_window,
  workspaceWindowPath,
} from "../src/window";
import { resolveFilmHost } from "../film-extension.mjs";
import { VideoEditorHost } from "../src/main/video-editor-host";
import { openAcpVideoProject } from "./acp-video-project";
import {
  BUNDLED_RENDERER_BASE_URL,
  BUNDLED_RENDERER_SCHEME,
  bundledRendererSession,
  installBundledRenderer,
} from "../src/main/bundled-renderer";
import {
  handleWorkspaceMediaProtocol,
  registerWorkspaceMediaScheme,
} from "../src/main/workspace-media-protocol";
import { registerIpcHandlers } from "../src/main/ipc-handlers";
import { NativeWorkspaceCatalog } from "../src/main/native-workspace-catalog";
import { NativeDesktopProfile } from "../src/main/native-desktop-profile";
import { WorkspaceFileWorkers } from "../src/main/workspace-file-worker";
import { servicesSidecarClient } from "../src/main/services-sidecar-client";
import { disposeAllWorkspaceWatches } from "../src/main/workspace-watcher-host";
import { ClientError } from "../src/main/acp-client";
import { AcpWorkspace } from "../src/main/acp-workspace";
import { AcpSelectionHost } from "../src/main/acp-selection-host";
import { AcpExtensions } from "../src/main/acp-extensions";
import type { DesktopBrowserTools } from "../src/main/desktop-browser-tools";
import { AcpChatWindows } from "./acp-chat-windows";

if (app.isPackaged || process.platform !== "darwin" || process.arch !== "arm64")
  throw new Error(
    "Grida ACP Dev requires an Apple silicon Mac and a source build."
  );
const home = app.getPath("home");
const profile = path.join(app.getPath("appData"), "Grida ACP Dev");
const browser = path.join(profile, "Browser");
const scratch = path.join(home, "Grida ACP Playground");
// Keep the existing folder and profile so saved chats and files stay in place.
const playgroundName = "Grida Playground";
class DevelopmentCatalog extends NativeWorkspaceCatalog {
  override async find(id: string) {
    const workspace = await super.find(id);
    return workspace?.root === scratch
      ? { ...workspace, name: playgroundName }
      : workspace;
  }
}
const history = path.join(profile, "History");
for (const directory of [profile, browser, history]) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o022 ||
    realpathSync(directory) !== directory
  )
    throw new Error("Private ACP profile required");
}
app.setName("Grida Chat Dev");
app.setPath("userData", browser);
app.setPath("sessionData", browser);
registerWorkspaceMediaScheme([BUNDLED_RENDERER_SCHEME]);
const workers = new WorkspaceFileWorkers(__dirname);
let active:
  | {
      window: BrowserWindow;
      url: string;
      chat: AcpWorkspace;
      windows: AcpChatWindows;
    }
  | undefined;
let videoEditor: VideoEditorHost | undefined;
let stopping = false;
let changing = false;
let draining = Promise.resolve(true);

function revoke() {
  const previous = active;
  active = undefined;
  // The development window keeps just one project, even on Back or Forward.
  videoEditor?.close();
  if (previous) {
    previous.windows.dispose();
    draining = previous.chat.close();
  }
  return draining;
}

let browserHost: ReturnType<typeof registerIpcHandlers> | undefined;
async function start() {
  let browserTools: DesktopBrowserTools | undefined;
  // GRIDA-SEC-016 — same guest admission as the regular workbench.
  app.on("web-contents-created", (_, contents) => {
    contents.on("will-attach-webview", (event, preferences, params) => {
      if (browserHost)
        browserHost.willAttach(contents, event, preferences, params);
      else event.preventDefault();
    });
    contents.on("did-attach-webview", (_, guest) => {
      if (browserHost) browserHost.didAttach(contents, guest);
      else if (!guest.isDestroyed())
        guest.close({ waitForBeforeUnload: false });
    });
    browserHost?.createdContents(contents);
  });
  await app.whenReady();
  installBundledRenderer(path.join(__dirname, "renderer"));
  const session = bundledRendererSession();
  session.webRequest.onBeforeRequest(
    { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
    (_request, respond) => respond({ cancel: true })
  );
  // GRIDA-SEC-004 — keep the ordinary Desktop configuration and credentials separate.
  const personalization = new DesktopPersonalization(
    path.join(profile, "config.toml"),
    new NativeAgentConfig(profile, () =>
      NativeAgentProcess.executable(__dirname)
    )
  );
  // Unreadable preferences default to Queue without blocking access to the chat.
  await personalization.getPersonalization().catch(() => {});
  personalization.onPersonalizationChange(() => active?.chat.refreshFollowUp());
  const voice = new VoiceService(
    await DesktopPreferences.open({ user_data_path: browser })
  );
  let settings: BrowserWindow | undefined;
  function role(window: BrowserWindow): DesktopIpcRole | null {
    if (stopping || window.isDestroyed() || window.webContents.isDestroyed())
      return null;
    const url = window.webContents.getURL();
    if (window.webContents.mainFrame.url !== url) return null;
    if (window === settings) {
      if (url === BUNDLED_RENDERER_BASE_URL + "/desktop/settings#voice")
        return "voice-settings";
      if (
        url ===
        BUNDLED_RENDERER_BASE_URL + "/desktop/settings#personalization"
      )
        return "follow-up-settings";
      return null;
    }
    if (active?.window === window && url === active.url) return "main";
    return active?.windows.ownsChatWindow(window) ? "voice-composer" : null;
  }
  installVoiceMicrophonePolicy({
    session,
    editorOrigin: BUNDLED_RENDERER_BASE_URL,
    allowOtherPermissions: false,
    admitted: (sender) => {
      const owner = BrowserWindow.fromWebContents(sender);
      return !!owner && owner.webContents === sender && !!role(owner);
    },
    ready: () => isDesktopVoiceReady(voice.getSettings()),
  });
  const protectedPaths = [
    ...NativeDesktopProfile.ordinaryChatProtection(app).workspace,
    profile,
    path.resolve(__dirname, "../.."),
    path.join(home, ".codex"),
    path.join(home, ".claude"),
    path.join(home, ".local", "share", "claude"),
    path.join(home, ".ssh"),
    path.join(home, ".aws"),
  ];
  const catalog = new DevelopmentCatalog({
    browserData: browser,
    projectsRoot: path.join(home, "Grida ACP Projects"),
    protectedPaths,
  });
  await catalog.initialize();
  servicesSidecarClient.setWorkspaceCatalog(catalog, { workers });
  handleWorkspaceMediaProtocol(catalog, workers, session.protocol);
  browserHost = registerIpcHandlers({
    on_browser_tools: (tools) => {
      browserTools = tools;
    },
    profile: {
      mediaRoot: path.join(profile, "Media"),
      resourcesPath: __dirname,
      nativeChat: "disabled",
    },
    native_chat_disabled: true,
    personalization,
    voice,
    resolve_ipc_role: role,
    open_settings: (section) => {
      if (section === "voice") openSettings(true);
    },
    open_tools: () => {},
  });

  function openSettings(voiceRequested = false) {
    if (stopping) return;
    if (settings && !settings.isDestroyed()) {
      if (voiceRequested && role(settings) === "follow-up-settings") {
        void settings.loadURL(
          BUNDLED_RENDERER_BASE_URL + "/desktop/settings#voice"
        );
      }
      if (settings.isMinimized()) settings.restore();
      settings.show();
      settings.focus();
      return;
    }
    settings = open_settings_window({
      app,
      base_url: BUNDLED_RENDERER_BASE_URL,
      section: "voice",
    });
  }

  function windows() {
    if (!active || stopping) throw new Error("Inactive workspace");
    return active.windows;
  }
  ipcMain.handle("acp:read-image", (event, chatId, digest) =>
    windows().readImage(event, chatId, digest)
  );
  ipcMain.handle("acp:read", (event) => windows().read(event));
  ipcMain.handle("acp:copy-directory", (event, chatId) =>
    windows().copyWorkingDirectory(event, chatId)
  );
  ipcMain.handle("acp:pick-files", (event, chatId) =>
    windows().pickFiles(event, chatId)
  );
  ipcMain.handle("acp:search-paths", (event, chatId, query) =>
    windows().searchPaths(event, chatId, query)
  );
  ipcMain.handle("acp:dispatch", (event, action) =>
    windows().dispatch(event, action)
  );
  ipcMain.handle("acp:pop-out", (event, chatId) =>
    windows().popOut(event, chatId)
  );
  ipcMain.handle("acp:window-state", (event) => windows().windowState(event));
  ipcMain.handle("acp:return", (event) => windows().returnToMain(event));

  const filmHost = await resolveFilmHost({
    isPackaged: true,
    resourcesPath: path.join(__dirname, "extensions"),
  });
  if (filmHost) configureVideoEditor({ chatAvailable: true });
  const window = create_desktop_window({
    app,
    base_url: BUNDLED_RENDERER_BASE_URL,
    urlPath: null,
    title: app.getName(),
    show: false,
  });
  const contents = window.webContents;
  if (filmHost) {
    videoEditor = new VideoEditorHost(
      filmHost,
      (owner) => owner === window && !stopping && !owner.isDestroyed(),
      true,
      async () => undefined
    );
  }
  ipcMain.on("acp:editor-label", (event, label) => {
    if (event.sender === contents && event.senderFrame)
      active?.chat.selection?.publish(event.senderFrame, label);
  });
  ipcMain.on("acp:editor-reply", (event, id, value) => {
    if (event.sender === contents && event.senderFrame)
      active?.chat.selection?.reply(event.senderFrame, id, value);
  });
  let location = "";
  async function open(directory: string) {
    if (changing || stopping) return;
    changing = true;
    try {
      if (!path.isAbsolute(directory))
        throw new Error("Choose an absolute workspace path.");
      const workspace = await catalog.openSelected(realpathSync(directory));
      const grant = await catalog.fileGrant(workspace.id);
      const key = createHash("sha256")
        .update(JSON.stringify([workspace.id, grant.root, grant.identity]))
        .digest("hex");
      if (!(await revoke()))
        throw new Error(
          "The previous agent has not stopped. Restart the development app."
        );
      if (stopping || window.isDestroyed()) return;
      const video = videoEditor
        ? await openAcpVideoProject(videoEditor, window, workspace, grant)
        : undefined;
      if (stopping || window.isDestroyed()) return;
      const url =
        video?.url ??
        BUNDLED_RENDERER_BASE_URL +
          workspaceWindowPath({ workspace_id: workspace.id });
      const selection: AcpSelectionHost = new AcpSelectionHost(
        contents,
        url,
        () => active?.chat === chat,
        () => chat.selectionChanged()
      );
      const check = async () => {
        const next = await catalog.fileGrant(workspace.id).catch(() => {
          throw new ClientError("Reopen the workspace before continuing.");
        });
        if (
          active?.chat !== chat ||
          contents.isDestroyed() ||
          contents.getURL() !== url ||
          next.root !== grant.root ||
          next.identity.device !== grant.identity.device ||
          next.identity.inode !== grant.identity.inode ||
          next.identity.birthTimeNs !== grant.identity.birthTimeNs
        )
          throw new ClientError("Reopen the workspace before continuing.");
      };
      const chat: AcpWorkspace = new AcpWorkspace({
        followUp: () =>
          personalization.personalizationSnapshot.followUpBehavior ?? "queue",
        selection: video ? undefined : selection,
        film: video?.film,
        extensions: () =>
          AcpExtensions.prepare(__dirname, grant.root, { videos: !!video }),
        browser: video
          ? undefined
          : () =>
              browserTools?.lease(contents, contents.mainFrame, () => {
                if (
                  active?.chat !== chat ||
                  contents.isDestroyed() ||
                  contents.getURL() !== url
                )
                  throw new Error("Inactive workspace");
              }),
        root: grant.root,
        displayName: grant.root === scratch ? playgroundName : workspace.name,
        bundle: __dirname,
        file: path.join(history, key + ".json"),
        check,
        publish: (view) => {
          if (active?.chat === chat) active.windows.publish(view);
        },
      });
      location = directory;
      const windows = new AcpChatWindows(
        { window, url },
        chat,
        () => {
          const target =
            BUNDLED_RENDERER_BASE_URL +
            workspaceWindowPath({
              workspace_id: workspace.id,
              chat_window: true,
            });
          const popup = new BrowserWindow({
            title: "Grida Chat",
            width: 720,
            height: 720,
            minWidth: 320,
            minHeight: 600,
            maximizable: false,
            fullscreenable: false,
            show: false,
            titleBarStyle: "hidden",
            trafficLightPosition: { x: 14, y: 16 },
            webPreferences: {
              session,
              preload: path.join(__dirname, "chat-preload.js"),
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              webSecurity: true,
              allowRunningInsecureContent: false,
              webviewTag: false,
            },
          });
          popup.center();
          return { window: popup, url: target };
        },
        async (query, signal) => {
          await check();
          signal.throwIfAborted();
          const matches = await workers.searchPaths(grant, query, signal);
          await check();
          return matches;
        },
        {
          check,
          copy: () => clipboard.writeText(grant.root),
          scope: { cwd: grant.root, protectedPaths: grant.protected },
          pickFiles: async (owner) => {
            const result = await dialog.showOpenDialog(owner, {
              title: "Choose project files",
              defaultPath: grant.root,
              properties: ["openFile", "multiSelections"],
            });
            return result.canceled ? [] : result.filePaths;
          },
        }
      );
      active = { window, chat, url, windows };
      await window.loadURL(url);
      window.show();
      window.focus();
    } finally {
      changing = false;
    }
  }

  async function choose() {
    const result = await dialog.showOpenDialog(window, {
      properties: ["openDirectory", "createDirectory"],
      title: "Choose a workspace",
    });
    if (!result.canceled && result.filePaths[0]) {
      try {
        await open(result.filePaths[0]);
        return;
      } catch {
        dialog.showErrorBox(
          "Cannot open this folder",
          "Select a project outside Grida, agent settings and private application directories."
        );
      }
    }
    if (!active && location) await open(location);
  }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: "about" },
          { type: "separator" },
          {
            label: "Settings…",
            accelerator: "Command+,",
            click: () => openSettings(),
          },
          { type: "separator" },
          { role: "services", submenu: [] },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: "File",
        submenu: [
          {
            label: "Open Folder…",
            accelerator: "CmdOrCtrl+O",
            click: () => void choose(),
          },
          { label: "Open Playground", click: () => void open(scratch) },
          { type: "separator" },
          { role: "close" },
        ],
      },
      { role: "editMenu" },
      { role: "windowMenu" },
    ])
  );
  contents.on("did-navigate-in-page", (_event, url, main) => {
    if (main && active && url !== active.url && !changing) {
      void revoke();
      void choose();
    }
  });
  contents.on("render-process-gone", () => void revoke());
  contents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument)
      active?.chat.detachProject();
    // A reload of the same bundled workspace retains the current grant.
    // Leave it immediately on any other main-frame navigation.
    if (
      details.isMainFrame &&
      !details.isSameDocument &&
      details.url !== active?.url &&
      !changing
    )
      void revoke();
  });
  contents.on("did-finish-load", () => {
    if (!active && !changing && !stopping && location) void open(location);
  });
  window.on("closed", () => {
    void revoke();
    app.quit();
  });
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  await open(app.commandLine.getSwitchValue("acp-folder") || scratch);
}
app.on("before-quit", (event) => {
  if (stopping) return;
  stopping = true;
  event.preventDefault();
  browserHost?.closeAll();
  workers.close();
  disposeAllWorkspaceWatches();
  void revoke().finally(() => app.quit());
});
if (!app.requestSingleInstanceLock()) app.exit(0);
else {
  app.on("second-instance", () => {
    active?.windows.focus();
  });
  void start().catch((error) => {
    console.error("Grida ACP Dev failed to start", error);
    app.quit();
  });
}
