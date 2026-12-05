// GRIDA-SEC-004 — exercise the emitted asset graph through Chromium's scheme handler.
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const source = (relative: string) =>
  fileURLToPath(new URL(relative, import.meta.url));

it.skipIf(process.env.GRIDA_DESKTOP_TEST_ELECTRON !== "1")(
  "decodes bundled artwork and Canvas cursors and loads the UI fonts in Chromium",
  async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "grida-renderer-assets-")
    );
    try {
      const { build } = await import("vite");
      await build({
        configFile: false,
        logLevel: "silent",
        build: {
          target: "esnext",
          outDir: directory,
          lib: {
            entry: source("./bundled-renderer.ts"),
            formats: ["cjs"],
            fileName: () => "bundled-renderer.cjs",
          },
          rollupOptions: { external: [/^node:/, "electron"] },
        },
      });

      const profile = path.join(directory, "profile");
      await mkdir(profile, { mode: 0o700 });
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const { stdout } = await execute(
        require("electron") as string,
        [
          source("./bundled-renderer-assets.electron.cjs"),
          path.join(directory, "bundled-renderer.cjs"),
          process.env.GRIDA_DESKTOP_TEST_RENDERER_DIR ??
            source("../../.vite/renderer/desktop"),
          profile,
        ],
        { env, timeout: 25_000, killSignal: "SIGKILL" }
      );
      expect(stdout).toContain("Bundled renderer assets verified");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  35_000
);
