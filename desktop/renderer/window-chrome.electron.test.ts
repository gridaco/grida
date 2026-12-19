import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);

it.runIf(process.env.GRIDA_DESKTOP_TEST_ELECTRON === "1")(
  "keeps scrolled content out of the native window drag regions",
  async () => {
    const profile = await mkdtemp(
      path.join(os.tmpdir(), "grida-window-chrome-")
    );
    try {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const { stdout } = await execute(
        require("electron") as string,
        [
          fileURLToPath(
            new URL("./window-chrome.electron.cjs", import.meta.url)
          ),
          profile,
        ],
        { env, timeout: 15_000, killSignal: "SIGKILL" }
      );
      expect(JSON.parse(stdout)).toEqual({
        clippedPreviewOverlapsTitleBar: true,
        regions: {
          "title-bar": "drag",
          history: "no-drag",
          "tab-exclusion": "no-drag",
          "moving-tab": "none",
          "moving-close": "none",
          splitter: "no-drag",
          "gallery-link": "none",
          preview: "none",
          caption: "none",
          prompt: "none",
          style: "none",
          "content-controls": "none",
          dialog: "no-drag",
          "dialog-close": "none",
        },
      });
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  },
  20_000
);
