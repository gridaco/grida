// Opt-in development app. No account session, provider service, or production preload capability.
import {
  app,
  dialog,
  ipcMain,
  Menu,
  type BrowserWindow,
  type IpcMainInvokeEvent,
} from "electron";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { create_desktop_window, workspaceWindowPath } from "../src/window";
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

if (app.isPackaged || process.platform !== "darwin" || process.arch !== "arm64")
  throw new Error(
    "Grida ACP Dev requires an Apple silicon Mac and a source build."
  );
const home = app.getPath("home");
const profile = path.join(app.getPath("appData"), "Grida ACP Dev");
const browser = path.join(profile, "Browser");
const scratch = path.join(home, "Grida ACP Playground");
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
app.setName("Grida ACP Dev");
app.setPath("userData", browser);
app.setPath("sessionData", browser);
registerWorkspaceMediaScheme([BUNDLED_RENDERER_SCHEME]);
const workers = new WorkspaceFileWorkers(__dirname);
let active:
  | { window: BrowserWindow; url: string; chat: AcpWorkspace }
  | undefined;
let stopping = false;
let changing = false;
let draining = Promise.resolve(true);

function revoke() {
  const previous = active;
  active = undefined;
  if (previous) draining = previous.chat.close();
  return draining;
}

async function start() {
  app.on("web-contents-created", (_, contents) =>
    contents.on("will-attach-webview", (event) => event.preventDefault())
  );
  await app.whenReady();
  installBundledRenderer(path.join(__dirname, "renderer"));
  const session = bundledRendererSession();
  session.webRequest.onBeforeRequest(
    { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
    (_request, respond) => respond({ cancel: true })
  );
  session.setPermissionRequestHandler((_web, _permission, reply) =>
    reply(false)
  );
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
  const catalog = new NativeWorkspaceCatalog({
    browserData: browser,
    projectsRoot: path.join(home, "Grida ACP Projects"),
    protectedPaths,
  });
  await catalog.initialize();
  servicesSidecarClient.setWorkspaceCatalog(catalog, { workers });
  handleWorkspaceMediaProtocol(catalog, workers, session.protocol);
  registerIpcHandlers({
    profile: {
      mediaRoot: path.join(profile, "Media"),
      resourcesPath: __dirname,
      nativeChat: "disabled",
    },
    native_chat_disabled: true,
    resolve_ipc_role: (window) =>
      active?.window === window && window.webContents.getURL() === active.url
        ? "main"
        : null,
    open_settings: () => {},
    open_tools: () => {},
  });

  function admitted(event: IpcMainInvokeEvent) {
    const owner = active;
    if (
      !owner ||
      event.sender !== owner.window.webContents ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.url !== owner.url
    )
      throw new Error("Inactive workspace");
    return owner.chat;
  }
  ipcMain.handle("acp:read", (event) => admitted(event).view());
  ipcMain.handle("acp:dispatch", (event, action) =>
    admitted(event).dispatch(action)
  );

  const window = create_desktop_window({
    base_url: BUNDLED_RENDERER_BASE_URL,
    urlPath: null,
    title: "Grida ACP Dev",
    show: false,
  });
  const contents = window.webContents;
  let location = "";
  async function open(directory: string) {
    if (changing || stopping) return;
    changing = true;
    try {
      if (!path.isAbsolute(directory))
        throw new Error("Choose an absolute workspace path.");
      const workspace = await catalog.openSelected(realpathSync(directory));
      const grant = await catalog.fileGrant(workspace.id);
      const url =
        BUNDLED_RENDERER_BASE_URL +
        workspaceWindowPath({ workspace_id: workspace.id });
      const key = createHash("sha256")
        .update(JSON.stringify([workspace.id, grant.root, grant.identity]))
        .digest("hex");
      if (!(await revoke()))
        throw new Error(
          "The previous agent has not stopped. Restart the development app."
        );
      if (stopping || window.isDestroyed()) return;
      const approved = new Set<string>();
      const chat: AcpWorkspace = new AcpWorkspace({
        root: grant.root,
        bundle: __dirname,
        file: path.join(history, key + ".json"),
        check: async () => {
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
        },
        confirm: async (install) => {
          if (approved.has(install.identity)) return true;
          const name = install.agent === "codex" ? "Codex" : "Claude Code";
          const { response } = await dialog.showMessageBox(window, {
            type: "question",
            title: "Local agent access",
            message: "Use " + name + " in " + workspace.name + "?",
            detail:
              grant.root +
              "\n\n" +
              install.cli +
              "\n\nThis local development agent can run commands and edit files. It uses its own account, network, settings and tools, which may incur charges. Only continue with a trusted project. Access lasts until you leave this workspace.",
            buttons: ["Allow access", "Cancel"],
            defaultId: 1,
            cancelId: 1,
          });
          if (response !== 0 || active?.chat !== chat) return false;
          approved.add(install.identity);
          return true;
        },
        publish: (view) => {
          if (
            active?.chat === chat &&
            !contents.isDestroyed() &&
            contents.getURL() === url
          )
            contents.send("acp:view", view);
        },
      });
      location = directory;
      active = { window, chat, url };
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
      title: "Choose a trusted ACP workspace",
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
      { role: "appMenu" },
      {
        label: "File",
        submenu: [
          {
            label: "Open Folder…",
            accelerator: "CmdOrCtrl+O",
            click: () => void choose(),
          },
          { label: "Open ACP Playground", click: () => void open(scratch) },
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
  workers.close();
  disposeAllWorkspaceWatches();
  void revoke().finally(() => app.quit());
});
if (!app.requestSingleInstanceLock()) app.exit(0);
else {
  app.on("second-instance", () => {
    active?.window.show();
    active?.window.focus();
  });
  void start().catch((error) => {
    console.error("Grida ACP Dev failed to start", error);
    app.quit();
  });
}
