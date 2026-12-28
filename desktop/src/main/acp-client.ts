import {
  client,
  CursorAnchor,
  McpOverAcpProvider,
  AvailableCommand,
  ContentBlock,
  StateUpdate,
  type CursorUpdate,
  type McpServer,
  SessionUpdate,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  RequestPermissionSubject,
  type ClientConnection,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  SessionConfigOption,
  type UpdateSessionNotification,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { Readable, Writable } from "node:stream";
import { AcpAccessMode, AcpSettings } from "../acp-contract";
import type {
  AccountQuota,
  AcpAgent,
  AcpModels,
  AcpPermission,
  AcpTool,
} from "../acp-contract";

import { AcpQuestions, type QuestionEvent } from "./acp-questions";
import { AcpChildActivity } from "./acp-child-activity";
import { AcpToolReport } from "./acp-tool-report";
import { ToolReport } from "../../../editor/lib/agent-chat/tool-report";
import { AcpTurnEvents, type TurnEvent } from "./acp-turn-events";
import { AcpReplyText, type ReplyTextUpdate } from "./acp-reply-text";
import { AcpQuota } from "./acp-quota";
import { AcpMcp, type AcpMcpTools, type ToolRegistration } from "./acp-mcp";
export type { AcpMcpTools } from "./acp-mcp";

export type AcpClientEvent =
  | TurnEvent
  | { type: "suggestions"; suggestions: string[] }
  | QuestionEvent
  | ReplyTextUpdate
  | { type: "tool"; tool: AcpTool }
  | { type: "permission"; permission: AcpPermission }
  | { type: "permissionClosed"; id: string }
  | { type: "planStarted" }
  | ({ type: "models"; models: AcpModels } & AcpSettings.Snapshot)
  | { type: "quota"; quota: AccountQuota }
  | { type: "usage"; used: number; size: number }
  | { type: "usageCleared" }
  | { type: "title"; title: string | null }
  | { type: "commands"; commands: Command[] }
  | { type: "forkPoints"; points: ForkPoint[] }
  | { type: "rewindPoints"; points: ForkPoint[] }
  | { type: "disconnected"; message: string };

// Every adapter must name an exact config ID or explicitly decline the setting.
// Home's toggles must be wired to the same agent that accepts their values.
type ConfigIds<K extends AcpSettings.Key> =
  K extends keyof typeof AcpSettings.toggles
    ? {
        [A in AcpAgent]: A extends (typeof AcpSettings.toggles)[K]["agent"]
          ? string
          : null;
      }
    : Record<AcpAgent, string | null>;

const configOptions = {
  model: { category: "model", codex: "model", claude: "model" },
  effort: {
    category: "thought_level",
    codex: "reasoning_effort",
    claude: "effort",
  },
  speed: { category: "speed", codex: "fast-mode", claude: "fast" },
  ultracode: { category: "model_config", codex: null, claude: "ultracode" },
  // Codex collaboration is independent of the agent's permission mode.
  plan: {
    category: "collaboration_mode",
    codex: "collaboration_mode",
    claude: null,
  },
  mode: { category: "mode", codex: "mode", claude: "mode" },
} as const satisfies {
  [K in AcpSettings.Key]: { category: string } & ConfigIds<K>;
};

type Review = {
  options: Set<string>;
  resolve: (response: RequestPermissionResponse) => void;
};

const cancelled = { outcome: { outcome: "cancelled" } } as const;
const session = methods.agent.session;
const disconnected = "The local agent disconnected. Reconnect to continue.";

// Only locally authored explanations may cross into the renderer.
export class ClientError extends Error {}
/** A v2 refusal before insertion. Replaying this text as retained history
 * would prevent a future match with the agent's conversation. */
export class PromptRejected extends ClientError {
  constructor(
    message: string,
    readonly cancelled = false
  ) {
    super(message);
  }
}
export class LoginRequired extends PromptRejected {}
export class AgentBusy extends PromptRejected {}
export class RewindUnconfirmed extends ClientError {}

/** A peer receipt is distinct from a transport failure. Only locally
 * authored explanations can be persisted with a declined or limited turn. */
export type AcpPromptReceipt = "completed" | "cancelled" | { failed: string };

function validatePromptText(text: string) {
  // Main caps the user draft at 64 KiB separately from the editor context.
  if (!text.trim() || Buffer.byteLength(text) > 96 * 1024) {
    throw new ClientError(
      "The message and its editor context must fit in 96 KiB."
    );
  }
}

function validId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 512 &&
    value.trim().length > 0 &&
    !/[\p{Cc}]/u.test(value)
  );
}

type ToolUpdate = Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }>;
type ToolLocations = NonNullable<AcpTool["locations"]>;
type ToolState = {
  tool: AcpTool;
  locations: ToolLocations;
  diff?: { locations: ToolLocations; detail?: string };
  // Specific consent text stays in Main for the current turn only.
  reviewTitle?: string;
  wireName?: string;
};

const toolTitles: Record<NonNullable<AcpTool["kind"]>, string> = {
  read: "Read file",
  edit: "Edit file",
  delete: "Delete file",
  move: "Move file",
  search: "Search",
  execute: "Run command",
  think: "Thinking",
  fetch: "Fetch",
  switch_mode: "Switch mode",
  other: "Tool",
};

const staticTitles = new Set([
  ...Object.values(toolTitles),
  "Read",
  "Edit",
  "Write",
  "Write file",
  "Create file",
  "List files",
  "Bash",
  "Grep",
  "Glob",
  "WebFetch",
  "WebSearch",
  "Web search",
  "Apply patch",
]);

// Display paths are lexical workspace-relative labels, never file references.
// Exclude hidden/configuration files, URLs, traversal and credential-like names.
function displayPath(path: string) {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    path.length <= 256 &&
    path
      .split("/")
      .every((part) =>
        /^[\p{L}\p{N}_@()[\]+-][\p{L}\p{N}\p{M}_@()[\]+. -]*$/u.test(part)
      ) &&
    !/(?:credentials?|secret|password|passwd|token|bearer|(?:api|private)[-_]?key|id_(?:rsa|ecdsa|ed25519)|\.(?:pem|key|p12|pfx)\b)/i.test(
      path
    ) &&
    !/(?:\bsk-|gh[pousr]_|github_pat_|(?:AKIA|ASIA)[A-Z0-9]{16}|[a-z0-9]{40})/i.test(
      path
    )
  );
}

