import type { Workspace } from "@grida/desktop-bridge";
import type { ExportStatus } from "@nothing-sdk/editor/types";
import type { LocalOpenOutcome } from "./local-open";
import { isDesktopHomePath } from "./contract";

export const VIDEO_VIEWER = "nothingViewer";
export const VIDEO_PROJECT_READY = "grida:video:project-ready";
export const VIDEO_EXPORT = "grida:video:export";
export const VIDEO_EDITOR_FOCUS = "grida:video:editor-focus";
export const VIDEO_HOST_REQUEST = "grida:video:host-request";
export const VIDEO_HOST_STATE = "grida:video:host-state";
export const VIDEO_WORKSPACE_PARAM = "video";
export const VIDEO_PROJECT_PARAM = "project";
export const VIDEO_PROJECTS_PATH = "/desktop/welcome?preset=video";

export function isVideoProjectsPage(url: URL): boolean {
  return (
    isDesktopHomePath(url.pathname) &&
    url.searchParams.get("preset") === "video"
  );
}

export function isVideoWorkspaceUrl(url: URL): boolean {
  return (
    url.pathname === "/desktop/workspace" &&
    url.searchParams.get(VIDEO_WORKSPACE_PARAM) === "1"
  );
}

export type VideoHostState = Readonly<{
  workspace?: Workspace;
  projectId?: string;
  projectTitle?: string;
  projectRoot?: string;
  chatScope?: string;
  chatProjectEntry?: string;
  chatOpen: boolean;
  exportAvailable?: boolean;
  error?: string;
}>;

export type VideoRecentProject = Readonly<{
  id: string;
  name: string;
  path: string;
  hasCover: boolean;
}>;

export type VideoExample = Readonly<{
  id: string;
  name: string;
  /** Size of the downloadable project ZIP, independent of the preview. */
  bytes?: number;
  description?: string;
  tags?: readonly string[];
  thumbnailUrl?: string;
  previewUrl?: string;
  videoUrl?: string;
  durationSeconds?: number;
  width?: number;
  height?: number;
  fps?: number;
}>;

export type VideoCoverPicture = Readonly<{
  width: number;
  height: number;
  rgba: Uint8Array<ArrayBuffer>;
}>;

export type VideoCoverPoster = Readonly<{
  frameRate: readonly [number, number];
  frameCount: number;
  picture: VideoCoverPicture;
}>;

export type VideoProjectsBridge = Readonly<{
  listProjects(): Promise<readonly VideoRecentProject[]>;
  listExamples(): Promise<readonly VideoExample[]>;
  createFromExample(id: string): Promise<LocalOpenOutcome<string>>;
  createProject(): Promise<LocalOpenOutcome<string>>;
  openProject(): Promise<LocalOpenOutcome<string>>;
  openRecentProject(id: string): Promise<LocalOpenOutcome<string>>;
  removeRecentProject(id: string): Promise<{ removed: boolean }>;
  loadCover(id: string): Promise<VideoCoverPoster | null>;
  coverFrame(id: string, frame: number): Promise<VideoCoverPicture | null>;
  cancelCoverFrame(id: string): Promise<void>;
}>;

export type VideoHostBridge = Readonly<{
  /** Initial layout hint. The authorized project state comes from read(). */
  chatAvailable: boolean;
  read(): Promise<VideoHostState>;
  subscribe(listener: (state: VideoHostState) => void): () => void;
  projectReady(projectId: string, title: string): Promise<void>;
  exportVideo(
    projectId: string,
    action: "start" | "status" | "cancel" | "reveal"
  ): Promise<VideoExportStatus | null>;
}>;

export type VideoExportStatus =
  | Exclude<ExportStatus, { state: "completed" }>
  | { state: "completed"; filename: string };
