// GRIDA-SEC-004 — a dedicated session serves the packaged HTML and assets.
import { session, type CustomScheme, type Session } from "electron";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  bundledLibraryOrigin,
  bundledLibraryOriginFile,
} from "../../bundled-library-origin";
import {
  BUNDLED_RENDERER_MIGRATION_PATH,
  BUNDLED_RENDERER_SCHEME_NAME,
  isBundledRendererRoute,
  isBundledRendererUrl,
} from "./bundled-renderer-origin";

export { BUNDLED_RENDERER_BASE_URL } from "./bundled-renderer-origin";

export const BUNDLED_RENDERER_SCHEME: CustomScheme = {
  scheme: BUNDLED_RENDERER_SCHEME_NAME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
  },
};

export function bundledRendererSession(): Session {
  return session.fromPartition("persist:grida-desktop-renderer");
}

const assetTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".webp", "image/webp"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".avif", "image/avif"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
  [".wasm", "application/wasm"],
]);

const motionAssets = new Map([
  ["dance.glb", "model/gltf-binary"],
  ["samba.glb", "model/gltf-binary"],
  ["CC0-1.0.txt", "text/plain; charset=utf-8"],
  ["README.md", "text/plain; charset=utf-8"],
  ["SAMBA-LICENSE.md", "text/plain; charset=utf-8"],
]);

const brandAssets = new Set([
  "/brand/grida-symbol-240.svg",
  "/brands/figma/symbol-outline.svg",
]);

const onboardingAssets = new Set([
  "/onboarding/welcome.webp",
  "/onboarding/chatgpt.webp",
  "/onboarding/workspace.webp",
]);

const productionPublicStorage =
  "https://mozagqllybnbytfcmvdh-all.supabase.co/storage/v1/object/public/";
const localPublicStorage = "http://127.0.0.1:54321/storage/v1/object/public/";

const baseCsp = [
  "default-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "media-src 'self' data: blob: grida-workspace://workspace https://fx-cdn.grida.co/showcase/",
  "font-src 'self' data:",
  "connect-src 'self' blob: data: grida-workspace://workspace",
  "worker-src 'self' blob:",
  "frame-src about:",
];

function responseHeaders(type: string, csp: string): Headers {
  return new Headers({
    "Cache-Control": "no-store",
    "Content-Security-Policy": csp,
    "Content-Type": type,
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
}

type BundledAsset = Readonly<{ relativePath: string; mime: string }>;

function bundledAsset(requestUrl: string): BundledAsset | undefined {
  const url = URL.parse(requestUrl);
  if (!url || !isBundledRendererUrl(url)) return;
  if (isBundledRendererRoute(url.pathname)) {
    return { relativePath: "index.html", mime: "text/html; charset=utf-8" };
  }
  if (url.pathname === "/templates/slides/index.json") {
    return {
      relativePath: "templates/slides/index.json",
      mime: "application/json",
    };
  }
  if (
    /^\/templates\/slides\/[a-zA-Z0-9][a-zA-Z0-9_.-]*\.canvas\.zip$/.test(
      url.pathname
    )
  ) {
    return { relativePath: url.pathname.slice(1), mime: "application/zip" };
  }
  if (url.pathname.startsWith("/assets/motions/")) {
    const mime = motionAssets.get(
      url.pathname.slice("/assets/motions/".length)
    );
    return mime ? { relativePath: url.pathname.slice(1), mime } : undefined;
  }
  if (brandAssets.has(url.pathname)) {
    return { relativePath: url.pathname.slice(1), mime: "image/svg+xml" };
  }
  if (onboardingAssets.has(url.pathname)) {
    return { relativePath: url.pathname.slice(1), mime: "image/webp" };
  }
  if (!/^\/assets\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(url.pathname)) return;
  const mime = assetTypes.get(path.extname(url.pathname));
  if (mime) return { relativePath: url.pathname.slice(1), mime };
}

/** Install on the renderer partition after Electron is ready. */
export function installBundledRenderer(
  bundleRoot: string,
  editorBaseUrl?: string
): void {
  bundledRendererSession().protocol.handle(
    BUNDLED_RENDERER_SCHEME_NAME,
    createBundledRendererHandler(bundleRoot, editorBaseUrl)
  );
}

export function createBundledRendererHandler(
  bundleRoot: string,
  editorBaseUrl = "https://grida.co"
): (request: Request) => Promise<Response> {
  const local = editorBaseUrl === "http://localhost:3000";
  const storage = local ? localPublicStorage : productionPublicStorage;
  const bundleDirectory = realpath(bundleRoot).catch(() => undefined);
  const csp = bundleDirectory
    .then(async (root) => {
      if (!root) return [];
      const file = await realpath(path.join(root, bundledLibraryOriginFile));
      if (!file.startsWith(root + path.sep)) return [];
      return [
        bundledLibraryOrigin(JSON.parse(await readFile(file, "utf8")), local),
      ];
    })
    .catch(() => [])
    .then((extra) =>
      [
        ...baseCsp,
        `img-src 'self' data: blob: grida-workspace://workspace https://library.grida.co https://fx-cdn.grida.co/showcase/ https://images.unsplash.com https://upload.wikimedia.org ${[storage, ...extra].join(" ")}`,
      ].join("; ")
    );
  return async (request) => {
    const contentPolicy = await csp;
    const errorHeaders = responseHeaders(
      "text/plain; charset=utf-8",
      contentPolicy
    );
    if (request.method !== "GET" && request.method !== "HEAD") {
      errorHeaders.set("Allow", "GET, HEAD");
      return new Response(null, { status: 405, headers: errorHeaders });
    }
    const url = URL.parse(request.url);
    if (
      url &&
      isBundledRendererUrl(url) &&
      url.pathname === BUNDLED_RENDERER_MIGRATION_PATH &&
      !url.search &&
      !url.hash
    ) {
      return new Response(
        request.method === "HEAD"
          ? null
          : "<!doctype html><html lang=en></html>",
        {
          headers: responseHeaders(
            "text/html; charset=utf-8",
            "default-src 'none'; base-uri 'none'; frame-ancestors 'none'"
          ),
        }
      );
    }
    const missing = () =>
      new Response(null, { status: 404, headers: errorHeaders });
    const asset = bundledAsset(request.url);
    if (!asset) return missing();

    try {
      const root = await bundleDirectory;
      if (!root) return missing();
      const file = await realpath(path.join(root, asset.relativePath));
      if (!file.startsWith(`${root}${path.sep}`)) return missing();
      const content = await readFile(file);
      const headers = responseHeaders(asset.mime, contentPolicy);
      return new Response(
        request.method === "HEAD" ? null : new Uint8Array(content),
        { headers }
      );
    } catch {
      return missing();
    }
  };
}
