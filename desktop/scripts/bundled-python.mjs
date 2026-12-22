// GRIDA-SEC-004 — build the offline Python distribution outside app.asar.
// Fetch only the reviewed archives. Use the host's python3 solely to unpack.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import desktop from "../package.json" with { type: "json" };
import lock from "./python.lock.json" with { type: "json" };
import { resolveBundledProgramSource } from "./bundled-programs.mjs";
import { readExecutable } from "./native-agent-package.mjs";

const script = fileURLToPath(new URL("./python-stage.py", import.meta.url));
const launcher = fileURLToPath(new URL("./grida-python", import.meta.url));
const cache = fileURLToPath(
  new URL("../node_modules/.cache/grida-python/", import.meta.url)
);
const minor = lock.versions.python.split(".").slice(0, 2).join(".");
const executable = "bin/python" + minor;
const installer = "bin/uv";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function targetFor(platform, arch) {
  const target = platform + "-" + arch;
  assert(Object.hasOwn(lock.targets, target), "Unsupported Python target");
  assert.equal(
    lock.versions.grida,
    desktop.devDependencies["@grida/fx"],
    "Refresh Python FX pin"
  );
  assert.equal(
    lock.versions.libnothing,
    desktop.devDependencies.libnothing,
    "Refresh Python Nothing pin"
  );
  return target;
}

