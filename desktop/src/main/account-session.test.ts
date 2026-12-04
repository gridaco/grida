// GRIDA-SEC-005 — fixed-route account projection and confirmed sign-out pins.
import { describe, expect, it, vi } from "vitest";
import {
  DesktopAccountSession,
  DesktopGatewayGrantUnavailable,
  type DesktopGatewayGrant,
} from "./account-session";

const signedInPayload = {
  user: {
    id: "user-1",
    email: "person@example.com",
    name: "Private Person",
    avatar_url: "https://example.com/private-avatar.png",
  },
};

describe("DesktopAccountSession.signInUrl", () => {
  const launch = "https://grida.co/desktop-auth?challenge=" + "x".repeat(43);

  it("starts PKCE with the existing Chromium session and returns the fixed browser URL", async () => {
    const requests: RequestRecord[] = [];
    const session = createSession(requests, async () =>
      Response.json({ url: launch })
    );
    await expect(session.signInUrl()).resolves.toBe(launch);
    expect(requests).toEqual([
      {
        url: "https://grida.co/desktop/auth/start",
        init: expect.objectContaining({
          method: "POST",
          credentials: "include",
          redirect: "manual",
        }),
      },
    ]);
  });

  it.each([
    launch.replace("grida.co", "example.com"),
    launch.replace("/desktop-auth", "/desktop/file"),
    launch + "&challenge=" + "x".repeat(43),
    launch + "#unexpected",
    "https://grida.co/desktop-auth?challenge=short",
  ])("rejects an unexpected browser launch URL", async (url) => {
    const session = createSession([], async () => Response.json({ url }));
    await expect(session.signInUrl()).rejects.toThrow(
      "Could not start Grida sign-in"
    );
  });
});

describe("DesktopAccountSession.exchange", () => {
  it("keeps the code out of the request URL and carries the browserless intent", async () => {
    const requests: RequestRecord[] = [];
    const session = createSession(
      requests,
      async () => new Response(null, { status: 204 })
    );
    await session.exchange(
      "https://grida.co/desktop/auth/callback?code=local-code"
    );
    expect(requests).toEqual([
      {
        url: "https://grida.co/desktop/auth/callback",
        init: expect.objectContaining({
          method: "POST",
          credentials: "include",
          redirect: "manual",
          body: JSON.stringify({ code: "local-code" }),
        }),
      },
    ]);
    expect(
      new Headers(requests[0]?.init.headers).get(
        "sec-grida-desktop-account-session"
      )
    ).toBe("exchange-code");
  });

  it("refuses foreign callback destinations before reaching the network", async () => {
    const requests: RequestRecord[] = [];
    const session = createSession(requests, async () => new Response(null));
    await expect(
      session.exchange(
        "https://foreign.test/desktop/auth/callback?code=local-code"
      )
    ).rejects.toThrow("Invalid Grida sign-in callback");
    expect(requests).toEqual([]);
  });
});

describe("DesktopAccountSession.status", () => {
  it("reads only the fixed same-origin endpoint with fresh session cookies", async () => {
    const requests: RequestRecord[] = [];
    const session = createSession(requests, async () =>
      Response.json({ user: null })
    );

    await expect(session.status()).resolves.toBe("signed-out");
    expect(requests).toEqual([
      {
        url: "https://grida.co/desktop/auth/me",
        init: expect.objectContaining({
          method: "GET",
          credentials: "include",
          cache: "no-store",
          redirect: "manual",
          referrerPolicy: "no-referrer",
          headers: { accept: "application/json" },
          signal: expect.any(AbortSignal),
        }),
      },
    ]);
    expect(requests[0]?.init).not.toHaveProperty("mode");
  });

  it("returns only signed-in and does not expose account PII", async () => {
    const session = createSession([], async () =>
      Response.json(signedInPayload)
    );

    const result = await session.status();
    expect(result).toBe("signed-in");
    expect(JSON.stringify(result)).not.toContain("person@example.com");
    expect(JSON.stringify(result)).not.toContain("Private Person");
    expect(JSON.stringify(result)).not.toContain("private-avatar");
  });

  it("tolerates additive hosted response fields", async () => {
    const session = createSession([], async () =>
      Response.json({
        ...signedInPayload,
        version: 2,
        user: { ...signedInPayload.user, plan: "future-field" },
      })
    );

    await expect(session.status()).resolves.toBe("signed-in");
  });

  it("treats a null user as signed-out", async () => {
    const session = createSession([], async () =>
      Response.json({ user: null })
    );

    await expect(session.status()).resolves.toBe("signed-out");
  });

  it.each([
    ["transport failure", async () => Promise.reject(new Error("offline"))],
    [
      "redirect",
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "/desktop/auth/sign-in" },
        }),
    ],
    [
      "followed redirect",
      async () => followedResponse(Response.json({ user: null })),
    ],
    [
      "non-success response",
      async () => Response.json({ user: null }, { status: 503 }),
    ],
    ["invalid JSON", async () => new Response("{")],
  ])("returns unavailable for a %s", async (_label, fetch) => {
    const session = createSession([], fetch);
    await expect(session.status()).resolves.toBe("unavailable");
  });

  it.each([
    null,
    [],
    {},
    { user: undefined },
    { user: false },
    { user: {} },
    { user: { ...signedInPayload.user, id: "" } },
  ])("returns unavailable for malformed schema %#", async (payload) => {
    const session = createSession([], async () => Response.json(payload));
    await expect(session.status()).resolves.toBe("unavailable");
  });
});

