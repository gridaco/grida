// GRIDA-SEC-008 — project the offline subscription seed from the same Models release as the public facts.
import { readRelease } from "./release.mjs";
import { projectChatGptSubscription } from "./subscription.mjs";
import { installedDefinitions } from "./compat/definitions.mjs";
import { projectFacts } from "./compat/projection.mjs";
import { validatePolicy } from "./presets.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
const require = createRequire(import.meta.url);
const formatterPackage = require.resolve("oxfmt/package.json");
const formatter = path.join(
  path.dirname(formatterPackage),
  require(formatterPackage).bin.oxfmt
);
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const home = path.join(root, "packages/grida-ai");
const catalogue = path.join(home, "src/catalogue");
const { release, publicModels, snapshot } = readRelease();
const authored = path.join(root, "data/ai");
const check = process.argv.includes("--check");
const bundle = process.argv.includes("--bundle");
let changed = false;
// Git may materialize CRLF on Windows. Compare canonical LF text; all other
// bytes still participate in drift checks, and newly generated files use LF.
const lf = (text) => text.replaceAll("\r\n", "\n");
function write(name, text) {
  writeGenerated(
    name,
    execFileSync(process.execPath, [formatter, "--stdin-filepath", name], {
      cwd: root,
      input: text,
      encoding: "utf8",
    })
  );
}
function writeGenerated(name, text) {
  text = lf(text);
  const existing = fs.existsSync(name) ? fs.readFileSync(name, "utf8") : "";
  if (lf(existing) === text) return;
  if (check) {
    console.error(`Generated catalogue differs: ${path.relative(root, name)}`);
    changed = true;
  } else {
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, text);
  }
}
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const presets = JSON.parse(
  fs.readFileSync(path.join(authored, "presets.json"), "utf8")
);
const profile = JSON.parse(
  fs.readFileSync(path.join(authored, "chatgpt-subscription.json"), "utf8")
);
validatePolicy(presets, profile);
const service = { ...presets, definitions: installedDefinitions(presets) };
const subscription = projectChatGptSubscription(snapshot, profile);
writeGenerated(
  path.join(root, "crates/grida-agent-master/data/economy-model.txt"),
  service.tiers.nano + "\n"
);
const data = {
  service,
  inputs: JSON.parse(
    fs.readFileSync(path.join(authored, "native-inputs.json"), "utf8")
  ),
  facts: projectFacts(publicModels, service),
};
const subscriptionProtocol = path.join(
  root,
  "packages/grida-ai-host/src/protocol/chatgpt.ts"
);
const subscriptionSource = lf(fs.readFileSync(subscriptionProtocol, "utf8"));
const subscriptionPattern =
  /\/\* generated:chatgpt-subscription:start \*\/[\s\S]*?\/\* generated:chatgpt-subscription:end \*\//g;
if ([...subscriptionSource.matchAll(subscriptionPattern)].length !== 1)
  throw Error("Missing unique ChatGPT subscription generation block");
