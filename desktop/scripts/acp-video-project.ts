// GRIDA-SEC-004 — bind the Videos editor to the folder already granted by Main.
import type { BrowserWindow } from "electron";
import type { Workspace } from "@grida/daemon";
import { VIDEO_PROJECT_PARAM } from "../src/bridge/video-comment";
import { BUNDLED_RENDERER_BASE_URL } from "../src/main/bundled-renderer-origin";
import { RecentTarget } from "../src/main/recent-target";
import {
  PROJECT_TIMELINE,
  type VideoEditorHost,
} from "../src/main/video-editor-host";
import type { WorkspaceMediaGrant } from "../src/main/workspace-media-registry";

export async function openAcpVideoProject(
  editor: VideoEditorHost,
  window: BrowserWindow,
  workspace: Workspace,
  grant: WorkspaceMediaGrant
) {
  if (workspace.id !== grant.workspaceId || workspace.root !== grant.root)
    throw new Error("The video workspace changed.");
  const target = {
    directory: true,
    path: grant.root,
    identity: grant.identity,
  };
  // A plain folder or a link in place of the timeline stays in the workbench.
  if (!(await editor.supports(target))) return;
  const prepared = await editor.prepare(target);
  if (prepared.kind !== "available" || !(await RecentTarget.verify(target)))
    throw new Error("The video project changed.");

  // Keep Recents separate from the ordinary Desktop profile. The project
  // receives the same viewer, export and live refresh binding as Desktop.
  const href = editor.open(window, target, { workspace }, async () => {});
  const url = new URL(href, BUNDLED_RENDERER_BASE_URL);
  const projectId = url.searchParams.get(VIDEO_PROJECT_PARAM);
  if (!projectId) throw new Error("Missing video project identity.");
  return {
    url: url.href,
    film: { projectId, entry: PROJECT_TIMELINE },
  };
}
