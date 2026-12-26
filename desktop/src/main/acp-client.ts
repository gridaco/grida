import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ClientConnection,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import type {
  AcpAgent,
  AcpModels,
  AcpPermission,
  AcpTool,
} from "../acp-contract";

export type AcpClientEvent =
  | { type: "text"; text: string }
  | { type: "tool"; tool: AcpTool }
  | { type: "permission"; permission: AcpPermission }
  | { type: "permissionClosed"; id: string }
  | { type: "models"; models: AcpModels; effort?: AcpModels; speed?: AcpModels }
  | { type: "disconnected"; message: string };

// Only these provider settings can be changed from Desktop. Categories alone
// cannot identify the operation a peer will perform for a given config ID.
const configIds = {
  codex: { model: "model", effort: "reasoning_effort", speed: "fast-mode" },
  claude: { model: "model", effort: "effort", speed: "fast" },
} as const;
type Picker = keyof (typeof configIds)[AcpAgent];

type Review = {
  options: Set<string>;
  resolve: (response: RequestPermissionResponse) => void;
};

const cancelled = { outcome: { outcome: "cancelled" } } as const;
const session = methods.agent.session;
const disconnected = "The local agent disconnected. Reconnect to continue.";

// Only locally authored explanations may cross into the renderer.
export class ClientError extends Error {}
export class LoginRequired extends ClientError {}

function validId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 512 &&
    value.trim().length > 0 &&
    !/[\p{Cc}]/u.test(value)
  );
}

function picker(
  config: SessionConfigOption[],
  id: string,
  category: "model" | "thought_level" | "speed"
): AcpModels | undefined {
  const matches = config.filter((option) => option?.id === id);
  const option = matches[0];
  if (
    matches.length !== 1 ||
    option.type !== "select" ||
    (option.category !== category &&
      !(category === "model" && option.category == null)) ||
    !validId(option.currentValue) ||
    !Array.isArray(option.options) ||
    option.options.length > 256
  )
    return;

  // Responses, unlike notifications, can arrive without SDK schema validation.
  const choices = new Map<string, string>();
  for (const item of option.options) {
    if (!item || typeof item !== "object") return;
    const group = "group" in item ? item.options : [item];
    if (!Array.isArray(group) || group.length + choices.size > 256) return;
    for (const choice of group) {
      if (
        !validId(choice?.value) ||
        !validId(choice.name) ||
        choice.name.length > 256 ||
        choices.has(choice.value) ||
        (category === "speed" &&
          choice.value !== "on" &&
          choice.value !== "off")
      )
        return;
      choices.set(choice.value, choice.name);
    }
  }
  if (!choices.has(option.currentValue)) return;
  return {
    selected: option.currentValue,
    options: Array.from(choices, ([id, name]) => ({ id, name })),
  };
}

/** A single already-launched agent. Its owner manages process lifetime and workspace access. */
export class AcpClient {
  private readonly connection: ClientConnection;
  private readonly reviews = new Map<string, Review>();
  private readonly tools = new Map<string, AcpTool>();
  private pickers: Partial<Record<Picker, AcpModels>> = {};
  private sessionId?: string;
  private started = false;
  private configuring = false;
  private prompting = false;
  private stopping?: NodeJS.Timeout;
  private closed?: ClientError;
  private outputBytes = 0;
  private messageId?: string;
  private emittedText = false;
  private toolSinceText = false;

  constructor(
    child: ChildProcessWithoutNullStreams,
    private readonly agent: AcpAgent,
    private readonly onEvent: (event: AcpClientEvent) => void
  ) {
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      { maxMessageBytes: 4 * 1024 * 1024 }
    );
    this.connection = client({ name: "grida-desktop" })
      .onNotification(methods.client.session.update, ({ params }) =>
        this.update(params)
      )
      .onRequest(
        methods.client.session.requestPermission,
        ({ params, signal }) => this.permission(params, signal)
      )
      .connect(stream);

