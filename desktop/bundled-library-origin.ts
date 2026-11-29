// GRIDA-SEC-004 — first-party Library image configuration is owned by the bundle.
export const bundledLibraryOriginFile = ".vite/library-origin.json";

export const bundledSupabaseOrigins = {
  production: "https://mozagqllybnbytfcmvdh-all.supabase.co",
  local: ["http://127.0.0.1:54321", "http://localhost:54321"],
} as const;

export function bundledSupabaseOrigin(
  configured: string | undefined,
  local: boolean
): string {
  if (!local) return bundledSupabaseOrigins.production;
  const origin = configured?.replace(/\/$/, "");
  return (
    bundledSupabaseOrigins.local.find((allowed) => allowed === origin) ??
    bundledSupabaseOrigins.local[0]
  );
}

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
