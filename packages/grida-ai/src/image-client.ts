// GRIDA-SEC-004 — explicit provider authority, separate downloads, safe operation failures.
// GRIDA-SEC-006 — scoped GG credential is re-read at use; no mint or persistent custody.
// GRIDA-GG: token — explicit GG selection never falls back to BYOK.
import { models, VisualModels } from "./catalogue";
import { InputSchema } from "./input-schema";
import { MediaInputs } from "./media-inputs";
import { MediaRoutes } from "./media-routes";
import type { ImageModelV4 } from "@ai-sdk/provider";
import { generateImage } from "ai";
import { makeImageModelFor } from "./image-byok";
import { GridaGatewayImageModel } from "./image-gg";
import { GGOperationsClient } from "./gg-operations";
import {
  GridaGatewayAuthError,
  GridaGatewayCreditsError,
  gridaGatewayOrigin,
} from "./gg";
import { liveGgMediaDeps, type GgTokenSource } from "./gg-session";
import { ProviderHttp } from "./http";
import {
  catalogViewOnMiss,
  type ModelCatalogStore,
} from "./catalogue/compat/model-catalog";
import { byokProvidersFor, OPENAI_PROJECT_PROVIDER_ID } from "./provider-ids";
import {
  GGDiscoveryStore,
  supportsGGPromptOperation,
  type GGOperation,
} from "./gg-discovery";

/** Catalogue-backed image operations. Construction supplies authority, never a default model. */
export class ImageClient {
  readonly #getKey: ImageClient.Keys["get"];
  readonly #http: ProviderHttp;
  readonly #catalog?: ModelCatalogStore;
  readonly #runtimeCatalogue?: VisualModels.Read;
  readonly #gg?: GgTokenSource;
  readonly #ggBaseUrl?: string;
  readonly #ggCatalog: GGDiscoveryStore;

  constructor(options: ImageClient.Options) {
    try {
      const { keys, http, catalog, gg, gg_base_url } = options;
      const get = keys.get;
      if (!(http instanceof ProviderHttp) || typeof get !== "function") {
        throw new ImageClient.Failure("invalid_input");
      }
      this.#getKey = get.bind(keys);
      this.#http = http;
      this.#catalog = catalog;
      this.#runtimeCatalogue = options.runtime_catalogue;
      this.#ggCatalog =
        options.gg_catalog ?? new GGDiscoveryStore({ fetch: http.request });
      if (gg !== undefined) {
        const read = gg.getAccessToken.bind(gg);
        this.#gg = { getAccessToken: read };
      }
      if (gg_base_url !== undefined) {
        this.#ggBaseUrl = gridaGatewayOrigin(gg_base_url);
      }
    } catch {
      throw new ImageClient.Failure("invalid_input");
    }
  }

