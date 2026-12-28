// GRIDA-SEC-004 / GRIDA-SEC-008 — ordinary model selection keeps subscription custody and chat funding bound.
import { AuthStore } from "@grida/daemon/server";
import { CHATGPT_PROVIDER_ID } from "@grida/ai-host";
import { bundledModelCatalogue, TIER_MODEL_IDS } from "@grida/ai/catalogue";
import type { ModelCatalogueSnapshot } from "@grida/ai/model-catalogue";
import type {
  ChatGptSubscriptionChange,
  NativeChatProfileCatalog,
} from "@grida/desktop-bridge";
import { OPENAI_PROJECT_PROVIDER_ID } from "@grida/ai/providers";
import { ProviderCredentialStore } from "@grida/auth/providers";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { IpcMainInvokeEvent } from "electron";
import { beforeEach, expect, it, vi } from "vitest";
import {
  CHATGPT_CALLBACK_URIS,
  CHATGPT_RESPONSES_URL,
  CHATGPT_TOKEN_URL,
  CHATGPT_SUBSCRIPTION_CONFIG,
} from "../chatgpt-configuration";
import { DesktopAccountSession } from "./account-session";
import { NativeChatCli } from "./native-chat-cli";
import { NativeChatIpc } from "./native-chat-ipc";
import { NativeChatSelections } from "./native-chat-selections";
import { NativeWorkspaceCatalog } from "./native-workspace-catalog";
import type { NativeProviderNetwork } from "./native-provider-egress";
import { NativeChatProfiles } from "./native-chat-profiles";
import type { NativeChatRoutes } from "./native-chat-routes";
import { NativeOpenAiModels } from "./native-openai-models";
import { NativeProviderSelection } from "./native-provider-selection";
import type { OAuthLoopbackCallback } from "./oauth-loopback-callback";

const sidecar = vi.hoisted(() => ({
  nativeAgentOpenAiOffer:
    vi.fn<
      typeof import("./services-sidecar-supervisor").nativeAgentOpenAiOffer
    >(),
  selectNativeChat:
    vi.fn<typeof import("./services-sidecar-supervisor").selectNativeChat>(),
  nativeAgentSubscriptionSettings:
    vi.fn<
      typeof import("./services-sidecar-supervisor").nativeAgentSubscriptionSettings
    >(),
  nativeAgentGatewayApiKeySettings:
    vi.fn<
      typeof import("./services-sidecar-supervisor").nativeAgentGatewayApiKeySettings
    >(),
  nativeAgentGatewayConnection:
    vi.fn<
      typeof import("./services-sidecar-supervisor").nativeAgentGatewayConnection
    >(),
  findWorkspace:
    vi.fn<
      typeof import("./services-sidecar-client").servicesSidecarClient.findWorkspace
    >(),
  listWorkspaces:
    vi.fn<
      typeof import("./services-sidecar-client").servicesSidecarClient.listWorkspaces
    >(),
  onWorkspaceMembershipChange:
    vi.fn<
      typeof import("./services-sidecar-client").servicesSidecarClient.onWorkspaceMembershipChange
    >(),
  listProviderEndpoints:
    vi.fn<
      typeof import("./services-sidecar-client").servicesSidecarClient.listProviderEndpoints
    >(),
  nativeBuiltInByok:
    vi.fn<
      typeof import("./services-sidecar-client").servicesSidecarClient.nativeBuiltInByok
    >(),
  nativeConfiguredEndpoint:
    vi.fn<
      typeof import("./services-sidecar-client").servicesSidecarClient.nativeConfiguredEndpoint
    >(),
}));

vi.mock("./services-sidecar-supervisor", () => sidecar);
vi.mock("./services-sidecar-client", () => ({
  servicesSidecarClient: sidecar,
}));

const resources = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES;
beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  sidecar.nativeAgentOpenAiOffer.mockResolvedValue({ status: "missing" });
});

it("offers project billing separately from subscription and never selects it as Gateway fallback", async () => {
  const f = await subscriptionDesktop();
  try {
    sidecar.nativeAgentOpenAiOffer.mockResolvedValue({
      status: "ready",
      models: new Set(["gpt-6.2-sol"]),
      isCurrent: async () => true,
    });
    sidecar.nativeBuiltInByok.mockImplementation(
      async (provider, model, binding) => {
        if (provider !== OPENAI_PROJECT_PROVIDER_ID || !binding)
          throw new Error("fixture key absent");
        return {
          provider: "responses",
          endpoint: "https://api.openai.com/v1",
          model,
          wireModel: binding.wireModel,
          providerNetwork: { prepare: () => null },
          credentialHome: f.base,
        };
      }
    );
    const welcome = await f.agent.welcomeProfiles();
    const sol = welcome.choices.filter(({ model }) => model === "GPT-6.2 Sol");
    expect(sol.map(({ connection }) => connection)).toEqual([
      "ChatGPT Subscription",
      "OpenAI API · Project billing",
    ]);
    expect(new Set(sol.map(({ id }) => id)).size).toBe(2);
    expect(welcome.recommendedProfileId).toBe(sol[0]!.id);
    expect((await f.agent.profiles(f.workspace.id)).choices).toEqual(
      welcome.choices
    );
    expect(await f.agent.fallbackProfile()).toBeNull();

    sidecar.nativeAgentOpenAiOffer.mockResolvedValue({ status: "keyRejected" });
    expect(await f.agent.welcomeProfiles()).toMatchObject({
      choices: welcome.choices.filter(({ id }) => id !== sol[1]!.id),
      openAiIssue: "keyRejected",
    });
    sidecar.nativeAgentOpenAiOffer.mockResolvedValue({
      status: "ready",
      models: new Set(),
      isCurrent: async () => true,
    });
    expect(await f.agent.profiles(f.workspace.id)).toMatchObject({
      choices: welcome.choices.filter(({ id }) => id !== sol[1]!.id),
      openAiIssue: "noCompatibleModels",
    });
  } finally {
    await f.close();
  }
});

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "discovers a project model, streams through the staged worker and preserves its selection on removal",
  async () => {
    const f = await subscriptionDesktop();
    const home = path.join(f.base, "providers");
    const store = new ProviderCredentialStore({ home });
    const discovery = Promise.withResolvers<Response>();
    const getOpenAiModels = vi.fn<
      NonNullable<NativeProviderNetwork["getOpenAiModels"]>
    >(() => discovery.promise);
    const dispatch = vi.fn<(body: Buffer) => Promise<Response>>(async () =>
      subscriptionResponse("Project reply", "project-reply")
    );
    const prepare = vi.fn<NativeProviderNetwork["prepare"]>(() => dispatch);
    const network = async () => ({ getOpenAiModels, prepare });
    const inventory = new NativeOpenAiModels(home, network);
    let discovered: Promise<NativeOpenAiModels.Offer> | undefined;
    try {
      await store.set(OPENAI_PROJECT_PROVIDER_ID, "project-fixture-key");
      sidecar.nativeAgentOpenAiOffer.mockImplementation((waitForDiscovery) =>
        inventory.offer(waitForDiscovery)
      );
      sidecar.nativeBuiltInByok.mockImplementation((provider, model, binding) =>
        NativeProviderSelection.builtInByok(
          provider,
          model,
          {
            credentialHome: home,
            hasKey: async (id) => (await store.read(id)) !== null,
            network,
          },
          binding
        )
      );
      const pending = await f.agent.welcomeProfiles();
      expect(pending.openAiIssue).toBe("loading");
      discovered = inventory.offer();
      const subscription = pending.choices.find(
        ({ connection }) => connection === "ChatGPT Subscription"
      )!;
      await f.agent.selectProfile(
        f.workspace.id,
        { kind: "new", id: subscription.id },
        () => {}
      );
      expect(f.agent.current(f.workspace.id, subscription.id)).not.toBeNull();
      expect(sidecar.nativeAgentOpenAiOffer).not.toHaveBeenCalledWith(true);
      discovery.resolve(
        Response.json({ object: "list", data: [{ id: "gpt-6.2-sol" }] })
      );
      expect(await discovered).toMatchObject({ status: "ready" });
      const choice = (await f.agent.welcomeProfiles()).choices.find(
        ({ connection }) => connection === "OpenAI API · Project billing"
      );
      if (!choice) throw new Error("OpenAI project model was not offered");
      await f.agent.selectProfile(
        f.workspace.id,
        { kind: "new", id: choice.id },
        () => {}
      );
      const chat = f.agent.current(f.workspace.id, choice.id)!.chat;
      const session = await chat.createSelected!({
        sessionId: randomUUID(),
        requestId: randomUUID(),
        selection: {
          connectionId: choice.id,
          model: "openai/gpt-6.2-sol",
          effort: "medium",
        },
      });
      await chat.submit(
        session,
        "project-first",
        "Reply from the project",
        "act",
        undefined,
        "medium",
        1
      );
      await vi.waitFor(
        async () => {
          expect(
            await chat.inputReceipt(session, "project-first")
          ).toMatchObject({ disposition: "completed" });
        },
        { timeout: 5_000 }
      );
      expect(getOpenAiModels).toHaveBeenCalledTimes(1);
      expect(getOpenAiModels.mock.lastCall![0].get("authorization")).toBe(
        "Bearer project-fixture-key"
      );
      expect(prepare.mock.lastCall![0]).toBe(
        "https://api.openai.com/v1/responses"
      );
      expect(prepare.mock.lastCall![1].get("authorization")).toBe(
        "Bearer project-fixture-key"
      );
      expect(JSON.parse(dispatch.mock.lastCall![0].toString())).toMatchObject({
        model: "gpt-6.2-sol",
      });
      expect(f.dispatch).not.toHaveBeenCalled();

      await store.remove(OPENAI_PROJECT_PROVIDER_ID);
      const profiles = await f.agent.profiles(f.workspace.id);
      expect(profiles.saved).toContainEqual(
        expect.objectContaining({ id: choice.id, available: false })
      );
      expect(
        profiles.choices.find(({ id }) => id === choice.id)
      ).toBeUndefined();
      expect(
        profiles.choices.some(
          ({ connection }) => connection === "ChatGPT Subscription"
        )
      ).toBe(true);
    } finally {
      discovery.resolve(new Response(null, { status: 503 }));
      await discovered;
      await f.close();
    }
  },
  30_000
);

