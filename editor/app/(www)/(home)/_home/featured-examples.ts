import "server-only";
import { unstable_cache } from "next/cache";
import { z } from "zod";

export namespace FeaturedExamples {
  export const href = "https://grida.co/examples";
  const ids = [
    "film-stellar-parallax",
    "film-tom-tom",
    "film-grida-logo-motion",
  ];
  const maxCatalogBytes = 256 * 1024;

  export type Card = {
    href: string;
    title: string;
    poster: string;
    preview?: string;
    duration?: string;
  };

  const runtime = z
    .object({ frames: z.int().positive(), fps: z.number().positive() })
    .transform(({ frames, fps }) => {
      const seconds = Math.max(1, Math.round(frames / fps));
      if (!Number.isSafeInteger(seconds)) return;
      const minutes = Math.floor(seconds / 60);
      return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
    });

  // Accept only the registry's relative poster and preview artifacts. Neither
  // the project archive nor the full film belongs in the homepage payload.
  const example = z.object({
    type: z.literal("film"),
    name: z.string().trim().min(1).max(160),
    film: runtime.optional().catch(undefined),
    thumbnail: z.object({
      url: z.string().regex(/^assets\/[a-f0-9]{64}\/thumbnail\.webp$/),
      contentType: z.literal("image/webp"),
      bytes: z
        .int()
        .positive()
        .max(512 * 1024),
    }),
    preview: z
      .object({
        url: z.string().regex(/^assets\/[a-f0-9]{64}\/preview\.mp4$/),
        contentType: z.literal("video/mp4"),
        bytes: z
          .int()
          .positive()
          .max(2 * 1024 * 1024),
      })
      .optional()
      .catch(undefined),
  });

  const catalog = z.object({
    schemaVersion: z.literal(1),
    assetBase: z
      .string()
      .max(512)
      .regex(/^https:\/\/examples\.grida\.co\/(?:[\w-]+\/)*$/),
    examples: z.array(z.unknown()),
  });

  function select(data: unknown): Card[] {
    const { assetBase, examples } = catalog.parse(data);
    return ids.flatMap((id) => {
      const entry = examples.find(
        (item) =>
          item && typeof item === "object" && "id" in item && item.id === id
      );
      const result = example.safeParse(entry);
      if (!result.success) return [];
      const { name, thumbnail, preview, film: duration } = result.data;
      return [
        {
          href: `${href}/${id}`,
          title: name,
          poster: new URL(thumbnail.url, assetBase).href,
          preview: preview && new URL(preview.url, assetBase).href,
          duration,
        },
      ];
    });
  }

  async function load() {
    const response = await fetch(`${href}/registry/v1/index.json`, {
      redirect: "error",
      signal: AbortSignal.timeout(2500),
      cache: "no-store",
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error("Examples catalog unavailable");
    }

    // Bound decoded bytes even for compressed or chunked responses.
    let bytes = 0;
    const body = response.body.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > maxCatalogBytes)
            throw new Error("Examples catalog too large");
          controller.enqueue(chunk);
        },
      })
    );
    return select(await new Response(body).json());
  }

  // Cache the selected cards. A failed refresh leaves the last good set intact.
  const cached = unstable_cache(load, ["home:featured-examples", ...ids], {
    revalidate: 3600,
  });

  export async function get(): Promise<Card[]> {
    try {
      return await cached();
    } catch {
      return [];
    }
  }
}
