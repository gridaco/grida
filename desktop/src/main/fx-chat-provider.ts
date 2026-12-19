// GRIDA-SEC-004 / GRIDA-SEC-014 — Main owns FX media provider credentials and egress.
import { createHmac } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { ImageClient, ProviderHttp } from "@grida/ai";
import type { ModelCatalogueSnapshot } from "@grida/ai/model-catalogue";
import type { HostedCapabilityRequest, HostedRouteEntry } from "@grida/fx";
import type { FxMediaSdk } from "./fx-extension";
import type { ImageGenerationProvider } from "./native-image-generation";
import { NativeChatOutputs } from "./native-chat-outputs";

const OPENROUTER_IMAGES = "https://openrouter.ai/api/v1/images";
const VERCEL_IMAGES = "https://ai-gateway.vercel.sh/v4/ai/image-model";
export const OPENROUTER_VIDEOS = "https://openrouter.ai/api/v1/videos";
const JOB_ID = /^[A-Za-z0-9_-]{1,160}$/;
const JSON_BYTES = 64 * 1024;
const FRAMES = 4;

const REFUSED = {
  outcome: "refused",
  reason: "The original media funding is unavailable",
} as const;
const ROUTE_UNAVAILABLE = {
  outcome: "refused",
  reason: "The selected media route is unavailable",
} as const;
const UNREACHABLE = {
  outcome: "unreachable",
  reason:
    "The accepted video could not be collected. Use Collect result on its command to check the same job.",
} as const;

export namespace FxChatProvider {
  export function fundingId(
    salt: Buffer,
    provider: ImageGenerationProvider,
    key: string
  ) {
    return createHmac("sha256", salt)
      .update(JSON.stringify(["desktop-chat-image-key-v1", provider, key]))
      .digest("hex");
  }

  type Call = {
    readonly key: string;
    readonly route: { readonly id: string };
    readonly request: Readonly<Record<string, unknown>>;
    readonly files: ReadonlyMap<
      string,
      { digest: string; kind: string; size: number }
    >;
  };
  export type Inputs = (call: Call) => Promise<
    | {
        request: HostedCapabilityRequest;
        references?: readonly string[];
        referenceBinding?: string;
      }
    | { outcome: "refused"; reason: string }
    | undefined
  >;

