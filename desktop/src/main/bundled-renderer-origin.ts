// GRIDA-SEC-004 — the packaged Desktop renderer has one fixed authority.
export const BUNDLED_RENDERER_SCHEME_NAME = "grida-app";
const rendererHost = "desktop";
export const BUNDLED_RENDERER_BASE_URL = `${BUNDLED_RENDERER_SCHEME_NAME}://${rendererHost}`;
export const BUNDLED_RENDERER_MIGRATION_PATH = "/renderer-migration";

const routes = new Set([
  "/desktop",
  "/desktop/auth/sign-in",
  "/desktop/onboarding",
  "/desktop/welcome",
  "/desktop/workspace",
  "/desktop/file",
  "/desktop/settings",
  "/desktop/tools",
]);

export function isBundledRendererUrl(url: URL): boolean {
  return (
    url.protocol === `${BUNDLED_RENDERER_SCHEME_NAME}:` &&
    url.hostname === rendererHost &&
    !url.port &&
    !url.username &&
    !url.password
  );
}

export function isBundledRendererRoute(pathname: string): boolean {
  return routes.has(pathname);
}

export function isBundledWorkspaceUrl(url: URL | null): url is URL {
  return url?.pathname === "/desktop/workspace" && isBundledRendererUrl(url);
}
