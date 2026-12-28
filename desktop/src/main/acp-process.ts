// GRIDA-SEC-004 — Bind local launches to verified installations and a project.
import { spawn } from "node:child_process";
import { ClaudeSession } from "./acp-claude-session";
import {
  accessSync,
  constants,
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { AcpExtensions } from "./acp-extensions";
import { AcpResources } from "./acp-resources";
import type { AcpAgent } from "../acp-contract";
import { AcpClient, ClientError, type AcpClientEvent } from "./acp-client";

const agents = {
  codex: { command: "codex", override: "CODEX_PATH", state: ".codex" },
  claude: {
    command: "claude",
    override: "CLAUDE_CODE_EXECUTABLE",
    state: ".claude",
  },
};

function verified(pathname: string, mode: number) {
  const file = realpathSync.native(pathname);
  const stat = lstatSync(file, { bigint: true });
  if (
    !stat.isFile() ||
    stat.nlink !== 1n ||
    (stat.mode & 0o6022n) !== 0n ||
    (stat.uid !== 0n && Number(stat.uid) !== process.getuid?.())
  )
    throw new Error("Unsafe executable");
  accessSync(file, mode);
  return {
    file,
    identity: [
      file,
      stat.dev,
      stat.ino,
      stat.size,
      stat.mtimeNs,
      stat.ctimeNs,
      stat.mode,
    ].join(":"),
  };
}

// Reject both a launcher in the project and an outside link into it. Finder
// paths can differ in case or Unicode representation on a Mac.
function inWorkspace(root: string, file: string) {
  const relative = path.relative(
    root.normalize().toLowerCase(),
    file.normalize().toLowerCase()
  );
  return relative !== ".." && !relative.startsWith("../");
}

function dependency(file: string) {
  return file.toLowerCase().split(path.sep).includes("node_modules");
}

export type AcpInstall = {
  agent: AcpAgent;
  cli: string;
  adapter: string;
  identity: string;
};

/** The renderer supplies neither commands nor paths. */
export namespace AcpProcess {
  export function discover(
    agent: AcpAgent,
    bundle: string,
    workspace: string,
    env = process.env
  ): AcpInstall | undefined {
    if (process.platform !== "darwin") return;
    if (!Object.hasOwn(agents, agent)) return;
    const installed = AcpResources.installed(bundle);
    let root: string;
    let adapter: ReturnType<typeof verified>;
    try {
      root = realpathSync.native(workspace);
      if (installed) AcpResources.requirePackage(bundle);
      AcpResources.directory(bundle);
      if (inWorkspace(root, bundle) || inWorkspace(bundle, root)) return;
      const directory = AcpResources.directory(path.join(bundle, "adapters"));
      const expected = path.join(directory, agent + ".mjs");
      adapter = verified(expected, constants.R_OK);
      // A link to another adapter in this same directory is not this agent.
      if (adapter.file !== expected || inWorkspace(root, adapter.file)) return;
    } catch {
      return;
    }
    const spec = agents[agent];
    // Development fixtures may pin a CLI. An installed app finds the CLI in
    // known installation locations even when launched from a project shell.
    const override = installed ? undefined : env[spec.override];
    const dirs = [
      ...(installed ? [] : (env.PATH?.split(path.delimiter) ?? [])),
      ...[".local/bin", "Library/pnpm", ".volta/bin", ".npm-global/bin"].map(
        (dir) => path.join(homedir(), dir)
      ),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
    ];
    const candidates = override
      ? [override]
      : [...new Set(dirs.filter((dir) => path.isAbsolute(dir)))].map((dir) =>
          path.join(dir, spec.command)
        );
    for (const candidate of candidates) {
      if (
        !path.isAbsolute(candidate) ||
        dependency(candidate) ||
        inWorkspace(workspace, candidate) ||
        inWorkspace(root, candidate)
      )
        continue;
      try {
        const directory = realpathSync.native(path.dirname(candidate));
        if (inWorkspace(root, directory) || dependency(directory)) continue;
        const cli = verified(candidate, constants.X_OK);
        if (inWorkspace(root, cli.file) || dependency(cli.file)) continue;
        return {
          agent,
          cli: cli.file,
          adapter: adapter.file,
          identity: cli.identity + "|" + adapter.identity,
        };
      } catch {
        /* Not an installed pair. Continue looking in trusted locations. */
      }
    }
  }

  // Automatic options discovery can start a CLI before the first send.
  // Keep this short-lived process tree separate from a real agent session.
  function previewArgs(
    { agent, cli, adapter }: AcpInstall,
    root: string,
    runtime: string,
    scratch: string
  ) {
    const home = realpathSync.native(homedir());
    const state = path.join(home, agents[agent].state);
    const app = runtime.includes(".app/Contents/")
      ? runtime.slice(0, runtime.lastIndexOf(".app/Contents/") + 4)
      : runtime;
    const params: Record<string, string> = {
      ROOT: root,
      STATE: state,
      TEMP: scratch,
      CLI: cli,
      APP: app,
      ADAPTER: adapter,
      CONFIG: state + ".json",
    };
    const policy = [
      "(version 1)",
      "(allow default)",
      "(deny file-write*)",
      '(deny file-read-data (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp") (subpath "/private/var/folders"))',
      '(allow file-read-data file-read* (subpath (param "APP")) (literal (param "ADAPTER")) (literal (param "CLI")))',
      '(allow file-read-data file-read* file-write* (subpath (param "TEMP")) (subpath (param "STATE")) (literal "/dev/null") (literal "/dev/tty"))',
      ...(agent === "claude"
        ? [
            '(allow file-read-data file-read* file-write* (literal (param "CONFIG")))',
          ]
        : []),
      '(allow file-read-data file-read* (subpath (param "ROOT")))',
      '(allow file-write* (require-all (subpath (param "ROOT")) (require-not (literal (param "ROOT")))))',
      '(deny file-write* (subpath (param "APP")) (literal (param "ADAPTER")) (literal (param "CLI")))',
    ];
    // Keep session and sign-in writes available, but protect installed agent
    // extensions, other worktrees and the selected project's own metadata.
    const readOnly = [
      ...["worktrees", "skills", "plugins", "agents", "commands", "hooks"].map(
        (name) => path.join(state, name)
      ),
      ...[
        ".git",
        ".agents",
        ".grida",
        ".codex",
        ".claude",
        ".aws",
        ".ssh",
        ".mcp.json",
      ].map((name) => path.join(root, name)),
    ];
    for (const [index, target] of readOnly.entries()) {
      const key = "PROTECTED" + index;
      params[key] = target;
      policy.push(`(deny file-write* (subpath (param "${key}")))`);
    }
    policy.push('(deny file-write-unlink (literal (param "STATE")))');
    const args = Object.entries(params).flatMap(([key, value]) => [
      "-D",
      key + "=" + value,
    ]);
    return [...args, "-p", policy.join("\n"), runtime, adapter];
  }

  const systemPath =
    "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin";

  // Preserve installed tool locations but never search the project, pnpm's
  // dependency shims, or a relative directory for a command.
  function sessionPath(root: string, bin?: string) {
    const paths = new Set<string>();
    if (bin) paths.add(bin);
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      if (!path.isAbsolute(dir) || dependency(dir) || inWorkspace(root, dir))
        continue;
      try {
        const resolved = realpathSync.native(dir);
        if (!dependency(resolved) && !inWorkspace(root, resolved))
          paths.add(dir);
      } catch {
        // Ignore stale login PATH entries.
      }
    }
    for (const dir of systemPath.split(path.delimiter)) paths.add(dir);
    return [...paths].join(path.delimiter);
  }

  export function launch(
    install: AcpInstall,
    bundle: string,
    workspace: string,
    onEvent: (event: AcpClientEvent) => void,
    options:
      | { kind: "preview" }
      | { kind: "session"; extensions?: AcpExtensions.Grant },
    executable = process.execPath
  ) {
    const root = realpathSync.native(workspace);
    const { agent } = install;
    const current = discover(agent, bundle, root);
    if (!current || current.identity !== install.identity)
      throw new ClientError(
        "The installation changed before the agent started."
      );
    const { cli, adapter } = current;
    const live = options.kind === "session";
    const signed =
      live && agent === "claude"
        ? lstatSync(root, { bigint: true })
        : undefined;
    const verification = signed ? new AbortController() : undefined;
    const programs =
      live && options.extensions
        ? AcpExtensions.programs(
            options.extensions,
            realpathSync.native(bundle),
            root
          )
        : undefined;
    const runtime = realpathSync.native(executable);
    const home = realpathSync.native(homedir());
    const scratch = mkdtempSync(
      path.join(realpathSync(tmpdir()), "grida-acp-")
    );
    // The stock adapter launches the installed CLI with its own policy.
    // No host account grants, inherited credentials or permission overrides.
    const child = spawn(
      live ? runtime : "/usr/bin/sandbox-exec",
      live ? [adapter] : previewArgs(current, root, runtime, scratch),
      {
        stdio: "pipe",
        cwd: root,
        detached: true,
        env: {
          HOME: home,
          USER: process.env.USER,
          LOGNAME: process.env.LOGNAME,
          ...(live && { SHELL: process.env.SHELL }),
          PATH: live ? sessionPath(root, programs?.bin) : systemPath,
          ...(programs && { GRIDA_FX_NETWORK: "off" }),
          LANG: process.env.LANG,
          TMPDIR: scratch + "/",
          ...(agent === "claude" && { CLAUDE_CODE_TMPDIR: scratch }),
          ELECTRON_RUN_AS_NODE: "1",
          [agents[agent].override]: cli,
          DISABLE_AUTOUPDATER: "1",
        },
      }
    );
    const client = new AcpClient(
      child,
      agent,
      onEvent,
      signed && verification
        ? async () => {
            await ClaudeSession.verify(cli, verification.signal);
            const now = lstatSync(root, { bigint: true });
            if (
              now.dev !== signed.dev ||
              now.ino !== signed.ino ||
              realpathSync.native(root) !== root ||
              discover(agent, bundle, root)?.identity !== current.identity
            ) {
              throw new ClientError(
                "The project or Claude installation changed during startup."
              );
            }
          }
        : undefined
    );
    let closing: Promise<boolean> | undefined;
    const signal = (name: NodeJS.Signals | 0) => {
      if (!child.pid) return false;
      try {
        process.kill(-child.pid, name);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code !== "ESRCH";
      }
    };
    async function drain() {
      verification?.abort();
      client.dispose();
      child.stdin.destroy();
      signal("SIGTERM");
      for (let i = 0; i < 40 && signal(0); i++) {
        if (i === 15) signal("SIGKILL");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (signal(0)) return false;
      try {
        rmSync(scratch, { recursive: true, force: true });
      } catch {
        return false;
      }
      return true;
    }
    return { client, close: () => (closing ??= drain()) };
  }
}
