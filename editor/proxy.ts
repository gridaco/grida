/**
 * @fileoverview
 * Next.js Proxy entrypoint.
 *
 * Starting in **Next.js 16**, `proxy.ts` is the new name for what used to be
 * `middleware.ts` (same runtime + semantics) — it is *not* a custom concept in
 * this repo. Keep implementing and maintaining this file exactly as we would
 * have done in `middleware.ts`.
 *
 * Reference: https://nextjs.org/docs/app/getting-started/proxy
 */
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { apiPolicy } from "./lib/api/policy";
import { isReservedAppHostname } from "./lib/domains";

const IS_PROD = process.env.NODE_ENV === "production";
const IS_DEV = process.env.NODE_ENV === "development";
const desktopEndpoints = new Set([
  "/desktop/auth/callback",
  "/desktop/auth/me",
  "/desktop/auth/migrate-onboarding",
  "/desktop/auth/sign-out",
  "/desktop/auth/start",
  "/desktop/auth/token",
  "/desktop/billing/summary",
  "/desktop/library",
  "/desktop/support-policy",
]);

if (!process.env.NEXT_PUBLIC_SUPABASE_URL) {
  console.warn(
    "[CONTRIBUTOR MODE]: Supabase Backend is not configured - some features may be restricted"
  );
}

export async function proxy(req: NextRequest) {
  // GRIDA-SEC-012 — machine dispatch precedes all browser/tenant work.
  // Admission here grants no identity; each registered handler authenticates
  // using its own declared credential family.
  if (apiPolicy.matches(req.nextUrl.pathname)) {
    return apiPolicy.respond(req) ?? NextResponse.next({ request: req });
  }

  // Canonical source bridge authenticates its dedicated workload in the route.
  // No browser session refresh, tenant routing or cookie authority applies.
  if (
    req.nextUrl.pathname.startsWith("/internal/platform/accounts/") ||
    req.nextUrl.pathname.startsWith("/internal/platform/products/")
  ) {
    return NextResponse.next({ request: req });
  }

  // Check if the request path starts with /dev/ and NODE_ENV is not development
  if (req.nextUrl.pathname.startsWith("/dev/") && !IS_DEV) {
    return new NextResponse("Not Found", { status: 404 });
  }

  // GRIDA-SEC-002 —
  // see editor/app/(insiders)/layout.tsx and /SECURITY.md.
  //
  // The `(insiders)` route group is a developer harness with intentionally
  // unauthenticated server actions (mutators that take an arbitrary
  // `organizationId` as the first argument). It MUST NOT be reachable from
  // any non-development environment. Block both page loads and server-action
  // POSTs at the proxy — the gate runs before any handler, so this also
  // covers `Next-Action` invocations against `/insiders/*`.
  if (
    (req.nextUrl.pathname === "/insiders" ||
      req.nextUrl.pathname.startsWith("/insiders/")) &&
    !IS_DEV
  ) {
    return new NextResponse("Not Found", { status: 404 });
  }

  // GRIDA-SEC-001 — retired machine ingress must never reach a handler.
  if (
    req.nextUrl.pathname === "/webhooks" ||
    req.nextUrl.pathname.startsWith("/webhooks/")
  ) {
    return new NextResponse("Not Found", { status: 404 });
  }

  // Reserve this namespace on app hosts so retired Desktop URLs cannot match
  // the web workspace's dynamic organization and project routes.
  const { pathname, hostname } = req.nextUrl;
  if (
    (pathname === "/desktop" || pathname.startsWith("/desktop/")) &&
    !desktopEndpoints.has(pathname) &&
    (isReservedAppHostname(hostname) ||
      hostname === "localhost" ||
      hostname === "[::1]" ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
      hostname === process.env.VERCEL_URL ||
      hostname === process.env.VERCEL_BRANCH_URL)
  ) {
    return new NextResponse("Not Found", { status: 404 });
  }

  const isRead = req.method === "GET" || req.method === "HEAD";
  // An independent machine-readable release policy remains available during
  // browser page maintenance.
  const desktopSupportPolicyRead =
    isRead && req.nextUrl.pathname === "/desktop/support-policy";
  // GRIDA-SEC-005 — the fixed Desktop Account document owns cookie auth.
  // Keep its maintenance response script-free on the app's hosted and local
  // origins. A tenant's own /account route follows normal proxy handling.
  const desktopAccountRead =
    isRead &&
    req.nextUrl.pathname === "/account" &&
    ["grida.co", "localhost", "127.0.0.1", "[::1]"].includes(
      req.nextUrl.hostname
    );

  // #region maintenance mode
  if (IS_PROD && !desktopSupportPolicyRead) {
    try {
      // Edge Config value reused per server instance; see the module for scope,
      // TTL configuration and error behavior.
      const { isInMaintenanceMode } =
        await import("./lib/maintenance/server-instance-cache");

      // If is in maintenance mode, point the url pathname to the maintenance page
      if (await isInMaintenanceMode()) {
        if (desktopAccountRead) {
          const { desktop_account_document } =
            await import("./lib/desktop/account-document");
          return desktop_account_document.respond(
            { kind: "unavailable" },
            req.method
          );
        }
        req.nextUrl.pathname = `/maintenance`;

        // Rewrite to the url
        return NextResponse.rewrite(req.nextUrl);
      }
    } catch (error) {
      // show the default page if EDGE_CONFIG env var is missing,
      // but log the error to the console
      console.error(error);
    }
  }
  // #endregion maintenance mode

  let res: NextResponse;

  // ------------------------------------------------------------
  // contributor dx
  const env_not_set_but_can_skip_on_local_dev =
    process.env.NODE_ENV === "development" &&
    (!process.env.NEXT_PUBLIC_SUPABASE_URL ||
      !process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY);

  const publicMetadataRead =
    desktopSupportPolicyRead ||
    (isRead &&
      (req.nextUrl.pathname === "/ai/models" ||
        req.nextUrl.pathname === "/ai/models/feed"));

  // Public metadata never depends on identity/session refresh. Tenant-host
  // routing still applies.
  if (
    publicMetadataRead ||
    desktopAccountRead ||
    env_not_set_but_can_skip_on_local_dev
  ) {
    res = NextResponse.next({ request: req });
    if (!publicMetadataRead && !desktopAccountRead) {
      console.warn(
        "SUPABASE_URL or SUPABASE_PUBLISHABLE_KEY is not set this will break all db-requests, please set them in the .env.local file",
        "If you are just testing things around, you can ignore this message",
        "Learn more at https://github.com/gridaco/grida/blob/main/CONTRIBUTING.md"
      );
    }
  } else {
    const { updateSession } = await import("./lib/supabase/proxy");
    res = await updateSession(req);
  }
  // ------------------------------------------------------------

  const { TenantMiddleware } = await import("./lib/tenant/middleware");
  const routed = await TenantMiddleware.routeProxyRequest(req, res);
  if (routed) return routed;

  return res;
}

// Ensure the middleware is only called for relevant paths.
export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - monitoring (sentry telemetry)
     */
    "/((?!_next/static|_next/image|favicon.ico|monitoring).*)",
  ],
};
