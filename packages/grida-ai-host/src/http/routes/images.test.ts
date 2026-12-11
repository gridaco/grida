// GRIDA-SEC-004 / GRIDA-SEC-006 — real shared image operation, synthetic host transport.
// GRIDA-GG: provider — preserve the host's actionable GG response contract.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { ggContractFixture } from "../../../../grida-ai/src/testing/gg-contract";
import { GridaGatewaySessionStore, ProviderHttp } from "@grida/ai";
import { bundledModelCatalogue } from "@grida/ai/catalogue";
import type { MediaItem } from "@grida/daemon";
import type { MediaPersistence, SecretsStore } from "@grida/daemon/server";
import { registerImagesRoutes, type ImagesRoutesDeps } from "./images";
import { OPENAI_PROJECT_PROVIDER_ID } from "../../protocol/provider-ids";
import {
  ChatImageOutput,
  RetainedImageOperation,
  type RetainedImageExecution,
} from "../../providers/retained-image-execution";
import { TRANSPARENT_PNG_BASE64 } from "../../testing/transparent-png";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const LISTED = "openai/gpt-image-2";
const RETAINED_IMAGE_TYPE = "application/vnd.grida.retained-image+json";
const OPERATION_ID = "ca22db2f6b6f4167a1c4465893de271a";

function imageCredential(key: string) {
  const nonce = "7ccb8e68a20140d9a79344de9e6c6fc6";
  return {
    nonce,
    proof: createHash("sha256")
      .update(`grida-desktop-image-key-v1\0${nonce}\0${key}`)
      .digest("hex"),
  };
}

function appWith(
  options: {
    keys?: Record<string, string>;
    get?: (id: string) => Promise<string | null>;
    media?: MediaPersistence | null;
    gg?: GridaGatewaySessionStore;
    request?: typeof globalThis.fetch;
    runtime_catalogue?: ImagesRoutesDeps["runtime_catalogue"];
    retained_image_execution?: RetainedImageExecution["generate"];
    allowsFallback?: RetainedImageExecution["allowsFallback"];
  } = {}
) {
  const request = vi.fn<typeof globalThis.fetch>(
    options.request ??
      (async () => Response.json({ data: [{ b64_json: PNG }] }))
  );
  const metadata = ggContractFixture(
    [LISTED, "openai/gpt-image-2.5-flare", "openai/gpt-image-2.5-sunburst"].map(
      (id) => ({ id, kind: "image" as const })
    )
  );
  const download = vi.fn<typeof globalThis.fetch>();
  const app = new Hono();
  registerImagesRoutes(app, {
    secrets: {
      _getKey:
        options.get ?? (async (id: string) => options.keys?.[id] ?? null),
    } as unknown as SecretsStore,
    media: options.media,
    gg: options.gg,
    gg_base_url: options.gg ? "https://grida.test" : undefined,
    runtime_catalogue: options.runtime_catalogue,
    retained_image_execution: options.retained_image_execution && {
      generate: options.retained_image_execution,
      allowsFallback: options.allowsFallback ?? (async () => true),
    },
    provider_http: new ProviderHttp({
      request: async (url, init) =>
        metadata.response(url) ?? request(url, init),
      download,
    }),
  });
  return { app, request, download };
}

function post(
  app: Hono,
  payload: unknown,
  accept?: string,
  operationId?: string
) {
  return app.request("/images/generate", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(accept && { accept }),
      ...(operationId && { [RetainedImageOperation.header]: operationId }),
    },
    body: JSON.stringify(payload),
  });
}

