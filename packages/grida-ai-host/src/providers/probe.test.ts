import { describe, expect, it, vi } from "vitest";
import {
  mergeProbedModels,
  resolveEndpointModel,
  validateEndpointProviderConfig,
} from "../protocol/endpoints";
import { probeEndpointModels, type ProbeFetch } from "./probe";

/** Fake fetch keyed by URL; POSTs may key on `url body.model`. */
function fakeFetch(routes: Record<string, unknown>): ProbeFetch {
  return async (url, init) => {
    let key = url;
    if (init.method === "POST" && init.body) {
      const model = (JSON.parse(init.body) as { model?: string }).model;
      if (model && `${url} ${model}` in routes) key = `${url} ${model}`;
    }
    if (key in routes) {
      return new Response(JSON.stringify(routes[key]), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
}

const BASE = "http://localhost:11434/v1";

describe("probeEndpointModels", () => {
  it("reads Ollama /api/tags with capability mapping", async () => {
    const result = await probeEndpointModels(
      BASE,
      fakeFetch({
        "http://localhost:11434/api/tags": {
          models: [
            { name: "gemma4:31b-mlx", capabilities: ["completion", "tools"] },
            { name: "tinyllama:1b", capabilities: ["completion"] },
            { name: "old-model:7b" }, // older Ollama: no capabilities field
          ],
        },
      })
    );
    expect(result).toEqual({
      ok: true,
      source: "ollama",
      models: [
        { id: "gemma4:31b-mlx", tool_call: true },
        { id: "tinyllama:1b", tool_call: false },
        { id: "old-model:7b", tool_call: undefined },
      ],
    });
  });

  it("fills the context window — loaded allocation beats the model max", async () => {
    const result = await probeEndpointModels(
      BASE,
      fakeFetch({
        "http://localhost:11434/api/tags": {
          models: [
            { name: "loaded:31b", capabilities: ["tools"] },
            { name: "cold:7b", capabilities: ["tools"] },
            { name: "opaque:1b", capabilities: ["tools"] },
          ],
        },
        // `loaded:31b` is running with a capped allocation — /api/ps is
        // the server's truth and must win over the /api/show maximum.
        "http://localhost:11434/api/ps": {
          models: [{ name: "loaded:31b", context_length: 32_768 }],
        },
        "http://localhost:11434/api/show loaded:31b": {
          model_info: { "gemma4.context_length": 262_144 },
        },
        "http://localhost:11434/api/show cold:7b": {
          model_info: { "llama.context_length": 131_072 },
        },
        // `opaque:1b`: /api/show 404s → contextWindow stays unset.
      })
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const byId = new Map(result.models.map((m) => [m.id, m.contextWindow]));
    expect(byId.get("loaded:31b")).toBe(32_768);
    expect(byId.get("cold:7b")).toBe(131_072);
    expect(byId.get("opaque:1b")).toBeUndefined();
  });

  it("ignores Ollama context windows outside the saved configuration range", async () => {
    const result = await probeEndpointModels(
      BASE,
      fakeFetch({
        "http://localhost:11434/api/tags": {
          models: [{ name: "fallback" }, { name: "unknown" }],
        },
        "http://localhost:11434/api/ps": {
          models: [null, { name: "fallback", context_length: 100_000_001 }],
        },
        "http://localhost:11434/api/show fallback": {
          model_info: { "llama.context_length": 32_768 },
        },
        "http://localhost:11434/api/show unknown": {
          model_info: { "llama.context_length": 100_000_001 },
        },
      })
    );
    expect(result).toEqual({
      ok: true,
      source: "ollama",
      models: [{ id: "fallback", contextWindow: 32_768 }, { id: "unknown" }],
    });
  });

  it("keeps IDs when the OpenAI /models listing omits context windows", async () => {
    const result = await probeEndpointModels(
      "http://localhost:4000/v1",
      fakeFetch({
        "http://localhost:4000/v1/models": {
          object: "list",
          data: [{ id: "gpt-proxy-a" }, { id: "gpt-proxy-b" }],
        },
      })
    );
    expect(result).toEqual({
      ok: true,
      source: "openai",
      models: [{ id: "gpt-proxy-a" }, { id: "gpt-proxy-b" }],
    });
  });

  it("uses the first valid context window on each OpenAI /models row", async () => {
    const result = await probeEndpointModels(
      "http://localhost:8000/v1",
      fakeFetch({
        "http://localhost:8000/v1/models": {
          object: "list",
          data: [
            {
              id: "vllm-model",
              max_model_len: 32_768,
              context_window: 65_536,
              context_length: 131_072,
            },
            {
              id: "windowed",
              context_window: 262_144,
              context_length: 128_000,
            },
            { id: "gateway", context_length: 100_000_000 },
            {
              id: "invalid",
              max_model_len: "8192",
              context_window: 1.5,
              context_length: 0,
            },
            {
              id: "fallback",
              max_model_len: 100_000_001,
              context_length: 65_536,
            },
            { id: "unknown", context_window: -1, context_length: 100_000_001 },
            null,
            { max_model_len: 8_192 },
          ],
        },
      })
    );
    expect(result).toEqual({
      ok: true,
      source: "openai",
      models: [
        { id: "vllm-model", contextWindow: 32_768 },
        { id: "windowed", contextWindow: 262_144 },
        { id: "gateway", contextWindow: 100_000_000 },
        { id: "invalid" },
        { id: "fallback", contextWindow: 65_536 },
        { id: "unknown" },
      ],
    });
  });

  it("saves a refreshed OpenAI window without losing a manual override or prior detection", async () => {
    const result = await probeEndpointModels(
      BASE,
      fakeFetch({
        [`${BASE}/models`]: {
          data: [
            { id: "manual", max_model_len: 32_768 },
            { id: "previous", context_length: 2_147_483_647 },
          ],
        },
      })
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { models } = mergeProbedModels(
      [
        { id: "manual", overrides: { contextWindow: 8_192 } },
        { id: "previous", contextWindow: 16_384 },
      ],
      result.models
    );
    const saved = validateEndpointProviderConfig({
      id: "local",
      base_url: BASE,
      models,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const [manual, previous] = saved.config.models;
    expect(manual.contextWindow).toBe(32_768);
    expect(resolveEndpointModel(manual).contextWindow).toBe(8_192);
    expect(previous.contextWindow).toBe(16_384);
  });

  it("reports unreachable endpoints without throwing", async () => {
    const result = await probeEndpointModels(BASE, async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/is the server running/);
  });

  it("cancels every non-success response before treating it as no answer", async () => {
    const cancellations: Array<ReturnType<typeof vi.fn>> = [];
    const result = await probeEndpointModels(BASE, async () => {
      const cancel = vi.fn<(reason?: unknown) => void>();
      cancellations.push(cancel);
      return new Response(
        new ReadableStream<Uint8Array>({ pull() {}, cancel }),
        { status: 503 }
      );
    });

    expect(result.ok).toBe(false);
    expect(cancellations).toHaveLength(2);
    expect(
      cancellations.every((cancel) => cancel.mock.calls.length === 1)
    ).toBe(true);
  });

  it("cancels a declared-oversize response before reading it", async () => {
    const cancel = vi.fn<(reason?: unknown) => void>();
    const result = await probeEndpointModels(BASE, async (url) => {
      if (url.endsWith("/api/tags")) {
        return new Response(
          new ReadableStream<Uint8Array>({ pull() {}, cancel }),
          {
            status: 200,
            headers: { "content-length": "1048577" },
          }
        );
      }
      return new Response("not found", { status: 404 });
    });

    expect(result.ok).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("cancels a streamed response as soon as it crosses the byte bound", async () => {
    const cancel = vi.fn<(reason?: unknown) => void>();
    const result = await probeEndpointModels(BASE, async (url) => {
      if (url.endsWith("/api/tags")) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(1_048_577));
            },
            cancel,
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    });

    expect(result.ok).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("rejects non-http(s) and malformed base URLs", async () => {
    for (const url of [
      "file:///etc/passwd",
      "not a url",
      "https://user:password@example.com/v1",
    ]) {
      const result = await probeEndpointModels(url, fakeFetch({}));
      expect(result.ok).toBe(false);
    }
  });

  it("skips malformed rows instead of failing the probe", async () => {
    const result = await probeEndpointModels(
      BASE,
      fakeFetch({
        "http://localhost:11434/api/tags": {
          models: [{ name: "good:1b" }, { nope: true }, "junk", { name: "" }],
        },
      })
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.models.map((m) => m.id)).toEqual(["good:1b"]);
  });
});
