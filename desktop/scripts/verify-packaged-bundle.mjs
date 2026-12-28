#!/usr/bin/env node
// GRIDA-DESKTOP-BUILD-GUARD (boot oracle) — see desktop/vite.guards.ts.
//
// The electron-forge Vite plugin ships only the `.vite` bundle and drops
// node_modules, assuming the main process is fully self-contained. Any
// dependency the bundles leave EXTERNAL (`require("x")`) must therefore be
// physically present in the packaged app, or it crashes on launch with
// "Cannot find module" — while every other CI check stays green. We
// learned this the expensive way, one missing module per release
// (unbuilt workspace modules or native addons).
//
// This oracle inspects the ACTUAL packaged bundles, discovers every
// external require, and verifies each one resolves in the packaged
// context. It is the catch-all: a newly-externalized dependency that
// isn't shipped fails here, not in a user's crash report.
//
// Usage: node scripts/verify-packaged-bundle.mjs [path/to/app.asar]
//   (defaults to the first app.asar found under ./out)

import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyBundledFilm } from "./bundled-film.mjs";
import { verifyBundledPrograms } from "./bundled-programs.mjs";
import { verifyLocalAgents } from "./bundled-local-agents.mjs";
import { verifyNativeAgentRuntime } from "./native-agent-package.mjs";
import { verifyRendererBundle } from "./verify-renderer-bundle.mjs";
import { runtimePackages } from "./runtime-packages.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const builtins = new Set(require_builtins());
function require_builtins() {
  // node:module exposes the canonical list.
  return createRequire(import.meta.url)("node:module").builtinModules;
}

function findAsar() {
  const arg = process.argv[2];
  // arg may be an app.asar file, a directory to search, or omitted (search ./out)
  let searchRoot;
  if (arg) {
    const resolved = path.resolve(arg);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile())
      return resolved;
    searchRoot = resolved;
  } else {
    searchRoot = path.join(root, "out");
  }
  const stack = [searchRoot];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isFile() && e.name === "app.asar") return p;
      if (e.isDirectory()) stack.push(p);
    }
  }
  return null;
}

// An external is a bare specifier (not relative, not a node builtin, not
// electron, which the runtime always provides). `hono/cors` -> base `hono`.
function isExternalSpecifier(id) {
  if (id.startsWith(".") || id.startsWith("/") || id.startsWith("node:")) {
    return false;
  }
  const base = id.startsWith("@")
    ? id.split("/").slice(0, 2).join("/")
    : id.split("/")[0];
  if (builtins.has(base)) return false;
  if (base === "electron" || base.startsWith("electron/")) return false;
  return true;
}

function extractExternals(jsFile) {
  const code = fs.readFileSync(jsFile, "utf8");
  const found = new Set();
  // matches require("x") and dynamic import("x") — Rollup keeps external
  // dynamic imports as `import(...)` even in CJS output (dynamicImportInCjs),
  // so lazily-loaded externals like node-pty never appear as require().
  const re = /(?:require|import)\(\s*[`"']([^`"']+)[`"']\s*\)/g;
  let m;
  while ((m = re.exec(code))) {
    if (isExternalSpecifier(m[1])) found.add(m[1]);
  }
  return found;
}

const asar = findAsar();
if (!asar || !fs.existsSync(asar)) {
  console.error(
    `[verify-packaged-bundle] no app.asar found` +
      (process.argv[2]
        ? ` at ${process.argv[2]}`
        : ` under ${path.join(root, "out")}`) +
      `\nRun \`pnpm package\` first.`
  );
  process.exit(2);
}

let localAgents;
if (process.argv[3] === "--native-agent") {
  const [platform, arch] = process.argv.slice(4);
  const resources = path.dirname(asar);
  localAgents = verifyLocalAgents(resources, platform, arch);
  if (localAgents)
    console.log(
      "✔ packaged local agent adapters, notices and chat preload verified."
    );
  const ran = await verifyNativeAgentRuntime(resources, platform, arch);
  console.log("✔ packaged native agent executables verified.");
  if (verifyBundledPrograms(resources, platform, arch))
    console.log("✔ packaged FX engine verified.");
  if (verifyBundledFilm(resources, platform, arch))
    console.log("✔ packaged Film runtime verified.");
  if (ran)
    console.log(
      "✔ packaged native agent ACP startup, reopen and EOF verified."
    );
}

// Extract the asar so we can resolve modules against the packaged tree
// with a plain Node resolver (createRequire). asar.unpack'd files are
// still listed in the archive, so extraction is sufficient to answer
// "is this module present".
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "grida-pkg-verify-"));
const { extractAll } = createRequire(import.meta.url)("@electron/asar");
extractAll(asar, tmp);

