// GRIDA-SEC-004 — stage fixed command resources outside app.asar at build time.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import definition from "../../extensions/desktop-fx/extension.json" with { type: "json" };
import { readExecutable } from "./native-agent-package.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));

function fxPackage(platform, arch) {
  if (platform === "win32") return undefined;
  const target = `${platform}-${arch}`;
  assert(
    Object.hasOwn(definition.platformPackages, target),
    "Unsupported bundled FX platform"
  );
  return definition.platformPackages[target];
}

function fxVersion() {
  const { devDependencies } = require(path.join(root, "package.json"));
  const version = devDependencies?.[definition.package];
  assert(
    /^\d+\.\d+\.\d+$/.test(version),
    "Desktop must pin an exact FX release"
  );
  return version;
}

function resolveBundledSdk(name) {
  const version = fxVersion();
  const carrierPath = require.resolve(`${definition.package}/package.json`);
  const carrier = require(carrierPath);
  assert.equal(
    carrier.version,
    version,
    "Installed FX SDK differs from Desktop pin"
  );
  assert.equal(carrier.optionalDependencies?.[name], version);
  const sdk = path.dirname(carrierPath);
  return {
    carrierPath,
    sdk,
    modules: sdkModules(sdk),
    version,
  };
}

export function resolveBundledProgramSource(platform, arch) {
  const name = fxPackage(platform, arch);
  if (!name) return;
  const { carrierPath, sdk, modules, version } = resolveBundledSdk(name);
  let platformPath;
  try {
    platformPath = createRequire(carrierPath).resolve(`${name}/package.json`);
  } catch (error) {
    if (error?.code !== "MODULE_NOT_FOUND") throw error;
    throw new Error(
      `Install ${name}@${version} in Desktop's build dependencies before packaging ${platform}-${arch}.`
    );
  }
  const manifest = require(platformPath);
  assert.equal(manifest.name, name);
  assert.equal(
    manifest.version,
    version,
    "Installed FX binary differs from Desktop pin"
  );
  const source = path.dirname(platformPath);
  return {
    executable: path.join(source, "bin", definition.command),
    license: path.join(source, "LICENSE"),
    sdk,
    modules,
    version,
  };
}

function sdkModules(sdk) {
  return sdkFiles(sdk).filter(
    (name) => name === "package.json" || name.endsWith(".js")
  );
}

function sdkFiles(root) {
  const dist = path.join(root, "dist");
  for (const directory of [root, dist]) assertSdkDirectory(directory);
  const files = ["package.json"];
  for (const name of fs.readdirSync(dist, { recursive: true })) {
    const relative = path.join("dist", name);
    const info = fs.lstatSync(path.join(root, relative));
    if (info.isFile()) files.push(relative);
    else assert(info.isDirectory() && hasSafeSdkMode(info));
  }
  return files.sort();
}

function assertSdkDirectory(directory) {
  const info = fs.lstatSync(directory);
  assert(info.isDirectory() && hasSafeSdkMode(info));
}

function hasSafeSdkMode(info) {
  // Windows can stage a foreign package, but its stat modes do not encode POSIX permissions.
  return process.platform === "win32" || (info.mode & 0o022) === 0;
}

/** Stage the exact SDK modules, target executable and license. */
export function stageBundledPrograms(resources, platform, arch) {
  const target = resolveBundledProgramSource(platform, arch);
  if (target) stageProgram(resources, platform, arch, target);
}

export function stageDevBundledPrograms(resources, platform, arch) {
  const checkout = process.env.GRIDA_FX_CHECKOUT;
  if (checkout === undefined)
    return stageBundledPrograms(resources, platform, arch);
  assert(
    path.isAbsolute(checkout),
    "GRIDA_FX_CHECKOUT must be an absolute FX checkout path"
  );
  assert(
    fxPackage(platform, arch),
    "Local FX is unavailable on this Desktop platform"
  );
  const directory = fs.realpathSync(checkout);
  const sdk = path.join(directory, "js", "fx");
  const { name, version } = JSON.parse(
    fs.readFileSync(path.join(sdk, "package.json"), "utf8")
  );
  assert.equal(name, definition.package, "Unexpected SDK in GRIDA_FX_CHECKOUT");
  assert(
    typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version),
    "Invalid local FX SDK version"
  );
  stageProgram(
    resources,
    platform,
    arch,
    {
      executable: path.join(directory, "target", "debug", definition.command),
      license: path.join(directory, "LICENSE"),
      sdk,
      modules: sdkModules(sdk),
      version,
    },
    true
  );
  console.log(`Staged FX ${version} from ${directory}`);
}

