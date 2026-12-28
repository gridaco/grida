// GRIDA-SEC-004 — stage locked workspace binaries for a local or CI package.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { resolveFilmPackage } from "../film-extension.mjs";
import { resolveBundledProgramSource } from "./bundled-programs.mjs";
import { runForge } from "./forge-cli.mjs";
import { buildNativeAgentArtifacts } from "./native-agent-package.mjs";
import { supportsLocalAgents } from "../src/main/native-chat-launch.mjs";

export function forgeInvocation(command, args) {
  assert(command === "package" || command === "make", "Invalid Forge command");
  assert(
    !args.some(
      (arg) => arg === "--skip-package" || arg.startsWith("--skip-package=")
    ),
    "Desktop installers require a fresh verified package"
  );
  if (args.some((arg) => ["--help", "-h", "--version", "-V"].includes(arg))) {
    return { args: [command, ...args] };
  }
  const { values } = parseArgs({
    args,
    options: {
      arch: { type: "string", short: "a" },
      platform: { type: "string", short: "p" },
    },
    strict: false,
    allowPositionals: true,
  });
  const arch = values.arch ?? process.arch;
  return {
    args: [command, ...(values.arch ? [] : ["--arch", arch]), ...args],
    target: { platform: values.platform ?? process.platform, arch },
  };
}

function buildDesktop(command, args) {
  const invocation = forgeInvocation(command, args);
  if (!invocation.target) return runForge(invocation.args);
  const { platform, arch } = invocation.target;
  // Derive the Main, preload and renderer build from the installer target.
  // Never inherit the development launcher's choice or its staging directory.
  const packageApp = (artifacts) =>
    runForge(invocation.args, {
      GRIDA_DESKTOP_NATIVE_ARTIFACTS: artifacts,
      GRIDA_DESKTOP_LOCAL_AGENTS: supportsLocalAgents(platform, arch)
        ? "packaged"
        : "0",
    });
  resolveBundledProgramSource(platform, arch);
  resolveFilmPackage(platform, arch);
  const override = process.env.GRIDA_DESKTOP_NATIVE_ARTIFACTS;
  if (override) {
    assert(
      path.isAbsolute(override),
      "Native agent artifact root must be absolute"
    );
    return packageApp(override);
  }
  const artifacts = fs.mkdtempSync(
    path.join(os.tmpdir(), "grida-desktop-agent-")
  );
  try {
    buildNativeAgentArtifacts(artifacts, platform, arch);
    packageApp(artifacts);
  } finally {
    fs.rmSync(artifacts, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  buildDesktop(command, args);
}
