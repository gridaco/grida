// GRIDA-SEC-006 — see /SECURITY.md
// GRIDA-GG: gateway — see docs/wg/platform/hosted-ai.md
/**
 * Translates between OpenAI chat completions and AI SDK provider messages.
 *
 * The codec works with `doGenerate` and `doStream` call options and results.
 * Caller-defined tool schemas pass through without validation, and streamed
 * tool arguments keep their original bytes. The selected provider owns
 * admission and metering.
 *
 * Tool-call wire contracts
 * - Decode parses arguments for provider prompts. Encode copies argument
 *   strings verbatim from provider results.
 * - Provider tool results require a name. Decode recovers it from prior
 *   assistant `tool_calls` and rejects an unknown `tool_call_id`.
 * - The client uses `id` and `function.name` from the first `tool_calls`
 *   delta for each index to assemble the arguments across later deltas.
 *
 * Pure codec — no IO, no billing, no auth. Pinned by `codec.test.ts`
 * and driven end-to-end by the route contract tests with
 * `@ai-sdk/openai-compatible` as the client.
 */
import type {
  JSONSchema7,
  LanguageModelV4CallOptions,
  LanguageModelV4FilePart,
  LanguageModelV4FinishReason,
  LanguageModelV4FunctionTool,
  LanguageModelV4GenerateResult,
  LanguageModelV4Message,
  LanguageModelV4StreamPart,
  LanguageModelV4ToolChoice,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";
import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  GatewayBillingReceipt,
  WireFinishReason,
  WireResponseToolCall,
  WireUsage,
} from "./wire";

/** Request-shape failure the routes map to an OpenAI 400 envelope. */
export class WireDecodeError extends Error {}

export type DecodedChatRequest = {
  callOptions: Omit<LanguageModelV4CallOptions, "providerOptions">;
  stream: boolean;
  includeUsage: boolean;
};

// ---------------------------------------------------------------------------
// Decode OpenAI requests into provider call options
// ---------------------------------------------------------------------------

export function decodeRequest(req: ChatCompletionRequest): DecodedChatRequest {
  const prompt = decodeMessages(req.messages);

  const tools = req.tools?.map(
    (tool): LanguageModelV4FunctionTool => ({
      type: "function",
      name: tool.function.name,
      description: tool.function.description ?? undefined,
      // Passthrough, unvalidated — the JSON Schema body is the model's
      // contract with the caller, not ours.
      inputSchema: (tool.function.parameters ?? {}) as JSONSchema7,
    })
  );

  let toolChoice: LanguageModelV4ToolChoice | undefined;
  if (req.tool_choice != null) {
    if (typeof req.tool_choice === "string") {
      toolChoice = { type: req.tool_choice };
    } else {
      toolChoice = { type: "tool", toolName: req.tool_choice.function.name };
    }
  }

  let responseFormat: LanguageModelV4CallOptions["responseFormat"];
  if (req.response_format?.type === "json_object") {
    responseFormat = { type: "json" };
  } else if (req.response_format?.type === "json_schema") {
    responseFormat = {
      type: "json",
      schema: (req.response_format.json_schema.schema ?? undefined) as
        | JSONSchema7
        | undefined,
      name: req.response_format.json_schema.name ?? undefined,
      description: req.response_format.json_schema.description ?? undefined,
    };
  } else if (req.response_format?.type === "text") {
    responseFormat = { type: "text" };
  }

  return {
    callOptions: {
      prompt,
      maxOutputTokens: req.max_completion_tokens ?? req.max_tokens ?? undefined,
      temperature: req.temperature ?? undefined,
      topP: req.top_p ?? undefined,
      frequencyPenalty: req.frequency_penalty ?? undefined,
      presencePenalty: req.presence_penalty ?? undefined,
      stopSequences:
        req.stop == null
          ? undefined
          : Array.isArray(req.stop)
            ? req.stop
            : [req.stop],
      seed: req.seed ?? undefined,
      responseFormat,
      tools,
      toolChoice,
    },
    stream: req.stream === true,
    includeUsage: req.stream_options?.include_usage === true,
  };
}

