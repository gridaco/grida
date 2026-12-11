import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { FX, npmRun, verifyNative } from "./native.mjs";
import {
  selectPlatform,
  VERIFY_INSTALLED_FX,
} from "../../packages/grida-cli/native/bin.mjs";

const exec = promisify(execFile);

class NativeProofError extends Error {
  constructor(stage, cause) {
    const code = cause?.code;
    const detail = Number.isInteger(code)
      ? ` (exit ${code})`
      : ["ENOENT", "EACCES", "EPERM", "ENOTDIR", "ENOSPC"].includes(code)
        ? ` (${code})`
        : "";
    super(`Installed native candidate proof failed at ${stage}${detail}.`, {
      cause,
    });
  }
}

async function proofStep(stage, operation) {
  try {
    return await operation();
  } catch (error) {
    throw new NativeProofError(stage, error);
  }
}

/** The engine package npm would install with @grida/fx for this platform, if one exists. */
export function fxEngine(dependencies, platform = selectPlatform()) {
  if (!platform) return null;
  return (
    dependencies
      .slice(1)
      .find(
        (record) =>
          record.os?.includes(platform.os) &&
          record.cpu?.includes(platform.cpu) &&
          (platform.os !== "linux" ||
            !record.libc ||
            record.libc.includes(platform.libc))
      ) ?? null
  );
}

/** Install the verified bundled package into a caller-owned directory; caller cleans up.
 * @grida/fx and this host's engine package (if any) come from the candidate's own archives. */
export async function installNative(out, runtime) {
  assert(path.isAbsolute(runtime));
  const report = await proofStep("candidate_verification", () =>
    verifyNative(out)
  );
  const platform = selectPlatform();
  assert(platform, "Unsupported proof host");
  const selected = report.binaries.find(
    (item) => item.platform === platform.id
  );
  await mkdir(runtime, { recursive: true });
  const engine = fxEngine(report.dependencies, platform);
  const fxArchives = [report.dependencies[0], ...(engine ? [engine] : [])].map(
    (record) => path.join(out, "dependencies", record.archive)
  );
  await proofStep("offline_npm_install", () =>
    npmRun(
      [
        "install",
        path.join(out, "archives", report.package.archive),
        ...fxArchives,
        "--offline",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--package-lock=false",
        "--omit=dev",
      ],
      runtime
    )
  );
  const launcher = path.join(runtime, "node_modules/grida/native/bin.mjs");
  const executable = path.join(runtime, "node_modules/grida", selected.path);
  const hash = createHash("sha256")
    .update(await readFile(executable))
    .digest("hex");
  assert.equal(hash, selected.binary_sha256);
  const installed = JSON.parse(
    await readFile(
      path.join(runtime, "node_modules/grida/package.json"),
      "utf8"
    )
  );
  assert.equal(installed.version, report.version);
  assert.equal(installed.name, "grida");
  assert.equal(installed.optionalDependencies, undefined);
  assert.deepEqual(installed.dependencies, {
    [FX]: report.dependencies[0].version,
  });
  assert.equal(installed.scripts, undefined);
  const fx = JSON.parse(
    await readFile(
      path.join(runtime, "node_modules", FX, "package.json"),
      "utf8"
    )
  );
  assert.equal(fx.version, report.dependencies[0].version);
  // Installation contains the complete reviewed matrix, even on a single host.
  for (const binary of report.binaries) {
    const bytes = await readFile(
      path.join(runtime, "node_modules/grida", binary.path)
    );
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      binary.binary_sha256
    );
  }
  return {
    report,
    platform,
    selected,
    launcher,
    executable,
    binary_sha256: hash,
    fx_engine: engine,
  };
}

