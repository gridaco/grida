import manifest from "../../../../data/ai/models/v2/manifest.json";
import models from "../../../../data/ai/models/v2/models.json";
import agents from "../../../../data/ai/models/v2/agents.json";
import {
  parseModelCatalogue,
  type ModelCatalogueSnapshot,
} from "./public-models.mjs";

// Keep parsing lazy so importing the product presets or adapter rules alone
// doesn't evaluate the offline catalogue. The host retains one immutable view.
let bundled: ModelCatalogueSnapshot | undefined;
export function bundledModelCatalogue(): ModelCatalogueSnapshot {
  return (bundled ??= parseModelCatalogue(
    manifest.version.slice(1),
    models,
    agents
  ));
}

/** GRIDA-SEC-008 — a single discovery version for the signed-in account. */
export function codexClientVersion(active?: ModelCatalogueSnapshot): string {
  const version =
    active?.codexClientVersion ?? bundledModelCatalogue().codexClientVersion;
  if (!version) throw new Error("Missing bundled Codex client version");
  return version;
}
