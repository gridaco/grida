/** GRIDA-SEC-005 — a script-free Account view for the hosted cookie session. */
import { desktop_account_document } from "@/lib/desktop/account-document";
import { desktop_account_session } from "@/lib/desktop/account-session-state";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  try {
    const client = await createClient();
    const {
      data: { user },
      error,
    } = await client.auth.getUser();
    const state = desktop_account_session.classify({
      has_user: user !== null,
      error,
    });
    if (state === "signed-in" && user) {
      return desktop_account_document.respond({
        kind: "signed-in",
        email: user.email ?? null,
      });
    }
    return desktop_account_document.respond({
      kind: state === "signed-out" ? "signed-out" : "unavailable",
    });
  } catch {
    return desktop_account_document.respond({ kind: "unavailable" });
  }
}
