// Development only. Electron's embedded Node runs the adapters and the user
// supplies the actual CLIs. Keep this output outside Forge's .vite tree.
import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const desktop = resolve(import.meta.dirname, "..");
const output = join(desktop, ".acp-dev", "adapters");

function adapterDirectory(name) {
  const manifest = require.resolve(`${name}/package.json`);
  const pinned = require("../package.json").devDependencies[name];
  assert.equal(
    require(manifest).version,
    pinned,
    `Reinstall ${name}@${pinned}`
  );
  return dirname(manifest);
}

// Identify the owning package even when a pinned dependency has nested copies.
function packageDirectory(input) {
  const path = resolve(desktop, input).replaceAll("\\", "/");
  return path.match(/^.*\/node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0];
}

async function notices(directory) {
  const { name, version } = require(join(directory, "package.json"));
  const files = (await readdir(directory)).filter((file) =>
    /^(?:licen[cs]e|notice|copying)(?:[.-]|$)/i.test(file)
  );
  return Promise.all(
    files.sort().map(async (file) => {
      const text = await readFile(join(directory, file), "utf8");
      return `${name}@${version} — ${file}\n${text}`;
    })
  );
}

export async function buildAcpAdapters() {
  const codex = adapterDirectory("@agentclientprotocol/codex-acp");
  const claude = adapterDirectory("@agentclientprotocol/claude-agent-acp");
  await mkdir(output, { recursive: true });

  // Codex publishes a self-contained module. Claude publishes a JS tree
  // with dependencies that use require() for Node builtins.
  await copyFile(join(codex, "dist/index.js"), join(output, "codex.mjs"));
  let wrapped = false;
  const { metafile } = await build({
    absWorkingDir: desktop,
    entryPoints: [join(claude, "dist/index.js")],
    outfile: join(output, "claude.mjs"),
    platform: "node",
    target: "node24",
    format: "esm",
    bundle: true,
    metafile: true,
    plugins: [
      {
        name: "claude-session-process",
        setup(builder) {
          builder.onResolve(
            { filter: /^@anthropic-ai\/claude-agent-sdk$/ },
            ({ importer }) => {
              if (!importer.endsWith("/dist/v1/acp-agent.js")) return;
              wrapped = true;
              return { path: join(desktop, "scripts/acp-claude-sdk.ts") };
            }
          );
        },
      },
    ],
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
    },
  });
  assert(wrapped, "Expected the Claude session SDK entry");
  const packages = new Set([
    codex,
    ...Object.keys(metafile.inputs).map(packageDirectory).filter(Boolean),
  ]);
  const licenses = await Promise.all([...packages].sort().map(notices));
  await writeFile(join(output, "NOTICES.txt"), licenses.flat().join("\n\n"));
}

if (import.meta.main) await buildAcpAdapters();
