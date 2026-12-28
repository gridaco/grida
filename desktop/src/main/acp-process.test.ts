import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AcpProcess } from "./acp-process";
import { AcpResources } from "./acp-resources";

// Never invoke a CLI or rely on the developer's installed agents. Every lookup
// has an explicit override or a matching fixture before any system fallbacks.
function fixture() {
  const root = mkdtempSync(
    join(realpathSync(tmpdir()), "grida-acp-discovery-")
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const bundle = join(root, "application");
  const workspace = join(root, "project");
  const bin = join(root, "project tools", "bin");
  mkdirSync(workspace);
  function file(name: string, mode = 0o700) {
    mkdirSync(dirname(name), { recursive: true });
    writeFileSync(name, "inert test fixture", { mode });
    return name;
  }
  const codex = file(join(bin, "codex"));
  const claude = file(join(bin, "claude"));
  const adapter = file(join(bundle, "adapters", "codex.mjs"), 0o600);
  const claudeAdapter = file(join(bundle, "adapters", "claude.mjs"), 0o600);
  const discover = (override = codex) =>
    AcpProcess.discover("codex", bundle, workspace, {
      CODEX_PATH: override,
      PATH: bin,
    });
  return {
    root,
    bundle,
    workspace,
    bin,
    file,
    codex,
    claude,
    adapter,
    claudeAdapter,
    discover,
  };
}

describe.runIf(process.platform === "darwin")("AcpProcess.discover", () => {
  it("binds installed agents and pop-outs to the read-only application payload", () => {
    const p = fixture();
    vi.stubGlobal("process", {
      ...process,
      arch: "arm64",
      resourcesPath: p.bundle,
    });
    vi.stubEnv("HOME", p.root);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });
    const installed = p.file(join(p.root, ".local", "bin", "codex"));
    const preload = p.file(join(p.bundle, "chat-preload.js"), 0o444);
    chmodSync(p.adapter, 0o444);
    chmodSync(p.bundle, 0o555);
    try {
      expect(p.discover(p.claude)?.cli).toBe(installed);
      expect(AcpResources.preload(p.bundle)).toBe(preload);
      expect(
        AcpProcess.discover("codex", p.bundle, dirname(p.adapter))
      ).toBeUndefined();
    } finally {
      chmodSync(p.bundle, 0o755);
    }
    renameSync(preload, join(p.workspace, "preload.js"));
    symlinkSync(join(p.workspace, "preload.js"), preload);
    expect(() => AcpResources.preload(p.bundle)).toThrow(
      "Unsafe local chat preload"
    );
    const linked = join(p.root, "linked");
    symlinkSync(p.bundle, linked);
    expect(
      AcpProcess.discover("codex", linked, p.workspace, { CODEX_PATH: p.codex })
    ).toBeUndefined();
    chmodSync(dirname(p.adapter), 0o772);
    expect(p.discover()).toBeUndefined();
  });

  it("pairs each command with its own bundled adapter and canonicalizes executable links", () => {
    const p = fixture();
    const links = join(p.root, "links");
    mkdirSync(links);
    symlinkSync(p.codex, join(links, "codex"));
    const env = { PATH: ["", "relative", links, p.bin].join(delimiter) };
    expect(AcpProcess.discover("codex", p.bundle, p.workspace, env)).toEqual({
      agent: "codex",
      cli: p.codex,
      adapter: p.adapter,
      identity: expect.any(String),
    });
    expect(AcpProcess.discover("claude", p.bundle, p.workspace, env)).toEqual({
      agent: "claude",
      cli: p.claude,
      adapter: p.claudeAdapter,
      identity: expect.any(String),
    });
  });

  it("honors explicit overrides without silently choosing a different installation", () => {
    const p = fixture();
    const codex = p.file(join(p.root, "other", "codex"));
    const claude = p.file(join(p.root, "other", "claude"));
    const env = {
      PATH: p.bin,
      CODEX_PATH: codex,
      CLAUDE_CODE_EXECUTABLE: claude,
    };
    expect(AcpProcess.discover("codex", p.bundle, p.workspace, env)?.cli).toBe(
      codex
    );
    expect(AcpProcess.discover("claude", p.bundle, p.workspace, env)?.cli).toBe(
      claude
    );
    expect(p.discover("relative/codex")).toBeUndefined();
    expect(p.discover(join(p.root, "missing"))).toBeUndefined();
  });

  it("skips project executables and links into the project even when they precede a real installation", () => {
    const p = fixture();
    const local = p.file(join(p.workspace, "codex"));
    const link = join(p.root, "codex");
    symlinkSync(local, link);
    expect(p.discover(local)).toBeUndefined();
    expect(p.discover(link)).toBeUndefined();
    const env = { PATH: [p.workspace, p.root, p.bin].join(delimiter) };
    expect(AcpProcess.discover("codex", p.bundle, p.workspace, env)?.cli).toBe(
      p.codex
    );
  });

  it("ignores package-manager shims and links to dependency executables", () => {
    const p = fixture();
    const modules = join(p.root, "node_modules");
    const shim = join(modules, ".bin", "codex");
    mkdirSync(dirname(shim), { recursive: true });
    symlinkSync(p.codex, shim);
    const dependency = p.file(join(modules, "package", "codex"));
    const link = join(p.root, "link");
    symlinkSync(dependency, link);
    expect(p.discover(shim)).toBeUndefined();
    expect(p.discover(link)).toBeUndefined();
  });

  it("requires an executable regular CLI and rejects writable-by-others CLIs or adapters", () => {
    const p = fixture();
    expect(p.discover(p.bin)).toBeUndefined();
    chmodSync(p.codex, 0o600);
    expect(p.discover()).toBeUndefined();
    chmodSync(p.codex, 0o720);
    expect(p.discover()).toBeUndefined();
    chmodSync(p.codex, 0o700);
    chmodSync(p.adapter, 0o602);
    expect(p.discover()).toBeUndefined();
  });

  it("does not report an available agent without an adapter inside the bundle", () => {
    const p = fixture();
    const outside = join(p.root, "codex.mjs");
    renameSync(p.adapter, outside);
    expect(p.discover()).toBeUndefined();
    symlinkSync(outside, p.adapter);
    expect(p.discover()).toBeUndefined();
  });

  it("changes the installation identity if either member of the reviewed pair is replaced", () => {
    const p = fixture();
    const initial = p.discover()!.identity;
    expect(p.discover()?.identity).toBe(initial);
    renameSync(p.file(join(p.root, "replacement")), p.codex);
    const updated = p.discover()!.identity;
    expect(updated).not.toBe(initial);
    renameSync(p.file(join(p.root, "new.mjs"), 0o600), p.adapter);
    expect(p.discover()!.identity).not.toBe(updated);
  });
});

