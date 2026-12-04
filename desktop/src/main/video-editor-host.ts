// GRIDA-SEC-004 — the bundled Videos renderer receives one selected project.
import {
  dialog,
  type BrowserWindow,
  type WebContents,
  type WebFrameMain,
} from "electron";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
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
import type { LocalOpenOutcome } from "../bridge/local-open";
import { ipc_sender } from "./ipc-sender";
import { RecentTarget } from "./recent-target";
import { VideoChatHost, videoWorkspaceUrl } from "./video-chat-host";
import { VideoProjectCovers } from "./video-project-covers";
import type { WorkspaceLifecycle } from "./workspace-lifecycle";

type ChatScope = Pick<VideoHostState, "workspace" | "error">;
const PROJECT_TIMELINE = "composition.timeline";
type Observation = Awaited<ReturnType<RecentStore["observe"]>>[number];
type VideoProject = {
  target: RecentTarget.Target;
  recent?: Observation;
  canonicalRecent?: Observation;
  legacyTimeline?: Observation;
  workspaceSelection?: "folder" | "file";
  scope: ChatScope;
};
type VideoGrant = VideoProject & {
  id: string;
  ready?: true;
  recording?: Promise<void>;
};
type EntryBinding = {
  window: BrowserWindow;
  chat: VideoChatHost;
  remember(project: VideoProject): string;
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

  async removeRecentProject(id: string, check: () => void) {
    const entry = (await this.recents.observe()).find(
      ({ path }) => recentId(path) === id
    );
    check();
    return { removed: !!entry && (await this.recents.forgetObserved(entry)) };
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
  ): Promise<LocalOpenOutcome<string>> {
    if (!this.admits(parent)) throw new Error("Video editor is unavailable.");
    if (this.selecting) return { kind: "cancelled" };
    this.selecting = true;
    try {
      if (typeof selection === "object") {
        const recent = (await this.recents.observe()).find(
          ({ path }) => recentId(path) === selection.recentId
        );
        check();
        if (!recent) return { kind: "missing" };
        const resolved = await RecentTarget.reopen(this.recents, recent, check);
        if (resolved.kind !== "available") return resolved;
        return await this.prepareProject(
          parent,
          resolved.target,
          recent,
          check
        );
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
      if (result.canceled || !selected) return { kind: "cancelled" };
      const resolved = await RecentTarget.select(selected);
      check();
      if (resolved.kind !== "available") return resolved;
      if (create) {
        const name = RecentTarget.name(resolved.target.path);
        if (!resolved.target.directory) return { kind: "invalid", name };
        try {
          await promisify(execFile)(
            this.host,
            ["--init", resolved.target.path],
            {
              timeout: 30_000,
            }
          );
        } catch (error) {
          console.warn(
            "[grida] Couldn't create the selected video project.",
            error
          );
          return { kind: "unavailable", name };
        }
      }
      return await this.prepareProject(
        parent,
        resolved.target,
        undefined,
        check
      );
    } finally {
      this.selecting = false;
    }
  }

  private async prepareProject(
    window: BrowserWindow,
    selection: RecentTarget.Target,
    observed: Observation | undefined,
    check: () => void
  ): Promise<LocalOpenOutcome<string>> {
    const name = RecentTarget.name(selection.path);
    const timeline = PROJECT_TIMELINE;
    let target = selection;
    if (!selection.directory && path.basename(selection.path) === timeline) {
      const root = await RecentTarget.select(path.dirname(selection.path));
      if (root.kind !== "available") return root;
      target = root.target;
    }
    const recheckProject = async () => {
      const selected = observed
        ? await RecentTarget.reopen(this.recents, observed, check, selection)
        : await RecentTarget.recheck(selection);
      if (selected.kind !== "available" || target === selection)
        return selected;
      return await RecentTarget.recheck(target);
    };
    if (target.directory) {
      try {
        const index = await lstat(path.join(target.path, timeline));
        if (!index.isFile()) return { kind: "invalid", name };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          return { kind: "unavailable", name };
        const current = await recheckProject();
        return current.kind === "available"
          ? { kind: "invalid", name, reason: "missing-timeline" }
          : current;
      }
    } else if (path.extname(target.path) !== ".nothing") {
      return { kind: "invalid", name };
    }
    check();
    const root = target.directory ? target.path : path.dirname(target.path);
    let scope: ChatScope;
    let workspaceChanged = false;
    try {
      if (!selection.directory) {
        scope = { workspace: await this.workspaces.reopen(root) };
      } else if (observed) {
        scope = {
          workspace: await this.workspaces.reopenRecent(target, observed),
        };
      } else {
        scope = {
          workspace: await this.workspaces.openSelected(root, target.identity),
        };
      }
    } catch (error) {
      workspaceChanged =
        error instanceof Error &&
        error.message === "workspace_directory_changed";
      scope = this.chatAvailable
        ? { error: "Chat couldn’t open this project’s workspace." }
        : {};
    }
    const current = await recheckProject();
    if (current.kind !== "available") return current;
    if (workspaceChanged) return { kind: "replaced", name };
    const entries = target.directory ? await this.recents.observe() : [];
    const canonicalRecent = entries.find(({ path }) => path === target.path);
    const legacyTimeline = entries.find(
      ({ path: filename }) => filename === path.join(target.path, timeline)
    );
    const workspaceSelection = !selection.directory
      ? "file"
      : (observed?.workspace_selection ??
        (!observed || !observed.target_identity ? "folder" : undefined));
    check();
    const entry =
      this.entry?.window === window ? this.entry : this.bindEntry(window);
    return {
      kind: "opened",
      destination: entry.remember({
        target,
        recent: observed,
        canonicalRecent,
        legacyTimeline,
        workspaceSelection,
        scope,
      }),
    };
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
        // N4 can atomically replace an open standalone scene on save.
        if (
          !(await RecentTarget.verify(
            grant.target,
            grant.target.directory || !grant.ready
          ))
        )
          throw new Error("This video project is no longer available.");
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
            project: grant.target.path,
            rendererURL: url,
            editor: true,
          }
        );
        active = { grant, dispose };
        chat.activate(
          {
            projectId: grant.id,
            projectTitle: path.basename(grant.target.path),
            projectRoot: grant.target.directory
              ? grant.target.path
              : path.dirname(grant.target.path),
            chatScope: `video/${recentId(grant.target.path)}`,
            chatProjectEntry: grant.target.directory
              ? PROJECT_TIMELINE
              : path.basename(grant.target.path),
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
        title.trim().slice(0, 512) || path.basename(grant.target.path)
      );
      grant.ready = true;
      grant.recording ??= this.recordRecent(grant).catch((error) => {
        grant.recording = undefined;
        console.warn("[grida] Couldn't update recent video projects.", error);
      });
      return grant.recording;
    });

    const entry: EntryBinding = {
      window,
      chat,
      remember: (project) => {
        // Keep grants for this window's history so Forward can reopen a film.
        const history = contents.navigationHistory;
        const urls = new Set(history.getAllEntries().map((entry) => entry.url));
        for (const url of grants.keys()) if (!urls.has(url)) grants.delete(url);
        const id = randomUUID();
        const url = new URL(videoWorkspaceUrl(id, project.scope.workspace?.id));
        grants.set(url.href, { ...project, id });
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

  private async recordRecent(project: VideoProject) {
    const { target, scope, recent, canonicalRecent, legacyTimeline } = project;
    const targetIdentity = RecentTarget.identityKey(target.identity);
    const previousBinding = (recent ?? canonicalRecent)?.workspace_identity;
    const keepFolderSelection =
      canonicalRecent?.workspace_selection === "folder" &&
      canonicalRecent.target_identity &&
      RecentTarget.identityKey(canonicalRecent.target_identity) ===
        targetIdentity;
    const recorded = await RecentTarget.record(this.recents, target, {
      observed: recent ?? canonicalRecent,
      followTargetIdentity: target.directory,
      workspaceSelection: keepFolderSelection
        ? "folder"
        : project.workspaceSelection,
      clearWorkspaceIdentity:
        !recent &&
        previousBinding !== undefined &&
        previousBinding !== targetIdentity
          ? true
          : undefined,
      workspaceIdentity:
        target.directory && scope.workspace?.root === target.path
          ? targetIdentity
          : undefined,
    });
    if (recorded && legacyTimeline && legacyTimeline.path !== recent?.path)
      await this.recents.relocateObserved(legacyTimeline, target.path);
  }
}
