// Project public facts into the interfaces implemented by this client release.
// GRIDA-SEC-008 — subscription compatibility stays explicit and finite.
// These field names describe client compatibility, not another authored model list.
import { isChatModelIdentifier } from "../../packages/grida-ai/src/catalogue/chat-model-identifier.mts";

const fields = {
  "text.catalog": [
    "id",
    "label",
    "release",
    "multimodal",
    "image_input_mimes",
    "tool_call",
    "context_window",
    "output_limit",
    "cost",
    "short_label",
  ],
  "image.models": [
    "id",
    "label",
    "release",
    "short_description",
    "vendor",
    "transparent_background",
    "providers",
    "speed_label",
    "speed_max",
    "styles",
    "sizes",
    "constraints",
    "pricing",
    "avg_cost_usd",
    "quality",
  ],
  "video.models": [
    "id",
    "label",
    "release",
    "short_description",
    "vendor",
    "aspect_ratios",
    "min_duration",
    "max_duration",
    "audio",
    "speed_label",
    "url",
    "providers",
  ],
  "audio.music.models": [
    "id",
    "label",
    "release",
    "short_description",
    "vendor",
    "provider",
    "input",
    "output",
    "duration_label",
    "output_format",
    "sample_rate_label",
    "speed_label",
    "speed_max",
    "pricing",
    "avg_cost_usd",
    "url",
  ],
  "audio.sound_effects.models": [
    "id",
    "label",
    "release",
    "short_description",
    "vendor",
    "provider",
    "input",
    "output",
    "duration_label",
    "output_format",
    "sample_rate_label",
    "pricing",
    "avg_cost_usd",
    "url",
  ],
  "audio.text_to_speech.models": [
    "id",
    "label",
    "release",
    "short_description",
    "vendor",
    "provider",
    "input",
    "output",
    "output_format",
    "sample_rate_label",
    "pricing",
    "url",
  ],
  "three_d.models": [
    "id",
    "label",
    "release",
    "short_description",
    "vendor",
    "provider",
    "category",
    "input",
    "output",
    "pricing",
    "avg_cost_usd",
    "url",
  ],
  "three_d.model_generation.models": [
    "vendor",
    "provider",
    "feature",
    "inputs",
    "output",
    "texture_quality",
    "id",
    "label",
    "binding_id",
    "preview",
    "release",
    "short_description",
    "face_limit",
    "geometry_quality",
    "pricing",
    "url",
  ],
  "three_d.rigging.models": [
    "vendor",
    "provider",
    "feature",
    "specs",
    "input",
    "output",
    "pricing",
    "release",
    "url",
    "id",
    "label",
    "binding_id",
    "short_description",
    "rig_types",
  ],
  "three_d.rig_check.operation": [
    "feature",
    "provider",
    "binding_id",
    "input",
    "rig_types",
    "pricing",
    "url",
  ],
  "image_tools.models": [
    "id",
    "label",
    "release",
    "url",
    "category",
    "cost_usd",
  ],
  "embedding.models": [
    "id",
    "label",
    "release",
    "deprecated",
    "short_description",
    "vendor",
    "category",
    "dimensions",
    "normalized",
    "multimodal",
    "pricing",
    "avg_cost_usd",
    "url",
  ],
};
const pick = (value, keys) =>
  Object.fromEntries(
    keys
      .filter((key) => Object.hasOwn(value, key))
      .map((key) => [key, value[key]])
  );

function perMillion(rate) {
  if (typeof rate !== "string" || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(rate))
    throw Error("Invalid decimal token price");
  const value = Number(`${rate}e6`);
  if (!Number.isFinite(value) || value < 0)
    throw Error("Invalid decimal token price");
  return value;
}

