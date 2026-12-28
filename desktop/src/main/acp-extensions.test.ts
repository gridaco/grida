import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AcpExtensions } from "./acp-extensions";
import { AcpProcess } from "./acp-process";
import { AcpResources } from "./acp-resources";
import { NativeDesktopTools } from "./native-desktop-tools";

async function directory() {
  const root = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "acp-extensions-")
  );
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, "project");
  await fs.mkdir(workspace);
  return { root, workspace };
}

async function fixture() {
  const { root, workspace } = await directory();
  const bundle = path.join(root, "application");
  const resources = path.join(bundle, "extensions");
  const fx = path.join(resources, "bundled-programs");
  await fs.mkdir(path.join(fx, "bin"), { recursive: true });
  await fs.mkdir(path.join(resources, "native-agent"));
  await fs.writeFile(
    path.join(resources, "native-agent", "agent-kit-sandbox-helper"),
    "inert helper",
    { mode: 0o700 }
  );
  await fs.writeFile(path.join(fx, "fx-version"), "0.16.0");
  const executable = path.join(fx, "bin", "grida-fx");
  await fs.writeFile(executable, "inert FX", { mode: 0o700 });
  return { root, workspace, bundle, executable };
}

describe.runIf(process.platform === "darwin")("Desktop command grants", () => {
  it("projects installed commands out of the read-only resource root without a development subtree", async () => {
    const { bundle, workspace } = await fixture();
    const resources = path.join(bundle, "extensions");
    const installed = vi
      .spyOn(AcpResources, "installed")
      .mockImplementation((candidate) => candidate === resources);
    onTestFinished(() => {
      installed.mockRestore();
    });
    await fs.chmod(resources, 0o555);
    try {
      const grant = (await AcpExtensions.prepare(resources, workspace))!;
      const { bin } = AcpExtensions.programs(grant, resources, workspace);
      expect(bin.startsWith(resources + path.sep)).toBe(false);
      expect(await fs.readdir(bin)).toEqual(["grida-fx"]);
      expect(await fs.readdir(resources)).toEqual([
        "bundled-programs",
        "native-agent",
      ]);
      grant.close();
    } finally {
      await fs.chmod(resources, 0o755);
    }
  });

  it("presents only qualified, enabled skills through the read-only Desktop tool", async () => {
    const { root, workspace, bundle } = await fixture();
    const grant = (await AcpExtensions.prepare(bundle, workspace))!;
    expect(grant.instructions).toContain("grida-fx");
    expect(grant.unavailable).toEqual(["nothing", "grida-python"]);
    expect(grant.instructions).toContain("No Videos editor");
    const connected = await AcpExtensions.prepare(bundle, workspace, {
      videos: true,
    });
    expect(connected?.instructions).toContain("open in Grida Videos");
    expect(connected?.instructions).not.toContain("No Videos editor");
    expect(grant.tools.map((t) => t.definition.name)).toEqual(["read_skill"]);
    const [tool] = grant.tools;
    expect(tool.definition.annotations).toEqual({ readOnlyHint: true });
    const skill = "desktop-fx/desktop-fx";
    expect(tool.definition.inputSchema.properties).toEqual({
      name: { type: "string", enum: [skill] },
    });
    const read = (args: Record<string, unknown>) =>
      NativeDesktopTools.reply(
        {
          jsonrpc: "2.0",
          id: "read",
          method: "tools/call",
          params: {
            name: "read_skill",
            arguments: args,
            _meta: { "co.grida/definitionRevision": 1 },
          },
        },
        grant.tools
      );
    expect(await read({ name: skill })).toMatchObject({
      result: {
        content: [
          { type: "text", text: expect.stringContaining("grida-fx plan") },
        ],
      },
    });
    for (const args of [
      { name: "desktop-python/desktop-python" },
      { name: "desktop-film/desktop-film" },
      { name: "desktop-fx/generate-media" },
      { name: "../../other" },
      { name: skill, cmd: "ignored" },
    ])
      expect(await read(args)).toMatchObject({ result: { isError: true } });
    const programs = AcpExtensions.programs(grant, bundle, workspace);
    expect(await fs.readdir(programs.bin)).toEqual(["grida-fx"]);
    expect(() => AcpExtensions.programs(grant, bundle, root)).toThrow(
      /Extension grant/
    );
    expect(() =>
      AcpExtensions.programs({ ...grant }, bundle, workspace)
    ).toThrow(/Extension grant/);
    grant.close();
    expect(() => AcpExtensions.programs(grant, bundle, workspace)).toThrow(
      /Extension grant/
    );
    expect(await read({ name: skill })).toMatchObject({
      result: { isError: true },
    });
  });

  it("requires the helper staged with the extensions even if the bundle root has a copy", async () => {
    const { workspace, bundle } = await fixture();
    await fs.rename(
      path.join(bundle, "extensions", "native-agent"),
      path.join(bundle, "native-agent")
    );
    expect(await AcpExtensions.prepare(bundle, workspace)).toBeUndefined();
  });

  it("does not use an absent, overlapping or linked extension source", async () => {
    const { root, workspace, bundle, executable } = await fixture();
    expect(await AcpExtensions.prepare(workspace, bundle)).toBeUndefined();
    expect(await AcpExtensions.prepare(bundle, root)).toBeUndefined();
    await fs.unlink(executable);
    const local = path.join(workspace, "grida-fx");
    await fs.writeFile(local, "workspace executable", { mode: 0o700 });
    await fs.symlink(local, executable);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      warn.mockRestore();
    });
    expect(await AcpExtensions.prepare(bundle, workspace)).toBeUndefined();
  });
});

