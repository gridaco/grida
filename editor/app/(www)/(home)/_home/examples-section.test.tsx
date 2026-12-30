import { renderToReadableStream } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import ExamplesSection from "./examples-section";
import { FeaturedExamples } from "./featured-examples";

vi.mock("next/cache", () => ({ unstable_cache: (load: unknown) => load }));
afterEach(() => vi.unstubAllGlobals());

const base = "https://examples.grida.co/published/";
const path = `assets/${"a".repeat(64)}/`;
const film = {
  id: "film-tom-tom",
  type: "film",
  name: "Title from the catalog",
  thumbnail: {
    url: path + "thumbnail.webp",
    contentType: "image/webp",
    bytes: 1000,
  },
  preview: { url: path + "preview.mp4", contentType: "video/mp4", bytes: 5000 },
  film: { frames: 1647, fps: 24, video: { url: path + "film.mp4" } },
  project: { url: path + "project.zip" },
};

function serve(examples: unknown[], assetBase = base) {
  const request = vi.fn<typeof fetch>(async () =>
    Response.json({ schemaVersion: 1, assetBase, examples })
  );
  vi.stubGlobal("fetch", request);
  return request;
}

async function render() {
  const stream = await renderToReadableStream(<ExamplesSection />);
  await stream.allReady;
  return new Response(stream).text();
}

describe("Made with Grida", () => {
  it("renders curated links in editorial order with only lazy posters at rest", async () => {
    const request = serve([
      { ...film, id: "film-grida-logo-motion" },
      { ...film, id: "other-film" },
      film,
      { ...film, id: "film-stellar-parallax" },
    ]);
    const html = await render();
    expect(request).toHaveBeenCalledExactlyOnceWith(
      "https://grida.co/examples/registry/v1/index.json",
      expect.objectContaining({
        redirect: "error",
        signal: expect.any(AbortSignal),
      })
    );
    expect(html.match(/href="[^"]+"/g)).toEqual([
      'href="https://grida.co/examples/film-stellar-parallax"',
      'href="https://grida.co/examples/film-tom-tom"',
      'href="https://grida.co/examples/film-grida-logo-motion"',
      'href="https://grida.co/examples"',
    ]);
    expect(html).toContain(film.name);
    expect(html).toContain("1:09");
    expect(html).toContain(base + film.thumbnail.url);
    expect(html.match(/loading="lazy"/g)).toHaveLength(3);
    expect(html).not.toMatch(/<video|\.mp4|\.zip/);
  });

  it("skips missing or invalid cards and projects only display fields", async () => {
    serve([
      null,
      { ...film, id: "film-stellar-parallax", name: "  " },
      {
        ...film,
        id: "film-grida-logo-motion",
        thumbnail: { ...film.thumbnail, url: "//other.test/thumbnail.webp" },
      },
      film,
    ]);
    expect(await FeaturedExamples.get()).toEqual([
      {
        href: "https://grida.co/examples/film-tom-tom",
        title: film.name,
        poster: base + film.thumbnail.url,
        preview: base + film.preview.url,
        duration: "1:09",
      },
    ]);
  });

  it.each([
    [{ frames: 95, fps: 24 }, "0:04"],
    [{ frames: 4111, fps: 24 }, "2:51"],
    [{ frames: 1439, fps: 24 }, "1:00"],
    [{ frames: 10, fps: 0 }, undefined],
    [undefined, undefined],
  ] as const)(
    "shows the film runtime only when available (%#)",
    async (timing, expected) => {
      serve([{ ...film, film: timing }]);
      const [card] = await FeaturedExamples.get();
      expect(card.duration).toBe(expected);
    }
  );

  it.each([
    undefined,
    { ...film.preview, url: path + "film.mp4" },
    { ...film.preview, url: "../" + film.preview.url },
    { ...film.preview, bytes: 10_000_000 },
  ])(
    "keeps the poster when a preview is missing or unsafe (%#)",
    async (preview) => {
      serve([{ ...film, preview }]);
      const [card] = await FeaturedExamples.get();
      expect(card.poster).toBe(base + film.thumbnail.url);
      expect(card.preview).toBeUndefined();
    }
  );

  it("rejects an unexpected media origin", async () => {
    serve([film], "https://examples.grida.co.evil.test/");
    expect(await FeaturedExamples.get()).toEqual([]);
  });

  it("limits the actual body even without a Content-Length header", async () => {
    const json = JSON.stringify({
      schemaVersion: 1,
      assetBase: base,
      examples: [film],
    });
    vi.stubGlobal(
      "fetch",
      async () => new Response(json + " ".repeat(300_000))
    );
    expect(await FeaturedExamples.get()).toEqual([]);
  });

  it("keeps a direct catalog link when the registry is offline", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockRejectedValue(new TypeError("offline"))
    );
    const html = await render();
    expect(html).toContain('href="https://grida.co/examples"');
    expect(html).toContain("Explore all examples");
    expect(html).not.toContain("<ul");
  });
});
