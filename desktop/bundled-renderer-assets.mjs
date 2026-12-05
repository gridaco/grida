// GRIDA-SEC-004 — the runtime and package verifier use the same flat asset policy.
import path from "node:path";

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

/** @param {unknown} relativePath A bundle-relative path from the URL or build manifest. */
export function bundledRendererAssetMime(relativePath) {
  if (
    typeof relativePath !== "string" ||
    !/^assets\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(relativePath)
  )
    return undefined;
  return assetTypes.get(path.extname(relativePath));
}
