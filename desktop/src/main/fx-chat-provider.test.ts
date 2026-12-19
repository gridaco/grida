import type { setTimeout as waitFor } from "node:timers/promises";
import type { ModelCatalogueSnapshot } from "@grida/ai/model-catalogue";
import {
  adapter,
  type Adapter,
  AdapterCall,
  Fx,
  type HostedCapabilityRequest,
  type HostedRouteEntry,
} from "@grida/fx";
import { afterEach, expect, it, vi } from "vitest";
import { FxChatProvider, OPENROUTER_VIDEOS } from "./fx-chat-provider";

const { wait } = vi.hoisted(() => ({ wait: vi.fn<typeof waitFor<void>>() }));
vi.mock("node:timers/promises", async (original) => ({
  ...(await original<typeof import("node:timers/promises")>()),
  setTimeout: wait,
}));
vi.mock("electron", () => ({ app: {} }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  wait.mockReset();
});

const REFERENCE_BINDING = "black-forest-labs/flux.2-pro/edit";

it.each([
  {
    name: "dispatches the OpenRouter text binding",
    provider: "openrouter",
    wireModel: "black-forest-labs/flux.2-pro",
    referenceBinding: undefined,
    url: "https://openrouter.ai/api/v1/images",
    accepted: true,
  },
  {
    name: "dispatches the exact OpenRouter reference variant",
    provider: "openrouter",
    wireModel: "black-forest-labs/flux.2-pro",
    referenceBinding: REFERENCE_BINDING,
    url: "https://openrouter.ai/api/v1/images",
    accepted: true,
  },
  {
    name: "refuses a captured reference variant that differs from the catalogue",
    provider: "openrouter",
    wireModel: "black-forest-labs/flux.2-pro",
    referenceBinding: "unexpected/binding",
    url: "https://openrouter.ai/api/v1/images",
    accepted: false,
  },
  {
    name: "checks the exact Vercel model header against the binding",
    provider: "vercel",
    wireModel: "bfl/flux-2-pro-image",
    referenceBinding: undefined,
    url: "https://ai-gateway.vercel.sh/v4/ai/image-model",
    accepted: true,
  },
] as const)(
  "$name",
  async ({ provider, wireModel, url, referenceBinding, accepted }) => {
    const modelId = "bfl/flux-2-pro";
    const png = "iVBORw0KGgo=";
    const prompt = "Make a blue square";
    const route: HostedRouteEntry = {
      capability: "image.generate",
      model_id: modelId,
      route: `${wireModel}@${provider}`,
    };
    const request: HostedCapabilityRequest = {
      capability: "image.generate",
      route: route.route,
      inputs: { prompt, output_format: "png" },
    };
    const call = new AdapterCall<"image.generate", undefined>({
      adapter: { path: "fixture", attribute: "image" },
      attempt: 1,
      base_url: url,
      call_id: "call",
      capability: "image.generate",
      files: {},
      key: "key",
      request: request.inputs,
      route: { id: route.route, model: wireModel, provider, contract: {} },
      take: [1],
    });
    const catalogue: ModelCatalogueSnapshot = {
      version: "2.20261220.0",
      text: {},
      agents: {},
      visual: {
        video: {},
        image: {
          [modelId]: {
            id: modelId,
            label: "Flux 2 Pro",
            deprecated: false,
            transparentBackground: false,
            bindings: {
              [provider]: {
                id: wireModel,
                endpoints: [],
                deprecated: false,
                pricingType: "per_image_flat",
                scalarTokenPricing: false,
                ...(referenceBinding && {
                  references: { id: REFERENCE_BINDING, max: 1 },
                }),
              },
            },
          },
        },
      },
    };
    const dispatch = vi.fn<Parameters<typeof FxChatProvider.bind>[4]>(
      async () =>
        Response.json(
          provider === "openrouter"
            ? { data: [{ b64_json: png }] }
            : { images: [png] }
        )
    );
    const image: Adapter = FxChatProvider.bind(
      { Fx, adapter },
      route,
      provider,
      async () => ({
        request,
        ...(referenceBinding && {
          references: [`data:image/png;base64,${png}`],
          referenceBinding,
        }),
      }),
      dispatch,
      "synthetic-key",
      catalogue
    );
    expect(await image.send!(call)).toMatchObject(
      accepted
        ? { outcome: "answered", files: { image: { kind: "image/png" } } }
        : { outcome: "refused" }
    );
    const calls = dispatch.mock.calls.map(([url, method, , body, headers]) => ({
      url,
      method,
      model:
        provider === "vercel"
          ? headers?.get("ai-model-id")
          : JSON.parse(body!.toString()).model,
    }));
    expect(calls).toEqual(
      accepted
        ? [{ url, method: "POST", model: referenceBinding ?? wireModel }]
        : []
    );
  }
);

it("keeps collecting the original video through a temporary error and more than 80 seconds of generation", async () => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  wait.mockImplementation(async (ms, _, options) => {
    vi.advanceTimersByTime(ms ?? 1);
    options?.signal?.throwIfAborted();
  });
  const started = Date.now();
  const url = OPENROUTER_VIDEOS + "/saved-job";
  const get = vi.fn<Parameters<typeof FxChatProvider.collectVideo>[1]>(
    async (target) => {
      if (target === url + "/content?index=0")
        return new Response(new Uint8Array([1, 2]), {
          headers: { "content-type": "video/mp4" },
        });
      expect(target).toBe(url);
      if (Date.now() === started) return new Response(null, { status: 503 });
      return Response.json({
        id: "saved-job",
        status: Date.now() - started < 95_000 ? "in_progress" : "completed",
        usage: { cost: 0.25 },
      });
    }
  );
  expect(
    await FxChatProvider.collectVideo(
      "saved-job",
      get,
      new AbortController().signal
    )
  ).toMatchObject({
    outcome: "answered",
    costUsd: 0.25,
    files: { video: { kind: "video/mp4" } },
  });
  expect(
    get.mock.calls.filter(([target]) => target.endsWith("/content?index=0"))
  ).toHaveLength(1);
});
