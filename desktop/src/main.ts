// GRIDA-SEC-008 — close the main-owned OAuth callback before sidecar shutdown.
import {
  app,
  autoUpdater,
  shell,
  BrowserWindow,
  Menu,
  dialog,
  net,
  session,
} from "electron";
import path from "node:path";
import fs from "node:fs/promises";
import started from "electron-squirrel-startup";
import { ProtectedRoots, RecentStore } from "@grida/daemon/server";
import { isDesktopVoiceReady } from "@grida/desktop-bridge";
import create_menu, {
  focus_or_open_canvas_window,
  focus_or_open_workspace_window,
  open_or_focus_settings,
  rebuild_application_menu,
} from "./menu";
import { createDesktopArchives } from "./main/native-desktop-archives";
import { createDesktopChatCatalog } from "./main/native-desktop-chat-catalog";
import { NativeChatCli } from "./main/native-chat-cli";
import {
  configureVideoEditor,
  create_desktop_window,
  open_document_window,
} from "./window";
import { DESKTOP_LAUNCH, EDITOR_BASE_URL } from "./env";
import {
  BUNDLED_RENDERER_BASE_URL as RENDERER_BASE_URL,
  BUNDLED_RENDERER_SCHEME,
  bundledRendererSession,
  installBundledRenderer,
} from "./main/bundled-renderer";
import { HostedAccountWindows } from "./main/hosted-account-windows";
import { migrateHostedRendererDrafts } from "./main/renderer-draft-migration";
import { watchRendererReload } from "./main/renderer-reload";
import { USE_DEV_INSIDERS_BRANDING, create_runtime_app_icon } from "./branding";
import {
  configureServicesSidecar,
  startServicesSidecar,
  getServicesSidecarInfo,
  nativeAgentByokSettings,
  stopServicesSidecar,
  type ServicesSidecarInfo,
} from "./main/services-sidecar-supervisor";
import { registerIpcHandlers } from "./main/ipc-handlers";
import { ChatRendererStartup } from "./main/chat-renderer-startup";
import { ChatStartupTiming } from "./main/chat-startup-timing";
import { BrowserHistory } from "./main/browser-history";
import { BrowserDownloads } from "./main/browser-downloads";
import { disposeAllTerminals } from "./main/terminal-host";
import { disposeAllWorkspaceWatches } from "./main/workspace-watcher-host";
import { servicesSidecarClient } from "./main/services-sidecar-client";
import { FxChatMedia } from "./main/fx-chat-media";
import {
  registerWorkspaceMediaScheme,
  handleWorkspaceMediaProtocol,
} from "./main/workspace-media-protocol";
import {
  focusNativeChat,
  hasNativeChatWindowHandoff,
  notifyNativeChat,
  openNativeChatWindow,
} from "./main/agent-notifications";
import { isNativeChatWindowUrl } from "./bridge/native-chat-window";
import type { NativeChatIpc } from "./main/native-chat-ipc";
import type { NativeChatLifecycle } from "./main/native-agent-chat";
import { NativeCommandProfiles } from "./main/native-agent-command-profile";
import { protocol_router } from "./main/protocol-router";
import { dirtyState } from "./main/dirty-state";
import { open_handoff } from "./main/open-handoff";
import { localOpenFailureMessage } from "./bridge/local-open";
import { RecentTarget } from "./main/recent-target";
import { DesktopProjects } from "./main/desktop-projects";
import { ProjectHistory } from "./main/project-history";
import { startup_window } from "./main/startup-window-policy";
import { DesktopAccountSession } from "./main/account-session";
import { DesktopWorkbenchServices } from "./main/desktop-workbench-services";
import { DesktopEntryWindow } from "./main/desktop-entry-window";
import { DesktopPreferences } from "./main/desktop-preferences";
import { NativeChatOutputs } from "./main/native-chat-outputs";
import {
  NativeImageRoutes,
  type ImageRouteSettings,
} from "./main/native-image-routes";
import { VoiceService } from "./main/voice";
import { installVoiceMicrophonePolicy } from "./main/voice-microphone";
import type { NativeChatSelections } from "./main/native-chat-selections";
import { ModelCatalogueStore } from "@grida/ai-host/model-catalogue";
import { NativeDesktopAgent } from "./main/native-desktop-agent";
import {
  openNativeChatSelections,
  nativeWorkspaceChatIpc,
} from "./main/native-workspace-chat";
import { NativeDesktopProfile } from "./main/native-desktop-profile";
import { NativeDevelopmentResources } from "./main/native-development-resources";
import { configurationErrorMessage } from "./main/native-agent-config";
import { NativeMcpLaunch } from "./main/native-mcp-launch";
import { NativeEditorMcpExport } from "./main/native-editor-mcp-export";
import type { DesktopBrowserTools } from "./main/desktop-browser-tools";
import { NativeExternalRuns } from "./main/native-external-runs";
import {
  nativeWorkspaceCatalog,
  nativeWorkspaceMedia,
  ordinarySelectedSvgFiles,
} from "./main/workspace-media-access";
import type { NativeWorkspaceCatalog } from "./main/native-workspace-catalog";
import { NativeDocumentFiles } from "./main/native-document-files";
import { ipc_sender } from "./main/ipc-sender";
import { NativeImagePlacement } from "./main/native-image-placement";
import type { ImageReferenceReview } from "./main/native-image-generation";
import { NativeWorkspaceReview } from "./main/native-workspace-review";
import { requestDesktopSupportPolicy } from "./main/desktop-support-policy-request";
import { DesktopLinuxUpdates } from "./main/desktop-linux-updates";
import { DesktopUpdateFeed } from "./main/desktop-update-feed";
import { DesktopUpdates } from "./main/desktop-updates";
import { DesktopProfile } from "./main/desktop-profile";
import { VideoEditorHost } from "./main/video-editor-host";
import { resolveFilmHost } from "../film-extension.mjs";
import { desktopCommands } from "./main/desktop-commands";

// GRIDA-SEC-004 — single-instance enforcement is acquired in the `ready`
// handler, NOT here at module top. It must run AFTER `open-file` has fired:
// when we are not the *default* handler for an opened type (`.svg` is
// `LSHandlerRank: Alternate` in Info.plist; `.grida` is `Owner`), macOS
// launches a SECOND instance for the file and delivers `open-file` there —
// the running instance never sees it (electron/electron#14029). That
// secondary must forward the captured path to the primary via
// `requestSingleInstanceLock(additionalData)`, which is only possible once
// the path is known. `open-file` is delivered before `ready` for a
// launch-triggered open, so `ready` is the earliest point we can both decide
// primaryhood AND carry the forward. See `open-handoff.ts` + the lock call
// in the `ready` handler below.

// Squirrel-startup is a no-op on macOS/Linux; on Windows it exits the
// process during the install/uninstall handshake.
if (started) {
  app.quit();
}

// #region chrome flags
// Enable GPU optimization
app.commandLine.appendSwitch("ignore-gpu-blocklist");
app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("enable-zero-copy");
app.commandLine.appendSwitch("enable-native-gpu-memory-buffers");

// Optimize rendering & DOM handling
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
app.commandLine.appendSwitch("disable-low-res-tiling");
app.commandLine.appendSwitch("disable-partial-raster");
app.commandLine.appendSwitch("enable-quic");

// Reduce CPU impact from timers
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-best-effort-tasks");
app.commandLine.appendSwitch("disable-async-dns");

// Improve garbage collection & memory handling
app.commandLine.appendSwitch("js-flags", "--expose-gc");
// #endregion chrome flags

