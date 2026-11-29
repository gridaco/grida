// GRIDA-SEC-006 — see /SECURITY.md
// GRIDA-GG: token — see docs/wg/platform/hosted-ai.md
/**
 * Desktop hosted-AI token mint, same-origin.
 *
 * Exchanges the Electron cookie session for a short-lived, org-scoped AI
 * token (aud `gg:ai`, 15 min). Main invokes the route and delivers the
 * scoped grant to the bundled app's media sidecar. The hosted renderer
 * uses same-origin fetch. The account's cookie session remains the durable
 * credential (GRIDA-SEC-005), and the sidecar stores its grant in memory.
 *
 * Org binding happens at mint time: the optional `{org_id}` body field
 * is membership-verified (`requireOrganizationId` → `assertOrgMember`);
 * without it the session org resolution applies (last-accessed project's
 * org → first membership — the same priority AI billing uses). The
 * request object is deliberately NOT passed to the resolver: this route
 * accepts no org header, so it adds no new org-id trust input
 * (GRIDA-SEC-003 posture).
 *
 * CSRF posture: responses are only readable same-origin (no CORS on
 * /desktop/*), and the Supabase auth cookies are SameSite=Lax, so a
 * cross-site POST neither carries the session nor reads the token.
 */
import {
  requireOrganizationId,
  resolveSessionOrganization,
} from "@/lib/auth/organization";
import { gg } from "@/lib/gg/gg";
import { createClient } from "@/lib/supabase/server";
import { NextResponse } from "next/server";

const NO_STORE = { "cache-control": "no-store" } as const;
const NATIVE_ACCOUNT_SESSION_HEADER = "sec-grida-desktop-account-session";

export async function POST(request: Request) {
  const native = request.headers.has(NATIVE_ACCOUNT_SESSION_HEADER);
  if (
    native &&
    (request.headers.get(NATIVE_ACCOUNT_SESSION_HEADER) !== "mint-ai" ||
      request.headers.has("origin") ||
      request.headers.get("sec-fetch-site") !== "none" ||
      request.headers.get("sec-fetch-mode") !== "no-cors" ||
      request.headers.get("sec-fetch-dest") !== "empty")
  ) {
    return NextResponse.json(
      { error: { code: "native_account_session_required" } },
      { status: 403, headers: NO_STORE }
    );
  }
  try {
    // Inside the try so a throw from createClient / getUser / the Upstash
    // limiter still yields the JSON no-store envelope, not Next's default 500.
    const client = await createClient();
    const {
      data: { user },
    } = await client.auth.getUser();

    if (!user) {
      return NextResponse.json(
        { error: { code: "unauthorized" } },
        { status: 401, headers: NO_STORE }
      );
    }

    const grant = await gg.mint(user, {
      organization: (userId) =>
        resolveMintOrganization(request, userId, client),
    });
    return NextResponse.json(
      native ? { ...grant, account_subject: user.id } : grant,
      { headers: NO_STORE }
    );
  } catch (err) {
    return errorResponse(err);
  }
}

type MintOrganization = { id: number; name: string };

async function resolveMintOrganization(
  request: Request,
  user_id: string,
  client: Awaited<ReturnType<typeof createClient>>
): Promise<MintOrganization | null> {
  const body = await request.json().catch(() => ({}));
  const inputOrgId = (body as { org_id?: unknown }).org_id;

  if (inputOrgId == null) {
    return await resolveSessionOrganization(user_id);
  }

  if (typeof inputOrgId !== "number" && typeof inputOrgId !== "string") {
    throw new MintRequestError("invalid org_id");
  }
  // Membership-verified (assertOrgMember inside); note: no `request`
  // passed — body input only, never a header.
  const id = await requireOrganizationId({ user_id, inputOrgId });
  const { data: org } = await client
    .from("organization")
    .select("id, name")
    .eq("id", id)
    .maybeSingle();
  // Member-verified id must be readable under RLS; treat a miss as an
  // internal inconsistency rather than minting with an unknown slug.
  if (!org) throw new Error("organization row unreadable");
  return { id: org.id, name: org.name };
}

class MintRequestError extends Error {}

function errorResponse(err: unknown): NextResponse {
  if (err instanceof gg.TokenError && err.code === "not_configured") {
    return NextResponse.json(
      { error: { code: "not_configured" } },
      { status: 503, headers: NO_STORE }
    );
  }
  if (err instanceof gg.MintError) {
    if (err.code === "unavailable") {
      return NextResponse.json(
        { error: { code: "mint_failed" } },
        { status: 503, headers: NO_STORE }
      );
    }
    return NextResponse.json(
      { error: { code: err.code } },
      { status: err.code === "rate_limited" ? 429 : 409, headers: NO_STORE }
    );
  }
  if (err instanceof MintRequestError) {
    return NextResponse.json(
      { error: { code: "invalid_request" } },
      { status: 400, headers: NO_STORE }
    );
  }
  // `requireOrganizationId` throws OrganizationError (duck-typed here — the
  // class itself is lint-barred under app/desktop/**). Membership /
  // resolution failures collapse into the no-usable-org state; malformed
  // input is a 400; everything else stays opaque.
  const code = (err as { code?: unknown })?.code;
  if (code === "not_member" || code === "org_not_found") {
    return NextResponse.json(
      { error: { code: "no_organization" } },
      { status: 409, headers: NO_STORE }
    );
  }
  if (code === "invalid_input") {
    return NextResponse.json(
      { error: { code: "invalid_request" } },
      { status: 400, headers: NO_STORE }
    );
  }
  // Upstream errors may carry request credentials; keep diagnostics fixed too.
  console.error("[desktop-ai-token] mint failed");
  return NextResponse.json(
    { error: { code: "mint_failed" } },
    { status: 500, headers: NO_STORE }
  );
}
