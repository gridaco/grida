import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

// GRIDA-SEC-004 — Invoke the declared JS entry through Node. The pnpm bin symlink
// can point to a readable file without the executable bit on macOS.
const require = createRequire(import.meta.url);
const manifest = require.resolve("@electron-forge/cli/package.json");
const forge = path.join(
  path.dirname(manifest),
  require(manifest).bin["electron-forge"]
);

export function runForge(args, overrides) {
  execFileSync(process.execPath, [forge, ...args], {
    stdio: "inherit",
    env: { ...process.env, ...overrides },
  });
}
