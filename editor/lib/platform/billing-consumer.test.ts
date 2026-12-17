// GRIDA-EE: billing — no-env consumer contract and external HTTP failures.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  billingDestination,
  BillingConsumerError,
  cachedCredits,
  consoleBillingUrl,
  platformBilling,
} from "./billing-consumer";
const env = {
  GRIDA_PLATFORM_BILLING_ORIGIN: "https://platform.example.test",
  GRIDA_PLATFORM_CONSOLE_ORIGIN: "https://console.example.test",
  GRIDA_PLATFORM_SSR_KEY_ID: "grida-ssr-local",
  GRIDA_PLATFORM_SSR_TOKEN: "x".repeat(43),
};
const bearer = "user.access.token";
const projection = {
  organization_id: "7",
  account_present: true,
  state: "cached",
  source: "cache",
  currency: "USD",
  balance_cents: 1000,
  cache_updated_at: "2026-10-06T00:00:00Z",
  billing_gate: { allowed: true, reason: null },
};
const shared = {
  ...projection,
  state: "current",
  source: "shared_credit",
  balance_cents: 24,
  cache_updated_at: "2026-10-06T00:00:00.123456789Z",
  shared_credit: { available_mills: "249.99", restricted: false },
};
const sharedDenial = { allowed: false, reason: "shared_credit_restricted" };
afterEach(() => vi.unstubAllEnvs());
describe("lazy consumer configuration and typed destinations", () => {
  it("requires explicit origins and scoped workload credentials on use", () => {
    expect(() => platformBilling({})).toThrow(BillingConsumerError);
    for (const key of [
      "GRIDA_PLATFORM_BILLING_ORIGIN",
      "GRIDA_PLATFORM_SSR_KEY_ID",
      "GRIDA_PLATFORM_SSR_TOKEN",
    ] as const)
      expect(() => platformBilling({ ...env, [key]: "" })).toThrow(
        BillingConsumerError
      );
    expect(consoleBillingUrl("acme", { section: "billing" }, env)).toBe(
      "https://console.example.test/organizations/acme/billing"
    );
    expect(billingDestination("acme", { section: "upgrade" })).toBe(
      "/organizations/acme/billing/upgrade"
    );
    expect(
      billingDestination("acme", {
        section: "purchase",
        purchaseId: "11111111-1111-4111-8111-111111111111",
      })
    ).toBe(
      "/organizations/acme/billing/purchases/11111111-1111-4111-8111-111111111111"
    );
  });
  it.each([
    "https://console.example.test/",
    "https://console.example.test/path",
    "https://user:password@console.example.test",
    "https://console.example.test?next=foreign",
    "http://example.test",
    "//evil.test",
    "javascript:alert(1)",
  ])("rejects non-origin configuration %s", (origin) =>
    expect(() =>
      consoleBillingUrl(
        "acme",
        { section: "billing" },
        { ...env, GRIDA_PLATFORM_CONSOLE_ORIGIN: origin }
      )
    ).toThrow(BillingConsumerError)
  );
  it("permits explicit development loopback and rejects production loopback", () => {
    const local = {
      ...env,
      GRIDA_PLATFORM_ALLOW_LOCAL: "1",
      GRIDA_PLATFORM_CONSOLE_ORIGIN: "http://127.0.0.1:56842",
      NODE_ENV: "development",
    };
    expect(consoleBillingUrl("acme", { section: "billing" }, local)).toContain(
      "127.0.0.1:56842/organizations/acme/billing"
    );
    expect(() =>
      consoleBillingUrl(
        "acme",
        { section: "billing" },
        { ...local, NODE_ENV: "production" }
      )
    ).toThrow(BillingConsumerError);
  });
  it.each(["", "Acme", "a--b", "a-", "a_b", "a".repeat(40)])(
    "rejects invalid organization %s",
    (org) =>
      expect(() => billingDestination(org, { section: "billing" })).toThrow(
        BillingConsumerError
      )
  );
  it.each(["../billing", "", "11111111-1111-4111-8111-111111111111?next=x"])(
    "rejects invalid resource %s",
    (purchaseId) =>
      expect(() =>
        billingDestination("acme", { section: "purchase", purchaseId })
      ).toThrow(BillingConsumerError)
  );
});
describe("fixed platform request envelope", () => {
  it.each(["browser", "native"] as const)(
    "preserves distinct %s authority and sends no browser cookies",
    async (family) => {
      const transport = vi.fn<typeof fetch>(async () =>
        Response.json(projection)
      );
      expect(
        await platformBilling(env, transport).credits(7, bearer, family)
      ).toEqual(projection);
      const [url, init] = transport.mock.calls[0];
      expect(url).toBe(
        "https://platform.example.test/platform/v1/billing/organizations/7/credits"
      );
      expect(init).toMatchObject({
        method: "GET",
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
      });
      expect(new Headers(init?.headers).get("authorization")).toBe(
        `Bearer ${env.GRIDA_PLATFORM_SSR_TOKEN}`
      );
      expect(new Headers(init?.headers).get("x-grida-workload-key-id")).toBe(
        env.GRIDA_PLATFORM_SSR_KEY_ID
      );
      expect(
        new Headers(init?.headers).get(
          family === "native" ? "x-grida-native-token" : "x-grida-account-token"
        )
      ).toBe(bearer);
      expect(
        new Headers(init?.headers).get(
          family === "native" ? "x-grida-account-token" : "x-grida-native-token"
        )
      ).toBeNull();
      expect(new Headers(init?.headers).has("cookie")).toBe(false);
      expect(init?.body).toBeUndefined();
    }
  );
  it("refresh is a bounded browser command with no user-controlled payload", async () => {
    const transport = vi.fn<typeof fetch>(async () =>
      Response.json({ provisioned: true })
    );
    await platformBilling(env, transport).refresh(7, bearer, 50);
    expect(transport.mock.calls[0][0]).toBe(
      "https://platform.example.test/platform/v1/billing/organizations/7/credits/refresh"
    );
    expect(transport.mock.calls[0][1]).toMatchObject({
      method: "POST",
      body: "{}",
    });
  });
  it.each([401, 403, 404, 429, 500, 503])(
    "does not fall back after HTTP%s",
    async (status) => {
      const transport = vi.fn<typeof fetch>(
        async () => new Response("private provider credentials", { status })
      );
      await expect(
        platformBilling(env, transport).credits(7, bearer)
      ).rejects.toMatchObject({
        code:
          status === 401
            ? "unauthorized"
            : [403, 404].includes(status)
              ? "forbidden"
              : "unavailable",
        message: "Billing is unavailable.",
      });
      expect(transport).toHaveBeenCalledTimes(1);
    }
  );
  it("bounds provider failure and rejects oversized or non-JSON output", async () => {
    for (const response of [
      new Response("private error"),
      new Response("x".repeat(65537), {
        headers: { "content-type": "application/json" },
      }),
      Response.json({ ...projection, organization_id: "8" }),
    ]) {
      await expect(
        platformBilling(env, async () => response).credits(7, bearer)
      ).rejects.toThrow(BillingConsumerError);
    }
    const aborting = vi.fn<typeof fetch>(
      async (_url, init) =>
        await new Promise((_resolve, reject) =>
          init!.signal!.addEventListener(
            "abort",
            () => reject(new Error("timeout")),
            { once: true }
          )
        )
    );
    await expect(
      platformBilling(env, aborting).refresh(7, bearer, 10)
    ).rejects.toThrow(BillingConsumerError);
    expect(aborting).toHaveBeenCalledTimes(1);
  });
  it("validates plan identity and never substitutes free for unavailable state", async () => {
    expect(
      await platformBilling(env, async () =>
        Response.json({
          organization_id: "7",
          plan: "custom",
          managed_contract: true,
          account_present: true,
        })
      ).summary(7, bearer)
    ).toEqual({
      organization_id: "7",
      plan: "custom",
      managed_contract: true,
      account_present: true,
    });
    for (const body of [
      {},
      {
        organization_id: "8",
        plan: "free",
        managed_contract: false,
        account_present: false,
      },
      {
        organization_id: "7",
        plan: "custom",
        managed_contract: false,
        account_present: true,
      },
    ])
      await expect(
        platformBilling(env, async () => Response.json(body)).summary(7, bearer)
      ).rejects.toThrow(BillingConsumerError);
  });
});
describe("passive DTO semantics", () => {
  it("preserves unknown versus recorded zero/negative amounts", () => {
    for (const state of ["not_provisioned", "uncached"]) {
      const body = {
        ...projection,
        state,
        balance_cents: null,
        cache_updated_at: null,
        billing_gate: {
          allowed: false,
          reason:
            state === "not_provisioned" ? "not_provisioned" : "below_floor",
        },
      };
      expect(cachedCredits(body, 7).balance_cents).toBeNull();
    }
    for (const balance_cents of [0, -27])
      expect(
        cachedCredits(
          {
            ...projection,
            balance_cents,
            billing_gate: { allowed: false, reason: "below_floor" },
          },
          7
        ).balance_cents
      ).toBe(balance_cents);
  });
  it.each([
    { balance_cents: "1000" },
    { balance_cents: null },
    { cache_updated_at: null },
    { currency: "KRW" },
    { organization_id: "07" },
    { account_present: false },
    { billing_gate: { allowed: true, reason: "below_floor" } },
    { billing_gate: { allowed: false, reason: ["no_balance"] } },
    { billing_gate: { allowed: false, reason: "not_provisioned" } },
    { state: ["uncached"], balance_cents: null, cache_updated_at: null },
  ])("rejects malformed projection %j", (change) =>
    expect(() => cachedCredits({ ...projection, ...change }, 7)).toThrow(
      BillingConsumerError
    )
  );
});

