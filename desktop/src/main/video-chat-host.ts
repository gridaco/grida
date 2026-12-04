// GRIDA-SEC-004 — the primary renderer hosts chat in a registered workspace.
import type { BrowserWindow, WebFrameMain } from "electron";
import {
  VIDEO_HOST_REQUEST,
  VIDEO_HOST_STATE,
  VIDEO_PROJECT_PARAM,
  VIDEO_WORKSPACE_PARAM,
  type VideoHostState,
} from "../bridge/video-comment";
import { BUNDLED_RENDERER_BASE_URL } from "./bundled-renderer-origin";
import type { NativeWorkspaceCatalog } from "./native-workspace-catalog";

export type VideoWorkspaceCatalog = Pick<NativeWorkspaceCatalog, "list">;

type VideoChatScope = Pick<VideoHostState, "workspace" | "error">;
const WORKSPACE_LOOKUP_TIMEOUT_MS = 1500;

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

  private state: VideoHostState = { chatOpen: false };

  constructor(
    private readonly window: BrowserWindow,
    private readonly admits: () => boolean,
    private readonly catalog: VideoWorkspaceCatalog | undefined,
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

  async prepareWorkspace(root: string): Promise<VideoChatScope> {
    if (!this.catalog) return {};
    let timeout: NodeJS.Timeout | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      timeout = setTimeout(
        () => resolve(undefined),
        WORKSPACE_LOOKUP_TIMEOUT_MS
      );
    });
    try {
      const workspaces = await Promise.race([this.catalog.list(), deadline]);
      const workspace =
        workspaces?.find(({ root: candidate }) => candidate === root) ??
        workspaces?.find(({ is_default }) => is_default);
      if (workspace) return { workspace };
    } catch {
      // A failed catalogue leaves the film usable on its own.
    } finally {
      clearTimeout(timeout);
    }
    return { error: "Couldn't open Chat." };
  }

  activate(
    project: Required<
      Pick<VideoHostState, "projectId" | "projectTitle" | "chatScope">
    >,
    scope: VideoChatScope
  ): void {
    this.state = {
      ...scope,
      ...project,
      chatOpen: !!this.catalog,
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
