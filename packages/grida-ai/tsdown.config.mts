import { join } from "node:path";
import { defineConfig } from "tsdown";
import { modelsDirectory } from "../../scripts/ai-catalogue/release.mjs";

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/providers.ts",
    "src/catalogue/index.ts",
    "src/catalogue/public-models.mts",
    // Give bundlers a separate module to omit from renderer imports.
    "src/catalogue/bundled-models.ts",
    "src/gg-discovery.ts",
  ],
  format: ["cjs", "esm"],
  platform: "neutral",
  fixedExtension: true,
  deps: {
    neverBundle: ["@ai-sdk/gateway", "@ai-sdk/provider", "ai"],
  },
  copy: [
    { from: join(modelsDirectory(), "LICENSE"), rename: "LICENSE.models" },
  ],
  dts: true,
});
