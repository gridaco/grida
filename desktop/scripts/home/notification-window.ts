// GRIDA-SEC-004 — notification clicks can return only to a registered project.
import { app, type BrowserWindow } from "electron";
import path from "node:path";
import { VIDEO_PROJECT_PARAM } from "../../src/bridge/video-comment";
import { BUNDLED_RENDERER_BASE_URL as base } from "../../src/main/bundled-renderer-origin";
import type { DesktopProjects } from "../../src/main/desktop-projects";
import { RecentTarget } from "../../src/main/recent-target";
import {
  PROJECT_TIMELINE,
  videoProjectScope,
  videoWorkspaceUrl,
} from "../../src/main/video-chat-host";
import { open_workspace_window, workspaceWindowPath } from "../../src/window";

type Film = { root: string; entry: string; scope: string };

async function reopenFilm(
  window: BrowserWindow,
  id: string,
  { root, entry, scope }: Film,
  check: () => void,
  projects?: Pick<DesktopProjects, "open">
) {
  if (!projects || !path.isAbsolute(root) || path.basename(entry) !== entry)
    return;
  const file = path.join(root, entry);
  if (videoProjectScope(entry === PROJECT_TIMELINE ? root : file) !== scope)
    return;
  // Select the entry file so DesktopProjects requires the existing workspace
  // grant. A notification cannot authorize opening a new directory.
  const selected = await RecentTarget.read(file);
  if (selected.kind !== "available" || selected.target.directory) return;
  check();
  const result = await projects.open(window, { path: file }, check, "film");
  if (
    result.kind !== "opened" ||
    result.destination.kind !== "film" ||
    !(await RecentTarget.verify(selected.target))
  )
    return;
  const url = new URL(result.destination.href, base);
  const project = url.searchParams.get(VIDEO_PROJECT_PARAM);
  if (project && url.href === videoWorkspaceUrl(project, id)) return url.href;
}

/** Load a hidden workspace. The caller owns focus and holds the chat
 * destination in Main until the new view proves its account and folder. */
export async function reopenChatWindow(
  id: string,
  film: Film | undefined,
  current: () => boolean,
  navigation: {
    can_open(): boolean;
    register(window: BrowserWindow): boolean;
    admits(window: BrowserWindow): boolean;
  },
  projects?: Pick<DesktopProjects, "open">
): Promise<BrowserWindow | undefined> {
  if (!/^[a-f0-9]{16}$/.test(id) || !current() || !navigation.can_open())
    return;
  const window = open_workspace_window({
    app,
    base_url: base,
    workspace_id: id,
    defer_navigation: true,
  });
  const check = () => {
    if (
      window.isDestroyed() ||
      !navigation.can_open() ||
      !navigation.admits(window) ||
      !current()
    )
      throw new Error("Inactive workspace");
  };
  let ready = false;
  try {
    if (!navigation.register(window)) return;
    check();
    const url = film
      ? await reopenFilm(window, id, film, check, projects)
      : base + workspaceWindowPath({ workspace_id: id });
    if (!url) return;
    check();
    await window.loadURL(url);
    check();
    if (window.webContents.getURL() !== url) return;
    ready = true;
    return window;
  } catch {
    // The account, project or target window may have gone away.
    return;
  } finally {
    if (!ready && !window.isDestroyed()) window.destroy();
  }
}
