// GRIDA-SEC-008 — generated subscription membership, default and wire-map drift refusal.
import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseModelCatalogue } from "../../packages/grida-ai/src/catalogue/public-models.mts";
import { installedDefinitions, validatePolicy } from "./presets.mjs";
import {
  projectChatGptSubscription,
  projectFacts,
  openRouterPngModels,
} from "./projection.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const driver = "scripts/ai-catalogue/generate.mjs";
const packageRequire = createRequire(
  join(root, "packages/grida-ai/package.json")
);
const publicModels = packageRequire("@grida/ai-models/models.json");
const publicAgents = packageRequire("@grida/ai-models/agents.json");
const release = packageRequire("@grida/ai-models/package.json").version;
const presets = JSON.parse(
  readFileSync(join(root, "data/ai/presets.json"), "utf8")
);
const service = { ...presets, definitions: installedDefinitions(presets) };
const subscriptionDefinition = JSON.parse(
  readFileSync(join(root, "data/ai/chatgpt-subscription.json"), "utf8")
);

test("authored policy rejects membership lists, bad recommendations and unknown overrides", () => {
  validatePolicy(presets, subscriptionDefinition);
  for (const edit of [
    (policy) => {
      policy.definitions = {};
    },
    (policy) => {
      policy.image.overrides["missing/model"] = policy.image.request_defaults;
    },
    (policy) => {
      policy.preferences.text.default_id = "openai/gpt-5.5";
    },
    (policy) => {
      policy.excluded_text_ids.push(policy.tiers.nano);
    },
    (policy) => {
      policy.video.request_defaults.duration = 0;
    },
    (policy) => {
      policy.features.text = { ids: ["other"], status: "listed" };
    },
    (policy) => {
      policy.preferences.image.order = ["a", "a"];
    },
  ]) {
    const invalid = structuredClone(presets);
    edit(invalid);
    assert.throws(() => {
      validatePolicy(invalid, subscriptionDefinition);
      installedDefinitions(invalid);
    });
  }
  assert.throws(
    () => validatePolicy(presets, { ...subscriptionDefinition, models: [] }),
    /Invalid subscription/
  );
});

test("new public text, image and video IDs reach the V2 seed without expanding installed operations", () => {
  const next = structuredClone(publicModels);
  for (const [family, original, id] of [
    ["text.catalog", "openai/gpt-6.2-sol", "fixture/chat"],
    ["image.models", "openai/gpt-image-2", "fixture/image"],
    ["video.models", "google/veo-3.1", "fixture/video"],
  ]) {
    next[family][id] = { ...next[family][original], id };
  }
  const seed = parseModelCatalogue(release, next, publicAgents);
  assert.equal(seed.text["fixture/chat"].id, "fixture/chat");
  assert.equal(seed.visual.image["fixture/image"].id, "fixture/image");
  assert.equal(seed.visual.video["fixture/video"].id, "fixture/video");
  assert.deepEqual(
    projectFacts(next, service),
    projectFacts(publicModels, service)
  );
});

test("V2 keeps exact OpenRouter video inputs and only supported per-second prices", () => {
  const { video } = parseModelCatalogue(
    release,
    publicModels,
    publicAgents
  ).visual;
  const wan = video["alibaba/wan-3.0"].bindings.openrouter;
  assert.deepEqual(wan.endpoints[0].videoParameters.resolutions, [
    "480p",
    "720p",
    "1080p",
  ]);
  assert.deepEqual(wan.endpoints[0].videoParameters.aspectRatios, [
    "16:9",
    "4:3",
    "1:1",
    "3:4",
    "9:16",
  ]);
  assert.deepEqual(
    wan.endpoints[0].videoParameters.duration.values,
    Array.from({ length: 29 }, (_, i) => i + 2)
  );
  assert.deepEqual(wan.videoUsdPerSecond, {
    "480p": { unspecified: 0.05 },
    "720p": { unspecified: 0.1 },
    "1080p": { unspecified: 0.2 },
  });

  const omni = video["google/gemini-omni-1.2-flash"].bindings.openrouter;
  const omniInputs = omni.endpoints[0].videoParameters;
  assert.equal(omniInputs.duration.min, 3);
  assert.equal(omniInputs.duration.max, 15);
  assert.equal(omniInputs.resolutions, undefined);
  assert.equal(omniInputs.aspectRatios, undefined);
  assert.equal(omni.videoUsdPerSecond["720p"].audio, 0.069504);
  const veo = video["google/veo-3.1"].bindings.openrouter;
  assert.deepEqual(veo.endpoints[0].videoParameters.duration.values, [4, 6, 8]);
  assert.deepEqual(video["google/veo-3.1"].options.aspect_ratios, [
    "16:9",
    "9:16",
  ]);
  assert.equal(
    video["bytedance/seedance-2.0"].bindings.openrouter.videoUsdPerSecond,
    undefined
  );
});

