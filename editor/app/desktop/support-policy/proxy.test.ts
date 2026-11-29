import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { proxy } from "../../../proxy";

const hooks = vi.hoisted(() => ({
  session: vi.fn<() => Promise<NextResponse>>(),
  tenant: vi.fn<() => Promise<null>>(),
}));
vi.mock("@/lib/supabase/proxy", () => ({ updateSession: hooks.session }));
vi.mock("@/lib/tenant/middleware", () => ({
  TenantMiddleware: { routeProxyRequest: hooks.tenant },
}));
vi.mock("@/lib/api/policy", () => ({ apiPolicy: { matches: () => false } }));

beforeEach(() => {
  hooks.session.mockReset().mockResolvedValue(NextResponse.next());
  hooks.tenant.mockReset().mockResolvedValue(null);
});

describe("Desktop support policy and account proxy", () => {
  it.each([
    ["GET", "/desktop/support-policy"],
    ["HEAD", "/desktop/support-policy"],
  ])(
    "serves %s %s before sign-in while retaining tenant routing",
    async (method, path) => {
      await proxy(new NextRequest(`https://grida.co${path}`, { method }));
      expect(hooks.session).not.toHaveBeenCalled();
      expect(hooks.tenant).toHaveBeenCalledOnce();
    }
  );

  it.each([
    ["/desktop/support-policy", "POST"],
    ["/desktop/auth/me", "GET"],
  ])("retains session handling for %s %s", async (path, method) => {
    await proxy(new NextRequest(`https://grida.co${path}`, { method }));
    expect(hooks.session).toHaveBeenCalledOnce();
  });

  it.each([
    "/desktop",
    "/desktop/welcome",
    "/desktop/auth/sign-in",
    "/desktop/support-policy/other",
  ])(
    "keeps retired Desktop routes outside the web workspace fallback: %s",
    async (path) => {
      const response = await proxy(new NextRequest(`https://grida.co${path}`));
      expect(response.status).toBe(404);
      expect(hooks.session).not.toHaveBeenCalled();
      expect(hooks.tenant).not.toHaveBeenCalled();
    }
  );

  it("leaves a tenant's /desktop path available for site routing", async () => {
    await proxy(new NextRequest("https://test.grida.site/desktop"));
    expect(hooks.tenant).toHaveBeenCalledOnce();
  });

  it("leaves Account session handling to the document route", async () => {
    await proxy(new NextRequest("https://grida.co/account"));

    expect(hooks.session).not.toHaveBeenCalled();
    expect(hooks.tenant).toHaveBeenCalledOnce();
  });

  it("preserves proxy session handling for a tenant's /account page", async () => {
    await proxy(new NextRequest("https://test.grida.site/account"));

    expect(hooks.session).toHaveBeenCalledOnce();
    expect(hooks.tenant).toHaveBeenCalledOnce();
  });
});
