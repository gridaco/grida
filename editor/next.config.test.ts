import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NextConfig } from "next";
import { createRequire } from "node:module";
import { sitemap } from "./www/data/sitemap";

// Exercise Vercel's compiled routes: an empty wildcard retains its preceding slash.
const { convertHeaders, convertRewrites } = createRequire(import.meta.url)(
  "next/dist/compiled/@vercel/routing-utils"
) as {
  convertHeaders(
    rules: { source: string; headers: { key: string; value: string }[] }[]
  ): { src: string; headers: Record<string, string> }[];
  convertRewrites(
    rules: { source: string; destination: string }[]
  ): { src: string; dest: string }[];
};

let config: NextConfig;
let routes: ReturnType<typeof convertRewrites>;
beforeAll(async () => {
  vi.stubEnv("NEXT_PUBLIC_GRIDA_USE_TELEMETRY", "0");
  vi.stubEnv("NEXT_PUBLIC_BLOG_URL", "https://blog.example.test");
  config = (await import("./next.config")).default;
  const rewrites = await config.rewrites!();
  // Array rewrites run after the local files in public/examples/canvas.
  if (!Array.isArray(rewrites))
    throw new Error("Expected after-files rewrites");
  routes = convertRewrites(rewrites);
});
afterAll(() => vi.unstubAllEnvs());

function upstream(path: string) {
  const route = routes.find(({ src }) => new RegExp(src).test(path))!;
  expect(route).toBeDefined();
  return path.replace(new RegExp(route.src), route.dest);
}

it("keeps links to other deployments out of the website's app router", async () => {
  const external = routes
    .filter(({ dest }) => /^https?:\/\//.test(dest))
    .map(({ src }) => new RegExp(src));
  const redirects = await config.redirects!();
  const localLinks = Object.values(sitemap.links).filter(sitemap.usesAppRouter);
  const conflicts = localLinks.filter((href) => {
    const [path] = href.split(/[?#]/);
    // Include exact aliases such as /terms → /docs/support/terms-and-conditions.
    const alias = redirects.find(({ source }) => source === path);
    const destination = alias?.destination ?? path;
    return (
      !/^\/(?!\/)/.test(destination) ||
      external.some((route) => route.test(destination))
    );
  });
  expect(conflicts).toEqual([]);
});

describe("Standalone blog routing", () => {
  it.each([
    "/blog",
    "/blog/refig",
    "/blog/tags/canvas",
    "/blog/sitemap.xml",
    "/blog/_next/static/example.js",
    "/blog/assets/images/legacy.png",
  ])("preserves the exact upstream path for %s", (path) => {
    expect(upstream(path)).toBe(`https://blog.example.test${path}`);
  });
});

describe("Grida FX routing", () => {
  it.each([
    "/fx",
    "/fx/workflows",
    "/fx/workflows.txt",
    "/fx/workflows/__next._tree.txt",
    "/fx/landing/wind-garden/sky.webp",
  ])("preserves the exact upstream path for %s", (path) => {
    expect(upstream(path)).toBe(`https://grida-fx.vercel.app${path}`);
  });

  // The suffixes Vercel adds to a request with an `rsc` header.
  it.each([
    ["/fx/workflows.txt", ".rsc"],
    ["/fx/workflows/__next._tree.txt", ".rsc"],
    ["/fx/workflows/__next._tree.txt", ".segments/_tree.segment.rsc"],
    [
      "/fx/workflows/pet/__next.workflows.$d$slug.__PAGE__.txt",
      ".segments/workflows/$d$slug/__PAGE__.segment.rsc",
    ],
  ])("asks the static site for %s without %s", (path, suffix) => {
    expect(upstream(path + suffix)).toBe(`https://grida-fx.vercel.app${path}`);
  });
});

describe("Grida Examples routing", () => {
  it.each([
    "/examples",
    "/examples/film-tom-tom",
    "/examples/_next/static/chunks/example.js",
    "/examples/registry/v1/index.json",
    "/examples/registry/v1/schema.json",
    "/examples/llms.txt",
  ])("preserves the exact upstream path for %s", (path) => {
    expect(upstream(path)).toBe(`https://grida-examples.vercel.app${path}`);
  });

  it.each([
    ["/examples/index.txt", ".rsc"],
    ["/examples/film-tom-tom.txt", ".rsc"],
    ["/examples/film-tom-tom/__next._tree.txt", ".segments/_tree.segment.rsc"],
    [
      "/examples/film-tom-tom/__next.$d$slug.__PAGE__.txt",
      ".segments/$d$slug/__PAGE__.segment.rsc",
    ],
  ])("asks the static site for %s without %s", (path, suffix) => {
    expect(upstream(path + suffix)).toBe(
      `https://grida-examples.vercel.app${path}`
    );
  });

  it("scopes the local CORS headers to canvas files", async () => {
    const rules = convertHeaders(await config.headers!());
    const headers = (path: string) =>
      rules.find(({ src }) => new RegExp(src).test(path))?.headers;
    expect(headers("/examples/canvas/hero-main-demo.grida1")).toMatchObject({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
    });
    expect(headers("/examples/film-tom-tom")).toBeUndefined();
  });
});