it("discovers features only on the selected live subscription receipt without starting a worker", async () => {
  const f = await subscriptionDesktop();
  try {
    await f.setSearchPolicy("automatic");
    const offers = await f.agent.welcomeProfiles();
    const sol = offers.choices.find(({ model }) => model === "GPT-6.2 Sol")!;
    const model = "openai/gpt-6.2-sol";
    const view = (profileId: string | null) =>
      f.agent.turnCapabilities(f.workspace.id, profileId, model);
    expect(await view(null)).toEqual({
      status: "unsupported",
      speeds: [],
      webSearch: false,
    });
    expect(await view("f".repeat(64))).toEqual({
      status: "unsupported",
      speeds: [],
      webSearch: false,
    });
    expect(f.getModels).toHaveBeenCalledTimes(1);
    expect(await view(sol.id)).toEqual({
      status: "available",
      speeds: ["fast", "ultrafast"],
      webSearch: true,
    });
    expect(f.getModels).toHaveBeenCalledTimes(1);
    expect(f.getModels.mock.calls[0]![0].get("chatgpt-account-id")).toBe(
      "subscription-fixture-account"
    );
    expect(f.agent.current(f.workspace.id)).toBeNull();
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.dispatch).not.toHaveBeenCalled();
    await f.seed({ lineage: "replacement", access: "another-access" });
    expect(await view(sol.id)).toEqual({
      status: "available",
      speeds: ["fast", "ultrafast"],
      webSearch: true,
    });
    expect(f.getModels).toHaveBeenCalledTimes(2);
  } finally {
    await f.close();
  }
});

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "offers only discoverable, compatible subscription models on Welcome and in an ordinary workspace",
  async () => {
    const fixture = await subscriptionDesktop();
    try {
      const welcome = await fixture.agent.welcomeProfiles();
      const workspace = await fixture.agent.profiles(fixture.workspace.id);
      expect(welcome.choices.map(({ model }) => model)).toEqual([
        "GPT-6.2 Sol",
        "GPT-5.6 Terra",
        "GPT-6 Luna",
      ]);
      expect(fixture.getModels).toHaveBeenCalledTimes(1);
      expect(workspace.choices).toEqual(welcome.choices);
      expect(workspace.saved).toEqual([]);
      expect(welcome.recommendedProfileId).toBe(welcome.choices[0].id);
      expect(CHATGPT_SUBSCRIPTION_CONFIG.default_model_id).toBe(
        "openai/gpt-6.2-sol"
      );
      expect(welcome.choices[0].model).toBe("GPT-6.2 Sol");
      expect(workspace.recommendedProfileId).toBe(welcome.recommendedProfileId);
      for (const choice of welcome.choices) {
        expect(choice).toMatchObject({
          id: expect.stringMatching(/^[a-f0-9]{64}$/),
          connection: "ChatGPT Subscription",
          subscriptionModelId: expect.stringMatching(/^openai\//),
          imageInput: true,
          reasoning: true,
          ultra: true,
        });
        expect(
          Object.keys(choice)
            .filter((key) => key !== "contextWindow")
            .sort()
        ).toEqual(
          [
            "id",
            "connection",
            "model",
            "subscriptionModelId",
            "imageInput",
            "reasoning",
            "ultra",
          ].sort()
        );
      }
      expect(new Set(welcome.choices.map(({ id }) => id)).size).toBe(
        welcome.choices.length
      );
      const publicCatalog = JSON.stringify({ welcome, workspace });
      for (const privateValue of [
        fixture.base,
        "subscription-fixture-access",
        "subscription-fixture-refresh",
        "subscription-fixture-account",
        "subscription-fixture-lineage",
      ])
        expect(publicCatalog).not.toContain(privateValue);
      expect(fixture.agent.current(fixture.workspace.id)).toBeNull();
      expect(fixture.prepare).not.toHaveBeenCalled();
      expect(fixture.dispatch).not.toHaveBeenCalled();
      expect(fixture.accountHttp).not.toHaveBeenCalled();
      expect(sidecar.nativeAgentGatewayConnection).not.toHaveBeenCalled();
      expect(fixture.browser).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  }
);

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "uses a new Codex release from Models on Home and in the workspace only for account-offered selectors",
  async () => {
    const seed = bundledModelCatalogue();
    const f = await subscriptionDesktop();
    try {
      const initial = await f.agent.welcomeProfiles();
      expect(initial.choices.map(({ model }) => model)).not.toContain(
        "GPT-6.3 Astra"
      );
      f.publish({
        ...seed,
        version: "2.20990101.0",
        codexClientVersion: "7.0.0",
      });
      f.getModels.mockResolvedValueOnce(
        Response.json({
          models: [{ slug: "gpt-6.3-astra", visibility: "list" }],
        })
      );
      const welcome = await f.agent.welcomeProfiles();
      expect(welcome.choices.map(({ model }) => model)).toEqual([
        "GPT-6.3 Astra",
      ]);
      expect((await f.agent.profiles(f.workspace.id)).choices).toEqual(
        welcome.choices
      );
      expect(f.getModels.mock.calls.map((call) => call[2])).toEqual([
        seed.codexClientVersion,
        "7.0.0",
      ]);
      expect(f.dispatch).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  }
);

it("excludes selectors withdrawn during discovery even if the Codex version stays the same", async () => {
  const f = await subscriptionDesktop();
  const seed = bundledModelCatalogue();
  try {
    f.getModels.mockImplementationOnce(async () => {
      f.publish({
        ...seed,
        version: "2.20990101.0",
        agents: { ...seed.agents, "openai-codex": {} },
      });
      return Response.json({
        models: [{ slug: "gpt-6.3-astra", visibility: "list" }],
      });
    });
    expect((await f.agent.welcomeProfiles()).choices).toEqual([]);
    expect(f.getModels).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it("follows Codex across release lines and discards a late offer after falling back to the bundled version", async () => {
  const f = await subscriptionDesktop();
  const { codexClientVersion, ...facts } = bundledModelCatalogue();
  try {
    const initial = await f.agent.welcomeProfiles();
    expect(codexClientVersion).toBeDefined();
    expect(f.getModels.mock.calls[0][2]).toBe(codexClientVersion);

    f.publish({
      ...facts,
      version: "2.20990101.0",
      codexClientVersion: "7.0.0",
    });
    expect((await f.agent.welcomeProfiles()).choices).toEqual(initial.choices);
    expect(f.getModels.mock.lastCall![2]).toBe("7.0.0");

    f.publish({
      ...facts,
      version: "2.20990102.0",
      codexClientVersion: "7.1.0",
    });
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<Response>();
    f.getModels.mockImplementationOnce(async () => {
      started.resolve();
      return late.promise;
    });
    const pending = f.agent.welcomeProfiles();
    await started.promise;
    expect(f.getModels.mock.lastCall![2]).toBe("7.1.0");

    f.publish({ ...facts, version: "2.20990103.0" });
    const restored = await f.agent.welcomeProfiles();
    expect(restored.choices).toEqual(initial.choices);
    expect(f.getModels.mock.lastCall![2]).toBe(codexClientVersion);
    late.resolve(
      Response.json({ models: [{ slug: "gpt-6.3-astra", visibility: "list" }] })
    );
    expect((await pending).choices).toEqual([]);
    expect((await f.agent.welcomeProfiles()).choices).toEqual(initial.choices);
    expect(f.getModels).toHaveBeenCalledTimes(4);
    expect(f.dispatch).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("distinguishes an empty subscription offer, a discovery outage and an expired sign-in", async () => {
  const f = await subscriptionDesktop();
  try {
    f.getModels.mockResolvedValueOnce(Response.json({ models: [] }));
    const empty = await f.agent.welcomeProfiles();
    expect(empty.choices).toEqual([]);
    expect(empty.subscriptionIssue).toBe("noCompatibleModels");

    // An upstream failure must not silently retry with the bundled version.
    f.publish({
      ...bundledModelCatalogue(),
      version: "2.20990101.0",
      codexClientVersion: "7.0.0",
    });
    f.getModels.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(await f.agent.welcomeProfiles()).toMatchObject({
      choices: [],
      subscriptionIssue: "unavailable",
    });
    expect(await f.agent.profiles(f.workspace.id)).toMatchObject({
      choices: [],
      subscriptionIssue: "unavailable",
    });
    expect(f.getModels).toHaveBeenCalledTimes(2);
    expect(f.getModels.mock.lastCall![2]).toBe("7.0.0");
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.browser).not.toHaveBeenCalled();

    await f.seed({ lineage: "revoked", expires: 1 });
    f.prepare.mockImplementationOnce((target) =>
      target === CHATGPT_TOKEN_URL
        ? async () => Response.json({ error: "invalid_grant" }, { status: 400 })
        : null
    );
    const oauth = f.agent.chatgptOAuth!;
    const changes = vi.fn<(state: ChatGptSubscriptionChange) => void>();
    oauth.onChange(changes);
    for (const read of [
      () => f.agent.welcomeProfiles(),
      () => f.agent.profiles(f.workspace.id),
    ]) {
      expect(await read()).toMatchObject({
        choices: [],
        subscriptionIssue: "reauthenticationRequired",
      });
    }
    expect(changes).toHaveBeenCalledExactlyOnceWith({
      phase: "settled",
      revision: 1,
    });
    expect(await oauth.status()).toMatchObject({
      signed_in: false,
      reauthentication_required: true,
    });
    expect(f.prepare).toHaveBeenCalledTimes(1);
    expect(f.dispatch).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("publishes the new subscription only after draining delayed discovery from the previous lineage", async () => {
  const f = await subscriptionDesktop();
  const oldDiscovery = Promise.withResolvers<Response>();
  try {
    const original = (await f.agent.welcomeProfiles()).choices[0]!;
    const started = Promise.withResolvers<void>();
    const facts = bundledModelCatalogue();
    f.publish({
      ...facts,
      version: "2.20990101.0",
      codexClientVersion: "7.0.0",
    });
    f.getModels.mockImplementationOnce(() => {
      started.resolve();
      return oldDiscovery.promise;
    });
    const stale = f.agent.welcomeProfiles();
    await started.promise;

    const oauth = f.agent.chatgptOAuth!;
    const { opened, complete } = await fixtureOAuthCallback(f.browser);
    const changes = vi.fn<(state: ChatGptSubscriptionChange) => void>();
    oauth.onChange(changes);
    f.prepare.mockImplementationOnce((target) =>
      target === CHATGPT_TOKEN_URL
        ? async () =>
            Response.json({
              access_token: "fixture-new-access",
              refresh_token: "fixture-new-refresh",
              account_id: "fixture-new-account",
              expires_in: 3600,
            })
        : null
    );
    const connecting = oauth.connect();
    expect(oauth.connect()).toBe(connecting);
    await opened;
    expect(oauth.connectionState()).toEqual({
      phase: "signingIn",
      revision: 1,
    });
    expect(await oauth.status()).toMatchObject({
      ready: false,
      signing_in: true,
    });
    await complete();
    await vi.waitFor(() =>
      expect(oauth.connectionState()).toEqual({
        phase: "checking",
        revision: 2,
      })
    );
    expect((await f.agent.welcomeProfiles()).choices).toEqual([]);
    expect(changes).toHaveBeenCalledTimes(2);
    const status =
      vi.fn<(value: Awaited<ReturnType<typeof oauth.status>>) => void>();
    const waitingForStatus = oauth.status().then(status);
    expect(status).not.toHaveBeenCalled();

    oldDiscovery.resolve(
      Response.json({ models: [{ slug: "gpt-6.2-sol", visibility: "list" }] })
    );
    expect((await stale).choices).toEqual([]);
    await expect(connecting).resolves.toMatchObject({
      ready: true,
    });
    await waitingForStatus;
    expect(status).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ready: true,
      })
    );
    expect(JSON.stringify(status.mock.calls)).not.toContain(
      "fixture-new-account"
    );
    expect(changes.mock.calls.map(([change]) => change)).toEqual([
      { phase: "signingIn", revision: 1 },
      { phase: "checking", revision: 2 },
      { phase: "settled", revision: 3 },
    ]);
    const current = (await f.agent.welcomeProfiles()).choices.find(
      ({ subscriptionModelId }) =>
        subscriptionModelId === original.subscriptionModelId
    );
    expect(current?.id).toBeDefined();
    expect(current?.id).toBe(original.id);
    await expect(
      f.agent.selectionChoice(f.workspace.id, current!.id)
    ).resolves.toEqual({
      connectionId: current!.id,
      model: original.subscriptionModelId,
    });
    expect(f.dispatch).not.toHaveBeenCalled();
  } finally {
    oldDiscovery.resolve(new Response(null, { status: 503 }));
    await f.close();
  }
});

it("cancels a browser attempt and drops an offer delayed past sign-out", async () => {
  const f = await subscriptionDesktop();
  const delayed = Promise.withResolvers<Response>();
  try {
    const oauth = f.agent.chatgptOAuth!;
    const { opened } = await fixtureOAuthCallback(f.browser);
    const connecting = oauth.connect();
    await opened;
    await oauth.cancel();
    await expect(connecting).resolves.toEqual({ outcome: "cancelled" });
    expect(oauth.connectionState()).toEqual({ phase: "settled", revision: 2 });
    expect(f.prepare).not.toHaveBeenCalled();

    const started = Promise.withResolvers<void>();
    f.getModels.mockImplementationOnce(() => {
      started.resolve();
      return delayed.promise;
    });
    const read = f.agent.welcomeProfiles();
    await started.promise;
    const signingOut = oauth.signOut();
    expect(oauth.connectionState()).toEqual({ phase: "checking", revision: 3 });
    expect(await f.agent.welcomeProfiles()).toMatchObject({ choices: [] });
    delayed.resolve(
      Response.json({ models: [{ slug: "gpt-6.2-sol", visibility: "list" }] })
    );
    expect((await read).choices).toEqual([]);
    await expect(signingOut).resolves.toMatchObject({ signed_in: false });
    expect(oauth.connectionState()).toEqual({ phase: "settled", revision: 4 });
    expect(await f.agent.welcomeProfiles()).toMatchObject({
      choices: [],
      subscriptionIssue: "disconnected",
    });
    expect(f.dispatch).not.toHaveBeenCalled();
  } finally {
    delayed.resolve(new Response(null, { status: 503 }));
    await f.close();
  }
});

async function fixtureOAuthCallback(
  browser: ReturnType<typeof vi.fn<(url: string) => Promise<void>>>
) {
  const { OAuthLoopbackCallback: Callback } =
    await import("./oauth-loopback-callback");
  const result = Promise.withResolvers<OAuthLoopbackCallback.Result>();
  const activation = Promise.withResolvers<OAuthLoopbackCallback.Activation>();
  const opened = Promise.withResolvers<void>();
  const redirectUri = CHATGPT_CALLBACK_URIS[0];
  vi.spyOn(Callback.prototype, "start").mockResolvedValue({
    port: Number(new URL(redirectUri).port),
    redirect_uri: redirectUri,
    loopback_hosts: ["127.0.0.1"],
    activate: activation.resolve,
    cancel: () => result.reject(new Error("fixture callback cancelled")),
    result: result.promise,
  });
  browser.mockImplementation(async () => opened.resolve());
  return {
    opened: opened.promise,
    async complete() {
      const active = await activation.promise;
      const reply = {
        code: "fixture-code",
        state: active.state,
        redirect_uri: redirectUri,
      };
      await active.complete({ ...reply, signal: new AbortController().signal });
      result.resolve(reply);
    },
  };
}

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "runs a newly published subscription selector and preserves its queued binding across a catalogue update",
  async () => {
    const f = await subscriptionDesktop();
    const seed = bundledModelCatalogue();
    const model = "openai/catalogue-fixture";
    const label = "Catalogue fixture";
    const first = "subscription-fixture-a";
    const second = "subscription-fixture-b";
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPg/88AAAIvAQ+3s0AMAAAAAElFTkSuQmCC";
    const source = seed.text["openai/gpt-6.2-sol"]!;
    const publish = (
      selector: string,
      version: string,
      codexClientVersion: string
    ) =>
      f.publish({
        version,
        codexClientVersion,
        text: {
          ...seed.text,
          [model]: {
            ...source,
            id: model,
            label,
            bindings: {
              openai: { ...source.bindings.openai!, wireModel: "api-fixture" },
            },
          },
        },
        agents: {
          ...seed.agents,
          "openai-codex": {
            ...seed.agents["openai-codex"],
            [selector]: {
              canonicalModelId: model,
              serviceTiers: { fast: "priority" },
            },
          },
        },
      });
    let release: (() => void) | undefined;
    try {
      f.getModels.mockImplementation(async () =>
        Response.json({
          models: [first, second].map((slug) => ({
            slug,
            visibility: "list",
            service_tiers: [{ id: "priority" }],
          })),
        })
      );
      expect((await f.agent.welcomeProfiles()).choices).toEqual([]);
      publish(first, "2.20990101.1", "7.0.0");
      const { choices } = await f.agent.welcomeProfiles();
      expect(choices).toHaveLength(1);
      const [choice] = choices;
      expect(choice).toMatchObject({
        connection: "ChatGPT Subscription",
        model: label,
      });
      await f.agent.selectProfile(
        f.workspace.id,
        { kind: "new", id: choice.id },
        () => {}
      );
      const chat = f.agent.current(f.workspace.id, choice.id)!.chat;
      if (!chat.createSelected) throw new Error("selection not negotiated");
      const session = await chat.createSelected({
        sessionId: randomUUID(),
        requestId: randomUUID(),
        selection: {
          connectionId: choice.id,
          model,
          effort: "high",
          speed: "fast",
        },
      });
      const gate = new Promise<void>((done) => {
        release = done;
      });
      f.dispatch.mockImplementationOnce(async () => {
        await gate;
        return subscriptionResponse("Ready.", "first-answer");
      });
      await chat.submit(
        session,
        "first",
        "Start here",
        "act",
        undefined,
        "high",
        1
      );
      await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledTimes(1));
      await chat.submitImage(session, {
        action: "enqueue",
        inputId: "queued",
        text: "Describe the image",
        operatingRegime: "act",
        png: Uint8Array.from(Buffer.from(png, "base64")).buffer,
        selectionRevision: 1,
        effort: "high",
      });
      publish(second, "2.20990102.1", "7.1.0");
      release?.();
      const wait = (id: string) =>
        vi.waitFor(
          async () => {
            expect(await chat.inputReceipt(session, id)).toMatchObject({
              disposition: "completed",
            });
          },
          { timeout: 5000 }
        );
      await wait("queued");
      await chat.submit(
        session,
        "next",
        "Continue",
        "act",
        undefined,
        "high",
        1
      );
      await wait("next");
      const requests = f.dispatch.mock.calls.map(([body]) =>
        JSON.parse(body.toString())
      );
      expect(requests.map((request) => request.model)).toEqual([
        first,
        first,
        second,
      ]);
      expect(requests.map((request) => request.service_tier)).toEqual([
        "priority",
        "priority",
        "priority",
      ]);
      expect(JSON.stringify(requests[1].input)).toContain(
        `data:image/png;base64,${png}`
      );
      expect(f.getModels.mock.calls.map((call) => call[2])).toEqual([
        seed.codexClientVersion,
        "7.0.0",
        "7.1.0",
      ]);
      expect((await f.agent.profiles(f.workspace.id)).saved).toContainEqual({
        ...choice,
        available: true,
      });
    } finally {
      release?.();
      await f.close();
    }
  },
  30_000
);

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "keeps retired saved subscription rows unavailable and refuses selection without replacing the current connection",
  async () => {
    const fixture = await subscriptionDesktop();
    try {
      const choice = (await fixture.agent.welcomeProfiles()).choices[0];
      await fixture.agent.selectProfile(
        fixture.workspace.id,
        { kind: "new", id: choice.id },
        () => {}
      );
      const owner = fixture.agent.current(fixture.workspace.id, choice.id);
      expect(owner).not.toBeNull();
      const files = (
        await fs.readdir(fixture.base, { recursive: true })
      ).filter((filename) =>
        filename.endsWith(`${path.sep}chat-profiles.json`)
      );
      expect(files).toHaveLength(1);
      const filename = path.join(fixture.base, files[0]);
      const saved = JSON.parse(await fs.readFile(filename, "utf8"));
      const scope = await fixture.scope();
      const retired = ["openai/gpt-5.5", "openai/gpt-5.4"].map((modelId) => ({
        ...saved[0],
        id: NativeChatProfiles.subscriptionBinding(scope, modelId),
        modelId,
        model: modelId.replace(/^openai\/gpt-/, "GPT-"),
      }));
      await fs.writeFile(filename, JSON.stringify([...saved, ...retired]));
      const profiles = await fixture.agent.profiles(fixture.workspace.id);
      expect(profiles.saved.find(({ id }) => id === choice.id)).toMatchObject({
        available: true,
      });
      for (const entry of retired) {
        const preferred = NativeChatProfiles.subscriptionPreference(
          entry.modelId
        );
        expect(profiles.saved.find(({ id }) => id === preferred)).toMatchObject(
          {
            model: entry.model,
            available: false,
            subscriptionIssue: "modelNotOffered",
          }
        );
        expect(profiles.choices.some(({ id }) => id === entry.id)).toBe(false);
        for (const kind of ["saved", "new"] as const)
          await expect(
            fixture.agent.selectProfile(
              fixture.workspace.id,
              { kind, id: preferred },
              () => {}
            )
          ).rejects.toThrow("native_chat_profile_unavailable");
        expect(fixture.agent.current(fixture.workspace.id, choice.id)).toBe(
          owner
        );
      }
      expect(JSON.parse(await fs.readFile(filename, "utf8"))).toEqual([
        ...saved,
        ...retired,
      ]);
      expect(fixture.prepare).not.toHaveBeenCalled();
      expect(fixture.dispatch).not.toHaveBeenCalled();
      expect(fixture.accountHttp).not.toHaveBeenCalled();
      expect(sidecar.nativeAgentGatewayConnection).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  },
  30_000
);

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "uses the subscription economy model for a prediction with OpenRouter also connected",
  async () => {
    const fixture = await subscriptionDesktop();
    const openrouter = vi.fn<NativeProviderNetwork["prepare"]>(() => null);
    sidecar.nativeBuiltInByok.mockImplementation(async (provider, model) => {
      if (provider !== "openrouter") throw new Error("fixture key absent");
      return {
        provider: "openai-compatible",
        endpoint: "https://openrouter.ai/api/v1",
        credentialHome: path.join(fixture.base, "providers"),
        providerNetwork: { prepare: openrouter },
        model,
      };
    });
    try {
      await fixture.setSearchPolicy("automatic");
      const profiles = await fixture.agent.welcomeProfiles();
      expect(profiles.choices.some((p) => p.connection === "OpenRouter")).toBe(
        true
      );
      const foreground = profiles.choices.find(
        (p) =>
          p.connection === "ChatGPT Subscription" && p.model === "GPT-6.2 Sol"
      )!;
      await fixture.agent.selectProfile(
        fixture.workspace.id,
        { kind: "new", id: foreground.id },
        () => {}
      );
      const chat = fixture.agent.current(
        fixture.workspace.id,
        foreground.id
      )!.chat;
      if (!chat.createSelected) throw new Error("selection not negotiated");
      const session = await chat.createSelected({
        sessionId: randomUUID(),
        requestId: randomUUID(),
        selection: {
          connectionId: foreground.id,
          model: "openai/gpt-6.2-sol",
          effort: "high",
          speed: "fast",
        },
      });
      const send = async (id: string, prompt: string, webSearch?: true) => {
        await chat.submit(
          session,
          id,
          prompt,
          undefined,
          undefined,
          "high",
          1,
          undefined,
          webSearch
        );
        return vi.waitFor(
          async () => {
            expect(await chat.inputReceipt(session, id)).toMatchObject({
              disposition: "completed",
            });
            return chat.observe(session);
          },
          { timeout: 5000 }
        );
      };
      const reply = await send(
        "outline",
        "Outline the slide. The speaker notes come next.",
        true
      );
      fixture.dispatch.mockResolvedValueOnce(
        subscriptionResponse("Write the speaker notes.", "suggestion")
      );
      if (!chat.predictPrompt) throw new Error("prediction not negotiated");
      expect(await chat.predictPrompt(session, reply)).toBe(
        "Write the speaker notes."
      );
      expect(await chat.predictPrompt(session, reply)).toBeNull();
      await send("notes", "Write the speaker notes.");
      const requests = fixture.dispatch.mock.calls.map(([body]) =>
        JSON.parse(body.toString())
      );
      expect(requests.map((r) => r.model)).toEqual([
        "gpt-6.2-sol",
        TIER_MODEL_IDS.nano.replace(/^openai\//, ""),
        "gpt-6.2-sol",
      ]);
      expect(requests[0].service_tier).toBe("priority");
      expect(requests[0].tools).toContainEqual({
        type: "web_search",
        external_web_access: true,
      });
      expect(requests[2].service_tier).toBe("priority");
      expect(requests[2].tools).not.toContainEqual(
        expect.objectContaining({ type: "web_search" })
      );
      expect(requests[2].reasoning?.effort).toBe("high");
      expect(requests[1].tools ?? []).toEqual([]);
      expect(requests[1]).not.toHaveProperty("service_tier");
      for (const [url, headers] of fixture.prepare.mock.calls) {
        expect(url).toBe(CHATGPT_RESPONSES_URL);
        expect(headers.get("chatgpt-account-id")).toBe(
          "subscription-fixture-account"
        );
      }
      expect(
        (await fixture.agent.profiles(fixture.workspace.id)).saved.map(
          (p) => p.id
        )
      ).toEqual([foreground.id]);
      expect(openrouter).not.toHaveBeenCalled();
      expect(sidecar.nativeAgentGatewayConnection).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  },
  30_000
);

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "captures a queued accelerated search, restores its sources and sends the next turn on the edited selection",
  async () => {
    const f = await subscriptionDesktop();
    let release: (() => void) | undefined;
    try {
      await f.setSearchPolicy("automatic");
      const { choices } = await f.agent.welcomeProfiles();
      const sol = choices.find(
        (p) =>
          p.connection === "ChatGPT Subscription" && p.model === "GPT-6.2 Sol"
      )!;
      const terra = choices.find(
        (p) =>
          p.connection === "ChatGPT Subscription" && p.model === "GPT-5.6 Terra"
      )!;
      await f.agent.selectProfile(
        f.workspace.id,
        { kind: "new", id: sol.id },
        () => {}
      );
      const chat = f.agent.current(f.workspace.id, sol.id)!.chat;
      if (!chat.createSelected || !chat.selectionRequest)
        throw new Error("missing chat selection");
      const selected = {
        connectionId: sol.id,
        model: "openai/gpt-6.2-sol",
        effort: "high" as const,
        speed: "ultrafast" as const,
      };
      const session = await chat.createSelected({
        sessionId: randomUUID(),
        requestId: randomUUID(),
        selection: selected,
      });
      const edit = (revision: number, selection: Record<string, unknown>) =>
        chat.selectionRequest!("update", session.id, {
          operationId: randomUUID(),
          expectedRevision: revision,
          selection,
        });
      const waitInput = (id: string) =>
        vi.waitFor(
          async () => {
            expect((await chat.inputReceipt(session, id)).disposition).toBe(
              "completed"
            );
          },
          { timeout: 10000 }
        );
      // Hold the first dispatch until the queued input and later model edit are durable.
      const gate = new Promise<void>((done) => {
        release = done;
      });
      f.dispatch.mockImplementationOnce(async () => {
        await gate;
        return subscriptionResponse("Ready.", "first-answer");
      });
      await chat.submit(
        session,
        "first",
        "Start here",
        "act",
        undefined,
        "high",
        1
      );
      await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledTimes(1), {
        timeout: 5000,
      });
      await edit(1, { ...selected, speed: "fast" });
      await chat.enqueue(
        session,
        "queued-search",
        "Find the specification",
        "act",
        undefined,
        "high",
        2,
        undefined,
        true
      );
      await edit(2, {
        connectionId: terra.id,
        model: "openai/gpt-5.6-terra",
        effort: "low",
      });
      const search = {
        type: "web_search_call",
        id: "ws_1",
        status: "completed",
        action: { type: "search", query: "RFC 9110" },
      };
      const answer = {
        type: "message",
        id: "cited-answer",
        role: "assistant",
        status: "completed",
        content: [
          {
            type: "output_text",
            text: "RFC 9110",
            annotations: [
              {
                type: "url_citation",
                title: "HTTP Semantics",
                url: "https://www.rfc-editor.org/rfc/rfc9110",
                start_index: 0,
                end_index: 8,
              },
            ],
          },
        ],
      };
      const events = [
        {
          type: "response.output_item.added",
          item: { ...search, status: "in_progress" },
        },
        { type: "response.output_item.done", output_index: 0, item: search },
        {
          type: "response.output_text.delta",
          item_id: answer.id,
          delta: "RFC 9110",
        },
        { type: "response.output_item.done", output_index: 1, item: answer },
        {
          type: "response.completed",
          response: {
            status: "completed",
            service_tier: "default",
            output: [search, answer],
            usage: { input_tokens: 5, output_tokens: 3 },
          },
        },
      ];
      f.dispatch.mockResolvedValueOnce(
        new Response(
          events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""),
          { headers: { "content-type": "text/event-stream" } }
        )
      );
      release?.();
      await waitInput("queued-search");
      const requests = () =>
        f.dispatch.mock.calls.map(([body]) => JSON.parse(body.toString()));
      expect(requests()).toHaveLength(2);
      expect(requests()[0].service_tier).toBe("ultrafast");
      expect(
        requests()[0].tools.every(
          (tool: { type: string }) => tool.type === "function"
        )
      ).toBe(true);
      expect(requests()[1]).toMatchObject({
        model: "gpt-6.2-sol",
        service_tier: "priority",
        reasoning: { effort: "high" },
      });
      expect(requests()[1].tools).toEqual(
        expect.arrayContaining([
          { type: "web_search", external_web_access: true },
          expect.objectContaining({ type: "function" }),
        ])
      );
      const checkEvidence = (
        messages: Awaited<ReturnType<typeof chat.transcript>>
      ) => {
        expect(messages.find((m) => m.text === "RFC 9110")?.citations).toEqual([
          {
            url: "https://www.rfc-editor.org/rfc/rfc9110",
            title: "HTTP Semantics",
            startIndex: 0,
            endIndex: 8,
          },
        ]);
        expect(
          messages
            .flatMap((m) => m.activity ?? [])
            .filter((a) => a.source === "provider")
        ).toMatchObject([{ kind: "search", title: "web_search" }]);
      };
      expect(chat.transcriptPage).toBeDefined();
      checkEvidence((await chat.transcriptPage!(session)).messages);
      await chat.submit(
        session,
        "next",
        "Continue",
        "act",
        undefined,
        "low",
        3
      );
      await waitInput("next");
      expect(requests()[2]).toMatchObject({
        model: "gpt-5.6-terra",
        reasoning: { effort: "low" },
      });
      expect(requests()[2]).not.toHaveProperty("service_tier");
      expect(
        requests()[2].tools.every(
          (tool: { type: string }) => tool.type === "function"
        )
      ).toBe(true);
      await f.reopen();
      await f.agent.selectProfile(
        f.workspace.id,
        { kind: "saved", id: sol.id },
        () => {}
      );
      const restored = f.agent.current(f.workspace.id, sol.id)!.chat;
      checkEvidence(
        (await restored.transcriptPage!(await restored.load(session.id)))
          .messages
      );
      expect(f.dispatch).toHaveBeenCalledTimes(3);
    } finally {
      release?.();
      await f.close();
    }
  },
  30000
);

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "refuses a search before admission when optional capabilities are malformed and still sends Standard",
  async () => {
    const f = await subscriptionDesktop();
    try {
      await f.setSearchPolicy("automatic");
      f.getModels.mockImplementation(async () =>
        Response.json({
          models: [
            {
              slug: "gpt-6.2-sol",
              visibility: "list",
              service_tiers: "malformed",
            },
          ],
        })
      );
      const choice = (await f.agent.welcomeProfiles()).choices.find(
        (p) =>
          p.connection === "ChatGPT Subscription" && p.model === "GPT-6.2 Sol"
      )!;
      await f.agent.selectProfile(
        f.workspace.id,
        { kind: "new", id: choice.id },
        () => {}
      );
      const chat = f.agent.current(f.workspace.id, choice.id)!.chat;
      if (!chat.createSelected) throw new Error("missing chat selection");
      const session = await chat.createSelected({
        sessionId: randomUUID(),
        requestId: randomUUID(),
        selection: {
          connectionId: choice.id,
          model: "openai/gpt-6.2-sol",
          effort: "high",
        },
      });
      expect(f.getModels).toHaveBeenCalledTimes(1);
      const inputId = randomUUID();
      await expect(
        chat.submit(
          session,
          inputId,
          "Search",
          "act",
          undefined,
          "high",
          1,
          undefined,
          true
        )
      ).rejects.toThrow(/chat_turn_capabilities_unavailable/);
      await expect(chat.inputReceipt(session, inputId)).rejects.toThrow(
        "input_unavailable"
      );
      expect(f.dispatch).not.toHaveBeenCalled();
      // The rejected send never took ownership of the input identity.
      await chat.submit(
        session,
        inputId,
        "Search",
        "act",
        undefined,
        "high",
        1
      );
      await vi.waitFor(
        async () =>
          expect((await chat.inputReceipt(session, inputId)).disposition).toBe(
            "completed"
          ),
        { timeout: 5000 }
      );
      expect(f.getModels).toHaveBeenCalledTimes(1);
      expect(f.dispatch).toHaveBeenCalledTimes(1);
      const body = JSON.parse(f.dispatch.mock.calls[0][0].toString());
      expect(body).not.toHaveProperty("service_tier");
      expect(
        body.tools.every((tool: { type: string }) => tool.type === "function")
      ).toBe(true);
    } finally {
      await f.close();
    }
  },
  30000
);

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "keeps selected Fast with a retired TOML flag and applies Web search policy separately",
  async () => {
    const f = await subscriptionDesktop();
    try {
      await f.setSearchPolicy(undefined, false);
      const choice = (await f.agent.welcomeProfiles()).choices.find(
        (p) =>
          p.connection === "ChatGPT Subscription" && p.model === "GPT-6.2 Sol"
      )!;
      await f.agent.selectProfile(
        f.workspace.id,
        { kind: "new", id: choice.id },
        () => {}
      );
      const chat = f.agent.current(f.workspace.id, choice.id)!.chat;
      if (!chat.createSelected) throw new Error("missing chat selection");
      const session = await chat.createSelected({
        sessionId: randomUUID(),
        requestId: randomUUID(),
        selection: {
          connectionId: choice.id,
          model: "openai/gpt-6.2-sol",
          effort: "medium",
          speed: "fast",
        },
      });
      const send = async (search?: true) => {
        const id = randomUUID();
        await chat.submit(
          session,
          id,
          "Summarize",
          "act",
          undefined,
          "medium",
          1,
          undefined,
          search
        );
        await vi.waitFor(
          async () =>
            expect((await chat.inputReceipt(session, id)).disposition).toBe(
              "completed"
            ),
          { timeout: 5000 }
        );
        return JSON.parse(f.dispatch.mock.calls.at(-1)![0].toString());
      };
      const searchDenied =
        /chat_turn_options_unsupported|chat_web_search_unavailable/;
      let body = await send(true);
      expect(body.service_tier).toBe("priority");
      expect(body.tools).toContainEqual({
        type: "web_search",
        external_web_access: true,
      });
      await f.setSearchPolicy("automatic", false);
      body = await send(true);
      expect(body.service_tier).toBe("priority");
      expect(body.tools).toContainEqual({
        type: "web_search",
        external_web_access: true,
      });
      body = await send();
      expect(body.tools).not.toContainEqual(
        expect.objectContaining({ type: "web_search" })
      );
      for (const policy of ["on_demand", "cached", "indexed", "disabled"]) {
        await f.setSearchPolicy(policy, false);
        await expect(send(true)).rejects.toThrow(searchDenied);
      }
      body = await send();
      expect(body.service_tier).toBe("priority");
      expect(
        body.tools.every((t: { type: string }) => t.type === "function")
      ).toBe(true);
      expect(f.dispatch).toHaveBeenCalledTimes(4);
    } finally {
      await f.close();
    }
  },
  30000
);

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "runs the exact selected subscription model and reopens its saved chat after token rotation and Desktop restart",
  async () => {
    const fixture = await subscriptionDesktop();
    try {
      const choice = (await fixture.agent.welcomeProfiles()).choices.find(
        ({ model }) => model === "GPT-5.6 Terra"
      )!;
      expect(CHATGPT_SUBSCRIPTION_CONFIG.default_model_id).not.toBe(
        "openai/gpt-5.6-terra"
      );
      await fixture.agent.selectProfile(
        fixture.workspace.id,
        { kind: "new", id: choice.id },
        () => {}
      );
      const chat = fixture.agent.current(fixture.workspace.id, choice.id)!.chat;
      expect(chat.acceptsPng).toBe(true);
      expect(chat.acceptsEffort).toBe(true);
      expect(chat.acceptsGoalEffort).toBe(true);
      const session = await chat.create();
      await chat.submit(
        session,
        "first-subscription-input",
        "Use the selected model.",
        undefined,
        undefined,
        "high"
      );
      await vi.waitFor(
        async () =>
          expect(await chat.observe(session)).toMatchObject({
            latest: { status: "succeeded" },
          }),
        { timeout: 5000 }
      );
      expect(fixture.dispatch).toHaveBeenCalledTimes(1);
      const request = JSON.parse(fixture.dispatch.mock.calls[0][0].toString());
      expect(request).toMatchObject({
        model: "gpt-5.6-terra",
        stream: true,
        store: false,
        instructions: expect.any(String),
        reasoning: { effort: "high" },
        include: ["reasoning.encrypted_content"],
      });
      expect(request).not.toHaveProperty("max_output_tokens");
      expect(request).not.toHaveProperty("context_management");
      expect(request.tools.length).toBeGreaterThan(0);
      expect(
        request.tools.every(({ type }: { type: string }) => type === "function")
      ).toBe(true);
      expect(request.input).toContainEqual(
        expect.objectContaining({ role: "user" })
      );
      expect(
        request.input.some(({ role }: { role?: string }) => role === "system")
      ).toBe(false);
      expect(fixture.prepare.mock.calls[0][0]).toBe(CHATGPT_RESPONSES_URL);
      expect(Object.fromEntries(fixture.prepare.mock.calls[0][1])).toEqual({
        accept: "text/event-stream",
        "content-type": "application/json",
        authorization: "Bearer subscription-fixture-access",
        "chatgpt-account-id": "subscription-fixture-account",
        "openai-beta": "responses=experimental",
        originator: "grida",
      });
      await fixture.seed({ access: "subscription-rotated-access" });
      expect((await fixture.agent.welcomeProfiles()).choices).toContainEqual(
        choice
      );
      await chat.submit(
        session,
        "rotated-subscription-input",
        "Continue with the rotated token."
      );
      await vi.waitFor(
        async () => {
          expect(
            await chat.inputReceipt(session, "rotated-subscription-input")
          ).toMatchObject({
            disposition: "completed",
          });
          expect(await chat.observe(session)).toMatchObject({
            latest: { status: "succeeded" },
          });
        },
        { timeout: 5000 }
      );
      expect(fixture.prepare.mock.calls[1][1].get("authorization")).toBe(
        "Bearer subscription-rotated-access"
      );
      await fixture.reopen();
      expect(
        (await fixture.agent.profiles(fixture.workspace.id)).saved
      ).toContainEqual({
        ...choice,
        available: true,
      });
      await fixture.agent.selectProfile(
        fixture.workspace.id,
        { kind: "saved", id: choice.id },
        () => {}
      );
      const restored = fixture.agent.current(
        fixture.workspace.id,
        choice.id
      )!.chat;
      const reopened = await restored.load(session.id);
      expect(
        (await restored.transcript(reopened)).map(({ text }) => text)
      ).toContain("Subscription fixture reply.");
      expect(fixture.dispatch).toHaveBeenCalledTimes(2);
      await restored.submit(
        reopened,
        "reopened-subscription-input",
        "Continue the saved chat."
      );
      await vi.waitFor(
        async () => {
          expect(
            await restored.inputReceipt(reopened, "reopened-subscription-input")
          ).toMatchObject({
            disposition: "completed",
          });
          expect(await restored.observe(reopened)).toMatchObject({
            latest: { status: "succeeded" },
          });
        },
        { timeout: 5000 }
      );
      expect(fixture.dispatch).toHaveBeenCalledTimes(3);
      for (const [body] of fixture.dispatch.mock.calls)
        expect(JSON.parse(body.toString()).model).toBe("gpt-5.6-terra");
      const followup = JSON.parse(fixture.dispatch.mock.calls[2][0].toString());
      expect(JSON.stringify(followup.input)).toContain(
        "Use the selected model."
      );
      expect(JSON.stringify(followup.input)).toContain(
        "Subscription fixture reply."
      );
      expect(fixture.accountHttp).not.toHaveBeenCalled();
      expect(sidecar.nativeAgentGatewayConnection).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  },
  30_000
);

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "recognizes exact historical receipts in Home and workspace without account proof",
  async () => {
    const f = await subscriptionDesktop();
    try {
      const offered = subscriptionOffer(await f.agent.welcomeProfiles());
      const model = offered.subscriptionModelId!;
      const scope = await f.scope();
      const exact = NativeChatProfiles.subscriptionBinding(scope, model);
      const { stateDir } = await f.agent.catalogLocation(f.workspace.id);
      await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
      const receipt = {
        id: exact,
        providerId: CHATGPT_PROVIDER_ID,
        modelId: model,
        connection: offered.connection,
        model: offered.model,
      };
      await NativeChatProfiles.remember(stateDir, receipt, () => {});
      await f.agent.chatgptOAuth!.signOut();
      for (const workspaceId of [undefined, f.workspace.id]) {
        expect(
          await f.agent.normalizeSubscriptionChoice(workspaceId, {
            connectionId: exact,
            model,
          })
        ).toEqual({ connectionId: offered.id, model });
        expect(
          await f.agent.normalizeSubscriptionChoice(workspaceId, {
            connectionId: "e".repeat(64),
            model,
          })
        ).toBeNull();
      }
      expect(
        await f.agent.welcomeSavedSubscriptionChoice({
          connectionId: exact,
          model,
        })
      ).toMatchObject({
        id: exact,
        subscriptionPreferenceId: offered.id,
        available: false,
        subscriptionIssue: "disconnected",
      });
      expect(await NativeChatProfiles.read(stateDir)).toEqual([receipt]);
      expect(await f.agent.isSavedSubscription(f.workspace.id, exact)).toBe(
        true
      );
      expect(
        await f.agent.isSavedSubscription(f.workspace.id, offered.id)
      ).toBe(false);
      expect(await f.reconnect(subscriptionExchange())).toMatchObject({
        ready: true,
      });
      const catalogue = await f.agent.profiles(f.workspace.id);
      expect(catalogue.saved).toContainEqual(
        expect.objectContaining({ id: offered.id, available: true })
      );
      expect(catalogue.saved).not.toContainEqual(
        expect.objectContaining({ id: exact })
      );
      await expect(
        f.agent.selectProfile(
          f.workspace.id,
          { kind: "saved", id: exact },
          () => {}
        )
      ).rejects.toThrow("native_chat_profile_changed");
      await f.agent.selectProfile(
        f.workspace.id,
        { kind: "saved", id: offered.id },
        () => {}
      );
      expect(f.dispatch).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  },
  20_000
);