function decodeMessages(
  messages: ChatCompletionRequest["messages"]
): LanguageModelV4Message[] {
  // OpenAI `tool` messages carry no tool name — reconstruct from the
  // assistant turns seen so far.
  const toolNameById = new Map<string, string>();
  const prompt: LanguageModelV4Message[] = [];

  for (const message of messages) {
    switch (message.role) {
      case "system": {
        prompt.push({ role: "system", content: message.content });
        break;
      }
      case "user": {
        prompt.push({
          role: "user",
          content: decodeUserContent(message.content),
        });
        break;
      }
      case "assistant": {
        const content: Extract<
          LanguageModelV4Message,
          { role: "assistant" }
        >["content"] = [];
        if (message.reasoning_content) {
          content.push({ type: "reasoning", text: message.reasoning_content });
        }
        if (message.content) {
          content.push({ type: "text", text: message.content });
        }
        for (const call of message.tool_calls ?? []) {
          toolNameById.set(call.id, call.function.name);
          content.push({
            type: "tool-call",
            toolCallId: call.id,
            toolName: call.function.name,
            input: parseToolArguments(call.function.arguments),
          });
        }
        prompt.push({ role: "assistant", content });
        break;
      }
      case "tool": {
        const toolName = toolNameById.get(message.tool_call_id);
        if (!toolName) {
          throw new WireDecodeError(
            `tool message references unknown tool_call_id "${message.tool_call_id}"`
          );
        }
        prompt.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: message.tool_call_id,
              toolName,
              output: { type: "text", value: message.content },
            },
          ],
        });
        break;
      }
    }
  }
  return prompt;
}

function decodeUserContent(
  content: string | Array<{ type: string } & Record<string, unknown>>
): Extract<LanguageModelV4Message, { role: "user" }>["content"] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  return content.map((part) => {
    switch (part.type) {
      case "text":
        return { type: "text" as const, text: part.text as string };
      case "image_url": {
        const url = (part.image_url as { url: string }).url;
        return decodeImageUrl(url);
      }
      default:
        throw new WireDecodeError(
          `unsupported content part type "${part.type}"`
        );
    }
  });
}

const DATA_URL = /^data:([^;,]+);base64,([\s\S]*)$/;

function decodeImageUrl(url: string): LanguageModelV4FilePart {
  const dataMatch = DATA_URL.exec(url);
  if (dataMatch) {
    return {
      type: "file",
      mediaType: dataMatch[1]!,
      data: { type: "data", data: dataMatch[2]! },
    };
  }
  // Reject remote URLs. Passing one through as a file part lets the AI SDK
  // fetch it SERVER-SIDE when the provider doesn't declare it supported — an
  // SSRF surface behind this authenticated seam. v1 accepts inline `data:`
  // images only (the desktop sidecar sends base64), mirroring the hosted
  // video route's text-to-video-only posture.
  throw new WireDecodeError(
    "image_url must be a data: URL — remote URLs are not accepted"
  );
}

/**
 * History tool-call arguments arrive as JSON strings. Providers expect the
 * parsed value and re-serialize it when building upstream requests.
 * An unparseable string is passed through as-is rather than crashing —
 * degraded fidelity beats a hard failure on a forwardable value.
 */
