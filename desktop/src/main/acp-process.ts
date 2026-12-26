// GRIDA-SEC-004 — Bind local launches to verified installations and a project.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Duplex } from "node:stream";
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

/** Development only. The renderer supplies neither commands nor paths. */
export namespace AcpProcess {
  export function discover(
    agent: AcpAgent,
    bundle: string,
    workspace: string,
    env = process.env
  ): AcpInstall | undefined {
    if (process.platform !== "darwin") return;
    if (!Object.hasOwn(agents, agent)) return;
    let root: string;
    let adapter: ReturnType<typeof verified>;
    try {
      root = realpathSync.native(workspace);
      const expected = path.join(
        realpathSync.native(bundle),
        "adapters",
        agent + ".mjs"
      );
      adapter = verified(expected, constants.R_OK);
      // A link to another adapter in this same directory is not this agent.
      if (adapter.file !== expected || inWorkspace(root, adapter.file)) return;
    } catch {
      return;
    }
    const spec = agents[agent];
    const override = env[spec.override];
    const dirs = [
      ...(env.PATH?.split(path.delimiter) ?? []),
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

  // The dev app has no provider service. The selected CLI uses its own
  // configuration, credentials and OS networking. No Grida provider grants,
  // renderer authority or host shell are delegated to the adapter.
  export function launch(
    install: AcpInstall,
    bundle: string,
    workspace: string,
    onEvent: (event: AcpClientEvent) => void,
    executable = process.execPath,
    extensions?: AcpExtensions.Grant,
    session?: { resumeId?: string }
  ) {
    const root = realpathSync.native(workspace);
    const current = discover(install.agent, bundle, root);
    if (!current || current.identity !== install.identity)
      throw new ClientError(
        "The installation changed before the agent started."
      );
    const { agent, cli, adapter } = current;
    const signed =
      agent === "claude" && session
        ? lstatSync(root, { bigint: true })
        : undefined;
    const verification = signed ? new AbortController() : undefined;
    let verifiedSession = false;
    const programs =
      extensions &&
      AcpExtensions.programs(extensions, realpathSync.native(bundle), root);
    const home = realpathSync.native(homedir());
    const state = path.join(home, agents[agent].state);
    const scratch = mkdtempSync(
      path.join(realpathSync(tmpdir()), "grida-acp-")
    );
    const runtime = realpathSync(executable);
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
    // Seatbelt covers the adapter and all descendants, including CLI probes.
    // Live Claude queries use the separately verified restricted session below.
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
    // Only the private, pinned program projection is visible. The agent
    // retains its existing shell, approvals and workspace restrictions.
    const search =
      "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin";
    for (const [index, directory] of (programs?.runtimePaths ?? []).entries()) {
      const key = "PROGRAMS" + index;
      params[key] = directory;
      policy.push(
        '(allow file-read-data file-read* (subpath (param "' + key + '")))',
        '(deny file-write* (subpath (param "' + key + '")))'
      );
    }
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
    const child = spawn(
      "/usr/bin/sandbox-exec",
      [...args, "-p", policy.join("\n"), runtime, adapter],
      {
        stdio: signed
          ? ["pipe", "pipe", "pipe", "pipe"]
          : ["pipe", "pipe", "pipe"],
        cwd: root,
        detached: true,
        env: {
          HOME: home,
          USER: process.env.USER,
          LOGNAME: process.env.LOGNAME,
          PATH: programs ? programs.bin + path.delimiter + search : search,
          ...(programs && { GRIDA_FX_NETWORK: "off" }),
          LANG: "en_US.UTF-8",
          TMPDIR: scratch + "/",
          // The Claude SDK otherwise opens the user's shared /tmp/claude-<uid>.
          ...(agent === "claude" && { CLAUDE_CODE_TMPDIR: scratch }),
          ELECTRON_RUN_AS_NODE: "1",
          [agents[agent].override]: cli,
          DISABLE_AUTOUPDATER: "1",
        },
      }
    );
    const stopClaude = signed
      ? ClaudeSession.bind(child.stdio[3] as Duplex, {
          cli,
          root,
          scratch,
          resumeId: session?.resumeId,
          current: () => {
            if (!verifiedSession) return false;
            const now = lstatSync(root, { bigint: true });
            return (
              now.dev === signed.dev &&
              now.ino === signed.ino &&
              realpathSync.native(root) === root &&
              discover(agent, bundle, root)?.identity === current.identity
            );
          },
        })
      : undefined;
    child.once("exit", () => stopClaude?.("SIGTERM"));
    const client = new AcpClient(
      child as ChildProcessWithoutNullStreams,
      agent,
      onEvent,
      verification
        ? async () => {
            await ClaudeSession.verify(cli, verification.signal);
            verifiedSession = !verification.signal.aborted;
          }
        : undefined
    );
    let closing: Promise<boolean> | undefined;
    const signalAdapter = (name: NodeJS.Signals | 0) => {
      if (!child.pid) return false;
      try {
        process.kill(-child.pid, name);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code !== "ESRCH";
      }
    };
    const signal = (name: NodeJS.Signals | 0) => {
      const live = stopClaude?.(name);
      return signalAdapter(name) || !!live;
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
