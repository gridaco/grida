// Setup verifies the upstream ZIP. Builds only read the prepared snapshot.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isModelCatalogueVersion,
  parseModelCatalogue,
} from "../../packages/grida-ai/src/catalogue/public-models.mts";

export const releaseRecord = fileURLToPath(
  new URL("../../.cache/grida-models/release.json", import.meta.url)
);
const setup =
  "Run `python3 scripts/ai-catalogue/setup.py` from the repository root.";

function read(file) {
  try {
    return readFileSync(file);
  } catch (cause) {
    throw Error(`Cannot read Models file ${file}. ${setup}`, { cause });
  }
}

export function validateReleaseRecord(record) {
  if (
    typeof record?.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(record.sha256) ||
    typeof record.tag !== "string" ||
    !record.tag.startsWith("v") ||
    !isModelCatalogueVersion(record.tag.slice(1)) ||
    Object.keys(record).length !== 2
  )
    throw Error(`Invalid Models release record. ${setup}`);
  return record;
}

export function readReleaseRecord() {
  return validateReleaseRecord(JSON.parse(read(releaseRecord)));
}

function selectedRelease() {
  const record = readReleaseRecord();
  return {
    directory: join(dirname(releaseRecord), record.sha256),
    tag: record.tag,
  };
}

export function modelsDirectory() {
  return readRelease().directory;
}

// A staged candidate must pass validation before setup publishes release.json.
export function readRelease(stagedDirectory) {
  const { directory, tag } =
    stagedDirectory === undefined
      ? selectedRelease()
      : { directory: stagedDirectory };
  const manifest = JSON.parse(read(join(directory, "manifest.json")));
  const major = read(new URL("../../data/ai/models.version", import.meta.url))
    .toString()
    .trim();
  const release =
    typeof manifest?.version === "string" && manifest.version.slice(1);
  if (
    major !== "v2" ||
    !isModelCatalogueVersion(release) ||
    manifest.name !== "grida-models" ||
    manifest.schema_version !== 2 ||
    (tag !== undefined && manifest.version !== tag) ||
    manifest.version !== "v" + release
  )
    throw Error(`Invalid Models V2 manifest or release version. ${setup}`);
  if (!read(join(directory, "LICENSE")).toString().trim())
    throw Error(`Missing Models licence. ${setup}`);

  function readAsset(name) {
    const bytes = read(join(directory, name));
    const entry = manifest.files?.[name];
    if (
      entry?.bytes !== bytes.length ||
      entry.sha256 !== createHash("sha256").update(bytes).digest("hex")
    )
      throw Error(`Models V2 asset does not match manifest: ${name}. ${setup}`);
    return JSON.parse(bytes);
  }

  const publicModels = readAsset("models.json");
  const publicAgents = readAsset("agents.json");
  const snapshot = parseModelCatalogue(release, publicModels, publicAgents);
  if (!snapshot.codexClientVersion)
    throw Error(
      "The bundled Models release must include a valid Codex client version"
    );
  return { directory, release, publicModels, publicAgents, snapshot };
}
