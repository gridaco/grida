// GRIDA-SEC-004 — exact native maintenance and history controls for attached chats.
import type {
  NativeChatCommand,
  NativeChatCommandResult,
  NativeChatCompactionAdmission,
} from "@grida/desktop-bridge";
import type { NativeChatSession } from "./native-agent-chat";
import { NativeAgentHistory } from "./native-agent-history";
import { NativeChatRoutes } from "./native-chat-routes";

const { anchor: historyAnchor, basis, identity, object } = NativeAgentHistory;

const COMPACT = "co.grida/session/compact";
const COMPACT_START = "co.grida/session/compact/start";
const HISTORY = "co.grida/session/history";
const FORK = "co.grida/session/fork";
const MAX_RETAINED_FORKS = 16;
const COMPACTION_STATES = [
  "running",
  "suspended",
  "interrupted",
  "installed",
  "stale",
  "failed",
  "stopped",
  "uncertain",
  "no_change",
] as const;
const UNVERIFIED = new Set([
  "native_agent_request_timeout",
  "sqlite_commit_unconfirmed",
  "store_task_interrupted",
  "control_worker_interrupted",
  "compaction_admission_interrupted",
  "compaction_admission_pending",
  "compaction_worker_interrupted",
  "native_agent_disconnected",
  "native_agent_input_failed",
  "native_agent_output_failed",
  "native_agent_diagnostics_failed",
  "native_agent_invalid_frame",
  "native_agent_invalid_response",
  "native_agent_provider_reply_failed",
  "native_chat_command_unverified",
]);

type AttachedForkRequest = {
  sessionId: string;
  requestId: string;
  expectedHistory: NativeAgentHistory.Basis;
  anchor: NativeAgentHistory.Anchor;
};

type CompletedForkTarget = Readonly<{
  cwd: string;
  ownerId: string;
  threadId: string;
  catalogRevision: number;
}>;
type ForkRequest =
  | AttachedForkRequest
  | (CompletedForkTarget & Readonly<{ action: "fork"; requestId: string }>);

export class NativeAgentCommands {
  static readonly compactionStartCapability = COMPACT_START;
  static readonly capabilities = {
    [COMPACT]: 1,
    [COMPACT_START]: 1,
    [HISTORY]: 1,
    [FORK]: 1,
  } as const;
  private readonly forks = new WeakMap<
    NativeChatSession,
    Map<string, ForkRequest>
  >();
  private readonly active = new WeakSet<NativeChatSession>();

  constructor(
    private readonly request: (
      method: string,
      params: unknown
    ) => Promise<unknown>,
    private readonly completedForkTarget?: (
      sessionId: string
    ) => Promise<CompletedForkTarget | null>
  ) {}

  static available(supports: (key: string) => boolean): NativeChatCommand[] {
    const commands: NativeChatCommand[] = [];
    if (supports(COMPACT)) commands.push("compact");
    if (supports(HISTORY) && supports(FORK)) commands.push("fork");
    return commands;
  }

  async run(
    session: NativeChatSession,
    command: NativeChatCommand,
    requestId: string,
    check: () => void
  ): Promise<NativeChatCommandResult> {
    return this.exclusive(session, async () => {
      if (command === "fork") {
        const request = await this.forkRequest(session, requestId);
        check();
        const detached = "action" in request;
        const result = object(
          await this.dispatch(
            detached ? NativeChatRoutes.lifecycleCapability : FORK,
            request
          )
        );
        if (
          detached &&
          (result?.cwd !== request.cwd ||
            result.ownerId !== request.ownerId ||
            result.threadId !== request.threadId ||
            result.requestId !== request.requestId)
        )
          throw new Error("native_chat_command_unverified");
        const id = detached ? result?.forkedThreadId : result?.sessionId;
        if (!identity(id) || id === session.id)
          throw new Error("native_chat_command_unverified");
        return { command, sessionId: id };
      }
      check();
      const result = object(
        await this.dispatch(COMPACT, { sessionId: session.id, requestId })
      );
      const status = COMPACTION_STATES.find(
        (value) => value === result?.status
      );
      const turnId = result?.turnId;
      if (
        !status ||
        (status === "no_change" ? turnId !== null : !identity(turnId))
      )
        throw new Error("native_chat_command_unverified");
      return { command, status, turnId: turnId as string | null };
    });
  }

  startCompaction(
    session: NativeChatSession,
    requestId: string,
    check: () => void
  ): Promise<NativeChatCompactionAdmission> {
    return this.exclusive(session, async () => {
      check();
      const result = object(
        await this.dispatch(COMPACT_START, { sessionId: session.id, requestId })
      );
      if (result?.requestId === requestId) {
        if (result.status === "admitted" && identity(result.turnId))
          return { requestId, status: "admitted", turnId: result.turnId };
        if (result.status === "no_change" && result.turnId === null)
          return { requestId, status: "no_change", turnId: null };
      }
      throw new Error("native_chat_command_unverified");
    });
  }

  private async exclusive<T>(
    session: NativeChatSession,
    run: () => Promise<T>
  ): Promise<T> {
    if (this.active.has(session))
      throw new Error("native_chat_command_in_progress");
    this.active.add(session);
    try {
      return await run();
    } finally {
      this.active.delete(session);
    }
  }

  private async forkRequest(
    session: NativeChatSession,
    requestId: string
  ): Promise<ForkRequest> {
    let retained = this.forks.get(session);
    const previous = retained?.get(requestId);
    if (previous) return previous;
    const target = await this.completedForkTarget?.(session.id);
    const request: ForkRequest = target
      ? Object.freeze({ ...target, action: "fork", requestId })
      : await this.attachedForkRequest(session, requestId);
    if (!retained) this.forks.set(session, (retained = new Map()));
    if (retained.size >= MAX_RETAINED_FORKS) {
      const oldest = retained.keys().next().value;
      if (oldest) retained.delete(oldest);
    }
    retained.set(requestId, request);
    return request;
  }

  private async attachedForkRequest(
    session: NativeChatSession,
    requestId: string
  ): Promise<AttachedForkRequest> {
    const page = object(
      await this.request(`_${HISTORY}`, { sessionId: session.id })
    );
    const expectedHistory = basis(page?.basis);
    if (!page || !expectedHistory)
      throw new Error("native_chat_history_invalid");
    let latest = page.latestAnchor;
    if (!Object.hasOwn(page, "latestAnchor")) {
      if (page.nextOffset !== null)
        throw new Error("native_chat_fork_tail_unavailable");
      if (!Array.isArray(page.messages) || page.messages.length > 128)
        throw new Error("native_chat_history_invalid");
      latest = page.messages.length
        ? object(page.messages.at(-1))?.anchor
        : null;
    }
    if (latest === null) throw new Error("history_anchor_missing");
    const anchor = historyAnchor(latest);
    if (!anchor) throw new Error("native_chat_history_invalid");
    return {
      sessionId: session.id,
      requestId,
      expectedHistory,
      anchor,
    };
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
    try {
      return await this.request(`_${method}`, params);
    } catch (error) {
      if (
        error instanceof Error &&
        (UNVERIFIED.has(error.message) ||
          (method === COMPACT_START &&
            error.message === "native_agent_request_failed"))
      )
        throw new Error("native_chat_command_unverified", { cause: error });
      throw error;
    }
  }
}