function locationLabels(
  cwd: string,
  entries: { path: string; line?: number | null }[]
) {
  const result: ToolLocations = [];
  if (!posix.isAbsolute(cwd)) return result;
  for (const { path, line } of entries.slice(0, 64)) {
    if (!path || path.length > 4096 || path.split("/").includes("..")) continue;
    const relative = posix.relative(cwd, posix.resolve(cwd, path));
    if (!displayPath(relative)) continue;
    const numbered = line != null && Number.isSafeInteger(line) && line > 0;
    if (
      !result.some(
        (entry) =>
          entry.path === relative &&
          entry.line === (numbered ? line : undefined)
      )
    )
      result.push({ path: relative, ...(numbered && { line }) });
    if (result.length === 8) break;
  }
  return result;
}

function gridaToolName(mcp: AcpMcp | undefined, name?: string | null) {
  if (!mcp || !name || name.length > 150) return;
  const match = /^(?:mcp\.grida\.|mcp__grida__)(\w+)$/.exec(name);
  return match && mcp.hasTool(match[1]) ? name : undefined;
}

/** An omitted field retains its value. A null collection withdraws it. */
function toolState(
  cwd: string,
  update: ToolUpdate,
  previous: ToolState | undefined,
  mcp?: AcpMcp,
  terminal?: AcpToolReport.Terminal
): ToolState {
  const kind =
    update.kind === undefined
      ? previous?.tool.kind
      : update.kind && Object.hasOwn(toolTitles, update.kind)
        ? (update.kind as AcpTool["kind"])
        : undefined;
  const locations =
    update.locations === undefined
      ? (previous?.locations ?? [])
      : locationLabels(cwd, update.locations ?? []);
  const diff =
    update.content === undefined
      ? previous?.diff
      : AcpToolReport.diffSummary(cwd, update.content ?? []);
  const visible = [...locations];
  for (const location of diff?.locations ?? []) {
    if (visible.length === 8) break;
    if (!visible.some((entry) => entry.path === location.path))
      visible.push(location);
  }
  // Some peers put a full command, search query or URL in the title. Keep
  // only known labels and names corresponding to locally advertised tools.
  const reviewTitle =
    update.title === undefined
      ? previous?.reviewTitle
      : (update.title ?? undefined);
  const wireName =
    update.name === undefined
      ? previous?.wireName
      : validId(update.name) && update.name.length <= 256
        ? update.name
        : undefined;
  let title = toolTitles[kind ?? "other"];
  if (reviewTitle && staticTitles.has(reviewTitle)) title = reviewTitle;

  const report = AcpToolReport.read(
    cwd,
    { ...update, name: wireName, kind },
    previous?.tool.report,
    terminal
  );
  const name =
    gridaToolName(mcp, wireName) ??
    (report?.kind === "mcp" && report.server === "grida"
      ? gridaToolName(mcp, "mcp.grida." + report.name)
      : undefined);
  const tool: AcpTool = {
    ...(report && { report }),
    id: previous?.tool.id ?? randomUUID(),
    title: name ?? gridaToolName(mcp, reviewTitle) ?? title,
    status:
      update.status === "completed"
        ? "completed"
        : update.status === "cancelled" || update.status === "failed"
          ? "failed"
          : update.status === "in_progress" || update.status === "paused"
            ? "in_progress"
            : update.status === "pending"
              ? "pending"
              : (previous?.tool.status ?? "pending"),
    ...(kind && { kind }),
    ...(visible.length && { locations: visible }),
    ...(diff?.detail && { detail: diff.detail }),
  };
  return {
    tool,
    locations,
    diff,
    wireName,
    reviewTitle:
      reviewTitle && reviewTitle.length <= 4096 ? reviewTitle : undefined,
  };
}

/** Validate the retained projection, including chats predating tool detail. */
export function validTool(tool: AcpTool) {
  return (
    !!tool &&
    validId(tool.id) &&
    (tool.report === undefined || ToolReport.valid(tool.report)) &&
    typeof tool.title === "string" &&
    tool.title.length <= 512 &&
    ["pending", "in_progress", "completed", "failed"].includes(tool.status) &&
    (tool.kind === undefined ||
      (typeof tool.kind === "string" &&
        Object.hasOwn(toolTitles, tool.kind))) &&
    (tool.detail === undefined ||
      (typeof tool.detail === "string" &&
        /^(?:\d{1,2} diffs · )?\d{1,8} → \d{1,8} lines?$/.test(tool.detail))) &&
    (tool.locations === undefined ||
      (Array.isArray(tool.locations) &&
        tool.locations.length <= 8 &&
        tool.locations.every(
          (location) =>
            !!location &&
            displayPath(location.path) &&
            Object.keys(location).every(
              (key) => key === "path" || key === "line"
            ) &&
            (location.line === undefined ||
              (Number.isSafeInteger(location.line) && location.line > 0))
        ))) &&
    Object.keys(tool).every((key) =>
      [
        "id",
        "title",
        "status",
        "textOffset",
        "report",
        "kind",
        "locations",
        "detail",
      ].includes(key)
    )
  );
}

function picker(
  config: SessionConfigOption[],
  id: string,
  key: AcpSettings.Key
): AcpModels | undefined {
  const { category } = configOptions[key];
  const toggle = AcpSettings.isToggle(key)
    ? AcpSettings.toggles[key]
    : key === "speed"
      ? { on: "on", off: "off" }
      : undefined;
  const matches = config.filter((option) => option?.configId === id);
  const option = matches[0];
  if (
    matches.length !== 1 ||
    !SessionConfigOption.isSelect(option) ||
    (option.category !== category &&
      !(category === "model" && option.category == null)) ||
    !validId(option.currentValue) ||
    !Array.isArray(option.options) ||
    option.options.length > 256
  )
    return;

  // Responses, unlike notifications, can arrive without SDK schema validation.
  const choices = new Map<string, AcpModels["options"][number]>();
  let target: string | undefined;
  for (const item of option.options) {
    if (!item || typeof item !== "object") return;
    const group = "groupId" in item ? item.options : [item];
    if (!Array.isArray(group) || group.length + choices.size > 256) return;
    for (const choice of group) {
      if (
        !validId(choice?.value) ||
        !validId(choice.name) ||
        choice.name.length > 256 ||
        choices.has(choice.value) ||
        (toggle && choice.value !== toggle.on && choice.value !== toggle.off)
      )
        return;
      const row = { id: choice.value, name: choice.name };
      if (category === "model" && choice.value === "default") {
        // A peer can describe its dynamic default with another option's exact
        // name. Never infer a model from prose, version prefixes or ordering.
        if (validId(choice.description)) target = choice.description;
        row.name =
          choice.name.replace(/\s*\(recommended\)$/i, "").trim() || "Default";
      }
      if (category === "mode" && choice.description != null) {
        if (!validId(choice.description)) return;
        choices.set(row.id, { ...row, description: choice.description });
      } else choices.set(row.id, row);
    }
  }
  if (!choices.has(option.currentValue)) return;
  const options = [...choices.values()];
  const matchesTarget = target
    ? options.filter(
        ({ id, name }) => id !== "default" && (id === target || name === target)
      )
    : [];
  return {
    selected: option.currentValue,
    ...(matchesTarget.length === 1 && {
      resolvedDefaultId: matchesTarget[0].id,
    }),
    options,
  };
}

