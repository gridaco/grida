import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { devDependencies } from "./package.json";
import lock from "./scripts/python.lock.json";
import {
  stageBundledPython,
  verifyBundledPython,
} from "./scripts/bundled-python.mjs";

const { fixtureBinary } = (await import(
  new URL("../scripts/cli-release/native-fixture.mjs", import.meta.url).href
)) as { fixtureBinary(platform: { os: string; cpu: string }): Buffer };

describe("Managed Python distribution", () => {
  let resources: string;
  let root: string;
  beforeEach(() => {
    resources = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-python-"));
    root = path.join(resources, "managed-python");
  });
  afterEach(() => fs.rmSync(resources, { recursive: true, force: true }));

  it("tracks the same Film and FX releases on each supported target", () => {
    expect(lock.versions.libnothing).toBe(devDependencies.libnothing);
    expect(lock.versions.grida).toBe(devDependencies["@grida/fx"]);
    expect(lock.libnothing.url).toContain(
      `/libnothing-${devDependencies.libnothing}-py3-none-any.whl`
    );
    expect(Object.keys(lock.targets).sort()).toEqual([
      "darwin-arm64",
      "darwin-x64",
      "linux-arm64",
      "linux-x64",
    ]);
    for (const target of Object.values(lock.targets)) {
      expect(target.python.url).toContain(
        `/cpython-${lock.versions.python}%2B`
      );
      expect(target.python.url).toMatch(/-install_only_stripped\.tar\.gz$/);
      expect(target.uv.url).toContain(`/uv-${lock.uv}-py3-none-`);
      expect(target.grida.url).toContain(
        `/grida-${lock.versions.grida}-py3-none-`
      );
      expect(target.pillow.url).toContain(
        `/pillow-${lock.versions.pillow}-cp315-cp315-`
      );
      for (const { url, sha256 } of [
        lock.libnothing,
        lock.notices,
        ...Object.values(target),
      ]) {
        expect(new URL(url).protocol).toBe("https:");
        expect(sha256).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });

  it("skips Windows and refuses any accidental Python payload there", async () => {
    await stageBundledPython(resources, "win32", "x64");
    expect(await verifyBundledPython(resources, "win32", "x64")).toBe(false);
    fs.mkdirSync(root);
    await expect(
      verifyBundledPython(resources, "win32", "x64")
    ).rejects.toThrow(/Unexpected bundled Python/);
  });
  it("rejects unsupported architectures before downloading anything", async () => {
    await expect(
      stageBundledPython(resources, "linux", "ia32")
    ).rejects.toThrow(/Unsupported Python target/);
    expect(fs.readdirSync(resources)).toEqual([]);
  });

  // A foreign executable exercises the package verifier without network access or
  // executing a test image. Native imports are exercised by the Forge build.
  describe.skipIf(process.platform === "win32")("staged inventory", () => {
    const platform = "linux";
    const arch = process.arch === "arm64" ? "x64" : "arm64";
    const interpreter = "bin/python3.15";
    const installer = "bin/uv";
    const library = "lib/python315.zip";
    const verify = () => verifyBundledPython(resources, platform, arch);

    function stage(cpu: string = arch, uvCpu: string = arch) {
      const files = [
        [interpreter, fixtureBinary({ os: platform, cpu })],
        [installer, fixtureBinary({ os: platform, cpu: uvCpu })],
        [library, Buffer.from("test library")],
      ] as const;
      const manifest = {
        version: lock.versions.python,
        platform,
        arch,
        files: files.map(([name, bytes]) => {
          const file = path.join(root, name);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, bytes, {
            mode: name === library ? 0o644 : 0o755,
          });
          return {
            path: name,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          };
        }),
      };
      const command = path.join(root, "grida-python");
      fs.copyFileSync(
        new URL("./scripts/grida-python", import.meta.url),
        command
      );
      fs.chmodSync(command, 0o755);
      fs.writeFileSync(
        path.join(root, "inventory.json"),
        JSON.stringify(manifest)
      );
    }

    it("detects modified libraries before importing them", async () => {
      stage();
      expect(await verify()).toBe(true);
      fs.appendFileSync(path.join(root, library), "modified");
      await expect(verify()).rejects.toThrow(/Python resource changed/);
    });
    it("rejects a wrong-architecture interpreter even with a matching digest", async () => {
      stage(process.arch);
      await expect(verify()).rejects.toThrow(/architecture/);
    });
    it("rejects a wrong-architecture uv even with a matching digest", async () => {
      stage(arch, process.arch);
      await expect(verify()).rejects.toThrow(/architecture/);
    });
    it("refuses a modified installer before executing it", async () => {
      stage();
      fs.appendFileSync(path.join(root, installer), "modified");
      await expect(verify()).rejects.toThrow(/Python resource changed/);
    });
    it("rejects unexpected startup files", async () => {
      stage();
      fs.writeFileSync(path.join(root, "lib/extra.pth"), "");
      await expect(verify()).rejects.toThrow(
        /Unexpected Python inventory size/
      );
    });
    it("rejects links even to a matching file", async () => {
      stage();
      const replacement = path.join(resources, "sibling");
      const file = path.join(root, library);
      fs.renameSync(file, replacement);
      fs.symlinkSync(replacement, file);
      await expect(verify()).rejects.toThrow(/Unsafe Python resource/);
    });
  });
});