DesktopProfile.applyBrowserProfile(app, DESKTOP_LAUNCH);
// GRIDA-SEC-005 — register this build's channel-specific deep-link scheme
// (`grida-dev` for local builds, `grida` for production) so dev and an installed
// production Grida don't fight over one scheme. On macOS the reliable, declarative
// registration is the dev bundle's CFBundleURLTypes (dev: prepare-dev-electron-
// branding.mjs; packaged: forge.config `protocols`); this runtime call is the
// Windows/Linux path and a macOS best-effort.
if (process.defaultApp && process.argv.length >= 2) {
  // Dev (`electron-forge start` → `process.defaultApp`): the one-arg form would
  // register the bare Electron executable WITHOUT our app entry, so on Windows a
  // `grida-dev://` deep link could relaunch a blank Electron instead of delivering
  // the URL. Point the registration at the app entry (Electron's documented dev
  // pattern: setAsDefaultProtocolClient(scheme, execPath, [appPath])).
  app.setAsDefaultProtocolClient(
    DESKTOP_LAUNCH.deepLinkScheme,
    process.execPath,
    [path.resolve(process.argv[1])]
  );
} else {
  app.setAsDefaultProtocolClient(DESKTOP_LAUNCH.deepLinkScheme);
}

// GRIDA-SEC-004 — register the `grida-workspace://` privileged media scheme.
// `registerSchemesAsPrivileged` MUST run before `app.whenReady()`; the
// matching `protocol.handle` is installed in the `ready` handler once the
// sidecar is up. See `main/workspace-media-protocol.ts`.
registerWorkspaceMediaScheme([BUNDLED_RENDERER_SCHEME]);
if (ChatStartupTiming.enabled())
  app.on("browser-window-created", (_event, window) =>
    ChatRendererStartup.observe(
      window.webContents,
      () => entryWindow?.ipcRoleFor(window) === "main"
    )
  );

// The one canonical BrowserWindow that owns boot → sign-in → onboarding →
// main. Auxiliary document/settings/workspace windows are admitted and
// registered through this controller only after it reaches `main`.
let entryWindow: DesktopEntryWindow | null = null;
let browserHost: ReturnType<typeof registerIpcHandlers> | undefined;
let browserTools: DesktopBrowserTools | undefined;
// The production entry has no factory or dependency on local agent adapters.
type DevelopmentAgents =
  typeof import("../scripts/home/desktop-agents").startDesktopAgents;
let agentsFactory: DevelopmentAgents | undefined;
let localAgents: ReturnType<DevelopmentAgents> | undefined;
export function registerDevelopmentAgents(factory: DevelopmentAgents) {
  if (app.isPackaged || app.isReady() || agentsFactory)
    throw new Error("Cannot enable development agents");
  agentsFactory = factory;
}
let browserHistory: BrowserHistory | undefined;
const workspaceReview = new NativeWorkspaceReview(
  RENDERER_BASE_URL,
  (window) => entryWindow?.ipcRoleFor(window) === "main"
);
let chatMedia: FxChatMedia | undefined;
let nativeDesktopAgent: NativeDesktopAgent | undefined;
let nativeChatCli: NativeChatCli | undefined;
let nativeDocuments: NativeDocumentFiles | undefined;
let nativeFileWorkspaces: NativeWorkspaceCatalog | undefined;
let recentFiles: RecentStore;
let desktopProjects: DesktopProjects | undefined;
let nativeQuitDrain: Promise<void> | undefined;
let nativeEditorMcp: NativeEditorMcpExport | undefined;
let nativeExternalRuns: NativeExternalRuns | undefined;
let nativeQuitReady = false;
let desktopUpdates: DesktopUpdates | undefined;
class RendererDraftMigrationError extends Error {}
let installAfterQuit: (() => void) | undefined;
let installingUpdate = false;
const windowAdmission = {
  can_open: () => entryWindow?.isMain ?? false,
  admits: (window: BrowserWindow) => entryWindow?.ipcRoleFor(window) === "main",
  native_file_available: (filePath?: string) =>
    filePath === undefined
      ? nativeDocuments !== undefined
      : open_handoff.isSupportedFile(filePath) &&
        nativeDocumentOwner(filePath) !== undefined,
  list_projects: () => desktopProjects?.list() ?? Promise.resolve([]),
  open_project: openDesktopProject,
  register: (window: BrowserWindow) => {
    if (entryWindow) return entryWindow.registerSecondary(window);
    window.close();
    return false;
  },
  focus_entry: () => {
    if (!entryWindow) return;
    if (entryWindow.window) {
      entryWindow.focus();
      return;
    }
    void entryWindow.reconcile({ focus: true }).catch((error) => {
      console.warn("[grida] couldn't reopen entry window:", error);
    });
  },
};

/**
 * Let Electron serialize the current invoke result before disposing its
 * sender. Controller role admission has already been revoked synchronously,
 * so the hidden renderer cannot spend another native capability in this gap.
 */
function destroyAfterIpcReply(window: BrowserWindow): void {
  setTimeout(() => {
    if (!window.isDestroyed()) window.destroy();
  }, 0);
}

app.on("web-contents-created", (_event, contents) => {
  const id = contents.id;
  contents.once("destroyed", () => dirtyState.forget(id));
  contents.on("will-prevent-unload", (event) => {
    const restart = installAfterQuit;
    if (!restart || !BrowserWindow.fromWebContents(contents)) return;
    // The window's own listener decides whether to allow this unload.
    queueMicrotask(() => {
      if (!event.defaultPrevented && installAfterQuit === restart)
        installAfterQuit = undefined;
    });
  });
  // GRIDA-SEC-016 — installed before any renderer can create a webview. The
  // browser host may not exist yet; absence is denial, never guest authority.
  contents.on("will-attach-webview", (event, preferences, params) => {
    if (browserHost)
      browserHost.willAttach(contents, event, preferences, params);
    else event.preventDefault();
  });
  contents.on("did-attach-webview", (_event, guest) => {
    if (browserHost) browserHost.didAttach(contents, guest);
    else if (!guest.isDestroyed()) guest.close({ waitForBeforeUnload: false });
  });
  browserHost?.createdContents(contents);

  const reconcileContainedAuthControl = (rawUrl: string) => {
    const path = DesktopEntryWindow.authControlPathForUrl(
      rawUrl,
      RENDERER_BASE_URL
    );
    if (!path || contents.isDestroyed()) return;

    const controller = entryWindow;
    const source = BrowserWindow.fromWebContents(contents);
    // GRIDA-SEC-016 — browsing /desktop/auth in a guest cannot alter the shell.
    if (
      !controller ||
      !source ||
      source.isDestroyed() ||
      source.webContents !== contents ||
      (source !== controller.window && controller.ipcRoleFor(source) === null)
    )
      return;

    // A contained auth navigation is only a signal to re-probe the cookie
    // session; the URL itself never grants or selects a native role. Hide the
    // source immediately so an auxiliary/main-sized sign-in page cannot become
    // a competing entry surface while the serialized probe runs. Both full
    // loads and Next.js same-document transitions reach this one path.
    source.hide();
    void controller.reconcileAuthControlNavigation(source, path).catch(() => {
      console.warn("[grida] account-navigation revalidation unavailable");
      // Unavailable is not signed-out authority. Restore the one canonical
      // window instead of leaving the app hidden. Controller admission remains
      // fail-closed until a later authoritative probe validates the role.
      controller.focus();
    });
  };

  contents.on("did-navigate", (_navigationEvent, rawUrl) => {
    dirtyState.forget(id);
    reconcileContainedAuthControl(rawUrl);
  });
  contents.on(
    "did-navigate-in-page",
    (_navigationEvent, rawUrl, isMainFrame) => {
      if (isMainFrame) reconcileContainedAuthControl(rawUrl);
    }
  );
});

// `onOpenFile` lets the File ▸ Open… picker route a chosen single file
// through the same handler the OS file-open path uses (dedup + dirty-close
// shared). `handleFilePath` is a hoisted declaration, so it's referenceable
// here even though it's defined further down.
const menu = create_menu(app, shell, {
  onOpenFile: handleFilePath,
  windowAdmission,
  onCheckForUpdates: checkForDesktopUpdates,
});
Menu.setApplicationMenu(menu);