  export function bind(
    sdk: FxMediaSdk,
    route: HostedRouteEntry,
    provider: ImageGenerationProvider,
    source: HostedCapabilityRequest | Inputs | undefined,
    dispatch: (
      url: string,
      method: "GET" | "POST",
      signal: AbortSignal,
      body?: Buffer,
      headers?: Headers
    ) => Promise<Response | null>,
    key: string,
    catalogue?: ModelCatalogueSnapshot
  ) {
    const inputs: Inputs = async (call) =>
      typeof source === "function"
        ? source(call)
        : source && { request: source };
    const suffix = `@${provider}`;
    const wireModel = route.route.endsWith(suffix)
      ? route.route.slice(0, -suffix.length)
      : undefined;
    if (route.capability === "video.generate") {
      return sdk.adapter({
        version: 1,
        jobs: ["video.generate"],
        async submit(call) {
          const input = await inputs(call);
          if (input && "outcome" in input) return input;
          const request = input?.request;
          if (request?.capability !== "video.generate") return REFUSED;
          if (
            provider !== "openrouter" ||
            !wireModel ||
            call.route.id !== route.route ||
            request.route !== route.route
          )
            return ROUTE_UNAVAILABLE;
          const { prompt, duration, resolution } = request.inputs;
          const response = await dispatch(
            OPENROUTER_VIDEOS,
            "POST",
            call.signal,
            Buffer.from(
              JSON.stringify({
                model: wireModel,
                prompt,
                duration,
                aspect_ratio: request.inputs.aspect_ratio ?? "16:9",
                resolution,
              })
            )
          ).catch(() => undefined);
          if (response === null) return REFUSED;
          const job = response?.ok
            ? await json(response, call.signal).catch(() => undefined)
            : undefined;
          if (response && !response.ok) await response.body?.cancel();
          if (!job || !isJobId(job.id))
            return {
              outcome: "uncertain",
              reason: "OpenRouter did not confirm the video submission",
            };
          return { outcome: "accepted", handle: { id: job.id } };
        },
        async collect(call) {
          const id = call.handle?.id;
          if (call.route.id !== route.route) return UNREACHABLE;
          return collectVideo(
            id,
            (url, signal) => dispatch(url, "GET", signal),
            call.signal
          );
        },
      });
    }

    return sdk.adapter({
      version: 1,
      requests: ["image.generate"],
      async send(call) {
        const input = await inputs(call);
        if (input && "outcome" in input) return input;
        const { request, references, referenceBinding } = input ?? {};
        if (request?.capability !== "image.generate") return REFUSED;
        if (
          !wireModel ||
          call.route.id !== route.route ||
          request.route !== route.route
        )
          return ROUTE_UNAVAILABLE;
        const { prompt, output_format, background } = request.inputs;
        const url =
          provider === "openrouter" ? OPENROUTER_IMAGES : VERCEL_IMAGES;
        const send = async (body: Buffer) => {
          const result = await dispatch(url, "POST", call.signal, body);
          if (!result) throw new Error("media_provider_unavailable");
          return result;
        };
        try {
          if (output_format === "gif") {
            if (provider !== "openrouter" || references?.length)
              return ROUTE_UNAVAILABLE;
            const response = await send(
              Buffer.from(
                JSON.stringify({
                  model: wireModel,
                  prompt,
                  n: 1,
                  output_format,
                  frame_count: FRAMES,
                  ...(request.inputs.size &&
                    request.inputs.size !== "auto" && {
                      size: request.inputs.size,
                    }),
                })
              )
            );
            if (!response.ok) {
              await response.body?.cancel();
              throw new Error("media_image_failed");
            }
            const value: unknown = JSON.parse(
              (await read(response, 96 * 1024 * 1024, call.signal)).toString(
                "utf8"
              )
            );
            const data = (value as { data?: { b64_json?: unknown }[] })?.data;
            if (
              !Array.isArray(data) ||
              data.length !== 1 ||
              typeof data[0]?.b64_json !== "string"
            )
              throw new Error("media_image_invalid");
            const bytes = Buffer.from(data[0].b64_json, "base64");
            return {
              outcome: "answered",
              files: { image: { bytes, kind: "image/gif" } },
            };
          }
          if (!catalogue) return REFUSED;
          const modelId = route.model_id;
          if (!modelId) return ROUTE_UNAVAILABLE;
          const binding = references?.length
            ? (referenceBinding ?? wireModel)
            : wireModel;
          const image = await new ImageClient({
            keys: { get: (id) => (id === provider ? key : null) },
            runtime_catalogue: async () => catalogue,
            http: new ProviderHttp({
              request: async (input, init) => {
                const outgoing = new Request(input, init);
                if (
                  outgoing.url !== url ||
                  outgoing.method !== "POST" ||
                  outgoing.headers.get("authorization") !== `Bearer ${key}` ||
                  (provider === "vercel" &&
                    (outgoing.headers.get("ai-model-id") !== binding ||
                      outgoing.headers.get(
                        "ai-image-model-specification-version"
                      ) !== "4"))
                )
                  throw new Error("media_image_destination_denied");
                const response = await dispatch(
                  url,
                  "POST",
                  call.signal,
                  Buffer.from(await outgoing.arrayBuffer()),
                  outgoing.headers
                );
                if (!response) throw new Error("media_provider_unavailable");
                return boundedResponse(response, 96 * 1024 * 1024);
              },
              download: async () => {
                throw new Error("media_image_download_unavailable");
              },
            }),
          }).resolve({
            model_id: modelId,
            provider,
            background,
            references: !!references?.length,
          });
          if (image.binding_id !== binding) return ROUTE_UNAVAILABLE;
          const {
            images: [file],
          } = await image.generate({
            prompt,
            n: 1,
            background,
            ...(references && { references }),
            ...(request.inputs.size &&
              /^\d{2,5}x\d{2,5}$/.test(request.inputs.size) && {
                size: request.inputs.size as `${number}x${number}`,
              }),
            signal: call.signal,
          });
          if (!file || file.media_type !== "image/png")
            throw new Error("media_image_invalid");
          return {
            outcome: "answered",
            files: { image: { bytes: file.data, kind: "image/png" } },
          };
        } catch {
          // Dispatch can throw after the request reached the provider. FX must not retry it.
          return {
            outcome: "failed",
            reason: "The selected image route could not complete the request",
            retryable: false,
          };
        }
      },
    });
  }

