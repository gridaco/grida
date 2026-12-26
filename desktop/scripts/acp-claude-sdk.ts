// GRIDA-SEC-004 — Only the live query is attached to the verified session.
// This module runs in the sandboxed Claude adapter. Only persistent SDK
// queries get a session pipe. All discovery and other CLI requests still
// run inside the adapter's project profile.
import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import { PassThrough } from "node:stream";
import {
  query as sdkQuery,
  type SpawnedProcess,
  type SpawnOptions,
  type Options,
} from "@anthropic-ai/claude-agent-sdk";
export * from "@anthropic-ai/claude-agent-sdk";

// One private descriptor per active chat. A fork is confirmed with the
// adapter's non-persistent probe and gets its own connection when activated.
class SessionProcess extends EventEmitter implements SpawnedProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  private readonly channel: Socket;

  constructor({ signal }: SpawnOptions, options: Options) {
    super();

    const channel = new Socket({
      fd: 3,
      readable: true,
      writable: true,
      allowHalfOpen: true,
    });
    this.channel = channel;
    const abort = () => this.kill();
    signal.addEventListener("abort", abort, { once: true });
    channel.on("error", () => channel.destroy());
    channel.once("close", () => {
      signal.removeEventListener("abort", abort);
      this.stdin.destroy();
      this.stdout.end();
      this.exitCode = this.killed ? 0 : 1;
      this.emit("exit", this.exitCode, null);
    });
    channel.once("data", (first: Buffer) => {
      if (first[0] !== 1) return this.kill();
      if (first.length > 1) this.stdout.write(first.subarray(1));
      channel.pipe(this.stdout);
      this.stdin.pipe(channel);
    });
    channel.once("end", () => channel.destroy());
    channel.write(
      JSON.stringify({
        id: options.sessionId,
        from: options.resume,
        at: options.resumeSessionAt,
        mode: options.permissionMode ?? "default",
      }) + "\n"
    );
    if (signal.aborted) this.kill();
  }

  kill() {
    this.killed = true;
    this.channel.destroy();
    return true;
  }
}

let claimed = false;
export function query(input: Parameters<typeof sdkQuery>[0]) {
  const { options } = input;
  if (options?.persistSession === false) return sdkQuery(input);
  if (claimed) throw new Error("The Claude session pipe is already in use.");
  claimed = true;
  return sdkQuery({
    ...input,
    options: {
      ...options,
      settingSources: [],
      settings: undefined,
      strictMcpConfig: true,
      allowDangerouslySkipPermissions: false,
      spawnClaudeCodeProcess: (params) =>
        new SessionProcess(params, options ?? {}),
    },
  });
}
