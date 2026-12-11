import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FxExtension } from "./fx-extension";

describe.skipIf(process.platform === "win32")("Desktop FX SDK loading", () => {
  let root: string;
  let program: { path: string; version: string };
  let entry: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "grida-fx-sdk-"));
    const sdk = path.join(root, "fx-sdk");
    const dist = path.join(sdk, "dist");
    await fs.mkdir(dist, { recursive: true });
    await fs.writeFile(path.join(sdk, "package.json"), '{"type":"module"}');
    entry = path.join(dist, "index.js");
    program = { path: path.join(root, "bin", "grida-fx"), version: "1.2.3" };
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("loads the hosted calls, direct calls and command broker from the staged SDK", async () => {
    await fs.writeFile(
      entry,
      `
      export const version = '${program.version}';
      export class HostedCalls {}
      export class Fx { listen() {} }
      export const adapter = () => {};
    `
    );
    const sdk = await FxExtension.sdk(program);
    expect(sdk.HostedCalls.name).toBe("HostedCalls");
    expect(sdk.Fx.name).toBe("Fx");
    expect(sdk.adapter).toBeTypeOf("function");
  });

  it("rejects an SDK with no command broker", async () => {
    await fs.writeFile(
      entry,
      `
      export const version = '${program.version}';
      export class HostedCalls {}
      export class Fx {}
      export const adapter = () => {};
    `
    );
    await expect(FxExtension.sdk(program)).rejects.toThrow(
      "bundled_fx_sdk_invalid"
    );
  });

  it("rejects a different SDK and executable version", async () => {
    await fs.writeFile(entry, "export const version = '1.2.2';");
    await expect(FxExtension.sdk(program)).rejects.toThrow(
      "bundled_fx_sdk_version_invalid"
    );
  });
});
