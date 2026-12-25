/**
 * GRIDA-SEC-008 — endpoint ids cannot collide with the ChatGPT provider.
 *
 * Custom OpenAI-compatible endpoint providers, so local LLMs and
 * self-hosted gateways can serve the agent.
 *
 * Client-safe identity + config contract for user-configured endpoints.
 * Local **Ollama** is the flagship preset; any OpenAI-compatible gateway
 * (LiteLLM, vLLM, an Azure-compatible proxy, …) fits the same shape. This
 * is the package's ONE generalized endpoint-provider type — presets
 * instantiate it; we deliberately do not grow an opencode-style
 * config-declared provider registry (anti-goal: not a general
 * model-provider router).
 *
 * An endpoint config is **plain config, not a secret**: a base URL plus
 * the models the user registered for it. When a gateway needs an API key,
 * the key lives in the `SecretsStore` under the endpoint's id (same
 * presence/set/delete-only discipline as BYOK keys, GRIDA-SEC-003/004) —
 * never inside this config, so the config can ride readable storage,
 * routes, and the renderer bridge.
 */

import type { models } from "@grida/ai/catalogue";
import {
  isByokProviderId,
  isChatGptProviderId,
  isGgProviderId,
} from "./provider-ids";

/** A model spec consumable by the open registry — `@grida/ai/catalogue`'
 *  custom spec (cost optional, capability flags explicit). This is the
 *  RESOLVED shape; the stored shape is {@link EndpointModelEntry}. */
export type EndpointModelSpec = models.text.registry.CustomModelSpec;

/**
 * Sticky human declarations and corrections for a model entry. Detection
 * refresh NEVER writes these — they cover both "the endpoint reports a
 * wrong value" and exact capabilities the probe cannot observe. They are
 * set by hand-editing `endpoints.json` (or by settings inputs). Detected
 * fields resolve override → detected → registry default; exact image MIME
 * types resolve declaration → registry default with no inferred middle step.
 */
export type EndpointModelOverrides = Pick<
  EndpointModelSpec,
  "contextWindow" | "tool_call" | "multimodal" | "imageInputMimes"
>;

/**
 * A model as STORED on an endpoint config. The top-level capability
 * fields (`tool_call`, `contextWindow`, `multimodal`) are
 * detection-owned: probe refresh overwrites them freely. Human
 * declarations and corrections live in {@link EndpointModelOverrides}
 * so a refresh can never clobber them. Exact image MIME types are
 * human-owned only: current probes cannot detect them, and broad
 * `multimodal` capability never manufactures them. Resolve with
 * {@link resolveEndpointModel} before feeding the registry.
 */
export type EndpointModelEntry = Omit<EndpointModelSpec, "imageInputMimes"> & {
  overrides?: EndpointModelOverrides;
};

/**
 * A user-configured OpenAI-compatible endpoint provider.
 *
 * Resolvable (usable for a run) only when `models` is non-empty — an
 * endpoint saved with just a base URL is valid config but not a provider
 * the resolver will pick.
 */
export type EndpointProviderConfig = {
  /** Stable id (`ollama`, `litellm`, …). See {@link ENDPOINT_PROVIDER_ID_PATTERN}. */
  id: string;
  /** Display label. Falls back to the id. */
  label?: string;
  /** OpenAI-compatible base URL, e.g. `http://localhost:11434/v1`. */
  base_url: string;
  /** Explicit request-counting protocol for a supported local text server. */
  input_counting?: "llama.cpp";
  /** Models this endpoint serves. */
  models: EndpointModelEntry[];
  /**
   * The model every tier resolves to when a run doesn't pick an explicit
   * model (the agent's tier→catalog map is meaningless to a local
   * endpoint — background subagents like the titler/compactor must land
   * on a model this endpoint actually serves). Defaults to `models[0]`.
   */
  default_model_id?: string;
};

/** Apply {@link EndpointModelOverrides} onto a stored model. Detected fields
 *  use override → detected; exact image MIME types have no detected value. */
export function resolveEndpointModel(
  entry: EndpointModelEntry
): EndpointModelSpec {
  const { overrides, ...detected } = entry;
  return {
    ...detected,
    contextWindow: overrides?.contextWindow ?? detected.contextWindow,
    tool_call: overrides?.tool_call ?? detected.tool_call,
    multimodal: overrides?.multimodal ?? detected.multimodal,
    imageInputMimes:
      overrides?.imageInputMimes === undefined
        ? undefined
        : [...overrides.imageInputMimes],
  };
}

/** All of an endpoint's models, override-resolved — the custom half of
 *  the model-registry seam. */
export function resolveEndpointModels(
  config: EndpointProviderConfig
): EndpointModelSpec[] {
  return config.models.map(resolveEndpointModel);
}

