// Isolated workspace chat experiment. No Forge or dev server.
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
const renderer = path.join(output, "renderer");
const ready = path.join(output, ".ready");
const usage =
  "Usage: pnpm --dir desktop dev:acp [--build-only | --no-build] [--acp-folder=/absolute/workspace]";

async function compileEntry(name, source) {
  await build({
    root: desktop,
    configFile: path.join(
      desktop,
      name === "main" ? "vite.main.config.ts" : "vite.preload.config.ts"
    ),
    mode: "production",
    logLevel: "warn",
    // Resolve the same Node exports as Forge and bench-chat-startup.mjs.
    resolve:
      name === "main"
        ? {
            conditions: ["node"],
            mainFields: ["module", "jsnext:main", "jsnext"],
          }
        : undefined,
    build: {
      target: "esnext",
      outDir: output,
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

// The file workers use grida-agent. The extension projection uses the same
// pinned sandbox helper and executable inventory as Desktop's native launch.
async function stageNativeResources() {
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
  const target = path.resolve(
    workspace,
    process.env.CARGO_TARGET_DIR || "target"
  );
  for (const name of ["grida-agent", "agent-kit-sandbox-helper"]) {
    const binary = path.join(output, "native-agent", name);
    const temporary = binary + ".tmp-" + process.pid;
    await copyFile(path.join(target, "debug", name), temporary);
    await rename(temporary, binary);
  }

  // Stage only the published pins. An unavailable package must not leave
  // stale commands in the next build or disable the other extensions.
  const resources = path.join(output, "extensions");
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

async function buildApp() {
  // Only the renderer subdirectory is emptied. Keep profile data elsewhere
  // and refuse to launch partial output after a failed rebuild.
  for (const directory of [
    output,
    renderer,
    path.join(output, "adapters"),
    path.join(output, "native-agent"),
    path.join(output, "extensions"),
  ]) {
    await mkdir(directory, { recursive: true });
    if (!(await lstat(directory)).isDirectory())
      throw new Error(`Expected a local build directory at ${directory}`);
  }
  await unlink(ready).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  console.log("Building Grida ACP Dev…");
  await stageNativeResources();
  await buildAcpAdapters();
  await compileEntry("main", "acp-electron.ts");
  await compileEntry("preload", "acp-preload.ts");
  await compileEntry("chat-preload", "acp-chat-preload.ts");
  await compileEntry(
    "browser-guest-preload",
    "../src/browser-guest-preload.ts"
  );
  let videoPaneResolved = false;
  let videoStateResolved = false;
  let paneResolved = false;
  let windowStateResolved = false;
  await build({
    configFile: path.join(desktop, "vite.renderer.config.ts"),
    mode: "development",
    plugins: [
      {
        name: "grida-acp-workspace-pane",
        enforce: "pre",
        transformIndexHtml: {
          order: "pre",
          handler(html) {
            if (!html.includes('src="/main.tsx"'))
              throw new Error("Could not locate the Desktop renderer entry.");
            return html.replace('src="/main.tsx"', 'src="/acp-entry.tsx"');
          },
        },
        resolveId(source, importer) {
          const workbench = importer?.endsWith(
            "/scaffolds/desktop/workbench/workspace-workbench.tsx"
          );
          const video = importer?.endsWith(
            "/desktop/renderer/video-workspace.tsx"
          );
          if (!workbench && !video) return;
          const entry = source
            .split("/")
            .pop()
            ?.replace(/\.tsx?$/, "");
          if (entry === "agent-pane") {
            if (video) videoPaneResolved = true;
            else paneResolved = true;
          } else if (entry === "use-native-chat-window-state") {
            if (video) videoStateResolved = true;
            else windowStateResolved = true;
          } else return;
          return path.join(desktop, "renderer", "acp-workspace-pane.tsx");
        },
      },
    ],
    logLevel: "warn",
    build: { outDir: renderer },
  });
  if (
    !paneResolved ||
    !windowStateResolved ||
    !videoPaneResolved ||
    !videoStateResolved
  )
    throw new Error(
      "Could not locate the workspace chat pane in the development renderer."
    );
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
  if (!values["no-build"]) await buildApp();
  if (values["build-only"]) return;

  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw new Error("Grida ACP Dev requires an Apple Silicon Mac.");
  for (const file of [
    ".ready",
    "main.js",
    "preload.js",
    "chat-preload.js",
    "browser-guest-preload.js",
    "renderer/index.html",
    "native-agent/grida-agent",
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

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
