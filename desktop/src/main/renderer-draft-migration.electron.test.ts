// GRIDA-SEC-004 / GRIDA-SEC-005 — proof against live Chromium profile storage.
import { execFile } from "node:child_process";
import { builtinModules, createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);

it.skipIf(process.env.GRIDA_DESKTOP_TEST_ELECTRON !== "1")(
  "copies the hosted draft and exact attachment bytes once without touching other browser data",
  async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "grida-draft-migration-")
    );
    try {
      const { build } = await import("vite");
      await build({
        configFile: false,
        logLevel: "silent",
        build: {
          target: "esnext",
          outDir: directory,
          emptyOutDir: false,
          lib: {
            entry: {
              "renderer-draft-migration": fileURLToPath(
                new URL("./renderer-draft-migration.ts", import.meta.url)
              ),
              "bundled-renderer": fileURLToPath(
                new URL("./bundled-renderer.ts", import.meta.url)
              ),
              "hosted-migration-route": fileURLToPath(
                new URL(
                  "../../../editor/app/desktop/auth/migrate-onboarding/route.ts",
                  import.meta.url
                )
              ),
            },
            formats: ["cjs"],
            fileName: (_format, name) => `${name}.cjs`,
          },
          rollupOptions: {
            external: [
              "electron",
              ...builtinModules,
              ...builtinModules.map((name) => `node:${name}`),
            ],
          },
        },
      });
      const profile = path.join(directory, "browser");
      await mkdir(profile, { mode: 0o700 });
      const result = path.join(directory, "result.txt");
      const environment = { ...process.env };
      delete environment.ELECTRON_RUN_AS_NODE;
      const args = [
        fileURLToPath(
          new URL("./renderer-draft-migration.electron.cjs", import.meta.url)
        ),
        path.join(directory, "renderer-draft-migration.cjs"),
        path.join(directory, "bundled-renderer.cjs"),
        path.join(directory, "hosted-migration-route.cjs"),
        result,
        profile,
      ];
      const electron = require("electron") as string;
      const options = {
        env: environment,
        timeout: 20_000,
        killSignal: "SIGKILL" as const,
      };
      await execute(electron, args, options);
      expect(await readFile(result, "utf8")).toBe("ok\n");
      await execute(electron, [...args, "relaunch"], options);
      expect(await readFile(result, "utf8")).toBe("relaunch passed\n");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  50_000
);
