// GRIDA-SEC-004 — Only the active workspace can reveal its own displayed files.
import path from "node:path";
import {
  dialog,
  Menu,
  shell,
  type BrowserWindow,
  type Session,
} from "electron";
import { workspaceMediaUrl } from "../bridge/workspace-media";
import { isBundledRendererUrl } from "./bundled-renderer-origin";
import { servicesSidecarClient } from "./services-sidecar-client";
import { parseWorkspaceMediaUrl } from "./workspace-media-protocol";

const revealLabel =
  process.platform === "darwin"
    ? "Reveal in Finder"
    : process.platform === "win32"
      ? "Show in File Explorer"
      : "Show in File Manager";

// Revalidate through the window's media protocol so the original file
// owner checks current registration and containment, even for cached images.
async function imagePath(session: Session, id: string, relative: string) {
  const workspace = await servicesSidecarClient.findWorkspace(id);
  if (!workspace) throw new Error("workspace_unavailable");
  const response = await session.fetch(workspaceMediaUrl(id, relative), {
    headers: { Range: "bytes=0-0" },
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error("workspace_image_unavailable");
  return path.join(workspace.root, relative);
}

export function installWindowContextMenu(window: BrowserWindow) {
  const contents = window.webContents;
  contents.on("context-menu", (_event, params) => {
    const { frame } = params;
    if (!frame || frame !== contents.mainFrame || params.isEditable) return;

    let items: Electron.MenuItemConstructorOptions[] | undefined;
    if (params.mediaType === "image" && params.hasImageContents) {
      items = imageItems(window, params);
    } else if (
      params.mediaType === "none" &&
      params.selectionText &&
      params.editFlags.canCopy
    ) {
      items = selectionItems(contents);
    }
    if (!items) return;
    Menu.buildFromTemplate(items).popup({
      window,
      frame,
      sourceType: params.menuSourceType,
    });
  });
}

function selectionItems(contents: Electron.WebContents) {
  const items: Electron.MenuItemConstructorOptions[] = [{ role: "copy" }];
  if (process.platform === "darwin") {
    items.unshift({
      label: "Look Up",
      click: () => {
        if (!contents.isDestroyed()) contents.showDefinitionForSelection();
      },
    });
  }
  return items;
}

function imageItems(window: BrowserWindow, params: Electron.ContextMenuParams) {
  const contents = window.webContents;
  const { x, y, srcURL } = params;
  const frame = contents.mainFrame;
  const href = frame.url;
  const page = URL.parse(href);
  if (page?.pathname !== "/desktop/workspace" || !isBundledRendererUrl(page))
    return;
  const [id, duplicate] = page.searchParams.getAll("id");
  if (!id || duplicate !== undefined || !/^[a-f0-9]{16}$/.test(id)) return;

  const target = srcURL.startsWith("grida-workspace:")
    ? parseWorkspaceMediaUrl(srcURL)
    : null;
  if (target) {
    if (
      target.workspaceId !== id ||
      target.relPath.includes("\\") ||
      target.relPath
        .split("/")
        .some((part) => !part || part === "." || part === "..") ||
      workspaceMediaUrl(id, target.relPath) !== srcURL
    )
      return;
  } else if (!/^(?:https?:|blob:|data:image\/)/i.test(srcURL)) return;

  const current = () =>
    !window.isDestroyed() &&
    !contents.isDestroyed() &&
    contents.mainFrame === frame &&
    contents.getURL() === href;
  const items: Electron.MenuItemConstructorOptions[] = [
    {
      label: "Copy Image",
      click: () => {
        if (current()) contents.copyImageAt(x, y);
      },
    },
  ];
  if (target) {
    items.push({
      label: revealLabel,
      click: async () => {
        if (!current()) return;
        try {
          const file = await imagePath(contents.session, id, target.relPath);
          if (current()) shell.showItemInFolder(file);
        } catch {
          if (current())
            await dialog.showMessageBox(window, {
              type: "error",
              message: "Couldn’t reveal image",
              detail:
                "Check that the file is still available in this workspace.",
            });
        }
      },
    });
  }
  return items;
}
