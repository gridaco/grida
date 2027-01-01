// GRIDA-SEC-004 — the bundled Videos renderer receives one selected project.
import type { BrowserWindow, WebContents, WebFrameMain } from "electron";
import { dialog, shell } from "electron";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { bindViewer } from "@nothing-sdk/editor/electron-main";
import { VideoDocument } from "../bridge/video-document";
import {
  VIDEO_EDITOR_FOCUS,
  VIDEO_EXPORT,
  VIDEO_PROJECT_READY,
  type VideoExportStatus,
  type VideoHostState,
} from "../bridge/video-comment";
import type { LocalOpenFailure } from "../bridge/local-open";
import { ipc_sender } from "./ipc-sender";
import { RecentTarget } from "./recent-target";
import {
  PROJECT_TIMELINE,
  VideoChatHost,
  videoProjectScope,
  videoWorkspaceUrl,
} from "./video-chat-host";
import { VideoProjectCovers } from "./video-project-covers";

type ChatScope = Pick<VideoHostState, "workspace" | "error">;
export { PROJECT_TIMELINE };
type VideoProject = {
  target: RecentTarget.Target;
  scope: ChatScope;
  recordReady: () => Promise<void>;
};
type VideoGrant = VideoProject & {
  id: string;
  ready?: true;
  recording?: Promise<void>;
};
type WindowBinding = {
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
        ipc.handle(channel, async (event, ...args) => {
          if (!current(event.senderFrame))
            throw new Error("Video project request denied.");
          return VideoDocument.pack(channel, await listener(event, ...args));
        }),
      removeHandler: ipc.removeHandler.bind(ipc),
    },
  } as WebContents;
}

export class VideoEditorHost {
  private readonly bindings = new Map<BrowserWindow, WindowBinding>();
  readonly covers: VideoProjectCovers;

  constructor(
    private readonly runtime: { executable: string; exportAvailable: boolean },
    readonly admits: (window: BrowserWindow) => boolean,
    private readonly chatAvailable: boolean,
    recentPath: (id: string) => Promise<string | undefined>
  ) {
    this.covers = new VideoProjectCovers(runtime.executable, recentPath);
  }

  close(): void {
    for (const binding of this.bindings.values()) binding.revoke();
    this.covers.close();
  }

  async supports(target: RecentTarget.Target): Promise<boolean> {
    if (!target.directory)
      return (
        path.basename(target.path) === PROJECT_TIMELINE ||
        path.extname(target.path) === ".nothing"
      );
    try {
      return (await lstat(path.join(target.path, PROJECT_TIMELINE))).isFile();
    } catch {
      return false;
    }
  }

  async prepare(selection: RecentTarget.Target): Promise<RecentTarget.Result> {
    const name = RecentTarget.name(selection.path);
    let target = selection;
    if (
      !selection.directory &&
      path.basename(selection.path) === PROJECT_TIMELINE
    ) {
      const root = await RecentTarget.select(path.dirname(selection.path));
      if (root.kind !== "available") return root;
      target = root.target;
    }
    if (target.directory) {
      try {
        const index = await lstat(path.join(target.path, PROJECT_TIMELINE));
        if (!index.isFile()) return { kind: "invalid", name };
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT"
          ? { kind: "invalid", name, reason: "missing-timeline" }
          : { kind: "unavailable", name };
      }
    } else if (path.extname(target.path) !== ".nothing") {
      return { kind: "invalid", name };
    }
    return { kind: "available", target };
  }

