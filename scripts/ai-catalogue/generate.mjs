// GRIDA-SEC-008 — build literal types for the installed SDK and the host's
// bundled subscription selectors. Each package writes only its own module.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import presets from "../../data/ai/presets.json" with { type: "json" };
import profile from "../../data/ai/chatgpt-subscription.json" with { type: "json" };
import { installedDefinitions } from "./compat/definitions.mjs";
import { projectFacts } from "./compat/projection.mjs";
import { validatePolicy } from "./presets.mjs";
import { readRelease } from "./release.mjs";
import { projectChatGptSubscription } from "./subscription.mjs";

const {
  values: { host, check, bundle },
} = parseArgs({
  options: {
    host: { type: "boolean" },
    check: { type: "boolean" },
    bundle: { type: "boolean" },
  },
});
const { publicModels, snapshot } = readRelease();
validatePolicy(presets, profile);
const subscription = projectChatGptSubscription(snapshot, profile);

if (host) {
  emit("packages/grida-ai-host/src/protocol/generated/subscription.ts", {
    subscription,
  });
} else {
  const definitions = installedDefinitions(presets);
  const facts = projectFacts(publicModels, { ...presets, definitions });
  for (const [family, definition] of Object.entries(definitions))
    Object.assign(definition, presets.preferences[family]);

  emit("packages/grida-ai/src/catalogue/generated/installed.ts", {
    facts,
    definitions,
    preferences: presets.preferences,
    tiers: presets.tiers,
    excludedTextIds: presets.excluded_text_ids,
    videoRequestDefaults: presets.video.request_defaults,
    libraryEmbedding: presets.library_embedding,
  });

  if (bundle) {
    const { models, bundledModelCatalogue } =
      await import("../../packages/grida-ai/dist/catalogue/index.mjs");
    if (JSON.stringify(bundledModelCatalogue()) !== JSON.stringify(snapshot))
      throw Error("Rebuild @grida/ai: stale Models V2 seed");
    for (const [key, expected] of Object.entries(facts)) {
      const actual = key
        .split(".")
        .reduce((value, field) => value[field], models);
      if (JSON.stringify(actual) !== JSON.stringify(expected))
        throw Error("Rebuild @grida/ai: stale " + key);
    }
  }
}

function emit(relative, values) {
  const file = fileURLToPath(new URL("../../" + relative, import.meta.url));
  // Contextual typing preserves the installed API's mutable size and ratio arrays.
  const media = ` satisfies {
    "image.models": typeof import("../compat/models").models.image.models;
    "video.models": typeof import("../compat/models").models.video.models;
    [family: string]: unknown;
  }`;
  const source = Object.entries(values)
    .map(
      ([name, value]) =>
        `export const ${name} = ${JSON.stringify(value)} as const${name === "facts" ? media : ""};\n`
    )
    .join("");
  try {
    if (readFileSync(file, "utf8") === source) return;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (check) throw Error("Missing or stale build output: " + relative);
  // A concurrent typecheck must only see a complete module.
  mkdirSync(dirname(file), { recursive: true });
  const temporary = file + "." + process.pid;
  writeFileSync(temporary, source);
  renameSync(temporary, file);
}
