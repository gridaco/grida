// GRIDA-SEC-004 — compose Desktop's SDKs, reusing the native tools chosen by npm.
// The standalone Python distribution has no dependency on Film or FX.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import desktop from "../../package.json" with { type: "json" };
import lock from "../distribution/lock.json" with { type: "json" };
import {
  installer,
  interpreter,
  sitePackages,
  validateInventory,
  versions,
} from "../layout.mjs";
import { resolveBundledProgramSource } from "../../scripts/bundled-programs.mjs";
import { readExecutable } from "../../scripts/native-agent-package.mjs";

const script = fileURLToPath(
  new URL("../distribution/build.py", import.meta.url)
);
const setup = fileURLToPath(new URL("./fx.sh", import.meta.url));

function checkTarget(platform, arch) {
  assert(
    Object.hasOwn(lock.targets, platform + "-" + arch),
    "Unsupported Python target"
  );
  assert.equal(
    versions.grida,
    desktop.devDependencies["@grida/fx"],
    "Refresh Python FX pin"
  );
  assert.equal(
    versions.libnothing,
    desktop.devDependencies.libnothing,
    "Refresh Python Nothing pin"
  );
}

function checkInventory(resources, platform, arch) {
  const root = path.join(resources, "managed-python");
  const manifest = path.join(root, "inventory.json");
  assert(fs.lstatSync(root).isDirectory() && fs.lstatSync(manifest).isFile());
  const files = validateInventory(
    JSON.parse(fs.readFileSync(manifest, "utf8")),
    platform,
    arch
  );
  for (const entry of [
    "grida/fx/__init__.py",
    "nothing/__init__.py",
    "PIL/Image.py",
  ])
    assert(
      files.has(sitePackages + entry),
      "Missing Desktop Python SDK module: " + entry
    );
  for (const executable of [interpreter, installer])
    readExecutable(path.join(root, executable), platform, arch, true);
}

export async function stageBundledPython(resources, platform, arch) {
  if (platform === "win32") return;
  checkTarget(platform, arch);
  const fx = resolveBundledProgramSource(platform, arch);
  const digest = createHash("sha256")
    .update(readExecutable(fx.executable, platform, arch))
    .digest("hex");
  execFileSync(
    "python3",
    [
      "-I",
      script,
      "stage",
      resources,
      "--target",
      platform + "-" + arch,
      "--setup",
      setup,
      "--wheel",
      "grida",
      "--wheel",
      "pillow",
      "--wheel",
      "libnothing",
      "--reuse",
      "grida/fx/_bin/grida-fx",
      digest,
    ],
    { stdio: "inherit" }
  );
  checkInventory(resources, platform, arch);
}

export async function verifyBundledPython(resources, platform, arch) {
  const root = path.join(resources, "managed-python");
  if (platform === "win32") {
    assert(!fs.existsSync(root), "Unexpected bundled Python for Windows");
    return false;
  }
  checkTarget(platform, arch);
  checkInventory(resources, platform, arch);
  execFileSync("python3", [
    "-I",
    script,
    "verify",
    resources,
    "--target",
    platform + "-" + arch,
    "--setup",
    setup,
  ]);
  if (platform === process.platform && arch === process.arch) {
    const smoke = `
from importlib.metadata import version
import grida.fx, nothing, json
from PIL import Image
Image.new("RGBA", (2, 3)).resize((4, 5))
print(json.dumps({name: version(name) for name in ["grida", "pillow", "libnothing"]}))
`;
    const result = execFileSync(
      path.join(root, "grida-python"),
      ["-c", smoke],
      {
        encoding: "utf8",
        env: {},
        timeout: 15000,
      }
    );
    const { grida, pillow, libnothing } = versions;
    assert.deepEqual(JSON.parse(result), { grida, pillow, libnothing });
  }
  return true;
}

if (import.meta.main) {
  const [action, root] = process.argv.slice(2);
  assert(
    root && ["stage", "verify"].includes(action),
    "Expected stage or verify <resources>"
  );
  const run = action === "stage" ? stageBundledPython : verifyBundledPython;
  await run(path.resolve(root), process.platform, process.arch);
}