async function fetchArtifact({ url, sha256: expected }) {
  assert.match(expected, /^[a-f0-9]{64}$/);
  const file = path.join(cache, expected);
  if (fs.existsSync(file)) {
    assert(
      fs.lstatSync(file).isFile() && sha256(fs.readFileSync(file)) === expected,
      `Invalid Python cache entry, remove ${file}`
    );
    return fs.statSync(file).size;
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  assert(response.ok, `Cannot fetch ${url}: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(sha256(bytes), expected, `Checksum mismatch for ${url}`);
  const temporary = file + "." + randomUUID();
  fs.writeFileSync(temporary, bytes, { flag: "wx" });
  fs.renameSync(temporary, file);
  return bytes.length;
}

async function fetchTarget(target) {
  fs.mkdirSync(cache, { recursive: true });
  const sizes = await Promise.all(
    [lock.libnothing, lock.notices, ...Object.values(lock.targets[target])].map(
      fetchArtifact
    )
  );
  console.log(
    `Verified Python ${target} archives, ${sizes.reduce((a, b) => a + b, 0)} bytes`
  );
}

function inventory(directory, platform, arch) {
  const files = [];
  let size = 0;
  function visit(relative) {
    const file = path.join(directory, relative);
    const info = fs.lstatSync(file);
    assert(
      (info.mode & 0o022) === 0 && !info.isSymbolicLink(),
      `Unsafe Python resource ${relative}`
    );
    if (info.isDirectory()) {
      for (const child of fs.readdirSync(file).sort())
        visit(relative + "/" + child);
    } else {
      assert(
        info.isFile() && info.nlink === 1,
        `Unexpected Python resource ${relative}`
      );
      size += info.size;
      files.push({ path: relative, sha256: sha256(fs.readFileSync(file)) });
    }
  }
  visit("bin");
  visit("lib");
  return {
    size,
    manifest: { version: lock.versions.python, platform, arch, files },
  };
}

export async function stageBundledPython(resources, platform, arch) {
  if (platform === "win32") return;
  const target = targetFor(platform, arch);
  const destination = path.join(resources, "managed-python");
  assert(
    !fs.existsSync(destination),
    "Bundled Python destination already exists"
  );
  const fx = resolveBundledProgramSource(platform, arch);
  const engineHash = sha256(readExecutable(fx.executable, platform, arch));
  await fetchTarget(target);
  const staging = fs.mkdtempSync(path.join(resources, ".managed-python-"));
  try {
    execFileSync(
      "python3",
      ["-I", script, staging, cache, target, engineHash],
      { stdio: "inherit" }
    );
    const { manifest, size } = inventory(staging, platform, arch);
    const metadata = JSON.stringify(manifest) + "\n";
    fs.writeFileSync(path.join(staging, "inventory.json"), metadata, {
      flag: "wx",
      mode: 0o644,
    });
    const command = path.join(staging, "grida-python");
    fs.copyFileSync(launcher, command, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(command, 0o755);
    fs.chmodSync(staging, 0o755);
    const total =
      size + Buffer.byteLength(metadata) + fs.statSync(command).size;
    console.log(`Staged Python ${target}, ${total} bytes`);
    fs.renameSync(staging, destination);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

// Code signing changes Mach-O digests after staging. Only permit that change
// on the signing host, and only after checking the new signature.
function verifyFiles(directory, platform, arch) {
  const expected = JSON.parse(
    fs.readFileSync(path.join(directory, "inventory.json"), "utf8")
  );
  const { manifest: actual } = inventory(directory, platform, arch);
  assert.equal(expected.version, actual.version);
  assert.equal(expected.platform, platform);
  assert.equal(expected.arch, arch);
  assert.equal(
    expected.files.length,
    actual.files.length,
    "Unexpected Python inventory size"
  );
  for (const [index, file] of actual.files.entries()) {
    const recorded = expected.files[index];
    assert.equal(file.path, recorded.path);
    if (file.sha256 === recorded.sha256) continue;
    assert(
      platform === "darwin" &&
        process.platform === platform &&
        (file.path === executable ||
          file.path === installer ||
          /\.(dylib|so)$/.test(file.path)),
      `Python resource changed: ${file.path}`
    );
    execFileSync("/usr/bin/codesign", [
      "--verify",
      "--strict",
      path.join(directory, file.path),
    ]);
  }
}

const smoke = `
from importlib.metadata import version
from importlib.resources import files
import json, platform, sys
import grida.fx, nothing, ssl
from PIL import Image
Image.new("RGBA", (2, 3)).resize((4, 5))
assert files("profiling.sampling").joinpath("_shared_assets", "base.css").is_file()
if sys.platform == "linux":
    import curses, readline
print(json.dumps(dict(python=platform.python_version(),
    grida=version("grida"), pillow=version("pillow"), libnothing=version("libnothing"))))
`;

export async function verifyBundledPython(resources, platform, arch) {
  const directory = path.join(resources, "managed-python");
  if (platform === "win32") {
    assert(!fs.existsSync(directory), "Unexpected bundled Python for Windows");
    return false;
  }
  targetFor(platform, arch);
  assert(fs.lstatSync(directory).isDirectory());
  assert.deepEqual(fs.readdirSync(directory).sort(), [
    "bin",
    "grida-python",
    "inventory.json",
    "lib",
  ]);
  const command = path.join(directory, "grida-python");
  const info = fs.lstatSync(command);
  assert(
    info.isFile() && (info.mode & 0o777) === 0o755,
    "Invalid Python launcher"
  );
  assert.deepEqual(fs.readFileSync(command), fs.readFileSync(launcher));
  assert(fs.lstatSync(path.join(directory, "inventory.json")).isFile());
  verifyFiles(directory, platform, arch);
  const python = path.join(directory, executable);
  const uv = path.join(directory, installer);
  readExecutable(python, platform, arch, true);
  readExecutable(uv, platform, arch, true);
  if (platform === process.platform && arch === process.arch) {
    const options = { encoding: "utf8", env: {}, timeout: 15000 };
    const version = execFileSync(uv, ["--no-config", "--version"], options);
    assert.deepEqual(
      version.trim().split(/\s+/, 2),
      ["uv", lock.uv],
      "Unexpected uv version"
    );
    const versions = execFileSync(python, ["-I", "-B", "-c", smoke], options);
    assert.deepEqual(JSON.parse(versions), lock.versions);
  }
  return true;
}

if (import.meta.main) {
  const [action, root] = process.argv.slice(2);
  if (action === "fetch")
    await fetchTarget(targetFor(process.platform, process.arch));
  else if (action === "stage" && root) {
    fs.mkdirSync(root, { recursive: true });
    await stageBundledPython(
      path.resolve(root),
      process.platform,
      process.arch
    );
  } else if (action === "verify" && root) {
    await verifyBundledPython(
      path.resolve(root),
      process.platform,
      process.arch
    );
  } else
    throw new Error("Expected fetch, stage <resources> or verify <resources>");
}
