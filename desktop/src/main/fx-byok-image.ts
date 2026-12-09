// GRIDA-SEC-004 / GRIDA-SEC-014 — FX uses the selected key through Main's admitted egress.
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { ImageClient, ProviderHttp } from "@grida/ai";
import { bundledModelCatalogue } from "@grida/ai/catalogue";
import { ProviderCredentialStore } from "@grida/auth/providers";
import { FxImageCall } from "./fx-image-call";
import { requirePrivateDirectory } from "./native-agent-hooks";
import type { NativeProviderNetwork } from "./native-provider-egress";

const CHAT_MODEL = "openai/gpt-image-2.6-sunburst";
const PANEL_MODEL = "openai/gpt-image-2.5-sunburst";
const PROVIDER_URLS = {
  openrouter: "https://openrouter.ai/api/v1/images",
  vercel: "https://ai-gateway.vercel.sh/v4/ai/image-model",
} as const;
// Both gateways list $5/M text input and $30/M image output. Allow up to
// 8 KiB of text and 23,719 output tokens for one still image across the
// documented size and quality range. FX records this estimate for admission.
// https://developers.openai.com/api/docs/guides/image-generation#calculating-costs
const CHAT_FORECAST = { lowUsd: 0, highUsd: 0.76 };
const MAX_RESPONSE_BYTES = 96 * 1024 * 1024;

export namespace FxByokImage {
  export async function open(options: {
    readonly resourcesPath: string;
    readonly directory: string;
    readonly providerHome: string;
    readonly network: () => Promise<NativeProviderNetwork>;
  }) {
    const { resourcesPath, directory, providerHome } = options;
    await fs
      .mkdir(directory, { mode: 0o700 })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    await requirePrivateDirectory(directory);
    const salt = await fundingSalt(directory);
    const store = new ProviderCredentialStore({ home: providerHome });
    return FxImageCall.open({
      resourcesPath,
      directory,
      async bind(request, quote) {
        const {
          modelId,
          bindingId,
          quality,
          size,
          background,
          prompt,
          credential,
          provider,
          chat,
        } = request;
        if (
          bindingId !== modelId ||
          (background !== undefined && background !== "auto") ||
          // Leave room for the route and fields in FX's 32 KiB hosted request.
          !prompt.isWellFormed() ||
          !/\P{White_Space}/u.test(prompt) ||
          Buffer.byteLength(JSON.stringify(prompt)) > 24 * 1024
        )
          return;
        if (chat) {
          if (
            modelId !== CHAT_MODEL ||
            quality !== undefined ||
            size !== undefined
          )
            return;
        } else if (
          provider !== "openrouter" ||
          modelId !== PANEL_MODEL ||
          quality !== "max" ||
          (size !== undefined && size !== "1024x1024")
        )
          return;

        const key = await store.read(provider);
        const wireKey = key?.trim();
        if (!key || !wireKey || !matchesCredential(credential, wireKey))
          return { kind: "refused", code: "provider_unavailable" } as const;
        const route = `${modelId}@${provider}` as const;
        const forecast = chat
          ? CHAT_FORECAST
          : await quote({ route, prompt, size, background });
        if (!forecast) return;

        const network = await options.network();
        const http = new ProviderHttp({
          request: async (input, init) => {
            const outgoing = new Request(input, init);
            if (
              outgoing.url !== PROVIDER_URLS[provider] ||
              outgoing.method !== "POST" ||
              outgoing.headers.get("authorization") !== `Bearer ${wireKey}` ||
              (provider === "vercel" &&
                (outgoing.headers.get("ai-model-id") !== bindingId ||
                  outgoing.headers.get(
                    "ai-image-model-specification-version"
                  ) !== "4"))
            )
              throw new Error("native_image_destination_denied");
            const body = Buffer.from(await outgoing.arrayBuffer());
            if (body.byteLength > 32 * 1024)
              throw new Error("native_image_input_too_large");
            let pending: Promise<Response | null> | undefined;
            const admitted = await store.admit(provider, key, () => {
              if (outgoing.signal.aborted) return false;
              const send = network.prepare(outgoing.url, outgoing.headers);
              if (!send) return false;
              pending = send(body, outgoing.signal);
              void pending.catch(() => {});
              return true;
            });
            const response = admitted && pending ? await pending : null;
            if (!response) throw new Error("native_image_provider_unavailable");
            return boundedResponse(response);
          },
          download: async () => {
            throw new Error("native_image_download_unavailable");
          },
        });
        const image = await new ImageClient({
          keys: {
            get: async (id) => (id === provider ? wireKey : null),
          },
          http,
          ...(chat && {
            runtime_catalogue: async () => bundledModelCatalogue(),
          }),
        }).resolve({ model_id: modelId, provider });
        if (image.binding_id !== bindingId) return;
        // Bind the original local operation to the selected credential in this installation.
        const fundingId = createHmac("sha256", salt)
          .update(wireKey)
          .digest("hex");
        return {
          fundingId,
          adapter: {
            version: 1,
            forecast,
            ...(size && { features: ["exact_size"] as const }),
            check: (signal) =>
              !signal.aborted && store.admit(provider, key, () => true),
            async send(call) {
              if (
                !call.networkAllowed ||
                call.route.id !== route ||
                call.request.prompt !== prompt ||
                (call.request.size ?? "auto") !== (size ?? "auto") ||
                (call.request.background ?? "auto") !== "auto"
              ) {
                return {
                  outcome: "refused",
                  reason: "Selected image provider unavailable",
                };
              }
              try {
                const {
                  images: [result],
                } = await image.generate({
                  prompt,
                  n: 1,
                  ...(quality && { quality }),
                  ...(size && { size }),
                  signal: call.signal,
                });
                return {
                  outcome: "answered",
                  files: {
                    image: { bytes: result.data, kind: result.media_type },
                  },
                };
              } catch {
                return {
                  outcome: "failed",
                  reason: "Image submission could not be confirmed",
                  retryable: false,
                };
              }
            },
          },
        };
      },
    });
  }

  function matchesCredential(
    credential: Readonly<{ nonce: string; proof: string }>,
    key: string
  ) {
    const expected = createHash("sha256")
      .update(`grida-desktop-image-key-v1\0${credential.nonce}\0${key}`)
      .digest("hex");
    return (
      credential.proof.length === expected.length &&
      timingSafeEqual(Buffer.from(credential.proof), Buffer.from(expected))
    );
  }

  async function fundingSalt(directory: string): Promise<Buffer> {
    const filename = path.join(directory, "funding-salt");
    await fs
      .writeFile(filename, randomBytes(32), { flag: "wx", mode: 0o600 })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    const file = await fs.open(
      filename,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.uid !== process.geteuid?.() ||
        (stat.mode & 0o7777) !== 0o600 ||
        stat.size !== 32
      )
        throw new Error("native_image_funding_scope_invalid");
      const salt = await file.readFile();
      if (salt.length !== 32)
        throw new Error("native_image_funding_scope_invalid");
      return salt;
    } finally {
      await file.close();
    }
  }

  function boundedResponse(response: Response): Response {
    if (!response.body) return response;
    let size = 0;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, output) {
          size += chunk.byteLength;
          if (size > MAX_RESPONSE_BYTES) {
            output.error(new Error("native_image_result_too_large"));
            return;
          }
          output.enqueue(chunk);
        },
      })
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
}
