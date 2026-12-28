// GRIDA-SEC-004 — display references can name only files in the current workspace.
import type { BrowserWindow, Session } from "electron";
import { AudioWaveform } from "../../../editor/kits/audio-player/waveform";
import { PlaybackFile } from "../../../editor/lib/file/playback";
import {
  AUDIO_PREVIEW_CHANNEL,
  workspaceMediaUrl,
} from "../bridge/workspace-media";
import { isBundledRendererUrl } from "./bundled-renderer-origin";
import { parseWorkspaceMediaUrl } from "./workspace-media-protocol";

export namespace WindowMedia {
  export function resolve(
    window: BrowserWindow,
    mediaType: "image" | "video" | "audio",
    srcURL: string
  ) {
    const contents = window.webContents;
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
      // WorkspaceFileRevision.url adds this cache key when a file changes.
      // Revalidate the canonical file URL independently of that display revision.
      const source = srcURL.replace(/\?revision=(?:0|[1-9]\d*)$/, "");
      if (
        target.workspaceId !== id ||
        (mediaType !== "image" &&
          PlaybackFile.kind(
            target.relPath,
            mediaType === "audio" ? "audio/webm" : undefined
          ) !== mediaType) ||
        target.relPath.includes("\\") ||
        target.relPath
          .split("/")
          .some((part) => !part || part === "." || part === "..") ||
        workspaceMediaUrl(id, target.relPath) !== source
      )
        return;
    } else if (
      mediaType !== "image" ||
      !/^(?:https?:|blob:|data:image\/)/i.test(srcURL)
    )
      return;

    const current = () =>
      !window.isDestroyed() &&
      !contents.isDestroyed() &&
      contents.mainFrame === frame &&
      contents.getURL() === href;
    return { target, current };
  }

  export function installAudioPreview(window: BrowserWindow) {
    const contents = window.webContents;
    let reading = false;
    contents.ipc.handle(
      AUDIO_PREVIEW_CHANNEL,
      async (event, src: unknown, ...extra: unknown[]) => {
        if (
          reading ||
          event.sender !== contents ||
          !event.senderFrame ||
          event.senderFrame !== contents.mainFrame ||
          typeof src !== "string" ||
          src.length > 16384 ||
          extra.length
        )
          return null;
        const file = resolve(window, "audio", src);
        if (!file?.target || !file.current()) return null;
        const { workspaceId, relPath } = file.target;
        reading = true;
        try {
          const bytes = await readAudio(
            contents.session,
            workspaceMediaUrl(workspaceId, relPath)
          );
          return file.current() ? bytes : null;
        } catch {
          return null;
        } finally {
          reading = false;
        }
      }
    );
  }

  // The media protocol owns containment and registration. Ask for one extra
  // byte so a long track never gets decoded as a complete, shorter preview.
  async function readAudio(session: Session, url: string) {
    const limit = AudioWaveform.PREVIEW_BYTES;
    const response = await session.fetch(url, {
      headers: { Range: "bytes=0-" + limit },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    const reader = response.body?.getReader();
    if (!reader) return null;
    try {
      const header = response.headers.get("content-length");
      const length = Number(header);
      const range = response.headers.get("content-range");
      if (
        !Number.isSafeInteger(length) ||
        length < 1 ||
        length > limit ||
        String(length) !== header ||
        (response.status === 206
          ? range !== "bytes 0-" + (length - 1) + "/" + length
          : response.status !== 200 || range !== null)
      )
        return null;

      const bytes = new Uint8Array(length);
      let used = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) return used === length ? bytes.buffer : null;
        if (value.byteLength > length - used) return null;
        bytes.set(value, used);
        used += value.byteLength;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
}
