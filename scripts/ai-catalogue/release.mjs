// Only the explicit import command downloads data. Checks and builds read the
// checked-in bytes, including on machines without a populated npm cache.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isModelCatalogueVersion,
  parseModelCatalogue,
} from "../../packages/grida-ai/src/catalogue/public-models.mts";

const directory = fileURLToPath(
  new URL("../../data/ai/models/v2/", import.meta.url)
);
const names = ["models.json", "agents.json", "LICENSE", "manifest.json"];

function verify(files, expected) {
  const manifest = JSON.parse(files["manifest.json"]);
  const release = manifest.version?.slice(1);
  if (
    manifest.name !== "grida-models" ||
    manifest.schema_version !== 2 ||
    !isModelCatalogueVersion(release) ||
    manifest.version !== "v" + release ||
    (expected !== undefined && release !== expected)
  )
    throw Error("Invalid Models V2 manifest or release version");
  for (const name of ["models.json", "agents.json"]) {
    const entry = manifest.files?.[name];
    if (
      entry?.bytes !== files[name].length ||
      entry.sha256 !== createHash("sha256").update(files[name]).digest("hex")
    )
      throw Error(`Models V2 asset does not match manifest: ${name}`);
  }
  // LICENSE ships alongside the assets but is not listed in manifest.files.
  if (!files.LICENSE.toString().trim()) throw Error("Missing Models licence");
  const publicModels = JSON.parse(files["models.json"]);
  const publicAgents = JSON.parse(files["agents.json"]);
  const snapshot = parseModelCatalogue(release, publicModels, publicAgents);
  if (!snapshot.codexClientVersion)
    throw Error(
      "The bundled Models release must include a valid Codex client version"
    );
  return { release, publicModels, publicAgents, snapshot };
}

export function readRelease() {
  return verify(
    Object.fromEntries(
      names.map((name) => [name, readFileSync(join(directory, name))])
    )
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , version, ...extra] = process.argv;
  if (!isModelCatalogueVersion(version) || extra.length)
    throw Error(
      "Usage: node scripts/ai-catalogue/release.mjs <exact V2 version>"
    );
  const files = Object.fromEntries(
    await Promise.all(
      names.map(async (name) => {
        const url = `https://cdn.jsdelivr.net/npm/@grida/ai-models@${version}/${name}`;
        const response = await fetch(url, {
          redirect: "error",
          signal: AbortSignal.timeout(30000),
        });
        if (!response.ok)
          throw Error(`Cannot import ${url}: ${response.status}`);
        return [name, Buffer.from(await response.arrayBuffer())];
      })
    )
  );
  verify(files, version);
  mkdirSync(directory, { recursive: true });
  for (const name of names) writeFileSync(join(directory, name), files[name]);
  console.log(
    `Imported Models ${version}. Review the diff and regenerate the installed adapters.`
  );
}
