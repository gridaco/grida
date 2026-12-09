#!/usr/bin/env node
// GRIDA-SEC-013 — package selection does not grant provider authority.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";
import { checkForUpdate } from "./update.mjs";

const platforms = JSON.parse(
  readFileSync(new URL("./platforms.json", import.meta.url), "utf8")
);
const HOSTED_FX = "GRIDA_CLI_HOSTED_FX";
export const VERIFY_INSTALLED_FX = "--verify-installed-fx";

export function selectPlatform(
  platform = process.platform,
  arch = process.arch,
  report
) {
  const libc =
    platform === "linux"
      ? (report ?? process.report.getReport()).header.glibcVersionRuntime
        ? "glibc"
        : "musl"
      : undefined;
  return platforms.find(
    (item) => item.os === platform && item.cpu === arch && item.libc === libc
  );
}

export function binaryPath() {
  const selected = selectPlatform();
  if (!selected)
    throw new Error(
      `Grida does not support ${process.platform}/${process.arch}.`
    );
  const executable = fileURLToPath(
    new URL(
      `../binaries/${selected.id}/${selected.os === "win32" ? "grida.exe" : "grida"}`,
      import.meta.url
    )
  );
  if (!existsSync(executable))
    throw new Error("Grida's bundled executable is missing. Reinstall Grida.");
  return executable;
}

export async function launch(args = process.argv.slice(2)) {
  let executable;
  try {
    executable = binaryPath();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
    return;
  }
  const env = { ...process.env };
  delete env[HOSTED_FX];
  const hostedFx = await hostedFxPath(args);
  if (hostedFx) env[HOSTED_FX] = hostedFx;
  const child = spawn(executable, args, {
    env,
    stdio: "inherit",
    windowsHide: false,
  });
  const signals =
    process.platform === "win32"
      ? ["SIGINT", "SIGTERM"]
      : ["SIGINT", "SIGTERM", "SIGHUP"];
  const forwarders = new Map(
    signals.map((signal) => [
      signal,
      () => {
        if (!child.killed) child.kill(signal);
      },
    ])
  );
  for (const [signal, forward] of forwarders) process.on(signal, forward);
  const cleanup = () => {
    for (const [signal, forward] of forwarders)
      process.removeListener(signal, forward);
  };
  child.once("error", () => {
    cleanup();
    process.stderr.write(
      "Grida's native executable could not start. Reinstall Grida for this platform.\n"
    );
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    cleanup();
    if (signal) {
      // Preserve POSIX termination semantics for shells and supervising tools.
      try {
        process.kill(process.pid, signal);
      } catch {
        process.exitCode = 128 + (constants.signals[signal] ?? 1);
      }
    } else {
      process.exitCode = code ?? 1;
    }
  });
}

// Hosted media uses the SDK's installed package resolver. The native CLI
// verifies the executable independently before it uses this locator.
export async function hostedFxPath(args) {
  const verify = args.length === 1 && args[0] === VERIFY_INSTALLED_FX;
  if (!verify && (!args.includes("ai") || !args.includes("generate"))) return;
  try {
    const module = await import("@grida/fx");
    return module.binary({ env: { GRIDA_FX_BIN: undefined } });
  } catch {
    return undefined;
  }
}

/**
 * `grida fx …`: Grida FX, from the `@grida/fx` version this package pins. FX owns the launch
 * (process group, signals, exit status) and its command line; see the host contract in
 * https://github.com/gridaco/fx/blob/main/spec/distribution.md. Loaded only for `fx`.
 */
export async function launchFx(args) {
  let fx;
  try {
    fx = await import("@grida/fx/cli");
  } catch {
    process.stderr.write(
      "grida fx: Grida FX is not installed with this grida. Reinstall grida.\n"
    );
    process.exitCode = 1;
    return;
  }
  if (fx.HOST_CONTRACT !== 1) {
    process.stderr.write(
      `grida fx: the installed Grida FX speaks host contract ${fx.HOST_CONTRACT}, not 1. Reinstall grida.\n`
    );
    process.exitCode = 1;
    return;
  }
  fx.launch(args, { invoker: "grida" });
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  let version;
  try {
    version = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8")
    ).version;
  } catch {}
  if (version) checkForUpdate(args, { version });
  if (args[0] === "fx") await launchFx(args.slice(1));
  else await launch(args);
}