it("keeps a saved choice unavailable when its model is withdrawn and recovers it after discovery refresh", async () => {
  const f = await subscriptionDesktop();
  try {
    expect(await f.reconnect(subscriptionExchange())).toMatchObject({
      ready: true,
    });
    const oldOffer = subscriptionOffer(await f.agent.welcomeProfiles());
    const { stateDir } = await f.agent.catalogLocation(f.workspace.id);
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
    await NativeChatProfiles.remember(
      stateDir,
      {
        ...oldOffer,
        providerId: CHATGPT_PROVIDER_ID,
        modelId: oldOffer.subscriptionModelId!,
      },
      () => {}
    );
    f.getModels.mockResolvedValueOnce(
      Response.json({ models: [{ slug: "gpt-5.6-terra", visibility: "list" }] })
    );
    expect(await f.reconnect(subscriptionExchange())).toMatchObject({
      ready: true,
    });
    const withdrawn = await f.agent.profiles(f.workspace.id);
    expect(withdrawn.choices).not.toContainEqual(
      expect.objectContaining({ model: oldOffer.model })
    );
    expect(withdrawn.saved).toContainEqual(
      expect.objectContaining({
        id: oldOffer.id,
        available: false,
        subscriptionIssue: "modelNotOffered",
      })
    );
    f.publish({
      ...bundledModelCatalogue(),
      version: "2.20990102.0",
      codexClientVersion: "7.1.0",
    });
    const refreshed = await f.agent.profiles(f.workspace.id);
    expect(subscriptionOffer(refreshed).id).toBe(oldOffer.id);
    expect(refreshed.saved).toContainEqual(
      expect.objectContaining({
        id: oldOffer.id,
        available: true,
      })
    );
    expect(f.dispatch).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "keeps the model through account replacement, sends from the composer, and delivers to cold and live forks",
  async () => {
    const f = await subscriptionDesktop();
    let cli: NativeChatCli | undefined;
    try {
      const originalCredential = subscriptionExchange();
      expect(await f.reconnect(originalCredential)).toMatchObject({
        ready: true,
      });
      const oldOffer = subscriptionOffer(await f.agent.welcomeProfiles());
      let selections = await f.selections();
      let route!: NativeChatRoutes.Local;
      const startCli = async () => {
        const { createDesktopChatCatalog } =
          await import("./native-desktop-chat-catalog");
        const { live } = createDesktopChatCatalog(f.agent, resources!)!;
        const directory = f.agent.catalogRegistryDirectory;
        const routeErrors: string[] = [];
        route = f.agent.bindChatRoutes(live, selections, () => true);
        cli = await NativeChatCli.start(directory, (request, signal) =>
          route(request, signal).catch((error: Error) => {
            routeErrors.push(error.stack ?? error.message);
            throw error;
          })
        );
        return (
          request: Parameters<typeof sendFixtureCli>[2],
          receiptOnly = false
        ) =>
          sendFixtureCli(
            path.join(directory, "cli.sock"),
            f.workspace.root,
            request,
            receiptOnly
          ).catch((error: Error) => {
            throw new Error(`${error.message} ${routeErrors.join(", ")}`, {
              cause: error,
            });
          });
      };
      let cliSend = await startCli();
      const { ipc, event, home } = f.composer(selections);
      await expect(
        ipc.startWorkspaceChat(event, { kind: "new", id: oldOffer.id })
      ).resolves.toMatchObject({ readiness: "native-ready" });
      const draftId = randomUUID();
      const draft = await ipc.selection(event, { draftId });
      await ipc.updateSelection(
        event,
        { draftId },
        draft.revision,
        randomUUID(),
        {
          profileId: oldOffer.id,
          effort: "high",
          speed: "fast",
        }
      );
      const attachment = await ipc.createFromDraft(event, draftId, true);
      const target = { sessionId: attachment.sessionId };
      const oldSelection = await ipc.selection(event, target);
      const send = async (
        id: string,
        inputId: string,
        message: string,
        revision: number
      ) => {
        await ipc.submit(
          event,
          id,
          inputId,
          message,
          "act",
          "high",
          undefined,
          revision
        );
        return vi.waitFor(
          async () => {
            const receipt = await ipc.inputReceipt(event, id, inputId);
            expect(receipt.disposition).toBe("completed");
            return receipt;
          },
          { timeout: 5000 }
        );
      };
      const originalInput = randomUUID();
      const history = "Remember the original subscription history.";
      const privateContinuation = "private-subscription-reasoning-fixture";
      f.dispatch.mockResolvedValueOnce(
        subscriptionResponse(
          "Subscription fixture reply.",
          "fixture-message",
          privateContinuation
        )
      );
      const originalReceipt = await send(
        attachment.attachmentId,
        originalInput,
        history,
        oldSelection.revision
      );
      const fork = async () => {
        const result = await ipc.runCommand(
          event,
          attachment.attachmentId,
          "fork",
          randomUUID()
        );
        if (result.command !== "fork")
          throw new Error("fixture could not fork chat");
        return result.sessionId;
      };
      const coldFork = await fork();
      const liveFork = await fork();
      const coldTarget = { sessionId: coldFork };
      const inherited = await ipc.selection(event, coldTarget);
      expect(inherited.selection?.speed).toBeUndefined();
      await ipc.updateSelection(
        event,
        coldTarget,
        inherited.revision,
        randomUUID(),
        {
          profileId: oldOffer.id,
          effort: "high",
          speed: "fast",
        }
      );
      const coldMessage = {
        sessionId: coldFork,
        requestId: randomUUID(),
        message: "A CLI message on the original route.",
      };
      const originalDelivery = await cliSend(coldMessage);
      const waitForDelivery = (sessionId: string, inputId: string) =>
        vi.waitFor(
          async () => {
            const chat = f.agent.currentForWindow(f.workspace.id)!.chat;
            const session = await chat.load(sessionId);
            expect(
              (await chat.inputReceipt(session, inputId)).disposition
            ).toBe("completed");
          },
          { timeout: 5000 }
        );
      await waitForDelivery(coldFork, originalDelivery.inputId);
      // Leave one fork in the historical format so its first fresh cold
      // delivery has to upgrade the selection without a composer opening it.
      const legacyModel = oldOffer.subscriptionModelId!;
      const legacyId = NativeChatProfiles.subscriptionBinding(
        await f.scope(),
        legacyModel
      );
      const { stateDir } = await f.agent.catalogLocation(f.workspace.id);
      await NativeChatProfiles.remember(
        stateDir,
        {
          id: legacyId,
          providerId: CHATGPT_PROVIDER_ID,
          modelId: legacyModel,
          connection: oldOffer.connection,
          model: oldOffer.model,
        },
        () => {}
      );
      const legacyHead = (await f.agent.selectionRequest(
        f.workspace.id,
        coldFork,
        "inspect"
      )) as NativeChatSelections.Snapshot;
      await f.agent.selectionRequest(f.workspace.id, coldFork, "update", {
        operationId: randomUUID(),
        expectedRevision: legacyHead.revision,
        selection: { ...legacyHead.selection, connectionId: legacyId },
      });
      const cwd = f.workspace.root;
      const signal = new AbortController().signal;
      const deferDelivery = async (message: string) => {
        const request = {
          kind: "deliver" as const,
          cwd,
          mutation: {
            cwd,
            requestId: randomUUID(),
            write: { action: "create" as const, message },
          },
        };
        const attachmentFailure = vi
          .spyOn(f.agent.currentForWindow(f.workspace.id)!.chat, "load")
          .mockRejectedValueOnce(
            new Error("fixture delivery attachment closed")
          );
        try {
          const interrupted = (await route(request, signal)).result;
          expect(interrupted).toMatchObject({
            status: "failed",
            settings: "applied",
            error: "chat_attachment_unavailable",
            threadId: expect.any(String),
          });
          return { request, threadId: interrupted.threadId as string };
        } finally {
          attachmentFailure.mockRestore();
        }
      };
      const { request: preparedRequest, threadId: preparedId } =
        await deferDelivery("Do not reroute this prepared request.");

      const stagedTarget = { draftId: randomUUID() };
      const staged = await ipc.selection(event, stagedTarget);
      await ipc.updateSelection(
        event,
        stagedTarget,
        staged.revision,
        randomUUID(),
        {
          profileId: oldOffer.id,
          effort: "high",
          speed: "fast",
        }
      );

      const oldDefault = selections.readDefaults();
      expect(oldDefault).toMatchObject({
        connectionId: oldOffer.id,
        effort: "high",
      });
      const renewedCredential = subscriptionExchange(
        "second-fixture-person",
        "second-fixture-workspace"
      );
      expect(await f.reconnect(renewedCredential)).toMatchObject({
        ready: true,
      });
      const current = subscriptionOffer(await f.agent.welcomeProfiles());
      expect(current.id).toBe(oldOffer.id);
      expect(await ipc.profiles(event)).toMatchObject({
        saved: expect.arrayContaining([
          expect.objectContaining({
            id: oldOffer.id,
            available: true,
          }),
        ]),
      });
      const saved = await ipc.selection(event, target);
      expect(saved).toMatchObject({
        available: true,
        revision: oldSelection.revision,
        selection: {
          profileId: current.id,
          modelId: oldOffer.subscriptionModelId,
          effort: "high",
          speed: "fast",
        },
      });
      expect(await ipc.welcomeProfiles(home)).toMatchObject({
        newChatDefault: expect.objectContaining({
          profileId: current.id,
          effort: "high",
        }),
      });
      expect(selections.readDefaults()).toEqual(oldDefault);
      expect(
        await f.agent.selectionRequest(
          f.workspace.id,
          target.sessionId,
          "inspect"
        )
      ).toMatchObject({
        revision: oldSelection.revision,
        selection: { connectionId: oldOffer.id },
      });
      expect(f.dispatch).toHaveBeenCalledTimes(2);
      await expect(
        ipc.submit(
          event,
          attachment.attachmentId,
          randomUUID(),
          "Stale attachment",
          "act",
          "high",
          undefined,
          saved.revision
        )
      ).rejects.toThrow(/native_chat_(scope_changed|attachment_unavailable)/);

      await expect(
        ipc.startWorkspaceChat(event, { kind: "new", id: current.id })
      ).resolves.toMatchObject({ readiness: "native-ready" });
      const restored = await ipc.load(event, target.sessionId);
      expect(await ipc.transcript(event, restored.attachmentId)).toEqual(
        expect.arrayContaining([expect.objectContaining({ text: history })])
      );
      expect(
        await ipc.inputReceipt(event, restored.attachmentId, originalInput)
      ).toEqual(originalReceipt);
      expect(f.dispatch).toHaveBeenCalledTimes(2);
      const draftText = "Continue with the preserved composer draft.";
      await send(
        restored.attachmentId,
        randomUUID(),
        draftText,
        saved.revision
      );
      expect(
        await f.agent.selectionRequest(
          f.workspace.id,
          target.sessionId,
          "inspect"
        )
      ).toMatchObject({
        revision: saved.revision,
        selection: { connectionId: current.id, effort: "high", speed: "fast" },
      });
      expect(selections.readDefaults()).toEqual(oldDefault);
      const request = JSON.parse(f.dispatch.mock.calls[2][0].toString());
      expect(request).toMatchObject({
        model: "gpt-6.2-sol",
        reasoning: { effort: "high" },
        service_tier: "priority",
      });
      expect(JSON.stringify(request.input)).toContain(history);
      expect(JSON.stringify(request.input)).toContain(draftText);
      expect(JSON.stringify(request.input)).not.toContain(privateContinuation);

      const stagedSelection = await ipc.selection(event, stagedTarget);
      expect(stagedSelection).toMatchObject({
        available: true,
        selection: { profileId: current.id, effort: "high", speed: "fast" },
      });
      const promoted = await ipc.createFromDraft(
        event,
        stagedTarget.draftId,
        true
      );
      const promotedSelection = await ipc.selection(event, {
        sessionId: promoted.sessionId,
      });
      const stagedText = "Submit this staged draft for the first time.";
      await send(
        promoted.attachmentId,
        promoted.firstInputId,
        stagedText,
        promotedSelection.revision
      );
      const firstMessage = JSON.parse(f.dispatch.mock.calls[3][0].toString());
      expect(firstMessage).toMatchObject({
        model: "gpt-6.2-sol",
        reasoning: { effort: "high" },
        service_tier: "priority",
      });
      expect(JSON.stringify(firstMessage.input)).toContain(stagedText);

      const retry = (await route(preparedRequest, signal)).result;
      expect(retry).toMatchObject({
        status: "failed",
        threadId: preparedId,
        settings: "applied",
      });
      expect(
        await f.agent.selectionRequest(f.workspace.id, preparedId, "inspect")
      ).toMatchObject({ selection: { connectionId: oldOffer.id } });
      expect(f.dispatch).toHaveBeenCalledTimes(4);

      await cli!.close();
      cli = undefined;
      await f.reopen();
      selections = await f.selections();
      cliSend = await startCli();
      expect(f.agent.currentForWindow(f.workspace.id)).toBeNull();
      const unresolved = (
        await route({ ...preparedRequest, kind: "receipt" }, signal)
      ).result;
      expect(unresolved).toMatchObject({
        threadId: preparedId,
        status: "unconfirmed",
        settings: "applied",
      });
      await expect(route(preparedRequest, signal)).rejects.toThrow(
        "chat_scope_unavailable"
      );
      expect(await cliSend(coldMessage, true)).toEqual(originalDelivery);
      expect(f.agent.currentForWindow(f.workspace.id)).toBeNull();
      expect(f.dispatch).toHaveBeenCalledTimes(4);
      expect(
        await f.agent.selectionRequest(f.workspace.id, coldFork, "inspect")
      ).toMatchObject({
        revision: legacyHead.revision + 1,
        selection: { connectionId: legacyId },
      });
      for (const [sessionId, speed] of [
        [coldFork, "fast"],
        [liveFork, undefined],
      ] as const) {
        const message = {
          sessionId,
          requestId: randomUUID(),
          message: `Continue the saved fork ${sessionId}.`,
        };
        const delivered = await cliSend(message);
        await waitForDelivery(sessionId, delivered.inputId);
        expect(await cliSend(message, true)).toEqual(delivered);
        const renewed = await f.agent.selectionRequest(
          f.workspace.id,
          sessionId,
          "inspect"
        );
        expect(renewed).toMatchObject({
          selection: {
            connectionId: current.id,
            effort: "high",
          },
        });
        expect(
          (renewed as NativeChatSelections.Snapshot).selection?.speed
        ).toBe(speed);
      }
      expect(f.dispatch).toHaveBeenCalledTimes(6);
      expect(
        f.prepare.mock.calls
          .filter(([url]) => url === CHATGPT_RESPONSES_URL)
          .map(([, headers]) => headers.get("authorization"))
      ).toEqual([
        ...Array(2).fill(`Bearer ${originalCredential.access_token}`),
        ...Array(4).fill(`Bearer ${renewedCredential.access_token}`),
      ]);
      for (const [body] of f.dispatch.mock.calls.slice(-2)) {
        const forkRequest = JSON.parse(body.toString());
        expect(forkRequest).toMatchObject({
          model: "gpt-6.2-sol",
          reasoning: { effort: "high" },
        });
        expect(JSON.stringify(forkRequest.input)).toContain(history);
      }
      expect(
        f.dispatch.mock.calls
          .slice(-2)
          .map(([body]) => JSON.parse(body.toString()).service_tier)
      ).toEqual(["priority", undefined]);
      const exact = await deferDelivery(
        "Resume this prepared delivery on its original sign-in."
      );
      await cli!.close();
      cli = undefined;
      await f.reopen();
      selections = await f.selections();
      await startCli();
      expect(f.agent.currentForWindow(f.workspace.id)).toBeNull();
      const completed = (await route(exact.request, signal)).result;
      expect(completed).toMatchObject({
        status: "accepted",
        threadId: exact.threadId,
        settings: "applied",
        inputId: expect.any(String),
      });
      await waitForDelivery(exact.threadId, completed.inputId as string);
      expect(f.dispatch).toHaveBeenCalledTimes(7);
      expect(f.prepare.mock.calls.at(-1)?.[1].get("authorization")).toBe(
        `Bearer ${renewedCredential.access_token}`
      );
      expect(f.accountHttp).not.toHaveBeenCalled();
    } finally {
      await cli?.close();
      await f.close();
    }
  },
  35_000
);

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "fences a running Goal and queued input to their accepted credential after reconnect",
  async () => {
    const f = await subscriptionDesktop();
    const held = Promise.withResolvers<Response>();
    try {
      const original = subscriptionExchange();
      expect(await f.reconnect(original)).toMatchObject({ ready: true });
      const prior = subscriptionOffer(await f.agent.welcomeProfiles());
      await f.agent.selectProfile(
        f.workspace.id,
        { kind: "new", id: prior.id },
        () => {}
      );
      const active = f.agent.current(f.workspace.id, prior.id)!.chat;
      const selected = {
        connectionId: prior.id,
        model: prior.subscriptionModelId!,
        effort: "high" as const,
      };
      const session = await active.createSelected!({
        sessionId: randomUUID(),
        requestId: randomUUID(),
        selection: selected,
      });
      f.dispatch.mockReturnValueOnce(held.promise);
      const goalId = randomUUID();
      const queuedId = randomUUID();
      const goal = await active.startGoal(session, goalId, {
        objective: "Keep the accepted Goal with its original connection.",
        criteria: ["Collect evidence"],
        allowance: { workTurns: 2, inferenceSteps: 7 },
        automatic: true,
        effort: "high",
        selectionRevision: 1,
      });
      await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledTimes(1), {
        timeout: 5000,
      });
      const queued = await active.enqueue(
        session,
        queuedId,
        "Keep the queued input with its original connection.",
        "act",
        undefined,
        "high",
        1
      );
      expect(queued.disposition).toBe("queued");
      const running = await active.observe(session);
      const claimed = await active.inputReceipt(session, goal.inputId);
      expect(running.current).toMatchObject({
        disposition: "running",
        turnId: claimed.turnId,
      });
      await active.pause(session, running, randomUUID());
      const paused = await vi.waitFor(
        async () => {
          const state = await active.observe(session);
          expect(state.current).toMatchObject({
            disposition: "suspended",
            paused: true,
          });
          return state;
        },
        { timeout: 5000 }
      );
      held.resolve(subscriptionResponse("Stale answer", "stale-goal-answer"));

      expect(await f.reconnect(subscriptionExchange())).toMatchObject({
        ready: true,
      });
      const current = subscriptionOffer(await f.agent.welcomeProfiles());
      expect(current.id).toBe(prior.id);
      await f.agent.selectProfile(
        f.workspace.id,
        { kind: "new", id: current.id },
        () => {}
      );
      const reopened = f.agent.current(f.workspace.id, current.id)!.chat;
      const previous = await reopened.load(session.id);
      const before = await reopened.observe(previous);
      expect(before.current).toMatchObject({
        disposition: "suspended",
        turnId: paused.current!.turnId,
      });
      expect(await reopened.inputReceipt(previous, queuedId)).toMatchObject({
        disposition: "queued",
        inputPosition: queued.inputPosition,
      });
      await expect(
        reopened.resume(previous, before, randomUUID())
      ).rejects.toThrow("chat_selection_route_unavailable");
      const after = await reopened.observe(previous);
      expect(after.current).toEqual(before.current);
      expect(after.queuedInputs).toBe(1);
      expect(f.dispatch).toHaveBeenCalledTimes(1);
      expect(
        f.prepare.mock.calls
          .find(([url]) => url === CHATGPT_RESPONSES_URL)?.[1]
          .get("authorization")
      ).toBe(`Bearer ${original.access_token}`);
    } finally {
      held.resolve(subscriptionResponse("Stale answer", "stale-goal-answer"));
      await f.close();
    }
  },
  25_000
);

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "sends a pre-0.18 Sol Medium chat through a different current sign-in",
  async () => {
    const f = await subscriptionDesktop();
    try {
      const original = subscriptionExchange();
      const replacement = subscriptionExchange(
        "other-synthetic-person",
        "other-synthetic-workspace"
      );
      await f.seed({
        access: original.access_token,
        accountId: fixtureAccount,
      });
      const model = "openai/gpt-6.2-sol";
      const scope = (await f.scope())!;
      const exact = NativeChatProfiles.subscriptionBinding(scope, model);
      const choice = subscriptionOffer(await f.agent.welcomeProfiles());
      await f.agent.selectProfile(
        f.workspace.id,
        { kind: "new", id: choice.id },
        () => {}
      );
      const { stateDir } = await f.agent.catalogLocation(f.workspace.id);
      await NativeChatProfiles.remember(
        stateDir,
        {
          id: exact,
          providerId: CHATGPT_PROVIDER_ID,
          modelId: model,
          connection: "ChatGPT Subscription",
          model: "GPT-6.2 Sol",
        },
        () => {}
      );
      const worker = f.agent.current(f.workspace.id, choice.id)!.chat;
      const session = await worker.createSelected!({
        sessionId: randomUUID(),
        requestId: randomUUID(),
        selection: {
          connectionId: exact,
          model,
          effort: "medium",
          speed: "fast",
        },
      });
      const history = "Keep the old Sol chat history.";
      const privateReasoning = "old-sign-in-private-reasoning";
      f.dispatch.mockResolvedValueOnce(
        subscriptionResponse("First reply", "old-sol", privateReasoning)
      );
      const previousInput = randomUUID();
      await worker.submit(session, previousInput, history);
      const previousReceipt = await vi.waitFor(async () => {
        const receipt = await worker.inputReceipt(session, previousInput);
        expect(receipt.disposition).toBe("completed");
        return receipt;
      });
      await fs.rm(
        path.join(
          f.agent.catalogRegistryDirectory,
          "chat-subscription-preferences.json"
        ),
        { force: true }
      );
      // An external replacement predates Desktop's continuity bookkeeping.
      await f.seed({
        access: replacement.access_token,
        accountId: "other-synthetic-workspace",
        lineage: "externally-replaced-sign-in",
      });
      await f.reopen();
      await expect(
        fs.lstat(
          path.join(
            f.agent.catalogRegistryDirectory,
            "chat-subscription-preferences.json"
          )
        )
      ).rejects.toMatchObject({ code: "ENOENT" });
      const { ipc, event } = f.composer(await f.selections());
      const target = { sessionId: session.id };
      const selection = await ipc.selection(event, target);
      expect(selection).toMatchObject({
        available: true,
        selection: { modelId: model, effort: "medium", speed: "fast" },
      });
      expect(selection.selection?.profileId).not.toBe(exact);
      const catalog = await ipc.profiles(event);
      if (!catalog) throw new Error("Missing fixture model catalog");
      const sol = subscriptionOffer(catalog);
      expect(
        catalog.choices.filter((offer) => offer.subscriptionModelId === model)
      ).toEqual([sol]);
      await ipc.startWorkspaceChat(event, { kind: "new", id: sol.id });
      const attachment = await ipc.load(event, session.id);
      expect(
        await ipc.inputReceipt(event, attachment.attachmentId, previousInput)
      ).toEqual(previousReceipt);
      expect(f.dispatch).toHaveBeenCalledTimes(1);

      const draft = "Send the preserved composer draft once.";
      const input = randomUUID();
      await ipc.submit(
        event,
        attachment.attachmentId,
        input,
        draft,
        "act",
        "medium",
        undefined,
        selection.revision
      );
      await vi.waitFor(async () =>
        expect(
          (await ipc.inputReceipt(event, attachment.attachmentId, input))
            .disposition
        ).toBe("completed")
      );
      expect(f.dispatch).toHaveBeenCalledTimes(2);
      const request = JSON.parse(f.dispatch.mock.calls[1]![0].toString());
      expect(request).toMatchObject({
        model: "gpt-6.2-sol",
        reasoning: { effort: "medium" },
        service_tier: "priority",
      });
      expect(JSON.stringify(request.input)).toContain(history);
      expect(JSON.stringify(request.input)).toContain(draft);
      expect(JSON.stringify(request.input)).not.toContain(privateReasoning);
      expect(
        f.prepare.mock.calls
          .filter(([url]) => url === CHATGPT_RESPONSES_URL)
          .map(([, headers]) => [
            headers.get("authorization"),
            headers.get("chatgpt-account-id"),
          ])
      ).toEqual([
        [`Bearer ${original.access_token}`, fixtureAccount],
        [`Bearer ${replacement.access_token}`, "other-synthetic-workspace"],
      ]);
      await f.reopen();
      const reopened = f.composer(await f.selections());
      expect(await reopened.ipc.selection(reopened.event, target)).toEqual(
        selection
      );
      expect(f.dispatch).toHaveBeenCalledTimes(2);
    } finally {
      await f.close();
    }
  },
  30_000
);

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "withdraws a fresh composer send when sign-out wins during subscription discovery",
  async () => {
    const f = await subscriptionDesktop();
    const discovery = Promise.withResolvers<Response>();
    try {
      const choice = subscriptionOffer(await f.agent.welcomeProfiles());
      const { ipc, event } = f.composer(await f.selections());
      await ipc.startWorkspaceChat(event, { kind: "new", id: choice.id });
      const draftId = randomUUID();
      await ipc.selection(event, { draftId });
      const chat = await ipc.createFromDraft(event, draftId, true);
      const target = { sessionId: chat.sessionId };
      const selection = await ipc.selection(event, target);
      f.publish({
        ...bundledModelCatalogue(),
        version: "2.20990103.0",
        codexClientVersion: "7.2.0",
      });
      const started = Promise.withResolvers<void>();
      f.getModels.mockImplementationOnce(() => {
        started.resolve();
        return discovery.promise;
      });
      const submit = ipc.submit(
        event,
        chat.attachmentId,
        randomUUID(),
        "Do not send this after sign-out.",
        "act",
        "medium",
        undefined,
        selection.revision
      );
      const refusal = submit.then(
        () => null,
        (error: unknown) => error
      );
      await started.promise;
      const signingOut = f.agent.chatgptOAuth!.signOut();
      discovery.resolve(
        Response.json({ models: [{ slug: "gpt-6.2-sol", visibility: "list" }] })
      );
      await signingOut;
      expect(await refusal).toBeInstanceOf(Error);
      expect(await ipc.selection(event, target)).toEqual({
        ...selection,
        available: false,
      });
      expect(f.dispatch).not.toHaveBeenCalled();
    } finally {
      discovery.resolve(new Response(null, { status: 503 }));
      await f.close();
    }
  },
  20_000
);

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "keeps a single preference across changed or unverifiable sign-ins and withdraws work on sign-out",
  async () => {
    const fixture = await subscriptionDesktop();
    try {
      expect(await fixture.reconnect(subscriptionExchange())).toMatchObject({
        ready: true,
      });
      const original = (await fixture.agent.welcomeProfiles()).choices[0];
      await fixture.agent.selectProfile(
        fixture.workspace.id,
        { kind: "new", id: original.id },
        () => {}
      );
      const oldChat = fixture.agent.current(
        fixture.workspace.id,
        original.id
      )!.chat;
      const session = await oldChat.create();
      await oldChat.submit(
        session,
        "original-subscription-input",
        "Keep this chat with its account."
      );
      await vi.waitFor(
        async () =>
          expect(await oldChat.observe(session)).toMatchObject({
            latest: { status: "succeeded" },
          }),
        { timeout: 5000 }
      );
      for (const exchange of [
        subscriptionExchange(fixturePrincipal, "synthetic-other-workspace"),
        subscriptionExchange("synthetic-other-principal"),
        subscriptionExchange(null),
        subscriptionExchange(
          fixturePrincipal,
          fixtureAccount,
          "synthetic-other-principal"
        ),
      ]) {
        expect(await fixture.reconnect(exchange)).toMatchObject({
          ready: true,
        });
        const profiles = await fixture.agent.profiles(fixture.workspace.id);
        const currentOffer = profiles.choices.find(
          ({ subscriptionModelId }) =>
            subscriptionModelId === original.subscriptionModelId
        );
        expect(currentOffer?.id).toBeDefined();
        expect(currentOffer?.id).toBe(original.id);
        expect(profiles.saved).toContainEqual(
          expect.objectContaining({
            id: original.id,
            connection: original.connection,
            model: original.model,
            available: true,
          })
        );
        expect(fixture.dispatch).toHaveBeenCalledTimes(1);
      }

      const replacement = (await fixture.agent.welcomeProfiles()).choices[0];
      await fixture.agent.selectProfile(
        fixture.workspace.id,
        { kind: "new", id: replacement.id },
        () => {}
      );
      const current = fixture.agent.current(
        fixture.workspace.id,
        replacement.id
      )!.chat;
      const previous = await current.load(session.id);
      await current.submit(
        previous,
        "changed-account-input",
        "Continue with another account."
      );
      await vi.waitFor(async () =>
        expect(await current.observe(previous)).toMatchObject({
          current: null,
          latest: { status: "succeeded" },
        })
      );
      expect(fixture.dispatch).toHaveBeenCalledTimes(2);
      const continued = JSON.parse(
        fixture.dispatch.mock.calls[1][0].toString()
      );
      expect(JSON.stringify(continued.input)).toContain(
        "Keep this chat with its account."
      );
      await fixture.agent.chatgptOAuth!.signOut();
      expect(
        fixture.agent.current(fixture.workspace.id, replacement.id)
      ).toBeNull();
      await expect(current.create()).rejects.toThrow("native_chat_closed");
      expect((await fixture.agent.welcomeProfiles()).choices).toEqual([]);
      const signedOut = await fixture.agent.profiles(fixture.workspace.id);
      expect(signedOut.choices).toEqual([]);
      expect(signedOut.subscriptionIssue).toBe("disconnected");
      expect(signedOut).not.toHaveProperty("recommendedProfileId");
      expect(signedOut.saved.every(({ available }) => !available)).toBe(true);
      await expect(
        fixture.agent.selectProfile(
          fixture.workspace.id,
          { kind: "new", id: replacement.id },
          () => {}
        )
      ).rejects.toThrow("native_chat_profile_unavailable");
      await expect(
        fixture.agent.selectProfile(
          fixture.workspace.id,
          { kind: "saved", id: original.id },
          () => {}
        )
      ).rejects.toMatchObject({ code: "chatgpt_not_signed_in" });
      expect(fixture.dispatch).toHaveBeenCalledTimes(2);
      expect(fixture.accountHttp).not.toHaveBeenCalled();
      expect(sidecar.nativeAgentGatewayConnection).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  },
  30_000
);

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "runs an Ultra independent reviewer through the selected ordinary subscription without sharing parent context or adding a token cap",
  async () => {
    const fixture = await subscriptionDesktop();
    const parentText =
      "Parent-only project background: review the proposed structure.";
    const assignment =
      "Independently inspect the proposed structure for a missing assumption.";
    const finding =
      "The independent subscription reviewer found the missing assumption.";
    const reviewed =
      "The parent integrated the independent subscription finding.";
    const parentRequests: Record<string, unknown>[] = [];
    const childRequests: Record<string, unknown>[] = [];
    let responseSequence = 0;
    fixture.dispatch.mockImplementation(async (body) => {
      const request = JSON.parse(body.toString());
      const id = `ultra-subscription-${++responseSequence}`;
      const parent = request.tools?.some(
        ({ name }: { name: string }) => name === "collect_review"
      );
      if (!parent) {
        childRequests.push(request);
        return subscriptionResponse(finding, id);
      }
      parentRequests.push(request);
      if (parentRequests.length === 1)
        return subscriptionResponse(
          { name: "delegate_review", arguments: { instructions: assignment } },
          id
        );
      if (JSON.stringify(request.input).includes(finding))
        return subscriptionResponse(reviewed, id);
      if (parentRequests.length > 8)
        throw new Error(
          "fixture review was not collected within its allowance"
        );
      return subscriptionResponse(
        { name: "collect_review", arguments: {} },
        id
      );
    });
    try {
      const choice = (await fixture.agent.welcomeProfiles()).choices.find(
        ({ model }) => model === "GPT-5.6 Terra"
      )!;
      expect(choice).toMatchObject({ reasoning: true, ultra: true });
      await fixture.agent.selectProfile(
        fixture.workspace.id,
        { kind: "new", id: choice.id },
        () => {}
      );
      const chat = fixture.agent.current(fixture.workspace.id, choice.id)!.chat;
      expect(chat.acceptsEffort).toBe(true);
      expect(chat.acceptsGoalEffort).toBe(true);
      const session = await chat.create();
      await chat.submit(
        session,
        "ultra-subscription-review",
        parentText,
        "act",
        undefined,
        "ultra"
      );
      await vi.waitFor(
        async () => {
          expect(
            await chat.inputReceipt(session, "ultra-subscription-review")
          ).toMatchObject({
            disposition: "completed",
          });
          expect(await chat.observe(session)).toMatchObject({
            latest: { status: "succeeded" },
          });
        },
        { timeout: 10_000 }
      );
      expect(childRequests).toHaveLength(1);
      expect(parentRequests.length).toBeGreaterThanOrEqual(3);
      expect(parentRequests[0]).toMatchObject({
        reasoning: { effort: "xhigh" },
      });
      expect(JSON.stringify(childRequests[0].input)).toContain(assignment);
      expect(JSON.stringify(childRequests[0])).not.toContain(parentText);
      expect(JSON.stringify(childRequests[0])).not.toContain(
        "Ultra effort is active"
      );
      expect(JSON.stringify(parentRequests.at(-1)!.input)).toContain(finding);
      expect(
        (await chat.transcript(session)).map(({ text }) => text)
      ).toContain(reviewed);
      for (const [body] of fixture.dispatch.mock.calls) {
        const request = JSON.parse(body.toString());
        expect(request).toMatchObject({
          model: "gpt-5.6-terra",
          stream: true,
          store: false,
          instructions: expect.any(String),
          include: ["reasoning.encrypted_content"],
        });
        expect(request).not.toHaveProperty("max_output_tokens");
        expect(request).not.toHaveProperty("context_management");
      }
      expect(fixture.prepare.mock.calls).toHaveLength(
        fixture.dispatch.mock.calls.length
      );
      for (const [target, headers] of fixture.prepare.mock.calls) {
        expect(target).toBe(CHATGPT_RESPONSES_URL);
        expect(headers.get("authorization")).toBe(
          "Bearer subscription-fixture-access"
        );
        expect(headers.get("chatgpt-account-id")).toBe(
          "subscription-fixture-account"
        );
        expect(headers.get("originator")).toBe("grida");
      }
      expect(fixture.accountHttp).not.toHaveBeenCalled();
      expect(sidecar.nativeAgentGatewayConnection).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  },
  30_000
);