function parseToolArguments(args: string): unknown {
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

// ---------------------------------------------------------------------------
// Encode provider results as OpenAI responses
// ---------------------------------------------------------------------------

export function encodeUsage(
  usage: LanguageModelV4Usage
): WireUsage | undefined {
  const { total: prompt, cacheRead } = usage.inputTokens;
  const { total: completion, reasoning } = usage.outputTokens;
  if (
    [prompt, completion, cacheRead, reasoning].every(
      (count) => count === undefined
    )
  ) {
    return undefined;
  }
  return {
    ...(prompt !== undefined ? { prompt_tokens: prompt } : {}),
    ...(completion !== undefined ? { completion_tokens: completion } : {}),
    ...(prompt !== undefined && completion !== undefined
      ? { total_tokens: prompt + completion }
      : {}),
    ...(cacheRead !== undefined
      ? { prompt_tokens_details: { cached_tokens: cacheRead } }
      : {}),
    ...(reasoning !== undefined
      ? { completion_tokens_details: { reasoning_tokens: reasoning } }
      : {}),
  };
}

export function encodeFinishReason(
  reason: LanguageModelV4FinishReason
): WireFinishReason {
  switch (reason.unified) {
    case "length":
      return "length";
    case "content-filter":
      return "content_filter";
    case "tool-calls":
      return "tool_calls";
    case "stop":
    case "error":
    case "interrupted":
    case "other":
      return "stop";
  }
}

export function encodeCompletion(
  modelId: string,
  result: LanguageModelV4GenerateResult
): ChatCompletionResponse {
  let text = "";
  let reasoning = "";
  const toolCalls: WireResponseToolCall[] = [];

  for (const part of result.content) {
    switch (part.type) {
      case "text":
        text += part.text;
        break;
      case "reasoning":
        reasoning += part.text;
        break;
      case "tool-call":
        // The provider result carries the raw arguments string.
        toolCalls.push({
          id: part.toolCallId,
          type: "function",
          function: { name: part.toolName, arguments: part.input },
        });
        break;
      default:
        break; // files/sources/provider-tool parts have no wire slot
    }
  }

  const usage = encodeUsage(result.usage);
  return {
    id: chunkId(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelId,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: toolCalls.length > 0 ? text || null : text,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: encodeFinishReason(result.finishReason),
      },
    ],
    ...(usage !== undefined ? { usage } : {}),
  };
}

// ---------------------------------------------------------------------------
// Encode provider streams as OpenAI SSE
// ---------------------------------------------------------------------------

function chunkId(): string {
  return `chatcmpl-${crypto.randomUUID()}`;
}

/**
 * Encodes the provider stream as OpenAI SSE.
 * - content chunks (`role` on the first content-bearing delta),
 * - `tool_calls` deltas (`index`-keyed; first frame per call carries
 *   `id` + `function.name`, per the client parser's hard requirement),
 * - a `finish_reason` chunk, then — iff requested — a `choices: []`
 *   usage chunk, then `data: [DONE]`.
 * - A provider error or interruption emits a sanitized error frame and
 *   closes the stream without `[DONE]`.
 */
