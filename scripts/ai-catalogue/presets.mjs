import Ajv from "ajv/dist/2020.js";
import installed from "./installed-v1.json" with { type: "json" };
import presetsSchema from "../../data/ai/schemas/presets.schema.json" with { type: "json" };
import subscriptionSchema from "../../data/ai/schemas/chatgpt-subscription.schema.json" with { type: "json" };

const ajv = new Ajv({ allErrors: true, ownProperties: true });
const validatePresets = ajv.compile(presetsSchema);
const validateSubscription = ajv.compile(subscriptionSchema);

export function validatePolicy(presets, subscription) {
  if (!validatePresets(presets))
    throw Error("Invalid presets: " + ajv.errorsText(validatePresets.errors));
  if (!validateSubscription(subscription))
    throw Error(
      "Invalid subscription: " + ajv.errorsText(validateSubscription.errors)
    );
}

function definition(ids, project) {
  return { members: Object.fromEntries(ids.map((id) => [id, project(id)])) };
}

// Reconstruct only the finite SDK / schema-1 contract. Neither the public
// snapshot nor Desktop's connection eligibility reads these membership rows.
export function installedDefinitions(presets) {
  const definitions = {
    text: definition(installed.text, (id) => ({
      status: "listed",
      ...(installed.text_legacy.includes(id) && { legacy: true }),
    })),
    image: definition(installed.image, (id) => {
      const reason = installed.image_staged[id];
      return {
        status: reason ? "staged" : "listed",
        ...(installed.image_legacy.includes(id) && { legacy: true }),
        ...(reason && { reason }),
        primary_provider: presets.image.primary_provider,
        request_defaults:
          presets.image.overrides[id] ?? presets.image.request_defaults,
      };
    }),
    video: definition(installed.video, (id) => ({
      status: "listed",
      request_defaults:
        presets.video.overrides[id] ?? presets.video.request_defaults,
    })),
  };
  for (const [family, { ids, status }] of Object.entries(presets.features))
    definitions[family] = definition(ids, () => ({ status }));

  for (const kind of ["image", "video"])
    for (const id of Object.keys(presets[kind].overrides))
      if (!installed[kind].includes(id))
        throw Error(`Unknown ${kind} override: ${id}`);

  for (const [family, { members }] of Object.entries(definitions)) {
    const { default_id, order = [] } = presets.preferences[family];
    const defaults = family === "text" ? Object.values(presets.tiers) : [];
    if (default_id !== undefined) defaults.push(default_id);
    for (const id of defaults) {
      if (
        members[id]?.status !== "listed" ||
        members[id].legacy ||
        (family === "text" && presets.excluded_text_ids.includes(id))
      )
        throw Error(`Invalid ${family} recommendation: ${id}`);
    }
    for (const id of order)
      if (!Object.hasOwn(members, id))
        throw Error(`Unknown ${family} order entry: ${id}`);
  }
  // Keep the installed declaration order stable for SDK consumers.
  const { text, image, video, image_tools, ...operations } = definitions;
  return { text, image, ...operations, video, image_tools };
}