describe("DesktopAccountSession.signOut", () => {
  it("treats the fixed endpoint success as the cookie mutation authority", async () => {
    const requests: RequestRecord[] = [];
    const session = createSession(
      requests,
      async () => new Response(null, { status: 204 })
    );

    await expect(session.signOut()).resolves.toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual({
      url: "https://grida.co/desktop/auth/sign-out",
      init: expect.objectContaining({
        method: "POST",
        credentials: "include",
        cache: "no-store",
        redirect: "manual",
        referrerPolicy: "no-referrer",
        headers: {
          accept: "application/json",
          "sec-grida-desktop-account-session": "sign-out",
        },
      }),
    });
    expect(requests[0]?.init).not.toHaveProperty("mode");
  });

  it.each([
    ["transport failure", async () => Promise.reject(new Error("offline"))],
    [
      "redirect",
      async () =>
        new Response(null, {
          status: 303,
          headers: { location: "/desktop/auth/sign-in" },
        }),
    ],
    [
      "followed redirect",
      async () => followedResponse(new Response(null, { status: 204 })),
    ],
    [
      "non-success response",
      async () => new Response("person@example.com", { status: 500 }),
    ],
  ])("rejects a %s without probing", async (_label, fetch) => {
    const requests: RequestRecord[] = [];
    const session = createSession(requests, fetch);

    const result = session.signOut();
    await expect(result).rejects.toThrow(
      "Grida account sign-out could not be completed"
    );
    await expect(result).rejects.not.toThrow("person@example.com");
    expect(requests).toHaveLength(1);
  });
});

describe("DesktopAccountSession construction", () => {
  it.each([
    "file:///tmp/editor",
    "data:text/plain,editor",
    "https://person:secret@grida.co",
  ])("rejects a non-web or credential-bearing editor URL: %s", (baseUrl) => {
    expect(
      () =>
        new DesktopAccountSession({
          base_url: baseUrl,
          fetch: async () => Response.json({ user: null }),
        })
    ).toThrow("invalid editor base URL");
  });
});

