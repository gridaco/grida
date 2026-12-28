import { page } from "vitest/browser";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { AudioPlayerTool } from "./audio-player-tool";
import { StoredVisualMediaViewer } from "./stored-visual-media-viewer";
import { StoredMedia } from "./stored-media";
import "@/app/ui.css";

it.each([
  ["audio", "mp3", "audio/mpeg", "mp3-40s-700kb.mp3"],
  ["video", "mp4", "video/mp4", "mp4-30s-5mb.mp4"],
] as const)(
  "plays a saved %s file with the shared controls and pauses on close",
  async (kind, format, mime, name) => {
    const response = await fetch(`/dummy/${kind}/${format}/${name}`);
    const bytes = await response.arrayBuffer();
    const preview = StoredMedia.preview({
      item: {
        id: "saved",
        file_name: name,
        media_type: mime,
        byte_size: bytes.byteLength,
        created_at: 1,
      },
      bytes,
    });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      root.render(
        kind === "video" ? (
          <StoredVisualMediaViewer preview={preview} />
        ) : (
          <AudioPlayerTool initialStoredMedia={preview} />
        )
      );
      await expect
        .poll(() => container.querySelector(kind)?.duration ?? 0)
        .toBeGreaterThan(1);
      const media = container.querySelector(kind)!;
      expect(media.controls).toBe(false);
      if (kind === "audio") {
        await expect
          .poll(() => container.querySelector("footer")?.textContent)
          .toContain("0:42");
      }
      media.muted = true;
      await page.getByRole("button", { name: "Play", exact: true }).click();
      await expect
        .poll(() => media.currentTime, { timeout: 3000 })
        .toBeGreaterThan(0);
      root.render(null);
      await expect.poll(() => media.paused).toBe(true);
    } finally {
      root.unmount();
      container.remove();
    }
  }
);