const buildDir = path.join(tmp, ".vite", "build");
const bundles = fs
  .readdirSync(buildDir)
  .filter((f) => f.endsWith(".js"))
  .map((f) => path.join(buildDir, f));
const mainBundle = bundles.find((file) => path.basename(file) === "main.js");
// Check the actual entry bundles, not just the build environment. A missing
// IPC handler otherwise looks like an agent that never finishes discovery.
if (localAgents !== undefined) {
  for (const name of ["main.js", "preload.js"]) {
    const file = path.join(buildDir, name);
    const hasAgents =
      fs.existsSync(file) &&
      fs.readFileSync(file, "utf8").includes("acp:home:preview");
    if (hasAgents !== localAgents)
      throw new Error("Unexpected local agent binding in " + name);
  }
}
const shipsUpdatePage =
  mainBundle !== undefined &&
  fs.readFileSync(mainBundle, "utf8").includes("grida-desktop-update-page");
let rendererFailure;
try {
  verifyRendererBundle(path.join(tmp, ".vite", "renderer", "desktop"));
} catch (error) {
  rendererFailure = String(error);
}

// The bundle defines the runtime roots. Verify each root and its
// transitive dependencies against the packaged tree.
const externals = [];
for (const bundle of bundles) {
  for (const spec of extractExternals(bundle)) {
    // a subpath like "hono/cors" ships with its base package "hono"
    const name = spec.startsWith("@")
      ? spec.split("/").slice(0, 2).join("/")
      : spec.split("/")[0];
    externals.push({
      name,
      from: path.dirname(bundle),
      requiredBy: path.basename(bundle),
    });
  }
}
const { packages, missing } = runtimePackages(tmp, externals);

function* shippedPackages(modules) {
  if (!fs.existsSync(modules)) return;
  for (const entry of fs.readdirSync(modules, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || !entry.isDirectory()) continue;
    const directory = path.join(modules, entry.name);
    const candidates = entry.name.startsWith("@")
      ? fs.readdirSync(directory).map((name) => path.join(directory, name))
      : [directory];
    for (const candidate of candidates) {
      if (!fs.existsSync(path.join(candidate, "package.json"))) continue;
      yield candidate;
      yield* shippedPackages(path.join(candidate, "node_modules"));
    }
  }
}

const extra = [...shippedPackages(path.join(tmp, "node_modules"))]
  .filter((directory) => !packages.has(directory))
  .map((directory) => path.relative(tmp, directory));

fs.rmSync(tmp, { recursive: true, force: true });

if (!shipsUpdatePage) {
  console.error(
    "✖ GRIDA-DESKTOP-BUILD-GUARD: the main bundle is missing the local Desktop update page."
  );
  process.exit(1);
}

if (rendererFailure) {
  console.error(`✖ GRIDA-DESKTOP-BUILD-GUARD: ${rendererFailure}`);
  process.exit(1);
}

if (missing.length > 0) {
  const lines = missing.map(
    (f) => `  - ${f.spec}  (needed by ${f.requiredBy})`
  );
  console.error(
    `\n✖ GRIDA-DESKTOP-BUILD-GUARD: the packaged app is missing ` +
      `${missing.length} module(s) from the runtime-external closure. It WILL ` +
      `crash on launch with "Cannot find module":\n${lines.join("\n")}\n\n` +
      `These are left external by the Vite config but not shipped. Add them to ` +
      `package.json "dependencies" (the ships-on-disk set). See forge.config.ts.\n`
  );
  process.exit(1);
}

if (extra.length > 0) {
  const lines = extra.map((name) => `  - ${name}`);
  console.error(
    `\n✖ GRIDA-DESKTOP-BUILD-GUARD: the packaged app ships ` +
      `${extra.length} package(s) outside the runtime closure:\n${lines.join("\n")}\n\n` +
      `Everything bundled by Vite must be a devDependency. Move these out of ` +
      `package.json "dependencies". See forge.config.ts.\n`
  );
  process.exit(1);
}

console.log(
  `✔ packaged bundle verified: ships EXACTLY the runtime closure ` +
    `(${packages.size} packages), every externalized require resolves ` +
    `(${path.relative(root, asar)}).`
);
