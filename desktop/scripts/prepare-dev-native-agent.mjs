// GRIDA-SEC-004 — development uses private staged binaries, never PATH lookup.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fx from "../../extensions/desktop-fx/extension.json" with { type: "json" };
import { nativeBuild, stageNativeAgent } from "./native-agent-package.mjs";

import { stageBundledPython } from "../python/product/bundle.mjs";
import { stageDevBundledPrograms } from "./bundled-programs.mjs";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const workspace = fileURLToPath(new URL("../../", import.meta.url));

async function prepare() {
  const options = { development: true };
  const { names, selection } = nativeBuild(
    process.platform,
    process.arch,
    options
  );
  execFileSync("cargo", ["build", "--locked", ...selection], {
    cwd: workspace,
    stdio: "inherit",
  });
  // Forge removes its entire .vite tree before starting the development app.
  const resources = path.join(desktop, ".native-resources");
  const artifacts = fs.mkdtempSync(path.join(desktop, ".native-artifacts-"));
  try {
    const output = path.join(artifacts, `${process.platform}-${process.arch}`);
    fs.mkdirSync(output);
    const target =
      process.env.CARGO_TARGET_DIR ?? path.join(workspace, "target");
    for (const name of names) {
      fs.copyFileSync(
        path.resolve(workspace, target, "debug", name),
        path.join(output, name)
      );
      if (process.platform === "win32") continue;
      const file = path.join(output, name);
      fs.chmodSync(file, 0o755);
      // Keep the original debug binary for Rust debugging. Strip symbols only
      // from the host copy, as the release build does: retaining Rust's global
      // debug symbol table can exceed the executable resource limit. macOS
      // keeps undefined and dynamically referenced symbols for runtime linking.
      execFileSync(
        "strip",
        process.platform === "darwin"
          ? ["-u", "-r", file]
          : ["--strip-all", file]
      );
      if (process.platform === "darwin") {
        execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", file]);
      }
    }
    fs.mkdirSync(resources, { recursive: true });
    fs.rmSync(path.join(resources, "native-agent"), {
      recursive: true,
      force: true,
    });
    stageNativeAgent(
      resources,
      artifacts,
      process.platform,
      process.arch,
      options
    );
    if (process.platform === "win32") return;
    fs.rmSync(path.join(resources, fx.resourceDirectory), {
      recursive: true,
      force: true,
    });
    stageDevBundledPrograms(resources, process.platform, process.arch);
    fs.rmSync(path.join(resources, "managed-python"), {
      recursive: true,
      force: true,
    });
    await stageBundledPython(resources, process.platform, process.arch);
  } finally {
    fs.rmSync(artifacts, { recursive: true, force: true });
  }
}

await prepare();