/**
 * The model a model_id-less run on this endpoint executes — explicit
 * `default_model_id`, falling back to the first registered model. THE
 * one source of the default-model rule: the provider factory and the
 * runtime's limits resolution must agree on it, or compaction limits get
 * computed for a different model than the one that actually runs.
 * `undefined` ⇔ the endpoint has no models and is not resolvable.
 */
export function endpointDefaultModelId(
  config: EndpointProviderConfig
): string | undefined {
  return config.default_model_id ?? config.models[0]?.id;
}

/**
 * The Ollama preset — the "no signup, no key" path. `ollama serve`
 * exposes an OpenAI-compatible API at this base URL; no API key exists
 * or is sent.
 */
export const OLLAMA_ENDPOINT_PRESET = {
  id: "ollama",
  label: "Ollama",
  base_url: "http://localhost:11434/v1",
} as const;

/**
 * A model discovered by probing an endpoint (`POST
 * /providers/endpoints/probe`). Carries only what the endpoint actually
 * REPORTS: Ollama's `/api/tags` exposes ids + capability tags,
 * `/api/ps` / `/api/show` expose the context window; a generic
 * OpenAI-compatible `/models` exposes ids only.
 */
export type ProbedEndpointModel = {
  id: string;
  /** Whether the endpoint reports native tool-calling support. Absent
   *  when the endpoint doesn't expose capabilities. */
  tool_call?: boolean;
  /**
   * Context window in tokens, when the endpoint reports one. For a
   * LOADED Ollama model this is the server's actual allocation
   * (`/api/ps` `context_length`); otherwise the model's maximum
   * (`/api/show` `model_info`). Absent when neither reports.
   */
  contextWindow?: number;
};

export type ProbeMergeResult = {
  models: EndpointModelEntry[];
  /** Count of models the probe found that the config didn't know
   *  (appended at the end, detection fields prefilled). */
  discovered: number;
  /** Count of existing entries whose detected fields changed. */
  updated: number;
};

/**
 * Apply a probe result onto an endpoint's stored models — the executable
 * form of the detection-owned contract on {@link EndpointModelEntry}:
 * probed values overwrite the top-level detected fields (a silent probe —
 * e.g. an ids-only gateway — keeps the previous detection), `overrides`
 * are NEVER written, and models the probe discovered are appended.
 * Pure; shared by every surface that refreshes detection.
 */
export function mergeProbedModels(
  models: readonly EndpointModelEntry[],
  probed: readonly ProbedEndpointModel[]
): ProbeMergeResult {
  const probedById = new Map(probed.map((m) => [m.id, m]));
  let updated = 0;
  const refreshed = models.map((m): EndpointModelEntry => {
    const p = probedById.get(m.id);
    if (!p) return m;
    const next: EndpointModelEntry = {
      ...m,
      tool_call: p.tool_call ?? m.tool_call,
      contextWindow: p.contextWindow ?? m.contextWindow,
    };
    if (
      next.contextWindow !== m.contextWindow ||
      next.tool_call !== m.tool_call
    ) {
      updated += 1;
    }
    return next;
  });
  const known = new Set(models.map((m) => m.id));
  const discovered = probed
    .filter((m) => !known.has(m.id))
    .map(
      (m): EndpointModelEntry => ({
        id: m.id,
        tool_call: m.tool_call,
        contextWindow: m.contextWindow,
      })
    );
  return {
    models: [...refreshed, ...discovered],
    discovered: discovered.length,
    updated,
  };
}

/**
 * Endpoint ids: short lowercase slugs. Must not collide with any built-in
 * provider id — all provider classes share one namespace on sessions, run
 * options, and credential/config stores.
 */
const ENDPOINT_PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

export function isValidEndpointProviderId(id: string): boolean {
  return (
    ENDPOINT_PROVIDER_ID_PATTERN.test(id) &&
    !isByokProviderId(id) &&
    !isGgProviderId(id) &&
    !isChatGptProviderId(id)
  );
}

/** Narrow + pin an endpoint base URL: http(s), with no URL userinfo. Shared by the config
 *  validator and the probe so the two boundaries can't drift. `base_url`
 *  is the TRIMMED input string (whitespace padding would survive `new
 *  URL` parsing yet break the string-concatenated request base later) —
 *  but never `url.href`, no other normalization surprises. */