async function subscriptionDesktop() {
  const base = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "gcs-")
  );
  const source = {
    userDataPath: path.join(base, "agent"),
    desktopUserDataPath: path.join(base, "browser"),
    providerHome: path.join(base, "providers"),
    mediaRoot: path.join(base, "media"),
  };
  const root = path.join(base, "workspace");
  await Promise.all(
    [root, ...Object.values(source)].map((directory) =>
      fs.mkdir(directory, { mode: 0o700 })
    )
  );
  const auth = new AuthStore(source.userDataPath);
  const seed = (
    overrides: {
      access?: string;
      accountId?: string;
      lineage?: string;
      expires?: number;
    } = {}
  ) =>
    auth.set("chatgpt", {
      type: "oauth",
      access: overrides.access ?? "subscription-fixture-access",
      refresh: "subscription-fixture-refresh",
      account_id: overrides.accountId ?? "subscription-fixture-account",
      expires: overrides.expires ?? Math.floor(Date.now() / 1000) + 3600,
      metadata: {
        credential_id: overrides.lineage ?? "subscription-fixture-lineage",
      },
    });
  await seed();
  const dispatch = vi.fn<
    (body: Buffer, signal: AbortSignal) => Promise<Response>
  >(async () =>
    subscriptionResponse("Subscription fixture reply.", "fixture-message")
  );
  const prepare = vi.fn<NativeProviderNetwork["prepare"]>((target) =>
    target === CHATGPT_RESPONSES_URL ? dispatch : null
  );
  const getModels = vi.fn<
    NonNullable<NativeProviderNetwork["getSubscriptionModels"]>
  >(async () =>
    Response.json({
      models: [
        {
          slug: "gpt-6.2-sol",
          visibility: "list",
          use_responses_lite: true,
          service_tiers: [{ id: "priority" }, { id: "ultrafast" }],
        },
        { slug: "gpt-5.6-terra", visibility: "list" },
        { slug: "gpt-6-luna", visibility: "list" },
        { slug: "gpt-6.2-astra", visibility: "hide" },
        { slug: "uncatalogued-selector", visibility: "list" },
      ],
    })
  );
  const browser = vi.fn<(url: string) => Promise<void>>();
  const accountHttp = vi.fn<typeof fetch>(async () => {
    throw new Error("fixture forbids account network requests");
  });
  sidecar.selectNativeChat.mockReturnValue({
    ...source,
    configHome: source.providerHome,
  });
  sidecar.nativeAgentSubscriptionSettings.mockResolvedValue({
    userDataPath: source.userDataPath,
    network: { prepare, getSubscriptionModels: getModels },
  });
  sidecar.listProviderEndpoints.mockResolvedValue([]);
  sidecar.nativeBuiltInByok.mockRejectedValue(new Error("fixture key absent"));
  sidecar.nativeConfiguredEndpoint.mockRejectedValue(
    new Error("fixture endpoint absent")
  );
  sidecar.nativeAgentGatewayConnection.mockRejectedValue(
    new Error("fixture Gateway unavailable")
  );
  const workspaces = new NativeWorkspaceCatalog({
    browserData: source.desktopUserDataPath,
    projectsRoot: path.join(base, "projects"),
    protectedPaths: [source.userDataPath, source.providerHome],
  });
  const workspace = await workspaces.openSelected(root);
  sidecar.findWorkspace.mockImplementation((id) => workspaces.find(id));
  sidecar.listWorkspaces.mockImplementation(() => workspaces.list());
  let catalogue = bundledModelCatalogue();
  const modelCatalogue = { view: () => catalogue };
  const launch = async () => {
    const { NativeDesktopAgent } = await import("./native-desktop-agent");
    return NativeDesktopAgent.prepareOrdinary(
      new DesktopAccountSession({
        base_url: "https://editor.example.test",
        fetch: accountHttp,
      }),
      resources!,
      {
        workspace: [source.userDataPath, source.providerHome],
        launch: [source.userDataPath],
      },
      { onLifecycle: () => {}, openExternal: browser, modelCatalogue }
    );
  };
  let agent: Awaited<ReturnType<typeof launch>>;
  try {
    agent = await launch();
  } catch (error) {
    await fs.rm(base, { recursive: true, force: true });
    throw error;
  }
  return {
    base,
    workspace,
    seed,
    getModels,
    async reconnect(tokens: Record<string, unknown>) {
      const { opened, complete } = await fixtureOAuthCallback(browser);
      prepare.mockImplementationOnce((target) =>
        target === CHATGPT_TOKEN_URL ? async () => Response.json(tokens) : null
      );
      const connecting = agent.chatgptOAuth!.connect();
      await opened;
      await complete();
      return connecting;
    },
    async selections() {
      const native = agent;
      return NativeChatSelections.open({
        userDataPath: source.desktopUserDataPath,
        choice: (id, profileId) => native.selectionChoice(id, profileId),
        initial: (id) => native.initialSelection(id),
        legacy: (id, value) => native.legacySelection(id, value),
        query: (id, sessionId, operation, body) =>
          native.selectionRequest(id, sessionId, operation, body),
        normalize: (id, selected) =>
          native.normalizeSubscriptionChoice(id, selected),
      });
    },
    composer(selections: NativeChatSelections) {
      const native = agent;
      const origin = "https://editor.example.test";
      const ipc = new NativeChatIpc(
        origin,
        (_sender, id, profileId) => native.currentForWindow(id, profileId),
        { admits: () => true, ensure: native.ensure.bind(native) },
        undefined,
        undefined,
        {
          list: native.profiles.bind(native),
          select: native.selectProfile.bind(native),
          fallback: native.fallbackProfile.bind(native),
          welcome: native.welcomeProfiles.bind(native),
          welcomeSaved: native.welcomeSavedSubscriptionChoice.bind(native),
          turnCapabilities: native.turnCapabilities.bind(native),
        },
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        selections,
        undefined,
        native.welcomeWorkspace.bind(native)
      );
      return {
        ipc,
        event: fixtureChatFrame(
          `${origin}/desktop/workspace?id=${workspace.id}`
        ),
        home: fixtureChatFrame(`${origin}/desktop/welcome`),
      };
    },
    async scope() {
      const { NativeChatGptHost } = await import("./native-chatgpt-host");
      const host = new NativeChatGptHost(source.userDataPath, { prepare });
      try {
        return await host.scope();
      } finally {
        await host.close();
      }
    },
    publish(snapshot: ModelCatalogueSnapshot) {
      catalogue = snapshot;
    },
    dispatch,
    prepare,
    browser,
    accountHttp,
    get agent() {
      return agent;
    },
    setSearchPolicy(policy: string | undefined, legacyFastMode?: boolean) {
      const search = policy === undefined ? "" : `web_search = "${policy}"\n`;
      const legacy =
        legacyFastMode === undefined
          ? ""
          : `[features]\nfast_mode = ${legacyFastMode}\n`;
      return fs.writeFile(
        agent.globalHooks.configPath,
        `schema_version = 1\n${search}${legacy}`,
        { mode: 0o600 }
      );
    },
    async reopen() {
      await agent.close();
      vi.resetModules();
      agent = await launch();
    },
    async close() {
      try {
        await agent.close();
      } finally {
        await fs.rm(base, { recursive: true, force: true });
      }
    },
  };
}

