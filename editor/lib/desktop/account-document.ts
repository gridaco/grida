/** GRIDA-SEC-005 — read-only HTML in the Desktop account cookie session. */
import "server-only";
import { createHash } from "node:crypto";
import { NextResponse } from "next/server";

export namespace desktop_account_document {
  export type State =
    | { kind: "signed-in"; email: string | null }
    | { kind: "signed-out" }
    | { kind: "unavailable" };

  const style = `
    :root { color-scheme: light dark; font: 15px system-ui, sans-serif; }
    body { margin: 0; color: CanvasText; background: Canvas; }
    main { box-sizing: border-box; max-width: 42rem; margin: auto; padding: 3rem 1.5rem; }
    h1 { margin: 0 0 0.5rem; font-size: 1.625rem; }
    p { margin: 0 0 1.5rem; line-height: 1.5; }
    dl { padding: 1rem; margin: 0; border: 1px solid GrayText; border-radius: 0.75rem; }
    dt { font-weight: 600; }
    dd { margin: 0.25rem 0 0; overflow-wrap: anywhere; }
  `;
  const styleHash = createHash("sha256").update(style).digest("base64");
  const headers = {
    "cache-control": "no-store",
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": `default-src 'none'; style-src 'sha256-${styleHash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "x-robots-tag": "noindex, nofollow",
  };

  export function respond(state: State, method = "GET"): NextResponse {
    const view = content(state);
    const document =
      `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<title>Grida Account</title><style>${style}</style></head>` +
      `<body><main><h1>Account</h1>${view.html}</main></body></html>`;
    return new NextResponse(method === "HEAD" ? null : document, {
      status: view.status,
      headers,
    });
  }

  function content(state: State): { status: number; html: string } {
    switch (state.kind) {
      case "signed-out":
        return {
          status: 401,
          html: "<p>Your session has ended. Sign in through Grida Desktop to continue.</p>",
        };
      case "unavailable":
        return {
          status: 503,
          html: "<p>Account is temporarily unavailable. Try opening it again in a moment.</p>",
        };
      case "signed-in":
        return {
          status: 200,
          html:
            "<p>The Grida account you’re signed in with.</p>" +
            (state.email
              ? `<dl><dt>Email</dt><dd>${escapeHtml(state.email)}</dd></dl>`
              : ""),
        };
    }
  }

  function escapeHtml(text: string): string {
    return text
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
  }
}
