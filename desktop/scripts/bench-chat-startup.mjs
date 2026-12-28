import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "vite";
import {
  buildNativeAgentArtifacts,
  stageNativeAgent,
} from "./native-agent-package.mjs";
import { verifyRendererBundle } from "./verify-renderer-bundle.mjs";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
async function compileElectronEntry(directory, source, filename, configFile) {
  await build({
    root: desktop,
    mode: "production",
    configFile: path.join(desktop, configFile),
    logLevel: "warn",
    // Match Forge's Main build. A browser export can require document
    // during module evaluation before the benchmark has opened a window.
    resolve:
      configFile === "vite.main.config.ts"
        ? {
            conditions: ["node"],
            mainFields: ["module", "jsnext:main", "jsnext"],
          }
        : undefined,
    build: {
      target: "esnext",
      outDir: directory,
      emptyOutDir: false,
      copyPublicDir: false,
      lib: {
        entry: path.join(desktop, source),
        formats: ["cjs"],
        fileName: () => filename,
      },
      rollupOptions: {
        external: [/^node:/, "electron", "electron/main", "electron/renderer"],
        output: {
          codeSplitting: false,
        },
      },
    },
  });
  return path.join(directory, filename);
}

function summarize(samples) {
  const scenarios = new Map();
  for (const { scenario, durations } of samples) {
    if (
      typeof scenario !== "string" ||
      !durations ||
      typeof durations !== "object"
    )
      throw new Error("Invalid Chat benchmark sample.");
    let stages = scenarios.get(scenario);
    if (!stages) scenarios.set(scenario, (stages = new Map()));
    for (const [stage, elapsed] of Object.entries(durations)) {
      if (!Number.isFinite(elapsed) || elapsed < 0)
        throw new Error(`Invalid elapsed time for ${scenario} / ${stage}.`);
      let bucket = stages.get(stage);
      if (!bucket) stages.set(stage, (bucket = []));
      bucket.push(elapsed);
    }
  }
  return [...scenarios].flatMap(([scenario, stages]) =>
    [...stages].map(([stage, timings]) => {
      timings.sort((a, b) => a - b);
      const lower = timings[Math.floor((timings.length - 1) / 2)];
      const upper = timings[Math.ceil((timings.length - 1) / 2)];
      return {
        scenario,
        stage,
        samples: timings.length,
        median: (lower + upper) / 2,
        p90: timings[Math.ceil(timings.length * 0.9) - 1],
      };
    })
  );
}

