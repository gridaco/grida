// GRIDA-EE: billing — browser credit display over the Platform projection.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { preloadAiCredits } from "../actions";

vi.mock("@/lib/ai/server", () => ({ isByokActive: () => false }));
vi.mock("@/lib/auth/organization", () => ({}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      getSession: async () => ({
        data: { session: { access_token: "browser.access.token" } },
      }),
    },
  }),
}));

beforeEach(() => {
  vi.stubEnv("GRIDA_PLATFORM_BILLING_ORIGIN", "https://platform.example.test");
  vi.stubEnv("GRIDA_PLATFORM_SSR_KEY_ID", "grida-ssr");
  vi.stubEnv("GRIDA_PLATFORM_SSR_TOKEN", "x".repeat(43));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([false, true])(
  "preserves the shared balance with restricted=%s in the browser display",
  async (restricted) => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({
        organization_id: "7",
        account_present: true,
        state: "current",
        source: "shared_credit",
        currency: "USD",
        balance_cents: 57,
        cache_updated_at: "2026-10-06T00:00:00Z",
        shared_credit: { available_mills: "573", restricted },
        billing_gate: {
          allowed: !restricted,
          reason: restricted ? "shared_credit_restricted" : null,
        },
      })
    );
    vi.stubGlobal("fetch", fetcher);

    expect(await preloadAiCredits(7)).toEqual({
      cents: 57,
      allowed: !restricted,
      byok: false,
    });
    expect(fetcher).toHaveBeenCalledOnce();
  }
);
