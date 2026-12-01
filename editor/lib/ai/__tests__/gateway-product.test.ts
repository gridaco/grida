// No hosted runtime or provider credentials. Fixture only the HTTP boundary.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import {
  generateText,
  generateImage,
  isStepCount,
  Output,
  jsonSchema,
  streamText,
} from "ai";
import {
  gatewayFetch,
  gatewayWait,
  gatewayLanguageModel,
  gatewayImageModel,
  gatewayCostMills,
  GatewayProductError,
} from "../gateway-product";
import { streamEncoder } from "../openai-compat/codec";
import type { WireUsage } from "../openai-compat/wire";
const context = { organizationId: 7, feature: "canvas/generate" };
const opts = { grida: context };
const imageDefaults = {
  seed: undefined,
  files: undefined,
  mask: undefined,
  size: undefined,
  aspectRatio: undefined,
};
const namedObject = jsonSchema<{ name: string }>({
  type: "object",
  properties: { name: { type: "string" } },
  required: ["name"],
  additionalProperties: false,
});
let submitted: RequestInit[] = [];
let text = "hello";
let status = 200;
let statusUnavailable = false;
let streamUsage: WireUsage | undefined;
let completeStream: boolean;
let toolCall: boolean;
const requestId = "req_fixture";
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=";
beforeEach(() => {
  submitted = [];
  text = "hello";
  status = 200;
  statusUnavailable = false;
  streamUsage = undefined;
  completeStream = true;
  toolCall = false;
  vi.stubEnv("GRIDA_AI_GATEWAY_ORIGIN", "http://127.0.0.1:8080");
  vi.stubEnv("GRIDA_AI_GATEWAY_ALLOW_LOCAL", "1");
  vi.stubEnv("GRIDA_AI_GATEWAY_KEY_ID", "product-test");
  vi.stubEnv("GRIDA_AI_GATEWAY_TOKEN", "a".repeat(43));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      assert.match(url, /^http:\/\/127\.0\.0\.1:8080\/internal\/grida\/v1\//);
      const h = new Headers(init.headers);
      assert.equal(h.get("X-Grida-Organization-ID"), "7");
      assert.equal(h.get("X-Grida-Feature"), context.feature);
      assert.equal(h.get("Cookie"), null);
      assert.equal(init.credentials, "omit");
      if (url.includes("/jobs/"))
        return statusUnavailable
          ? Response.json(
              { error: { code: "account_unavailable" } },
              { status: 503 }
            )
          : Response.json({
              id: requestId,
              request_id: requestId,
              status: "succeeded",
              result_status: "unavailable",
              billing: {
                status: "settled",
                authorized_mills: "1",
                charged_mills: "0.25",
              },
            });
      submitted.push(init);
      if (status !== 200)
        return Response.json(
          { error: { code: "invalid_request" } },
          { status, headers: { "X-Request-ID": requestId } }
        );
      if (url.includes("/images/")) {
        const n =
          init.body instanceof FormData
            ? Number(init.body.get("n"))
            : JSON.parse(init.body as string).n;
        return Response.json(
          {
            data: Array.from({ length: n }, () => ({
              b64_json: png,
              media_type: "image/png",
            })),
          },
          { headers: { "X-Request-ID": requestId } }
        );
      }
      const body = JSON.parse(init.body as string);
      if (body.stream === true) {
        const payloads: unknown[] = [
          { choices: [{ index: 0, delta: { content: text } }] },
        ];
        if (completeStream) {
          payloads.push({
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          });
        }
        if (streamUsage !== undefined) {
          payloads.push({ choices: [], usage: streamUsage });
        }
        return new Response(
          payloads
            .map((value) => `data: ${JSON.stringify(value)}\n\n`)
            .join("") + "data: [DONE]\n\n",
          {
            headers: {
              "Content-Type": "text/event-stream",
              "X-Request-ID": requestId,
            },
          }
        );
      }
      const requestsTool = toolCall && submitted.length === 1;
      return Response.json(
        {
          id: "completion_fixture",
          created: 1,
          model: "openai/gpt-5.6-luna",
          choices: [
            {
              index: 0,
              message: requestsTool
                ? {
                    role: "assistant",
                    tool_calls: [
                      {
                        type: "function",
                        id: "call_inspect",
                        function: { name: "inspect", arguments: "{}" },
                      },
                    ],
                  }
                : { role: "assistant", content: text },
              finish_reason: requestsTool ? "tool_calls" : "stop",
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        },
        { headers: { "X-Request-ID": requestId } }
      );
    })
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe("trusted GG product adapter", () => {
  it("forwards an exact spending ceiling under the existing workload authority", async () => {
    await gatewayFetch(
      { ...context, maxCostMills: "0.125000000000000001" },
      "/v1/chat/completions",
      {
        method: "POST",
        body: JSON.stringify({ model: "fixture/model", messages: [] }),
      },
      "capped-request"
    );
    expect(submitted).toHaveLength(1);
    const headers = new Headers(submitted[0].headers);
    expect(headers.get("x-gg-max-cost-mills")).toBe("0.125000000000000001");
    expect(headers.get("idempotency-key")).toBe("capped-request");
    expect(headers.get("x-grida-workload-key-id")).toBe("product-test");
  });

  it.each(["-1", "1e3", "01", "1.", "1.0000000000000000001"])(
    "rejects malformed authority before a Gateway request: %s",
    async (maxCostMills) => {
      await expect(
        gatewayFetch({ ...context, maxCostMills }, "/v1/chat/completions", {
          method: "POST",
          body: "{}",
        })
      ).rejects.toBeInstanceOf(GatewayProductError);
      expect(submitted).toHaveLength(0);
    }
  );
  it("uses one submission and authoritative financial metadata", async () => {
    const r = await generateText({
      model: gatewayLanguageModel("openai/gpt-5.6-luna"),
      prompt: "hello",
      maxOutputTokens: 32,
      providerOptions: opts,
    });
    expect(r.text).toBe("hello");
    expect(gatewayCostMills(r.finalStep.providerMetadata)).toBe(0.25);
    expect(submitted).toHaveLength(1);
    expect(
      new Headers(submitted[0].headers).get("Idempotency-Key")
    ).toBeTruthy();
  });
  it.each([
    { usage: undefined, expected: [] },
    { usage: {}, expected: [] },
    {
      usage: {
        completion_tokens: 7,
        prompt_tokens_details: { cached_tokens: 0 },
      },
      expected: [
        { completion_tokens: 7, prompt_tokens_details: { cached_tokens: 0 } },
      ],
    },
  ])(
    "forwards only reported upstream usage: $usage",
    async ({ usage, expected }) => {
      streamUsage = usage;
      const result = await gatewayLanguageModel("openai/gpt-5.6-luna").doStream(
        {
          prompt: [
            { role: "user", content: [{ type: "text", text: "hello" }] },
          ],
          providerOptions: opts,
        }
      );
      const gatewayRequestId = new Headers(result.response?.headers).get(
        "x-request-id"
      );
      expect(gatewayRequestId).toBe(requestId);
      const encoded = await new Response(
        result.stream.pipeThrough(
          streamEncoder("openai/gpt-5.6-luna", {
            includeUsage: true,
            gatewayRequestId: gatewayRequestId ?? undefined,
          })
        )
      ).text();
      expect(encoded.endsWith("data: [DONE]\n\n")).toBe(true);
      const frames = encoded
        .split("\n\n")
        .filter((line) => line.startsWith("data: {"));
      expect(
        frames
          .map((frame) => JSON.parse(frame.slice(6)).usage)
          .filter((value) => value !== undefined)
      ).toStrictEqual(expected);
      expect(
        frames.find((frame) => frame.includes('"grida_billing"'))
      ).toContain('"charged_mills":"0.25"');
      expect(submitted).toHaveLength(1);
    }
  );
  it("preserves JSON-schema output and function-tool definitions", async () => {
    text = '{"name":"cube"}';
    const r = await generateText({
      model: gatewayLanguageModel("openai/gpt-5.6-luna"),
      instructions: "Reply as a JSON object.",
      prompt: "hello",
      providerOptions: opts,
      output: Output.object({ schema: namedObject }),
      tools: {
        inspect: {
          inputSchema: jsonSchema({
            type: "object",
            properties: {},
            additionalProperties: false,
          }),
        },
      },
    });
    expect(r.output).toEqual({ name: "cube" });
    const body = JSON.parse(submitted[0].body as string);
    expect(body.response_format.type).toBe("json_schema");
    expect(body.tools[0].function.name).toBe("inspect");
    expect(body.messages[0]).toEqual({
      role: "system",
      content: "Reply as a JSON object.",
    });
  });

  it("streams structured output for the playgrounds", async () => {
    text = '{"name":"cube"}';
    const result = streamText({
      model: gatewayLanguageModel("openai/gpt-5.6-luna"),
      prompt: "Name the object.",
      providerOptions: opts,
      output: Output.object({ schema: namedObject }),
    });
    const partials = await Array.fromAsync(result.partialOutputStream);

    expect(partials.at(-1)).toEqual({ name: "cube" });
    expect(await result.output).toEqual({ name: "cube" });
    expect(submitted).toHaveLength(1);
  });

  it("rejects malformed JSON after delivering available structured deltas", async () => {
    text = '{"name":"cube"';
    const result = streamText({
      model: gatewayLanguageModel("openai/gpt-5.6-luna"),
      prompt: "Name the object.",
      providerOptions: opts,
      output: Output.object({ schema: namedObject }),
    });

    const partials = await Array.fromAsync(result.partialOutputStream);
    expect(partials.at(-1)).toEqual({ name: "cube" });
    await expect(result.output).rejects.toMatchObject({
      name: "AI_NoObjectGeneratedError",
    });
    expect(submitted).toHaveLength(1);
  });

  it("executes a local tool once and sends its result to the next Gateway step", async () => {
    toolCall = true;
    const execute = vi.fn<() => string>(() => "cube");
    const result = await generateText({
      model: gatewayLanguageModel("openai/gpt-5.6-luna"),
      prompt: "Inspect the object.",
      providerOptions: opts,
      tools: {
        inspect: {
          inputSchema: jsonSchema({ type: "object", properties: {} }),
          execute,
        },
      },
      stopWhen: isStepCount(2),
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(submitted).toHaveLength(2);
    expect(JSON.parse(submitted[1].body as string).messages).toContainEqual({
      role: "tool",
      tool_call_id: "call_inspect",
      content: "cube",
    });
    expect(result.text).toBe("hello");
    expect(result.usage.totalTokens).toBe(32);
    expect(result.finalStep.usage.totalTokens).toBe(16);
  });

  it("keeps partial text and reports a truncated Gateway stream without resubmitting", async () => {
    completeStream = false;
    const result = await gatewayLanguageModel("openai/gpt-5.6-luna").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      providerOptions: opts,
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const wire = await new Response(
        result.stream.pipeThrough(
          streamEncoder("openai/gpt-5.6-luna", { includeUsage: true })
        )
      ).text();
      expect(wire).toContain('"content":"hello"');
      expect(wire).toContain('"code":"stream_error"');
      expect(wire).not.toContain("[DONE]");
      expect(submitted).toHaveLength(1);
    } finally {
      errorLog.mockRestore();
    }
  });
  it("never retries rejected or uncertain paid submissions", async () => {
    status = 503;
    await expect(
      generateText({
        model: gatewayLanguageModel("openai/gpt-5.6-luna"),
        prompt: "x",
        providerOptions: opts,
      })
    ).rejects.toBeInstanceOf(GatewayProductError);
    expect(submitted).toHaveLength(1);
    vi.mocked(fetch).mockRejectedValue(new Error("network"));
    await expect(
      generateText({
        model: gatewayLanguageModel("openai/gpt-5.6-luna"),
        prompt: "x",
        providerOptions: opts,
      })
    ).rejects.toMatchObject({
      code: "submission_uncertain",
      isRetryable: false,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("keeps delivered content when a subsequent charge read is unavailable", async () => {
    statusUnavailable = true;
    const r = await generateText({
      model: gatewayLanguageModel("openai/gpt-5.6-luna"),
      prompt: "x",
      providerOptions: opts,
    });
    expect(r.text).toBe("hello");
    expect(gatewayCostMills(r.finalStep.providerMetadata)).toBeUndefined();
    expect(r.finalStep.providerMetadata?.gg).toMatchObject({
      requestId,
      billingStatus: "pending",
      chargedMills: null,
    });
    expect(submitted).toHaveLength(1);
  });
  it("cancels an in-flight status read without submitting paid work again", async () => {
    const controller = new AbortController();
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      const signal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    });
    const waiting = gatewayWait(context, requestId, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(GatewayProductError);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain(
      `/jobs/${requestId}`
    );
    expect(submitted).toHaveLength(0);
  });
  it.each([0, -1, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid organization %s before network",
    async (id) => {
      await expect(
        gatewayFetch({ ...context, organizationId: id }, "/v1/videos")
      ).rejects.toMatchObject({ code: "missing_organization_id" });
      expect(fetch).not.toHaveBeenCalled();
    }
  );
  it.each([
    "http://evil.example",
    "https://user:secret@example.com",
    "https://example.com/path",
    "https://example.com/?secret=x",
  ])("rejects unsafe configured origin %s", async (origin) => {
    vi.stubEnv("GRIDA_AI_GATEWAY_ORIGIN", origin);
    await expect(gatewayFetch(context, "/v1/videos")).rejects.toThrow(
      "billing_unavailable"
    );
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    ["openai/gpt-image-2", "1024x1024", "1:1", { size: "1024x1024" }],
    [
      "google/gemini-3-pro-image",
      "1024x1024",
      "1:1",
      { size: "1K", aspect_ratio: "1:1" },
    ],
    [
      "google/gemini-3.1-flash-image-preview",
      "2048x2048",
      "1:1",
      { size: "2K", aspect_ratio: "1:1" },
    ],
    [
      "xai/grok-imagine-image-2.0",
      "2048x2048",
      "1:1",
      { size: "2k", aspect_ratio: "1:1" },
    ],
    ["recraft/recraft-v4.1", "1024x1024", "1:1", { size: "square_hd" }],
    ["bfl/flux-2-pro", undefined, "1:1", { size: "1024x1024" }],
  ] as const)(
    "maps native geometry for %s",
    async (model, size, aspect, expected) => {
      await gatewayImageModel(model).doGenerate({
        ...imageDefaults,
        prompt: "x",
        n: 1,
        size,
        aspectRatio: aspect,
        providerOptions: opts,
      });
      expect(JSON.parse(submitted[0].body as string)).toMatchObject(expected);
      expect(JSON.parse(submitted[0].body as string).aspect_ratio).toBe(
        "aspect_ratio" in expected ? expected.aspect_ratio : undefined
      );
    }
  );
  it("sends an image batch once and keeps edit bytes transient", async () => {
    const r = await generateImage({
      model: gatewayImageModel("openai/gpt-image-2"),
      prompt: {
        text: "edit",
        images: [Uint8Array.from(Buffer.from(png, "base64"))],
      },
      n: 2,
      providerOptions: opts,
    });
    expect(r.images).toHaveLength(2);
    expect(submitted).toHaveLength(1);
    expect(submitted[0].body).toBeInstanceOf(FormData);
    expect((submitted[0].body as FormData).getAll("image")).toHaveLength(1);
  });
  it("rejects unsupported size or format before dispatch", async () => {
    await expect(
      gatewayImageModel("recraft/recraft-v4.1").doGenerate({
        ...imageDefaults,
        prompt: "x",
        n: 1,
        size: "333x444",
        providerOptions: opts,
      })
    ).rejects.toMatchObject({ code: "unsupported_image_size" });
    await expect(
      gatewayImageModel("openai/gpt-image-2").doGenerate({
        ...imageDefaults,
        prompt: "x",
        n: 1,
        providerOptions: { ...opts, openai: { output_format: "jpeg" } },
      })
    ).rejects.toMatchObject({ code: "unsupported_image_format" });
    expect(fetch).not.toHaveBeenCalled();
  });
});