function textCost(card) {
  if (card.cost) return card.cost;
  // The installed text adapter supports these provider meters. An absent native
  // regular price remains absent in Models; this is explicitly a provider quote.
  const price = card.providers?.vercel?.token_pricing;
  if (!price || price.unit !== "usd_per_token")
    throw Error(`No compatible text price: ${card.id}`);
  const result = {
    input: perMillion(price.input),
    output: perMillion(price.output),
  };
  if (price.input_cache_read !== undefined)
    result.cache_read = perMillion(price.input_cache_read);
  if (price.input_cache_write !== undefined)
    result.cache_write = perMillion(price.input_cache_write);
  // Only represent the established two-band request-wide shape; reject a new
  // meter arrangement rather than flattening tiered costs into one rate.
  if (price.tiers?.length) {
    const input = price.tiers.filter((tier) => tier.meter === "input");
    const output = price.tiers.filter((tier) => tier.meter === "output");
    if (
      input.length !== 2 ||
      output.length !== 2 ||
      input[0].minimum_input_tokens !== 0 ||
      output[0].minimum_input_tokens !== 0 ||
      input[1].minimum_input_tokens !== output[1].minimum_input_tokens ||
      input[0].maximum_input_tokens !== input[1].minimum_input_tokens ||
      output[0].maximum_input_tokens !== output[1].minimum_input_tokens
    )
      throw Error(`Unsupported text price tiers: ${card.id}`);
    result.long_context = {
      input_tokens_above: input[1].minimum_input_tokens,
      input_multiplier:
        perMillion(input[1].usd_per_token) / perMillion(price.input),
      output_multiplier:
        perMillion(output[1].usd_per_token) / perMillion(price.output),
    };
  }
  if (
    Object.values(result).some(
      (value) =>
        typeof value === "number" && (!Number.isFinite(value) || value < 0)
    )
  )
    throw Error(`Invalid text price: ${card.id}`);
  return result;
}

function mediaProviders(card, family) {
  const providers = {};
  for (const provider of ["vercel", "fal", "openrouter"]) {
    const binding = card.providers?.[provider];
    if (!binding) continue;
    const endpoint = binding.endpoints?.find(
      (value) =>
        value.id === binding.id &&
        ["text", "image", "text-or-image"].includes(value.input)
    );
    const input = binding.input ?? endpoint?.input;
    const supported =
      family === "image.models"
        ? ["per_image_flat", "per_image_tiered", "per_token"].includes(
            binding.pricing?.type
          ) &&
          (binding.pricing?.type !== "per_token" ||
            (typeof binding.pricing.input === "number" &&
              typeof binding.pricing.output === "number"))
        : ["per_second", "provider_skus"].includes(binding.pricing?.type) &&
          ["text", "image", "text-or-image"].includes(input);
    // Exact token SKU prices remain public facts, never guessed USD/second.
    // Unknown route/input contracts are not native adapter support.
    if (!supported) continue;
    const value = pick(binding, [
      "provider",
      "id",
      "pricing",
      "avg_cost_usd",
      "deprecated",
      "url",
      family === "image.models" ? "transparent_background" : "input",
      "references",
    ]);
    value.pricing = structuredClone(value.pricing);
    if (family === "video.models") value.input = input;
    providers[provider] = value;
  }
  if (!Object.keys(providers).length)
    throw Error(`No implemented provider binding: ${card.id}`);
  return providers;
}

/** Direct native launches have no supervised binding. Only advertise exact
 * OpenRouter routes with affirmative model and binding capabilities. */
export function openRouterPngModels(source, excluded) {
  return Object.entries(source["text.catalog"])
    .filter(([id, model]) => {
      const binding = model?.providers?.openrouter;
      return (
        isChatModelIdentifier(id) &&
        model?.id === id &&
        !excluded.includes(id) &&
        !model.deprecated &&
        model.tool_call === true &&
        model.image_input_mimes?.includes("image/png") &&
        binding?.provider === "openrouter" &&
        !binding.deprecated &&
        binding.id === id &&
        binding.url === `https://openrouter.ai/${id}` &&
        binding.capabilities?.tools === true &&
        binding.capabilities.streaming !== false &&
        binding.capabilities.image_input === true
      );
    })
    .map(([id]) => id)
    .sort();
}

