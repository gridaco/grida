// GRIDA-SEC-004 — the primary renderer hosts chat in a registered workspace.
import type { BrowserWindow, WebFrameMain } from "electron";
import { createHash } from "node:crypto";
import filmExtension from "../../../extensions/desktop-film/extension.json";
import {
  VIDEO_HOST_REQUEST,
  VIDEO_HOST_STATE,
  VIDEO_PROJECT_PARAM,
  VIDEO_WORKSPACE_PARAM,
  type VideoHostState,
} from "../bridge/video-comment";
import { BUNDLED_RENDERER_BASE_URL } from "./bundled-renderer-origin";
type VideoChatScope = Pick<VideoHostState, "workspace" | "error">;

export const PROJECT_TIMELINE = "composition.timeline";

/** Stable across fresh, window-specific viewer grants. */
export function videoProjectScope(project: string) {
  return `video/${createHash("sha256").update(project).digest("hex")}`;
}

export function videoWorkspaceUrl(projectId: string, workspaceId?: string) {
  const url = new URL("/desktop/workspace", BUNDLED_RENDERER_BASE_URL);
  url.searchParams.set(VIDEO_WORKSPACE_PARAM, "1");
  url.searchParams.set(VIDEO_PROJECT_PARAM, projectId);
  if (workspaceId) url.searchParams.set("id", workspaceId);
  return url.href;
}

export class VideoChatHost {
  private static readonly hosts = new WeakMap<BrowserWindow, VideoChatHost>();

  static isChatVisible(window: BrowserWindow): boolean {
    const host = this.hosts.get(window);
    return !!host?.state.chatOpen && !!host.frame();
  }

  static chatProject(window: BrowserWindow) {
    const host = this.hosts.get(window);
    if (
      host?.frame() &&
      host.state.chatOpen &&
      host.state.workspace &&
      host.state.projectId &&
      host.state.chatScope &&
      host.state.chatProjectEntry
    ) {
      return {
        id: host.state.projectId,
        workspaceId: host.state.workspace.id,
        extensionId: filmExtension.id,
        scope: host.state.chatScope,
        entry: host.state.chatProjectEntry,
      };
    }
  }

  private state: VideoHostState = { chatOpen: false };

  constructor(
    private readonly window: BrowserWindow,
    private readonly admits: () => boolean,
    bindProject: (frame: WebFrameMain) => Promise<void>
  ) {
    VideoChatHost.hosts.set(window, this);
    window.webContents.ipc.handle(
      VIDEO_HOST_REQUEST,
      async (event, ...args: unknown[]) => {
        const frame = event.senderFrame;
        if (args.length || !frame || frame !== this.mainFrame())
          throw new Error("Video host request denied.");
        await bindProject(frame);
        if (frame !== this.frame())
          throw new Error("Video host request denied.");
        return this.state;
      }
    );
    window.once("closed", () => VideoChatHost.hosts.delete(window));
  }

  setProjectTitle(title: string) {
    if (title === this.state.projectTitle) return;
    this.state = { ...this.state, projectTitle: title };
    this.publishState();
  }

  activate(
    project: Required<
      Pick<
        VideoHostState,
        | "projectId"
        | "projectTitle"
        | "projectRoot"
        | "chatScope"
        | "chatProjectEntry"
      >
    > &
      Pick<VideoHostState, "exportAvailable">,
    scope: VideoChatScope,
    chatOpen: boolean
  ): void {
    this.state = {
      ...scope,
      ...project,
      chatOpen,
    };
  }

  reset(): void {
    this.state = { chatOpen: false };
  }

  private mainFrame() {
    if (this.window.isDestroyed() || !this.admits()) return;
    const frame = this.window.webContents.mainFrame;
    if (!frame.isDestroyed() && !frame.detached) return frame;
  }

  private frame() {
    const frame = this.mainFrame();
    if (
      frame &&
      this.state.projectId &&
      frame.url ===
        videoWorkspaceUrl(this.state.projectId, this.state.workspace?.id)
    )
      return frame;
  }

  private publishState() {
    try {
      this.frame()?.send(VIDEO_HOST_STATE, this.state);
    } catch {
      // The next primary frame reads the current state when it mounts.
    }
  }
}
