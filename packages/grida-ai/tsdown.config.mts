import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { defineConfig } from "tsdown";

const models = dirname(
  createRequire(import.meta.url).resolve("@grida/ai-models/package.json")
);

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
    alwaysBundle: ["@grida/ai-models/*.json"],
    onlyBundle: ["@grida/ai-models"],
    neverBundle: ["@ai-sdk/gateway", "@ai-sdk/provider", "ai"],
  },
  copy: [{ from: join(models, "LICENSE"), rename: "LICENSE.models" }],
  dts: true,
});
