// GRIDA-SEC-004 — the bundled Videos renderer receives one selected project.
import {
  dialog,
  type BrowserWindow,
  type WebContents,
  type WebFrameMain,
} from "electron";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { RecentStore } from "@grida/daemon/server";
import { bindViewer } from "@nothing-sdk/n4-editor/electron-main";
import {
  VIDEO_EDITOR_FOCUS,
  VIDEO_PROJECT_READY,
  type VideoHostState,
  type VideoRecentProject,
} from "../bridge/video-comment";
import { ipc_sender } from "./ipc-sender";
import { VideoChatHost, videoWorkspaceUrl } from "./video-chat-host";
import { VideoProjectCovers } from "./video-project-covers";
import type { WorkspaceLifecycle } from "./workspace-lifecycle";

type ChatScope = Pick<VideoHostState, "workspace" | "error">;
type VideoGrant = {
  id: string;
  path: string;
  recentPath: string;
  scope: ChatScope;
};
type EntryBinding = {
  window: BrowserWindow;
  chat: VideoChatHost;
  remember(film: string, recentPath: string, scope: ChatScope): string;
  revoke(): void;
};

// Add Grida admission before the SDK's exact-frame and project checks.
function viewerContents(
  contents: WebContents,
  current: (frame: WebFrameMain | null) => boolean
): WebContents {
  const ipc = contents.ipc;
  return {
    get mainFrame() {
      return contents.mainFrame;
    },
    isDestroyed: contents.isDestroyed.bind(contents),
    on: contents.on.bind(contents),
    off: contents.off.bind(contents),
    once: contents.once.bind(contents),
    send: (...args) => {
      if (!contents.isDestroyed() && current(contents.mainFrame))
        contents.send(...args);
    },
    ipc: {
      handle: (channel, listener) =>
        ipc.handle(channel, (event, ...args) => {
          if (!current(event.senderFrame))
            throw new Error("Video project request denied.");
          return listener(event, ...args);
        }),
      removeHandler: ipc.removeHandler.bind(ipc),
    },
  } as WebContents;
}

function recentId(project: string): string {
  return createHash("sha256").update(project).digest("hex");
}

export class VideoEditorHost {
  private entry?: EntryBinding;
  private readonly recents: RecentStore;
  readonly covers: VideoProjectCovers;
  private selecting = false;

  constructor(
    private readonly host: string,
    userData: string,
    readonly admits: (window: BrowserWindow) => boolean,
    private readonly workspaces: WorkspaceLifecycle,
    private readonly chatAvailable: boolean
  ) {
    this.recents = new RecentStore(path.join(userData, "n4-editor"), {
      privateFile: true,
    });
    this.covers = new VideoProjectCovers(this.host, (id) =>
      this.recentPath(id)
    );
  }

  close(): void {
    this.entry?.revoke();
    this.covers.close();
  }

  private async recentPath(id: string): Promise<string | undefined> {
    return (await this.recents.list()).find(({ path }) => recentId(path) === id)
      ?.path;
  }

  async listProjects(
    window: BrowserWindow
  ): Promise<readonly VideoRecentProject[]> {
    if (!this.admits(window)) throw new Error("Video editor is unavailable.");
    const entries = await this.recents.list();
    return Promise.all(
      entries.map(async ({ path: project }) => ({
        id: recentId(project),
        name: path.basename(project),
        path: project,
        hasCover: await this.covers.hasCover(project),
      }))
    );
  }

  async selectProject(
    parent: BrowserWindow,
    selection: "create" | "open" | { recentId: string },
    check: () => void
  ): Promise<string | undefined> {
    if (!this.admits(parent)) throw new Error("Video editor is unavailable.");
    if (this.selecting)
      throw new Error("A video project is already being opened.");
    this.selecting = true;
    try {
      if (typeof selection === "object") {
        const project = await this.recentPath(selection.recentId);
        check();
        if (!project)
          throw new Error("This video project is no longer in Recents.");
        return await this.prepareProject(parent, project, "recent", check);
      }

      const create = selection === "create";
      const result = await dialog.showOpenDialog(parent, {
        title: create
          ? "Choose a Folder for the New Project"
          : "Open Video Project",
        buttonLabel: create ? "Create Project" : "Open Project",
        properties: create
          ? ["openDirectory", "createDirectory"]
          : ["openDirectory", "openFile"],
      });
      check();
      const selected = result.filePaths[0];
      if (result.canceled || !selected) return;
      if (!create)
        return await this.prepareProject(parent, selected, "picker", check);

      const folder = await realpath(selected);
      if (!(await stat(folder)).isDirectory())
        throw new Error("Choose a folder for the new video project.");
      check();
      await promisify(execFile)(this.host, ["--init", folder], {
        timeout: 30_000,
      });
      return await this.prepareProject(parent, folder, "picker", check);
    } finally {
      this.selecting = false;
    }
  }