// Runs only against the staged developer bundle. A fixed probe replaces
// Electron, the adapter, and the CLI. No agent or service is started.
const staged = process.env.GRIDA_DESKTOP_TEST_ACP_RESOURCES;
it.runIf(staged && process.platform === "darwin" && process.arch === "arm64")(
  "runs the packaged tools with the session PATH and no shared store or inherited secrets",
  async () => {
    const { root, workspace } = await directory();
    const bundle = await fs.realpath(staged!);
    const grant = (await AcpExtensions.prepare(bundle, workspace))!;
    expect(grant).toBeDefined();
    const { bin } = AcpExtensions.programs(grant, bundle, workspace);
    expect((await fs.readdir(bin)).sort()).toEqual([
      "grida-fx",
      "grida-python",
      "nothing",
    ]);
    await expect(
      fs.stat(
        path.join(path.dirname(bin), "runtime", "grida-python", "package-store")
      )
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      fs.stat(
        path.join(path.dirname(bin), "runtime", "grida-python", "bin", "uv")
      )
    ).rejects.toMatchObject({ code: "ENOENT" });
    const cli = path.join(root, "codex");
    await fs.writeFile(cli, "inert", { mode: 0o700 });
    vi.stubEnv("CODEX_PATH", cli);
    vi.stubEnv("GRIDA_TEST_PRIVATE", "secret");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const install = AcpProcess.discover("codex", bundle, workspace);
    expect(install).toBeDefined();
    const fixture = new URL("../../scripts/fixtures/python/", import.meta.url);
    await fs.cp(fixture, workspace, { recursive: true });
    const probe = path.join(root, "probe");
    await fs.writeFile(
      probe,
      [
        "#!/bin/sh",
        "exec > receipt 2>&1",
        "trap 'mv receipt finished' EXIT",
        "set -e",
        'test -z "$GRIDA_TEST_PRIVATE"',
        'test "$GRIDA_FX_NETWORK" = off',
        "command -v grida-fx",
        "command -v grida-python",
        "command -v nothing",
        "grida-fx --version",
        "grida-python make_video.py cut",
        "nothing check cut",
        "nothing inspect cut",
        "nothing export cut --out result.mp4",
        "test -s result.mp4",
        "echo verified",
      ].join("\n"),
      { mode: 0o700 }
    );
    const owner = AcpProcess.launch(
      install!,
      bundle,
      workspace,
      () => {},
      { kind: "session", extensions: grant },
      probe
    );
    try {
      await expect
        .poll(
          () =>
            fs.stat(path.join(workspace, "finished")).then(
              () => true,
              () => false
            ),
          { timeout: 25000 }
        )
        .toBe(true);
      const receipt = await fs.readFile(
        path.join(workspace, "finished"),
        "utf8"
      );
      for (const name of ["grida-fx", "grida-python", "nothing"])
        expect(receipt).toContain(path.join(bin, name));
      expect(receipt).toContain("verified");
      const movie = await fs.readFile(path.join(workspace, "result.mp4"));
      expect(movie.toString("ascii", 4, 8)).toBe("ftyp");
      expect(
        await fs.readFile(
          path.join(workspace, "cut", "composition.timeline"),
          "utf8"
        )
      ).toContain("shot-1.nothing");
    } finally {
      await owner.close();
      grant.close();
    }
  },
  45000
);