  /** Resolve before reading host assets. `auto` explicitly opts into legacy BYOK order, then GG. */
  async resolve(input: ImageClient.Selection): Promise<ImageClient.Resolved> {
    try {
      const selected = selection(input);
      if (selected.provider === "gg")
        return await this.#resolveHosted(selected);
      const runtime = await this.#runtimeCatalogue?.();
      const legacy = runtime
        ? null
        : await catalogViewOnMiss(
            this.#catalog,
            (view) => !view.image.cardById(selected.model_id)
          );
      const card = legacy?.image.cardById(selected.model_id);
      if (
        runtime
          ? !Object.hasOwn(runtime.visual?.image ?? {}, selected.model_id)
          : !MediaRoutes.imageModel(card)
      ) {
        if (
          selected.provider === "auto" &&
          liveGgMediaDeps({ gg: this.#gg, gg_base_url: this.#ggBaseUrl })
        )
          return await this.#resolveHosted(selected);
        throw new ImageClient.Failure("model_unavailable");
      }
      const order =
        selected.provider === "auto"
          ? byokProvidersFor("image")
              .map((p) => p.id)
              .filter(isImageProvider)
          : [selected.provider];
      let referenceCapable = false;
      for (const provider of order) {
        const route = runtime
          ? VisualModels.image(
              runtime,
              selected.model_id,
              provider,
              selected.references,
              selected.background
            )
          : card &&
            MediaRoutes.image(
              card,
              provider,
              selected.references ?? false,
              selected.background
            );
        if (!route) continue;
        referenceCapable = true;
        if (!(await this.#key(provider))) continue;
        return this.#operation(route, selected.background);
      }
      if (
        selected.provider === "auto" &&
        !selected.references &&
        liveGgMediaDeps({ gg: this.#gg, gg_base_url: this.#ggBaseUrl })
      )
        return await this.#resolveHosted(selected);

      throw new ImageClient.Failure(
        selected.references && !referenceCapable
          ? "references_unsupported"
          : "provider_unavailable"
      );
    } catch (error) {
      throw safeFailure(error);
    }
  }

  async #resolveHosted(
    selected: ImageClient.Selection
  ): Promise<ImageClient.Resolved> {
    if (selected.references)
      throw new ImageClient.Failure("references_unsupported");
    await this.#ggCatalog.ready();
    const operation = this.#ggCatalog
      .view()
      ?.operations.find(
        (item) =>
          item.model_id === selected.model_id &&
          item.path === "/v1/images/generations" &&
          item.variant === "text" &&
          supportsGGPromptOperation(item)
      );
    if (!operation) throw new ImageClient.Failure("model_unavailable");
    const properties = operation.input_schema.properties as
      | Record<string, { enum?: unknown[] }>
      | undefined;
    const native =
      properties?.background?.enum?.includes("transparent") === true;
    if (selected.background && selected.background !== "auto" && !native)
      throw new ImageClient.Failure("provider_unavailable");
    this.#hosted();
    return this.#operation(
      {
        model_id: selected.model_id,
        binding_id: selected.model_id,
        provider_id: "gg",
        ...(native ? { native_background: true as const } : {}),
      },
      selected.background,
      operation
    );
  }

  async #key(provider: ImageClient.ByokProvider): Promise<string | null> {
    const key = await this.#getKey(provider);
    return typeof key === "string" && key.trim() ? key.trim() : null;
  }

  #hosted() {
    const hosted = liveGgMediaDeps({
      gg: this.#gg,
      gg_base_url: this.#ggBaseUrl,
    });
    if (!hosted) throw new ImageClient.Failure("gg_token_expired");
    return hosted;
  }

  #operation(
    metadata: ImageClient.Descriptor,
    background?: ImageClient.Background,
    operation?: GGOperation
  ): ImageClient.Resolved {
    const capturedBackground = background === "auto" ? undefined : background;
    const descriptor = Object.freeze({ ...metadata });
    return Object.freeze({
      ...descriptor,
      generate: (input: ImageClient.Input) =>
        this.#generate(descriptor, input, capturedBackground, operation),
    });
  }

  async #generate(
    descriptor: ImageClient.Descriptor,
    input: ImageClient.Input,
    capturedBackground?: "opaque" | "transparent",
    operation?: GGOperation
  ): Promise<ImageClient.Result> {
    let signal: AbortSignal | undefined;
    try {
      const args = generationInput(input, descriptor);
      if (
        capturedBackground &&
        args.background !== undefined &&
        args.background !== capturedBackground
      )
        throw new ImageClient.Failure("invalid_input");
      const background =
        capturedBackground ??
        (args.background === "auto" ? undefined : args.background);
      signal = args.signal;
      if (signal?.aborted) throw new ImageClient.Failure("aborted");
      const provider = descriptor.provider_id;
      let model;
      if (provider === "gg") {
        if (!operation) throw new ImageClient.Failure("model_unavailable");
        const hosted = this.#hosted();
        model = new GridaGatewayImageModel(
          hosted.session,
          hosted.base_url,
          descriptor.binding_id,
          this.#http,
          operation,
          this.#ggCatalog,
          background
        );
        if (args.n > model.maxImagesPerCall)
          throw new ImageClient.Failure("invalid_input");
      } else {
        const key = await this.#key(provider);
        if (!key) throw new ImageClient.Failure("provider_unavailable");
        model = makeImageModelFor(
          provider,
          key,
          descriptor.binding_id,
          this.#http,
          background
        );
      }
      if (signal?.aborted) throw new ImageClient.Failure("aborted");
      // The AI SDK logs warnings after generation. Provider warning text is
      // untrusted output, so remove it before that logger sees the result.
      const safeModel: ImageModelV4 = {
        specificationVersion: model.specificationVersion,
        provider: model.provider,
        modelId: model.modelId,
        maxImagesPerCall: model.maxImagesPerCall,
        doGenerate: async (options) => ({
          ...(await model.doGenerate(options)),
          warnings: [],
        }),
      };
      const qualityNamespace =
        provider === "vercel" && descriptor.binding_id.startsWith("openai/")
          ? "openai"
          : provider;
      const result = await generateImage({
        model: safeModel,
        prompt: args.prompt,
        n: args.n,
        size: args.size,
        aspectRatio: args.aspect_ratio,
        // A zero seed selects the provider default on the Vercel image route.
        seed: provider === "vercel" && args.seed === 0 ? undefined : args.seed,
        abortSignal: signal,
        // Respect provider batch limits; never retry a failed paid batch.
        maxRetries: 0,
        providerOptions: {
          ...(args.quality
            ? { [qualityNamespace]: { quality: args.quality } }
            : {}),
          ...(args.references
            ? { grida: { references: args.references } }
            : {}),
        },
      });
      if (signal?.aborted) throw new ImageClient.Failure("aborted");
      if (result.images.length === 0 || result.images.length > args.n)
        throw new ImageClient.Failure("invalid_response");
      let total = 0;
      const images = result.images.map((image) => {
        const data = image.uint8Array;
        total += data.byteLength;
        if (
          !data.byteLength ||
          total > MediaInputs.limits.image ||
          !/^image\/[a-z0-9.+-]+$/i.test(image.mediaType)
        ) {
          throw new ImageClient.Failure("invalid_response");
        }
        return { data: Uint8Array.from(data), media_type: image.mediaType };
      });
      return { images };
    } catch (error) {
      if (isAborted(signal)) throw new ImageClient.Failure("aborted");
      throw safeFailure(error);
    }
  }
}

