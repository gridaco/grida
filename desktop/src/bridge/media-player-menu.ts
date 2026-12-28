// GRIDA-SEC-004 — only a trusted click in an isolated workspace preload can
// request this menu. The page receives no IPC method or file system path.
import type { IpcRenderer } from "electron";
import { isBundledRendererUrl } from "../main/bundled-renderer-origin";

export namespace MediaPlayerMenu {
  export const channel = "grida:workspace:media-player-menu";

  export function install(ipc: Pick<IpcRenderer, "send">) {
    if (!process.isMainFrame) return;
    document.addEventListener(
      "contextmenu",
      (event) => {
        const target = event.target;
        if (
          !event.isTrusted ||
          !(target instanceof Element) ||
          location.pathname !== "/desktop/workspace" ||
          !isBundledRendererUrl(new URL(location.href)) ||
          // Direct clicks on the media itself already reach Electron.
          target.closest("audio, video, textarea, [contenteditable=true]") ||
          (target instanceof HTMLInputElement && target.type !== "range")
        )
          return;
        const media = target
          .closest("[data-media-player]")
          ?.querySelector("audio[src], video[src]");
        if (
          !(media instanceof HTMLMediaElement) ||
          !media.src.startsWith("grida-workspace://")
        )
          return;
        event.preventDefault();
        ipc.send(channel, media.localName, media.src);
      },
      true
    );
  }
}
