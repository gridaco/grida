import { DesktopCompatibility } from "@grida/desktop-bridge";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" };

export function GET(): Response {
  const policy = DesktopCompatibility.parseSupportPolicy({
    minimumVersion: process.env.GRIDA_DESKTOP_MINIMUM_VERSION,
    installerVersion: process.env.GRIDA_DESKTOP_INSTALLER_VERSION,
  });
  return policy
    ? Response.json(policy, { headers: NO_STORE })
    : Response.json(
        { error: "desktop_support_policy_unavailable" },
        { status: 503, headers: NO_STORE }
      );
}

export function HEAD(): Response {
  const { status, headers } = GET();
  return new Response(null, { status, headers });
}