test("V2 intersects exact duration bounds and choices and keeps opaque SKUs out of prices", () => {
  const next = structuredClone(publicModels);
  const wan = next["video.models"]["alibaba/wan-3.0"].providers.openrouter;
  wan.endpoints[0].parameters.duration = {
    type: "integer",
    minimum: 4,
    maximum: 8,
    enum: [2, 4, 6, 8, 10],
  };
  wan.pricing.skus = {
    duration_seconds_480p: "not-a-price",
    duration_seconds_720p: "0.1",
    duration_seconds_2160p: "0.9",
    video_tokens_1080p: "0.00017",
    cents_per_image_input: "4",
  };
  const binding = parseModelCatalogue(release, next, publicAgents).visual.video[
    "alibaba/wan-3.0"
  ].bindings.openrouter;
  assert.deepEqual(binding.endpoints[0].videoParameters.duration, {
    min: 4,
    max: 8,
    values: [4, 6, 8],
  });
  assert.deepEqual(binding.videoUsdPerSecond, { "720p": { unspecified: 0.1 } });
});

test("V2 rejects a video price tier with any invalid declared mode", () => {
  const next = structuredClone(publicModels);
  const model = "google/gemini-omni-1.2-flash";
  next["video.models"][model].providers.openrouter.pricing.usd_per_second = {
    "360p": { audio: 0.02 },
    "480p": { silent: 0.03 },
    "720p": { audio: "0.4", silent: 0.2 },
    "1080p": { audio: 0.4, silent: null },
    "4K": { audio: 0.6, silent: 0.5 },
  };
  const binding = parseModelCatalogue(release, next, publicAgents).visual.video[
    model
  ].bindings.openrouter;
  assert.deepEqual(binding.videoUsdPerSecond, {
    "360p": { audio: 0.02, silent: undefined },
    "480p": { audio: undefined, silent: 0.03 },
    "4K": { audio: 0.6, silent: 0.5 },
  });
});

test("V2 projects complete still-image rates without mixing prices of different units", () => {
  const { image } = parseModelCatalogue(
    release,
    publicModels,
    publicAgents
  ).visual;
  const flux2 = image["bfl/flux-2-max"].bindings;
  assert.deepEqual(flux2.openrouter.imageUsdPerImage, {
    low: 0.07,
    high: 0.07,
  });
  assert.equal(flux2.fal.imageUsdPerImage, undefined);
  const flux3 = image["bfl/flux-3-image"].bindings;
  assert.deepEqual(flux3.openrouter.imageUsdPerImage, {
    low: 0.041,
    high: 0.607,
  });
  assert.equal(
    image["openai/gpt-image-2.6-sunburst"].bindings.openrouter.imageUsdPerImage,
    undefined
  );

  const next = structuredClone(publicModels);
  next["image.models"]["bfl/flux-3-image"].providers.openrouter.pricing.tiers[
    "4k"
  ] = "invalid";
  assert.equal(
    parseModelCatalogue(release, next, publicAgents).visual.image[
      "bfl/flux-3-image"
    ].bindings.openrouter.imageUsdPerImage,
    undefined
  );
});

test("native OpenRouter PNG uses exact binding facts independently of the installed SDK", () => {
  const model = structuredClone(
    publicModels["text.catalog"]["openai/gpt-6.2-sol"]
  );
  const id = "fixture/new-model";
  const binding = model.providers.openrouter;
  model.id = binding.id = id;
  binding.url = "https://openrouter.ai/" + id;
  const source = { "text.catalog": { [id]: model } };
  assert.deepEqual(openRouterPngModels(source, []), [id]);
  assert.deepEqual(openRouterPngModels(source, [id]), []);
  for (const modify of [
    (row) => {
      row.providers.openrouter.id = "other";
    },
    (row) => {
      row.providers.openrouter.url += "/different";
    },
    (row) => {
      row.providers.openrouter.capabilities.tools = false;
    },
    (row) => {
      row.providers.openrouter.capabilities.streaming = false;
    },
    (row) => {
      delete row.providers.openrouter.capabilities.image_input;
    },
    (row) => {
      row.image_input_mimes = ["image/jpeg"];
    },
    (row) => {
      row.tool_call = false;
    },
    (row) => {
      row.providers.openrouter.deprecated = true;
    },
  ]) {
    const changed = structuredClone(source);
    modify(changed["text.catalog"][id]);
    assert.deepEqual(openRouterPngModels(changed, []), []);
  }
});

