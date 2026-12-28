// GRIDA-SEC-004 — Only the active workspace can reveal its own displayed files.
import path from "node:path";
import {
  dialog,
  Menu,
  shell,
  type BrowserWindow,
  type Session,
} from "electron";
import { MediaPlayerMenu } from "../bridge/media-player-menu";
import { workspaceMediaUrl } from "../bridge/workspace-media";
import { servicesSidecarClient } from "./services-sidecar-client";
import { WindowMedia } from "./window-media";

const revealLabel =
  process.platform === "darwin"
    ? "Reveal in Finder"
    : process.platform === "win32"
      ? "Show in File Explorer"
      : "Show in File Manager";

// Revalidate through the window's media protocol so the original file
// owner checks current registration and containment, even for cached media.
async function mediaPath(session: Session, id: string, relative: string) {
  const workspace = await servicesSidecarClient.findWorkspace(id);
  if (!workspace) throw new Error("workspace_unavailable");
  const response = await session.fetch(workspaceMediaUrl(id, relative), {
    headers: { Range: "bytes=0-0" },
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error("workspace_media_unavailable");
  return path.join(workspace.root, relative);
}

export function installWindowContextMenu(window: BrowserWindow) {
  const contents = window.webContents;
  WindowMedia.installAudioPreview(window);
  // Chromium reports custom controls, artwork and padding as ordinary DOM
  // elements. The isolated preload locates their player for this click.
  contents.ipc.on(
    MediaPlayerMenu.channel,
    (event, kind: unknown, url: unknown) => {
      const frame = event.senderFrame;
      if (
        event.sender !== contents ||
        !frame ||
        frame !== contents.mainFrame ||
        (kind !== "audio" && kind !== "video") ||
        typeof url !== "string" ||
        url.length > 16384
      )
        return;
      const items = mediaItems(window, kind, url);
      if (items) Menu.buildFromTemplate(items).popup({ window, frame });
    }
  );
  contents.on("context-menu", (_event, params) => {
    const { frame, mediaType, srcURL, linkURL } = params;
    if (!frame || frame !== contents.mainFrame || params.isEditable) return;

    let items: Electron.MenuItemConstructorOptions[] | undefined;
    if (
      (mediaType === "image" && params.hasImageContents) ||
      mediaType === "video" ||
      mediaType === "audio"
    ) {
      items = mediaItems(window, mediaType, srcURL, params);
    } else if (mediaType === "none") {
      if (!srcURL && linkURL?.startsWith("grida-workspace:")) {
        // On macOS a secondary click can select the track title automatically.
        items = mediaItems(window, "audio", linkURL);
      }
      if (!items && params.selectionText && params.editFlags.canCopy)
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

function mediaItems(
  window: BrowserWindow,
  mediaType: "image" | "video" | "audio",
  srcURL: string,
  point?: Pick<Electron.ContextMenuParams, "x" | "y">
) {
  const resolved = WindowMedia.resolve(window, mediaType, srcURL);
  if (!resolved) return;
  const { current, target } = resolved;
  const contents = window.webContents;
  const items: Electron.MenuItemConstructorOptions[] = [];
  if (mediaType === "image" && point) {
    items.push({
      label: "Copy Image",
      click: () => {
        if (current()) contents.copyImageAt(point.x, point.y);
      },
    });
  }
  if (target) {
    items.push({
      label: revealLabel,
      click: async () => {
        if (!current()) return;
        try {
          const file = await mediaPath(
            contents.session,
            target.workspaceId,
            target.relPath
          );
          if (current()) shell.showItemInFolder(file);
        } catch {
          if (current())
            await dialog.showMessageBox(window, {
              type: "error",
              message: `Couldn’t reveal ${mediaType}`,
              detail:
                "Check that the file is still available in this workspace.",
            });
        }
      },
    });
  }
  return items;
}