export function parseEndpointBaseUrl(
  raw: unknown
): { ok: true; base_url: string; url: URL } | { ok: false; error: string } {
  if (typeof raw !== "string" || raw.length > MAX_BASE_URL_LEN) {
    return { ok: false, error: "base_url must be a string" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "base_url must be a valid URL" };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, error: "base_url must be a valid URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "base_url must be http(s)" };
  }
  // Endpoint config is readable + persisted plain text. Credentials belong in
  // SecretsStore; accepting URL userinfo would smuggle them across both
  // boundaries and hand them to a host transport as part of the URL.
  if (url.username || url.password) {
    return { ok: false, error: "base_url must not contain credentials" };
  }
  return { ok: true, base_url: trimmed, url };
}

/** The count route has the same authority as an exact numeric-loopback `/v1` base. */
export function allowsLlamaCppInputCounting(url: URL): boolean {
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username &&
    !url.password &&
    !url.href.includes("?") &&
    !url.href.includes("#") &&
    (url.pathname === "/v1" || url.pathname === "/v1/") &&
    (url.hostname === "[::1]" ||
      /^127\.\d+\.\d+\.\d+$/.test(url.hostname) ||
      /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(url.hostname))
  );
}

/** Bounds that keep a config a config (not an unbounded blob). */
const MAX_MODELS = 64;
const MAX_MODEL_ID_LEN = 128;
const MAX_LABEL_LEN = 64;
const MAX_BASE_URL_LEN = 2048;
export const MAX_TOKEN_LIMIT = 100_000_000;
const MAX_IMAGE_INPUT_MIMES = 16;
const MAX_IMAGE_INPUT_MIME_LEN = 128;
// RFC token characters, excluding `*`: this field declares exact media
// types, never a wildcard media range. Values are canonicalized to lowercase.
const IMAGE_INPUT_MIME_PATTERN = /^image\/[!#$%&'+\-.^_`|~0-9A-Za-z]+$/;

export type EndpointConfigValidation =
  | { ok: true; config: EndpointProviderConfig }
  | { ok: false; error: string };

/**
 * Narrow an untrusted value to an {@link EndpointProviderConfig}.
 *
 * Shared by the store (load-time hygiene) and the HTTP route (write-time
 * 400s), so a config that persisted always re-validates. Returns a fresh
 * object holding only known fields — unknown keys are dropped, never
 * round-tripped.
 */
export function validateEndpointProviderConfig(
  raw: unknown
): EndpointConfigValidation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "config must be an object" };
  }
  const c = raw as Record<string, unknown>;

  if (typeof c.id !== "string" || !isValidEndpointProviderId(c.id)) {
    return {
      ok: false,
      error:
        "id must be a short lowercase slug and must not collide with a BYOK provider id",
    };
  }

  if (
    c.label !== undefined &&
    (typeof c.label !== "string" || c.label.length > MAX_LABEL_LEN)
  ) {
    return { ok: false, error: `label must be a string ≤ ${MAX_LABEL_LEN}` };
  }

  const baseUrl = parseEndpointBaseUrl(c.base_url);
  if (!baseUrl.ok) return baseUrl;
  const inputCounting = c.input_counting;
  if (
    inputCounting !== undefined &&
    (inputCounting !== "llama.cpp" || !allowsLlamaCppInputCounting(baseUrl.url))
  ) {
    return {
      ok: false,
      error:
        "llama.cpp input counting requires a numeric loopback /v1 endpoint",
    };
  }

  if (!Array.isArray(c.models) || c.models.length > MAX_MODELS) {
    return { ok: false, error: `models must be an array of ≤ ${MAX_MODELS}` };
  }
  const modelSpecs: EndpointModelEntry[] = [];
  const seen = new Set<string>();
  for (const m of c.models) {
    const validated = validateModelEntry(m);
    if (!validated.ok) return validated;
    if (seen.has(validated.entry.id)) {
      return { ok: false, error: `duplicate model id: ${validated.entry.id}` };
    }
    seen.add(validated.entry.id);
    modelSpecs.push(validated.entry);
  }

  let defaultModelId: string | undefined;
  if (c.default_model_id !== undefined) {
    if (
      typeof c.default_model_id !== "string" ||
      !seen.has(c.default_model_id)
    ) {
      return {
        ok: false,
        error: "default_model_id must name one of the registered models",
      };
    }
    defaultModelId = c.default_model_id;
  }

  return {
    ok: true,
    config: {
      id: c.id,
      label: typeof c.label === "string" && c.label ? c.label : undefined,
      base_url: baseUrl.base_url,
      ...(inputCounting && { input_counting: inputCounting }),
      models: modelSpecs,
      default_model_id: defaultModelId,
    },
  };
}

type ModelEntryValidation =
  | { ok: true; entry: EndpointModelEntry }
  | { ok: false; error: string };