// Keep File ▸ Open Recent in sync with project history (the same recents the
// renderer's ⌃R palette shows). Rebuilds are signature-guarded, so firing on
// every window focus is cheap and only re-sets the menu when recents change —
// which catches the auto-create flow (a project made via client-side nav never
// spawns a new window the main process could hook).
function refresh_recent_menu(): void {
  // Swallow-and-log: a failed rebuild (e.g. menu construction throwing) must
  // not become an unhandled rejection in main; the menu just stays stale until
  // the next trigger. (A sidecar that isn't up yet already resolves to an
  // empty recents list inside `rebuild_application_menu`.)
  rebuild_application_menu(app, shell, {
    onOpenFile: handleFilePath,
    windowAdmission,
    onCheckForUpdates: checkForDesktopUpdates,
  }).catch((err) =>
    console.error("[grida] open-recent menu rebuild failed:", err)
  );
}

function checkForDesktopUpdates(): void {
  if (desktopUpdates) {
    desktopUpdates.checkFromMenu();
    return;
  }
  void dialog.showMessageBox({
    type: "info",
    message: "Updates are available in the installed Grida app.",
    buttons: ["OK"],
  });
}

function requestDesktopUpdateRestart(install: () => void): void {
  if (installAfterQuit || installingUpdate) return;
  const windows = BrowserWindow.getAllWindows();
  if (windows.some(({ webContents }) => dirtyState.is(webContents.id))) {
    void dialog.showMessageBox({
      type: "info",
      message: "Save your changes before restarting Grida.",
      buttons: ["OK"],
    });
    return;
  }
  if (
    windows.some(({ webContents }) => {
      const url = URL.parse(webContents.getURL());
      if (!url || !ipc_sender.isSameOrigin(url.href, RENDERER_BASE_URL))
        return false;
      const standaloneDeck =
        url.pathname === "/desktop/file" &&
        !!url.searchParams.get("id") &&
        !url.searchParams.get("docId");
      return (
        ((url.pathname === "/desktop/workspace" &&
          !isNativeChatWindowUrl(url)) ||
          standaloneDeck) &&
        !dirtyState.hasReport(webContents.id)
      );
    })
  ) {
    void dialog.showMessageBox({
      type: "info",
      message:
        "Save your work and leave open workspaces before restarting Grida.",
      buttons: ["OK"],
    });
    return;
  }
  // Let normal window close and native service shutdown complete before
  // invoking Electron's platform installer.
  installAfterQuit = install;
  app.quit();
}

function desktopUpdateInstallFailed(downloadUrl?: string): void {
  void dialog
    .showMessageBox({
      type: "error",
      message: "Grida couldn't install the update",
      detail: downloadUrl
        ? "Download the installer and update Grida manually."
        : "Reopen Grida and try again.",
      buttons: downloadUrl ? ["Download installer", "Quit"] : ["Quit"],
      cancelId: downloadUrl ? 1 : 0,
    })
    .then(async ({ response }) => {
      if (response === 0 && downloadUrl) await shell.openExternal(downloadUrl);
    })
    .catch(() => console.warn("[grida] update recovery unavailable"))
    .finally(() => app.quit());
}
let accountRevalidationTimer: NodeJS.Timeout | null = null;
app.on("browser-window-focus", () => {
  refresh_recent_menu();
  if (
    !entryWindow ||
    entryWindow.role === "booting" ||
    accountRevalidationTimer
  ) {
    return;
  }
  accountRevalidationTimer = setTimeout(() => {
    accountRevalidationTimer = null;
    void entryWindow?.reconcile().catch((error) => {
      // A transient account-status outage must not be treated as sign-out.
      console.warn("[grida] account revalidation unavailable:", error);
    });
  }, 250);
});

// `grida://` deep-link router lives in `main/protocol-router.ts`.
// Fire-and-forget from the event handlers below: the deep-link IO is
// async, but Electron's `open-url` / `second-instance` handlers don't
// care about the promise result.

// --- File-open queue (Recipe 4 mechanics) ---------------------------
//
// On macOS, `open-file` may fire before `whenReady`. On Win/Linux the
// path is in `process.argv` of the first instance and in
// `second-instance` for subsequent ones. Queue everything and drain
// on ready.
const pendingFiles: string[] = [];
const pendingAuthCallbacks: string[] = [];

// The selected owner assigns an opaque document ID. A second OS open of the
// same file focuses its existing window rather than duplicating its edits.
const documentWindows = new Map<string, BrowserWindow>();
const sidecarDocumentWindows = new Map<string, BrowserWindow>();
const documentSelections = new WeakMap<BrowserWindow, RecentTarget.Target>();
const documentOpenings = new Map<string, Promise<void>>();

/**
 * Attaches the dirty-close prompt to a document window.
 *
 * V1 ships a 2-button "Don't Save / Cancel" prompt. The 3-button
 * "Save / Don't Save / Cancel" variant needs a main→renderer save
 * request roundtrip (the renderer holds the dirty content, not the
 * agent server) — added when the AI sidebar lands (it needs the same
 * round-trip plumbing anyway).
 *
 * Bypass mechanism: `dirtyState.markForceClose(wcId)` flips a one-shot
 * bit so a programmatic close (e.g. after a clean save) doesn't
 * re-prompt. The bit is consumed inside the `close` handler.
 */
function attach_dirty_close_handler(window: BrowserWindow) {
  const wcId = window.webContents.id;
  window.on("close", (event) => {
    if (dirtyState.takeForceClose(wcId)) return; // user already confirmed
    if (!dirtyState.is(wcId)) return; // clean — proceed
    event.preventDefault();
    const choice = dialog.showMessageBoxSync(window, {
      type: "question",
      buttons: ["Don't Save", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: "This document has unsaved changes.",
      detail: "If you don't save, your edits will be lost.",
    });
    if (choice === 0) {
      // Discard — force close on the second pass.
      dirtyState.markForceClose(wcId);
      window.destroy();
    }
    // A close canceled by a document also cancels the requested restart.
    if (choice === 1) installAfterQuit = undefined;
  });
  window.on("closed", () => {
    dirtyState.forget(wcId);
  });
}

function nativeDocumentOwner(filePath: string) {
  if (
    DESKTOP_LAUNCH.nativeChat === "preview" ||
    path.extname(filePath).toLowerCase() === ".svg"
  )
    return nativeDocuments;
}

async function openDocumentWindowForPath(filePath: string) {
  const owner = nativeDocumentOwner(filePath);
  if (!owner && !servicesSidecarInfo) {
    console.warn("[grida] cannot open file: services sidecar not ready");
    return;
  }
  try {
    const outcome = await RecentTarget.openPath(
      recentFiles,
      filePath,
      () => {}
    );
    if (!entryWindow?.isMain) {
      if (!pendingFiles.includes(filePath)) pendingFiles.push(filePath);
      return;
    }
    if (outcome.kind !== "available") {
      dialog.showErrorBox(
        "Couldn’t open file",
        localOpenFailureMessage(outcome, "file")
      );
      return;
    }
    const selected = outcome.target;
    if (selected.directory) {
      dialog.showErrorBox(
        "Couldn’t open file",
        localOpenFailureMessage(
          { kind: "invalid", name: RecentTarget.name(selected.path) },
          "file"
        )
      );
      return;
    }
    const previous = documentOpenings.get(selected.path) ?? Promise.resolve();
    const opening = previous.then(() =>
      openSelectedDocument(filePath, selected, owner)
    );
    const settled = opening.catch(() => {});
    documentOpenings.set(selected.path, settled);
    try {
      await opening;
    } finally {
      if (documentOpenings.get(selected.path) === settled)
        documentOpenings.delete(selected.path);
    }
  } catch (err) {
    // Surface, don't silently drop — a dropped open with no feedback is
    // exactly what made the "open while running" bug hard to diagnose.
    console.error("[grida] document registration failed:", err);
    dialog.showErrorBox(
      "Couldn't open file",
      localOpenFailureMessage(
        { kind: "unavailable", name: RecentTarget.name(filePath) },
        "file"
      )
    );
    return;
  }
}

/** Acquires the exact selection and publishes its window as one queued open. */
async function openSelectedDocument(
  filePath: string,
  selected: RecentTarget.Target,
  owner: NativeDocumentFiles | undefined
) {
  if (!entryWindow?.isMain) {
    if (!pendingFiles.includes(filePath)) pendingFiles.push(filePath);
    return;
  }
  if (!selected.parentIdentity)
    throw new Error("The selected document's folder is unavailable.");
  const expected = {
    identity: selected.identity,
    parentIdentity: selected.parentIdentity,
  };
  const docId = owner
    ? await owner.register(selected.path, expected)
    : await servicesSidecarClient.registerPath(selected.path, expected);

  // Auth or the selected file can change while registration is in flight.
  // Only this queued acquisition can publish or release an unowned grant.
  const verified = await RecentTarget.verify(selected);
  const existing = documentWindows.get(docId);
  if (!entryWindow?.isMain || !verified) {
    if (!existing || existing.isDestroyed()) owner?.release(docId);
    if (!entryWindow?.isMain) {
      if (!pendingFiles.includes(filePath)) pendingFiles.push(filePath);
    } else {
      dialog.showErrorBox(
        "Couldn’t open file",
        localOpenFailureMessage(
          { kind: "replaced", name: RecentTarget.name(selected.path) },
          "file"
        )
      );
    }
    return;
  }
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    return;
  }

  const window = open_document_window({
    app,
    base_url: RENDERER_BASE_URL,
    doc_id: docId,
    native: owner !== undefined,
    native_chat: nativeDesktopAgent !== undefined,
  });
  if (!entryWindow.registerSecondary(window)) {
    owner?.release(docId);
    return;
  }
  documentWindows.set(docId, window);
  documentSelections.set(window, selected);
  if (!owner) sidecarDocumentWindows.set(docId, window);
  const unwatch =
    owner &&
    ipc_sender.watchNavigation(window.webContents, () =>
      owner.invalidate(docId)
    );
  attach_dirty_close_handler(window);
  window.on("closed", () => {
    unwatch?.();
    if (documentWindows.get(docId) === window) {
      documentWindows.delete(docId);
      sidecarDocumentWindows.delete(docId);
      owner?.release(docId);
    }
  });

  // macOS proxy-icon in title bar. Safe to call cross-platform — Electron
  // no-ops on non-darwin.
  window.setRepresentedFilename(selected.path);
}

