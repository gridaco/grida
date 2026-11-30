// GRIDA-SEC-005 — the hosted Account document never executes scripts.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

type AccountResult = {
  data: { user: { id: string; email: string } | null };
  error: { name: string; status: number } | null;
};

const getUser = vi.hoisted(() => vi.fn<() => Promise<AccountResult>>());
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser } }),
}));

import { GET } from "./route";

describe("GET /account", () => {
  beforeEach(() => {
    getUser.mockReset();
  });

  it("shows only escaped account display data under a script-free CSP", async () => {
    getUser.mockResolvedValue({
      data: { user: { id: "private-id", email: "<person>&@example.com" } },
      error: null,
    });

    const response = await GET();
    const document = await response.text();
    const style = document.match(/<style>([\s\S]*?)<\/style>/)?.[1];

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(style).toBeDefined();
    const hash = createHash("sha256").update(style!).digest("base64");
    expect(response.headers.get("content-security-policy")).toBe(
      `default-src 'none'; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
    );
    expect(document).toContain("&lt;person&gt;&amp;@example.com");
    expect(document).not.toContain("private-id");
    expect(document).not.toMatch(/<script|<form|<a\b/);
  });

  it("returns an expired-session document without redirecting the window", async () => {
    getUser.mockResolvedValue({
      data: { user: null },
      error: { name: "AuthSessionMissingError", status: 400 },
    });

    const response = await GET();

    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
    await expect(response.text()).resolves.toContain("Your session has ended");
  });

  it("reports account unavailability without exposing a backend error", async () => {
    getUser.mockRejectedValue(new Error("internal detail"));

    const response = await GET();
    const document = await response.text();

    expect(response.status).toBe(503);
    expect(document).toContain("Account is temporarily unavailable");
    expect(document).not.toContain("internal detail");
  });
});
