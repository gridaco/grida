// Build the isolated workspace, or stage local tools for a regular Forge launch.
import { execFileSync, spawn } from "node:child_process";
import {
  copyFile,
  lstat,
  mkdir,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { build } from "vite";
import { stageBundledPython } from "../python/product/bundle.mjs";
import { stageBundledFilm } from "./bundled-film.mjs";
import { stageBundledPrograms } from "./bundled-programs.mjs";
import { buildAcpAdapters } from "./build-acp-adapters.mjs";
import { verifyRendererBundle } from "./verify-renderer-bundle.mjs";

const desktop = path.resolve(import.meta.dirname, "..");
const output = path.join(desktop, ".acp-dev");
const usage =
  "Usage: pnpm --dir desktop dev:acp [--build-only | --no-build] [--acp-folder=/absolute/workspace]";

async function compileEntry(destination, name, source) {
  await build({
    root: desktop,
    configFile: path.join(
      desktop,
      name === "services-sidecar"
        ? "vite.services-sidecar.config.ts"
        : name === "main"
          ? "vite.main.config.ts"
          : "vite.preload.config.ts"
    ),
    mode: "production",
    logLevel: "warn",
    // Resolve the same Node exports as Forge and bench-chat-startup.mjs.
    resolve:
      name === "main" || name === "services-sidecar"
        ? {
            conditions: ["node"],
            mainFields: ["module", "jsnext:main", "jsnext"],
          }
        : undefined,
    build: {
      target: "esnext",
      outDir: destination,
      emptyOutDir: false,
      copyPublicDir: false,
      lib: {
        entry: path.join(desktop, "scripts", source),
        formats: ["cjs"],
        fileName: () => `${name}.js`,
      },
      rollupOptions: {
        external: [/^node:/, "electron", "electron/main", "electron/renderer"],
        output: { codeSplitting: false },
      },
    },
  });
}

function buildStandaloneHost() {
  const workspace = path.resolve(desktop, "..");
  execFileSync(
    "cargo",
    [
      "build",
      "--locked",
      "-p",
      "grida-agent",
      "--bin",
      "grida-agent",
      "-p",
      "agent-kit-sandbox",
      "--bin",
      "agent-kit-sandbox-helper",
    ],
    { cwd: workspace, stdio: "inherit" }
  );
  return path.resolve(
    workspace,
    process.env.CARGO_TARGET_DIR || "target",
    "debug"
  );
}

// GRIDA-SEC-004 — Forge already built and signed the native host for its
// file workers. Only the helper is needed in the separate extension tree.
async function stageNativeResources(destination, standalone) {
  const source = standalone
    ? buildStandaloneHost()
    : path.join(desktop, ".native-resources", "native-agent");
  const binaries = standalone
    ? ["grida-agent", "agent-kit-sandbox-helper"]
    : ["agent-kit-sandbox-helper"];
  for (const name of binaries) {
    const binary = path.join(destination, "extensions", "native-agent", name);
    const temporary = binary + ".tmp-" + process.pid;
    await copyFile(path.join(source, name), temporary);
    await rename(temporary, binary);
  }

  // Stage only the published pins. An unavailable package must not leave
  // stale commands in the next build or disable the other extensions.
  const resources = path.join(destination, "extensions");
  for (const [name, stage] of [
    ["bundled-programs", stageBundledPrograms],
    ["nothing", stageBundledFilm],
    ["managed-python", stageBundledPython],
  ]) {
    const destination = path.join(resources, name);
    await rm(destination, { recursive: true, force: true });
    try {
      await stage(resources, process.platform, process.arch);
    } catch (error) {
      await rm(destination, { recursive: true, force: true });
      console.warn(
        "Skipping unavailable Desktop extension",
        name,
        error.message
      );
    }
  }
}

export async function prepareDesktopAgents({ standalone = false } = {}) {
  // Forge owns its own renderer and main process. Staging in a separate
  // directory keeps its launch independent of the standalone build marker.
  const destination = standalone ? output : path.join(output, "home");
  const renderer = path.join(destination, "renderer");
  const ready = path.join(destination, ".ready");
  for (const directory of [
    output,
    standalone ? renderer : destination,
    path.join(destination, "adapters"),
    path.join(destination, "extensions"),
    path.join(destination, "extensions", "native-agent"),
  ]) {
    await mkdir(directory, { recursive: true });
    if (!(await lstat(directory)).isDirectory())
      throw new Error(`Expected a local build directory at ${directory}`);
  }
  if (standalone)
    await unlink(ready).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  console.log(
    standalone
      ? "Building Grida ACP Dev…"
      : "Preparing local agents for Desktop…"
  );
  await stageNativeResources(destination, standalone);
  await buildAcpAdapters(path.join(destination, "adapters"));
  await compileEntry(destination, "chat-preload", "acp-chat-preload.ts");
  if (!standalone) return;
  await compileEntry(destination, "main", "acp-electron.ts");
  await compileEntry(
    destination,
    "services-sidecar",
    "../src/services-sidecar.ts"
  );
  await compileEntry(destination, "preload", "acp-preload.ts");
  await compileEntry(
    destination,
    "browser-guest-preload",
    "../src/browser-guest-preload.ts"
  );
  await build({
    configFile: path.join(desktop, "vite.renderer.config.ts"),
    mode: "development",
    plugins: [
      {
        name: "grida-development-entry",
        enforce: "pre",
        transformIndexHtml: {
          order: "pre",
          handler(html) {
            if (!html.includes('src="/main.tsx"'))
              throw new Error("Could not locate the Desktop renderer entry.");
            return html.replace('src="/main.tsx"', 'src="/acp-entry.tsx"');
          },
        },
      },
    ],
    logLevel: "warn",
    build: { outDir: renderer },
  });
  verifyRendererBundle(renderer);
  await writeFile(ready, "Grida ACP Dev\n", { flag: "wx" });
  console.log(`Built ${output}`);
}

function launchEnv() {
  const env = {};
  for (const name of [
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TMP",
    "TEMP",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_CONFIG_HOME",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "CODEX_PATH",
    "CLAUDE_CODE_EXECUTABLE",
  ]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  // pnpm prepends node_modules/.bin, which includes codex-acp's own Codex.
  env.PATH = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(
      (dir) =>
        path.isAbsolute(dir) &&
        !path.resolve(dir).endsWith("/node_modules/.bin")
    )
    .join(path.delimiter);
  return env;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "build-only": { type: "boolean" },
      "no-build": { type: "boolean" },
      "acp-folder": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(usage);
  if (
    (values["build-only"] && values["no-build"]) ||
    positionals.length > 1 ||
    (positionals.length && values["acp-folder"] !== undefined)
  )
    throw new Error(usage);
  const folder = values["acp-folder"] ?? positionals[0];
  if (
    folder !== undefined &&
    (!path.isAbsolute(folder) || !(await stat(folder)).isDirectory())
  )
    throw new Error(
      "Choose an existing workspace folder using its absolute path."
    );
  if (!values["no-build"]) await prepareDesktopAgents({ standalone: true });
  if (values["build-only"]) return;

  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw new Error("Grida ACP Dev requires an Apple Silicon Mac.");
  for (const file of [
    ".ready",
    "main.js",
    "services-sidecar.js",
    "preload.js",
    "chat-preload.js",
    "browser-guest-preload.js",
    "renderer/index.html",
    "extensions/native-agent/grida-agent",
    "extensions/native-agent/agent-kit-sandbox-helper",
    "adapters/claude.mjs",
    "adapters/codex.mjs",
  ]) {
    const info = await lstat(path.join(output, file)).catch(() => undefined);
    if (!info?.isFile())
      throw new Error(
        "Incomplete ACP build. Run pnpm --dir desktop dev:acp without --no-build."
      );
  }

  const appData =
    process.platform === "darwin"
      ? path.join(homedir(), "Library", "Application Support")
      : process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config");
  const browser = path.join(appData, "Grida ACP Dev", "Browser");
  const electron = createRequire(import.meta.url)("electron");
  const child = spawn(
    electron,
    [
      path.join(output, "main.js"),
      `--user-data-dir=${browser}`,
      ...(folder ? [`--acp-folder=${await realpath(folder)}`] : []),
    ],
    { cwd: desktop, env: launchEnv(), stdio: "inherit" }
  );
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => child.kill(signal));
  }
  child.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal === "SIGINT" ? 130 : 1);
  });
}

if (import.meta.main) {
  await main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
