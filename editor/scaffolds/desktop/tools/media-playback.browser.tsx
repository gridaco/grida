import { page, userEvent } from "vitest/browser";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { AudioPlayer } from "@/kits/audio-player";
import { AudioPlayerTool } from "./audio-player-tool";
import { StoredVisualMediaViewer } from "./stored-visual-media-viewer";
import { StoredMedia } from "./stored-media";
import "@/app/ui.css";

it("seeks on a narrow waveform without moving playback when opening the context menu", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  container.style.width = "290px";
  const root = createRoot(container);
  try {
    root.render(
      <AudioPlayer
        source="/dummy/audio/mp3/mp3-40s-700kb.mp3"
        title="Studio mix"
        visualization="compact"
      />
    );
    const slider = page.getByRole("slider", { name: "Track position" });
    await expect.element(slider).toBeEnabled();
    const audio = container.querySelector("audio")!;
    const track = slider
      .element()
      .closest<HTMLElement>('[data-slot="slider"]')!;
    await expect
      .poll(() => track.hasAttribute("data-waveform"), { timeout: 5000 })
      .toBe(true);
    expect(container.scrollWidth).toBe(container.clientWidth);
    expect(audio.paused).toBe(true);
    await page.elementLocator(track).click({ button: "right" });
    expect(audio.currentTime).toBe(0);
    await page.elementLocator(track).click();
    expect(Math.abs(audio.currentTime - audio.duration / 2)).toBeLessThan(1);
    await userEvent.keyboard("{Home}");
    await expect.poll(() => audio.currentTime).toBe(0);
  } finally {
    root.unmount();
    container.remove();
  }
});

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
      if (kind === "video") {
        // The pointer is still over the play button. It must not pin the
        // overlay, nor should a hidden button intercept a click on the frame.
        const pause = page.getByRole("button", { name: "Pause", exact: true });
        const controls = container.querySelector(
          '[aria-label="Seek"]'
        )!.parentElement!;
        const opacity = () => getComputedStyle(controls).opacity;
        await expect.poll(opacity, { timeout: 4000 }).toBe("0");
        expect(getComputedStyle(pause.element()).pointerEvents).toBe("none");
        await page
          .getByRole("group", { name: media.getAttribute("aria-label")! })
          .hover();
        await expect.poll(opacity).toBe("1");
        await pause.click();
        await expect.poll(() => media.paused).toBe(true);
        await expect.poll(opacity, { timeout: 4000 }).toBe("0");
        await userEvent.keyboard("{Tab}");
        await expect.poll(opacity).toBe("1");
      }
      root.render(null);
      await expect.poll(() => media.paused).toBe(true);
    } finally {
      root.unmount();
      container.remove();
    }
  }
);
