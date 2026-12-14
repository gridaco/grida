import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ModelCatalogueStore } from "./model-catalogue";
import { createMediaDaemon } from "./media-server";
import { DaemonTransport } from "@grida/daemon/transport";
import {
  bundledModelCatalogue,
  ChatModels,
  VisualModels,
} from "@grida/ai/catalogue";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "grida-models-v2-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const seedVersion = bundledModelCatalogue().version;
const nextVersion = seedVersion.replace(/\d+$/, (iteration) =>
  String(Number(iteration) + 1)
);
const resolver =
  "https://data.jsdelivr.com/v1/packages/npm/@grida/ai-models/resolved?specifier=2";
const policy =
  "https://raw.githubusercontent.com/gridaco/grida/main/data/ai/codex-compatibility.json";
function release(
  version: string,
  {
    agentCanonical = "lab/new-chat",
    imageBinding,
    clientVersion,
  }: {
    agentCanonical?: string;
    imageBinding?: string;
    clientVersion?: unknown;
  } = {}
) {
  const canonical = "lab/new-chat";
  const models = JSON.stringify({
    $schema: "https://grida.co/schemas/ai-model-facts-v2.json",
    ...(imageBinding && {
      "image.models": {
        "fixture/new-image": {
          id: "fixture/new-image",
          label: "New image",
          release: { date: "2026-11-23" },
          providers: {
            openrouter: {
              id: imageBinding,
              provider: "openrouter",
              pricing: { type: "per_image_flat" },
            },
            fal: {
              id: "fixture/unsupported",
              provider: "fal",
              pricing: { type: "unsupported" },
            },
          },
        },
      },
    }),
    "video.models": {
      "fixture/new-video": {
        id: "fixture/new-video",
        label: "New video",
        release: { date: "2026-11-23" },
        providers: {
          fal: {
            provider: "fal",
            id: "fixture/text-video",
            input: "text",
            pricing: { type: "per_second" },
          },
          vercel: {
            provider: "vercel",
            id: "fixture/unsupported",
            input: "unsupported",
            pricing: { type: "per_second" },
          },
        },
      },
    },
    "text.catalog": {
      [canonical]: {
        id: canonical,
        label: "New chat",
        tool_call: true,
        providers: {
          openrouter: {
            provider: "openrouter",
            id: "exact-router-selector",
            capabilities: { tools: true },
            limits: { max_output_tokens: 1000 },
          },
        },
      },
    },
  });
  const agents = JSON.stringify({
    $schema: "https://grida.co/schemas/ai-agents-v2.json",
    agents: {
      "openai-codex": {
        client_version: clientVersion,
        models: {
          "agent-selector": {
            canonical_model_id: agentCanonical,
            minimal_client_version: "0.177.0",
            service_tiers: { fast: { service_tier: "priority" } },
          },
        },
      },
    },
  });
  const files = Object.fromEntries(
    [
      ["models.json", models],
      ["agents.json", agents],
    ].map(([name, data]) => [
      name,
      {
        sha256: createHash("sha256").update(data).digest("hex"),
        bytes: Buffer.byteLength(data),
      },
    ])
  );
  const base = "https://cdn.jsdelivr.net/npm/@grida/ai-models@" + version + "/";
  return new Map([
    [resolver, JSON.stringify({ version })],
    [
      base + "manifest.json",
      JSON.stringify({ schema_version: 2, version: "v" + version, files }),
    ],
    [base + "models.json", models],
    [base + "agents.json", agents],
  ]);
}
function transport(assets: Map<string, string>) {
  return vi.fn<typeof fetch>(async (url, init) => {
    expect(init?.credentials).toBe("omit");
    expect(init?.redirect).toBe("error");
    const contents = assets.get(String(url));
    return new Response(contents, {
      status: contents === undefined ? 404 : 200,
    });
  });
}

