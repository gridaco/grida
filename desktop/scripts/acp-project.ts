// GRIDA-SEC-004 — one registered directory and one owner per chat host.
import { BrowserWindow, clipboard, dialog } from "electron";
import path from "node:path";
import { workspaceWindowPath } from "../src/window";
import { BUNDLED_RENDERER_BASE_URL } from "../src/main/bundled-renderer-origin";
import { AcpWorkspace, type HomeChat } from "../src/main/acp-workspace";
import { AcpSelectionHost } from "../src/main/acp-selection-host";
import { AcpExtensions } from "../src/main/acp-extensions";
import { ClientError } from "../src/main/acp-client";
import type { DesktopBrowserTools } from "../src/main/desktop-browser-tools";
import type { WorkspaceFileWorkers } from "../src/main/workspace-file-worker";
import type { WorkspaceMediaGrant } from "../src/main/workspace-media-registry";
import { nativeChatOrigin } from "../src/main/agent-notifications";
import { AcpChatWindows } from "./acp-chat-windows";
import type { ChatProject } from "./acp-project-ipc";

export async function chooseProjectFiles(owner: BrowserWindow) {
  const result = await dialog.showOpenDialog(owner, {
    title: "Choose project files",
    properties: ["openFile", "multiSelections"],
  });
  return result.canceled ? [] : result.filePaths;
}

type Binding = {
  window: BrowserWindow;
  url: string;
  current: (project: ChatProject) => boolean;
  video?: { projectId: string; entry: string };
  home?: HomeChat;
  resolveGrant: () => Promise<WorkspaceMediaGrant>;
};
type Scope = {
  displayName: string;
  file: string;
  bundle: string;
  grant: WorkspaceMediaGrant;
  workers: WorkspaceFileWorkers;
  availability: { starting(): boolean };
  followUp: () => "queue" | "steer";
  browserTools: () => DesktopBrowserTools | undefined;
  authorized(): boolean;
};

/** The account and directory own the session. A renderer only leases its
 * presentation and editor tools. Never retain a closed window as a grant. */
export function createChatSession(scope: Scope, initial: Binding) {
  const { grant, bundle, workers } = scope;
  const id = grant.workspaceId;
  let resolveGrant = initial.resolveGrant;
  let film = initial.video;
  let binding:
    | {
        project: ChatProject;
        current: () => boolean;
        selection?: AcpSelectionHost;
      }
    | undefined;
  let suspended: ChatProject | undefined;
  let closed = false;

  const check = async () => {
    const next = await resolveGrant().catch(() => {
      throw new ClientError("Reopen the workspace before continuing.");
    });
    if (
      closed ||
      !scope.authorized() ||
      next.workspaceId !== id ||
      next.root !== grant.root ||
      next.identity.device !== grant.identity.device ||
      next.identity.inode !== grant.identity.inode ||
      next.identity.birthTimeNs !== grant.identity.birthTimeNs
    )
      throw new ClientError("Reopen the workspace before continuing.");
  };
  const attached = () => !!binding?.current();
  const chat: AcpWorkspace = new AcpWorkspace({
    grida: scope.availability,
    home: initial.home,
    followUp: scope.followUp,
    attached,
    get selection() {
      return binding?.selection;
    },
    get film() {
      return film;
    },
    extensions: () =>
      AcpExtensions.prepare(bundle, grant.root, { videos: !!film }),
    browser: film
      ? undefined
      : () => {
          const active = binding;
          if (!active?.current()) return;
          const { window, url } = active.project;
          const contents = window.webContents;
          const frame = contents.mainFrame;
          return scope.browserTools()?.lease(contents, frame, () => {
            if (
              binding !== active ||
              !active.current() ||
              contents.isDestroyed() ||
              contents.mainFrame !== frame ||
              contents.getURL() !== url
            )
              throw new Error("Inactive workspace");
          });
        },
    root: grant.root,
    displayName: scope.displayName,
    bundle,
    file: scope.file,
    check,
    publish(view) {
      if (binding?.current()) binding.project.windows.publish(view);
    },
  });

  function createWindows({ window, url }: Binding) {
    const contents = window.webContents;
    const current = () =>
      binding?.project.windows === windows && binding.current();
    const checkWindow = async () => {
      await check();
      if (!current() || contents.isDestroyed() || contents.getURL() !== url)
        throw new ClientError("Reopen the workspace before continuing.");
    };
    const windows: AcpChatWindows = new AcpChatWindows(
      { window, url },
      chat,
      () => {
        const target =
          BUNDLED_RENDERER_BASE_URL +
          workspaceWindowPath({
            workspace_id: id,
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
            session: contents.session,
            preload: path.join(bundle, "chat-preload.js"),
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
        await checkWindow();
        signal.throwIfAborted();
        const matches = await workers.searchPaths(grant, query, signal);
        await checkWindow();
        return matches;
      },
      {
        check: checkWindow,
        indexChanged: () => {
          if (!current()) return;
          for (const popup of BrowserWindow.getAllWindows()) {
            if (nativeChatOrigin(popup) === window)
              popup.webContents.send("acp:index-changed");
          }
        },
        copy: () => clipboard.writeText(grant.root),
        scope: { cwd: grant.root, protectedPaths: grant.protected },
        pickFiles: chooseProjectFiles,
      }
    );
    return windows;
  }

  function attach(next: Binding, first = false): ChatProject {
    if (
      closed ||
      binding ||
      !scope.authorized() ||
      !!next.video !== !!film ||
      next.video?.entry !== film?.entry
    )
      throw new ClientError("This project chat is unavailable.");
    const { window, url } = next;
    // A session deep link is a one-time destination. Reloading that same
    // document must not undo a later chat selection or close its popup.
    if (suspended && (suspended.window !== window || suspended.url !== url)) {
      suspended.windows.dispose();
      suspended = undefined;
    }
    const reloading = !!suspended;
    const windows = suspended?.windows ?? createWindows(next);
    suspended = undefined;
    const project: ChatProject = { window, id, chat, url, windows };
    const current = () => binding?.project === project && next.current(project);
    resolveGrant = next.resolveGrant;
    film = next.video;
    const selection = film
      ? undefined
      : new AcpSelectionHost(window.webContents, url, current, () =>
          chat.selectionChanged()
        );
    binding = { project, current, selection };
    try {
      if (!first && !reloading && next.home) chat.openHome(next.home);
      chat.attachView();
      return project;
    } catch (error) {
      binding = undefined;
      windows.dispose();
      throw error;
    }
  }
  const project = attach(initial, true);
  const session = {
    chat,
    id,
    attach: (next: Binding) => attach(next),
    detach(owner: ChatProject, reloading: boolean) {
      if (binding?.project !== owner) return;
      chat.detachView();
      binding = undefined;
      if (reloading) {
        owner.windows.suspend();
        suspended = owner;
      } else owner.windows.dispose();
    },
    discardPopup(window: BrowserWindow) {
      if (suspended?.window !== window) return;
      suspended.windows.dispose();
      suspended = undefined;
    },
    close() {
      closed = true;
      suspended?.windows.dispose();
      suspended = undefined;
      binding?.project.windows.dispose();
      binding = undefined;
      return chat.close();
    },
  };
  return { session, project };
}

export type ProjectSession = ReturnType<typeof createChatSession>["session"];