export function streamEncoder(
  modelId: string,
  opts: { includeUsage: boolean; gatewayRequestId?: string }
): TransformStream<LanguageModelV4StreamPart, Uint8Array> {
  const textEncoder = new TextEncoder();
  const id = chunkId();
  const created = Math.floor(Date.now() / 1000);

  let sentRole = false;
  let errored = false;
  let finish: {
    reason: LanguageModelV4FinishReason;
    usage: LanguageModelV4Usage;
    billing?: GatewayBillingReceipt;
  } | null = null;
  const toolIndexById = new Map<string, number>();

  function frame(payload: unknown): Uint8Array {
    return textEncoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
  }

  function writeStreamError(
    controller: TransformStreamDefaultController<Uint8Array>
  ) {
    errored = true;
    controller.enqueue(
      frame({
        error: {
          message: "The model stream ended with an error.",
          type: "server_error",
          code: "stream_error",
        },
      })
    );
  }

  function contentChunk(
    delta: ChatCompletionChunk["choices"][0]["delta"]
  ): ChatCompletionChunk {
    if (!sentRole) {
      sentRole = true;
      delta = { role: "assistant", ...delta };
    }
    return {
      id,
      object: "chat.completion.chunk",
      created,
      model: modelId,
      choices: [{ index: 0, delta }],
    };
  }

  return new TransformStream<LanguageModelV4StreamPart, Uint8Array>({
    transform(part, controller) {
      if (errored) return;
      switch (part.type) {
        case "text-delta":
          controller.enqueue(frame(contentChunk({ content: part.delta })));
          break;
        case "reasoning-delta":
          controller.enqueue(
            frame(contentChunk({ reasoning_content: part.delta }))
          );
          break;
        case "tool-input-start": {
          const index = toolIndexById.size;
          toolIndexById.set(part.id, index);
          controller.enqueue(
            frame(
              contentChunk({
                tool_calls: [
                  {
                    index,
                    id: part.id,
                    type: "function",
                    function: { name: part.toolName, arguments: "" },
                  },
                ],
              })
            )
          );
          break;
        }
        case "tool-input-delta": {
          const index = toolIndexById.get(part.id);
          if (index === undefined) break;
          controller.enqueue(
            frame(
              contentChunk({
                tool_calls: [{ index, function: { arguments: part.delta } }],
              })
            )
          );
          break;
        }
        case "tool-call": {
          // Providers may emit a complete call without input-start/deltas
          // (atomic emission) — encode it as one full frame. Calls that
          // already streamed are complete client-side; skip.
          if (toolIndexById.has(part.toolCallId)) break;
          const index = toolIndexById.size;
          toolIndexById.set(part.toolCallId, index);
          controller.enqueue(
            frame(
              contentChunk({
                tool_calls: [
                  {
                    index,
                    id: part.toolCallId,
                    type: "function",
                    function: {
                      name: part.toolName,
                      arguments: part.input, // raw string, verbatim
                    },
                  },
                ],
              })
            )
          );
          break;
        }
        case "finish":
          if (part.finishReason.unified === "interrupted") {
            writeStreamError(controller);
            break;
          }
          finish = {
            reason: part.finishReason,
            usage: part.usage,
            billing: gatewayBillingReceipt(part, opts.gatewayRequestId),
          };
          break;
        case "error": {
          // Never leak upstream error detail to the wire.
          console.error(
            `[v1/ai/chat] stream error (model=${modelId}):`,
            part.error
          );
          writeStreamError(controller);
          break;
        }
        default:
          break; // stream-start / *-start / *-end / metadata / raw / files
      }
    },
    flush(controller) {
      if (errored) return; // no [DONE] after an error frame
      if (finish) {
        controller.enqueue(
          frame({
            id,
            object: "chat.completion.chunk",
            created,
            model: modelId,
            ...(finish.billing && { grida_billing: finish.billing }),
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: encodeFinishReason(finish.reason),
              },
            ],
          } satisfies ChatCompletionChunk)
        );
        const usage = opts.includeUsage ? encodeUsage(finish.usage) : undefined;
        if (usage !== undefined) {
          controller.enqueue(
            frame({
              id,
              object: "chat.completion.chunk",
              created,
              model: modelId,
              choices: [],
              usage,
            })
          );
        }
      }
      controller.enqueue(textEncoder.encode("data: [DONE]\n\n"));
    },
  });
}

function gatewayBillingReceipt(
  part: Extract<LanguageModelV4StreamPart, { type: "finish" }>,
  requestId: string | undefined
): GatewayBillingReceipt | undefined {
  const observation = part.providerMetadata?.gg;
  if (!requestId || observation?.requestId !== requestId) return;
  const amount = observation.chargedMills;
  if (
    observation.billingStatus === "settled" &&
    typeof amount === "string" &&
    amount.length <= 64 &&
    /^\d+(?:\.\d+)?$/.test(amount)
  ) {
    return {
      version: 1,
      request_id: requestId,
      status: "settled",
      charged_mills: amount,
    };
  }
  return {
    version: 1,
    request_id: requestId,
    status: "pending",
    charged_mills: null,
  };
}
