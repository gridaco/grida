// Test-only foreign image headers. These are never executable release artifacts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { FX, fxVersion, npmRun, platforms, prepareNative } from "./native.mjs";
import { selectPlatform } from "../../packages/grida-cli/native/bin.mjs";
import { readReleaseRecord } from "../ai-catalogue/release.mjs";

/**
 * Builds the host CLI in the `fixture` profile: unoptimized like a debug build,
 * without the embedded debug info that would exceed the package bound on Linux.
 */
export async function buildFixtureBinary() {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const { stdout } = await promisify(execFile)(
    "cargo",
    [
      "build",
      "--locked",
      "--profile",
      "fixture",
      "-p",
      "grida-cli",
      "--bin",
      "grida",
      "--message-format=json",
    ],
    { cwd: root, timeout: 30 * 60_000, maxBuffer: 16 * 1024 * 1024 }
  );
  const executable = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find(
      (record) =>
        record.reason === "compiler-artifact" &&
        record.target.name === "grida" &&
        record.executable
    )?.executable;
  assert(executable, "Cargo did not produce the native CLI executable");
  return executable;
}

export async function buildHostFixture(out) {
  return prepareHostFixture(await buildFixtureBinary(), out);
}

export function fixtureBinary(platform) {
  const bytes = Buffer.alloc(512);
  if (platform.os === "darwin") {
    bytes.writeUInt32LE(0xfeedfacf, 0);
    bytes.writeUInt32LE(platform.cpu === "arm64" ? 0x0100000c : 0x01000007, 4);
    bytes.writeUInt32LE(2, 12);
  } else if (platform.os === "linux") {
    bytes.write("\x7fELF", 0, "binary");
    bytes[4] = 2;
    bytes[5] = 1;
    bytes.writeUInt16LE(2, 16);
    bytes.writeUInt16LE(platform.cpu === "arm64" ? 183 : 62, 18);
  } else {
    bytes.write("MZ");
    bytes.writeUInt32LE(128, 0x3c);
    bytes.writeUInt32LE(0x00004550, 128);
    bytes.writeUInt16LE(platform.cpu === "arm64" ? 0xaa64 : 0x8664, 132);
    bytes.writeUInt16LE(0x20b, 152);
  }
  return bytes;
}

/**
 * A stand-in @grida/fx at the pinned version: `@grida/fx/cli` with host contract 1, whose
 * `launch` answers `--version` as the engine does and refuses everything else. It has no engine
 * packages; the candidate marks it, and publication refuses it.
 */
export async function fixtureFx(directory, scratch) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const version = fxVersion(
    JSON.parse(
      await readFile(path.join(root, "packages/grida-cli/package.json"), "utf8")
    )
  );
  const source = path.join(scratch, "fx-fixture");
  await mkdir(source, { recursive: true });
  await writeFile(
    path.join(source, "package.json"),
    JSON.stringify({
      name: FX,
      version,
      type: "module",
      exports: { "./cli": "./cli.js" },
      files: ["cli.js"],
    })
  );
  await writeFile(
    path.join(source, "cli.js"),
    [
      "export const HOST_CONTRACT = 1;",
      "export function launch(argv, { invoker } = {}) {",
      `  if (invoker === "grida" && argv.length === 1 && argv[0] === "--version") {`,
      `    process.stdout.write("grida-fx ${version}\\n");`,
      "    return;",
      "  }",
      '  process.stderr.write("grida fx: test fixture of Grida FX\\n");',
      "  process.exitCode = 1;",
      "}",
      "",
    ].join("\n")
  );
  await chmod(path.join(source, "cli.js"), 0o644);
  const { stdout } = await npmRun(
    [
      "pack",
      source,
      "--pack-destination",
      directory,
      "--json",
      "--offline",
      "--ignore-scripts",
    ],
    scratch
  );
  return path.join(directory, JSON.parse(stdout)[0].filename);
}

export async function prepareHostFixture(binary, out, { fxArchives } = {}) {
  assert(path.isAbsolute(binary) && path.isAbsolute(out));
  const host = selectPlatform();
  assert(host);
  const scratch = await mkdtemp(path.join(tmpdir(), "grida-native-fixture-"));
  try {
    for (const platform of platforms) {
      const directory = path.join(scratch, platform.target);
      await mkdir(directory);
      const file = path.join(
        directory,
        platform.os === "win32" ? "grida.exe" : "grida"
      );
      if (platform.id === host.id) await copyFile(binary, file);
      else await writeFile(file, fixtureBinary(platform));
      await writeFile(
        path.join(directory, "artifact.json"),
        JSON.stringify({
          models: readReleaseRecord(),
          binary_sha256: createHash("sha256")
            .update(await readFile(file))
            .digest("hex"),
        })
      );
    }
    const report = await prepareNative({
      artifacts: scratch,
      out,
      fxArchives: fxArchives ?? [await fixtureFx(scratch, scratch)],
    });
    report.fixture_targets = platforms
      .filter((p) => p.id !== host.id)
      .map((p) => p.id);
    await writeFile(
      path.join(out, "native-candidate.json"),
      JSON.stringify(report, null, 2) + "\n",
      { mode: 0o600 }
    );
    return report;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { values } = parseArgs({
    options: { binary: { type: "string" }, out: { type: "string" } },
  });
  await prepareHostFixture(values.binary, values.out);
  process.stdout.write(
    "Host-only fixture candidate prepared; foreign targets are inert and publication is refused.\n"
  );
}
