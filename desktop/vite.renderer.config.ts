import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin, type UserConfig } from "vite";
import { slideTemplateAssets } from "../public/slides-templates/build.mjs";
import { filmEditorAliases } from "./film-extension.mjs";
import {
  bundledLibraryOrigin,
  bundledLibraryOriginFile,
  bundledSupabaseOrigin,
} from "./bundled-library-origin";

// The renderer compiles these workspace exports from source. Keep the UI
// dependency graph out of the separate Electron runtime package tree.
const ui = createRequire(
  new URL("../packages/ui/package.json", import.meta.url)
);
const source = (relative: string) =>
  fileURLToPath(new URL(relative, import.meta.url));
const editor = createRequire(
  new URL("../editor/package.json", import.meta.url)
);
const desktop = createRequire(import.meta.url);

function workbenchAssets(libraryOrigin: string | undefined): Plugin {
  return {
    name: "grida-workbench-assets",
    async generateBundle() {
      const staged: string[] = [];
      const emitAsset = (fileName: string, source: string | Uint8Array) => {
        this.emitFile({ type: "asset", fileName, source });
        staged.push(fileName);
      };
      for (const [name, contents] of await slideTemplateAssets()) {
        emitAsset(`templates/slides/${name}`, contents);
      }
      for (const fileName of [
        "assets/motions/dance.glb",
        "assets/motions/samba.glb",
        "assets/motions/CC0-1.0.txt",
        "assets/motions/SAMBA-LICENSE.md",
        "brand/grida-symbol-240.svg",
        "brands/figma/symbol-outline.svg",
        "onboarding/welcome.webp",
        "onboarding/chatgpt.webp",
        "onboarding/workspace.webp",
      ]) {
        emitAsset(
          fileName,
          await readFile(source(`../editor/public/${fileName}`))
        );
      }

      for (const family of ["Inter", "Inconsolata", "Caveat"]) {
        const license = desktop.resolve(
          `@fontsource-variable/${family.toLowerCase()}/LICENSE`
        );
        emitAsset(`licenses/${family}-OFL.txt`, await readFile(license));
      }

      const canvasPackage = editor.resolve("@grida/canvas-wasm/package.json");
      const pdf = createRequire(editor.resolve("react-pdf"));
      for (const [fileName, asset] of [
        [
          "assets/grida_canvas_wasm.wasm",
          join(dirname(canvasPackage), "dist", "grida_canvas_wasm.wasm"),
        ],
        [
          "assets/pdf.worker.min.mjs",
          pdf.resolve("pdfjs-dist/build/pdf.worker.min.mjs"),
        ],
      ]) {
        emitAsset(fileName, await readFile(asset));
      }
      if (libraryOrigin) {
        emitAsset(bundledLibraryOriginFile, JSON.stringify(libraryOrigin));
      }
      this.emitFile({
        type: "asset",
        fileName: ".vite/workbench-assets.json",
        source: JSON.stringify(staged),
      });
    },
  };
}

export default defineConfig(async ({ mode }): Promise<UserConfig> => {
  const filmAliases = await filmEditorAliases(mode);
  const env = loadEnv(mode, source("../editor"), "NEXT_PUBLIC_");
  const local = process.env.INSIDERS === "1" || mode === "development";
  const configuredLibraryOrigin = env.NEXT_PUBLIC_GRIDA_LIBRARY_ASSET_ORIGIN;
  const libraryOrigin =
    env.NEXT_PUBLIC_GRIDA_LIBRARY_STORAGE_PROVIDER === "tigris" &&
    configuredLibraryOrigin
      ? bundledLibraryOrigin(configuredLibraryOrigin, local)
      : undefined;
  const supabase = bundledSupabaseOrigin(env.NEXT_PUBLIC_SUPABASE_URL, local);
  return {
    root: fileURLToPath(new URL("./renderer", import.meta.url)),
    base: "/",
    publicDir: false,
    plugins: [react(), tailwindcss(), workbenchAssets(libraryOrigin)],
    define: {
      "import.meta.env.GRIDA_DESKTOP_LOCAL_AGENTS": JSON.stringify(
        process.env.GRIDA_DESKTOP_LOCAL_AGENTS ===
          (mode === "development" ? "1" : "packaged")
      ),
      ...Object.fromEntries(
        [
          "NEXT_PUBLIC_GRIDA_LIBRARY_STORAGE_PROVIDER",
          "NEXT_PUBLIC_GRIDA_LIBRARY_ASSET_ORIGIN",
        ].map((key) => [
          `process.env.${key}`,
          JSON.stringify(env[key]) ?? "undefined",
        ])
      ),
      "process.env.NEXT_PUBLIC_SUPABASE_URL": JSON.stringify(supabase),
      "process.env.NEXT_PUBLIC_GRIDA_WASM_DEV_SERVE_URL":
        JSON.stringify("/assets"),
    },
    resolve: {
      preserveSymlinks: false,
      dedupe: ["react", "react-dom"],
      alias: [
        {
          find: /^@grida\/react-icons$/,
          replacement: source("../packages/grida-react-icons/index.ts"),
        },
        ...Object.entries({
          ...filmAliases,
          "@": source("../editor"),
          "@app/ui/components": source("../packages/ui/src/components"),
          "@app/ui/hooks": source("../packages/ui/src/hooks"),
          "@app/ui/lib": source("../packages/ui/src/lib"),
          "@app/ui/ai-elements": source("../packages/ui/src/ai-elements"),
          "@app/ui/globals.css": ui.resolve("@app/ui/globals.css"),
          "lucide-react": dirname(editor.resolve("lucide-react/package.json")),
          "next/navigation": source("./renderer/framework/navigation.ts"),
          "next/link": source("./renderer/framework/link.tsx"),
          assert: source("./renderer/framework/assert.ts"),
        }).map(([find, replacement]) => ({ find, replacement })),
      ],
    },
    build: {
      manifest: true,
      outDir: fileURLToPath(
        new URL("./.vite/renderer/desktop", import.meta.url)
      ),
      emptyOutDir: true,
      assetsInlineLimit: 0,
      rolldownOptions: {
        output: {
          // The bundled renderer serves flat assets with alphanumeric starts.
          chunkFileNames: ({ name }) =>
            /^[a-z\d]/i.test(name)
              ? "assets/[name]-[hash].js"
              : "assets/chunk-[name]-[hash].js",
        },
      },
    },
  };
});
