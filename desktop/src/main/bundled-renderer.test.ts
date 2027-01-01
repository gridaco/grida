// GRIDA-SEC-004 — packaged renderer origin, file containment and session pins.
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { handle, fromPartition } = vi.hoisted(() => {
  const handle = vi.fn<(scheme: string, handler: unknown) => void>();
  return {
    handle,
    fromPartition: vi.fn<
      (partition: string) => { protocol: { handle: typeof handle } }
    >(() => ({ protocol: { handle } })),
  };
});
vi.mock("electron", () => ({ session: { fromPartition } }));

import {
  BUNDLED_RENDERER_BASE_URL,
  createBundledRendererHandler,
  installBundledRenderer,
} from "./bundled-renderer";
import { isBundledRendererRoute } from "./bundled-renderer-origin";
import { bundledSupabaseOrigin } from "../../bundled-library-origin";

let root: string;
let bundle: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "grida-bundled-renderer-"));
  bundle = path.join(root, "bundle");
  await mkdir(path.join(bundle, "assets"), { recursive: true });
  await writeFile(path.join(bundle, "index.html"), "packaged renderer");
  await writeFile(path.join(bundle, "assets", "index-demo.js"), "module");
  await writeFile(
    path.join(bundle, "assets", "grida_canvas_wasm.wasm"),
    "wasm"
  );
  await writeFile(path.join(root, "not-bundled.js"), "outside bundle");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe("bundled Desktop renderer", () => {
  it("registers the scheme on the persistent renderer partition", () => {
    installBundledRenderer(bundle);
    expect(fromPartition).toHaveBeenCalledExactlyOnceWith(
      "persist:grida-desktop-renderer"
    );
    expect(handle).toHaveBeenCalledExactlyOnceWith(
      "grida-app",
      expect.any(Function)
    );
  });

  it("serves a route document and assets with bounded browser privileges", async () => {
    const request = createBundledRendererHandler(bundle);
    const page = await request(
      new Request(`${BUNDLED_RENDERER_BASE_URL}/desktop/file?docId=fixture`)
    );
    expect(page.status).toBe(200);
    expect(await page.text()).toBe("packaged renderer");
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("content-security-policy")).toContain(
      "script-src 'self'"
    );
    expect(page.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'"
    );
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    const asset = await request(
      new Request(`${BUNDLED_RENDERER_BASE_URL}/assets/index-demo.js`)
    );
    expect(asset.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8"
    );
    expect(await asset.text()).toBe("module");
  });

  it("returns empty failures for other origins, unlisted routes and files", async () => {
    const request = createBundledRendererHandler(bundle);
    for (const url of [
      "grida-app://other/desktop/welcome",
      "grida-app://desktop:5000/desktop/welcome",
      "https://desktop/desktop/welcome",
      `${BUNDLED_RENDERER_BASE_URL}/desktop/unsupported`,
      `${BUNDLED_RENDERER_BASE_URL}/index.html`,
      `${BUNDLED_RENDERER_BASE_URL}/assets/../not-bundled.js`,
      `${BUNDLED_RENDERER_BASE_URL}/assets/missing.js`,
      `${BUNDLED_RENDERER_BASE_URL}/assets/nested/different.js`,
    ]) {
      const response = await request(new Request(url));
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
    }
  });

  it.each(["https://grida.co", "http://localhost:3000"])(
    "admits example assets only for images and media in %s Desktop",
    async (editorBaseUrl) => {
      const request = createBundledRendererHandler(bundle, editorBaseUrl);
      const page = await request(
        new Request(`${BUNDLED_RENDERER_BASE_URL}/desktop/welcome?preset=video`)
      );
      const directives = page.headers
        .get("content-security-policy")!
        .split("; ");
      const host = "examples.grida.co";
      const allowed = directives.filter((entry) => entry.includes(host));
      expect(allowed.map((entry) => entry.split(" ")[0]).sort()).toEqual([
        "img-src",
        "media-src",
      ]);
      for (const entry of allowed)
        expect(
          entry.split(" ").filter((source) => source.includes(host))
        ).toEqual(["https://examples.grida.co/assets/"]);
      expect(directives).toContain(
        "connect-src 'self' blob: data: grida-workspace://workspace"
      );
      expect(directives).toContain("script-src 'self' 'wasm-unsafe-eval'");
    }
  );

  it("serves Workbench and its tools with the packaged Canvas WASM", async () => {
    const request = createBundledRendererHandler(bundle);
    for (const pathname of [
      "/desktop/workspace",
      "/desktop/settings",
      "/desktop/tools",
    ]) {
      const page = await request(
        new Request(`${BUNDLED_RENDERER_BASE_URL}${pathname}`)
      );
      expect(page.status).toBe(200);
    }
    const wasm = await request(
      new Request(`${BUNDLED_RENDERER_BASE_URL}/assets/grida_canvas_wasm.wasm`)
    );
    expect(wasm.headers.get("content-type")).toBe("application/wasm");
  });

  it("uses a configured local Library origin for images only in a local build", async () => {
    const localOrigin = "http://127.0.0.1:8042";
    await mkdir(path.join(bundle, ".vite"));
    await writeFile(
      path.join(bundle, ".vite", "library-origin.json"),
      JSON.stringify(localOrigin)
    );
    const url = `${BUNDLED_RENDERER_BASE_URL}/desktop/welcome`;
    const local = await createBundledRendererHandler(
      bundle,
      "http://localhost:3000"
    )(new Request(url));
    const directives = local.headers
      .get("content-security-policy")
      ?.split("; ");
    expect(directives?.find((entry) => entry.startsWith("img-src "))).toContain(
      localOrigin
    );
    expect(
      directives?.find((entry) => entry.startsWith("connect-src "))
    ).not.toContain(localOrigin);
    const stable = await createBundledRendererHandler(bundle)(new Request(url));
    expect(stable.headers.get("content-security-policy")).not.toContain(
      localOrigin
    );
  });

  it("allows public storage images from both local Supabase hostnames only in local Desktop", async () => {
    const url = `${BUNDLED_RENDERER_BASE_URL}/desktop/welcome`;
    const localHandler = createBundledRendererHandler(
      bundle,
      "http://localhost:3000"
    );
    const stableHandler = createBundledRendererHandler(bundle);
    const local = (await localHandler(new Request(url))).headers.get(
      "content-security-policy"
    );
    const stable = (await stableHandler(new Request(url))).headers.get(
      "content-security-policy"
    );
    const localImages = local
      ?.split("; ")
      .find((d) => d.startsWith("img-src "));
    const imageSources = localImages?.split(" ");
    for (const origin of ["http://127.0.0.1:54321", "http://localhost:54321"]) {
      expect(bundledSupabaseOrigin(`${origin}/`, true)).toBe(origin);
      expect(imageSources).toContain(`${origin}/storage/v1/object/public/`);
      expect(imageSources).not.toContain(origin);
      expect(stable).not.toContain(origin);
    }
    expect(local?.split("; ").find((d) => d.startsWith("connect-src "))).toBe(
      "connect-src 'self' blob: data: grida-workspace://workspace"
    );
    expect(bundledSupabaseOrigin("http://localhost:8000", true)).toBe(
      "http://127.0.0.1:54321"
    );
    expect(bundledSupabaseOrigin("http://localhost:54321", false)).toBe(
      "https://mozagqllybnbytfcmvdh-all.supabase.co"
    );
    expect(stable).toContain(
      "https://mozagqllybnbytfcmvdh-all.supabase.co/storage/v1/object/public/"
    );
  });

  it.skipIf(process.platform === "win32")(
    "keeps the physical asset within the package directory",
    async () => {
      await symlink(
        path.join(root, "not-bundled.js"),
        path.join(bundle, "assets", "linked.js")
      );
      const response = await createBundledRendererHandler(bundle)(
        new Request(`${BUNDLED_RENDERER_BASE_URL}/assets/linked.js`)
      );
      expect(response.status).toBe(404);
    }
  );

  it("allows only GET and HEAD", async () => {
    const request = createBundledRendererHandler(bundle);
    const url = `${BUNDLED_RENDERER_BASE_URL}/desktop/welcome`;
    const head = await request(new Request(url, { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const post = await request(new Request(url, { method: "POST" }));
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });

  it("serves an exact script-free migration document outside admitted routes", async () => {
    const request = createBundledRendererHandler(bundle);
    const url = `${BUNDLED_RENDERER_BASE_URL}/renderer-migration`;
    const page = await request(new Request(url));
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain(
      "default-src 'none'"
    );
    expect(await page.text()).toBe("<!doctype html><html lang=en></html>");
    expect(isBundledRendererRoute("/renderer-migration")).toBe(false);
    expect((await request(new Request(`${url}?other=1`))).status).toBe(404);
  });
});
