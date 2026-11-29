/**
 * GRIDA-SEC-005 — fixed same-origin account-state projection.
 *
 * Desktop session read, same-origin.
 *
 * Electron Main calls this route using the hosted account cookie jar.
 * The editor proxy refreshes session cookies before handling the request.
 *
 * Signed-out is an expected state, not an error: responds 200 with
 * `{ user: null }`.
 */
import { createClient } from "@/lib/supabase/server";
import { desktop_account_session } from "@/lib/desktop/account-session-state";
import { NextResponse } from "next/server";

const NO_STORE = { "cache-control": "no-store" } as const;

export async function GET() {
  const client = await createClient();
  const {
    data: { user },
    error,
  } = await client.auth.getUser();

  const state = desktop_account_session.classify({
    has_user: user !== null,
    error,
  });
  if (state === "unavailable") {
    return NextResponse.json(
      { error: "account_unavailable" },
      { status: 503, headers: NO_STORE }
    );
  }

  if (state === "signed-out" || !user) {
    return NextResponse.json({ user: null }, { headers: NO_STORE });
  }

  return NextResponse.json(
    {
      user: {
        id: user.id,
        email: user.email ?? null,
        name: user.user_metadata?.full_name ?? user.user_metadata?.name ?? null,
        avatar_url: user.user_metadata?.avatar_url ?? null,
      },
    },
    { headers: NO_STORE }
  );
}