async function main() {
  const { values } = parseArgs({
    options: {
      iterations: { type: "string", default: "5" },
      resources: { type: "string" },
      renderer: { type: "string" },
      view: { type: "string", default: "popup" },
      "hold-attach": { type: "boolean" },
      json: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      "Usage: pnpm --dir desktop bench:chat [--view popup|workspace|remembered-workspace|workspace-switch|home-workspace] [--iterations N] [--hold-attach] [--resources DIR] [--renderer DIR] [--json FILE]"
    );
    return;
  }
  if (!["darwin", "linux"].includes(process.platform)) {
    throw new Error(
      "Chat startup benchmarking requires macOS or Linux with a graphical session."
    );
  }
  const iterations = Number(values.iterations);
  if (!Number.isSafeInteger(iterations) || iterations < 1) {
    throw new Error("Iterations must be a positive integer.");
  }
  const view = values.view;
  if (
    ![
      "popup",
      "workspace",
      "remembered-workspace",
      "workspace-switch",
      "home-workspace",
    ].includes(view)
  ) {
    throw new Error(
      "View must be popup, workspace, remembered-workspace, workspace-switch, or home-workspace."
    );
  }
  const switching = view === "workspace-switch";
  if (switching && iterations > 20)
    throw new Error("Workspace switching supports up to 20 iterations.");
  const holdAttach = values["hold-attach"];
  if (holdAttach && !switching)
    throw new Error("--hold-attach requires --view workspace-switch.");
  const scenariosPerRun = switching
    ? [
        ...Array.from({ length: iterations }, () => view),
        ...(holdAttach ? ["workspace-switch-held-attach"] : []),
      ]
    : [`cold-${view}`, `warm-${view}`];
  const runs = switching ? 1 : iterations;
  const directory = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "grida-chat-benchmark-")
  );
  try {
    const runPackage = (script) =>
      execFileSync("pnpm", ["run", script], { cwd: desktop, stdio: "inherit" });
    runPackage("build:linked-packages");
    const renderer = values.renderer
      ? path.resolve(values.renderer)
      : path.join(directory, "renderer");
    if (!values.renderer) {
      runPackage("build:renderer-packages");
      await build({
        configFile: path.join(desktop, "vite.renderer.config.ts"),
        mode: "production",
        logLevel: "warn",
        build: { outDir: renderer },
      });
    }
    verifyRendererBundle(renderer);

    const resources = values.resources
      ? path.resolve(values.resources)
      : path.join(directory, "resources");
    if (!values.resources) {
      const artifacts = path.join(directory, "artifacts");
      await fs.mkdir(resources);
      buildNativeAgentArtifacts(artifacts, process.platform, process.arch);
      stageNativeAgent(resources, artifacts, process.platform, process.arch);
    }
    await fs.access(
      path.join(resources, "native-agent", "grida-agent"),
      fs.constants.X_OK
    );

    // The temporary Main entry still imports native dependencies at runtime.
    await fs.symlink(
      path.join(desktop, "node_modules"),
      path.join(directory, "node_modules"),
      "dir"
    );
    const fixture = await compileElectronEntry(
      directory,
      "scripts/benchmark-chat-electron.ts",
      "fixture.cjs",
      "vite.main.config.ts"
    );
    const preload = await compileElectronEntry(
      directory,
      "src/preload.ts",
      "preload.js",
      "vite.preload.config.ts"
    );
    const env = Object.fromEntries(
      [
        "HOME",
        "PATH",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "TMP",
        "TEMP",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "XAUTHORITY",
        "XDG_RUNTIME_DIR",
        "DBUS_SESSION_BUS_ADDRESS",
      ]
        .filter((name) => process.env[name] !== undefined)
        .map((name) => [name, process.env[name]])
    );
    const electron = require("electron");
    const samples = [];
    for (let run = 1; run <= runs; run++) {
      console.log(`Chat benchmark run ${run}/${runs}`);
      const output = path.join(directory, `samples-${run}.jsonl`);
      execFileSync(
        electron,
        [
          fixture,
          `--preload=${preload}`,
          `--renderer=${renderer}`,
          `--resources=${resources}`,
          `--output=${output}`,
          `--view=${view}`,
          `--iterations=${switching ? iterations : scenariosPerRun.length}`,
          ...(holdAttach ? ["--hold-attach=1"] : []),
        ],
        {
          cwd: desktop,
          env: {
            ...env,
            GRIDA_CHAT_STARTUP_TIMING_FILE: path.join(
              directory,
              `stages-${run}.jsonl`
            ),
          },
          stdio: "inherit",
          timeout: 120_000,
        }
      );
      const pair = (await fs.readFile(output, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      if (
        pair.length !== scenariosPerRun.length ||
        scenariosPerRun.some(
          (scenario, index) => pair[index]?.scenario !== scenario
        )
      ) {
        throw new Error(
          `Incomplete or unexpected ${view} samples in run ${run}.`
        );
      }
      samples.push(...pair);
    }
    const summary = summarize(samples);
    console.log("Chat startup timings (milliseconds)");
    console.table(
      summary.map(({ median, p90, ...row }) => ({
        ...row,
        median: median.toFixed(1),
        p90: p90.toFixed(1),
      }))
    );
    if (values.json) {
      await fs.writeFile(
        path.resolve(values.json),
        JSON.stringify(
          {
            platform: process.platform,
            arch: process.arch,
            native: values.resources ? "supplied resources" : "release build",
            renderer: values.renderer
              ? "supplied renderer"
              : "production build",
            summary,
            samples,
          },
          null,
          2
        ) + "\n",
        { flag: "wx", mode: 0o600 }
      );
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