export async function proveNative(out) {
  // Exercise the npm shim with a space-containing path on every proof host.
  const scratch = await mkdtemp(path.join(tmpdir(), "grida native install-"));
  let stage = "installed_metadata";
  try {
    const {
      report,
      platform,
      launcher,
      binary_sha256: hash,
      fx_engine: engine,
    } = await installNative(out, scratch);
    const options = {
      cwd: scratch,
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
      env: {
        PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(
          path.delimiter
        ),
        ...(process.env.SystemRoot
          ? { SystemRoot: process.env.SystemRoot }
          : {}),
        GRIDA_HOME: path.join(scratch, "profile"),
      },
    };
    stage = "version";
    const version = await exec(
      process.execPath,
      [launcher, "--version"],
      options
    );
    assert.equal(version.stdout.trim(), `grida ${report.version}`);
    assert.equal(version.stderr, "");
    stage = "help";
    const help = await exec(process.execPath, [launcher, "--help"], options);
    assert(help.stdout.includes("grida"));
    assert.equal(help.stderr, "");
    stage = "docs";
    const docs = await exec(
      process.execPath,
      [launcher, "docs", "ai", "providers"],
      options
    );
    assert(docs.stdout.startsWith("https://grida.co/docs/cli"));
    stage = "usage_exit_2";
    await assert.rejects(
      exec(process.execPath, [launcher, "--definitely-invalid"], options),
      (error) =>
        error.code === 2 && error.stdout === "" && error.stderr.length > 0
    );
    // `grida fx` reaches Grida FX: its engine where FX has one for this host, else FX's own
    // explanation (spec/distribution.md in gridaco/fx). A fixture FX answers everywhere.
    stage = "fx_dispatch";
    const fxVersion = report.dependencies[0].version;
    if (engine || report.fixture_dependencies) {
      const fx = await exec(
        process.execPath,
        [launcher, "fx", "--version"],
        options
      );
      assert.equal(fx.stdout, `grida-fx ${fxVersion}\n`);
    } else {
      await assert.rejects(
        exec(process.execPath, [launcher, "fx", "--version"], options),
        (error) =>
          error.code === 1 &&
          error.stdout === "" &&
          error.stderr.startsWith("grida fx: ")
      );
    }
    stage = "hosted_fx_resolution";
    const hosted = await exec(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        'const [launcher] = process.argv.splice(1); const { hostedFxPath } = await import(launcher); process.stdout.write(JSON.stringify((await hostedFxPath(["--json", "ai", "generate"])) ?? null));',
        pathToFileURL(launcher).href,
      ],
      {
        ...options,
        env: {
          ...options.env,
          GRIDA_FX_BIN: path.join(scratch, "unexpected-engine"),
        },
      }
    );
    assert.equal(hosted.stderr, "");
    const hostedEngine = JSON.parse(hosted.stdout);
    if (engine) {
      assert.equal(
        await realpath(hostedEngine),
        await realpath(
          path.join(scratch, "node_modules", engine.name, "bin/grida-fx")
        )
      );
    } else {
      assert.equal(hostedEngine, null);
    }
    stage = "hosted_fx_admission";
    const nativeAdmission = await exec(
      process.execPath,
      [launcher, VERIFY_INSTALLED_FX],
      {
        ...options,
        env: {
          ...options.env,
          HOME: scratch,
          GRIDA_FX_BIN: path.join(scratch, "unexpected-engine"),
          GRIDA_CLI_HOSTED_FX: path.join(scratch, "unexpected-engine"),
        },
      }
    );
    assert.equal(nativeAdmission.stderr, "");
    const admitted = JSON.parse(nativeAdmission.stdout);
    assert.equal(admitted, engine !== null);
    stage = "npm_bin_shim";
    if (process.platform !== "win32") {
      const shim = await exec(
        path.join(scratch, "node_modules/.bin/grida"),
        ["--version"],
        options
      );
      assert.equal(shim.stdout.trim(), `grida ${report.version}`);
    } else {
      const shim = path.join(scratch, "node_modules/.bin/grida.cmd");
      assert(!shim.includes('"'));
      const command = path.join(process.env.SystemRoot, "System32/cmd.exe");
      const invoked = await exec(
        command,
        ["/d", "/s", "/c", `""${shim}" --version"`],
        // The /c command is already quoted for cmd.exe. Node's default
        // Windows argv escaping would add a second, incompatible quote layer.
        { ...options, windowsVerbatimArguments: true }
      );
      assert.equal(invoked.stdout.trim(), `grida ${report.version}`);
    }
    const result = {
      format: 2,
      version: report.version,
      platform: platform.id,
      archive_sha256: report.package.sha256,
      binary_sha256: hash,
      fx: {
        version: report.dependencies[0].version,
        sha256: report.dependencies[0].sha256,
        engine: engine && { name: engine.name, sha256: engine.sha256 },
        admitted,
      },
      checks: [
        "offline_npm_install",
        "exact_fx_dependency",
        "fx_dispatch",
        "hosted_fx_resolution",
        "hosted_fx_admission",
        "exact_package_version",
        "bundled_platform_matrix",
        "installed_binary_hash",
        "version",
        "help",
        "docs",
        "usage_exit_2",
        "npm_bin_shim",
      ],
    };
    stage = "write_report";
    await writeFile(
      path.join(out, `installed-${platform.id}.json`),
      JSON.stringify(result, null, 2) + "\n",
      { mode: 0o600 }
    );
    return result;
  } catch (error) {
    if (error instanceof NativeProofError) throw error;
    throw new NativeProofError(stage, error);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  assert(values.out && path.isAbsolute(values.out));
  proveNative(values.out)
    .then((result) =>
      process.stdout.write(JSON.stringify(result, null, 2) + "\n")
    )
    .catch((error) => {
      process.stderr.write(
        `${error instanceof NativeProofError ? error.message : "Installed native candidate proof failed."}\n`
      );
      process.exitCode = 1;
    });
}
