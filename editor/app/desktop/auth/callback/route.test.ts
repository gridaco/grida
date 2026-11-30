import { beforeEach, describe, expect, it, vi } from "vitest";

const exchange = vi.hoisted(() =>
  vi.fn<(code: string) => Promise<{ error: { status?: number } | null }>>()
);
vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({ auth: { exchangeCodeForSession: exchange } }),
}));

import { POST } from "./route";

function request(
  code: unknown = "local-code",
  overrides: Record<string, string> = {}
) {
  return new Request("https://grida.test/desktop/auth/callback", {
    method: "POST",
    body: JSON.stringify({ code }),
    headers: {
      "content-type": "application/json",
      "sec-grida-desktop-account-session": "exchange-code",
      "sec-fetch-site": "none",
      "sec-fetch-mode": "no-cors",
      "sec-fetch-dest": "empty",
      ...overrides,
    },
  });
}

beforeEach(() => {
  exchange.mockReset();
  exchange.mockResolvedValue({ error: null });
});

describe("POST /desktop/auth/callback", () => {
  it("exchanges the code without a redirect or renderer document", async () => {
    const response = await POST(request());
    expect(response.status).toBe(204);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(exchange).toHaveBeenCalledExactlyOnceWith("local-code");
  });

  it.each([
    ["sec-grida-desktop-account-session", ""],
    ["origin", "https://grida.test"],
    ["sec-fetch-site", "same-origin"],
    ["sec-fetch-mode", "navigate"],
    ["sec-fetch-dest", "document"],
  ])(
    "refuses a request with invalid native intent header %s",
    async (key, value) => {
      const response = await POST(request("local-code", { [key]: value }));
      expect(response.status).toBe(403);
      expect(exchange).not.toHaveBeenCalled();
    }
  );

  it.each(["", null, 3, "x".repeat(2049)])(
    "refuses invalid codes",
    async (code) => {
      expect((await POST(request(code))).status).toBe(400);
      expect(exchange).not.toHaveBeenCalled();
    }
  );

  it.each([
    [400, 400],
    [429, 503],
    [502, 503],
  ])(
    "distinguishes rejected codes from an unavailable provider for %s",
    async (status, expected) => {
      exchange.mockResolvedValue({ error: { status } });
      const response = await POST(request());
      expect(response.status).toBe(expected);
      expect(response.headers.get("location")).toBeNull();
    }
  );
});