describe("POST /images/generate", () => {
  it.each(["delegated", "reference", "background"] as const)(
    "hands %s chat bytes to Main without saving to Recents",
    async (kind) => {
      const model = "openai/gpt-image-2.6-sunburst";
      const png = kind === "background" ? TRANSPARENT_PNG_BASE64 : PNG;
      const bytes = Buffer.from(png, "base64");
      const save = vi.fn<MediaPersistence["save"]>();
      const generate = vi.fn<RetainedImageExecution["generate"]>();
      generate.mockResolvedValue(
        kind === "background"
          ? { kind: "unsupported" }
          : {
              kind: "complete",
              image: { data: bytes, media_type: "image/png" },
            }
      );
      const { app, request } = appWith({
        keys: { openrouter: "key" },
        runtime_catalogue: async () => bundledModelCatalogue(),
        media: { save },
        retained_image_execution: generate,
        request: async () => Response.json({ data: [{ b64_json: png }] }),
      });
      const payload = {
        model_id: model,
        binding_id: model,
        provider: "openrouter",
        prompt: "A blue compass",
        credential: imageCredential("key"),
        ...(kind === "reference" && { reference_png: TRANSPARENT_PNG_BASE64 }),
        ...(kind === "background" && { background: "transparent" }),
      };
      const refused = await post(app, payload, ChatImageOutput.accept);
      expect(refused.status).toBe(400);
      const staleKey = await post(
        app,
        { ...payload, credential: imageCredential("stale") },
        ChatImageOutput.accept,
        OPERATION_ID
      );
      expect(staleKey.status).toBe(400);
      const response = await post(
        app,
        payload,
        ChatImageOutput.accept,
        OPERATION_ID
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(response.headers.get("content-length")).toBe(String(bytes.length));
      expect(response.headers.get(ChatImageOutput.modelHeader)).toBe(model);
      expect(response.headers.get(ChatImageOutput.providerHeader)).toBe(
        "openrouter"
      );
      expect(response.headers.get(RetainedImageOperation.header)).toBe(
        OPERATION_ID
      );
      expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
      expect(generate).toHaveBeenCalledTimes(kind === "reference" ? 0 : 1);
      expect(request).toHaveBeenCalledTimes(kind === "delegated" ? 0 : 1);
      expect(save).not.toHaveBeenCalled();
    }
  );

  it("projects the same host-executed image through panel and retained chat receipts", async () => {
    const image = {
      data: Uint8Array.from(Buffer.from(PNG, "base64")),
      media_type: "image/png",
    };
    const stored = {
      id: "7ccb8e68-a201-40d9-a793-44de9e6c6fc6",
      file_name: "image-1.png",
      media_type: "image/png",
      byte_size: image.data.byteLength,
      created_at: 1,
    };
    const save = vi.fn<MediaPersistence["save"]>().mockResolvedValue(stored);
    const execute = vi
      .fn<RetainedImageExecution["generate"]>()
      .mockResolvedValue({ kind: "complete", image });
    const { app, request } = appWith({
      keys: { openrouter: "key" },
      media: { save },
      retained_image_execution: execute,
    });
    const payload = {
      model_id: LISTED,
      provider: "openrouter",
      prompt: "a test image",
    };
    const panel = await post(app, payload, undefined, OPERATION_ID);
    expect(await panel.json()).toEqual({
      model_id: LISTED,
      provider_id: "openrouter",
      images: [{ media_type: "image/png", base64: PNG, stored_media: stored }],
    });
    const chat = await post(
      app,
      {
        ...payload,
        credential: imageCredential("key"),
        binding_id: LISTED,
        receipt_sha256: true,
      },
      RETAINED_IMAGE_TYPE,
      OPERATION_ID
    );
    expect(await chat.json()).toEqual({
      model_id: LISTED,
      provider_id: "openrouter",
      stored_media: stored,
      sha256: createHash("sha256").update(image.data).digest("hex"),
    });
    expect(execute.mock.calls).toEqual([
      [
        {
          operationId: OPERATION_ID,
          modelId: LISTED,
          bindingId: LISTED,
          provider: "openrouter",
          prompt: payload.prompt,
          credential: {
            nonce: expect.stringMatching(/^[0-9a-f]{32}$/),
            proof: expect.stringMatching(/^[0-9a-f]{64}$/),
          },
          signal: expect.any(AbortSignal),
        },
      ],
      [
        {
          operationId: OPERATION_ID,
          modelId: LISTED,
          bindingId: LISTED,
          provider: "openrouter",
          chat: true,
          prompt: payload.prompt,
          credential: imageCredential("key"),
          signal: expect.any(AbortSignal),
        },
      ],
    ]);
    expect(save).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ file_name: "image-1.png" }),
      OPERATION_ID
    );
    expect(save).toHaveBeenNthCalledWith(
      2,
      { file_name: "image-1.png", media_type: "image/png", bytes: image.data },
      OPERATION_ID
    );
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["openrouter", "vercel"] as const)(
    "delegates retained chat through the exact %s binding and witness",
    async (provider) => {
      const model = "openai/gpt-image-2.6-sunburst";
      const credential = imageCredential("key");
      const execute = vi
        .fn<RetainedImageExecution["generate"]>()
        .mockResolvedValue({
          kind: "complete",
          image: {
            data: Buffer.from(PNG, "base64"),
            media_type: "image/png",
          },
        });
      const { app, request } = appWith({
        keys: { [provider]: "key" },
        runtime_catalogue: async () => bundledModelCatalogue(),
        retained_image_execution: execute,
      });
      const payload = {
        model_id: model,
        binding_id: model,
        provider,
        prompt: "A blue compass",
        background: "auto",
        credential,
      };
      const denied = await post(
        app,
        { ...payload, credential: imageCredential("changed") },
        RETAINED_IMAGE_TYPE,
        OPERATION_ID
      );
      expect(denied.status).toBe(400);
      expect(execute).not.toHaveBeenCalled();
      const response = await post(
        app,
        payload,
        RETAINED_IMAGE_TYPE,
        OPERATION_ID
      );
      expect(response.status).toBe(200);
      expect(execute).toHaveBeenCalledExactlyOnceWith({
        operationId: OPERATION_ID,
        modelId: model,
        bindingId: model,
        provider,
        chat: true,
        prompt: payload.prompt,
        background: "auto",
        credential,
        signal: expect.any(AbortSignal),
      });
      expect(request).not.toHaveBeenCalled();
    }
  );

  it("leaves retained references with the existing executor and checks the original operation", async () => {
    const generate = vi.fn<RetainedImageExecution["generate"]>();
    const allowsFallback = vi.fn<RetainedImageExecution["allowsFallback"]>();
    allowsFallback.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const { app, request } = appWith({
      keys: { openrouter: "key" },
      runtime_catalogue: async () => bundledModelCatalogue(),
      retained_image_execution: generate,
      allowsFallback,
    });
    const model = "openai/gpt-image-2.6-sunburst";
    const payload = {
      model_id: model,
      binding_id: model,
      provider: "openrouter",
      prompt: "A blue compass",
      credential: imageCredential("key"),
      reference_png: TRANSPARENT_PNG_BASE64,
    };
    expect(
      (await post(app, payload, RETAINED_IMAGE_TYPE, OPERATION_ID)).status
    ).toBe(200);
    expect(
      (await post(app, payload, RETAINED_IMAGE_TYPE, OPERATION_ID)).status
    ).toBe(502);
    expect(allowsFallback).toHaveBeenCalledTimes(2);
    expect(generate).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
  });

  it("keeps unsupported requests on the original path and an uncertain result off it", async () => {
    const execute = vi
      .fn<RetainedImageExecution["generate"]>()
      .mockResolvedValue({ kind: "uncertain" });
    const { app, request } = appWith({
      keys: { openrouter: "key" },
      retained_image_execution: execute,
    });
    const payload = { model_id: LISTED, provider: "openrouter", prompt: "x" };
    expect((await post(app, payload)).status).toBe(200);
    expect(
      (
        await post(
          app,
          { ...payload, quality: "high", n: 2 },
          undefined,
          OPERATION_ID
        )
      ).status
    ).toBe(200);
    expect(execute).not.toHaveBeenCalled();
    const legacyCalls = request.mock.calls.length;
    expect((await post(app, payload, undefined, OPERATION_ID)).status).toBe(
      502
    );
    expect(request).toHaveBeenCalledTimes(legacyCalls);
    execute.mockResolvedValueOnce({ kind: "unsupported" });
    expect((await post(app, payload, undefined, OPERATION_ID)).status).toBe(
      200
    );
    expect(request).toHaveBeenCalledTimes(legacyCalls + 1);
  });

  it("uses the selected project key for direct OpenAI generation without falling back", async () => {
    const projectKey = "sk-proj-synthetic-image";
    const keys: Record<string, string> = {
      openai: "legacy-openai-key",
      openrouter: "other-provider-key",
    };
    const { app, request, download } = appWith({
      keys,
      runtime_catalogue: async () => bundledModelCatalogue(),
    });
    const payload = {
      model_id: "openai/gpt-image-2.6-sunburst",
      provider: OPENAI_PROJECT_PROVIDER_ID,
      prompt: "A red apple",
      n: 1,
    };
    const unavailable = await post(app, payload);
    expect(unavailable.status).toBe(400);
    expect(await unavailable.json()).toMatchObject({
      code: "image_model_unavailable",
    });

    keys[OPENAI_PROJECT_PROVIDER_ID] = projectKey;
    expect(
      (
        await post(app, {
          ...payload,
          model_id: "google/gemini-nano-banana-2.1",
        })
      ).status
    ).toBe(400);
    expect((await post(app, payload, RETAINED_IMAGE_TYPE)).status).toBe(400);
    expect(request).not.toHaveBeenCalled();

    const generated = await post(app, payload);
    expect(generated.status).toBe(200);
    expect(await generated.json()).toEqual({
      model_id: payload.model_id,
      provider_id: OPENAI_PROJECT_PROVIDER_ID,
      images: [{ base64: PNG, media_type: "image/png" }],
    });
    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0];
    expect(String(url)).toBe("https://api.openai.com/v1/images/generations");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      `Bearer ${projectKey}`
    );
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: "gpt-image-2.6-sunburst",
      prompt: payload.prompt,
      n: 1,
    });
    request.mockResolvedValueOnce(
      new Response("synthetic-private-upstream-detail", { status: 401 })
    );
    const denied = await post(app, payload);
    expect(denied.status).toBe(502);
    expect(await denied.json()).toEqual({
      error: "image generation failed",
      model_id: payload.model_id,
      provider_id: OPENAI_PROJECT_PROVIDER_ID,
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(String(request.mock.lastCall?.[0])).toBe(String(url));
    expect(download).not.toHaveBeenCalled();
  });

  it("keeps a bounded retained-image response separate from the normal bytes response", async () => {
    const stored: MediaItem = {
      id: "7ccb8e68-a201-40d9-a793-44de9e6c6fc6",
      file_name: "image-1.png",
      media_type: "image/png",
      byte_size: Buffer.from(PNG, "base64").length,
      created_at: 1,
    };
    const save = vi.fn<MediaPersistence["save"]>().mockResolvedValue(stored);
    const { app, request } = appWith({
      keys: { openrouter: "key" },
      media: { save },
    });
    const payload = {
      model_id: LISTED,
      binding_id: LISTED,
      prompt: "a test image",
      provider: "openrouter",
      credential: imageCredential("key"),
    };
    for (const change of [
      { references: [] },
      { n: 2 },
      { provider: "gg" },
      { binding_id: "changed" },
      { receipt_sha256: false },
    ]) {
      expect(
        (await post(app, { ...payload, ...change }, RETAINED_IMAGE_TYPE)).status
      ).toBe(400);
    }
    expect(request).not.toHaveBeenCalled();
    const response = await post(app, payload, RETAINED_IMAGE_TYPE);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      model_id: LISTED,
      provider_id: "openrouter",
      stored_media: stored,
    });
    expect(request).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledWith({
      file_name: "image-1.png",
      media_type: "image/png",
      bytes: Uint8Array.from(Buffer.from(PNG, "base64")),
    });
    const withDigest = await post(
      app,
      { ...payload, receipt_sha256: true },
      RETAINED_IMAGE_TYPE
    );
    expect(await withDigest.json()).toEqual({
      model_id: LISTED,
      provider_id: "openrouter",
      stored_media: stored,
      sha256: createHash("sha256")
        .update(Buffer.from(PNG, "base64"))
        .digest("hex"),
    });
    expect(await (await post(app, payload)).json()).toMatchObject({
      images: [{ base64: PNG, media_type: "image/png", stored_media: stored }],
    });
    // The SDK identifies a BMP signature, which remains a supported Tools
    // output but is outside the retained-only agent receipt contract.
    request.mockResolvedValueOnce(
      Response.json({ data: [{ b64_json: "Qk0AAAAAAAAAAAAA" }] })
    );
    const unsupported = await post(
      app,
      { ...payload, receipt_sha256: true },
      RETAINED_IMAGE_TYPE
    );
    expect(unsupported.status).toBe(200);
    expect(await unsupported.json()).toEqual({
      model_id: LISTED,
      provider_id: "openrouter",
      stored_media: null,
    });
    expect(save).toHaveBeenCalledTimes(3);
  });

  it("refuses a changed provider key during resolution or immediately before dispatch", async () => {
    for (const keys of [["changed"], [" original ", "changed"]]) {
      const get = vi.fn<(id: string) => Promise<string | null>>();
      for (const key of keys) get.mockResolvedValueOnce(key);
      const { app, request } = appWith({ get });
      const response = await post(
        app,
        {
          model_id: LISTED,
          binding_id: LISTED,
          prompt: "a test image",
          provider: "openrouter",
          credential: imageCredential("original"),
        },
        RETAINED_IMAGE_TYPE
      );
      expect(response.status).toBe(400);
      expect(get.mock.calls).toEqual(keys.map(() => ["openrouter"]));
      expect(request).not.toHaveBeenCalled();
      expect(await response.text()).not.toMatch(/original|changed|proof|nonce/);
    }
  });

  it("lowers a validated retained reference on the captured OpenRouter binding", async () => {
    const model = "openai/gpt-image-2.5-flare";
    const payload = {
      model_id: model,
      binding_id: model,
      prompt: "A new version",
      provider: "openrouter",
      credential: imageCredential("key"),
      reference_png: TRANSPARENT_PNG_BASE64,
    };
    const { app, request, download } = appWith({
      keys: { openrouter: "key", vercel: "key" },
    });
    const damaged = Buffer.from(TRANSPARENT_PNG_BASE64, "base64");
    damaged[45] ^= 1;
    for (const change of [
      { provider: "vercel" },
      { binding_id: "another-provider-variant" },
      { reference_png: "https://example.test/reference.png" },
      { reference_png: `${TRANSPARENT_PNG_BASE64}\n` },
      { reference_png: damaged.toString("base64") },
      { reference_png: TRANSPARENT_PNG_BASE64.slice(0, -8) },
    ]) {
      expect(
        (await post(app, { ...payload, ...change }, RETAINED_IMAGE_TYPE)).status
      ).toBe(400);
    }
    expect(request).not.toHaveBeenCalled();
    const response = await post(app, payload, RETAINED_IMAGE_TYPE);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      model_id: model,
      provider_id: "openrouter",
      stored_media: null,
    });
    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0];
    expect(String(url)).toBe("https://openrouter.ai/api/v1/images");
    expect(JSON.parse(String(init?.body))).toEqual({
      model,
      prompt: payload.prompt,
      n: 1,
      input_references: [
        {
          type: "image_url",
          image_url: { url: `data:image/png;base64,${TRANSPARENT_PNG_BASE64}` },
        },
      ],
    });
    expect(download).not.toHaveBeenCalled();
    expect((await post(app, payload)).status).toBe(200);
    expect(
      JSON.parse(String(request.mock.calls[1][1]?.body))
    ).not.toHaveProperty("input_references");
  });

  it("returns a safe server failure when credential access breaks during resolution", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { app, request } = appWith({
        get: async () => {
          throw new Error("private-key-reader-detail");
        },
      });
      const res = await post(app, { model_id: LISTED, prompt: "x" });
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({
        error: "image generation failed",
        model_id: LISTED,
      });
      expect(request).not.toHaveBeenCalled();
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it("uses the public operation and preserves the host wire and provider options", async () => {
    const { app, request, download } = appWith({
      keys: { openrouter: "synthetic-key" },
    });
    const res = await post(app, {
      model_id: LISTED,
      prompt: "a red apple",
      width: 512.2,
      height: 768.4,
      aspect_ratio: "2:3",
      n: 1,
      seed: 7,
      quality: "high",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      model_id: LISTED,
      provider_id: "openrouter",
      images: [{ base64: PNG, media_type: "image/png" }],
    });
    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0];
    expect(String(url)).toBe("https://openrouter.ai/api/v1/images");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer synthetic-key"
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      model: LISTED,
      prompt: "a red apple",
      size: "512x768",
      aspect_ratio: "2:3",
      n: 1,
      seed: 7,
      quality: "high",
    });
    expect(download).not.toHaveBeenCalled();
  });

  it.each([
    [{ model_id: "nobody/nope", prompt: "x" }, { openrouter: "key" }],
    [{ model_id: LISTED, prompt: "x" }, {}],
    [{ model_id: LISTED }, { openrouter: "key" }],
    [{ model_id: LISTED, prompt: "x", provider: "fal" }, { openrouter: "key" }],
    [{ model_id: LISTED, prompt: "x", n: 0 }, { openrouter: "key" }],
  ])(
    "rejects unavailable or invalid input before provider I/O",
    async (payload, keys) => {
      const { app, request } = appWith({ keys });
      expect((await post(app, payload)).status).toBe(400);
      expect(request).not.toHaveBeenCalled();
    }
  );

  it("honors an explicit provider instead of the connected-provider precedence", async () => {
    const gg = new GridaGatewaySessionStore();
    gg.set({ access_token: "synthetic-gg", expires_at: Date.now() + 900_000 });
    const { app, request } = appWith({
      keys: { openrouter: "key" },
      gg,
      request: async () =>
        Response.json({ data: [{ b64_json: PNG, media_type: "image/png" }] }),
    });
    const res = await post(app, {
      model_id: LISTED,
      prompt: "x",
      provider: "gg",
      quality: "medium",
    });
    expect(res.status).toBe(200);
    expect((await res.json()).provider_id).toBe("gg");
    expect(String(request.mock.calls[0][0])).toBe(
      "https://grida.test/api/v1/ai/operations"
    );
    expect(
      JSON.parse(String(request.mock.calls[0][1]?.body)).input.quality
    ).toBe("medium");
  });

  it("offers each output to host persistence and attaches only accepted receipts", async () => {
    const stored: MediaItem = {
      id: "7ccb8e68-a201-40d9-a793-44de9e6c6fc6",
      file_name: "image-1.png",
      media_type: "image/png",
      byte_size: Buffer.from(PNG, "base64").length,
      created_at: 1,
    };
    const save = vi.fn<MediaPersistence["save"]>();
    save
      .mockResolvedValueOnce(stored)
      .mockRejectedValueOnce(new Error("media-full"));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { app } = appWith({
        keys: { openrouter: "key" },
        media: { save },
        request: async () =>
          Response.json({ data: [{ b64_json: PNG }, { b64_json: PNG }] }),
      });
      const res = await post(app, {
        model_id: LISTED,
        prompt: "never stored",
        n: 2,
      });
      expect(res.status).toBe(200);
      expect((await res.json()).images).toEqual([
        { base64: PNG, media_type: "image/png", stored_media: stored },
        { base64: PNG, media_type: "image/png" },
      ]);
      for (let index = 0; index < 2; index++)
        expect(save).toHaveBeenNthCalledWith(index + 1, {
          file_name: `image-${index + 1}.png`,
          media_type: "image/png",
          bytes: Buffer.from(PNG, "base64"),
        });
      expect(JSON.stringify(save.mock.calls)).not.toContain("never stored");
      expect(warning).toHaveBeenCalledOnce();
    } finally {
      warning.mockRestore();
    }
  });

  it("never logs or returns upstream detail and never retries a failed paid request", async () => {
    const sentinel = "synthetic-secret-prompt-upstream-body";
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { app, request } = appWith({
        keys: { openrouter: sentinel },
        request: async () => {
          throw Object.assign(new Error(sentinel), { responseBody: sentinel });
        },
      });
      const res = await post(app, { model_id: LISTED, prompt: sentinel });
      expect(res.status).toBe(502);
      expect(await res.text()).not.toContain(sentinel);
      expect(JSON.stringify(logged.mock.calls)).not.toContain(sentinel);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      logged.mockRestore();
    }
  });

  it.each([
    [401, "gg_token_expired"],
    [402, "insufficient_credits"],
  ] as const)("preserves actionable GG HTTP %s", async (status, code) => {
    const gg = new GridaGatewaySessionStore();
    gg.set({ access_token: "synthetic-gg", expires_at: Date.now() + 900_000 });
    const generate = vi.fn<RetainedImageExecution["generate"]>();
    const { app, request } = appWith({
      gg,
      retained_image_execution: generate,
      request: async () => new Response("private-upstream", { status }),
    });
    const res = await post(
      app,
      {
        model_id: LISTED,
        prompt: "x",
        provider: "gg",
      },
      undefined,
      OPERATION_ID
    );
    expect(generate).not.toHaveBeenCalled();
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ code, provider_id: "gg" });
    expect(request).toHaveBeenCalledOnce();
  });
});

