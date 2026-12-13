// GRIDA-SEC-008 — public compatibility metadata can only select a numeric version.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite } from "@grida/daemon/server";
import type { ModelCatalogueSnapshot } from "@grida/ai/model-catalogue";
import type { ChatGptModelInventory } from "./providers/chatgpt";

const POLICY =
  "https://raw.githubusercontent.com/gridaco/grida/main/data/ai/codex-compatibility.json";
const MAX_BYTES = 8192;

function newerMinimum(minimum: string, current: string) {
  const actual = current.split(".").map(Number);
  for (const [index, part] of minimum.split(".").entries()) {
    if (Number(part) !== actual[index]) return Number(part) > actual[index]!;
  }
  return false;
}

/** Main owns the last verified mapping. The signed-in offer still owns visibility. */
export class CodexCompatibility {
  private readonly path: string;
  private current: string;
  private source = "bundled";
  private refreshResult = "unchecked";
  private lastReport?: string;

  constructor(
    directory: string,
    private readonly config: { adapter: string; bundledVersion: string }
  ) {
    if (!/^[a-z0-9-]{1,64}$/.test(config.adapter))
      throw new Error("invalid_codex_adapter");
    this.path = join(directory, "codex-" + config.adapter + ".json");
    this.current = config.bundledVersion;
  }

  get version() {
    return this.current;
  }

  private parse(raw: string): string {
    const policy = JSON.parse(raw);
    const version = policy?.adapters?.[this.config.adapter];
    if (
      policy?.schema !== 1 ||
      typeof version !== "string" ||
      !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version)
    )
      throw new Error("invalid_codex_compatibility");
    return version;
  }

  async restore() {
    try {
      const file = await open(
        this.path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > MAX_BYTES) return;
        const bytes = Buffer.alloc(stat.size);
        await file.read(bytes);
        this.current = this.parse(bytes.toString("utf8"));
        this.source = "cached";
      } finally {
        await file.close();
      }
    } catch {
      // First launch or invalid cache. The packaged version is always available.
    }
  }

  async refresh(download: (url: string, limit: number) => Promise<string>) {
    let failure = "downloadFailed";
    try {
      const raw = await download(POLICY, MAX_BYTES);
      failure = "invalidMapping";
      const next = this.parse(raw);
      // A lower version can be an intentional rollback for this same adapter.
      if (this.source === "bundled" || next !== this.current) {
        failure = "cacheWriteFailed";
        await atomicWrite(
          this.path,
          JSON.stringify({
            schema: 1,
            adapters: { [this.config.adapter]: next },
          })
        );
      }
      this.current = next;
      this.source = "remote";
      this.refreshResult = "refreshed";
    } catch {
      this.refreshResult = failure;
    }
  }

  report(
    snapshot: ModelCatalogueSnapshot,
    accountDiscovery: ChatGptModelInventory["status"]
  ) {
    const selectors = snapshot.agents["openai-codex"] ?? {};
    const aboveVersion = Object.entries(selectors)
      .filter(
        ([, row]) =>
          row.minimalClientVersion &&
          newerMinimum(row.minimalClientVersion, this.version)
      )
      .map(([selector]) => selector);
    const details = JSON.stringify({
      adapter: this.config.adapter,
      clientVersion: this.version,
      catalogue: snapshot.version,
      policyRefresh: this.refreshResult,
      source: this.source,
      accountDiscovery,
      aboveVersion,
    });
    if (this.lastReport === details) return;
    this.lastReport = details;
    console.info("[grida] ChatGPT model discovery", details);
  }
}