it("refreshes the adapter independently, retaining a valid mapping across failures, restart and rollback", async () => {
  const codex = { adapter: "desktop-responses-v1", bundledVersion: "0.170.0" };
  const assets = release(nextVersion);
  const request = transport(assets);
  const store = new ModelCatalogueStore({ directory, codex, fetch: request });
  const publish = (version: string) =>
    assets.set(
      policy,
      JSON.stringify({
        schema: 1,
        adapters: { [codex.adapter]: version },
      })
    );

  await store.refresh();
  expect(store.view().version).toBe(nextVersion);
  // The selector minimum alone cannot promote a client.
  expect(store.codex?.version).toBe("0.170.0");
  assets.clear();
  publish("0.177.0");
  request.mockClear();
  await Promise.all([store.refresh(), store.refresh()]);
  expect(request.mock.calls.filter(([url]) => url === policy)).toHaveLength(1);
  expect(store.codex?.version).toBe("0.177.0");

  for (const invalid of [
    "{}",
    "invalid",
    "x".repeat(8193),
    JSON.stringify({ schema: 1, adapters: { other: "1.0.0" } }),
    JSON.stringify({
      schema: 1,
      adapters: { [codex.adapter]: "0.177.3" },
      follow_patches: codex.adapter,
    }),
    JSON.stringify({
      schema: 1,
      adapters: { [codex.adapter]: "0.177.0&key=x" },
    }),
  ]) {
    assets.set(policy, invalid);
    await store.refresh();
    expect(store.codex?.version).toBe("0.177.0");
  }

  const offline = new ModelCatalogueStore({
    directory,
    codex,
    offline: true,
    fetch: request,
  });
  request.mockClear();
  await offline.start();
  expect(offline.codex?.version).toBe("0.177.0");
  const other = new ModelCatalogueStore({
    directory,
    codex: { ...codex, adapter: "other" },
    offline: true,
    fetch: request,
  });
  await other.start();
  expect(other.codex?.version).toBe("0.170.0");
  expect(request).not.toHaveBeenCalled();

  publish("0.99.0");
  await store.refresh();
  expect(store.codex?.version).toBe("0.99.0");
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    store.codex!.report(store.view(), "available");
    expect(JSON.parse(log.mock.calls[0][1])).toEqual({
      adapter: codex.adapter,
      clientVersion: "0.99.0",
      catalogue: nextVersion,
      policyRefresh: "refreshed",
      source: "remote",
      accountDiscovery: "available",
      aboveVersion: ["agent-selector"],
    });
  } finally {
    log.mockRestore();
    store.dispose();
    offline.dispose();
    other.dispose();
  }
});

function codexRelease(version: string) {
  return {
    version,
    source_url: "https://github.com/openai/codex/releases/tag/rust-v" + version,
  };
}

it("adopts a patch-only publication and persists a rollback even when the baseline stays the same", async () => {
  const codex = { adapter: "desktop-responses-v1", bundledVersion: "0.177.0" };
  const pin = { schema: 1, adapters: { [codex.adapter]: "0.177.3" } };
  const follow = JSON.stringify({ ...pin, follow_patches: [codex.adapter] });
  const assets = release(nextVersion, {
    clientVersion: codexRelease("0.177.4"),
  });
  const fetch = transport(assets);
  const store = new ModelCatalogueStore({ directory, codex, fetch });
  async function restored() {
    const offline = new ModelCatalogueStore({
      directory,
      codex,
      offline: true,
    });
    await offline.start();
    offline.dispose();
    return offline.codex!.version;
  }

  // A catalogue alone cannot opt an adapter into following patches.
  await store.refresh();
  expect(store.codex!.version).toBe("0.177.0");
  assets.set(policy, follow);
  expect(await store.refresh()).toBe(true);
  expect(store.codex!.version).toBe("0.177.4");
  expect(await restored()).toBe("0.177.4");
  const newer = nextVersion.replace(/\d+$/, (n) => String(Number(n) + 1));
  assets.clear();
  for (const [url, body] of release(newer, {
    clientVersion: codexRelease("0.177.10"),
  })) {
    assets.set(url, body);
  }
  // The policy host might be serving a rollback. A failed read must not
  // authorize a newly published patch from the previous opt-in.
  await store.refresh();
  expect(store.view().version).toBe(newer);
  expect(store.codex!.version).toBe("0.177.4");
  expect(await restored()).toBe("0.177.4");
  assets.set(policy, follow);
  expect(await store.refresh()).toBe(true);
  expect(store.codex!.version).toBe("0.177.10");
  expect(await restored()).toBe("0.177.10");
  assets.set(policy, JSON.stringify(pin));
  expect(await store.refresh()).toBe(true);
  expect(store.codex!.version).toBe("0.177.3");
  expect(await restored()).toBe("0.177.3");
  store.dispose();
});

it.each([
  undefined,
  codexRelease("0.177.2"),
  codexRelease("0.178.0"),
  codexRelease("0.1770.4"),
  codexRelease("0.177.4-beta"),
  codexRelease("0.177.4&other=1"),
  codexRelease("0.177.10000"),
  { version: "0.177.4" },
  { ...codexRelease("0.177.3"), version: "0.177.4" },
])(
  "keeps the reviewed version and selectors for an ineligible client release %j",
  async (clientVersion) => {
    const codex = {
      adapter: "desktop-responses-v1",
      bundledVersion: "0.177.0",
    };
    const assets = release(nextVersion, { clientVersion });
    assets.set(
      policy,
      JSON.stringify({
        schema: 1,
        adapters: { [codex.adapter]: "0.177.3" },
        follow_patches: [codex.adapter],
      })
    );
    const store = new ModelCatalogueStore({
      directory,
      codex,
      fetch: transport(assets),
    });
    await store.refresh();
    expect(
      store.view().agents["openai-codex"]?.["agent-selector"]
        .minimalClientVersion
    ).toBe("0.177.0");
    expect(store.codex!.version).toBe("0.177.3");
    store.dispose();
  }
);

