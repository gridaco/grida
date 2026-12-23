// GRIDA-SEC-004 / GRIDA-SEC-014 — FX uses the selected key through Main's admitted egress.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ImageClient, ProviderHttp } from "@grida/ai";
import { VisualModels } from "@grida/ai/catalogue";
import type { ModelCatalogueSnapshot } from "@grida/ai/model-catalogue";
import { ProviderCredentialStore } from "@grida/auth/providers";
import { FxImageCall } from "./fx-image-call";
import { imageFundingSalt } from "./native-image-routes";
import type { NativeProviderNetwork } from "./native-provider-egress";

const PANEL_MODEL = "openai/gpt-image-2.5-sunburst";
const OPENROUTER_IMAGES = "https://openrouter.ai/api/v1/images";
const MAX_RESPONSE_BYTES = 96 * 1024 * 1024;
const UNAVAILABLE = { kind: "refused", code: "provider_unavailable" } as const;

export namespace FxByokImage {
  export async function open(options: {
    readonly resourcesPath: string;
    readonly directory: string;
    readonly providerHome: string;
    readonly catalogue: () => ModelCatalogueSnapshot;
    readonly network: () => Promise<NativeProviderNetwork>;
  }) {
    const { resourcesPath, directory, providerHome } = options;
    const salt = await imageFundingSalt(directory);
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
        } = request;
        if (
          provider !== "openrouter" ||
          modelId !== PANEL_MODEL ||
          quality !== "max" ||
          (size !== undefined && size !== "1024x1024") ||
          (background !== undefined && background !== "auto") ||
          // Leave room for the route and fields in FX's 32 KiB hosted request.
          !prompt.isWellFormed() ||
          !/\P{White_Space}/u.test(prompt) ||
          Buffer.byteLength(JSON.stringify(prompt)) > 24 * 1024
        )
          return;
        const key = await store.read(provider);
        const wireKey = key?.trim();
        if (!key || !wireKey || !matchesCredential(credential, wireKey))
          return UNAVAILABLE;
        // Status only needs the original installation and credential authority.
        const fundingId = createHmac("sha256", salt)
          .update(wireKey)
          .digest("hex");
        if (!quote) return { fundingId };

        const current = () => {
          const selected = VisualModels.image(
            options.catalogue(),
            modelId,
            provider,
            false,
            background
          );
          return (
            selected?.model_id === modelId && selected.binding_id === bindingId
          );
        };
        if (!current()) return UNAVAILABLE;
        // The built-in FX forecast covers only the canonical provider ID.
        if (bindingId !== modelId) return;
        const route = `${modelId}@${provider}` as const;
        const forecast = await quote({ route, prompt, size, background });
        if (!current()) return UNAVAILABLE;
        if (!forecast) return;

        const network = await options.network();
        let refused = false;
        const http = new ProviderHttp({
          request: async (input, init) => {
            const outgoing = new Request(input, init);
            if (
              outgoing.url !== OPENROUTER_IMAGES ||
              outgoing.method !== "POST" ||
              outgoing.headers.get("authorization") !== `Bearer ${wireKey}`
            )
              throw new Error("native_image_destination_denied");
            const body = Buffer.from(await outgoing.arrayBuffer());
            if (body.byteLength > 32 * 1024)
              throw new Error("native_image_input_too_large");
            let pending: Promise<Response | null> | undefined;
            const admitted = await store.admit(provider, key, () => {
              if (outgoing.signal.aborted) return false;
              // The catalogue can refresh during FX preparation. Check again
              // inside the credential lock, immediately before sending.
              if (!current()) return false;
              const send = network.prepare(outgoing.url, outgoing.headers);
              if (!send) return false;
              pending = send(body, outgoing.signal);
              void pending.catch(() => {});
              return true;
            });
            if (!admitted && !pending && !outgoing.signal.aborted)
              refused = true;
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
          runtime_catalogue: async () => options.catalogue(),
        })
          .resolve({ model_id: modelId, provider, background })
          .catch((error) => {
            if (error instanceof ImageClient.Failure) return null;
            throw error;
          });
        if (image?.model_id !== modelId || image.binding_id !== bindingId)
          return UNAVAILABLE;
        return {
          fundingId,
          refused: () => refused,
          adapter: {
            version: 1,
            forecast,
            ...(size && { features: ["exact_size"] as const }),
            check: (signal) =>
              !signal.aborted && store.admit(provider, key, current),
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
                if (refused)
                  return {
                    outcome: "refused",
                    reason: "Selected image provider unavailable",
                  };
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
