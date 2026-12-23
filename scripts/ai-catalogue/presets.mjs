import Ajv from "ajv/dist/2020.js";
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