it("updates a seed to one exact release, coalesces readers and restores validated facts after restart", async () => {
  const request = transport(release(nextVersion));
  const store = new ModelCatalogueStore({ directory, fetch: request });
  expect(store.view().version).toBe(seedVersion);
  expect(await Promise.all([store.refresh(), store.refresh()])).toEqual([
    true,
    true,
  ]);
  expect(request).toHaveBeenCalledTimes(4);
  const snapshot = store.view();
  expect(snapshot.agents["openai-codex"]?.["agent-selector"]).toEqual({
    canonicalModelId: "lab/new-chat",
    minimalClientVersion: "0.177.0",
    serviceTiers: { fast: "priority" },
  });
  expect(snapshot.text["lab/new-chat"].bindings.openrouter).toMatchObject({
    wireModel: "exact-router-selector",
    tools: true,
    outputLimit: 1000,
  });
  expect(ChatModels.list(snapshot, { provider: "openrouter" })).toMatchObject([
    { modelId: "lab/new-chat", wireModel: "exact-router-selector" },
  ]);
  expect(VisualModels.list(snapshot, "video")).toMatchObject([
    { id: "fixture/new-video", providers: { fal: { text: true } } },
  ]);
  expect(
    VisualModels.video(snapshot, "fixture/new-video", "fal")
  ).toMatchObject({ binding_id: "fixture/text-video" });
  expect(
    VisualModels.video(snapshot, "fixture/new-video", "fal", true)
  ).toBeNull();
  expect(
    VisualModels.video(snapshot, "fixture/new-video", "vercel")
  ).toBeNull();
  expect(await store.refresh()).toBe(false);
  expect(request).toHaveBeenCalledTimes(5);
  store.dispose();

  const offline = new ModelCatalogueStore({
    directory,
    fetch: transport(new Map()),
  });
  try {
    await offline.start();
    expect(offline.view()).toEqual(snapshot);
    expect(await offline.refresh()).toBe(false);
    expect(offline.view()).toEqual(snapshot);
  } finally {
    offline.dispose();
  }
});

it.each([
  "missing-file",
  "mismatched-version",
  "checksum",
  "broken-reference",
  "oversize",
  "unsupported-major",
] as const)(
  "retains last good data when the next publication has %s",
  async (failure) => {
    const assets = release(nextVersion);
    const resource = (name: string) =>
      [...assets.keys()].find((url) => url.endsWith("/" + name))!;
    if (failure === "missing-file") assets.delete(resource("agents.json"));
    if (failure === "mismatched-version") {
      const key = resource("manifest.json");
      assets.set(
        key,
        assets.get(key)!.replace("v" + nextVersion, "v" + seedVersion)
      );
    }
    if (failure === "checksum") {
      const key = resource("models.json");
      assets.set(key, assets.get(key)!.replace("New chat", "Bad chat"));
    }
    if (failure === "oversize")
      assets.set(resource("agents.json"), " ".repeat(256 * 1024 + 1));
    if (failure === "unsupported-major")
      assets.set(resolver, '{"version":"3.20261122.0"}');
    if (failure === "broken-reference") {
      for (const [url, data] of release(nextVersion, {
        agentCanonical: "lab/missing",
      }))
        assets.set(url, data);
    }
    const store = new ModelCatalogueStore({
      directory,
      fetch: transport(assets),
    });
    expect(await store.refresh()).toBe(false);
    expect(store.view().version).toBe(seedVersion);
    await expect(
      readFile(join(directory, "catalogue-v2.json"))
    ).rejects.toMatchObject({ code: "ENOENT" });
  }
);

it("falls back to the installed seed when offline with a torn cache", async () => {
  await writeFile(join(directory, "catalogue-v2.json"), "{");
  const store = new ModelCatalogueStore({
    directory,
    fetch: transport(new Map()),
  });
  try {
    await store.start();
    expect(await store.refresh()).toBe(false);
    expect(store.view().version).toBe(seedVersion);
  } finally {
    store.dispose();
  }
});

