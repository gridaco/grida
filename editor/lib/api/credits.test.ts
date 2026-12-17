import assert from "node:assert/strict";
// GRIDA-EE: billing
// GRIDA-SEC-010 / GRIDA-SEC-012 — cached credits require current native membership.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT, jwtVerify } from "jose";
import { accountApi } from "./account";

const issuer = "http://127.0.0.1:55431/auth/v1";
const dataOrigin = "http://127.0.0.1:55432";
const endpoint = "http://127.0.0.1:3041/api/v1/account/credits";
const clientId = "11111111-1111-4111-8111-111111111111";
const users = [
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
];
const key = new Uint8Array(32).fill(37);
const orgs = [
  { id: 1, name: "local", display_name: "Local" },
  { id: 2, name: "acme", display_name: "Acme" },
];
const handlers = accountApi.bind("account.credits");
let visible: Record<string, typeof orgs>;
let databaseStatus: number;
let platformStatus: number;
let creditRow: Record<string, unknown>;

async function token(user = users[0], claims: Record<string, unknown> = {}) {
  return new SignJWT({
    iss: issuer,
    aud: "authenticated",
    sub: user,
    client_id: clientId,
    session_id: "44444444-4444-4444-8444-444444444444",
    exp: Math.floor(Date.now() / 1000) + 300,
    ...claims,
  })
    .setProtectedHeader({ alg: "HS256" })
    .sign(key);
}
function request(value?: string, method = "GET", query = "?organization_id=1") {
  return new Request(endpoint + query, {
    method,
    headers: {
      ...(value ? { authorization: `Bearer ${value}` } : {}),
      cookie: "browser-user=another-account; organization=acme",
    },
  });
}
const fetcher = vi.fn<typeof fetch>(async (target, init) => {
  const headers = new Headers(init?.headers);
  const url = new URL(String(target));
  if (url.origin === "https://platform.example.test") {
    const id = Number(url.pathname.split("/")[5]);
    assert.equal(
      url.pathname,
      `/platform/v1/billing/organizations/${id}/credits`
    );
    assert.equal(headers.get("authorization"), `Bearer ${"p".repeat(43)}`);
    assert.equal(headers.get("x-grida-workload-key-id"), "m4-ssr");
    assert.equal(headers.has("x-grida-account-token"), false);
    assert.equal(headers.has("apikey"), false);
    assert.equal(headers.has("cookie"), false);
    const { payload } = await jwtVerify(
      headers.get("x-grida-native-token")!,
      key,
      { issuer, audience: "authenticated" }
    );
    assert.ok(visible[payload.sub!].some((org) => org.id === id));
    if (platformStatus !== 200)
      return new Response("private billing diagnostics", {
        status: platformStatus,
      });
    return Response.json({ organization_id: String(id), ...creditRow });
  }
  const { payload } = await jwtVerify(
    headers.get("authorization")!.slice(7),
    key,
    { issuer, audience: "authenticated" }
  );
  if (url.href === `${issuer}/oauth/userinfo`) {
    return Response.json({
      sub: payload.sub,
      name: "Verified User",
      email: null,
    });
  }
  if (url.origin === dataOrigin && url.pathname === "/rest/v1/organization") {
    assert.equal(headers.get("apikey"), "synthetic-public-key");
    assert.equal(headers.has("cookie"), false);
    assert.equal(url.searchParams.get("select"), "id,name,display_name");
    if (databaseStatus !== 200)
      return new Response("private database diagnostics", {
        status: databaseStatus,
      });
    const id = Number(url.searchParams.get("id")?.slice(3));
    const rows = visible[payload.sub!].filter((row) => row.id === id);
    return Response.json(rows, {
      headers: { "content-range": rows.length ? "0-0/1" : "*/0" },
    });
  }
  throw new Error("Unexpected fixture request.");
});

