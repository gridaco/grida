import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const editor = createRequire(
  new URL("../../editor/package.json", import.meta.url)
);
const ui = createRequire(
  new URL("../../packages/ui/package.json", import.meta.url)
);
const source = (relative: string) =>
  fileURLToPath(new URL(relative, import.meta.url));

it.runIf(process.env.GRIDA_DESKTOP_TEST_ELECTRON === "1")(
  "retries failed Film comments, sends Media dictation on request and preserves selection when retargeting",
  async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "grida-film-comment-")
    );
    try {
      const [{ build }, { default: react }, { default: tailwindcss }] =
        await Promise.all([
          import("vite"),
          import("@vitejs/plugin-react"),
          import("@tailwindcss/vite"),
        ]);
      await build({
        configFile: false,
        logLevel: "silent",
        plugins: [react(), tailwindcss()],
        // Vitest runs with NODE_ENV=test. Bundle the production JSX runtime.
        oxc: { jsx: { development: false } },
        define: {
          "process.env.NODE_ENV": JSON.stringify("production"),
          "process.env": "{}",
        },
        resolve: {
          dedupe: ["react", "react-dom"],
          alias: {
            "@": source("../../editor"),
            "@app/ui/components": source("../../packages/ui/src/components"),
            "@app/ui/lib": source("../../packages/ui/src/lib"),
            "@app/ui/globals.css": ui.resolve("@app/ui/globals.css"),
            "lucide-react": path.dirname(
              editor.resolve("lucide-react/package.json")
            ),
          },
        },
        build: {
          outDir: directory,
          emptyOutDir: false,
          lib: {
            entry: source("./video-comment.electron-renderer.tsx"),
            name: "FilmCommentFixture",
            formats: ["iife"],
            fileName: () => "video-comment.js",
            cssFileName: "video-comment",
          },
        },
      });
      const page = path.join(directory, "index.html");
      await writeFile(
        page,
        `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>Film comment regression</title>
    <link rel="stylesheet" href="./video-comment.css">
    <script defer src="./video-comment.js"></script>
  </head>
  <body><div id="root"></div></body>
</html>`
      );
      const profile = path.join(directory, "profile");
      await mkdir(profile, { mode: 0o700 });
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const { stdout } = await execute(
        require("electron") as string,
        [source("./video-comment.electron.cjs"), page, profile],
        { env, timeout: 25_000, killSignal: "SIGKILL" }
      );
      expect(stdout).toContain("Film comment Electron scenario passed");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  40_000
);
