import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { AcpProcess } from "./acp-process";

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