export function projectFacts(source, presets) {
  const result = {
    "audio.transcription.models": Object.fromEntries(
      Object.entries(source["audio.transcription.models"]).flatMap(
        ([id, card]) => {
          const provider_ids = Object.entries(card.providers)
            .filter(([, binding]) =>
              binding.endpoints?.some(
                (endpoint) =>
                  endpoint.input === "audio" &&
                  (endpoint.interface === "http" ||
                    endpoint.interface === "audio.transcriptions")
              )
            )
            .map(([provider]) => provider)
            .sort();
          if (!provider_ids.length) return [];
          return [
            [
              id,
              {
                ...pick(card, ["label", "vendor", "reference_provider"]),
                provider_ids,
              },
            ],
          ];
        }
      )
    ),
  };
  for (const [family, keys] of Object.entries(fields)) {
    if (family === "three_d.rig_check.operation") {
      result[family] = pick(source[family], keys);
      continue;
    }
    const policy =
      presets.definitions[family.replace(/\.(models|catalog)$/, "")];
    const ids =
      family === "embedding.models"
        ? [presets.library_embedding.model_id]
        : Object.keys(policy?.members ?? {});
    if (!ids.length) throw Error(`Missing product membership: ${family}`);
    result[family] = Object.fromEntries(
      ids.map((id) => {
        const original = source[family]?.[id];
        if (!original || original.id !== id)
          throw Error(`Unknown public model: ${family}:${id}`);
        const card = pick(original, keys);
        if (family === "text.catalog") {
          card.cost = textCost(original);
          // Reasoning is a fact of each provider binding, not of the model alone.
          card.reasoning_providers = Object.entries(original.providers ?? {})
            .filter(([, binding]) => binding?.capabilities?.reasoning === true)
            .map(([provider]) => provider)
            .sort();
        }
        if (family === "image.models" || family === "video.models")
          card.providers = mediaProviders(original, family);
        if (family === "embedding.models") {
          card.dimensions = presets.library_embedding.dimensions;
          card.normalized = presets.library_embedding.normalized;
        }
        return [id, card];
      })
    );
  }
  return result;
}

/** Client-safe seed constants for hosts using the bundled release. */
export function projectChatGptSubscription(snapshot, profile) {
  const wireModels = Object.create(null);
  const metadata = Object.create(null);
  for (const [wire, { canonicalModelId: id }] of Object.entries(
    snapshot.agents["openai-codex"] ?? {}
  )) {
    if (!isChatModelIdentifier(id) || !isChatModelIdentifier(wire)) continue;
    const model = snapshot.text[id];
    const binding = model.bindings.openai;
    if (
      !model.tools ||
      !binding?.tools ||
      !binding.reasoning ||
      binding.streaming !== true
    )
      continue;
    if (Object.hasOwn(wireModels, id))
      throw Error("Ambiguous ChatGPT subscription selector");
    wireModels[id] = wire;
    metadata[id] = {
      label: model.shortLabel ?? model.label,
      context_window: binding.contextWindow ?? model.contextWindow ?? null,
      image_input:
        model.tools &&
        model.imageInputMimes.includes("image/png") &&
        binding.imageInput,
    };
  }
  if (
    !Object.hasOwn(wireModels, profile.default_model_id) ||
    !Array.isArray(profile.retired_model_ids) ||
    new Set(profile.retired_model_ids).size !==
      profile.retired_model_ids.length ||
    profile.retired_model_ids.some(
      (id) =>
        typeof id !== "string" ||
        !/^openai\/[a-zA-Z0-9_.-]+$/.test(id) ||
        Object.hasOwn(wireModels, id)
    )
  )
    throw Error("Invalid ChatGPT subscription default or retired ID");
  return {
    default_model_id: profile.default_model_id,
    model_ids: [
      profile.default_model_id,
      ...Object.keys(wireModels).filter(
        (id) => id !== profile.default_model_id
      ),
    ],
    retired_model_ids: profile.retired_model_ids,
    wire_models: wireModels,
    metadata,
  };
}
