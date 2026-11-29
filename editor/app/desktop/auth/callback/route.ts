// GRIDA-SEC-005 — the desktop exchanges the code with its cookie-held verifier.
import { createClient } from "@/lib/supabase/server";

const headers = { "cache-control": "no-store" };

export async function POST(request: Request): Promise<Response> {
  if (
    request.headers.get("sec-grida-desktop-account-session") !==
      "exchange-code" ||
    request.headers.has("origin") ||
    request.headers.get("sec-fetch-site") !== "none" ||
    request.headers.get("sec-fetch-mode") !== "no-cors" ||
    request.headers.get("sec-fetch-dest") !== "empty"
  ) {
    return new Response(null, { status: 403, headers });
  }

  const payload: unknown = await request.json().catch(() => null);
  const code =
    payload && typeof payload === "object" && "code" in payload
      ? payload.code
      : null;
  if (typeof code !== "string" || !code || code.length > 2048) {
    return new Response(null, { status: 400, headers });
  }

  try {
    const client = await createClient();
    const { error } = await client.auth.exchangeCodeForSession(code);
    if (!error) return new Response(null, { status: 204, headers });
    const status = error.status;
    return new Response(null, {
      status:
        status === undefined || status === 429 || status >= 500 ? 503 : 400,
      headers,
    });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}
