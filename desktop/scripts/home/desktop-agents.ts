// GRIDA-SEC-004 / GRIDA-SEC-005 — development entry, regular account and project authorities.
import {
  app,
  BrowserWindow,
  ipcMain,
  type IpcMainInvokeEvent,
  type WebFrameMain,
} from "electron";
import path from "node:path";
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, lstatSync } from "node:fs";
import type { AcpAgent, AcpHomePreview } from "../../src/acp-contract";
import type { DesktopProfile } from "../../src/main/desktop-profile";
import type { DesktopBrowserTools } from "../../src/main/desktop-browser-tools";
import { nativeChatOrigin } from "../../src/main/agent-notifications";
import { AcpProcess } from "../../src/main/acp-process";
import type { HomeChat } from "../../src/main/acp-workspace";
import type { DesktopPreferences } from "../../src/main/desktop-preferences";
import { registerAgentPreferences } from "../acp-agent-preferences";
import { NativeDesktopProfile } from "../../src/main/native-desktop-profile";
import { servicesSidecarClient as catalog } from "../../src/main/services-sidecar-client";
import { VideoChatHost } from "../../src/main/video-chat-host";
import { WorkspaceMediaRegistry } from "../../src/main/workspace-media-registry";
import { WorkspaceFileWorkers } from "../../src/main/workspace-file-worker";
import { projectFileReferences } from "../acp-chat-windows";
import {
  chooseProjectFiles,
  createChatSession,
  type ProjectSession,
} from "../acp-project";
import { registerProjectChat, type ChatProject } from "../acp-project-ipc";
import { chatRequest, isHome, localAgent, projectId } from "./chat-request";

type Host = Pick<
  Parameters<typeof registerProjectChat>[0],
  "catalog" | "archives"
> & {
  profile: DesktopProfile;
  preferences: DesktopPreferences;
  onboarding(window: BrowserWindow): boolean;
  openAgentSettings(): void | Promise<void>;
  admits: (window: BrowserWindow) => boolean;
  subject: () => string | undefined;
  followUp: () => "queue" | "steer";
  browserTools: () => DesktopBrowserTools | undefined;
};
type Preview = {
  id: string;
  agent: AcpAgent;
  owner?: ReturnType<typeof AcpProcess.launch>;
  key?: string;
  options?: AcpHomePreview;
};
type View = {
  subject: string;
  frame: WebFrameMain;
  preview?: Preview;
  pending?: { id: string; key?: string; request: HomeChat; until: number };
  project?: ChatProject;
  opening?: Promise<ChatProject>;
  url?: string;
  file?: string;
};

function inactive(): never {
  throw new Error("Inactive workspace");
}
function stopPreview(view: View) {
  const owner = view.preview?.owner;
  view.preview = undefined;
  if (owner) void owner.close().catch(() => false);
}