test("public Models is the only factual source and unsupported bindings remain unavailable", () => {
  const projected = projectFacts(publicModels, service);
  assert.deepEqual(
    projected["audio.transcription.models"]["openai/gpt-transcribe"]
      .provider_ids,
    ["grida", "openai", "openrouter", "vercel"]
  );
  assert.equal(
    projected["image.models"]["openai/gpt-image-2"].providers.fal.id,
    publicModels["image.models"]["openai/gpt-image-2"].providers.fal.id
  );
  const seedance =
    projected["video.models"]["bytedance/seedance-2.0"].providers.openrouter;
  assert.equal(seedance.input, "text");
  assert.deepEqual(
    seedance.pricing,
    publicModels["video.models"]["bytedance/seedance-2.0"].providers.openrouter
      .pricing
  );
  assert.equal(seedance.pricing.usd_per_second, undefined);
  assert.equal(
    projected["image.models"]["openai/gpt-image-2"].providers.openrouter
      .avg_cost_usd,
    undefined
  );
  assert.equal(
    projected["embedding.models"][presets.library_embedding.model_id]
      .dimensions,
    presets.library_embedding.dimensions
  );
  const altered = structuredClone(publicModels);
  altered["image.models"]["openai/gpt-image-2"].label = "Changed public label";
  assert.equal(
    projectFacts(altered, service)["image.models"]["openai/gpt-image-2"].label,
    "Changed public label"
  );
  delete altered["image.models"]["openai/gpt-image-2"];
  assert.throws(() => projectFacts(altered, service), /Unknown public model/);
});

test("the subscription seed uses exact agent selectors and the product default", () => {
  const project = (models, agents, profile = subscriptionDefinition) =>
    projectChatGptSubscription(
      parseModelCatalogue(release, models, agents),
      profile
    );
  const derived = project(publicModels, publicAgents);
  assert.equal(derived.model_ids[0], subscriptionDefinition.default_model_id);
  for (const [selector, entry] of Object.entries(
    publicAgents.agents["openai-codex"].models
  ))
    assert.equal(derived.wire_models[entry.canonical_model_id], selector);
  const changed = structuredClone(publicAgents);
  const selectors = changed.agents["openai-codex"].models;
  const [previous, entry] = Object.entries(selectors)[0];
  delete selectors[previous];
  selectors["agent-specific-wire"] = entry;
  assert.equal(
    project(publicModels, changed).wire_models[entry.canonical_model_id],
    "agent-specific-wire"
  );
  assert.throws(
    () =>
      project(publicModels, publicAgents, {
        ...subscriptionDefinition,
        default_model_id: "openai/missing",
      }),
    /default/
  );
  for (const id of subscriptionDefinition.retired_model_ids)
    assert.equal(derived.wire_models[id], undefined);
});

test("the V2 core keeps foreign agent and provider selectors while native projection filters them", () => {
  const models = structuredClone(publicModels);
  const agents = structuredClone(publicAgents);
  const offered = agents.agents["openai-codex"].models;
  const [selector, first] = Object.entries(offered)[0];
  offered["future+selector"] = first;
  agents.agents["other-agent"] = {
    models: {
      "other+selector": {
        ...first,
        service_tiers: { economy: { service_tier: "deferred" } },
      },
    },
  };
  const id = first.canonical_model_id;
  const bindings = models["text.catalog"][id].providers;
  bindings.future = {
    ...bindings.openai,
    provider: "future",
    id: "new+format",
  };
  const snapshot = parseModelCatalogue(release, models, agents);
  assert.equal(snapshot.agents["openai-codex"][selector].canonicalModelId, id);
  assert.equal(
    snapshot.agents["openai-codex"]["future+selector"].canonicalModelId,
    id
  );
  assert.equal(
    snapshot.agents["other-agent"]["other+selector"].serviceTiers.economy,
    "deferred"
  );
  assert.equal(snapshot.text[id].bindings.future.wireModel, "new+format");
  assert.equal(
    projectChatGptSubscription(snapshot, subscriptionDefinition).wire_models[
      id
    ],
    selector
  );
  assert.equal(snapshot.text[id].bindings.openai.wireModel, bindings.openai.id);
});