async function recordReadDocument(docId: string, sender: Electron.WebContents) {
  const window = documentWindows.get(docId);
  if (!window || window.webContents !== sender) return;
  const selected = documentSelections.get(window);
  if (!selected) return;
  documentSelections.delete(window);
  try {
    if (await RecentTarget.record(recentFiles, selected))
      app.addRecentDocument(selected.path);
  } catch (error) {
    if (documentWindows.get(docId) === window)
      documentSelections.set(window, selected);
    console.warn("[grida] Recent file could not be recorded.", error);
  }
}

async function openDesktopProject(
  source: DesktopProjects.Source
): Promise<void> {
  const window = entryWindow?.window;
  const projects = desktopProjects;
  if (!window || !projects || !windowAdmission.admits(window)) return;
  const current = () =>
    entryWindow?.window === window && windowAdmission.admits(window);
  try {
    const result = await projects.open(window, source, () => {
      if (!current()) throw new Error("Project open cancelled.");
    });
    if (!current() || result.kind === "cancelled") return;
    if (result.kind !== "opened") {
      dialog.showErrorBox(
        "Couldn’t open project",
        localOpenFailureMessage(result, "project")
      );
      return;
    }
    const { destination } = result;
    if (destination.kind === "film") {
      entryWindow?.focus();
      await window.loadURL(new URL(destination.href, RENDERER_BASE_URL).href);
    } else {
      const present =
        destination.kind === "canvas"
          ? focus_or_open_canvas_window
          : focus_or_open_workspace_window;
      present({
        app,
        workspace_id: destination.workspace.id,
        admission: windowAdmission,
      });
    }
    if ("path" in source)
      app.addRecentDocument(
        destination.kind === "film" ? source.path : destination.workspace.root
      );
  } catch (error) {
    if (!current()) return;
    console.warn("[grida] Couldn’t open the project.", error);
    dialog.showErrorBox(
      "Couldn’t open project",
      localOpenFailureMessage({ kind: "unavailable" }, "project")
    );
  }
}

function handleFilePath(filePath: string) {
  const isCanvas = open_handoff.isCanvasBundle(filePath);
  if (!isCanvas && !open_handoff.isSupportedFile(filePath)) {
    console.warn("[grida] unsupported file type:", filePath);
    return;
  }
  if (
    (!(isCanvas ? nativeFileWorkspaces : nativeDocumentOwner(filePath)) &&
      !servicesSidecarInfo) ||
    !startup_window.canDispatchLaunchIntent({
      app_ready: app.isReady(),
      entry_main: entryWindow?.isMain ?? false,
    })
  ) {
    if (!pendingFiles.includes(filePath)) pendingFiles.push(filePath);
    return;
  }
  if (isCanvas) void openDesktopProject({ path: filePath });
  else void openDocumentWindowForPath(filePath);
}

async function handleDeepLink(url: string): Promise<void> {
  const route = protocol_router.route(url);
  if (route.kind === "ignored") return;
  if (!app.isReady() || !entryWindow) {
    if (!pendingAuthCallbacks.includes(url)) pendingAuthCallbacks.push(url);
    return;
  }
  const completed = await runEntryOperationWithRetry(async () => {
    await entryWindow?.handleAuthCallback(route.callback_url);
  });
  if (!completed) {
    app.quit();
  }
}

app.on("open-file", (event, filePath) => {
  event.preventDefault();
  handleFilePath(filePath);
});

// Also pick up file args from the first-instance command line (Win/Linux).
// macOS delivers the opened document via `open-file` (above), not argv.
for (const open of open_handoff.fromArgv(process.argv)) {
  if (open.kind === "url") pendingAuthCallbacks.push(open.url);
  else pendingFiles.push(open.path);
}

app.on("second-instance", (_event, argv, _workingDirectory, additionalData) => {
  // Focus the controller-owned entry window, never an arbitrary Settings or
  // document window.
  if (entryWindow) entryWindow.focus();
  else desktopUpdates?.focus();
  // Prefer the forwarded `additionalData` — the secondary's captured opens.
  // This is the ONLY reliable channel on macOS, where the opened document
  // never appears in the second instance's argv (it arrives as an `open-file`
  // Apple Event the secondary collects, then forwards from its `ready`).
  // Fall back to parsing argv for the Win/Linux command-line case.
  const forwarded = open_handoff.decode(additionalData);
  const opens = forwarded.length > 0 ? forwarded : open_handoff.fromArgv(argv);
  for (const open of opens) {
    if (open.kind === "url") void handleDeepLink(open.url);
    else handleFilePath(open.path);
  }
});

// macOS deep-link arrival.
app.on("open-url", (event, url) => {
  event.preventDefault();
  void handleDeepLink(url);
});

// services sidecar info is set once on ready; stays in scope for `activate`,
// menu actions, and the file-handle path. The supervisor maintains
// the live reference internally for restart-on-crash continuity.
let servicesSidecarInfo: ServicesSidecarInfo | null = null;
function dispatchPendingLaunchIntents(): void {
  for (const filePath of pendingFiles.splice(0)) {
    handleFilePath(filePath);
  }
}

async function dispatchPendingAuthCallbacks(): Promise<void> {
  for (const url of pendingAuthCallbacks.splice(0)) {
    await handleDeepLink(url);
  }
}

async function openEntryWindowWithRetry(
  initialAuthUrl?: string
): Promise<boolean> {
  if (!entryWindow) return false;
  let callbackUrl: string | undefined;
  if (initialAuthUrl) {
    const route = protocol_router.route(initialAuthUrl);
    if (route.kind === "auth-callback") callbackUrl = route.callback_url;
  }
  return await runEntryOperationWithRetry(async () => {
    if (callbackUrl) {
      // Keep the same bounded callback intent until the controller succeeds.
      // PKCE codes are single-use, so a processed replay still fails safe and
      // the subsequent account probe remains authoritative.
      await entryWindow?.handleAuthCallback(callbackUrl);
      callbackUrl = undefined;
    } else {
      await entryWindow?.open();
    }
  });
}

