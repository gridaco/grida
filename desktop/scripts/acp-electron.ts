// Opt-in development app with separate preferences and no Grida account session.
import { isDesktopVoiceReady } from "@grida/desktop-bridge";
import { startGridaChat } from "./acp-native";
import { registerAgentPreferences } from "./acp-agent-preferences";
import { createDesktopChatNavigation } from "../src/main/desktop-chat-navigation";
import { registerProjectChat } from "./acp-project-ipc";
import { isNativeChatWindowUrl } from "../src/bridge/native-chat-window";
import { DesktopPreferences } from "../src/main/desktop-preferences";
import { VoiceService } from "../src/main/voice";
import { installVoiceMicrophonePolicy } from "../src/main/voice-microphone";
import type { DesktopIpcRole } from "../src/main/ipc-admission";
import { app, dialog, Menu, BrowserWindow } from "electron";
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
import { attendLocalChat, createChatSession, focusGrida } from "./acp-project";
import type { DesktopBrowserTools } from "../src/main/desktop-browser-tools";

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
const workers = new WorkspaceFileWorkers(path.join(__dirname, "extensions"));
type Binding = Parameters<typeof createChatSession>[1];
let active:
  | (ReturnType<typeof createChatSession> & {
      binding: Binding;
      detached: boolean;
    })
  | undefined;
let videoEditor: VideoEditorHost | undefined;
let grida: Awaited<ReturnType<typeof startGridaChat>> | undefined;
const gridaWindows = new Set<BrowserWindow>();
let stopping = false;
let changing = false;
let draining = Promise.resolve(true);