// The agents assign different permissions to their mode IDs. Never infer
// authority from a display name or let one adapter select the other's modes.
function permissionMode(agent: AcpAgent, options?: AcpModels) {
  const valid = (id: string) => AcpAccessMode.kind(agent, id) !== undefined;
  // Keep an active Plan or read-only restriction even when an adapter
  // advertises new choices we don't know how to select safely.
  if (!options || !valid(options.selected)) return;
  return { ...options, options: options.options.filter(({ id }) => valid(id)) };
}

// A restored turn is a valid fork anchor only when every block matches.
export function frameDigest(data: string) {
  return createHash("sha256").update(data).digest("hex");
}

type UserTurn = { id: string; text: string; frameDigest?: string };
type ForkPoint = { before: string; cursorId: string };
type Command = { name: string; description: string; hint?: string };

function mcpServers(registration?: ToolRegistration): McpServer[] {
  return registration ? [registration.declaration] : [];
}

function advertised(value: unknown): boolean {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

// Both bundled adapters use an internal error for a retryable refusal.
// Only this session-scoped response guarantees they left history intact.
// Other internal errors can occur after a provider has already cut history.
function refusedRewind(error: RequestError, sessionId: string) {
  const data = error.data;
  return (
    error.code === -32603 &&
    !!data &&
    typeof data === "object" &&
    "sessionId" in data &&
    data.sessionId === sessionId &&
    error.message.startsWith(
      `Internal error: Session ${sessionId} was not rewound: `
    )
  );
}

function commands(available: AvailableCommand[]): Command[] {
  if (!Array.isArray(available)) return [];
  const result = new Map<string, Command>();
  for (const command of available.slice(0, 256)) {
    if (
      typeof command?.name !== "string" ||
      typeof command.description !== "string"
    )
      continue;
    const { name, description } = command;
    const input = AvailableCommand.isCommand(command)
      ? command.input
      : undefined;
    if (!/^\$?[\w.-][\w.:-]{0,127}$/.test(name) || result.has(name)) continue;
    const hint =
      typeof input?.hint === "string"
        ? input.hint
            .slice(0, 128)
            .replace(/[\s\p{Cc}]+/gu, " ")
            .trim()
        : undefined;
    result.set(name, {
      name,
      description: description
        .slice(0, 512)
        .replace(/[\s\p{Cc}]+/gu, " ")
        .trim(),
      ...(hint && { hint }),
    });
  }
  return [...result.values()];
}

/** Bind live cursor anchors to the adapter's prompt receipt. On resume
 * rebuild that binding only from a complete, matching replay. Opaque peer
 * cursor IDs never leave Main. An end cursor is not a prompt boundary. */
class SessionCursors {
  private readonly entries = new Map<
    string,
    { messageId: string; fork: boolean; rewind: boolean }
  >();
  private readonly ids = new Map<string, string>();
  private replay?: {
    turns: readonly UserTurn[];
    progress: Map<
      string,
      { expected: UserTurn; offset: number; frameDigest?: string }
    >;
  };
  private complete = false;

  constructor(turns?: readonly UserTurn[]) {
    if (
      turns?.length &&
      turns.length <= 1024 &&
      new Set(turns.map((t) => t.id)).size === turns.length
    ) {
      this.replay = { turns, progress: new Map() };
    }
  }

  bind(messageId: string, localId?: string) {
    if (!validId(messageId) || !validId(localId) || this.ids.size >= 1024)
      return false;
    if (this.ids.has(messageId)) {
      if (this.ids.get(messageId) === localId) return false;
      this.ids.set(messageId, "");
    } else this.ids.set(messageId, localId);
    return true;
  }

  /** V2 sends an upsert or chunks for each retained user message. A later
   * snapshot replaces those chunks. Check the final value of every message,
   * including earlier IDs which were patched out of order. */
  private read(messageId: string, blocks: ContentBlock[], replace = false) {
    const replay = this.replay;
    if (!replay) return;
    let state = replay.progress.get(messageId);
    if (!state) {
      const expected = replay.turns[replay.progress.size];
      if (!expected || !this.bind(messageId, expected.id)) {
        this.replay = undefined;
        return;
      }
      state = { expected, offset: 0 };
      replay.progress.set(messageId, state);
    }
    if (replace) {
      state.offset = 0;
      state.frameDigest = undefined;
    }
    const { expected } = state;
    for (const content of blocks) {
      if (state.offset < 0) break;
      if (
        ContentBlock.isImage(content) &&
        expected.frameDigest &&
        !state.frameDigest &&
        content.mimeType === "image/jpeg" &&
        frameDigest(content.data) === expected.frameDigest
      ) {
        state.frameDigest = expected.frameDigest;
      } else if (
        ContentBlock.isText(content) &&
        expected.text.startsWith(content.text, state.offset)
      ) {
        state.offset += content.text.length;
      } else state.offset = -1;
    }
  }

  loaded() {
    if (
      !this.complete ||
      !this.replay ||
      this.ids.size !== this.replay.turns.length ||
      [...this.replay.progress.values()].some(
        ({ expected, offset, frameDigest }) =>
          expected.text.length !== offset ||
          expected.frameDigest !== frameDigest
      )
    ) {
      this.ids.clear();
      this.entries.clear();
      this.replay = undefined;
      return false;
    }
    this.replay = undefined;
    return true;
  }

  observe(update: SessionUpdate): boolean {
    if (SessionUpdate.isCursorUpdate(update)) return this.upsert(update);
    if (!this.replay || this.complete) return false;
    if (SessionUpdate.isReplayComplete(update)) this.complete = true;
    else if (SessionUpdate.isUserMessageChunk(update))
      this.read(update.messageId, [update.content]);
    else if (SessionUpdate.isUserMessage(update))
      this.read(
        update.messageId,
        update.content ?? [],
        update.content !== undefined
      );
    return false;
  }

  private upsert({ cursorId, anchor, capabilities }: CursorUpdate) {
    if (!validId(cursorId)) return false;
    const previous = this.entries.get(cursorId);
    const messageId =
      anchor &&
      CursorAnchor.isUserMessage(anchor) &&
      anchor.position === "before"
        ? anchor.messageId
        : undefined;
    if (previous && anchor && previous.messageId !== messageId) {
      // A changed anchor is ambiguous, even if re-advertised later.
      previous.messageId = "";
      return true;
    }
    if (!previous && (!validId(messageId) || this.entries.size >= 1024))
      return false;
    if (previous && capabilities === undefined) return false;
    const entry = {
      messageId: previous?.messageId ?? messageId!,
      fork: advertised(capabilities?.fork),
      rewind: advertised(capabilities?.rewind),
    };
    this.entries.set(cursorId, entry);
    return !!this.ids.get(entry.messageId);
  }

  hasAnchor(messageId: string) {
    return [...this.entries.values()].some(
      (entry) => entry.messageId === messageId
    );
  }

  points(kind: "fork" | "rewind"): ForkPoint[] {
    const points: ForkPoint[] = [];
    for (const [cursorId, entry] of this.entries) {
      const before = this.ids.get(entry.messageId);
      if (before && entry[kind]) points.push({ before, cursorId });
    }
    return points;
  }

  allows(id: string, kind: "fork" | "rewind") {
    const entry = this.entries.get(id);
    return !!entry?.[kind] && !!this.ids.get(entry.messageId);
  }

  cut(cursorId: string) {
    const target = this.entries.get(cursorId)?.messageId;
    // If the adapter moved the anchor during rewind, discard all bindings.
    let remove = !target || !this.ids.has(target);
    for (const id of this.ids.keys()) {
      if (id === target) remove = true;
      if (remove) this.ids.delete(id);
    }
    for (const [id, entry] of this.entries)
      if (!this.ids.has(entry.messageId)) this.entries.delete(id);
  }
}

/** One submitted turn may span more than one foreground cycle. A v2
 * correction can be inserted immediately or held until the next cycle.
 * If idle wins the race with its receipt, only an earlier matching echo
 * proves that the cycle which just ended included that correction. */
class ForegroundTurn {
  readonly done = Promise.withResolvers<AcpPromptReceipt | ClientError>();
  messageId?: string;
  echoed = false;
  running = false;
  correction?: {
    echo?: string;
    idle?: { outcome: AcpPromptReceipt | ClientError; echo?: string };
  };

  constructor(readonly userId?: string) {}

  observe(id: string) {
    this.echoed = true;
    if (this.correction && id !== this.messageId && validId(id))
      this.correction.echo ??= id;
  }

  start() {
    this.running = true;
    if (this.correction) this.correction.idle = undefined;
  }

  idle(outcome: AcpPromptReceipt | ClientError) {
    if (!this.running) return;
    this.running = false;
    if (this.correction)
      this.correction.idle = { outcome, echo: this.correction.echo };
    else this.done.resolve(outcome);
  }

  finishCorrection(insertedId?: string) {
    const idle = this.correction?.idle;
    this.correction = undefined;
    if (idle && (!insertedId || idle.echo === insertedId))
      this.done.resolve(idle.outcome);
  }
}

/** A single already-launched agent. Its owner manages process lifetime and workspace access. */
export class AcpClient {
  private readonly connection: ClientConnection;
  private readonly mcpProvider = new McpOverAcpProvider();
  private mcp?: AcpMcp;
  private readonly reviews = new Map<string, Review>();
  private readonly childActivity = new AcpChildActivity();
  private readonly turnEvents = new AcpTurnEvents();
  private readonly tools = new Map<string, ToolState>();
  private pickers: AcpSettings.Snapshot = {};
  private context: { used?: number; size?: number } = {};
  private quotaSupported = false;
  get supportsSteering(): boolean {
    return !!this.sessionId && !this.closed;
  }
  private acceptsImages = false;
  get supportsImages() {
    return this.acceptsImages;
  }
  private quotaRequest?: Promise<void>;
  private sessionId?: string;
  private loadingId?: string;
  private workspaceRoot?: string;
  private cursors?: SessionCursors;
  private forkSupported = false;
  private rewinding?: { cursorId: string; confirmed: boolean };
  private started = false;
  private configuring = false;
  private readonly questions = new AcpQuestions();
  private activePrompt?: ForegroundTurn;
  private externalWork = false;
  private stopping?: NodeJS.Timeout;
  private closed?: ClientError;
  private outputBytes = 0;
  private reply = new AcpReplyText();

  constructor(
    child: ChildProcessWithoutNullStreams,
    private readonly agent: AcpAgent,
    private readonly onEvent: (event: AcpClientEvent) => void,
    private readonly beforeSession?: () => Promise<void>
  ) {
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      { maxMessageBytes: 20 * 1024 * 1024 }
    );
    this.connection = client({ name: "grida-desktop" })
      .onNotification(methods.client.quota.statusUpdate, ({ params }) => {
        if (!this.closed && this.quotaSupported)
          this.onEvent({ type: "quota", quota: AcpQuota.snapshot(params) });
      })
      .onNotification(methods.client.session.update, ({ params }) =>
        this.update(params)
      )
      .onRequest(
        methods.client.session.requestPermission,
        ({ params, signal }) => this.permission(params, signal)
      )
      .onRequest(methods.client.elicitation.create, ({ params, signal }) => {
        if (
          this.closed ||
          this.stopping ||
          !this.activePrompt ||
          !this.sessionId ||
          !("sessionId" in params) ||
          typeof params.sessionId !== "string"
        )
          return { action: "cancel" as const };
        const owner = this.childActivity.owner(params.sessionId);
        if (params.sessionId !== this.sessionId && !owner)
          return { action: "cancel" as const };
        return this.questions.ask(
          this.agent,
          params,
          signal,
          this.onEvent,
          owner
        );
      })
      .onRequest(methods.client.mcp.message, this.mcpProvider.handleRequest)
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

  private async initialize() {
    const { protocolVersion, capabilities: agentCapabilities } =
      await this.connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          session: { rewind: {}, promptSuggestions: {} },
          elicitation: { form: {} },
        },
        info: {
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
    this.quotaSupported = advertised(agentCapabilities?.quota);
    this.acceptsImages = advertised(agentCapabilities?.session?.prompt?.image);
    return agentCapabilities;
  }

  /** One connection-wide snapshot, independent of model and turn requests.
   * Replies and notifications each replace the entire preceding snapshot. */
  refreshQuota() {
    if (!this.quotaSupported || this.closed) return;
    return (this.quotaRequest ??= this.readQuota().finally(() => {
      this.quotaRequest = undefined;
    }));
  }

  get supportsQuota() {
    return this.quotaSupported;
  }

  get pendingQuota() {
    return this.quotaRequest;
  }

  private async readQuota() {
    try {
      const result = await this.connection.agent.request(
        methods.agent.quota.status,
        {},
        {
          cancellationSignal: AbortSignal.timeout(7_000),
          stopWaitingOnCancel: true,
        }
      );
      if (!this.closed)
        this.onEvent({ type: "quota", quota: AcpQuota.snapshot(result) });
    } catch {
      // An optional quota read can fail independently of a perfectly usable
      // chat. Do not forward account errors, request a login or block Send.
    }
  }

  /** A one-shot options request never opens a session or registers tools. */
  async preview(cwd: string, sessionId?: string) {
    if (this.started || this.closed)
      throw new ClientError("Start a new connection.");
    this.started = true;
    const timer = setTimeout(
      () => this.disconnect("Model discovery timed out."),
      15000
    );
    try {
      const agent = await this.initialize();
      void this.refreshQuota();
      if (!advertised(agent?.session?.options)) return;
      if (sessionId !== undefined && !validId(sessionId)) return;
      const result = await this.connection.agent.request(session.options, {
        cwd,
        ...(sessionId !== undefined && { sessionId }),
      });
      if (this.closed) throw this.closed;
      return this.choices(result?.configOptions);
    } finally {
      clearTimeout(timer);
    }
  }

  async start(
    cwd: string,
    resumeId?: string,
    userTurns?: readonly UserTurn[],
    tools?: AcpMcpTools
  ): Promise<string> {
    if (this.started || this.closed)
      throw new ClientError("Start a new connection.");
    this.started = true;
    // Verify the local executable before starting the protocol stopwatch.
    // No session or prompt can be requested while verification is pending.
    if (this.beforeSession) {
      await this.beforeSession();
      if (this.closed) throw this.closed;
    }
    const timer = setTimeout(
      () => this.disconnect("The local agent timed out during startup."),
      30_000
    );
    try {
      const agentCapabilities = await this.initialize();
      this.forkSupported = advertised(agentCapabilities?.session?.fork);
      this.cursors = new SessionCursors(
        resumeId === undefined ? undefined : userTurns
      );
      if (
        tools?.tools.length &&
        advertised(agentCapabilities?.session?.mcp?.acp)
      ) {
        this.mcp = new AcpMcp(
          this.agent,
          this.mcpProvider,
          this.connection.agent,
          tools
        );
        await this.mcp.open();
      }
      let config: SessionConfigOption[] | null | undefined;
      let available: AvailableCommand[] | null | undefined;
      let id: string;
      if (resumeId === undefined) {
        const result = await this.connection.agent.request(session.new, {
          cwd,
          mcpServers: mcpServers(this.mcp?.source),
        });
        id = result.sessionId;
        config = result.configOptions;
        available = result.availableCommands;
      } else {
        if (!validId(resumeId)) {
          throw new ClientError(
            "This agent cannot reopen the chat. Start a new chat."
          );
        }
        this.loadingId = resumeId;
        // Do not append the agent's history replay to Grida's retained transcript.
        const result = await this.connection.agent.request(session.resume, {
          replayFrom: { type: "start" },
          cwd,
          mcpServers: mcpServers(this.mcp?.source),
          sessionId: resumeId,
        });
        id = resumeId;
        config = result.configOptions;
        available = result.availableCommands;
      }
      if (!validId(id))
        throw new ClientError("The agent returned an invalid session ID.");
      if (this.closed) throw this.closed;
      this.sessionId = id;
      this.workspaceRoot = cwd;
      this.mcp?.attach(id);
      if (resumeId !== undefined) {
        // A full-session fork would silently include unseen provider turns
        // if its replay diverged from the transcript copied by Main.
        if (!this.cursors.loaded() && userTurns?.length)
          this.forkSupported = false;
        this.publishPoints();
      }
      if (available?.length)
        this.onEvent({ type: "commands", commands: commands(available) });
      this.models(config);
      // Some agents can only retrieve account usage through a live session.
      void this.refreshQuota();
      return id;
    } catch (error) {
      const failure = this.failure(
        error,
        resumeId === undefined
          ? "Could not start the local agent. Check the CLI installation and sign-in."
          : "Could not reopen this agent session. Check sign-in or start a new chat."
      );
      this.cursors = undefined;
      this.dispose();
      throw failure;
    } finally {
      this.loadingId = undefined;
      clearTimeout(timer);
    }
  }

  get hasMcpTools(): boolean {
    return (
      !!this.mcp?.source &&
      (this.agent !== "claude" || this.mcp.listed) &&
      !!this.sessionId &&
      !this.closed
    );
  }

  get canFork(): boolean {
    return this.forkSupported && !!this.sessionId && !this.closed;
  }

  /** Ask the peer to copy the session. Keep this connection bound to the
   * source until its owner commits the new chat and retires the connection. */
  async fork(cursorId?: string): Promise<string> {
    const sessionId = this.idleSession();
    const cwd = this.workspaceRoot;
    if (!cwd || !this.cursors || !this.forkSupported)
      throw new ClientError("This agent does not support branching.");
    if (cursorId !== undefined && !this.cursors.allows(cursorId, "fork"))
      throw new ClientError("This branch point is unavailable.");
    this.configuring = true;
    const timer = setTimeout(
      () =>
        this.disconnect(
          "Branching timed out. Check the agent before trying again."
        ),
      30_000
    );
    let discovery: ToolRegistration | undefined;
    try {
      discovery = await this.mcp?.fork();
      if (this.closed) throw this.closed;
      const fork = await this.connection.agent.request(session.fork, {
        // Claude already copied the transcript. Its temporary query only
        // confirms the new ID and must not start a second writer.
        ...(this.agent === "claude" && {
          _meta: { claudeCode: { options: { persistSession: false } } },
        }),
        sessionId,
        cwd,
        mcpServers: mcpServers(discovery),
        ...(cursorId !== undefined && { cursorId }),
      });
      if (this.closed) throw this.closed;
      if (!validId(fork?.sessionId) || fork.sessionId === sessionId)
        throw new ClientError("The agent did not confirm a new branch.");
      return fork.sessionId;
    } catch (error) {
      throw this.failure(error, "The local agent could not branch this chat.");
    } finally {
      void discovery?.dispose();
      clearTimeout(timer);
      this.configuring = false;
    }
  }

  private publishPoints() {
    if (!this.cursors) return;
    this.onEvent({
      type: "forkPoints",
      points: this.forkSupported ? this.cursors.points("fork") : [],
    });
    this.onEvent({
      type: "rewindPoints",
      points: this.cursors.points("rewind"),
    });
  }

  /** Rewind changes persisted provider history. Only a matching update and
   * successful response authorize sending the replacement. Never retry a
   * lost response against a possibly different history. */
  async rewind(cursorId: string): Promise<void> {
    const sessionId = this.idleSession();
    const cursors = this.cursors;
    if (!cursors?.allows(cursorId, "rewind"))
      throw new ClientError("This message can no longer be edited.");
    const pending = { cursorId, confirmed: false };
    this.rewinding = pending;
    this.configuring = true;
    const uncertain =
      "The agent could not confirm the edit. Check the chat before continuing.";
    const timer = setTimeout(() => this.disconnect(uncertain), 30000);
    try {
      await this.connection.agent.request(session.rewind, {
        sessionId,
        cursorId,
      });
      if (this.closed || !pending.confirmed)
        throw new RewindUnconfirmed(uncertain);
      cursors.cut(cursorId);
      this.context = {};
      this.childActivity.reset();
      this.publishPoints();
    } catch (error) {
      if (!this.closed && !pending.confirmed && error instanceof RequestError) {
        if (refusedRewind(error, sessionId))
          throw new ClientError(
            "The agent declined the edit. The chat is unchanged. Try again when the agent is idle."
          );
        if ([-32600, -32601, -32602].includes(error.code))
          throw new ClientError("This message can no longer be edited.");
      }
      this.disconnect(uncertain);
      throw new RewindUnconfirmed(uncertain);
    } finally {
      clearTimeout(timer);
      this.rewinding = undefined;
      this.configuring = false;
    }
  }

  private promptBlocks(text: string, frame?: string) {
    if (frame && !this.supportsImages)
      throw new ClientError("This agent cannot receive video frames.");
    validatePromptText(text);
    return [
      { type: "text" as const, text },
      ...(frame
        ? [{ type: "image" as const, mimeType: "image/jpeg", data: frame }]
        : []),
    ];
  }

  async prompt(
    text: string,
    userId?: string,
    frame?: string
  ): Promise<AcpPromptReceipt> {
    const sessionId = this.idleSession();
    const prompt = this.promptBlocks(text, frame);
    this.turnEvents.reset();
    this.childActivity.beginTurn();
    const turn = (this.activePrompt = new ForegroundTurn(userId));
    this.mcp?.beginTurn();
    this.outputBytes = 0;
    this.reply = new AcpReplyText();
    const timer = setTimeout(
      () =>
        this.disconnect("The local agent did not finish within 30 minutes."),
      30 * 60_000
    );
    try {
      const result = await this.connection.agent.request(session.prompt, {
        sessionId,
        idempotencyKey: randomUUID(),
        prompt,
      });
      // A v2 prompt response acknowledges insertion. Only the session's
      // running → idle transition ends this turn, in either delivery order.
      if (!validId(result?.messageId)) {
        this.disconnect("The agent did not confirm the message.");
        throw new ClientError("The agent did not confirm the message.");
      }
      if (
        this.cursors?.bind(result.messageId, userId) &&
        this.cursors.hasAnchor(result.messageId)
      )
        this.publishPoints();
      turn.messageId = result.messageId;
      const receipt = await turn.done.promise;
      if (receipt instanceof ClientError) throw receipt;
      return receipt;
    } catch (error) {
      if (
        !this.closed &&
        error instanceof RequestError &&
        !turn.messageId &&
        !turn.echoed
      ) {
        if (error.code === RequestError.authRequired().code)
          throw new LoginRequired(this.signInHint());
        if (error.code === RequestError.requestCancelled().code)
          throw new PromptRejected(
            "The message was cancelled before it was sent.",
            true
          );
        throw new PromptRejected(
          "The agent declined this message before it was sent. Check the message and try again."
        );
      }
      if (this.closed) throw this.closed;
      if (error instanceof ClientError) throw error;
      throw new ClientError(
        "The local agent could not finish this request. Check the CLI sign-in and connection."
      );
    } finally {
      clearTimeout(timer);
      clearTimeout(this.stopping);
      this.stopping = undefined;
      this.activePrompt = undefined;
      this.tools.clear();
      this.mcp?.endTurn();
      this.cancelReviews();
    }
  }

  /** In v2 a concurrent prompt is acknowledged only on insertion. The
   * workspace keeps the durable queue row until that boundary. An older
   * adapter-specific steering receipt may only acknowledge delivery. */
  async steer(
    text: string,
    activeUserId: string,
    frame?: string
  ): Promise<"injected" | "promptRequired" | "cancelled"> {
    const sessionId = this.sessionId;
    const turn = this.activePrompt;
    if (
      !this.supportsSteering ||
      !sessionId ||
      !validId(activeUserId) ||
      turn?.userId !== activeUserId ||
      turn.correction ||
      this.stopping
    )
      throw new ClientError("Cannot steer this turn.");
    const prompt = this.promptBlocks(text, frame);
    if (!turn.running || !turn.messageId || this.reviews.size)
      return "promptRequired";

    const uncertain =
      "Could not confirm steering. Check the chat before retrying.";
    turn.correction = {};
    try {
      // The original turn deadline and Stop also cover a held prompt. A
      // slow tool may legitimately delay insertion until its next boundary.
      const { messageId } = await this.connection.agent.request(
        session.prompt,
        {
          sessionId,
          idempotencyKey: randomUUID(),
          prompt,
        }
      );
      if (this.closed) throw this.closed;
      if (
        !validId(messageId) ||
        messageId === turn.messageId ||
        (turn.correction.echo && turn.correction.echo !== messageId)
      )
        throw new ClientError(uncertain);
      turn.finishCorrection(messageId);
      return "injected";
    } catch (error) {
      if (
        !this.closed &&
        !turn.correction?.echo &&
        error instanceof RequestError
      ) {
        // A prompt error guarantees no insertion. Preserve the queue row.
        turn.finishCorrection();
        return "cancelled";
      }
      this.disconnect(uncertain);
      throw new ClientError(uncertain);
    }
  }

  async cancel(): Promise<void> {
    if (!this.activePrompt || !this.sessionId || this.stopping || this.closed)
      return;
    this.stopping = setTimeout(
      () =>
        this.disconnect(
          "The local agent did not confirm Stop. Check the workspace before retrying."
        ),
      5_000
    );
    this.mcp?.endTurn();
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

  async setChoice(key: AcpSettings.Key, id: string): Promise<void> {
    const sessionId = this.idleSession();
    const field = AcpSettings.field(key);
    const current = this.pickers[field];
    const configId = configOptions[key][this.agent];
    if (!configId || !current?.options.some((option) => option.id === id)) {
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
          configId,
          type: "id",
          value: id,
        }
      );
      if (this.closed) throw this.closed;
      this.models(result?.configOptions);
      if (this.pickers[field]?.selected !== id)
        throw new ClientError(`The agent did not confirm the selected ${key}.`);
    } catch (error) {
      throw this.failure(error, `The local agent could not change the ${key}.`);
    } finally {
      this.configuring = false;
      clearTimeout(timer);
    }
  }

  answerQuestion(id: string, answers: string[][]): void {
    if (
      !this.questions.answer(id, answers, (sessionId) =>
        this.childActivity.owner(sessionId)
      )
    )
      throw new ClientError("This question is unavailable.");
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
    if (this.activePrompt || this.configuring)
      throw new ClientError("The local agent is busy.");
    if (this.externalWork)
      throw new AgentBusy(
        "The agent is already working in this session. Wait for it to finish and try again."
      );
    return this.sessionId;
  }

  private signInHint() {
    return this.agent === "claude"
      ? "Claude couldn’t use your sign-in. Check your Claude account in Terminal."
      : "Sign in with codex login in a terminal, then reconnect.";
  }

  private failure(error: unknown, fallback: string): ClientError {
    if (this.closed) return this.closed;
    if (error instanceof ClientError) return error;
    if (
      error instanceof RequestError &&
      error.code === RequestError.authRequired().code
    ) {
      return new LoginRequired(this.signInHint());
    }
    return new ClientError(fallback);
  }

  private disconnect(message: string, notify = true): void {
    if (this.closed) return;
    this.closed = new ClientError(message);
    this.activePrompt?.done.resolve(this.closed);
    this.childActivity.reset();
    this.mcp?.dispose();
    this.mcp = undefined;
    clearTimeout(this.stopping);
    this.cancelReviews();
    this.connection.close(this.closed);
    if (notify && this.sessionId)
      this.onEvent({ type: "disconnected", message });
  }

  private update({ sessionId, update }: UpdateSessionNotification): void {
    if (this.closed) return;
    const root = this.sessionId ?? this.loadingId;
    if (
      root &&
      !this.activePrompt &&
      update.sessionUpdate === "subagent_update"
    ) {
      this.childActivity.route(root, { sessionId, update });
      return;
    }
    if (this.sessionId && this.activePrompt) {
      if (
        (sessionId === this.sessionId || this.childActivity.owner(sessionId)) &&
        this.questions.observe(sessionId, update)
      ) {
        return;
      }
      // Per-call token counts exclude child sessions in v2. Include each
      // admitted child once, without adding its separate context window.
      if (
        sessionId !== this.sessionId &&
        this.childActivity.owner(sessionId) &&
        SessionUpdate.isTokenUsage(update)
      ) {
        this.turnEvents.consume(update, this.workspaceRoot!, this.onEvent);
        return;
      }
      const routed = this.childActivity.route(this.sessionId, {
        sessionId,
        update,
      });
      if (routed.child) {
        this.onEvent({
          type: "activity",
          item: { kind: "child", id: routed.child.id, child: routed.child },
        });
      }
      if (routed.handled) return;
    }
    if (sessionId !== (this.sessionId ?? this.loadingId)) return;
    if (SessionUpdate.isSessionRewound(update)) {
      if (!this.rewinding || this.rewinding.cursorId !== update.cursorId) {
        this.disconnect(
          "This chat changed in the local agent. Check its history before continuing."
        );
      } else this.rewinding.confirmed = true;
      return;
    }
    if (this.cursors?.observe(update) && this.sessionId) this.publishPoints();
    if (
      SessionUpdate.isUserMessage(update) ||
      SessionUpdate.isUserMessageChunk(update)
    ) {
      this.activePrompt?.observe(update.messageId);
      return;
    }
    if (SessionUpdate.isStateUpdate(update)) {
      const turn = this.activePrompt;
      if (!turn) {
        // A resumed session can already be busy. A new user request must
        // never become a correction to work Grida didn't submit.
        this.externalWork = !StateUpdate.isIdle(update);
        return;
      }
      if (StateUpdate.isRunning(update) || StateUpdate.isRequiresAction(update))
        turn.start();
      if (turn.running && StateUpdate.isIdle(update)) {
        switch (update.stopReason) {
          case "end_turn":
            turn.idle("completed");
            break;
          case "cancelled":
            turn.idle("cancelled");
            break;
          case "max_tokens":
            turn.idle({ failed: "The agent reached its token limit." });
            break;
          case "max_turn_requests":
            turn.idle({ failed: "The agent reached its turn limit." });
            break;
          case "refusal":
            turn.idle({ failed: "The agent declined this request." });
            break;
          case "error":
            turn.idle({
              failed:
                update.error?.code === RequestError.authRequired().code
                  ? this.signInHint()
                  : "The local agent could not finish this request.",
            });
            break;
          default:
            turn.idle(
              new ClientError("The agent did not confirm the outcome.")
            );
        }
      }
      return;
    }
    if (SessionUpdate.isUsageUpdate(update)) {
      if (update.used === undefined && update.size === undefined) return;
      const used = update.used === undefined ? this.context.used : update.used;
      const size = update.size === undefined ? this.context.size : update.size;
      if (
        (used != null && (!Number.isSafeInteger(used) || used < 0)) ||
        (size != null && (!Number.isSafeInteger(size) || size < 1))
      )
        return;
      this.context = { used: used ?? undefined, size: size ?? undefined };
      if (used != null && size != null && used <= size)
        this.onEvent({ type: "usage", used, size });
      else if (used === null || size === null)
        this.onEvent({ type: "usageCleared" });
      return;
    }
    if (SessionUpdate.isSessionInfoUpdate(update)) {
      // A title belongs to the provider session. A local rename always wins.
      const title = update.title;
      if (title === null) this.onEvent({ type: "title", title: null });
      else if (
        validId(title) &&
        title.length <= 256 &&
        !/\p{Bidi_Control}/u.test(title)
      )
        this.onEvent({ type: "title", title: title.trim() });
      return;
    }
    if (SessionUpdate.isAvailableCommandsUpdate(update)) {
      this.onEvent({
        type: "commands",
        commands: commands(update.availableCommands),
      });
      return;
    }
    if (!this.sessionId) return;
    if (SessionUpdate.isPromptSuggestionsUpdate(update)) {
      const suggestions = update.suggestions
        .slice(0, 3)
        .flatMap(({ prompt }) => {
          if (prompt.length !== 1 || !ContentBlock.isText(prompt[0])) return [];
          const text = prompt[0].text.trim();
          return text &&
            text.length <= 256 &&
            !text.startsWith("/") &&
            !/[\p{Cc}\p{Bidi_Control}]/u.test(text)
            ? [text]
            : [];
        });
      this.onEvent({
        type: "suggestions",
        suggestions: [...new Set(suggestions)],
      });
      return;
    }
    if (SessionUpdate.isConfigOptionUpdate(update)) {
      this.models(update.configOptions);
      return;
    }
    // Thought chunks can anchor a cursor, but don't distinguish summaries
    // from private reasoning. Only public messages belong in the transcript.
    if (!this.activePrompt || update.sessionUpdate === "agent_thought_chunk")
      return;
    if (this.turnEvents.consume(update, this.workspaceRoot!, this.onEvent)) {
      return;
    }
    if (
      SessionUpdate.isAgentMessageChunk(update) ||
      SessionUpdate.isAgentMessage(update)
    ) {
      if (!validId(update.messageId) || update.content === undefined) return;
      const chunk = SessionUpdate.isAgentMessageChunk(update);
      const blocks = chunk ? [update.content] : (update.content ?? []);
      const text = blocks
        .filter(ContentBlock.isText)
        .map((block) => block.text)
        .join("");
      const patch = this.reply.write(update.messageId, text, chunk);
      if (patch) this.onEvent(patch);
      return;
    }
    if (SessionUpdate.isToolCallUpdate(update)) {
      const id = update.toolCallId;
      if (!validId(id)) return;
      const previous = this.tools.get(id);
      if (!previous && this.tools.size >= 512) return;
      const state = toolState(
        this.workspaceRoot!,
        update,
        previous,
        this.mcp,
        this.turnEvents.terminal(update)
      );
      this.tools.set(id, state);
      this.onEvent({ type: "tool", tool: state.tool });
    }
  }

  private choices(options?: SessionConfigOption[] | null) {
    // Every ACP config snapshot replaces all choices. A model switch can
    // change the effort range or remove fast mode entirely.
    const config =
      Array.isArray(options) && options.length <= 256 ? options : [];
    const snapshot: AcpSettings.Snapshot & { models: AcpModels } = {
      models: { selected: "", options: [] },
    };
    for (const key of AcpSettings.keys) {
      const id = configOptions[key][this.agent];
      if (id === null) continue;
      const options = picker(config, id, key);
      const offered =
        key === "mode" ? permissionMode(this.agent, options) : options;
      if (offered) snapshot[AcpSettings.field(key)] = offered;
    }
    return snapshot;
  }

  private models(options?: SessionConfigOption[] | null): void {
    const previous = this.pickers;
    const choices = this.choices(options);
    if (previous.models && previous.models.selected !== choices.models.selected)
      this.context = {};
    if (
      this.agent === "claude" &&
      choices.mode?.selected === "plan" &&
      previous.mode?.selected !== "plan"
    )
      this.onEvent({ type: "planStarted" });
    this.pickers = choices;
    if (
      AcpSettings.keys.some((key) => {
        const field = AcpSettings.field(key);
        return (
          choices[field]?.options.length || previous[field]?.options.length
        );
      })
    ) {
      this.onEvent({ type: "models", ...choices });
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
      !this.activePrompt ||
      (request.sessionId !== this.sessionId &&
        !this.childActivity.owner(request.sessionId)) ||
      this.reviews.size >= 16
    )
      return cancelled;
    const id = randomUUID();
    const title = request.title;
    let options = request.options.map(({ optionId, name, kind }) => ({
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

    // Claude's ExitPlanMode offers a session-wide bypass as a tool approval.
    // Only the access picker can confirm that change. Exclude the reserved
    // option from both the visible choices and the accepted replies.
    if (this.agent === "claude" && allowed.delete("exit-plan-bypass")) {
      options = options.filter((option) => allowed.has(option.id));
      if (
        !options.some(
          ({ kind }) => kind === "reject_once" || kind === "reject_always"
        )
      )
        return cancelled;
    }

    // A v2 approval may carry the only update for this tool. Apply it
    // using the same filters and ID as streamed tool activity, before
    // showing the decision. The explanation stays in the pending review.
    const { subject } = request;
    const details = [request.description];
    if (subject && RequestPermissionSubject.isToolCall(subject)) {
      const update = subject.toolCall;
      this.update({
        sessionId: request.sessionId,
        update: { ...update, sessionUpdate: "tool_call_update" },
      });
      const input = update.rawInput;
      if (input && typeof input === "object" && "command" in input) {
        const command = ToolReport.text(input.command, 2048);
        if (command) details.push(command);
      }
    } else if (subject && RequestPermissionSubject.isCommand(subject)) {
      details.push(subject.command);
    }
    const description = [
      ...new Set(
        details.filter(
          (part): part is string =>
            typeof part === "string" &&
            !!part.trim() &&
            part !== title &&
            part.length <= 4096 &&
            !part.includes("\0") &&
            !/\p{Bidi_Control}/u.test(part)
        )
      ),
    ].join("\n");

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
      this.onEvent({
        type: "permission",
        permission: {
          id,
          title:
            request.sessionId === this.sessionId
              ? title
              : this.childActivity.owner(request.sessionId)!.name +
                " · " +
                title,
          ...(description && { description }),
          options,
        },
      });
    });
  }

  private cancelReviews(): void {
    this.questions.cancel();
    for (const review of this.reviews.values()) review.resolve(cancelled);
  }
}
