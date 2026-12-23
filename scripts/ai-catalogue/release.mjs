// Read the exact data package installed for the SDK. Rust embeds its models.json.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  isModelCatalogueVersion,
  parseModelCatalogue,
} from "../../packages/grida-ai/src/catalogue/public-models.mts";

const sdk = createRequire(
  new URL("../../packages/grida-ai/package.json", import.meta.url)
);

export function readRelease() {
  const release = sdk("./package.json").devDependencies["@grida/ai-models"];
  const manifest = sdk("@grida/ai-models/manifest.json");
  if (
    !isModelCatalogueVersion(release) ||
    sdk("@grida/ai-models/package.json").version !== release ||
    manifest.name !== "grida-models" ||
    manifest.schema_version !== 2 ||
    manifest.version !== "v" + release
  )
    throw Error(
      "Invalid Models V2 manifest or release version. Run pnpm install."
    );

  function readAsset(name) {
    const bytes = readFileSync(sdk.resolve("@grida/ai-models/" + name));
    const entry = manifest.files?.[name];
    if (
      entry?.bytes !== bytes.length ||
      entry.sha256 !== createHash("sha256").update(bytes).digest("hex")
    )
      throw Error(`Models V2 asset does not match manifest: ${name}`);
    return JSON.parse(bytes);
  }

  const publicModels = readAsset("models.json");
  const publicAgents = readAsset("agents.json");
  const snapshot = parseModelCatalogue(release, publicModels, publicAgents);
  if (!snapshot.codexClientVersion)
    throw Error(
      "The bundled Models release must include a valid Codex client version"
    );
  return { release, publicModels, publicAgents, snapshot };
}