write(
  subscriptionProtocol,
  subscriptionSource.replace(
    subscriptionPattern,
    [
      "/* generated:chatgpt-subscription:start */",
      `// Bundled selectors from agents.json and canonical text cards: @grida/ai-models@${release}.`,
      `export const CHATGPT_SUBSCRIPTION_MODEL_IDS = ${JSON.stringify(subscription.model_ids)} as const;`,
      `export const CHATGPT_SUBSCRIPTION_DEFAULT_MODEL_ID = ${JSON.stringify(subscription.default_model_id)} as const;`,
      "// Retained only for reading saved selections; these IDs grant no execution.",
      `export const CHATGPT_SUBSCRIPTION_RETIRED_MODEL_IDS = ${JSON.stringify(subscription.retired_model_ids)} as const;`,
      `export const CHATGPT_SUBSCRIPTION_MODEL_METADATA = ${JSON.stringify(subscription.metadata)} as const;`,
      `export const CHATGPT_SUBSCRIPTION_WIRE_MODEL_BY_ID = ${JSON.stringify(subscription.wire_models)} as const;`,
      "/* generated:chatgpt-subscription:end */",
    ].join("\n")
  )
);
write(
  path.join(root, "packages/grida-ai/schemas/inputs.generated.json"),
  json(data.inputs)
);
// Authoring uses snake_case. The existing TS API and schema-1 wire format keep
// their published field names; only these named text-card fields are projected.
// Model/provider dictionary keys and JSON Schema vocabulary are never renamed.
function fields(record, names) {
  for (const [authored, published] of Object.entries(names))
    if (Object.hasOwn(record, published))
      throw Error(
        "Author catalogue field as " + authored + ", not " + published
      );
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [names[key] ?? key, value])
  );
}
function textCard(card) {
  const result = fields(card, {
    image_input_mimes: "imageInputMimes",
    context_window: "contextWindow",
    output_limit: "outputLimit",
    reasoning_providers: "reasoningProviders",
  });
  if (result.cost) {
    result.cost = fields(result.cost, {
      cache_read: "cacheRead",
      cache_write: "cacheWrite",
      long_context: "longContext",
    });
    if (result.cost.longContext)
      result.cost.longContext = fields(result.cost.longContext, {
        input_tokens_above: "inputTokensAbove",
        input_multiplier: "inputMultiplier",
        output_multiplier: "outputMultiplier",
      });
  }
  return result;
}
const consumers = {
  ...data,
  service: {
    ...data.service,
    "video.request_defaults": data.service.video.request_defaults,
  },
  facts: {
    ...data.facts,
    "text.catalog": Object.fromEntries(
      Object.entries(data.facts["text.catalog"]).map(([id, card]) => [
        id,
        textCard(card),
      ])
    ),
  },
};
for (const file of [
  "compat/models.ts",
  "compat/catalog.ts",
  "grida/preferences.ts",
  "grida/tiers.ts",
]) {
  const name = path.join(catalogue, file);
  const source = lf(fs.readFileSync(name, "utf8"));
  const generated = source
    .replace(/^\/\/ Released Models snapshot:.*\n/, "")
    .replace(
      /\/\* generated:(facts|service):([^:]+):start \*\/[\s\S]*?\/\* generated:\1:\2:end \*\//g,
      (_, family, key) => {
        let expression = JSON.stringify(consumers[family][key], null, 2);
        if (family === "service" && key === "definitions") {
          expression =
            "{\n" +
            Object.entries(data.service.definitions)
              .map(
                ([id, definition]) =>
                  JSON.stringify(id) +
                  ": { " +
                  [
                    ...Object.entries(definition).map(
                      ([key, value]) =>
                        JSON.stringify(key) + ": " + JSON.stringify(value)
                    ),
                    "...preferences[" + JSON.stringify(id) + "]",
                  ].join(", ") +
                  " }"
              )
              .join(",\n") +
            "\n}";
        }
        return `/* generated:${family}:${key}:start */\n${/start \*\/\s*=/.test(_) ? "= " : ""}${expression} /* generated:${family}:${key}:end */`;
      }
    );
  write(
    name,
    `// Released Models snapshot: @grida/ai-models@${release}; generated by scripts/ai-catalogue/generate.mjs.\n${generated}`
  );
}
if (bundle) {
  const { models, catalog, bundledModelCatalogue } = require(
    path.join(home, "dist/catalogue/index.cjs")
  );
  const { MediaOperations } = require(
    path.join(root, "packages/grida-ai/dist/index.cjs")
  );
  // Native admission is the frozen installed inventory even if SDK defaults change.
  const operations = new MediaOperations({ snapshot: catalog.snapshot.seed() });
  if (JSON.stringify(bundledModelCatalogue()) !== JSON.stringify(snapshot))
    throw Error("Rebuild @grida/ai before bundling: Models V2 seed");
  const values = {
    operations: [...operations.list(), ...operations.rigging.list()],
  };

  // Builds must expose the selected released facts, rather than stale dist from before generation.
  for (const [key, expected] of Object.entries(consumers.facts)) {
    const actual = key.split(".").reduce((v, k) => v[k], models);
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      throw Error(`Rebuild @grida/ai before bundling: ${key}`);
  }
  for (const [name, value] of Object.entries(values))
    write(path.join(root, "crates/grida-ai/data", name + ".json"), json(value));
  write(
    path.join(root, "packages/grida-ai/schemas/operations.generated.json"),
    json(values.operations)
  );
}
if (changed) process.exitCode = 1;