describe("images route billing isolation", () => {
  const src = readFileSync(new URL("./images.ts", import.meta.url), "utf8");
  it("delegates execution without importing the web billing server", () => {
    expect(src).not.toMatch(/(from|require\()\s*["'][^"']*editor\/lib\/ai/);
    expect(src).not.toMatch(/grida\s*:\s*\{/);
    expect(src).not.toMatch(/generateImage|\.model\b/);
  });
});

describe.each(["openai/gpt-image-2.5-flare", "openai/gpt-image-2.5-sunburst"])(
  "GPT Image 2.5 route %s",
  (model_id) => {
    it.each(["auto", "xhigh", "max"])(
      "forwards %s quality through OpenRouter",
      async (quality) => {
        const { app, request } = appWith({ keys: { openrouter: "key" } });
        expect(
          (await post(app, { model_id, prompt: "x", quality })).status
        ).toBe(200);
        expect(
          JSON.parse(String(request.mock.calls[0]?.[1]?.body))
        ).toMatchObject({ quality });
      }
    );

    it.each(["vercel", "gg"] as const)(
      "preserves actual transparent PNG bytes and quality through %s",
      async (provider) => {
        const gg = new GridaGatewaySessionStore();
        gg.set({
          access_token: "test-token",
          expires_at: Date.now() + 900_000,
        });
        const save = vi.fn<MediaPersistence["save"]>().mockResolvedValue({
          id: "7ccb8e68-a201-40d9-a793-44de9e6c6fc6",
          file_name: "image-1.png",
          media_type: "image/png",
          byte_size: Buffer.from(TRANSPARENT_PNG_BASE64, "base64").length,
          created_at: 1,
        });
        const { app, request, download } = appWith({
          keys: { vercel: "key" },
          gg,
          media: { save },
          request: async () =>
            Response.json(
              provider === "vercel"
                ? { images: [TRANSPARENT_PNG_BASE64] }
                : {
                    data: [
                      {
                        b64_json: TRANSPARENT_PNG_BASE64,
                        media_type: "image/png",
                      },
                    ],
                  }
            ),
        });
        const res = await post(app, {
          model_id,
          provider,
          prompt: "isolated sticker",
          quality: "max",
          background: "transparent",
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          model_id,
          provider_id: provider,
          images: [{ base64: TRANSPARENT_PNG_BASE64, media_type: "image/png" }],
        });
        expect(save).toHaveBeenCalledWith({
          file_name: "image-1.png",
          media_type: "image/png",
          bytes: Buffer.from(TRANSPARENT_PNG_BASE64, "base64"),
        });
        expect(
          JSON.parse(String(request.mock.calls[0]?.[1]?.body))
        ).toMatchObject(
          provider === "vercel"
            ? {
                providerOptions: {
                  openai: {
                    quality: "max",
                    background: "transparent",
                    output_format: "png",
                  },
                },
              }
            : { input: { quality: "max", background: "transparent" } }
        );
        expect(request).toHaveBeenCalledOnce();
        expect(download).not.toHaveBeenCalled();
      }
    );

    it.each(["checkerboard", ""])(
      "rejects invalid OpenRouter background %s before provider I/O",
      async (background) => {
        const { app, request } = appWith({
          keys: { openrouter: "key", fal: "key" },
        });
        const res = await post(app, {
          model_id,
          provider: "openrouter",
          prompt: "x",
          background,
        });
        expect(res.status).toBe(400);
        expect(request).not.toHaveBeenCalled();
      }
    );
  }
);
