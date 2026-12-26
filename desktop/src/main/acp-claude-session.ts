// GRIDA-SEC-004 — Only the signed, restricted CLI may use the active session pipe.
import { spawn, execFile } from "node:child_process";
import { Transform, type Duplex } from "node:stream";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { ClientError } from "./acp-client";

const requirement =
  'anchor apple generic and identifier "com.anthropic.claude-code" and certificate leaf[subject.OU] = "Q6L2SF6YDW"';
const modes = ["default", "acceptEdits", "auto", "plan", "dontAsk"];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const common = [
  "--output-format",
  "stream-json",
  "--verbose",
  "--input-format",
  "stream-json",
  "--permission-prompt-tool=stdio",
  "--disallowedTools=AskUserQuestion",
  "--tools=Read,Glob,Grep,Write,Edit,TodoWrite,EnterPlanMode,ExitPlanMode,ToolSearch",
  "--setting-sources=",
  "--strict-mcp-config",
  "--include-partial-messages",
  "--await-initialize",
  "--replay-user-messages",
];

// Main owns the command, directory, environment and security flags. Recognize
// only the pinned SDK's session identifiers and modes. Never execute a command
// or forward arbitrary arguments received over the adapter pipe.
export function sessionArgs(input: unknown, resume?: string) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const { id, from, at, mode } = input as Record<string, unknown>;
  if (Object.keys(input).some((k) => !["id", "from", "at", "mode"].includes(k)))
    return;
  for (const value of [id, from, at]) {
    if (value !== undefined && (typeof value !== "string" || !uuid.test(value)))
      return;
  }
  if (
    typeof mode !== "string" ||
    !modes.includes(mode) ||
    from !== resume ||
    (!id && !from) ||
    (id && from) ||
    (at && !from)
  )
    return;
  return [
    "--restricted",
    ...common,
    "--permission-mode=" + mode,
    ...(id ? ["--session-id=" + id] : []),
    ...(from ? ["--resume=" + from] : []),
    ...(at ? ["--resume-session-at=" + at] : []),
  ];
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Only Grida's MCP-over-ACP loopback bridge is admitted. In particular the
// SDK must never turn an adapter message into a local stdio server command.
function localMcp(value: unknown) {
  if (value === undefined) return true;
  if (!record(value)) return false;
  return Object.entries(value).every(
    ([name, server]) =>
      name === "grida" &&
      record(server) &&
      server.type === "http" &&
      typeof server.url === "string" &&
      /^http:\/\/127\.0\.0\.1:\d+\//.test(server.url) &&
      Object.keys(server).every((k) => ["type", "url", "headers"].includes(k))
  );
}

function allowedRequest(request: unknown) {
  if (!record(request)) return false;
  switch (request.subtype) {
    case "initialize":
      return (
        Object.keys(request).every((key) =>
          [
            "subtype",
            "hooks",
            "askWhenAutoModeCannotCheck",
            "forwardSubagentText",
            "mcpServers",
          ].includes(key)
        ) && localMcp(request.mcpServers)
      );
    case "set_permission_mode":
      return typeof request.mode === "string" && modes.includes(request.mode);
    case "apply_flag_settings":
      return (
        record(request.settings) &&
        Object.entries(request.settings).every(([key, value]) =>
          key === "effortLevel"
            ? value === null || typeof value === "string"
            : (key === "fastMode" || key === "ultracode") &&
              typeof value === "boolean"
        )
      );
    case "generate_session_title":
      // The adapter titles a branch alongside its first accepted prompt.
      return (
        typeof request.description === "string" &&
        (request.persist === undefined || typeof request.persist === "boolean")
      );
    case "get_settings":
    case "get_context_usage":
    case "get_usage":
    case "set_model":
    case "mcp_status":
    case "interrupt":
    case "stop_task":
      return true;
    default:
      return false;
  }
}

/** The CLI has a richer control interface than the ACP client needs. Reject
 * other commands, environment updates, arbitrary settings and server changes. */