export namespace ImageClient {
  export type Background = "auto" | "opaque" | "transparent";
  export type ByokProvider =
    | models.image.ImageProvider
    | typeof OPENAI_PROJECT_PROVIDER_ID;
  export type Provider = ByokProvider | "gg";
  /** Private host capability. It is never returned or forwarded to a model. */
  export type Keys = {
    get(provider: ByokProvider): string | null | Promise<string | null>;
  };
  export type Options = {
    keys: Keys;
    /** Explicit host choice. ImageClient never constructs an ambient transport. */
    http: ProviderHttp;
    catalog?: ModelCatalogStore;
    runtime_catalogue?: VisualModels.Read;
    gg?: GgTokenSource;
    gg_base_url?: string;
    gg_catalog?: GGDiscoveryStore;
  };
  export type Selection = {
    model_id: string;
    provider: Provider | "auto";
    references?: boolean;
    /** Native intent participates in provider selection before host asset reads. */
    background?: Background;
  };
  export type Descriptor = Readonly<{
    model_id: string;
    provider_id: Provider;
    binding_id: string;
    references_max?: number;
    /** Both explicit opaque and transparent require verified native support. */
    native_background?: true;
  }>;
  export type Resolved = Descriptor & {
    readonly generate: (input: Input) => Promise<Result>;
  };
  export type Input = {
    prompt: string;
    /** Image count 1–16. Provider batch limits may require multiple submissions. */
    n?: number;
    size?: `${number}x${number}`;
    aspect_ratio?: `${number}:${number}`;
    seed?: number;
    quality?: string;
    /** Cannot override a non-auto mode captured during resolution. */
    background?: Background;
    /** Already authorized and resolved by the host: HTTPS or inline image data URLs. */
    references?: readonly string[];
    signal?: AbortSignal;
  };
  export type Result = { images: { data: Uint8Array; media_type: string }[] };
  export type FailureCode =
    | "invalid_input"
    | "model_unavailable"
    | "provider_unavailable"
    | "references_unsupported"
    | "gg_token_expired"
    | "insufficient_credits"
    | "aborted"
    | "invalid_response"
    | "generation_failed";
  /** Safe for display/serialization: no upstream cause, input, response, or credentials. */
  export class Failure extends Error {
    readonly code: FailureCode;
    constructor(code: FailureCode) {
      super(failureCode(code));
      this.name = "ImageFailure";
      this.code = failureCode(code);
    }
    toJSON(): { code: FailureCode; message: string } {
      return { code: this.code, message: this.code };
    }
  }
}