test("public release, product presets and generated native input copies cannot drift silently", (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "grida-ai-generation-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  for (const name of [
    ".oxfmtrc.jsonc",
    "data/ai/presets.json",
    "data/ai/chatgpt-subscription.json",
    "data/ai/native-inputs.json",
    "data/ai/schemas",
    "scripts/ai-catalogue/installed-v1.json",
    "scripts/ai-catalogue/presets.mjs",
    "packages/grida-ai/package.json",
    "packages/grida-ai/src/catalogue",
    "packages/grida-ai/schemas/inputs.generated.json",
    "packages/grida-ai-host/src/protocol/chatgpt.ts",
    "crates/grida-agent-master/data/economy-model.txt",
    "scripts/ai-catalogue/generate.mjs",
    "scripts/ai-catalogue/projection.mjs",
  ]) {
    const target = join(fixture, name);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(root, name), target, { recursive: true });
  }
  mkdirSync(join(fixture, "node_modules"));
  symlinkSync(
    join(root, "node_modules/oxfmt"),
    join(fixture, "node_modules/oxfmt"),
    process.platform === "win32" ? "junction" : "dir"
  );
  symlinkSync(
    join(root, "node_modules/ajv"),
    join(fixture, "node_modules/ajv"),
    process.platform === "win32" ? "junction" : "dir"
  );
  const installed = join(
    fixture,
    "packages/grida-ai/node_modules/@grida/ai-models"
  );
  mkdirSync(installed, { recursive: true });
  for (const name of ["package.json", "models.json", "agents.json"])
    cpSync(
      packageRequire.resolve(`@grida/ai-models/${name}`),
      join(installed, name)
    );
  function run(...args) {
    return spawnSync(process.execPath, [join(fixture, driver), ...args], {
      cwd: fixture,
      encoding: "utf8",
      timeout: 60_000,
    });
  }
  function succeeds(result) {
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  }
  function update(name, edit) {
    const target = join(fixture, name);
    const value = JSON.parse(readFileSync(target, "utf8"));
    edit(value);
    writeFileSync(target, JSON.stringify(value));
  }
  succeeds(run("--check"));
  const projections = [
    "packages/grida-ai/schemas/inputs.generated.json",
    "packages/grida-ai-host/src/protocol/chatgpt.ts",
    "crates/grida-agent-master/data/economy-model.txt",
    ...[
      "model-catalogue.generated.json",
      "models.ts",
      "grida/catalog.ts",
      "grida/preferences.ts",
      "grida/tiers.ts",
    ].map((name) => `packages/grida-ai/src/catalogue/${name}`),
  ].map((name) => join(fixture, name));
  const crlf = projections.map((name) => {
    const text = readFileSync(name, "utf8").replace(/\r?\n/g, "\r\n");
    writeFileSync(name, text);
    return text;
  });
  succeeds(run("--check"));
  assert.deepEqual(
    projections.map((name) => readFileSync(name, "utf8")),
    crlf
  );
  for (const [name, edit, stale] of [
    [
      "data/ai/presets.json",
      (data) => {
        data.tiers.nano = data.tiers.mini;
      },
      "economy-model.txt",
    ],
    [
      "packages/grida-ai/node_modules/@grida/ai-models/models.json",
      (data) => {
        data["text.catalog"][presets.tiers.nano].label = "Changed public label";
      },
      "model-catalogue.generated.json",
    ],
    [
      "data/ai/presets.json",
      (data) => {
        data.preferences.text.default_id = data.tiers.pro;
      },
      "preferences.ts",
    ],
    [
      "data/ai/native-inputs.json",
      (data) => {
        data.image.properties.n.maximum = 15;
      },
      "inputs.generated.json",
    ],
    [
      "data/ai/chatgpt-subscription.json",
      (data) => {
        data.default_model_id = Object.values(
          publicAgents.agents["openai-codex"].models
        )[0].canonical_model_id;
      },
      "chatgpt.ts",
    ],
    [
      "packages/grida-ai/node_modules/@grida/ai-models/agents.json",
      (data) => {
        const entries = data.agents["openai-codex"].models;
        const key = Object.keys(entries)[0];
        entries["changed-wire-binding"] = entries[key];
        delete entries[key];
      },
      "chatgpt.ts",
    ],
  ]) {
    update(name, edit);
    const result = run("--check");
    assert.equal(result.status, 1, result.error?.message || result.stderr);
    assert.ok(result.stderr.includes(stale), result.stderr);
    succeeds(run());
    succeeds(run("--check"));
  }
  for (const name of ["packages/grida-ai-host/src/protocol/chatgpt.ts"]) {
    const target = join(fixture, name);
    writeFileSync(
      target,
      readFileSync(target, "utf8").replace("gpt-6.1-sol", "stale-model")
    );
    const result = run("--check");
    assert.equal(result.status, 1, result.error?.message || result.stderr);
    assert.ok(result.stderr.includes(name), result.stderr);
    succeeds(run());
    succeeds(run("--check"));
  }
  // Live catalogues can omit the version, but a packaged client must have a fallback.
  update(
    "packages/grida-ai/node_modules/@grida/ai-models/agents.json",
    (data) => {
      delete data.agents["openai-codex"].client_version;
    }
  );
  const missingClient = run("--check");
  assert.equal(missingClient.status, 1);
  assert.match(missingClient.stderr, /valid Codex client version/);
  update(
    "packages/grida-ai/node_modules/@grida/ai-models/package.json",
    (data) => {
      data.version = "0.0.0";
    }
  );
  assert.match(run("--check").stderr, /Expected installed Models/);
});