function fixtureChatFrame(url: string): IpcMainInvokeEvent {
  const frame = {
    url,
    send: vi.fn<(channel: string, payload: unknown) => void>(),
  };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
  });
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

const fixturePrincipal = "synthetic-chatgpt-principal";
const fixtureAccount = "synthetic-chatgpt-workspace";

function subscriptionToken(principal: string | null, account: string) {
  const headers = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = Buffer.from(
    JSON.stringify({
      iss: "https://auth.openai.com",
      client_id: CHATGPT_SUBSCRIPTION_CONFIG.oauth.client_id,
      exp: Math.floor(Date.now() / 1000) + 3600,
      jti: randomUUID(),
      email: "same-label@example.invalid",
      "https://api.openai.com/auth": {
        ...(principal !== null && { chatgpt_user_id: principal }),
        chatgpt_account_id: account,
        chatgpt_plan_type: "pro",
      },
    })
  );
  return `${headers.toString("base64url")}.${body.toString("base64url")}.c2ln`;
}

function subscriptionExchange(
  principal: string | null = fixturePrincipal,
  account = fixtureAccount,
  idTokenPrincipal = principal
) {
  return {
    access_token: subscriptionToken(principal, account),
    id_token: subscriptionToken(idTokenPrincipal, account),
    refresh_token: "synthetic-oauth-renewal",
    expires_in: 3600,
    account_id: account,
  };
}