  async create(
    target: RecentTarget.Target
  ): Promise<LocalOpenFailure | undefined> {
    const name = RecentTarget.name(target.path);
    if (!target.directory) return { kind: "invalid", name };
    try {
      await promisify(execFile)(
        this.runtime.executable,
        ["--init", target.path],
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

  open(
    window: BrowserWindow,
    target: RecentTarget.Target,
    scope: ChatScope,
    recordReady: () => Promise<void>
  ): string {
    if (!this.admits(window)) throw new Error("Video editor is unavailable.");
    const binding = this.bindings.get(window) ?? this.bindWindow(window);
    return binding.remember({ target, scope, recordReady });
  }

  private bindWindow(window: BrowserWindow): WindowBinding {
    const contents = window.webContents;
    const grants = new Map<string, VideoGrant>();
    let active:
      | { grant: VideoGrant; viewer: ReturnType<typeof bindViewer> }
      | undefined;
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
      const { viewer } = active;
      active = undefined;
      // The SDK removes its per-contents IPC handlers when disposal completes.
      cleanup = viewer().catch(() => {});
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
        // Nothing can atomically replace an open standalone scene on save.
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

        const chooseExportPath = async (filename: string) => {
          const canSave = () => started === navigation && current(frame);
          if (!canSave()) return null;
          const result = await dialog.showSaveDialog(window, {
            title: "Export video",
            defaultPath: filename,
            buttonLabel: "Export",
            filters: [{ name: "MP4 video", extensions: ["mp4"] }],
            properties: ["createDirectory", "showOverwriteConfirmation"],
          });
          return !result.canceled && canSave() ? result.filePath || null : null;
        };
        const options = {
          executable: this.runtime.executable,
          project: grant.target.path,
          rendererURL: url,
          editor: true,
          shaders: { allowed: true, ask: async () => true },
          chooseExportPath,
          async chooseExportDestination(filename: string) {
            const selectedPath = await chooseExportPath(filename);
            // The native Save dialog confirms replacement at the selected path.
            return selectedPath
              ? { path: selectedPath, replaceExisting: true }
              : null;
          },
        };
        const viewer = bindViewer(
          viewerContents(
            contents,
            (candidate) => active?.grant === grant && current(candidate)
          ),
          options
        );
        active = { grant, viewer };
        chat.activate(
          {
            projectId: grant.id,
            projectTitle: path.basename(grant.target.path),
            projectRoot: grant.target.directory
              ? grant.target.path
              : path.dirname(grant.target.path),
            chatScope: videoProjectScope(grant.target.path),
            chatProjectEntry: grant.target.directory
              ? PROJECT_TIMELINE
              : path.basename(grant.target.path),
            exportAvailable: this.runtime.exportAvailable,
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
      grant.recording ??= grant.recordReady().catch((error) => {
        grant.recording = undefined;
        console.warn("[grida] Couldn't update recent video projects.", error);
      });
      return grant.recording;
    });
    contents.ipc.handle(
      VIDEO_EXPORT,
      async (event, ...args: unknown[]): Promise<VideoExportStatus | null> => {
        const frame = event.senderFrame;
        const binding = active;
        const [id, action] = args;
        if (
          args.length !== 2 ||
          !binding?.grant.ready ||
          !admitsFrame(frame) ||
          grants.get(frame.url) !== binding.grant ||
          id !== binding.grant.id
        )
          throw new Error("Video export request denied.");
        if (!this.runtime.exportAvailable)
          throw new Error(
            "This version of Nothing doesn’t support MP4 export."
          );

        const { viewer } = binding;
        let status: Awaited<ReturnType<typeof viewer.startExport>>;
        switch (action) {
          case "start": {
            const { revision } = await viewer.inspectForExport();
            if (active !== binding || !admitsFrame(frame))
              throw new Error("Video export request denied.");
            status = await viewer.startExport(revision);
            break;
          }
          case "cancel":
            status = await viewer.cancelExport();
            break;
          case "status":
            status = viewer.exportStatus();
            break;
          case "reveal": {
            const completed = viewer.exportStatus();
            if (completed.state !== "completed")
              throw new Error("The video export hasn’t completed.");
            shell.showItemInFolder(completed.path);
            return null;
          }
          default:
            throw new Error("Invalid video export action.");
        }
        return status?.state === "completed"
          ? { state: "completed", filename: path.basename(status.path) }
          : status;
      }
    );

    const binding: WindowBinding = {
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
      binding.revoke();
      unwatch();
      this.bindings.delete(window);
    });
    this.bindings.set(window, binding);
    return binding;
  }
}