  /** Poll and download only the accepted provider job. */
  export async function collectVideo(
    id: unknown,
    get: (url: string, signal: AbortSignal) => Promise<Response | null>,
    source: AbortSignal
  ) {
    if (!isJobId(id)) return UNREACHABLE;
    const url = `${OPENROUTER_VIDEOS}/${id}`;
    // Match the OpenRouter video collection window used by the media client.
    const deadline = AbortSignal.timeout(300_000);
    const signal = AbortSignal.any([source, deadline]);
    try {
      // A bounded wait lets FX retain the accepted job for a later collect.
      for (;;) {
        const response = await get(url, signal).catch(() => undefined);
        if (!response?.ok) {
          await response?.body?.cancel();
          // A temporary status-read failure is safe to retry on this accepted job.
          if (
            response === undefined ||
            response?.status === 429 ||
            (response && response.status >= 500)
          ) {
            await setTimeout(10_000, undefined, { signal });
            continue;
          }
          return UNREACHABLE;
        }
        const job = await json(response, signal);
        if (job.id !== id) return UNREACHABLE;
        if (job.status === "completed") {
          const result = await get(`${url}/content?index=0`, signal);
          if (
            !result?.ok ||
            result.headers.get("content-type")?.split(";")[0] !== "video/mp4"
          ) {
            await result?.body?.cancel();
            return UNREACHABLE;
          }
          const bytes = await read(
            result,
            NativeChatOutputs.maxVideoBytes,
            signal
          );
          return {
            outcome: "answered" as const,
            files: { video: { bytes, kind: "video/mp4" } },
            costUsd: jobCost(job.usage),
          };
        }
        if (["failed", "cancelled", "expired"].includes(String(job.status)))
          return {
            outcome: "ended" as const,
            reason: "OpenRouter ended the video job",
          };
        if (job.status !== "pending" && job.status !== "in_progress")
          return UNREACHABLE;
        await setTimeout(10_000, undefined, { signal });
      }
    } catch {
      return deadline.aborted
        ? {
            outcome: "unreachable" as const,
            reason:
              "Video collection timed out. Use Collect result on its command to check the same job.",
          }
        : UNREACHABLE;
    }
  }

  export function isJobId(value: unknown): value is string {
    return (
      typeof value === "string" && value !== "models" && JOB_ID.test(value)
    );
  }

  function jobCost(usage: unknown) {
    const cost = (usage as { cost?: unknown } | undefined)?.cost;
    return typeof cost === "number" && Number.isFinite(cost) && cost >= 0
      ? cost
      : undefined;
  }

  async function json(response: Response, signal: AbortSignal) {
    const value: unknown = JSON.parse(
      (await read(response, JSON_BYTES, signal)).toString("utf8")
    );
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("media_provider_reply_invalid");
    return value as Record<string, unknown>;
  }

  function boundedResponse(response: Response, max: number): Response {
    if (!response.body) return response;
    let size = 0;
    return new Response(
      response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, stream) {
            size += chunk.byteLength;
            if (size > max)
              stream.error(new Error("media_provider_reply_too_large"));
            else stream.enqueue(chunk);
          },
        })
      ),
      {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      }
    );
  }

  async function read(
    response: Response,
    max: number,
    signal: AbortSignal
  ): Promise<Buffer> {
    signal.throwIfAborted();
    const result = Buffer.from(
      await boundedResponse(response, max).arrayBuffer()
    );
    signal.throwIfAborted();
    return result;
  }
}