function subscriptionOffer(
  catalogue: Pick<NativeChatProfileCatalog, "choices">
) {
  const sol = catalogue.choices.find(
    ({ subscriptionModelId }) => subscriptionModelId === "openai/gpt-6.2-sol"
  );
  if (!sol) throw new Error("Subscription fixture must offer Sol");
  return sol;
}

async function sendFixtureCli(
  filename: string,
  cwd: string,
  request: { sessionId: string; requestId: string; message: string },
  receiptOnly: boolean
): Promise<{ inputId: string; receipt: unknown }> {
  const { sessionId, requestId, message } = request;
  const executable = process.env.GRIDA_DESKTOP_TEST_CLI;
  if (executable) {
    const { stdout } = await promisify(execFile)(executable, [
      "agent",
      "chat",
      "send",
      "--cwd",
      cwd,
      "--socket",
      filename,
      "--session",
      sessionId,
      "--request-id",
      requestId,
      "--text",
      message,
      "--json",
      ...(receiptOnly ? ["--receipt-only"] : []),
    ]).catch((error: Error & { stdout?: string; stderr?: string }) => {
      throw new Error(
        `Synthetic CLI command failed: ${error.stdout || error.stderr || error.message}`
      );
    });
    const receipt = JSON.parse(stdout);
    if (
      receipt.status !== "accepted" ||
      receipt.session_id !== sessionId ||
      receipt.request_id !== requestId ||
      typeof receipt.input_id !== "string"
    )
      throw new Error("Synthetic CLI command returned an invalid receipt");
    return { inputId: receipt.input_id, receipt };
  }
  const frame =
    JSON.stringify({
      version: 1,
      cwd,
      request: {
        kind: receiptOnly ? "receipt" : "deliver",
        mutation: {
          cwd,
          requestId,
          write: { action: "send", threadId: sessionId, message },
        },
      },
    }) + "\n";
  const { result: receipt } = await new Promise<{
    result: { inputId: string };
  }>((resolve, reject) => {
    const socket = connect(filename, () => socket.end(frame));
    socket.setEncoding("utf8");
    let response = "";
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.once("error", reject);
    socket.once("end", () => {
      try {
        resolve(JSON.parse(response));
      } catch (error) {
        reject(error);
      }
    });
  });
  expect(receipt).toMatchObject({
    status: "accepted",
    threadId: sessionId,
    requestId,
    inputId: expect.any(String),
  });
  return { inputId: receipt.inputId, receipt };
}

function subscriptionResponse(
  reply: string | { name: string; arguments: Record<string, unknown> },
  id: string,
  encryptedReasoning?: string
): Response {
  const item =
    typeof reply === "string"
      ? {
          type: "message",
          id,
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: reply, annotations: [] }],
        }
      : {
          type: "function_call",
          id,
          call_id: id,
          status: "completed",
          name: reply.name,
          arguments: JSON.stringify(reply.arguments),
        };
  const events = [
    ...(encryptedReasoning
      ? [
          {
            type: "response.output_item.done",
            output_index: 0,
            item: {
              type: "reasoning",
              id: "fixture-private-reasoning",
              summary: [],
              encrypted_content: encryptedReasoning,
            },
          },
        ]
      : []),
    ...(typeof reply === "string"
      ? [{ type: "response.output_text.delta", item_id: id, delta: reply }]
      : []),
    {
      type: "response.output_item.done",
      output_index: encryptedReasoning ? 1 : 0,
      item,
    },
    {
      type: "response.completed",
      response: {
        status: "completed",
        usage: { input_tokens: 5, output_tokens: 3 },
      },
    },
  ];
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    {
      headers: { "content-type": "text/event-stream" },
    }
  );
}
