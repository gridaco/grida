// GRIDA-SEC-008 — host-owned ceremony: direct calls, bounded input, closed refusal.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthStore } from "@grida/daemon/server";
import {
  ChatGptSubscriptionHost,
  type ChatGptPreference,
  type ChatGptProviderConfig,
} from "./chatgpt-host";

const REDIRECT = "http://localhost:1455/auth/callback";
const CONFIG: ChatGptProviderConfig = {
  oauth: {
    authorize_url: "https://auth.example.test/oauth/authorize",
    token_url: "https://auth.example.test/oauth/token",
    client_id: "grida-test-client",
    redirect_uris: [REDIRECT],
    scopes: ["openid", "offline_access"],
  },
  responses_url: "https://chatgpt.example.test/backend-api/agent/responses",
  originator: "grida-test",
  default_model_id: "openai/gpt-5.6-terra",
};

let root: string;
beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "grida-chatgpt-host-"))
  );
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

type Post = ConstructorParameters<typeof ChatGptSubscriptionHost>[0]["post"];
type PrepareImage = NonNullable<
  ConstructorParameters<typeof ChatGptSubscriptionHost>[0]["prepareImage"]
>;
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";

function host(
  post: Post = async () => null,
  options?: Partial<ConstructorParameters<typeof ChatGptSubscriptionHost>[0]>
) {
  return new ChatGptSubscriptionHost({
    userDataPath: root,
    configuration: CONFIG,
    post,
    ...options,
  });
}