function validateModelEntry(raw: unknown): ModelEntryValidation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "model must be an object" };
  }
  const m = raw as Record<string, unknown>;
  if (
    typeof m.id !== "string" ||
    m.id.length === 0 ||
    m.id.length > MAX_MODEL_ID_LEN
  ) {
    return {
      ok: false,
      error: `model id must be a non-empty string ≤ ${MAX_MODEL_ID_LEN}`,
    };
  }
  if (
    m.label !== undefined &&
    (typeof m.label !== "string" || m.label.length > MAX_LABEL_LEN)
  ) {
    return {
      ok: false,
      error: `model label must be a string ≤ ${MAX_LABEL_LEN}`,
    };
  }
  const flags = validateCapabilityFields(m, "model");
  if (!flags.ok) return flags;
  if (m.imageInputMimes !== undefined) {
    return {
      ok: false,
      error: "model imageInputMimes must be declared in model overrides",
    };
  }

  let overrides: EndpointModelOverrides | undefined;
  if (m.overrides !== undefined) {
    if (
      !m.overrides ||
      typeof m.overrides !== "object" ||
      Array.isArray(m.overrides)
    ) {
      return { ok: false, error: "model overrides must be an object" };
    }
    const o = m.overrides as Record<string, unknown>;
    // Overrides carry sticky capability declarations/corrections — no
    // output limit or cost card.
    const oFlags = validateCapabilityFields(o, "model overrides", [
      "contextWindow",
    ]);
    if (!oFlags.ok) return oFlags;
    const imageInputMimes = validateImageInputMimes(
      o.imageInputMimes,
      "model overrides"
    );
    if (!imageInputMimes.ok) return imageInputMimes;
    overrides = {
      multimodal: o.multimodal as boolean | undefined,
      tool_call: o.tool_call as boolean | undefined,
      contextWindow: o.contextWindow as number | undefined,
      imageInputMimes: imageInputMimes.value,
    };
    if (Object.values(overrides).every((v) => v === undefined)) {
      overrides = undefined;
    }
  }

  return {
    ok: true,
    entry: {
      id: m.id,
      label: typeof m.label === "string" && m.label ? m.label : undefined,
      multimodal: m.multimodal as boolean | undefined,
      tool_call: m.tool_call as boolean | undefined,
      contextWindow: m.contextWindow as number | undefined,
      outputLimit: m.outputLimit as number | undefined,
      overrides,
      // cost is intentionally not accepted from config input: a local/
      // self-hosted model is unmetered on this rail, and a user-supplied
      // price card would feed cost UI with invented numbers.
    },
  };
}

type ImageInputMime = NonNullable<EndpointModelSpec["imageInputMimes"]>[number];

function validateImageInputMimes(
  raw: unknown,
  scope: string
):
  | { ok: true; value: readonly ImageInputMime[] | undefined }
  | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw) || raw.length > MAX_IMAGE_INPUT_MIMES) {
    return {
      ok: false,
      error: `${scope} imageInputMimes must be an array of ≤ ${MAX_IMAGE_INPUT_MIMES} exact image MIME types`,
    };
  }
  const value: ImageInputMime[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || item.length > MAX_IMAGE_INPUT_MIME_LEN) {
      return {
        ok: false,
        error: `${scope} imageInputMimes entries must match image/<subtype> and be ≤ ${MAX_IMAGE_INPUT_MIME_LEN} ASCII characters`,
      };
    }
    const normalized = item.toLowerCase();
    if (!IMAGE_INPUT_MIME_PATTERN.test(normalized)) {
      return {
        ok: false,
        error: `${scope} imageInputMimes entries must match image/<subtype> and be ≤ ${MAX_IMAGE_INPUT_MIME_LEN} ASCII characters`,
      };
    }
    const mime = normalized as ImageInputMime;
    if (seen.has(mime)) {
      return {
        ok: false,
        error: `${scope} imageInputMimes contains duplicate ${mime}`,
      };
    }
    seen.add(mime);
    value.push(mime);
  }
  return { ok: true, value };
}

function validateCapabilityFields(
  source: Record<string, unknown>,
  scope: string,
  limits: readonly ("contextWindow" | "outputLimit")[] = [
    "contextWindow",
    "outputLimit",
  ]
): { ok: true } | { ok: false; error: string } {
  for (const flag of ["multimodal", "tool_call"] as const) {
    if (source[flag] !== undefined && typeof source[flag] !== "boolean") {
      return { ok: false, error: `${scope} ${flag} must be a boolean` };
    }
  }
  for (const limit of limits) {
    const value = source[limit];
    if (value === undefined) continue;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value <= 0 ||
      value > MAX_TOKEN_LIMIT
    ) {
      return {
        ok: false,
        error: `${scope} ${limit} must be a positive integer`,
      };
    }
  }
  return { ok: true };
}
