// GRIDA-SEC-004 — stage the fixed Film runtime outside app.asar.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  filmCliExecutable,
  filmExtension,
  filmHostExecutable,
  filmRuntimeFiles,
  resolveFilmPackage,
} from "../film-extension.mjs";
import { readExecutable } from "./native-agent-package.mjs";

const payload = [
  "native",
  "native-build.json",
  "native-closure.json",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "third-party",
];

export function stageBundledFilm(resources, platform, arch) {
  const installed = resolveFilmPackage(platform, arch);
  if (!installed) return;
  const destination = path.join(resources, filmExtension.resourceDirectory);
  assert(
    !fs.existsSync(destination),
    "Bundled Film destination already exists"
  );
  const staging = fs.mkdtempSync(path.join(resources, ".film-"));
  try {
    for (const item of payload)
      fs.cpSync(
        path.join(installed.directory, item),
        path.join(staging, item),
        {
          recursive: true,
          errorOnExist: true,
          force: false,
          verbatimSymlinks: true,
        }
      );
    fs.chmodSync(staging, 0o755);
    fs.renameSync(staging, destination);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export function verifyBundledFilm(resources, platform, arch) {
  const directory = path.join(resources, filmExtension.resourceDirectory);
  const installed = resolveFilmPackage(platform, arch);
  if (!installed) {
    assert(
      !fs.existsSync(directory),
      "Unexpected Film runtime for this target"
    );
    return false;
  }
  const runtime = JSON.parse(
    fs.readFileSync(path.join(directory, "native/n4-runtime.json"), "utf8")
  );
  assert.equal(runtime.version, installed.version);
  assert.equal(runtime.platform, platform);
  assert.equal(runtime.arch, arch);
  for (const item of payload) fs.lstatSync(path.join(directory, item));
  const closureFile = "native-closure.json";
  const expected = fs.readFileSync(
    path.join(installed.directory, closureFile),
    "utf8"
  );
  const actual = fs.readFileSync(path.join(directory, closureFile), "utf8");
  assert.equal(
    actual,
    expected,
    "Packaged N4 closure differs from the published runtime"
  );
  const files = filmRuntimeFiles(JSON.parse(actual));
  const host = filmHostExecutable(platform);
  const cli = filmCliExecutable(platform);
  assert(files.includes(host), "Packaged N4 closure is missing its host");
  assert.equal(
    fs.existsSync(path.join(directory, cli)),
    files.includes(cli),
    "Packaged N4 CLI differs from its audited closure"
  );
  for (const file of files) {
    const target = path.join(directory, file);
    if (file.startsWith("native/lib/")) {
      assert(
        fs.lstatSync(target).isFile(),
        `Missing N4 runtime library ${file}`
      );
    } else {
      readExecutable(target, platform, arch, true);
    }
  }
  if (platform === process.platform && arch === process.arch) {
    const executable = path.join(directory, host);
    const titles = execFileSync(executable, ["--timeline-names"], {
      encoding: "utf8",
      env: {},
      maxBuffer: 4096,
      timeout: 5000,
    });
    assert.deepEqual(JSON.parse(titles), [], "Packaged N4 host did not start");
    if (files.includes(cli))
      execFileSync(path.join(directory, cli), ["--help"], {
        env: {},
        maxBuffer: 32 * 1024,
        timeout: 5000,
      });
  }
  return true;
}