it.runIf(process.platform !== "darwin")(
  "does not advertise the Mac-only launch profile on other platforms",
  () => {
    const p = fixture();
    expect(p.discover()).toBeUndefined();
  }
);

describe.runIf(process.platform === "darwin")("local agent launch", () => {
  it.each(["claude", "codex"] as const)(
    "isolates %s previews, then delegates live permissions without inheriting host overrides",
    async (agent) => {
      const p = fixture();
      const ownPath = join(p.root, "personal-bin");
      mkdirSync(ownPath);
      const receipt = join(p.workspace, "report.json");
      p.file(join(p.root, "sibling.txt"));
      const adapter = agent === "codex" ? p.adapter : p.claudeAdapter;
      writeFileSync(
        adapter,
        `
        import fs from "node:fs";
        import path from "node:path";
        import { spawn } from "node:child_process";
        // Like both stock adapters, launch the CLI in our process group.
        const cli = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
        const e = process.env;
        const { PATH, CODEX_PATH, CLAUDE_CODE_EXECUTABLE, INITIAL_AGENT_MODE,
          CODEX_ACP_EXTERNAL_SANDBOX, CLAUDE_CODE_RESTRICTED, GRIDA_TEST_PRIVATE } = e;
        const report = {
          pid: cli.pid,
          paths: PATH.split(path.delimiter),
          sibling: (() => { try { return fs.readFileSync("../sibling.txt","utf8"); } catch { return null; } })(),
          overrides: { INITIAL_AGENT_MODE, CODEX_ACP_EXTERNAL_SANDBOX,
            CLAUDE_CODE_RESTRICTED, GRIDA_TEST_PRIVATE },
          cli: CODEX_PATH || CLAUDE_CODE_EXECUTABLE
        };
        fs.writeFileSync("report.json", JSON.stringify(report));
        process.stdin.resume();
      `
      );
      vi.stubEnv(
        "PATH",
        [p.workspace, ".", ownPath, p.bin, process.env.PATH].join(delimiter)
      );
      vi.stubEnv("CODEX_PATH", p.codex);
      vi.stubEnv("CLAUDE_CODE_EXECUTABLE", p.claude);
      for (const name of [
        "INITIAL_AGENT_MODE",
        "CODEX_ACP_EXTERNAL_SANDBOX",
        "CLAUDE_CODE_RESTRICTED",
        "GRIDA_TEST_PRIVATE",
      ]) {
        vi.stubEnv(name, "host-only");
      }
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const install = AcpProcess.discover(agent, p.bundle, p.workspace)!;
      for (const kind of ["preview", "session"] as const) {
        const owner = AcpProcess.launch(
          install,
          p.bundle,
          p.workspace,
          () => {},
          { kind }
        );
        let pid: number | undefined;
        try {
          const data = await vi.waitFor(
            () => JSON.parse(readFileSync(receipt, "utf8")),
            { timeout: 4000 }
          );
          expect(data.pid).toBeGreaterThan(0);
          pid = data.pid;
          expect(() => process.kill(data.pid, 0)).not.toThrow();
          expect(data.cli).toEqual(p[agent]);
          expect(data.overrides).toEqual({});
          expect(data.sibling).toBe(
            kind === "session" ? "inert test fixture" : null
          );
          expect(data.paths.includes(ownPath)).toBe(kind === "session");
          expect(data.paths).not.toContain(p.workspace);
          expect(data.paths).not.toContain(".");
          rmSync(receipt);
        } finally {
          expect(await owner.close()).toBe(true);
        }
        expect(() => process.kill(pid!, 0)).toThrow(
          expect.objectContaining({ code: "ESRCH" })
        );
      }
    },
    12000
  );
});
