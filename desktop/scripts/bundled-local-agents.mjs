// GRIDA-SEC-004 — package only the two pinned adapters and the narrow chat
// preload. No installed agent executable or user configuration is copied.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { supportsLocalAgents } from "../src/main/native-chat-launch.mjs";
import { buildAcpAdapters } from "./build-acp-adapters.mjs";

const desktop = path.resolve(import.meta.dirname, "..");
const files = ["NOTICES.txt", "claude.mjs", "codex.mjs"];

export async function compileEntry(destination, name, source) {
  const { build } = await import("vite");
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

export async function stageLocalAgents(resources) {
  const adapters = path.join(resources, "adapters");
  await buildAcpAdapters(adapters);
  await compileEntry(resources, "chat-preload", "acp-chat-preload.ts");
  // The code is loaded as data by Electron. Do not sign scripts as binaries.
  for (const name of files) chmodSync(path.join(adapters, name), 0o644);
  chmodSync(path.join(resources, "chat-preload.js"), 0o644);
}

export function verifyLocalAgents(resources, platform, arch) {
  const directory = path.join(resources, "adapters");
  const preload = path.join(resources, "chat-preload.js");
  if (!supportsLocalAgents(platform, arch)) {
    for (const file of [directory, preload]) {
      assert(
        !lstatSync(file, { throwIfNoEntry: false }),
        "Unexpected local agent resources"
      );
    }
    return false;
  }
  assert(lstatSync(directory).isDirectory(), "Invalid local adapter directory");
  assert.deepEqual(readdirSync(directory).sort(), files);
  for (const file of [
    preload,
    ...files.map((name) => path.join(directory, name)),
  ]) {
    const stat = lstatSync(file);
    assert(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.size > 0 &&
        !(stat.mode & 0o6022),
      "Invalid local agent resource: " + file
    );
    if (file.endsWith(".txt")) {
      const licenses = readFileSync(file, "utf8");
      for (const name of ["claude-agent-acp", "codex-acp"]) {
        assert(
          licenses.includes("@agentclientprotocol/" + name + "@"),
          "Missing adapter notice for " + name
        );
      }
    } else {
      execFileSync(process.execPath, ["--check", file], { stdio: "inherit" });
    }
  }
  return true;
}

if (import.meta.main) {
  const resources = process.argv[2];
  assert(
    resources && path.isAbsolute(resources),
    "Expected the package Resources directory"
  );
  await stageLocalAgents(resources);
}