export function startDesktopAgents(host: Host) {
  if (app.isPackaged) throw new Error("Local development only");
  const { profile } = host;
  const bundle = path.join(app.getAppPath(), ".acp-dev", "home");
  const directory = path.join(profile.userData, "local-agent-chats");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    realpathSync(directory) !== directory
  )
    throw new Error("Private chat directory required");
  const protectedPaths = [
    ...NativeDesktopProfile.ordinaryChatProtection(app).workspace,
    profile.userData,
    app.getAppPath(),
    ...[".codex", ".claude", ".local/share/claude", ".ssh", ".aws"].map(
      (file) => path.join(profile.userHome, file)
    ),
  ];
  const workers = new WorkspaceFileWorkers(profile.resourcesPath);
  const views = new Map<BrowserWindow, View>();
  const watching = new WeakSet<BrowserWindow>();
  // One history writer per account, workspace directory identity and video.
  // An idle owner may be retired after a short reconnect window. A live turn,
  // including one waiting for input, has no window-dependent timeout.
  const sessions = new Map<
    string,
    { session: ProjectSession; timer?: NodeJS.Timeout }
  >();
  const retiring = new Map<string, Promise<boolean>>();
  const removing = new Set<string>();
  let closed = false;
  function retire(file: string) {
    const entry = sessions.get(file);
    if (!entry) return;
    sessions.delete(file);
    clearTimeout(entry.timer);
    const drain = entry.session.close().catch(() => false);
    retiring.set(file, drain);
    void drain.then((stopped) => {
      if (!stopped) {
        // Do not allow another writer if the old peer could still be running.
        console.warn("[grida] local agent shutdown could not be verified");
      } else if (retiring.get(file) === drain) retiring.delete(file);
    });
  }
  function release(window: BrowserWindow, reload?: string) {
    for (const { session } of sessions.values()) session.discardPopup(window);
    const view = views.get(window);
    if (!view) return;
    views.delete(window);
    stopPreview(view);
    const { project, file } = view;
    const entry = file && sessions.get(file);
    if (!project || !file || !entry) return;
    entry.session.detach(project, reload === project.url);
    const expire = () => {
      if (sessions.get(file) !== entry) return;
      if (entry.session.chat.hasLiveWork) {
        entry.timer = setTimeout(expire, 60_000);
      } else retire(file);
    };
    entry.timer = setTimeout(expire, 60_000);
  }
  function watch(window: BrowserWindow) {
    if (watching.has(window)) return;
    watching.add(window);
    const sender = window.webContents;
    window.once("closed", () => release(window));
    sender.on("render-process-gone", () => release(window));
    sender.on(
      "did-start-navigation",
      ({ isMainFrame, isSameDocument, url }) => {
        if (isMainFrame && !isSameDocument) release(window, url);
      }
    );
    sender.on("did-navigate-in-page", (_event, url, main) => {
      const view = views.get(window);
      if (!main || !view) return;
      if (view.url === url) return;
      if (!view.url && isHome(url)) return;
      if (!view.url && view.pending && projectId(url) === view.pending.id) {
        stopPreview(view);
        view.url = url;
      } else release(window);
    });
  }
  function admitted(window: BrowserWindow, view: View) {
    return (
      views.get(window) === view &&
      !window.isDestroyed() &&
      host.admits(window) &&
      host.subject() === view.subject &&
      !window.webContents.isDestroyed() &&
      window.webContents.mainFrame === view.frame &&
      !view.frame.detached &&
      !view.frame.isDestroyed() &&
      (view.url ? view.url === view.frame.url : isHome(view.frame.url))
    );
  }
  function source(event: IpcMainInvokeEvent) {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (
      closed ||
      !window ||
      !host.admits(window) ||
      window.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame ||
      !event.senderFrame ||
      event.senderFrame.url !== event.sender.getURL()
    )
      return inactive();
    const frame = event.senderFrame,
      subject = host.subject();
    if (!subject) return inactive();
    let view = views.get(window);
    if (
      view &&
      (view.subject !== subject ||
        view.frame !== frame ||
        (view.url && view.url !== frame.url))
    ) {
      release(window);
      view = undefined;
    }
    if (!view) {
      watch(window);
      view = { subject, frame };
      views.set(window, view);
    }
    return { window, view };
  }
  function home(event: IpcMainInvokeEvent) {
    if (!isHome(event.senderFrame?.url ?? "")) return inactive();
    const { window, view } = source(event);
    const check = () => {
      if (!admitted(window, view) || !isHome(view.frame.url)) inactive();
    };
    check();
    return { window, view, check };
  }
  async function folder(id: unknown, view: View, check: () => void) {
    if (
      typeof id !== "string" ||
      !/^[a-f0-9]{16}$/.test(id) ||
      removing.has(id)
    )
      return inactive();
    const workspace = await catalog.findWorkspace(id);
    check();
    if (!workspace || workspace.id !== id) return inactive();
    // Each admission pins its own directory identity. A later lookup must
    // still match the registration and must not re-grant a replaced folder.
    const registry = new WorkspaceMediaRegistry(protectedPaths);
    await registry.register(workspace.root, async () => workspace);
    const resolveGrant = () => registry.grant(id, catalog.listWorkspaces);
    const grant = await resolveGrant();
    check();
    if (removing.has(id)) return inactive();
    const key = createHash("sha256")
      .update(JSON.stringify([view.subject, id, grant.root, grant.identity]))
      .digest("hex");
    return { workspace, grant, resolveGrant, key };
  }

  function ownsPopup(window: BrowserWindow) {
    for (const { project } of views.values())
      if (project && current(project) && project.windows.ownsChatWindow(window))
        return true;
    return false;
  }
  registerAgentPreferences({
    preferences: host.preferences,
    bundle,
    directory,
    role: (window) =>
      host.onboarding(window)
        ? "onboarding"
        : host.admits(window)
          ? "main"
          : ownsPopup(window)
            ? "popup"
            : undefined,
    open: host.openAgentSettings,
  });
  ipcMain.handle("acp:home:files", async (event, id) => {
    const { window, view, check } = home(event);
    const { grant, resolveGrant } = await folder(id, view, check);
    const paths = await chooseProjectFiles(window);
    check();
    const files = await projectFileReferences(
      { cwd: grant.root, protectedPaths: grant.protected },
      paths
    );
    await resolveGrant();
    check();
    return files;
  });
  ipcMain.handle("acp:home:preview", async (event, id, value) => {
    const { view, check } = home(event);
    const agent = localAgent(value);
    stopPreview(view);
    const preview: Preview = { agent, id };
    view.preview = preview;
    const current = () => {
      check();
      if (view.preview !== preview) inactive();
    };
    const { grant, resolveGrant, key } = await folder(id, view, current);
    const install = AcpProcess.discover(agent, bundle, grant.root);
    if (!install) throw new Error("Agent unavailable");
    let quota: AcpHomePreview["quota"];
    const owner = AcpProcess.launch(
      install,
      bundle,
      grant.root,
      (event) => {
        if (event.type === "quota") quota = event.quota;
      },
      { kind: "preview" }
    );
    preview.owner = owner;
    try {
      const options = await owner.client.preview(grant.root);
      await owner.client.pendingQuota;
      await resolveGrant();
      current();
      preview.key = key;
      preview.options = { ...options, quota };
      return preview.options;
    } finally {
      if (preview.owner === owner && view.preview === preview) {
        preview.owner = undefined;
        void owner.close().catch(() => false);
      }
    }
  });
  ipcMain.handle("acp:home:grida", (event, id) => {
    const { view } = home(event);
    if (typeof id !== "string" || !/^[0-9a-f]{16}$/.test(id)) return inactive();
    view.pending = { id, request: "grida", until: Date.now() + 60000 };
  });
  ipcMain.handle("acp:home:start", async (event, id, value, text, choices) => {
    const { view, check } = home(event);
    const agent = localAgent(value);
    const { grant, key } = await folder(id, view, check);
    if (!AcpProcess.discover(agent, bundle, grant.root))
      throw new Error("Agent unavailable");
    const preview = view.preview;
    if (
      preview &&
      preview.id === id &&
      preview.agent === agent &&
      preview.key &&
      preview.key !== key
    )
      return inactive();
    for (const other of views.values()) {
      if (
        other !== view &&
        (other.file === path.join(directory, key + ".json") ||
          (other.pending?.key === key && other.pending.until > Date.now()))
      )
        throw new Error("This project chat is already open.");
    }
    const request = chatRequest(
      agent,
      text,
      choices,
      preview?.key === key && preview.agent === agent && preview.id === id
        ? preview.options
        : undefined
    );
    stopPreview(view);
    // The empty Home arrow opens a project just like Recents. Only an
    // explicit message or session choice should displace its current chat.
    view.pending =
      request !== "grida" && !request.text.trim() && !request.choices.length
        ? undefined
        : { id, key, request, until: Date.now() + 30000 };
  });

  function current(project: ChatProject) {
    const view = views.get(project.window);
    return !!view && view.project === project && admitted(project.window, view);
  }
  function ensure(event: IpcMainInvokeEvent) {
    const raw = event.senderFrame?.url ?? "";
    const id = projectId(raw);
    if (!id) return inactive();
    const { window, view } = source(event);
    view.url = raw;
    const check = () => {
      if (!admitted(window, view)) inactive();
    };
    check();
    if (view.project) return view.project;
    if (view.opening) return view.opening;
    const open = async () => {
      const { workspace, grant, key, resolveGrant } = await folder(
        id,
        view,
        check
      );
      const query = new URL(raw).searchParams;
      const video = query.has("video")
        ? VideoChatHost.chatProject(window)
        : undefined;
      if (
        query.has("video") &&
        (!video ||
          video.workspaceId !== id ||
          video.id !== query.get("project"))
      )
        return inactive();
      const pending = view.pending;
      if (
        pending &&
        (pending.id !== id ||
          pending.until < Date.now() ||
          (pending.key && pending.key !== key) ||
          video ||
          query.has("session"))
      ) {
        view.pending = undefined;
        if (pending.request !== "grida") return inactive();
      }
      const file = path.join(
        directory,
        key +
          (video
            ? "-" +
              createHash("sha256")
                .update(JSON.stringify(video.scope))
                .digest("hex")
            : "") +
          ".json"
      );
      const previous = retiring.get(file);
      if (previous && !(await previous)) return inactive();
      check();
      if (removing.has(id)) return inactive();
      for (const other of views.values())
        if (
          other !== view &&
          (other.file === file ||
            (!video &&
              other.pending?.key === key &&
              other.pending.until > Date.now()))
        )
          throw new Error("This project chat is already open.");
      const binding = {
        window,
        url: raw,
        current,
        video: video && { projectId: video.id, entry: video.entry },
        home: query.has("session") ? ("grida" as const) : view.pending?.request,
        resolveGrant,
      };
      const entry = sessions.get(file);
      let project: ChatProject;
      if (entry) {
        project = entry.session.attach(binding);
        clearTimeout(entry.timer);
        entry.timer = undefined;
      } else {
        const subject = view.subject;
        const opened = createChatSession(
          {
            displayName: workspace.name,
            grant,
            file,
            bundle,
            workers,
            authorized: () =>
              !closed && !removing.has(id) && host.subject() === subject,
            availability: { starting: () => false },
            followUp: host.followUp,
            browserTools: host.browserTools,
          },
          binding
        );
        project = opened.project;
        sessions.set(file, { session: opened.session });
      }
      view.pending = undefined;
      view.project = project;
      view.file = file;
      project.windows.resume();
      return project;
    };
    view.opening = open().finally(() => {
      view.opening = undefined;
    });
    return view.opening;
  }
  function nativePopup(project: ChatProject, popup: BrowserWindow) {
    return host.admits(popup) && nativeChatOrigin(popup) === project.window;
  }
  function resolve(event: IpcMainInvokeEvent) {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (
      !window ||
      window.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame
    )
      return inactive();
    for (const { project } of views.values()) {
      if (
        project &&
        current(project) &&
        (project.window === window ||
          project.windows.ownsChatWindow(window) ||
          nativePopup(project, window))
      )
        return project;
    }
    return inactive();
  }
  registerProjectChat({
    ...host,
    ensure,
    resolve,
    current,
    nativePopup,
    find: catalog.findWorkspace,
    editor(event) {
      const window = BrowserWindow.fromWebContents(event.sender);
      const project = window && views.get(window)?.project;
      return project &&
        current(project) &&
        event.senderFrame === event.sender.mainFrame
        ? project.chat
        : undefined;
    },
  });
  const clear = async () => {
    for (const window of views.keys()) release(window);
    for (const file of sessions.keys()) retire(file);
    await Promise.all(retiring.values());
  };
  return {
    clear,
    async forget(id: string, removal: Promise<void>) {
      removing.add(id);
      try {
        for (const [window, view] of views) {
          if (
            view.project?.id === id ||
            view.pending?.id === id ||
            view.preview?.id === id ||
            (view.url && projectId(view.url) === id)
          )
            release(window);
        }
        for (const [file, { session }] of sessions)
          if (session.id === id) retire(file);
        const [result] = await Promise.allSettled([
          removal,
          ...retiring.values(),
        ]);
        if (result.status === "rejected") throw result.reason;
      } finally {
        removing.delete(id);
      }
    },
    async close() {
      closed = true;
      await clear();
      workers.close();
    },
    ownsPopup,
  };
}
