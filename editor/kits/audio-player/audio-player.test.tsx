import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AudioPlayer } from "./audio-player";

it("embeds compact controls in a paragraph with only the title linked", () => {
  const html = renderToStaticMarkup(
    <p>
      <AudioPlayer
        visualization="compact"
        source="/mix.mp3"
        title="Studio mix"
        titleHref="/mix.mp3"
      />
    </p>
  );
  expect(html).not.toMatch(/<(div|h[1-6])\b/);
  expect(html).toMatch(
    /<a href="\/mix.mp3" draggable="false"[^>]*>Studio mix<\/a>/
  );
  expect(html).toContain('<audio preload="metadata"');
  expect(html).toContain('aria-label="Play"');
  expect(html).toContain('aria-label="Track position"');
  expect(html).toContain('aria-label="Volume"');
  expect(html).toContain('aria-label="Playback speed"');
});