function stageProgram(resources, platform, arch, target, checkRuntime = false) {
  const { sdk, modules, version } = target;
  const bytes = readExecutable(target.executable, platform, arch);
  const destination = path.join(resources, definition.resourceDirectory);
  assert(
    !fs.existsSync(destination),
    "Bundled programs destination already exists"
  );
  const staging = fs.mkdtempSync(path.join(resources, ".bundled-programs-"));
  try {
    const bin = path.join(staging, "bin");
    fs.mkdirSync(bin, { mode: 0o755 });
    const executable = path.join(bin, definition.command);
    fs.writeFileSync(executable, bytes, {
      mode: 0o755,
      flag: "wx",
    });
    fs.chmodSync(executable, 0o755);
    fs.copyFileSync(target.license, path.join(staging, definition.licenseFile));
    for (const name of modules) {
      const destination = path.join(staging, definition.sdkDirectory, name);
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o755 });
      fs.copyFileSync(
        path.join(sdk, name),
        destination,
        fs.constants.COPYFILE_EXCL
      );
      fs.chmodSync(destination, 0o644);
    }
    fs.writeFileSync(
      path.join(staging, definition.versionFile),
      version + "\n",
      {
        flag: "wx",
      }
    );
    if (checkRuntime) {
      verifySdk(path.join(staging, definition.sdkDirectory), version);
      verifyEngine(executable, version);
    }
    fs.chmodSync(staging, 0o755);
    fs.renameSync(staging, destination);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function verifySdk(sdk, version) {
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const sdk = await import(process.argv[1]);
       if (sdk.version !== process.argv[2]) {
         throw new Error("FX SDK version differs from its manifest. Rebuild the SDK.");
       }
       if (typeof sdk.HostedCalls !== "function") {
         throw new Error("FX SDK is missing its HostedCalls export.");
       }`,
      pathToFileURL(path.join(sdk, "dist", "index.js")).href,
      version,
    ],
    { env: {}, timeout: 5000, maxBuffer: 4096 }
  );
}

function verifyEngine(file, version) {
  const reported = execFileSync(file, ["--version"], {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 4096,
    env: {},
  });
  assert.equal(
    reported.trim(),
    `${definition.command} ${version}`,
    "FX engine and SDK versions differ"
  );
}

/** Check the staged payload on disk, and execute it on the matching target. */
export function verifyBundledPrograms(resources, platform, arch) {
  const carrier = path.join(resources, definition.resourceDirectory);
  const target = fxPackage(platform, arch);
  if (!target) {
    assert(!fs.existsSync(carrier), "Unexpected bundled programs for Windows");
    return false;
  }
  assert(fs.lstatSync(carrier).isDirectory());
  assert.deepEqual(
    fs.readdirSync(carrier).sort(),
    [
      definition.licenseFile,
      "bin",
      definition.versionFile,
      definition.sdkDirectory,
    ].sort()
  );
  const bin = path.join(carrier, "bin");
  assert(fs.lstatSync(bin).isDirectory());
  assert.deepEqual(fs.readdirSync(bin), [definition.command]);
  const file = path.join(bin, definition.command);
  readExecutable(file, platform, arch, true);
  const { sdk: source, modules, version } = resolveBundledSdk(target);
  const sdk = path.join(carrier, definition.sdkDirectory);
  assert.deepEqual(fs.readdirSync(sdk).sort(), ["dist", "package.json"]);
  assert.deepEqual(sdkFiles(sdk), modules);
  for (const name of modules) {
    const file = path.join(sdk, name);
    const info = fs.lstatSync(file);
    assert(info.isFile() && hasSafeSdkMode(info));
    assert.deepEqual(
      fs.readFileSync(file),
      fs.readFileSync(path.join(source, name))
    );
  }
  verifySdk(sdk, version);
  assert.equal(
    fs.readFileSync(path.join(carrier, definition.versionFile), "utf8"),
    version + "\n"
  );
  if (process.platform === platform && process.arch === arch)
    verifyEngine(file, version);
  return true;
}

if (import.meta.main) {
  const [resources, platform, arch] = process.argv.slice(2);
  stageBundledPrograms(resources, platform, arch);
}