export function sessionInput() {
  let pending = "";
  let initialized = false;
  return new Transform({
    decodeStrings: false,
    transform(chunk, _enc, done) {
      try {
        pending += chunk;
        const frames = pending.split("\n");
        pending = frames.pop()!;
        if (pending.length > 4 * 1024 * 1024) throw Error();
        for (const frame of frames) {
          if (frame.length > 4 * 1024 * 1024) throw Error();
          const message = JSON.parse(frame);
          if (!record(message)) throw Error();
          if (message.type === "control_request") {
            const request = message.request;
            if (!allowedRequest(request) || !record(request)) throw Error();
            if ((request.subtype === "initialize") === initialized)
              throw Error();
            initialized = true;
          } else if (
            !initialized ||
            typeof message.type !== "string" ||
            !["user", "control_response", "keep_alive"].includes(message.type)
          )
            throw Error();
          this.push(JSON.stringify(message) + "\n");
        }
        done();
      } catch {
        done(new Error("Invalid Claude session message."));
      }
    },
  });
}

export namespace ClaudeSession {
  export function verify(cli: string, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      execFile(
        "/usr/bin/codesign",
        ["--verify", "--strict", "-R=" + requirement, cli],
        { env: {}, timeout: 120_000, signal },
        (error) => {
          if (!error) return resolve();
          reject(
            new ClientError(
              error.killed
                ? "Claude signature verification timed out. Try again."
                : "Couldn’t verify the official Claude CLI. Check your installation."
            )
          );
        }
      );
    });
  }

  export function bind(
    pipe: Duplex,
    launch: {
      cli: string;
      root: string;
      scratch: string;
      resumeId?: string;
      current(): boolean;
    }
  ) {
    let pid: number | undefined;
    let stopped = false;
    const signalGroup = (signal: NodeJS.Signals | 0) => {
      if (!pid) return false;
      try {
        process.kill(-pid, signal);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") return true;
        pid = undefined;
        return false;
      }
    };
    const stop = () => pipe.destroy();
    pipe.on("error", stop);
    let header = "";
    const receive = (bytes: Buffer) => {
      if (stopped || header.length + bytes.length > 4096) return stop();
      header += bytes.toString("utf8");
      if (!header.includes("\n")) return;
      pipe.off("data", receive);
      try {
        const args = sessionArgs(JSON.parse(header), launch.resumeId);
        if (!args || !launch.current()) return stop();
        // Only the signed Claude CLI owns the login. Its native restricted
        // mode drops shell tools, local settings, plugins and bypass mode.
        // No adapter environment, user shell, API key or login data crosses.
        const child = spawn(launch.cli, args, {
          cwd: launch.root,
          detached: true,
          stdio: ["pipe", "pipe", "ignore"],
          env: {
            HOME: realpathSync(homedir()),
            USER: process.env.USER,
            LOGNAME: process.env.LOGNAME,
            PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
            LANG: "en_US.UTF-8",
            TMPDIR: launch.scratch + "/",
            CLAUDE_CODE_TMPDIR: launch.scratch,
            DISABLE_AUTOUPDATER: "1",
            CLAUDE_CODE_RESTRICTED: "1",
            CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
            CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",
            CLAUDE_CODE_SDK_READS_SESSION_STATE: "1",
          },
        });
        pid = child.pid;
        child.on("error", stop);
        child.stdin.on("error", stop);
        child.stdout.on("error", stop);
        child.once("close", stop);
        pipe.once("close", () => signalGroup("SIGTERM"));
        pipe.write(Buffer.from([1]));
        const control = sessionInput();
        control.once("error", stop);
        pipe.setEncoding("utf8");
        pipe.pipe(control).pipe(child.stdin);
        child.stdout.pipe(pipe);
      } catch {
        stop();
      }
    };
    pipe.on("data", receive);
    return (signal: NodeJS.Signals | 0) => {
      stopped = true;
      stop();
      return signalGroup(signal);
    };
  }
}