it("keeps a previously published snapshot on disk and in memory after a partial update or rollback", async () => {
  const assets = release(nextVersion);
  const store = new ModelCatalogueStore({
    directory,
    fetch: transport(assets),
  });
  expect(await store.refresh()).toBe(true);
  const current = store.view();
  const persisted = await readFile(join(directory, "catalogue-v2.json"));
  const newer = nextVersion.replace(/\d+$/, (n) => String(Number(n) + 1));
  assets.set(resolver, JSON.stringify({ version: newer }));
  expect(await store.refresh()).toBe(false);
  assets.set(resolver, JSON.stringify({ version: seedVersion }));
  expect(await store.refresh()).toBe(false);
  expect(store.view()).toBe(current);
  expect(await readFile(join(directory, "catalogue-v2.json"))).toEqual(
    persisted
  );
});

it("serves the seed while a first-launch network check is pending and cancels it on shutdown", async () => {
  const request = vi.fn<typeof fetch>(async (_, init) => {
    const signal = init!.signal!;
    signal.throwIfAborted();
    return new Promise<Response>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      })
    );
  });
  const store = new ModelCatalogueStore({ directory, fetch: request });
  try {
    await store.start();
    expect(store.view().version).toBe(seedVersion);
    expect(request).toHaveBeenCalledTimes(1);
    const refresh = store.refresh();
    store.dispose();
    expect(await refresh).toBe(false);
  } finally {
    store.dispose();
  }
});

it("restores the last validated release with all catalogue requests disabled", async () => {
  const online = new ModelCatalogueStore({
    directory,
    fetch: transport(release(nextVersion)),
  });
  expect(await online.refresh()).toBe(true);
  online.dispose();
  const fetch = transport(new Map());
  const offline = new ModelCatalogueStore({ directory, fetch, offline: true });
  try {
    await offline.start();
    expect(offline.view().version).toBe(nextVersion);
    expect(await offline.refresh()).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    offline.dispose();
  }
});

it("uses one verified runtime snapshot for media listing and a real sidecar image request", async () => {
  const catalogue = join(directory, "catalogue");
  const main = new ModelCatalogueStore({
    directory: catalogue,
    fetch: transport(
      release(nextVersion, { imageBinding: "fixture/exact-selector" })
    ),
  });
  const request = vi.fn<typeof fetch>(async () =>
    Response.json({
      data: [{ b64_json: "iVBORw0KGgo=" }],
    })
  );
  const password = "synthetic-private-host-password";
  const origin = "https://desktop.invalid";
  const daemon = createMediaDaemon({
    password,
    user_data_path: join(directory, "state"),
    model_catalogue: catalogue,
    http_access: {
      allowed_origins: [origin],
      allowed_referer_paths: ["/desktop"],
    },
    provider_http: {
      request,
      download: async () => {
        throw Error("unexpected download");
      },
    },
  });
  const call = async (route: string, input?: unknown) =>
    daemon.fetch(
      new Request(new URL(route, origin), {
        method: input === undefined ? "GET" : "POST",
        headers: {
          authorization: DaemonTransport.buildBasicAuthHeader(password),
          origin,
          referer: origin + "/desktop/settings",
          "content-type": "application/json",
        },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
      })
    );
  try {
    await daemon.start({ listen: false });
    const before = await (await call("/providers/visual/models")).json();
    expect(
      before.image.some(({ id }: { id: string }) => id === "fixture/new-image")
    ).toBe(false);
    expect(await main.refresh()).toBe(true);
    const current = await (await call("/providers/visual/models")).json();
    expect(current).toMatchObject({
      version: nextVersion,
      image: [
        {
          id: "fixture/new-image",
          providers: { openrouter: { text: true } },
          release_date: "2026-11-23",
        },
      ],
    });
    expect(current.image[0].providers).not.toHaveProperty("fal");
    expect(JSON.stringify(current)).not.toContain("fixture/exact-selector");

    const selection = {
      model_id: "fixture/new-image",
      prompt: "Synthetic image",
    };
    expect(
      (await call("/images/generate", { ...selection, provider: "openrouter" }))
        .status
    ).toBe(400);
    expect(request).not.toHaveBeenCalled();
    expect(
      (
        await call("/secrets/set", {
          provider_id: "openrouter",
          key: "synthetic-openrouter-test-key",
        })
      ).ok
    ).toBe(true);
    expect(
      (await call("/images/generate", { ...selection, provider: "fal" })).status
    ).toBe(400);
    expect(request).not.toHaveBeenCalled();
    const result = await call("/images/generate", {
      ...selection,
      provider: "openrouter",
    });
    expect(result.status).toBe(200);
    expect(request).toHaveBeenCalledOnce();
    const [target, init] = request.mock.calls[0];
    expect(String(target)).toBe("https://openrouter.ai/api/v1/images");
    expect(JSON.parse(String(init?.body)).model).toBe("fixture/exact-selector");
  } finally {
    main.dispose();
    await daemon.stop();
  }
});
