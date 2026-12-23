// GRIDA-SEC-008 — generated subscription membership, default and wire-map drift refusal.
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseModelCatalogue } from "../../packages/grida-ai/src/catalogue/public-models.mts";
import { validatePolicy } from "./presets.mjs";
import { readRelease } from "./release.mjs";
import { projectChatGptSubscription } from "./subscription.mjs";
import { installedDefinitions } from "./compat/definitions.mjs";
import { projectFacts } from "./compat/projection.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const driver = "scripts/ai-catalogue/generate.mjs";
const { directory, release, publicModels, publicAgents } = readRelease();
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

test("clean builds derive only package-local modules and detect stale or invalid inputs", (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "grida-ai-generation-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const cache = ".cache/grida-models";
  const record = `${cache}/release.json`;
  const models = `${cache}/${basename(directory)}`;
  for (const name of [
    "data/ai",
    models,
    "scripts/ai-catalogue",
    "packages/grida-ai/src/catalogue/public-models.mts",
    "packages/grida-ai/src/catalogue/chat-model-identifier.mts",
  ]) {
    const target = join(fixture, name);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(root, name), target, { recursive: true });
  }
  mkdirSync(join(fixture, "node_modules"));
  symlinkSync(
    join(root, "node_modules/ajv"),
    join(fixture, "node_modules/ajv"),
    process.platform === "win32" ? "junction" : "dir"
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
    const bytes = Buffer.from(JSON.stringify(value));
    writeFileSync(target, bytes);
    // Simulate a new, internally consistent release for the projection tests.
    if (name.endsWith("/models.json") || name.endsWith("/agents.json"))
      update(`${models}/manifest.json`, (manifest) => {
        manifest.files[name.split("/").at(-1)] = {
          bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        };
      });
  }
  // No generated modules, dist, handwritten client files or Rust tree exist here.
  const sdk = "packages/grida-ai/src/catalogue/generated/installed.ts";
  const seed = "packages/grida-ai/src/catalogue/generated/seed.ts";
  const host = "packages/grida-ai-host/src/protocol/generated/subscription.ts";
  const validate = () => run("--validate", join(fixture, models));
  succeeds(validate());
  assert.match(run("--check").stderr, /scripts\/ai-catalogue\/setup.py/);
  for (const [name, edit, message] of [
    [
      "data/ai/compat/installed-v1.json",
      (policy) => policy.text.push("fixture/missing"),
      /Unknown public model/,
    ],
    [
      "data/ai/presets.json",
      (policy) => {
        policy.preferences["desktop_chat.image"].default_id = "fixture/missing";
      },
      /Unknown Desktop image default/,
    ],
    [
      "data/ai/chatgpt-subscription.json",
      (policy) => policy.retired_model_ids.push(policy.default_model_id),
      /Invalid ChatGPT subscription default or retired ID/,
    ],
  ]) {
    update(name, edit);
    assert.match(validate().stderr, message);
    cpSync(join(root, name), join(fixture, name));
  }
  for (const output of [sdk, seed, host, record])
    assert(!existsSync(join(fixture, output)));
  cpSync(join(root, record), join(fixture, record));
  for (const [output, options] of [
    [sdk, []],
    [host, ["--host"]],
  ]) {
    const missing = run(...options, "--check");
    assert.ok(missing.stderr.includes(output), missing.stderr);
    succeeds(run(...options));
    const file = join(fixture, output);
    const clean = readFileSync(file, "utf8");
    writeFileSync(file, "stale");
    const stale = run(...options, "--check");
    assert.ok(stale.stderr.includes(output), stale.stderr);
    assert.equal(readFileSync(file, "utf8"), "stale");
    succeeds(run(...options));
    succeeds(run(...options, "--check"));
    assert.equal(readFileSync(file, "utf8"), clean);
  }
  const imports = readFileSync(join(fixture, seed), "utf8");
  for (const name of ["manifest", "models", "agents"])
    assert(imports.includes(`"../../../../../${models}/${name}.json"`));
  assert(imports.length < 1024);
  writeFileSync(
    join(fixture, seed),
    imports.replace(basename(directory), "stale")
  );
  assert(run("--check").stderr.includes(seed));
  succeeds(run());
  // An old snapshot must never satisfy a different selection.
  update(record, (selection) => {
    selection.tag = "v2.20990101.0";
  });
  assert.match(
    run("--check").stderr,
    /Invalid Models V2 manifest or release version/
  );
  update(record, (selection) => {
    selection.sha256 = "../another-release";
  });
  assert.match(run("--check").stderr, /Invalid Models release record/);
  cpSync(join(root, record), join(fixture, record));
  const licence = join(fixture, models, "LICENSE");
  writeFileSync(licence, "");
  assert.match(validate().stderr, /Missing Models licence/);
  cpSync(join(directory, "LICENSE"), licence);
  for (const asset of ["models.json", "agents.json"]) {
    const target = join(fixture, models, asset);
    const original = readFileSync(target);
    for (const bad of [original.subarray(1), Buffer.alloc(original.length)]) {
      writeFileSync(target, bad);
      assert.match(run("--check").stderr, /asset does not match manifest/);
    }
    writeFileSync(target, original);
  }
  for (const [name, edit, output] of [
    [
      "data/ai/presets.json",
      (data) => {
        data.tiers.nano = data.tiers.mini;
      },
      sdk,
    ],
    [
      `${models}/models.json`,
      (data) => {
        data["text.catalog"][presets.tiers.nano].label = "Changed public label";
      },
      sdk,
    ],
    [
      "data/ai/chatgpt-subscription.json",
      (data) => {
        data.default_model_id = Object.values(
          publicAgents.agents["openai-codex"].models
        )[0].canonical_model_id;
      },
      host,
    ],
    [
      `${models}/agents.json`,
      (data) => {
        const entries = data.agents["openai-codex"].models;
        const key = Object.keys(entries)[0];
        entries["changed-wire-binding"] = entries[key];
        delete entries[key];
      },
      host,
    ],
  ]) {
    update(name, edit);
    const options = output === sdk ? [] : ["--host"];
    const result = run(...options, "--check");
    assert.equal(result.status, 1, result.error?.message || result.stderr);
    assert.ok(result.stderr.includes(output), result.stderr);
    succeeds(run(...options));
    succeeds(run(...options, "--check"));
  }
  // Live catalogues can omit the version, but a packaged client must have a fallback.
  update(`${models}/agents.json`, (data) => {
    delete data.agents["openai-codex"].client_version;
  });
  const missingClient = run("--check");
  assert.equal(missingClient.status, 1);
  assert.match(missingClient.stderr, /valid Codex client version/);
  update(`${models}/manifest.json`, (data) => {
    data.version = "v1.0.0";
  });
  assert.match(run("--check").stderr, /Invalid Models V2 manifest/);
});