function authToken(principal?: string, workspace?: string, extra = {}) {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode({
    exp: Math.floor(Date.now() / 1000) + 3600,
    iss: new URL(CONFIG.oauth.token_url).origin,
    client_id: CONFIG.oauth.client_id,
    "https://api.openai.com/auth": {
      chatgpt_user_id: principal,
      chatgpt_account_id: workspace,
      chatgpt_plan_type: "plus",
    },
    ...extra,
  })}.fixture`;
}

async function signIn(owner: ChatGptSubscriptionHost) {
  const start = await owner.start(REDIRECT);
  return owner.complete({
    attempt_id: start.attempt_id,
    code: "synthetic-code",
    state: start.state,
  });
}

function tokenExchange(
  idToken: string,
  accessToken = idToken,
  accountId?: string
) {
  return Response.json({
    id_token: idToken,
    access_token: accessToken,
    refresh_token: "fixture-refresh",
    expires_in: 3600,
    account_id: accountId,
  });
}

it("runs the sign-in ceremony through direct calls and persists the account", async () => {
  const post = vi.fn<Post>(async () =>
    Response.json({
      access_token: "fixture-access",
      refresh_token: "fixture-refresh",
      account_id: "fixture-account",
      expires_in: 3600,
    })
  );
  const owner = host(post);
  expect(await owner.status()).toMatchObject({ signed_in: false });
  const start = await owner.start(REDIRECT);
  expect(new URL(start.authorization_url).searchParams.get("state")).toBe(
    start.state
  );
  const status = await owner.complete({
    attempt_id: start.attempt_id,
    code: "synthetic-code",
    state: start.state,
  });
  expect(status).toMatchObject({ ready: true });
  expect(JSON.stringify(status)).not.toContain("fixture-access");
  await owner.signOut();
  expect(await owner.status()).toMatchObject({ signed_in: false });
  await owner.close();
});

it("refuses empty or oversized ceremony input before the credential owner", async () => {
  const owner = host();
  await expect(owner.start("")).rejects.toMatchObject({
    code: "chatgpt_oauth_attempt_invalid",
  });
  await expect(
    owner.complete({
      attempt_id: "a",
      code: "x".repeat(33 * 1024),
      state: "s",
    })
  ).rejects.toMatchObject({ code: "chatgpt_oauth_attempt_invalid" });
  await expect(owner.start("http://localhost:9/other")).rejects.toMatchObject({
    code: "chatgpt_oauth_attempt_invalid",
  });
});

it("admits no ceremony after close", async () => {
  const owner = host();
  await owner.close();
  await expect(owner.status()).rejects.toThrow("chatgpt_host_closed");
  await expect(owner.start(REDIRECT)).rejects.toThrow("chatgpt_host_closed");
});

it("generates one image on the captured workspace without discovering chat models", async () => {
  const token = authToken("fixture-person", "fixture-workspace");
  const post = vi.fn<Post>(async () => tokenExchange(token));
  const dispatch = vi.fn<NonNullable<ReturnType<PrepareImage>>>(async () =>
    Response.json({ data: [{ b64_json: PNG }], providerMetadata: "private" })
  );
  const prepareImage = vi.fn<PrepareImage>(() => dispatch);
  const owner = host(post, { prepareImage });
  expect(await owner.imageScope()).toBeNull();
  await signIn(owner);
  expect(await host(post).imageScope()).toBeNull();
  const scope = (await owner.imageScope())!;
  expect(scope).toMatch(/^[a-f0-9]{64}$/);
  expect(scope).not.toBe(await owner.scope());
  const signal = new AbortController().signal;
  expect(await owner.generateImage(scope, "One crane", signal)).toEqual({
    status: "complete",
    bytes: Buffer.from(PNG, "base64"),
  });
  expect(prepareImage).toHaveBeenCalledTimes(1);
  expect(Object.fromEntries(prepareImage.mock.calls[0]![0])).toEqual({
    authorization: `Bearer ${token}`,
    "chatgpt-account-id": "fixture-workspace",
    originator: CONFIG.originator,
    accept: "application/json",
    "content-type": "application/json",
    "x-codex-image-turn-id": expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(dispatch.mock.calls[0]![0].toString())).toEqual({
    model: "gpt-image-2",
    prompt: "One crane",
    n: 1,
    quality: "auto",
    size: "auto",
    background: "opaque",
  });
  expect(post).toHaveBeenCalledTimes(1);

  await signIn(owner);
  expect(await owner.imageScope()).not.toBe(scope);
  await expect(
    owner.generateImage(scope, "One crane", signal)
  ).resolves.toEqual({
    status: "unavailable",
  });
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("uses a distinct edit offer and posts exactly one inline PNG with the fixed edit inputs", async () => {
  const post = vi.fn<Post>(async () =>
    tokenExchange(authToken("fixture-person", "fixture-workspace"))
  );
  const dispatch = vi.fn<NonNullable<ReturnType<PrepareImage>>>(async () =>
    Response.json({ data: [{ b64_json: PNG }] })
  );
  const prepareImageEdit = vi.fn<PrepareImage>(() => dispatch);
  const owner = host(post, { prepareImageEdit });
  expect(await owner.imageEditScope()).toBeNull();
  await signIn(owner);
  expect(await owner.imageScope()).toBeNull();
  const scope = (await owner.imageEditScope())!;
  const signal = new AbortController().signal;
  expect(await owner.generateImage(scope, "One crane", signal)).toEqual({
    status: "unavailable",
  });
  const prepare = vi.fn<PrepareImage>(() => null);
  expect(
    await host(post, { prepareImage: prepare }).imageEditScope()
  ).toBeNull();
  const reference = Buffer.from(PNG, "base64");
  const editing = owner.editImage(
    scope,
    "Recolor the circle",
    reference,
    signal
  );
  reference.fill(0);
  expect(await editing).toEqual({
    status: "complete",
    bytes: Buffer.from(PNG, "base64"),
  });
  expect(prepareImageEdit).toHaveBeenCalledTimes(1);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(dispatch.mock.calls[0]![0].toString())).toEqual({
    images: [{ image_url: "data:image/png;base64," + PNG }],
    prompt: "Recolor the circle",
    model: "gpt-image-2",
    background: "opaque",
    quality: "auto",
    size: "auto",
  });
  expect(post).toHaveBeenCalledTimes(1);
});

it("refuses invalid references and rechecks the connection after asynchronous edit approval", async () => {
  let workspace = "fixture-workspace-a";
  const post = vi.fn<Post>(async () =>
    tokenExchange(authToken("fixture-person", workspace))
  );
  const prepareImageEdit = vi.fn<PrepareImage>(() => null);
  const owner = host(post, { prepareImageEdit });
  await signIn(owner);
  const scope = (await owner.imageEditScope())!;
  const signal = new AbortController().signal;
  const reference = Buffer.from(PNG, "base64");
  for (const invalid of [
    reference.subarray(0, -1),
    Buffer.alloc(256 * 1024 + 1),
  ]) {
    expect(
      await owner.editImage(scope, "Recolor the circle", invalid, signal)
    ).toEqual({ status: "unavailable" });
  }
  expect(
    await owner.editImage(
      scope,
      "Recolor the circle",
      reference,
      signal,
      async () => {
        workspace = "fixture-workspace-b";
        await signIn(owner);
      }
    )
  ).toEqual({ status: "unavailable" });
  expect(await owner.imageEditScope()).not.toBe(scope);
  expect(prepareImageEdit).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(2);
});

it("refuses a generation if Desktop admission ended during credential refresh", async () => {
  const token = authToken("fixture-person", "fixture-workspace");
  let allow = true;
  const post = vi.fn<Post>(async (_url, _headers, body) => {
    const grant = new URLSearchParams(body.toString()).get("grant_type");
    if (grant === "refresh_token") {
      allow = false;
      return tokenExchange(token);
    }
    return Response.json({
      access_token: token,
      refresh_token: "fixture-refresh",
      expires_in: 1,
    });
  });
  const prepareImage = vi.fn<PrepareImage>(() => null);
  const owner = host(post, { prepareImage });
  await signIn(owner);
  const scope = (await owner.imageScope())!;
  expect(
    await owner.generateImage(
      scope,
      "One crane",
      new AbortController().signal,
      () => {
        if (!allow) throw new Error("fixture admission ended");
      }
    )
  ).toEqual({
    status: "unavailable",
  });
  expect(post).toHaveBeenCalledTimes(2);
  expect(prepareImage).not.toHaveBeenCalled();
  expect(await owner.imageScope()).toBe(scope);
  const controller = new AbortController();
  controller.abort();
  expect(
    await owner.generateImage(scope, "One crane", controller.signal)
  ).toEqual({ status: "unavailable" });
  expect(prepareImage).not.toHaveBeenCalled();
});

it.each([
  ["HTTP 401", () => Response.json({ message: "private" }, { status: 401 })],
  ["HTTP 429", () => Response.json({ message: "private" }, { status: 429 })],
  ["redirect", () => Response.redirect("https://fixture.invalid/images")],
  [
    "URL",
    () => Response.json({ data: [{ url: "https://fixture.invalid/png" }] }),
  ],
  [
    "multiple images",
    () => Response.json({ data: [{ b64_json: PNG }, { b64_json: PNG }] }),
  ],
  [
    "damaged PNG",
    () => Response.json({ data: [{ b64_json: PNG.slice(0, -4) }] }),
  ],
  [
    "transport failure",
    () => {
      throw new Error("private");
    },
  ],
])(
  "leaves %s uncertain without retrying the generation or refreshing OAuth",
  async (_name, response) => {
    const post = vi.fn<Post>(async () =>
      tokenExchange(authToken("fixture-person", "fixture-workspace"))
    );
    const dispatch = vi.fn<NonNullable<ReturnType<PrepareImage>>>(async () =>
      response()
    );
    const owner = host(post, { prepareImage: () => dispatch });
    await signIn(owner);
    const scope = (await owner.imageScope())!;
    expect(
      await owner.generateImage(
        scope,
        "One crane",
        new AbortController().signal
      )
    ).toEqual({
      status: "uncertain",
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
  }
);

it("leaves a submitted generation uncertain when the result read is canceled", async () => {
  const resultReading = Promise.withResolvers<void>();
  const bodyCanceled = vi.fn<() => void>();
  const dispatch = vi.fn<NonNullable<ReturnType<PrepareImage>>>(
    async () =>
      new Response(
        new ReadableStream({
          pull() {
            resultReading.resolve();
            return new Promise(() => {});
          },
          cancel: bodyCanceled,
        }),
        { headers: { "content-type": "application/json" } }
      )
  );
  const owner = host(
    async () => tokenExchange(authToken("fixture-person", "fixture-workspace")),
    {
      prepareImage: () => dispatch,
    }
  );
  await signIn(owner);
  const scope = (await owner.imageScope())!;
  const controller = new AbortController();
  const pending = owner.generateImage(scope, "One crane", controller.signal);
  await resultReading.promise;
  controller.abort();
  expect(await pending).toEqual({ status: "uncertain" });
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(bodyCanceled).toHaveBeenCalledTimes(1);
});

it("proves the same person and workspace across exchanges while retiring the exact old scope", async () => {
  let token = authToken("principal-a", "workspace-a");
  const retire = vi.fn<(proof: ChatGptPreference) => Promise<void>>(
    async () => {}
  );
  const post = vi.fn<Post>(async () => tokenExchange(token));
  const owner = host(post, { beforePreferenceRetirement: retire });
  const status = await signIn(owner);
  expect(status.account).toEqual({ plan: "plus" });
  expect(JSON.stringify(status)).not.toMatch(/principal-a|workspace-a/);
  const first = (await owner.preference())!;
  expect(first.identity).toMatch(/^[a-f0-9]{64}$/);
  expect(first.scope).toBe(await owner.scope());
  expect(await first.isCurrent()).toBe(true);
  expect(post).toHaveBeenCalledTimes(1);

  await signIn(owner);
  const renewed = (await owner.preference())!;
  expect(renewed.identity).toBe(first.identity);
  expect(renewed.scope).not.toBe(first.scope);
  expect(await first.isCurrent()).toBe(false);
  expect(retire).toHaveBeenLastCalledWith({
    scope: first.scope,
    identity: first.identity,
  });

  token = authToken("principal-b", "workspace-a");
  await signIn(owner);
  const differentPerson = (await owner.preference())!;
  expect(differentPerson.identity).not.toBe(renewed.identity);
  token = authToken("principal-a", "workspace-b");
  await signIn(owner);
  expect((await owner.preference())?.identity).not.toBe(renewed.identity);
});

it("accepts the OAuth client as ID-token audience and a different resource audience in the access token", async () => {
  const owner = host(async () =>
    tokenExchange(
      authToken("principal-a", "workspace-a", { aud: CONFIG.oauth.client_id }),
      authToken("principal-a", "workspace-a", {
        aud: ["https://api.openai.com/v1"],
      })
    )
  );
  await signIn(owner);
  expect((await owner.preference())?.identity).toMatch(/^[a-f0-9]{64}$/);
});

it.each([
  [
    "missing principal",
    () => tokenExchange(authToken(undefined, "workspace-a")),
  ],
  [
    "organization list only",
    () =>
      tokenExchange(
        authToken("principal-a", undefined, {
          organizations: [{ id: "workspace-a" }],
        })
      ),
  ],
  [
    "different principal",
    () =>
      tokenExchange(
        authToken("principal-a", "workspace-a"),
        authToken("principal-b", "workspace-a")
      ),
  ],
  [
    "different workspace",
    () =>
      tokenExchange(
        authToken("principal-a", "workspace-a"),
        authToken("principal-a", "workspace-b")
      ),
  ],
  [
    "conflicting account field",
    () =>
      tokenExchange(
        authToken("principal-a", "workspace-a"),
        undefined,
        "workspace-b"
      ),
  ],
  [
    "conflicting workspace claims",
    () =>
      tokenExchange(
        authToken("principal-a", "workspace-a", {
          chatgpt_account_id: "workspace-b",
        })
      ),
  ],
  [
    "opaque access",
    () =>
      tokenExchange(
        authToken("principal-a", "workspace-a"),
        "opaque-access-token"
      ),
  ],
  [
    "conflicting OAuth client",
    () =>
      tokenExchange(
        authToken("principal-a", "workspace-a"),
        authToken("principal-a", "workspace-a", {
          client_id: "different-client",
        })
      ),
  ],
  [
    "conflicting ID-token audience",
    () =>
      tokenExchange(
        authToken("principal-a", "workspace-a", {
          aud: "different-client",
          azp: CONFIG.oauth.client_id,
        }),
        authToken("principal-a", "workspace-a")
      ),
  ],
  [
    "conflicting ID-token authorized party",
    () =>
      tokenExchange(
        authToken("principal-a", "workspace-a", {
          aud: [CONFIG.oauth.client_id, "different-client"],
          azp: "different-client",
        }),
        authToken("principal-a", "workspace-a")
      ),
  ],
  [
    "ambiguous multi-client ID token",
    () =>
      tokenExchange(
        authToken("principal-a", "workspace-a", {
          aud: [CONFIG.oauth.client_id, "different-client"],
        }),
        authToken("principal-a", "workspace-a")
      ),
  ],
])(
  "keeps %s signed in without gaining an account preference",
  async (_label, tokens) => {
    const owner = host(async () => tokens());
    expect(await signIn(owner)).toMatchObject({ ready: true });
    expect(await owner.preference()).toBeNull();
  }
);

it("scopes preferences to the registration and exact Responses destination across host restart", async () => {
  const registered = () =>
    tokenExchange(authToken("principal-a", "workspace-a"));
  const owner = host(async () => registered());
  await signIn(owner);
  const original = await owner.preference();
  await owner.close();
  const noNetwork = vi.fn<Post>(async () => null);
  expect((await host(noNetwork).preference())?.identity).toBe(
    original?.identity
  );
  const otherDestination = host(noNetwork, {
    configuration: {
      ...CONFIG,
      responses_url: "https://chatgpt.example.test/alternate/responses",
    },
  });
  const otherPreference = await otherDestination.preference();
  expect(otherPreference?.identity).toMatch(/^[a-f0-9]{64}$/);
  expect(otherPreference?.identity).not.toBe(original?.identity);
  expect(
    await host(noNetwork, {
      configuration: {
        ...CONFIG,
        oauth: { ...CONFIG.oauth, client_id: "different-client" },
      },
    }).preference()
  ).toBeNull();
  expect(noNetwork).not.toHaveBeenCalled();
});

it("backs up verifiable legacy evidence before sign-out and fences the old proof during the write", async () => {
  const auth = new AuthStore(root);
  await auth.set("chatgpt", {
    type: "oauth",
    access: authToken("principal-a", "workspace-a"),
    refresh: "legacy-refresh",
    account_id: "workspace-a",
    expires: Math.floor(Date.now() / 1000) + 3600,
    metadata: { credential_id: "legacy-lineage" },
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const beforePreferenceRetirement = vi.fn<
    (proof: ChatGptPreference) => Promise<void>
  >(async () => {
    entered.resolve();
    await release.promise;
  });
  const noNetwork = vi.fn<Post>(async () => null);
  const owner = host(noNetwork, { beforePreferenceRetirement });
  const proof = (await owner.preference())!;
  expect(proof.identity).toMatch(/^[a-f0-9]{64}$/);
  const signingOut = owner.signOut();
  await entered.promise;
  try {
    expect(beforePreferenceRetirement).toHaveBeenCalledWith({
      scope: proof.scope,
      identity: proof.identity,
    });
    expect(await auth.getStoredOAuth("chatgpt")).toBeDefined();
    expect(await proof.isCurrent()).toBe(false);
    expect(await owner.preference()).toBeNull();
    await expect(owner.start(REDIRECT)).rejects.toMatchObject({
      code: "chatgpt_oauth_attempt_invalid",
    });
  } finally {
    release.resolve();
    await signingOut;
  }
  expect(await auth.getStoredOAuth("chatgpt")).toBeUndefined();
  expect(noNetwork).not.toHaveBeenCalled();
});

it("can backfill the exact historical scope of an expired legacy bearer before replacement", async () => {
  const auth = new AuthStore(root);
  const expired = Math.floor(Date.now() / 1000) - 1;
  await auth.set("chatgpt", {
    type: "oauth",
    access: authToken("principal-a", "workspace-a", { exp: expired }),
    refresh: "legacy-refresh",
    account_id: "workspace-a",
    expires: expired,
    metadata: { credential_id: "legacy-lineage" },
  });
  const retire = vi.fn<(proof: ChatGptPreference) => Promise<void>>(
    async () => {}
  );
  const owner = host(
    async () => tokenExchange(authToken("principal-a", "workspace-a")),
    { beforePreferenceRetirement: retire }
  );
  expect(await owner.preference()).toBeNull();
  const oldScope = await owner.scope();
  await signIn(owner);
  const fresh = (await owner.preference())!;
  expect(fresh.scope).not.toBe(oldScope);
  expect(retire).toHaveBeenCalledExactlyOnceWith({
    scope: oldScope,
    identity: fresh.identity,
  });
});
