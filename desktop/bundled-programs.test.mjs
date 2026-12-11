import fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { binary, version } from "@grida/fx";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import definition from "../extensions/desktop-fx/extension.json" with { type: "json" };
import {
  stageBundledPrograms,
  stageDevBundledPrograms,
} from "./scripts/bundled-programs.mjs";

const supported = Object.hasOwn(
  definition.platformPackages,
  `${process.platform}-${process.arch}`
);
const require = createRequire(import.meta.url);

describe.skipIf(!supported)("Desktop FX staging", () => {
  let root;
  let resources;
  let carrier;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), "grida-dev-fx-"));
    resources = path.join(root, "resources");
    carrier = path.join(resources, definition.resourceDirectory);
    fs.mkdirSync(resources);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function checkout(sdkVersion, builtVersion = sdkVersion) {
    const directory = path.join(root, "checkout");
    const sdk = path.join(directory, "js", "fx");
    const engine = path.join(directory, "target", "debug", definition.command);
    fs.mkdirSync(path.dirname(engine), { recursive: true });
    fs.mkdirSync(path.join(sdk, "dist"), { recursive: true });
    fs.writeFileSync(path.join(directory, "LICENSE"), "local FX license\n");
    fs.writeFileSync(
      path.join(sdk, "package.json"),
      JSON.stringify({
        name: definition.package,
        type: "module",
        version: sdkVersion,
      })
    );
    const entry = path.join(sdk, "dist", "index.js");
    fs.writeFileSync(
      entry,
      `export const version = ${JSON.stringify(builtVersion)};\nexport class HostedCalls {}\n`
    );
    vi.stubEnv("GRIDA_FX_CHECKOUT", directory);
    return { engine, entry };
  }

  const publishedEngine = () => binary({ env: { GRIDA_FX_BIN: undefined } });
  const stageDevelopment = () =>
    stageDevBundledPrograms(resources, process.platform, process.arch);

  it("stages the checkout's SDK, engine and license for development", () => {
    const local = checkout(version);
    fs.copyFileSync(publishedEngine(), local.engine);
    stageDevelopment();

    const stagedSdk = path.join(carrier, definition.sdkDirectory);
    const stagedEngine = path.join(carrier, "bin", definition.command);
    expect(
      fs.readFileSync(stagedEngine).equals(fs.readFileSync(local.engine))
    ).toBe(true);
    expect(
      fs.readFileSync(path.join(stagedSdk, "dist", "index.js"), "utf8")
    ).toBe(fs.readFileSync(local.entry, "utf8"));
    expect(
      fs.readFileSync(path.join(carrier, definition.licenseFile), "utf8")
    ).toBe("local FX license\n");
    expect(
      fs.readFileSync(path.join(carrier, definition.versionFile), "utf8")
    ).toBe(`${version}\n`);
  });

  it("requires an absolute checkout path", () => {
    vi.stubEnv("GRIDA_FX_CHECKOUT", "relative-checkout");
    expect(stageDevelopment).toThrow(/absolute/i);
    expect(fs.existsSync(carrier)).toBe(false);
  });

  it("refuses an explicitly selected checkout with no engine", () => {
    checkout(version);
    expect(stageDevelopment).toThrow(/grida-fx/i);
    expect(fs.existsSync(carrier)).toBe(false);
  });

  it("requires the checkout's engine and SDK to report the same version", () => {
    const local = checkout("999.0.0");
    fs.copyFileSync(publishedEngine(), local.engine);
    expect(stageDevelopment).toThrow(/version/i);
    expect(fs.existsSync(carrier)).toBe(false);
  });

  it("reports when the compiled SDK needs to be rebuilt", () => {
    const local = checkout(version, "999.0.0");
    fs.copyFileSync(publishedEngine(), local.engine);
    expect(stageDevelopment).toThrow(/Rebuild the SDK/);
    expect(fs.existsSync(carrier)).toBe(false);
  });

  it("packages the pinned SDK when a local override is set", () => {
    vi.stubEnv("GRIDA_FX_CHECKOUT", "relative-checkout");
    stageBundledPrograms(resources, process.platform, process.arch);
    const entry = path.join(
      carrier,
      definition.sdkDirectory,
      "dist",
      "index.js"
    );
    expect(fs.readFileSync(entry, "utf8")).toBe(
      fs.readFileSync(require.resolve(definition.package), "utf8")
    );
  });
});
