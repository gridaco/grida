// GRIDA-SEC-004 / GRIDA-SEC-014 — lend one Main-owned connection to an admitted shell.
import { isAbsolute } from "node:path";
import { spawn } from "node:child_process";
import type { Socket } from "node:net";
import type { FxCommandHooks, FxCommandScope } from "./fx-chat-command";
import type { NativeImageRoutes } from "./native-image-routes";

const ID = /^[A-Za-z0-9_.:@/-]{1,256}$/;
const CAPABILITY = "co.grida/fx/command-host";
const MAX_COMMANDS = 32;

type Lease = { abort: AbortController; close?: () => Promise<void> };

export class NativeFxCommandHost {
  static readonly capability = CAPABILITY;
  static readonly authoredImageCapability = "co.grida/fx/authored-image-turn";
  static readonly checkAuthoredImageTurn =
    "_co.grida/fx/check-authored-image-turn";
  static readonly open = "_co.grida/fx/open-command";
  static readonly close = "_co.grida/fx/close-command";
  static readonly recover = "_co.grida/fx/recover-command";
  private readonly leases = new Map<string, Lease>();
  private readonly pending = new Map<number | string, AbortController>();

  constructor(
    private readonly routes: Pick<
      NativeImageRoutes,
      "openCommand" | "recoverCommand"
    >,
    private readonly executable: string,
    private readonly workerPid: number,
    private readonly hooks: (
      scope: FxCommandScope,
      signal: AbortSignal
    ) => FxCommandHooks,
    private readonly checkAuthored?: (scope: FxCommandScope) => Promise<boolean>
  ) {}

  get authoredImageEnabled() {
    return !!this.checkAuthored;
  }

  async request(id: number | string, method: string, params: unknown) {
    const input = params as Partial<FxCommandScope> & {
      socketPath?: string;
      token?: string;
      action?: string;
      operationId?: string;
      authored?: unknown;
      imageCall?: unknown;
      imageWorkflow?: unknown;
    };
    const scope = commandScope(input);
    if (!scope || this.pending.has(id) || this.pending.size >= MAX_COMMANDS)
      throw unavailable();
    const abort = new AbortController();
    this.pending.set(id, abort);
    try {
      const hooks = this.hooks(scope, abort.signal);
      if (method === NativeFxCommandHost.recover) {
        if (
          (input.action !== "status" && input.action !== "collect") ||
          (input.operationId !== undefined &&
            (input.action !== "status" ||
              typeof input.operationId !== "string" ||
              !/^[a-f0-9]{32}$/.test(input.operationId)))
        )
          throw unavailable();
        const activity = await this.routes.recoverCommand(
          scope,
          input.action,
          hooks,
          abort.signal,
          input.operationId
        );
        const operations = activity
          .filter(
            ({ id }) =>
              input.operationId === undefined || id === input.operationId
          )
          .map(({ id, kind, status, placement, outputs }) => ({
            id,
            kind,
            status,
            placement,
            outputs: outputs?.map(({ name, path, mediaType }) => ({
              name,
              path,
              mediaType,
            })),
          }));
        // The native host reads larger collections by their existing operation IDs.
        if (
          operations.length > 1 &&
          Buffer.byteLength(JSON.stringify(operations)) > 64 * 1024
        )
          return {
            operations: [],
            operationIds: operations.map(({ id }) => id),
          };
        return { operations };
      }
      if (
        method !== NativeFxCommandHost.open ||
        typeof input.socketPath !== "string" ||
        typeof input.token !== "string" ||
        !isAbsolute(input.socketPath) ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(input.token) ||
        Buffer.byteLength(input.socketPath) > 107
      )
        throw unavailable();
      const key = commandKey(scope)!;
      if (this.leases.has(key) || this.leases.size >= MAX_COMMANDS)
        throw unavailable();
      const lease: Lease = { abort };
      this.leases.set(key, lease);
      try {
        const authored = this.authoredImageEnabled && input.authored === true;
        const session = await this.routes.openCommand(
          scope,
          authored
            ? {
                ...hooks,
                checkAuthoredImageTurn: async () =>
                  !abort.signal.aborted &&
                  (await this.checkAuthored!(scope).catch(() => false)) &&
                  !abort.signal.aborted,
              }
            : hooks,
          abort.signal,
          authored,
          authored && input.imageCall === true,
          authored && input.imageWorkflow === true
        );
        if (!session) throw unavailable();
        lease.close = () => session.close();
        // The command lease owns the launcher's socket until the shell exits.
        // Closing it at handoff can disconnect an overlapping broker before acceptance.
        abort.signal.throwIfAborted();
        await handoff(
          this.executable,
          session.connection.socket,
          {
            workerPid: this.workerPid,
            socketPath: input.socketPath,
            token: input.token,
          },
          abort.signal
        );
        abort.signal.throwIfAborted();
        return { attached: true };
      } catch (error) {
        if (this.leases.get(key) === lease) this.leases.delete(key);
        abort.abort();
        await lease.close?.();
        throw error;
      }
    } finally {
      this.pending.delete(id);
    }
  }

  closeCommand(params: unknown) {
    const key = commandKey(params);
    if (!key) return;
    const lease = this.leases.get(key);
    this.leases.delete(key);
    if (lease) {
      lease.abort.abort();
      void lease.close?.().catch(() => {});
    }
  }

  cancel(id: number | string) {
    this.pending.get(id)?.abort();
  }

  close() {
    for (const abort of this.pending.values()) abort.abort();
    for (const lease of this.leases.values()) {
      lease.abort.abort();
      void lease.close?.().catch(() => {});
    }
    this.leases.clear();
  }
}

function commandScope(value: unknown): FxCommandScope | undefined {
  if (!value || typeof value !== "object") return;
  const { sessionId, turnId, callId, toolCallId, imageBinding } =
    value as Record<string, unknown>;
  if (
    typeof sessionId !== "string" ||
    !ID.test(sessionId) ||
    typeof turnId !== "string" ||
    !ID.test(turnId) ||
    typeof callId !== "string" ||
    !ID.test(callId) ||
    typeof toolCallId !== "string" ||
    !ID.test(toolCallId) ||
    typeof imageBinding !== "string" ||
    !/^[0-9a-f]{64}$/.test(imageBinding)
  )
    return;
  return { sessionId, turnId, callId, toolCallId, imageBinding };
}
function commandKey(value: unknown) {
  if (!value || typeof value !== "object") return;
  const { sessionId, turnId, callId } = value as Record<string, unknown>;
  if (
    typeof sessionId === "string" &&
    ID.test(sessionId) &&
    typeof turnId === "string" &&
    ID.test(turnId) &&
    typeof callId === "string" &&
    ID.test(callId)
  )
    return JSON.stringify([sessionId, turnId, callId]);
}
function unavailable() {
  return new Error("native_fx_command_unavailable");
}

/** Node can inherit a socket at spawn. The trusted helper transfers it to its authenticated native worker. */
async function handoff(
  executable: string,
  socket: Socket,
  destination: { workerPid: number; socketPath: string; token: string },
  signal: AbortSignal
) {
  const child = spawn(executable, ["fx-broker-handoff"], {
    env: {},
    stdio: ["pipe", socket, "ignore"],
    signal,
    timeout: 5000,
    killSignal: "SIGKILL",
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 ? resolve() : reject(unavailable())
    );
    child.stdin!.once("error", reject);
    child.stdin!.end(JSON.stringify(destination));
  });
}