describe("current shared-credit projections", () => {
  it.each([
    ["249.99", 24, false, shared.billing_gate],
    ["249.99", 24, true, sharedDenial],
    ["0", 0, false, sharedDenial],
    ["0.000000000000000000000000000001", 0, false, shared.billing_gate],
  ] as const)(
    "preserves %s mills as %s cents with restricted=%s",
    async (available_mills, balance_cents, restricted, billing_gate) => {
      const { shared_credit: _shared_credit, ...display } = shared;
      const transport = async () =>
        Response.json({
          ...shared,
          balance_cents,
          billing_gate,
          shared_credit: { available_mills, restricted },
        });
      expect(await platformBilling(env, transport).credits(7, bearer)).toEqual({
        ...display,
        balance_cents,
        billing_gate,
      });
    }
  );

  it.each([
    { organization_id: "8" },
    { account_present: false },
    { state: "cached" },
    { source: "cache" },
    { currency: "EUR" },
    { balance_cents: 0 },
    { balance_cents: null },
    { cache_updated_at: null },
    { cache_updated_at: "2026-02-30T00:00:00Z" },
    { billing_gate: sharedDenial },
    { billing_gate: { allowed: true, reason: "shared_credit_restricted" } },
    { shared_credit: null },
    { shared_credit: { available_mills: "249.99", restricted: true } },
    { shared_credit: { available_mills: "249.99", restricted: "false" } },
    { shared_credit: { available_mills: "249e0", restricted: false } },
    { shared_credit: { available_mills: "-249.99", restricted: false } },
  ])("rejects inconsistent shared-credit fields %j", async (change) => {
    const transport = async () => Response.json({ ...shared, ...change });
    await expect(
      platformBilling(env, transport).credits(7, bearer, "native")
    ).rejects.toThrow(BillingConsumerError);
  });
});