    // The SDK bounds each frame. Also bound aggregate incoming bytes while
    // its dispatch queue drains, including ignored tool output and history.
    child.stdout.on("data", (data: Buffer) => {
      this.outputBytes += data.byteLength;
      if (this.outputBytes > 64 * 1024 * 1024) {
        this.disconnect(
          "The local agent exceeded the output limit. Reconnect to continue."
        );
      }
    });
    const lost = () => this.disconnect(disconnected);
    child.once("error", lost);
    child.once("exit", () => {
      // Allow the SDK to drain any final receipt. A descendant holding the
      // pipe open must not keep a dead adapter's session alive.
      const grace = setTimeout(lost, 1_000);
      void this.connection.closed.then(() => clearTimeout(grace));
    });
    child.stdin.on("error", lost);
    child.stdout.on("error", lost);
    child.stderr.on("error", lost);
    child.stderr.resume();
    void this.connection.closed.then(lost);
  }

  async start(cwd: string, resumeId?: string): Promise<string> {
    if (this.started || this.closed)
      throw new ClientError("Start a new connection.");
    this.started = true;
    const timer = setTimeout(
      () => this.disconnect("The local agent timed out during startup."),
      30_000
    );
    try {
      const { protocolVersion, agentCapabilities } =
        await this.connection.agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: {
            name: "grida-desktop",
            title: "Grida Desktop",
            version: "0.0.0",
          },
        });
      if (protocolVersion !== PROTOCOL_VERSION) {
        throw new ClientError(
          "This version of the agent is incompatible. Update the agent and try again."
        );
      }
      let config: SessionConfigOption[] | null | undefined;
      let id: string;
      if (resumeId === undefined) {
        const result = await this.connection.agent.request(session.new, {
          cwd,
          mcpServers: [],
        });
        id = result.sessionId;
        config = result.configOptions;
      } else {
        if (!validId(resumeId) || agentCapabilities?.loadSession !== true) {
          throw new ClientError(
            "This agent cannot reopen the chat. Start a new chat."
          );
        }
        // Do not append the agent's history replay to Grida's retained transcript.
        const result = await this.connection.agent.request(session.load, {
          cwd,
          mcpServers: [],
          sessionId: resumeId,
        });
        id = resumeId;
        config = result.configOptions;
      }
      if (!validId(id))
        throw new ClientError("The agent returned an invalid session ID.");
      if (this.closed) throw this.closed;
      this.sessionId = id;
      this.models(config);
      return id;
    } catch (error) {
      const failure = this.failure(
        error,
        resumeId === undefined
          ? "Could not start the local agent. Check the CLI installation and sign-in."
          : "Could not reopen this agent session. Check sign-in or start a new chat."
      );
      this.dispose();
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  }

  async prompt(text: string): Promise<"completed" | "cancelled"> {
    const sessionId = this.idleSession();
    if (!text.trim() || Buffer.byteLength(text) > 64 * 1024) {
      throw new ClientError("Send a nonempty message of up to 64 KiB.");
    }
    this.prompting = true;
    this.outputBytes = 0;
    this.tools.clear();
    this.messageId = undefined;
    this.emittedText = false;
    this.toolSinceText = false;
    const timer = setTimeout(
      () =>
        this.disconnect("The local agent did not finish within 30 minutes."),
      30 * 60_000
    );
    try {
      const result = await this.connection.agent.request(session.prompt, {
        sessionId,
        prompt: [{ type: "text", text }],
      });
      switch (result.stopReason) {
        case "end_turn":
          return "completed";
        case "cancelled":
          return "cancelled";
        case "max_tokens":
          throw new ClientError("The agent reached its token limit.");
        case "max_turn_requests":
          throw new ClientError("The agent reached its turn limit.");
        case "refusal":
          throw new ClientError("The agent declined this request.");
        default:
          throw new ClientError("The agent did not confirm the outcome.");
      }
    } catch (error) {
      if (
        this.stopping &&
        error instanceof RequestError &&
        error.code === RequestError.requestCancelled().code
      )
        return "cancelled";
      throw this.failure(
        error,
        "The local agent could not finish this request. Check the CLI sign-in and connection."
      );
    } finally {
      clearTimeout(timer);
      clearTimeout(this.stopping);
      this.stopping = undefined;
      this.prompting = false;
      this.cancelReviews();
    }
  }

  async cancel(): Promise<void> {
    if (!this.prompting || !this.sessionId || this.stopping || this.closed)
      return;
    this.stopping = setTimeout(
      () =>
        this.disconnect(
          "The local agent did not confirm Stop. Check the workspace before retrying."
        ),
      5_000
    );
    this.cancelReviews();
    try {
      await this.connection.agent.notify(session.cancel, {
        sessionId: this.sessionId,
      });
    } catch {
      this.disconnect(disconnected);
      throw new ClientError(
        "Could not confirm Stop. Check the workspace before retrying."
      );
    }
  }

  setModel(id: string): Promise<void> {
    return this.changePicker("model", id);
  }

  setEffort(id: string): Promise<void> {
    return this.changePicker("effort", id);
  }

  setSpeed(id: string): Promise<void> {
    return this.changePicker("speed", id);
  }

  private async changePicker(key: Picker, id: string): Promise<void> {
    const sessionId = this.idleSession();
    const current = this.pickers[key];
    if (!current?.options.some((option) => option.id === id)) {
      throw new ClientError(`That ${key} is unavailable.`);
    }
    if (current.selected === id) return;
    this.configuring = true;
    const timer = setTimeout(
      () =>
        this.disconnect(
          `The ${key} change timed out. Reconnect to check the active setting.`
        ),
      15_000
    );
    try {
      const result = await this.connection.agent.request(
        session.setConfigOption,
        {
          sessionId,
          configId: configIds[this.agent][key],
          value: id,
        }
      );
      if (this.closed) throw this.closed;
      this.models(result?.configOptions);
      if (this.pickers[key]?.selected !== id)
        throw new ClientError(`The agent did not confirm the selected ${key}.`);
    } catch (error) {
      throw this.failure(error, `The local agent could not change the ${key}.`);
    } finally {
      this.configuring = false;
      clearTimeout(timer);
    }
  }

  answer(id: string, option: string): void {
    const review = this.reviews.get(id);
    if (!review?.options.has(option))
      throw new ClientError("This permission option is unavailable.");
    review.resolve({ outcome: { outcome: "selected", optionId: option } });
  }

  dispose(): void {
    this.disconnect(disconnected, false);
  }

  private idleSession(): string {
    if (this.closed || !this.sessionId)
      throw new ClientError("Connect to the local agent first.");
    if (this.prompting || this.configuring)
      throw new ClientError("The local agent is busy.");
    return this.sessionId;
  }

  private failure(error: unknown, fallback: string): ClientError {
    if (this.closed) return this.closed;
    if (error instanceof ClientError) return error;
    if (
      error instanceof RequestError &&
      error.code === RequestError.authRequired().code
    ) {
      const login =
        this.agent === "codex" ? "codex login" : "claude auth login";
      return new LoginRequired(
        "Sign in with " + login + " in a terminal, then reconnect."
      );
    }
    return new ClientError(fallback);
  }

  private disconnect(message: string, notify = true): void {
    if (this.closed) return;
    this.closed = new ClientError(message);
    clearTimeout(this.stopping);
    this.cancelReviews();
    this.connection.close(this.closed);
    if (notify && this.sessionId)
      this.onEvent({ type: "disconnected", message });
  }

  private update({ sessionId, update }: SessionNotification): void {
    if (this.closed || sessionId !== this.sessionId) return;
    if (update.sessionUpdate === "config_option_update") {
      this.models(update.configOptions);
      return;
    }
    if (!this.prompting) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content.type === "text" && update.content.text) {
          // A provider may send a progress message and a separate answer.
          // Older adapters omit message IDs, so use tool boundaries there.
          const id = update.messageId ?? undefined;
          const separate =
            this.emittedText &&
            (id && this.messageId ? id !== this.messageId : this.toolSinceText);
          this.onEvent({
            type: "text",
            text: (separate ? "\n\n" : "") + update.content.text,
          });
          this.messageId = id;
          this.toolSinceText = false;
          this.emittedText = true;
        }
        break;
      case "tool_call":
      case "tool_call_update": {
        const id = update.toolCallId;
        if (!validId(id)) return;
        const previous = this.tools.get(id);
        if (!previous && this.tools.size >= 512) return;
        const tool: AcpTool = {
          id,
          title: (
            update.title ??
            previous?.title ??
            update.kind ??
            "Tool"
          ).slice(0, 512),
          status: update.status ?? previous?.status ?? "pending",
        };
        if (!previous) this.toolSinceText = true;
        this.tools.set(id, tool);
        this.onEvent({ type: "tool", tool });
        break;
      }
    }
  }

  private models(options?: SessionConfigOption[] | null): void {
    // Every ACP config snapshot replaces all choices. A model switch can
    // change the effort range or remove fast mode entirely.
    const config =
      Array.isArray(options) && options.length <= 256 ? options : [];
    const ids = configIds[this.agent];
    const model = picker(config, ids.model, "model");
    const effort = picker(config, ids.effort, "thought_level");
    const speed = picker(config, ids.speed, "speed");
    const previous = this.pickers;
    this.pickers = { model, effort, speed };
    if (
      model ||
      effort ||
      speed ||
      previous.model ||
      previous.effort ||
      previous.speed
    ) {
      this.onEvent({
        type: "models",
        models: model ?? { selected: "", options: [] },
        ...(effort && { effort }),
        ...(speed && { speed }),
      });
    }
  }

  private permission(
    request: RequestPermissionRequest,
    signal: AbortSignal
  ): RequestPermissionResponse | Promise<RequestPermissionResponse> {
    if (
      this.closed ||
      signal.aborted ||
      this.stopping ||
      !this.prompting ||
      request.sessionId !== this.sessionId ||
      this.reviews.size >= 16
    )
      return cancelled;
    const id = randomUUID();
    const title =
      request.toolCall.title ||
      this.tools.get(request.toolCall.toolCallId)?.title;
    const options = request.options.map(({ optionId, name, kind }) => ({
      id: optionId,
      label: name,
      kind,
    }));
    const allowed = new Set(options.map((option) => option.id));
    if (
      !options.length ||
      options.length > 16 ||
      allowed.size !== options.length ||
      !title?.trim() ||
      title.length > 4096 ||
      options.some((o) => !validId(o.id) || !o.label || o.label.length > 512)
    )
      return cancelled;
    return new Promise((resolve) => {
      const abort = () => complete(cancelled);
      const complete = (outcome: RequestPermissionResponse) => {
        if (!this.reviews.delete(id)) return;
        signal.removeEventListener("abort", abort);
        resolve(outcome);
        this.onEvent({ type: "permissionClosed", id });
      };
      this.reviews.set(id, { options: allowed, resolve: complete });
      signal.addEventListener("abort", abort, { once: true });
      this.onEvent({ type: "permission", permission: { id, title, options } });
    });
  }

  private cancelReviews(): void {
    for (const review of this.reviews.values()) review.resolve(cancelled);
  }
}