function isImageProvider(value: string): value is ImageClient.ByokProvider {
  return (
    value === OPENAI_PROJECT_PROVIDER_ID ||
    (models.image.providers as readonly string[]).includes(value)
  );
}

function selection(value: ImageClient.Selection): ImageClient.Selection {
  try {
    exactKeys(value, ["model_id", "provider", "references", "background"]);
    const { model_id, provider, references, background } = value;
    if (
      typeof model_id !== "string" ||
      !model_id ||
      model_id.length > 256 ||
      !(
        provider === "auto" ||
        provider === "gg" ||
        isImageProvider(provider)
      ) ||
      (references !== undefined && typeof references !== "boolean") ||
      (background !== undefined &&
        !["auto", "opaque", "transparent"].includes(background))
    )
      throw 0;
    return { model_id, provider, references, background };
  } catch {
    throw new ImageClient.Failure("invalid_input");
  }
}

function generationInput(
  value: ImageClient.Input,
  descriptor: ImageClient.Descriptor
) {
  try {
    const rule = MediaInputs.image(descriptor);
    const properties = rule.schema.properties as Record<string, unknown>;
    return InputSchema.native(
      rule,
      value,
      ["references", "seed", "aspect_ratio"].filter(
        (key) => !(key in properties)
      )
    );
  } catch {
    throw new ImageClient.Failure("invalid_input");
  }
}

function exactKeys(value: unknown, allowed: readonly string[]): void {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Reflect.ownKeys(value).some(
      (key) => typeof key !== "string" || !allowed.includes(key)
    )
  )
    throw 0;
}

function safeFailure(error: unknown): ImageClient.Failure {
  try {
    if (
      error instanceof ImageClient.Failure ||
      error instanceof GGOperationsClient.Failure
    )
      return new ImageClient.Failure(error.code);
    if (error instanceof GridaGatewayAuthError)
      return new ImageClient.Failure("gg_token_expired");
    if (error instanceof GridaGatewayCreditsError)
      return new ImageClient.Failure("insufficient_credits");
  } catch {
    /* A host can throw an object with hostile accessors. */
  }
  return new ImageClient.Failure("generation_failed");
}

/** A host-supplied signal getter must not throw past the safe error boundary. */
function isAborted(signal: AbortSignal | undefined): boolean {
  try {
    return signal?.aborted === true;
  } catch {
    return false;
  }
}

function failureCode(value: unknown): ImageClient.FailureCode {
  return typeof value === "string" &&
    [
      "invalid_input",
      "model_unavailable",
      "provider_unavailable",
      "references_unsupported",
      "gg_token_expired",
      "insufficient_credits",
      "aborted",
      "invalid_response",
      "generation_failed",
    ].includes(value)
    ? (value as ImageClient.FailureCode)
    : "generation_failed";
}
