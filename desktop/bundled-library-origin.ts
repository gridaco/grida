// GRIDA-SEC-004 — first-party Library image configuration is owned by the bundle.
export const bundledLibraryOriginFile = ".vite/library-origin.json";

export function bundledLibraryOrigin(value: unknown, local: boolean): string {
  if (typeof value !== "string")
    throw new Error("Invalid Desktop Library origin");
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" &&
      !(local && loopback && url.protocol === "http:")) ||
    url.href !== url.origin + "/" ||
    /[;*\s]/.test(url.origin)
  )
    throw new Error("Invalid Desktop Library origin");
  return url.origin;
}