function revoke() {
  const previous = active;
  active = undefined;
  // The development window keeps just one project, even on Back or Forward.
  videoEditor?.close();
  if (previous) {
    for (const popup of gridaWindows) if (!popup.isDestroyed()) popup.destroy();
    gridaWindows.clear();
    draining = Promise.all([
      previous.session.close(),
      grida?.native.clearAccount(),
    ]).then(
      ([closed]) => closed,
      () => false
    );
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
  const preferences = await DesktopPreferences.open({
    user_data_path: browser,
  });
  const voice = new VoiceService(preferences);
  let settings: BrowserWindow | undefined;
  function role(window: BrowserWindow): DesktopIpcRole | null {
    if (stopping || window.isDestroyed() || window.webContents.isDestroyed())
      return null;
    const url = window.webContents.getURL();
    if (window.webContents.mainFrame.url !== url) return null;
    if (window === settings) {
      if (url === BUNDLED_RENDERER_BASE_URL + "/desktop/settings#models")
        return "model-settings";
      if (url === BUNDLED_RENDERER_BASE_URL + "/desktop/settings#voice")
        return "voice-settings";
      if (
        url ===
        BUNDLED_RENDERER_BASE_URL + "/desktop/settings#personalization"
      )
        return "follow-up-settings";
      return null;
    }
    if (
      active?.project.window === window &&
      !active.detached &&
      url === active.project.url
    )
      return "main";
    if (
      active?.project.chat.gridaSelected &&
      gridaWindows.has(window) &&
      url.startsWith(BUNDLED_RENDERER_BASE_URL + "/desktop/workspace?")
    ) {
      const target = new URL(url);
      if (
        isNativeChatWindowUrl(target) &&
        target.searchParams.get("id") === active.project.id
      )
        return "main";
    }
    return active?.project.windows.ownsChatWindow(window)
      ? "voice-composer"
      : null;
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
  const filmHost = await resolveFilmHost({
    isPackaged: true,
    resourcesPath: path.join(__dirname, "extensions"),
  });
  if (filmHost) configureVideoEditor({ chatAvailable: true });
  // GRIDA-SEC-004 / GRIDA-SEC-008 / GRIDA-SEC-014 — only the native Grida host
  // gets the development profile's services. Neither CLI is a fallback.
  const admitted = () => !!active && !stopping;
  const currentProject: Binding["current"] = (project) =>
    active?.project === project && role(project.window) === "main";
  const chatNavigation = createDesktopChatNavigation({
    allowReopen: false,
    accepts: (id, sender) => {
      const project = active?.project;
      return (
        !stopping &&
        project?.id === id &&
        (!sender ||
          (project.chat.gridaSelected && project.window.webContents === sender))
      );
    },
    can_open: admitted,
    admits: (owner) => role(owner) === "main",
    register: (popup) => {
      if (stopping || !active?.project.chat.gridaSelected) return false;
      gridaWindows.add(popup);
      popup.once("closed", () => gridaWindows.delete(popup));
      return true;
    },
    focus_entry: () => active?.project.window.focus(),
    focusGrida: (owner, id, valid) => {
      const project = active?.project;
      if (project?.window === owner)
        focusGrida(project, id, currentProject, valid);
    },
  });
  grida = await startGridaChat(
    profile,
    filmHost,
    admitted,
    chatNavigation.onLifecycle
  );
  const { availability } = grida;
  const { personalization, chat_catalog } = grida.ipc;
  await personalization.getPersonalization().catch(() => {});
  personalization.onPersonalizationChange(() =>
    active?.project.chat.refreshFollowUp()
  );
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
  browserHost = registerIpcHandlers({
    chat_navigation: chatNavigation,
    on_browser_tools: (tools) => {
      browserTools = tools;
    },
    ...grida.ipc,
    video_projects: videoEditor,
    voice,
    resolve_ipc_role: role,
    open_settings: (section) => {
      if (section === "voice" || section === "models") openSettings(section);
    },
    open_tools: () => {},
  });

  registerAgentPreferences({
    preferences,
    bundle: __dirname,
    directory: history,
    role: (owner) => {
      if (stopping) return;
      if (owner === settings) return "settings";
      const current = role(owner);
      if (current === "main") return "main";
      if (current === "voice-composer") return "popup";
    },
    open: () => openSettings("agents"),
  });

  function openSettings(section?: "models" | "voice" | "agents") {
    if (stopping) return;
    if (settings && !settings.isDestroyed()) {
      if (section && !settings.webContents.getURL().endsWith("#" + section)) {
        void settings.loadURL(
          BUNDLED_RENDERER_BASE_URL + "/desktop/settings#" + section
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
      section: section ?? "voice",
    });
  }

  const current = () => {
    if (!active || active.detached || stopping)
      throw new Error("Inactive workspace");
    return active.project;
  };
  registerProjectChat({
    ensure: current,
    resolve: current,
    current: currentProject,
    nativePopup: (_project, popup) =>
      gridaWindows.has(popup) && role(popup) === "main",
    editor: (event) =>
      event.sender === contents ? active?.project.chat : undefined,
    catalog: chat_catalog,
    archives: grida.ipc.archives,
    find: (id) => catalog.find(id),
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
      location = directory;
      const binding: Binding = {
        window,
        url,
        video: video?.film,
        current: currentProject,
        resolveGrant: () => catalog.fileGrant(workspace.id),
      };
      let click = 0;
      const opened = createChatSession(
        {
          displayName: grant.root === scratch ? playgroundName : workspace.name,
          grant,
          file: path.join(history, key + ".json"),
          bundle: __dirname,
          workers,
          authorized: () => !stopping && !window.isDestroyed(),
          availability,
          catalog: chat_catalog,
          attend(target) {
            const project = active?.project;
            if (!project || active?.session !== opened.session) return;
            const request = ++click;
            const valid = () => click === request && binding.current(project);
            void project.windows
              .checkProject(() => {
                if (!valid()) throw new Error("Inactive workspace");
              })
              .then(() => {
                if (!valid()) return;
                app.focus({ steal: true });
                attendLocalChat(project, target, valid);
              })
              .catch(() => {
                // A notification cannot revive an inactive directory.
              });
          },
          followUp: () =>
            personalization.personalizationSnapshot.followUpBehavior ?? "queue",
          browserTools: () => browserTools,
        },
        binding
      );
      active = { ...opened, binding, detached: false };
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
    if (main && active && url !== active.project.url && !changing) {
      void revoke();
      void choose();
    }
  });
  function detachDocument() {
    if (!active || active.detached) return;
    active.detached = true;
    active.session.detach(active.project, true);
  }
  contents.on("render-process-gone", detachDocument);
  contents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) detachDocument();
    // A reload of the same bundled workspace retains the current grant.
    // Leave it immediately on any other main-frame navigation.
    if (
      details.isMainFrame &&
      !details.isSameDocument &&
      details.url !== active?.project.url &&
      !changing
    )
      void revoke();
  });
  contents.on("did-navigate", (_event, url) => {
    if (active?.detached && url === active.project.url) {
      active.project = active.session.attach(active.binding);
      active.detached = false;
      active.project.windows.resume();
    }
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
  void revoke()
    .finally(() => grida?.native.close())
    .finally(() => app.quit());
});
if (!app.requestSingleInstanceLock()) app.exit(0);
else {
  app.on("second-instance", () => {
    active?.project.windows.focus();
  });
  void start().catch((error) => {
    console.error("Grida ACP Dev failed to start", error);
    app.quit();
  });
}