beforeEach(() => {
  databaseStatus = 200;
  platformStatus = 200;
  vi.stubEnv("GRIDA_PLATFORM_BILLING_ORIGIN", "https://platform.example.test");
  vi.stubEnv("GRIDA_PLATFORM_SSR_KEY_ID", "m4-ssr");
  vi.stubEnv("GRIDA_PLATFORM_SSR_TOKEN", "p".repeat(43));
  creditRow = {
    account_present: true,
    state: "cached",
    source: "cache",
    currency: "USD",
    balance_cents: 25,
    cache_updated_at: "2026-09-07T00:00:00Z",
    billing_gate: { allowed: true, reason: null },
  };
  visible = { [users[0]]: [orgs[0]], [users[1]]: [orgs[1]] };
  fetcher.mockClear();
  vi.stubGlobal("fetch", fetcher);
  vi.stubEnv("GRIDA_OAUTH_ISSUER", issuer);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", dataOrigin);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "synthetic-public-key");
  vi.stubEnv("GRIDA_OAUTH_CLIENT_IDS", clientId);
  for (const name of [
    "SUPABASE_SECRET_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "GG_TOKEN_SECRET",
    "METRONOME_API_KEY",
    "STRIPE_SECRET_KEY",
  ])
    vi.stubEnv(name, "");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("native credits operation", () => {
  it("reads each verified user's credits despite conflicting browser cookies and no provider configuration", async () => {
    for (let i = 0; i < users.length; i++) {
      const value = await token(users[i]);
      const response = await handlers.GET(
        request(value, "GET", `?organization_id=${orgs[i].id}`)
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        organization: orgs[i],
        account_present: true,
        state: "cached",
        source: "cache",
        currency: "USD",
        balance_cents: 25,
        cache_updated_at: creditRow.cache_updated_at,
        billing_gate: { allowed: true, reason: null },
      });
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.has("set-cookie")).toBe(false);
      expect(response.headers.has("location")).toBe(false);
      const recent = fetcher.mock.calls.slice(-3, -1);
      expect(recent.map(([target]) => new URL(String(target)).origin)).toEqual([
        new URL(issuer).origin,
        dataOrigin,
      ]);
      for (const [, init] of recent) {
        expect(new Headers(init?.headers).get("authorization")).toBe(
          `Bearer ${value}`
        );
        expect(new Headers(init?.headers).has("cookie")).toBe(false);
      }
    }
  });
  it("denies another or nonexistent organization with the same safe result", async () => {
    const value = await token();
    const responses = await Promise.all(
      [2, 999].map((id) =>
        handlers.GET(request(value, "GET", `?organization_id=${id}`))
      )
    );
    expect(responses.map((r) => r.status)).toEqual([403, 403]);
    expect(await responses[0].json()).toEqual(await responses[1].json());
  });
  it("checks visibility again after membership removal with the same credential", async () => {
    const value = await token();
    expect((await handlers.GET(request(value))).status).toBe(200);
    visible[users[0]] = [];
    expect((await handlers.GET(request(value))).status).toBe(403);
  });
  it("distinguishes missing billing account from denied membership and zero", async () => {
    creditRow = {
      account_present: false,
      state: "not_provisioned",
      source: "cache",
      currency: "USD",
      balance_cents: null,
      cache_updated_at: null,
      billing_gate: { allowed: false, reason: "not_provisioned" },
    };
    const response = await handlers.GET(request(await token()));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      account_present: false,
      state: "not_provisioned",
      balance_cents: null,
      cache_updated_at: null,
      billing_gate: { allowed: false, reason: "not_provisioned" },
    });
  });
  it("keeps cached billing eligibility separate from an unknown displayed balance", async () => {
    creditRow.cache_updated_at = null;
    creditRow.balance_cents = null;
    creditRow.state = "uncached";
    const response = await handlers.GET(request(await token()));
    expect(await response.json()).toMatchObject({
      state: "uncached",
      balance_cents: null,
      cache_updated_at: null,
      billing_gate: { allowed: true, reason: null },
    });
  });
  it.each([
    "",
    "?organization_id=0",
    "?organization_id=-1",
    "?organization_id=01",
    "?organization_id=1.5",
    "?organization_id=1&organization_id=2",
    "?organization_id=1&user_id=other",
    "?organization_id=9007199254740992",
    "?organization_id=%31",
    "?%6frganization_id=1",
    "?org=local",
    "?after=1",
  ])("rejects unowned or noncanonical input before I/O: %s", async (query) => {
    const response = await handlers.GET(request(await token(), "GET", query));
    expect(response.status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([
    undefined,
    { client_id: undefined },
    { aud: "gg:ai" },
    { client_id: users[0] },
  ])("rejects missing or wrong credential family %#", async (claims) => {
    expect(
      (
        await handlers.GET(
          request(claims ? await token(users[0], claims) : undefined)
        )
      ).status
    ).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("does not query credits after failed live verification", async () => {
    fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await handlers.GET(request(await token()))).status).toBe(401);
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it.each([401, 403, 404, 500])(
    "returns safe errors for database status %i",
    async (status) => {
      databaseStatus = status;
      const response = await handlers.GET(request(await token()));
      expect(response.status).toBe(
        status === 401 || status === 403 ? status : 503
      );
      const body = await response.json();
      expect(body.error).toBeDefined();
      expect(body.balance_cents).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain("private");
    }
  );
  it("rejects malformed credit data without an invented balance", async () => {
    creditRow.balance_cents = "25";
    const response = await handlers.GET(request(await token()));
    expect(response.status).toBe(503);
    expect((await response.json()).balance_cents).toBeUndefined();
  });
  it("HEAD authenticates and checks membership without a response body", async () => {
    const response = await handlers.HEAD(request(await token(), "HEAD"));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it.each(["OPTIONS", "POST", "PUT", "PATCH", "DELETE"] as const)(
    "%s needs no organization and reads nothing",
    async (method) => {
      const response = await handlers[method](request(undefined, method, ""));
      expect(response.status).toBe(method === "OPTIONS" ? 204 : 405);
      expect(response.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
      expect(fetcher).not.toHaveBeenCalled();
    }
  );
});

describe("published native Platform credit projection", () => {
  beforeEach(() => {
    creditRow = {
      account_present: true,
      state: "uncached",
      source: "cache",
      currency: "USD",
      balance_cents: null,
      cache_updated_at: null,
      billing_gate: { allowed: false, reason: "no_balance" },
    };
  });
  it("retains the published DTO and original native authority without reading source finance", async () => {
    const credential = await token();
    const response = await handlers.GET(request(credential));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      organization: orgs[0],
      account_present: true,
      state: "uncached",
      source: "cache",
      currency: "USD",
      balance_cents: null,
      cache_updated_at: null,
      billing_gate: { allowed: false, reason: "no_balance" },
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(
      fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)
    ).toEqual([
      "/auth/v1/oauth/userinfo",
      "/rest/v1/organization",
      "/platform/v1/billing/organizations/1/credits",
    ]);
    const head = await handlers.HEAD(request(credential, "HEAD"));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });
  it.each([
    ["740", 74, false, true],
    ["740", 74, true, false],
    ["0", 0, false, false],
  ] as const)(
    "projects %s mills as %s cents with restricted=%s and allowed=%s",
    async (available_mills, balance_cents, restricted, allowed) => {
      const cache_updated_at = "2026-10-06T00:00:00.123456789Z";
      creditRow = {
        account_present: true,
        state: "current",
        source: "shared_credit",
        currency: "USD",
        balance_cents,
        cache_updated_at,
        billing_gate: {
          allowed,
          reason: allowed ? null : "shared_credit_restricted",
        },
        shared_credit: { available_mills, restricted },
      };
      const response = await handlers.GET(request(await token()));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        organization: orgs[0],
        account_present: true,
        state: "cached",
        source: "cache",
        currency: "USD",
        balance_cents,
        cache_updated_at,
        billing_gate: { allowed, reason: allowed ? null : "no_balance" },
      });
    }
  );
  it("fails closed after membership revocation with no financial fallback", async () => {
    const credential = await token();
    expect((await handlers.GET(request(credential))).status).toBe(200);
    visible[users[0]] = [];
    fetcher.mockClear();
    expect((await handlers.GET(request(credential))).status).toBe(403);
    expect(
      fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)
    ).toEqual(["/auth/v1/oauth/userinfo", "/rest/v1/organization"]);
  });
  it("keeps identity/listing independent of billing setup and reports a billing outage opaquely", async () => {
    const credential = await token();
    platformStatus = 503;
    const failed = await handlers.GET(request(credential));
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("private");
    vi.stubEnv("GRIDA_PLATFORM_BILLING_ORIGIN", "");
    const identity = await accountApi.bind("auth.me").GET(
      new Request("http://127.0.0.1:3041/api/v1/auth/me", {
        headers: { authorization: `Bearer ${credential}` },
      })
    );
    expect(identity.status).toBe(200);
    expect(
      fetcher.mock.calls.some(([url]) => String(url).includes("v_billing"))
    ).toBe(false);
  });
});