  private async prepareProject(
    window: BrowserWindow,
    selected: string,
    source: "picker" | "recent",
    check: () => void
  ): Promise<string> {
    const canonical = await realpath(selected);
    if (source === "recent" && canonical !== selected)
      throw new Error(
        "This recent video project has moved. Open it again from Videos."
      );
    const info = await stat(canonical);
    const file = path.basename(canonical);
    if (info.isDirectory()) {
      const index = await lstat(
        path.join(canonical, "composition.timeline")
      ).catch(() => undefined);
      if (!index?.isFile())
        throw new Error("Choose a folder containing composition.timeline.");
    } else if (
      !info.isFile() ||
      (file !== "composition.timeline" && path.extname(file) !== ".nothing")
    ) {
      throw new Error(
        "Choose a film folder, composition.timeline, or a .nothing scene."
      );
    }
    check();
    const root = info.isDirectory() ? canonical : path.dirname(canonical);
    const film =
      file === "composition.timeline" && info.isFile() ? root : canonical;
    const entry =
      this.entry?.window === window ? this.entry : this.bindEntry(window);
    let scope: ChatScope;
    try {
      if (!info.isDirectory()) {
        scope = { workspace: await this.workspaces.reopen(root) };
      } else if (source === "recent") {
        scope = {
          workspace: await this.workspaces.openRecent(root, this.recents),
        };
      } else {
        scope = {
          workspace: await this.workspaces.openSelected(root, this.recents),
        };
      }
    } catch {
      scope = this.chatAvailable
        ? { error: "Chat couldn’t open this project’s workspace." }
        : {};
    }
    check();
    return entry.remember(film, canonical, scope);
  }

  private bindEntry(window: BrowserWindow): EntryBinding {
    const contents = window.webContents;
    const grants = new Map<string, VideoGrant>();
    let active: { grant: VideoGrant; dispose: () => Promise<void> } | undefined;
    let cleanup = Promise.resolve();
    let navigation = 0;
    let focused = false;

    const admitsFrame = (frame: WebFrameMain | null): frame is WebFrameMain =>
      !window.isDestroyed() &&
      !contents.isDestroyed() &&
      this.admits(window) &&
      frame !== null &&
      frame === contents.mainFrame &&
      !frame.isDestroyed() &&
      !frame.detached;

    const retire = () => {
      navigation++;
      focused = false;
      chat.reset();
      if (!active) return;
      const { dispose } = active;
      active = undefined;
      // The SDK removes its per-contents IPC handlers when disposal completes.
      cleanup = dispose().catch(() => {});
    };

    const chat = new VideoChatHost(
      window,
      () => this.admits(window),
      async (frame) => {
        const url = frame.url;
        const grant = grants.get(url);
        const started = navigation;
        const current = (candidate: WebFrameMain | null) =>
          admitsFrame(candidate) &&
          candidate?.url === url &&
          grants.get(url) === grant;
        if (!grant || !current(frame))
          throw new Error("Video project request denied.");
        await cleanup;
        if (started !== navigation || !current(frame))
          throw new Error("Video project request denied.");
        if (active?.grant === grant) return;

        const dispose = bindViewer(
          viewerContents(
            contents,
            (candidate) => active?.grant === grant && current(candidate)
          ),
          {
            executable: this.host,
            project: grant.path,
            rendererURL: url,
            editor: true,
          }
        );
        active = { grant, dispose };
        chat.activate(
          {
            projectId: grant.id,
            projectTitle: path.basename(grant.path),
            chatScope: `video/${recentId(grant.path)}`,
          },
          grant.scope,
          this.chatAvailable
        );
      }
    );

    const unwatch = ipc_sender.watchNavigation(contents, retire);
    contents.ipc.on(VIDEO_EDITOR_FOCUS, (event, value: unknown) => {
      const frame = event.senderFrame;
      if (
        active &&
        admitsFrame(frame) &&
        grants.get(frame.url) === active.grant &&
        typeof value === "boolean"
      )
        focused = value;
    });
    contents.on("before-input-event", (_event, input) => {
      // Chat and editable text keep the native Edit menu accelerators.
      contents.setIgnoreMenuShortcuts(
        !!active &&
          focused &&
          this.admits(window) &&
          (input.meta || input.control) &&
          !input.alt &&
          (input.code === "KeyZ" || (input.code === "KeyY" && !input.shift))
      );
    });
    contents.ipc.handle(VIDEO_PROJECT_READY, (event, ...args: unknown[]) => {
      const frame = event.senderFrame;
      const grant = active?.grant;
      const [id, title] = args;
      if (
        !grant ||
        !frame ||
        !admitsFrame(frame) ||
        grants.get(frame.url) !== grant ||
        args.length !== 2 ||
        id !== grant.id ||
        typeof title !== "string"
      )
        throw new Error("Video project request denied.");
      chat.setProjectTitle(
        title.trim().slice(0, 512) || path.basename(grant.path)
      );
      return this.recents.touch(grant.recentPath).catch((error) => {
        console.warn("[grida] Couldn't update recent video projects.", error);
      });
    });

    const entry: EntryBinding = {
      window,
      chat,
      remember: (film, recentPath, scope) => {
        // Keep grants for this window's history so Forward can reopen a film.
        const history = contents.navigationHistory;
        const urls = new Set(history.getAllEntries().map((entry) => entry.url));
        for (const url of grants.keys()) if (!urls.has(url)) grants.delete(url);
        const id = randomUUID();
        const url = new URL(videoWorkspaceUrl(id, scope.workspace?.id));
        grants.set(url.href, { id, path: film, recentPath, scope });
        return url.pathname + url.search;
      },
      revoke: () => {
        grants.clear();
        retire();
      },
    };
    window.once("closed", () => {
      entry.revoke();
      unwatch();
      if (this.entry === entry) this.entry = undefined;
    });
    this.entry = entry;
    return entry;
  }
}