async function runEntryOperationWithRetry(
  operation: () => Promise<void>
): Promise<boolean> {
  for (;;) {
    try {
      await operation();
      return true;
    } catch (error) {
      // Log only the failed stage. Raw navigation errors may include an auth code.
      const savedWorkUnavailable = error instanceof RendererDraftMigrationError;
      const accountUnavailable =
        error instanceof DesktopEntryWindow.AccountUnavailableError;
      console.error(
        savedWorkUnavailable
          ? "[grida] could not restore saved Desktop drafts"
          : accountUnavailable
            ? "[grida] could not verify the Grida account session"
            : "[grida] could not complete Desktop entry"
      );
      const result = await dialog.showMessageBox({
        type: "warning",
        message: savedWorkUnavailable
          ? "Grida couldn’t restore saved drafts"
          : "Grida couldn't connect",
        detail: savedWorkUnavailable
          ? "Your saved drafts are still on this device. Try again to finish restoring them."
          : "Check your internet connection, then try again. Your account has not been signed out.",
        buttons: ["Try Again", "Quit"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (result.response !== 0) return false;
    }
  }
}

app.on("ready", async () => {
  // GRIDA-SEC-004 — single-instance enforcement (deferred from module top;
  // see the comment near the imports). By `ready`, any launch-triggered
  // `open-file`/`open-url` has populated the pending queues, so a SECONDARY
  // instance forwards them to the primary via `additionalData` and quits here
  // — before starting a second sidecar or opening any window. The primary's
  // `second-instance` handler routes the forward.
  const isPrimary = app.requestSingleInstanceLock(
    open_handoff.encode([
      ...pendingFiles.map((path) => ({ kind: "file", path }) as const),
      ...pendingAuthCallbacks.map((url) => ({ kind: "url", url }) as const),
    ])
  );
  if (!isPrimary) {
    if (!app.isPackaged && process.env.NOTHING_HOST_BIN !== undefined) {
      console.error(
        "[grida] Grida Dev is already running. Quit it before launching with NOTHING_HOST_BIN."
      );
      app.exit(1);
    } else {
      app.quit();
    }
    return;
  }

  let profile: DesktopProfile;
  try {
    profile = DesktopProfile.resolve(app, DESKTOP_LAUNCH);
  } catch (error) {
    const diagnostic =
      error instanceof Error && configurationErrorMessage(error.message);
    if (!diagnostic) throw error;
    dialog.showErrorBox("Grida couldn’t start", diagnostic);
    app.quit();
    return;
  }
  const filmHost = await resolveFilmHost(profile);
  const bundledCommands = desktopCommands(profile.resourcesPath, filmHost);
  if (!app.isPackaged && process.env.NOTHING_HOST_BIN !== undefined) {
    if (!filmHost) {
      app.exit(1);
      return;
    }
    console.info("[grida] Nothing host", filmHost.executable);
  }
  const nativeProfile = profile.nativeChat === "preview";
  // Match the instance-lock boundary. Standard profiles can adopt their
  // prior sidecar history once without writing back to shared agent data.
  recentFiles = new RecentStore(profile.userData, {
    privateFile: process.platform === "win32" ? undefined : true,
    legacyDirectory: nativeProfile ? undefined : profile.agentData,
  });
  const rendererSession = bundledRendererSession();
  const rendererDirectory = path.join(
    app.getAppPath(),
    ".vite",
    "renderer",
    "desktop"
  );
  installBundledRenderer(rendererDirectory, EDITOR_BASE_URL);
  if (!app.isPackaged && process.env.GRIDA_DESKTOP_RENDERER_HOT === "1") {
    const stop = watchRendererReload(rendererDirectory, {
      session: rendererSession,
      admits: (window) => !!entryWindow?.ipcRoleFor(window),
      shouldDefer: (window) =>
        dirtyState.is(window.webContents.id) ||
        hasNativeChatWindowHandoff(window) ||
        browserHost?.hasLiveGuests(window) === true,
    });
    app.once("will-quit", stop);
  }
  const modelCatalogue = new ModelCatalogueStore({
    directory: profile.catalogueDirectory,
    fetch: net.fetch,
    offline: process.env.GRIDA_AGENT_DISABLE_MODELS_FETCH === "1",
  });
  app.once("will-quit", () => modelCatalogue.dispose());
  if (profile.isPackaged && !profile.isInsiders && !nativeProfile) {
    const version = app.getVersion();
    desktopUpdates = new DesktopUpdates({
      version,
      origin: profile.editorBaseUrl,
      requestSupportPolicy: requestDesktopSupportPolicy,
      linuxRelease:
        process.platform === "linux"
          ? () => DesktopLinuxUpdates.latestVersion(process.arch, net.fetch)
          : undefined,
      openExternal: (url) => shell.openExternal(url),
      restart: requestDesktopUpdateRestart,
      installFailed: desktopUpdateInstallFailed,
      showError: (title, message) => dialog.showErrorBox(title, message),
      feed:
        process.platform === "darwin" || process.platform === "win32"
          ? new DesktopUpdateFeed(
              autoUpdater,
              version,
              process.platform,
              process.arch
            )
          : undefined,
    });
    // Check after single-instance acquisition and before any hosted window,
    // account callback, sidecar, or local document is admitted.
    if (!(await desktopUpdates.admitStartup())) {
      if (!installAfterQuit && !installingUpdate) app.quit();
      return;
    }
    desktopUpdates.startBackgroundChecks();
  }

  // Capture the login-shell environment alongside renderer startup.
  void NativeCommandProfiles.programEnvironment();
  const ordinaryNativeChat = profile.nativeChat === "ordinary";
  let externalProfile: string | undefined;
  try {
    externalProfile = NativeExternalRuns.launchProfile(
      process.argv,
      nativeProfile
    );
  } catch {
    dialog.showErrorBox(
      "External agent could not start",
      "Use one trusted launch profile with an isolated Linux workspace."
    );
    app.quit();
    return;
  }
  if (USE_DEV_INSIDERS_BRANDING && process.platform === "darwin") {
    app.dock?.setIcon(create_runtime_app_icon());
  }

  const startupBootstrap = startup_window.bootstrap({
    pending_files: pendingFiles.length,
  });
  const accountSession = new DesktopAccountSession({
    base_url: profile.editorBaseUrl,
    fetch: async (url, init) =>
      (await session.defaultSession.fetch(url, init)) as Response,
  });
  const hostedAccount = new HostedAccountWindows(profile.editorBaseUrl);
  const workbenchServices = new DesktopWorkbenchServices(
    profile.editorBaseUrl,
    accountSession,
    (url, init) => session.defaultSession.fetch(url, init)
  );
  let chatIpc: NativeChatIpc | undefined;
  const chatNavigation = {
    ...windowAdmission,
    focusGrida: (window: BrowserWindow, id: string, valid: () => boolean) =>
      localAgents?.focusGrida(window, id, valid),
    chatPresentation: (
      ...args: Parameters<NativeChatIpc["chatPresentation"]>
    ) => chatIpc?.chatPresentation(...args),
  };
  const onNativeLifecycle = (
    workspaceId: string,
    event: NativeChatLifecycle,
    current: () => boolean,
    profileId?: string
  ) =>
    notifyNativeChat(
      workspaceId,
      event,
      chatNavigation,
      current,
      profileId
    ).catch(() =>
      console.warn("[agent-notifications] Could not deliver notification")
    );
  let workspaceCatalog: NativeWorkspaceCatalog | undefined;
  let documentWorkers: ReturnType<typeof nativeWorkspaceMedia>;
  let desktopPreferences: DesktopPreferences;
  let chatOutputs: NativeChatOutputs | null = null;
  const reviewChatGptImages =
    !app.isPackaged && process.env.GRIDA_DESKTOP_REVIEW_CHATGPT_IMAGES === "1";
  const reviewImageReference =
    (workspace: { id: string; root: string }): ImageReferenceReview =>
    ({ signal, model, provider, source }) => {
      const destination =
        provider === "chatgpt-subscription"
          ? "ChatGPT Subscription"
          : provider === "openrouter"
            ? "OpenRouter"
            : "Vercel AI Gateway";
      const input =
        source.kind === "workspace"
          ? `the captured PNG from ${path.join(workspace.root, source.path)}`
          : "the PNG attached to this turn";
      return workspaceReview.confirm(workspace.id, signal, {
        message: `Send the reference PNG to ${destination}?`,
        detail:
          provider === "chatgpt-subscription"
            ? `This edit sends ${input} to ChatGPT and uses your ChatGPT plan.`
            : `${destination} will receive ${input} to generate an image with ${model}.`,
        accept: "Send PNG",
      });
    };
  const prepareChatOutputs = async () => {
    try {
      const home = await fs.realpath(profile.userHome);
      const outputs = new NativeChatOutputs(
        DesktopProfile.generatedOutputsDirectory(home)
      );
      await outputs.prepareRoot();
      chatOutputs = outputs;
    } catch {
      console.warn("[grida] Chat image storage is unavailable");
    }
  };
  const prepareChatMedia = async () => {
    if (chatMedia || !chatOutputs) return;
    try {
      chatMedia = await FxChatMedia.open({
        resourcesPath: profile.resourcesPath,
        directory: DesktopProfile.fxImageDirectory(profile.userData),
        providerHome: profile.providerHome,
        catalogue: () => modelCatalogue.view(),
        network: nativeAgentByokSettings().network,
        outputs: chatOutputs,
        ...(reviewChatGptImages && {
          chatgptImages: () => nativeDesktopAgent?.chatgptImages,
        }),
      });
    } catch {
      console.warn("[grida] Hosted FX chat media is unavailable");
    }
  };
  const imageRouteSettings = (): ImageRouteSettings => ({
    provider: () =>
      desktopPreferences
        ? desktopPreferences.getImageGenerationProvider()
        : null,
    catalogue: () => modelCatalogue.view(),
    providerHome: profile.providerHome,
    directory: DesktopProfile.fxImageDirectory(profile.userData),
    chatOutputs,
    media: chatMedia,
    reviewChatGptImages,
    reviewCommand: workspaceReview.confirm.bind(workspaceReview),
  });
  if (nativeProfile) {
    try {
      const provider = await NativeDesktopProfile.configure(app, profile);
      profile = await NativeDevelopmentResources.prepare(profile);
      await prepareChatOutputs();
      configureServicesSidecar({
        ...profile,
        catalogue: () => modelCatalogue.view(),
      });
      await prepareChatMedia();
      const mcp = await NativeMcpLaunch.configure(
        process.argv,
        profile.userData,
        provider
      );
      workspaceCatalog = nativeWorkspaceCatalog(profile);
      const catalog = workspaceCatalog;
      documentWorkers = nativeWorkspaceMedia(profile);
      const workers = documentWorkers;
      const routes = imageRouteSettings();
      const retainedOutputs = routes.chatOutputs;
      {
        const options = {
          provider,
          library: workbenchServices,
          bundledCommands,
          mcp,
          onLifecycle: onNativeLifecycle,
          openExternal: (url: string) => shell.openExternal(url),
          workspaceCatalogRoot: path.dirname(catalog.directory),
          workspaceGrant: catalog.fileGrant.bind(catalog),
          imagePlacement:
            workers && retainedOutputs
              ? (
                  workspace: ConstructorParameters<
                    typeof NativeImagePlacement
                  >[0]
                ) =>
                  new NativeImagePlacement(workspace, {
                    catalog,
                    workers,
                    chatOutputs: retainedOutputs,
                    review: ({ workspace, relative, signal }) =>
                      workspaceReview.confirm(workspace.workspaceId, signal, {
                        message: "Place this generated file in the workspace?",
                        detail: path.join(workspace.root, relative),
                        accept: "Place file",
                      }),
                  })
              : undefined,
          reviewImageReference,
          chatTitles: true,
          chatGptImages: reviewChatGptImages,
          modelCatalogue,
          imageRouteSettings: routes,
        };
        nativeDesktopAgent = await NativeDesktopAgent.prepareFresh(
          accountSession,
          profile.resourcesPath,
          options
        );
      }
      await workspaceCatalog.initialize();
      if (externalProfile) {
        const profileFile = externalProfile;
        nativeExternalRuns = await workspaceCatalog.openExternalRuns((access) =>
          NativeExternalRuns.open({
            ...access,
            profileFile,
            resourcesPath: profile.resourcesPath,
            packaged: app.isPackaged,
          })
        );
      }
      if (documentWorkers) {
        nativeFileWorkspaces = workspaceCatalog;
        nativeDocuments = new NativeDocumentFiles(
          workspaceCatalog.fileProtectionPaths(),
          profile.userHome,
          documentWorkers,
          path.join(profile.userData, "document-identities")
        );
      }
      servicesSidecarClient.setWorkspaceCatalog(workspaceCatalog, {
        workers: documentWorkers,
        protectedRoots: NativeDesktopProfile.protectedRoots(app),
      });
      if (process.argv.includes("--native-chat")) {
        const catalog = workspaceCatalog;
        nativeEditorMcp = await NativeEditorMcpExport.start(
          process.argv,
          profile.userData,
          profile.resourcesPath,
          {
            editorOrigin: RENDERER_BASE_URL,
            admits: (sender) => {
              const window = BrowserWindow.fromWebContents(sender);
              return (
                window !== null && entryWindow?.ipcRoleFor(window) === "main"
              );
            },
            workspaceRoot: async (id) => (await catalog.fileGrant(id)).root,
            browserLease: (sender, frame, requireCurrent) =>
              browserTools?.lease(sender, frame, requireCurrent),
          }
        );
      }
    } catch {
      dialog.showErrorBox(
        externalProfile
          ? "External agent could not start"
          : "Chat could not start",
        externalProfile
          ? "Check the private launch profile, registered workspace, and installed sandbox helper."
          : "Use a private temporary root with separate directories for --user-data-dir, GRIDA_AGENT_USER_DATA, and GRIDA_HOME."
      );
      app.quit();
      return;
    }
  } else {
    try {
      profile = await NativeDevelopmentResources.prepare(profile);
    } catch {
      dialog.showErrorBox(
        "Grida couldn’t start",
        "The native development tools couldn’t be staged. Start Grida with the Desktop development command to rebuild the tools, then check the browser profile directory if the problem persists."
      );
      app.quit();
      return;
    }
    configureServicesSidecar({
      ...profile,
      catalogue: () => modelCatalogue.view(),
    });
    nativeDocuments = ordinarySelectedSvgFiles(profile);
    if (ordinaryNativeChat) {
      try {
        await prepareChatOutputs();
        await prepareChatMedia();
        const protection = NativeDesktopProfile.ordinaryChatProtection(app);
        nativeDesktopAgent = await NativeDesktopAgent.prepareOrdinary(
          accountSession,
          profile.resourcesPath,
          protection,
          {
            onLifecycle: onNativeLifecycle,
            bundledCommands,
            library: workbenchServices,
            openExternal: (url) => shell.openExternal(url),
            chatTitles: true,
            chatGptImages: reviewChatGptImages,
            ...(chatMedia && { reviewImageReference }),
            modelCatalogue,
            imageRouteSettings: imageRouteSettings(),
          }
        );
        nativeDocuments = ordinarySelectedSvgFiles(
          profile,
          nativeDesktopAgent.documentIdentitiesDirectory,
          protection.workspace
        );
      } catch {
        dialog.showErrorBox(
          "Chat could not start",
          "Grida could not prepare chat storage for this Desktop profile. Relaunch the app or report this issue."
        );
        app.quit();
        return;
      }
    }
  }
  await modelCatalogue.start();
  let chatSelections: NativeChatSelections | undefined;
  try {
    desktopPreferences = await DesktopPreferences.open({
      user_data_path: profile.userData,
    });
    if (nativeDesktopAgent) {
      chatSelections = await openNativeChatSelections(
        nativeDesktopAgent,
        profile.userData
      );
    }
  } catch {
    console.error("[grida] desktop preferences could not be read");
    dialog.showErrorBox(
      "Grida couldn't start",
      "Desktop preferences could not be read. Check that Grida can access its application data, then relaunch the app."
    );
    app.quit();
    return;
  }
  let markAuthenticatedEntryReady!: () => void;
  const authenticatedEntryReady = new Promise<void>((resolve) => {
    markAuthenticatedEntryReady = resolve;
  });
  const filmChatAvailable = !!nativeDesktopAgent;
  const projectHistory = new ProjectHistory(
    profile.userData,
    servicesSidecarClient.listWorkspaces
  );
  const projectProtectedRoots = new ProtectedRoots([
    profile.userData,
    ...(workspaceCatalog?.fileProtectionPaths() ??
      NativeDesktopProfile.ordinaryChatProtection(app).workspace),
  ]);
  const videoEditor = filmHost
    ? new VideoEditorHost(
        filmHost,
        windowAdmission.admits,
        filmChatAvailable,
        async (id) => {
          const entry = await projectHistory.find(id);
          if (
            entry?.kind === "film" &&
            !projectProtectedRoots.overlaps(entry.path)
          )
            return entry.path;
        }
      )
    : undefined;
  if (videoEditor) configureVideoEditor({ chatAvailable: filmChatAvailable });
  desktopProjects = new DesktopProjects(
    projectHistory,
    servicesSidecarClient.workspaces,
    projectProtectedRoots,
    async (window, action) => {
      const creating = action === "create";
      const result = await dialog.showOpenDialog(window, {
        title: creating
          ? "Choose a Folder for the New Project"
          : "Open Video Project",
        buttonLabel: creating ? "Create Project" : "Open Project",
        properties: creating
          ? ["openDirectory", "createDirectory"]
          : ["openDirectory", "openFile"],
      });
      return result.canceled ? undefined : result.filePaths[0];
    },
    refresh_recent_menu,
    videoEditor
  );
  let rendererMigration: Promise<void> | undefined;
  entryWindow = new DesktopEntryWindow({
    app,
    base_url: RENDERER_BASE_URL,
    account: accountSession,
    hosted_account: {
      base_url: profile.editorBaseUrl,
      exchange: (url) => accountSession.exchange(url),
      readLegacyOnboarding: () => hostedAccount.readLegacyOnboarding(),
      closeAccount: () => hostedAccount.closeAccount(),
    },
    preferences: desktopPreferences,
    startup_main_path:
      !agentsFactory && startupBootstrap === "restore-last-workspace"
        ? "/desktop/welcome?startup=restore-last-workspace"
        : "/desktop/welcome",
    before_authenticated_entry: async () => {
      await authenticatedEntryReady;
      rendererMigration ??= migrateHostedRendererDrafts(
        profile.editorBaseUrl
      ).catch(() => {
        rendererMigration = undefined;
        throw new RendererDraftMigrationError();
      });
      await rendererMigration;
    },
    clear_hosted_session: async () => {
      nativeEditorMcp?.revoke();
      // A failed service cleanup must not let a new account enter while
      // another service is still retiring work from the previous account.
      const outcomes = await Promise.allSettled([
        localAgents?.clear(),
        workbenchServices.clearGateway(),
        nativeDesktopAgent?.clearAccount(),
        nativeExternalRuns?.close(),
      ]);
      if (outcomes.some((outcome) => outcome.status === "rejected"))
        console.error("[grida] account cleanup could not be verified");
    },
    on_role_change: (role) => {
      if (role !== "main") {
        void localAgents?.clear().catch(() => {
          console.error("[grida] local agent shutdown could not be verified");
        });
        browserHost?.closeAll();
        videoEditor?.close();
      }
      refresh_recent_menu();
      if (role === "main") {
        dispatchPendingLaunchIntents();
      }
    },
  });

  // Native-OS IPC handlers are needed before any window opens —
  // otherwise the renderer's first bridge call races the registration.
  const native = nativeDesktopAgent;
  const chatCatalog = createDesktopChatCatalog(native, profile.resourcesPath);
  const archives = createDesktopArchives(native, profile.resourcesPath);
  if (agentsFactory && native && ordinaryNativeChat) {
    localAgents = agentsFactory({
      profile,
      navigation: windowAdmission,
      projects: desktopProjects,
      preferences: desktopPreferences,
      onboarding: (window) => entryWindow?.ipcRoleFor(window) === "onboarding",
      openAgentSettings: () =>
        open_or_focus_settings(app, windowAdmission, "agents"),
      catalog: chatCatalog,
      archives,
      admits: windowAdmission.admits,
      subject: () => accountSession.currentSubject(),
      followUp: () =>
        native.personalization.personalizationSnapshot.followUpBehavior ??
        "queue",
      browserTools: () => browserTools,
    });
  }
  if (native && chatCatalog && chatSelections) {
    const route = native.bindChatRoutes(
      chatCatalog.live,
      chatSelections,
      () => entryWindow?.isMain === true
    );
    if (process.env.GRIDA_DESKTOP_CHAT_CLI === "1") {
      try {
        nativeChatCli = await NativeChatCli.start(
          native.catalogRegistryDirectory,
          route
        );
      } catch {
        console.warn("[grida] The local chat socket is unavailable");
      }
    }
  }
  try {
    browserHistory = await BrowserHistory.open(profile.userData);
  } catch {
    console.warn("[grida] browser history is unavailable");
  }
  const voice = new VoiceService(desktopPreferences);
  let toolsWindow: BrowserWindow | undefined;
  installVoiceMicrophonePolicy({
    session: rendererSession,
    editorOrigin: RENDERER_BASE_URL,
    admitted: (sender) => {
      const window = BrowserWindow.fromWebContents(sender);
      return (
        window?.webContents === sender &&
        (entryWindow?.ipcRoleFor(window) === "main" ||
          !!localAgents?.ownsPopup(window))
      );
    },
    ready: () => isDesktopVoiceReady(voice.getSettings()),
  });
  browserHost = registerIpcHandlers({
    profile,
    updates: desktopUpdates,
    chat_outputs: chatOutputs ?? undefined,
    workbench_services: workbenchServices,
    start_account_sign_in: async () => {
      const url = await accountSession.signInUrl();
      if (entryWindow?.role === "sign-in") await shell.openExternal(url);
    },
    open_account: async () => {
      await entryWindow?.reconcile();
      await hostedAccount.open(() => entryWindow?.isMain === true);
    },
    open_organization_setup: () =>
      shell.openExternal(
        new URL("/organizations/new", profile.editorBaseUrl).href
      ),
    on_native_chat: (chat) => {
      chatIpc = chat;
    },
    browser_history: browserHistory,
    on_browser_tools: (tools) => {
      browserTools = tools;
    },
    browser_downloads: new BrowserDownloads(
      profile.userData,
      app.getPath("downloads")
    ),
    resolve_ipc_role: (window) =>
      entryWindow?.ipcRoleFor(window) ??
      (localAgents?.ownsPopup(window) ? "voice-composer" : null),
    open_settings: (section) =>
      open_or_focus_settings(app, windowAdmission, section),
    projects: desktopProjects,
    video_projects: videoEditor,
    open_tools: () => {
      if (toolsWindow && windowAdmission.admits(toolsWindow)) {
        if (toolsWindow.isMinimized()) toolsWindow.restore();
        toolsWindow.focus();
        return;
      }
      if (!windowAdmission.can_open() || !getServicesSidecarInfo()) {
        throw new Error("tools window unavailable");
      }
      const window = create_desktop_window({
        app,
        base_url: RENDERER_BASE_URL,
        urlPath: "/desktop/tools",
        title: "Grida Tools",
      });
      if (!windowAdmission.register(window)) return;
      toolsWindow = window;
      window.once("closed", () => {
        if (toolsWindow === window) toolsWindow = undefined;
      });
    },
    voice,
    archives,
    chat_catalog: chatCatalog,
    open_restored_chat: (workspaceId, sessionId) =>
      focusNativeChat(workspaceId, { sessionId }, windowAdmission),
    open_chat_reference: (workspaceId, sessionId, current) =>
      windowAdmission.can_open() &&
      current() &&
      focusNativeChat(workspaceId, { sessionId }, windowAdmission, current),
    open_native_chat_window: (workspaceId, target, event, current) =>
      openNativeChatWindow(workspaceId, target, chatNavigation, event, current),
    global_hooks: native?.globalHooks,
    personalization: native?.personalization,
    chat_image_generation: native && {
      preferences: desktopPreferences,
      availableProviders: () =>
        NativeImageRoutes.availableProviders(imageRouteSettings()),
      chatgptSubscription: async () =>
        NativeImageRoutes.chatgptSubscription(imageRouteSettings()),
    },
    recent_files: recentFiles,
    native_chat_disabled: !native,
    native_chat_selections: chatSelections,
    document_files: nativeDocuments,
    native_external_agent: nativeExternalRuns,
    resolve_document_window: (id) => documentWindows.get(id),
    resolve_sidecar_document_window: (id) => sidecarDocumentWindows.get(id),
    document_read: recordReadDocument,
    publish_workspace_surfaces: (event, snapshot, viewId) =>
      nativeEditorMcp?.publish(event, snapshot, viewId) ??
      Promise.resolve(false),
    retire_workspace_surfaces: (event, viewId) =>
      nativeEditorMcp?.retireView(event, viewId),
    ...(native && {
      ...nativeWorkspaceChatIpc(native, profile.resourcesPath),
      resolve_welcome_chat_workspace: (workspaceId) =>
        native.welcomeWorkspace(workspaceId),
      forget_native_workspace: (workspaceId) => {
        const removal = native.forgetWorkspace(workspaceId);
        return localAgents?.forget(workspaceId, removal) ?? removal;
      },
      resolve_native_deck: workspaceCatalog
        ? workspaceCatalog.rootDeck.bind(workspaceCatalog)
        : ordinaryNativeChat
          ? native.rootDeck.bind(native)
          : undefined,
      native_nested_deck_chat:
        workspaceCatalog || ordinaryNativeChat
          ? {
              grant: workspaceCatalog
                ? workspaceCatalog.nestedDeck.bind(workspaceCatalog)
                : native.nestedDeck.bind(native),
              current: (parent, key) => native.currentNestedDeck(parent, key),
              ensure: (grant, requireCurrent) =>
                native.ensureNestedDeck(grant, requireCurrent),
              close: (key) => native.closeNestedDeck(key),
            }
          : undefined,
      native_document_chat: {
        current: (key) => native.currentDocument(key),
        ensure: (key, requireCurrent) =>
          native.ensureDocument(key, requireCurrent),
        close: (key) => native.closeDocument(key),
      },
    }),
    on_onboarding_complete: async ({ window, workspace_id: workspaceId }) => {
      try {
        await entryWindow?.completeOnboarding(window, workspaceId);
      } catch {
        const recovered = await runEntryOperationWithRetry(async () => {
          await entryWindow?.reconcile({ focus: true });
        });
        if (!recovered) app.quit();
        throw new Error("onboarding completion could not be finalized");
      }
    },
    on_account_sign_out: async ({ window }) => {
      if (!entryWindow) throw new Error("entry window is unavailable");
      let result: { close_sender_after_reply: boolean };
      try {
        result = await entryWindow.signOut(window);
      } catch (error) {
        if (error instanceof DesktopEntryWindow.SignOutCancelledError) {
          throw error;
        }
        const recovered = await runEntryOperationWithRetry(async () => {
          await entryWindow?.reconcile({ focus: true });
        });
        if (!recovered) app.quit();
        if (
          recovered &&
          entryWindow?.role === "sign-in" &&
          window !== entryWindow.window
        ) {
          destroyAfterIpcReply(window);
        }
        throw new Error("account sign-out could not be finalized");
      }
      if (result.close_sender_after_reply) {
        destroyAfterIpcReply(window);
      }
    },
  });

  // Start the local sidecar in parallel, but do not let it—or provider
  // approval UI—sit in front of the required Grida account entry flow.
  const sidecarStartup = (async (): Promise<boolean> => {
    try {
      servicesSidecarInfo = await startServicesSidecar(
        workspaceCatalog?.directory
      );
      console.log(
        `[grida] services sidecar ready on 127.0.0.1:${servicesSidecarInfo.port}`
      );
      // Now that the sidecar is up, serve `grida-workspace://` media requests
      // by proxying to its streamed `/workspaces/file` route.
      handleWorkspaceMediaProtocol(
        workspaceCatalog,
        documentWorkers,
        rendererSession.protocol
      );
      markAuthenticatedEntryReady();
      return true;
    } catch (err) {
      console.error("[grida] services sidecar failed to start:", err);
      dialog.showErrorBox(
        "Grida couldn't start",
        "Grida's background service failed to start. Relaunch the app or report this issue."
      );
      app.quit();
      return false;
    }
  })();

  // A cold-start callback enters through the hidden controller window before
  // any ordinary role is shown, avoiding a sign-in flash between the system
  // browser and the authenticated destination.
  const initialAuthCallback = pendingAuthCallbacks.shift();
  if (!(await openEntryWindowWithRetry(initialAuthCallback))) {
    app.quit();
    return;
  }

  if (!(await sidecarStartup)) return;

  // Populate File ▸ Open Recent now that the sidecar can answer `workspaces.list`
  // (the module-top menu was built before it was up).
  refresh_recent_menu();

  // Account callbacks are control-plane events: drain them independently of
  // onboarding/work admission. Work files drain from the controller's `main`
  // transition.
  await dispatchPendingAuthCallbacks();
  if (entryWindow.isMain) {
    dispatchPendingLaunchIntents();
  }
});

app.on("window-all-closed", () => {
  // macOS keeps the app alive (`activate` re-opens a window); Win/Linux quit.
  // The startup gate closes its local recovery window before opening the
  // canonical entry window. That handoff still belongs to the ready handler.
  if (process.platform !== "darwin" && (entryWindow || !desktopUpdates)) {
    app.quit();
  }
});

app.on("activate", () => {
  if (!servicesSidecarInfo || !entryWindow) {
    desktopUpdates?.focus();
    return;
  }
  void entryWindow.reconcile({ focus: true }).catch((error) => {
    console.warn("[grida] account revalidation failed:", error);
    entryWindow?.focus();
  });
});

app.once("will-quit", () => {
  // A dirty window can cancel quit. Keep shared services available until
  // Electron confirms that all windows have closed.
  desktopUpdates?.stopBackgroundChecks();
  stopServicesSidecar();
  disposeAllTerminals();
  void disposeAllWorkspaceWatches();
});

app.on("will-quit", (event) => {
  if (accountRevalidationTimer) {
    clearTimeout(accountRevalidationTimer);
    accountRevalidationTimer = null;
  }
  entryWindow?.beginShutdown();
  if (
    (!localAgents &&
      !nativeDesktopAgent &&
      !nativeEditorMcp &&
      !nativeExternalRuns &&
      !chatMedia &&
      !browserHistory) ||
    nativeQuitReady
  ) {
    if (installAfterQuit) {
      const install = installAfterQuit;
      installAfterQuit = undefined;
      installingUpdate = true;
      event.preventDefault();
      setImmediate(install);
    }
    return;
  }
  event.preventDefault();
  nativeQuitDrain ??= Promise.allSettled([
    localAgents?.close(),
    browserHistory
      ?.flush()
      .catch(() => console.warn("[grida] browser history could not be saved")),
    nativeChatCli?.close(),
    nativeDesktopAgent?.close(),
    chatMedia?.close(),
    nativeEditorMcp?.close(),
    nativeExternalRuns?.close(),
  ])
    .then((outcomes) => {
      if (outcomes.some((outcome) => outcome.status === "rejected"))
        console.error("[grida] local agent shutdown could not be verified");
    })
    .finally(() => {
      nativeQuitReady = true;
      // Electron still handles the canceled quit while a fast drain settles
      // in microtasks. Retry after the native event has returned.
      setImmediate(() => app.quit());
    });
});