describe("DesktopAccountSession.withGatewayGrant", () => {
  const grant = () => ({
    token: "synthetic.gateway.fixture",
    expires_at: new Date(Date.now() + 14 * 60_000).toISOString(),
    organization: { id: 7, name: "Fixture" },
    account_subject: "account-7",
  });

  it("requests only the same-origin grant and projects an exact organization to its owner", async () => {
    const requests: RequestRecord[] = [];
    const value = grant();
    const session = createSession(requests, async () => Response.json(value));
    const accept = vi.fn<(grant: DesktopGatewayGrant) => void>();
    await expect(session.withGatewayGrant(7, accept)).resolves.toBeUndefined();
    expect(requests).toEqual([
      {
        url: "https://grida.co/desktop/auth/token",
        init: expect.objectContaining({
          method: "POST",
          body: '{"org_id":7}',
          credentials: "include",
          cache: "no-store",
          redirect: "manual",
        }),
      },
    ]);
    expect(
      new Headers(requests[0].init.headers).get(
        "sec-grida-desktop-account-session"
      )
    ).toBe("mint-ai");
    expect(accept).toHaveBeenCalledExactlyOnceWith({
      token: value.token,
      expiresAt: Date.parse(value.expires_at),
      subject: "account-7",
      organizationId: 7,
      organizationName: "Fixture",
      isCurrent: expect.any(Function),
    });
  });

  it("invalidates a retained grant when account revalidation observes a different subject", async () => {
    const session = createSession([], async (url) =>
      Response.json(
        url.endsWith("/me") ? { user: { id: "another-account" } } : grant()
      )
    );
    const accept = vi.fn<(grant: DesktopGatewayGrant) => void>();
    await session.withGatewayGrant(undefined, accept);
    const accepted = accept.mock.calls[0][0];
    expect(accepted.isCurrent()).toBe(true);
    await expect(session.status()).resolves.toBe("signed-in");
    expect(accepted.isCurrent()).toBe(false);
    await expect(session.withGatewayGrant(undefined, accept)).rejects.toThrow(
      "gateway_grant_unavailable"
    );
    expect(accept).toHaveBeenCalledTimes(1);
  });

  it.each([
    () => Response.json({ ...grant(), organization: { id: 9 } }),
    () => Response.json({ ...grant(), account_subject: undefined }),
    () => Response.json({ ...grant(), expires_at: new Date(0).toISOString() }),
    () => Response.json({ ...grant(), oversized: "x".repeat(25 * 1024) }),
    () => followedResponse(Response.json(grant())),
  ])(
    "refuses unbound, expired, oversized, or redirected responses %#",
    async (response) => {
      const session = createSession([], async () => response());
      const accept = vi.fn<(grant: DesktopGatewayGrant) => void>();
      await expect(session.withGatewayGrant(7, accept)).rejects.toThrow(
        "gateway_grant_unavailable"
      );
      expect(accept).not.toHaveBeenCalled();
    }
  );

  it.each([
    async () =>
      Response.json(
        { error: { code: "not_configured", detail: "private" } },
        { status: 503 }
      ),
    async () =>
      Response.json(
        { error: { code: "insufficient_credits", detail: "private" } },
        { status: 409 }
      ),
    async () => {
      throw new Error("private network detail");
    },
  ])(
    "identifies unavailable scoped Gateway access without exposing its response %#",
    async (fetch) => {
      const session = createSession([], fetch);
      const accept = vi.fn<(grant: DesktopGatewayGrant) => void>();
      const error = await session
        .withGatewayGrant(undefined, accept)
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(DesktopGatewayGrantUnavailable);
      expect((error as Error).message).toBe("gateway_grant_unavailable");
      expect(JSON.stringify(error)).not.toContain("private");
      expect(accept).not.toHaveBeenCalled();
    }
  );

  it("keeps acceptance faults distinct from unavailable Gateway access", async () => {
    const session = createSession([], async () => Response.json(grant()));
    const error = await session
      .withGatewayGrant(undefined, () => {
        throw new Error("private storage fault");
      })
      .catch((error: unknown) => error);
    expect(error).not.toBeInstanceOf(DesktopGatewayGrantUnavailable);
    expect((error as Error).message).toBe("gateway_grant_acceptance_failed");
  });

  it("discards a mint that overlaps native sign-out", async () => {
    const mint = Promise.withResolvers<Response>();
    const signOut = Promise.withResolvers<Response>();
    const requests: RequestRecord[] = [];
    const session = createSession(requests, async () =>
      requests.length === 1 ? mint.promise : signOut.promise
    );
    const accept = vi.fn<(grant: DesktopGatewayGrant) => void>();
    const before = session.withGatewayGrant(undefined, accept);
    const signingOut = session.signOut();
    await expect(session.withGatewayGrant(undefined, accept)).rejects.toThrow(
      "gateway_grant_unavailable"
    );
    signOut.resolve(new Response(null, { status: 204 }));
    await signingOut;
    mint.resolve(Response.json(grant()));
    await expect(before).rejects.toThrow("gateway_grant_unavailable");
    expect(accept).not.toHaveBeenCalled();
    expect(requests).toHaveLength(2);
  });
});

type RequestRecord = {
  url: string;
  init: RequestInit;
};

function createSession(
  requests: RequestRecord[],
  fetch: (url: string, init: RequestInit) => Promise<Response>,
  editorBaseUrl = "https://grida.co/some/configured/base"
): DesktopAccountSession {
  return new DesktopAccountSession({
    base_url: editorBaseUrl,
    fetch: async (url, init) => {
      requests.push({ url, init });
      return await fetch(url, init);
    },
  });
}

function followedResponse(response: Response): Response {
  Object.defineProperty(response, "redirected", { value: true });
  return response;
}
