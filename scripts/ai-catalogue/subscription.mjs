// GRIDA-SEC-008 — subscription compatibility stays explicit and finite.
import { isChatModelIdentifier } from "../../packages/grida-ai/src/catalogue/chat-model-identifier.mts";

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
