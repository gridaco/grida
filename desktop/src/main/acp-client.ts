import {
  client,
  CursorAnchor,
  McpOverAcpProvider,
  type AvailableCommand,
  type CursorUpdate,
  type McpServer,
  type SessionUpdate,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ClientConnection,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { Readable, Writable } from "node:stream";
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
import { AcpQuota } from "./acp-quota";
import { AcpMcp, type AcpMcpTools, type ToolRegistration } from "./acp-mcp";
export type { AcpMcpTools } from "./acp-mcp";

export type AcpClientEvent =
  | TurnEvent
  | { type: "suggestions"; suggestions: string[] }
  | QuestionEvent
  | { type: "text"; text: string }
  | { type: "tool"; tool: AcpTool }
  | { type: "permission"; permission: AcpPermission }
  | { type: "permissionClosed"; id: string }
  | { type: "planStarted" }
  | {
      type: "models";
      models: AcpModels;
      effort?: AcpModels;
      speed?: AcpModels;
      ultracode?: AcpModels;
      plan?: AcpModels;
      mode?: AcpModels;
    }
  | { type: "quota"; quota: AccountQuota }
  | { type: "usage"; used: number; size: number }
  | { type: "commands"; commands: Command[] }
  | { type: "forkPoints"; points: ForkPoint[] }
  | { type: "disconnected"; message: string };

// Only these provider settings can be changed from Desktop. Categories alone
// cannot identify the operation a peer will perform for a given config ID.
const configIds = {
  codex: {
    model: "model",
    effort: "reasoning_effort",
    speed: "fast-mode",
    ultracode: undefined,
    plan: "collaboration_mode",
    mode: "mode",
  },
  claude: {
    model: "model",
    effort: "effort",
    speed: "fast",
    ultracode: "ultracode",
    plan: undefined,
    mode: "mode",
  },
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

type ToolUpdate = Extract<
  SessionUpdate,
  { sessionUpdate: "tool_call" | "tool_call_update" }
>;
type ToolLocations = NonNullable<AcpTool["locations"]>;
type ToolState = {
  terminal?: string | null;
  tool: AcpTool;
  locations: ToolLocations;
  diff?: { locations: ToolLocations; detail: string };
  // Specific consent text stays in Main for the current turn only.
  reviewTitle?: string;
  name?: string;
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

function lineCount(text: string) {
  let lines = text && !text.endsWith("\n") ? 1 : 0;
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") lines++;
  return lines;
}

function diffSummary(cwd: string, content: NonNullable<ToolUpdate["content"]>) {
  if (content.length > 64) return;
  const diffs = content.filter((entry) => entry.type === "diff");
  if (!diffs.length) return;
  let before = 0,
    after = 0;
  for (const diff of diffs) {
    before += lineCount(diff.oldText ?? "");
    after += lineCount(diff.newText);
  }
  // Counts describe only the supplied diff blocks, not lines added or removed.
  return {
    locations: locationLabels(cwd, diffs),
    detail:
      (diffs.length > 1 ? diffs.length + " diffs · " : "") +
      before +
      " → " +
      after +
      (after === 1 ? " line" : " lines"),
  };
}

function gridaToolName(mcp: AcpMcp | undefined, name?: string | null) {
  if (!mcp || !name || name.length > 150) return;
  const match = /^(?:mcp\.grida\.|mcp__grida__)(\w+)$/.exec(name);
  return match && mcp.hasTool(match[1]) ? name : undefined;
}

/** Keep ACP's two independently replaceable collections apart. A null or
 * omitted field preserves it, an empty array explicitly withdraws it. */
function toolState(
  cwd: string,
  update: ToolUpdate,
  previous: ToolState | undefined,
  mcp?: AcpMcp
): ToolState {
  const kind = update.kind ?? previous?.tool.kind;
  const locations =
    update.locations == null
      ? (previous?.locations ?? [])
      : locationLabels(cwd, update.locations);
  const diff =
    update.content == null ? previous?.diff : diffSummary(cwd, update.content);
  const visible = [...locations];
  for (const location of diff?.locations ?? []) {
    if (visible.length === 8) break;
    if (!visible.some((entry) => entry.path === location.path))
      visible.push(location);
  }
  // Some peers put a full command, search query or URL in the title. Keep
  // only known labels and names corresponding to locally advertised tools.
  const reviewTitle = update.title ?? previous?.reviewTitle;
  let title = toolTitles[kind ?? "other"];
  if (reviewTitle && staticTitles.has(reviewTitle)) title = reviewTitle;

  // Never persist partial terminal lines. Redact once, on the complete stream.
  let terminal = previous?.terminal;
  const fragment =
    update._meta?.terminal_output ?? update._meta?.terminal_output_delta;
  if (
    terminal !== null &&
    fragment &&
    typeof fragment === "object" &&
    "data" in fragment &&
    typeof fragment.data === "string"
  ) {
    terminal = update._meta?.terminal_output
      ? fragment.data
      : (terminal ?? "") + fragment.data;
    if (terminal.length > 65536) terminal = null;
  }
  const report = AcpToolReport.read(
    cwd,
    terminal === undefined
      ? update
      : {
          ...update,
          _meta: { ...update._meta, terminal_output: { data: terminal ?? "" } },
        },
    previous?.tool.report
  );
  const name =
    gridaToolName(mcp, update.name ?? previous?.name) ??
    (report?.kind === "mcp" && report.server === "grida"
      ? gridaToolName(mcp, "mcp.grida." + report.name)
      : undefined);
  const tool: AcpTool = {
    ...(report && { report }),
    id: previous?.tool.id ?? randomUUID(),
    title: name ?? gridaToolName(mcp, reviewTitle) ?? title,
    status: update.status ?? previous?.tool.status ?? "pending",
    ...(kind && { kind }),
    ...(visible.length && { locations: visible }),
    ...(diff && { detail: diff.detail }),
  };
  return {
    tool,
    terminal:
      update._meta?.terminal_exit ||
      update.status === "completed" ||
      update.status === "failed"
        ? undefined
        : terminal,
    locations,
    diff,
    name,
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
  category:
    | "model"
    | "thought_level"
    | "speed"
    | "model_config"
    | "collaboration_mode"
    | "mode"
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
  const choices = new Map<string, AcpModels["options"][number]>();
  let target: string | undefined;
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
        ((category === "speed" || category === "model_config") &&
          choice.value !== "on" &&
          choice.value !== "off") ||
        (category === "collaboration_mode" &&
          choice.value !== "default" &&
          choice.value !== "plan")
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
  const valid = (id: string) =>
    agent === "claude"
      ? [
          "default",
          "acceptEdits",
          "plan",
          "auto",
          "bypassPermissions",
        ].includes(id)
      : ["read-only", "workspace-write", "agent", "agent-full-access"].includes(
          id
        ) || /^permission-profile:[^:\s].*$/u.test(id);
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

function commands(available: AvailableCommand[]): Command[] {
  if (!Array.isArray(available)) return [];
  const result = new Map<string, Command>();
  for (const command of available.slice(0, 256)) {
    if (
      typeof command?.name !== "string" ||
      typeof command.description !== "string"
    )
      continue;
    const { name, description, input } = command;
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

// Keep cursor IDs opaque. In live ACP v1 the agent doesn't echo our prompt:
// the cursor before that prompt is anchored after the preceding entity. On
// load both adapters replay user messages and anchor before their message IDs.
function cursorAnchor(anchor: CursorAnchor): string | undefined {
  if (CursorAnchor.isUserMessage(anchor))
    return `${anchor.position}:user:${anchor.messageId}`;
  if (anchor.position !== "after") return;
  if (CursorAnchor.isAgentMessage(anchor))
    return "after:message:" + anchor.messageId;
  if (CursorAnchor.isAgentThought(anchor))
    return "after:thought:" + anchor.messageId;
  if (CursorAnchor.isToolCall(anchor)) return "after:tool:" + anchor.toolCallId;
  if (CursorAnchor.isCompaction(anchor))
    return "after:compaction:" + anchor.compactionId;
}

/** One session's announced cursor capabilities. No message bodies survive replay. */
class ForkPoints {
  private readonly entries = new Map<
    string,
    { anchor: string; before: string; enabled: boolean }
  >();
  private last?: string;
  private live?: { after: string; before: string };
  private replay?: {
    turns: readonly UserTurn[];
    ids: Map<string, string>;
    offset: number;
    frameDigest?: string;
    current?: string;
  };

  constructor(
    private readonly agent: AcpAgent,
    turns?: readonly UserTurn[]
  ) {
    if (
      turns?.length &&
      turns.length <= 1024 &&
      new Set(turns.map((t) => t.id)).size === turns.length
    )
      this.replay = { turns, ids: new Map(), offset: 0 };
  }

  begin(userId: string | undefined, text: string) {
    // Claude v1 anchors the next prompt to the last root entity even after
    // a turn with no output. Slash commands get no prompt cursor themselves.
    const claude = this.agent === "claude";
    this.live =
      this.last &&
      validId(userId) &&
      !(claude && text.trimStart().startsWith("/"))
        ? { after: this.last, before: userId }
        : undefined;
    if (!claude) this.last = undefined;
  }

  end() {
    this.live = undefined;
  }

  private replayChunk(
    update: Extract<SessionUpdate, { sessionUpdate: "user_message_chunk" }>
  ) {
    const replay = this.replay;
    if (!replay) return;
    const { content, messageId } = update;
    const { ids, turns } = replay;
    if (messageId !== replay.current) {
      const prior = turns[ids.size - 1];
      const next = turns[ids.size];
      if (
        !validId(messageId) ||
        ids.has(messageId) ||
        !next ||
        (prior &&
          (replay.offset !== prior.text.length ||
            replay.frameDigest !== prior.frameDigest))
      ) {
        this.replay = undefined;
        return;
      }
      ids.set(messageId, next.id);
      replay.current = messageId;
      replay.frameDigest = undefined;
      replay.offset = 0;
    }
    const expected = turns[ids.size - 1];
    if (
      content.type === "image" &&
      expected?.frameDigest &&
      !replay.frameDigest &&
      content.mimeType === "image/jpeg" &&
      frameDigest(content.data) === expected.frameDigest
    ) {
      replay.frameDigest = expected.frameDigest;
      return;
    }
    if (
      !expected ||
      content.type !== "text" ||
      !expected.text.startsWith(content.text, replay.offset)
    ) {
      this.replay = undefined;
      return;
    }
    replay.offset += content.text.length;
  }

  loaded() {
    // Local-only commands, hidden provider messages and truncated history can
    // break the correspondence. Never guess a cut from an ordinal alone.
    const replay = this.replay;
    if (
      !replay ||
      replay.ids.size !== replay.turns.length ||
      replay.offset !== replay.turns.at(-1)?.text.length ||
      replay.frameDigest !== replay.turns.at(-1)?.frameDigest
    )
      this.entries.clear();
    this.replay = undefined;
  }

  observe(update: SessionUpdate): boolean {
    // Claude can multiplex a subagent on its parent's session. Those
    // messages, including user chunks on replay, belong to another history.
    const meta = update._meta?.claudeCode;
    if (
      this.agent === "claude" &&
      meta &&
      typeof meta === "object" &&
      "parentToolUseId" in meta &&
      meta.parentToolUseId
    )
      return false;
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        this.replayChunk(update);
        if (validId(update.messageId))
          this.last = "after:user:" + update.messageId;
        break;
      case "agent_message_chunk":
        if (validId(update.messageId))
          this.last = "after:message:" + update.messageId;
        break;
      case "agent_thought_chunk":
        if (validId(update.messageId))
          this.last = "after:thought:" + update.messageId;
        break;
      case "tool_call":
        if (validId(update.toolCallId))
          this.last = "after:tool:" + update.toolCallId;
        break;
      case "compaction_update":
        if (validId(update.compactionId))
          this.last = "after:compaction:" + update.compactionId;
        break;
      case "cursor_update":
        return this.upsert(update);
    }
    return false;
  }

  private upsert({ cursorId, anchor, capabilities }: CursorUpdate): boolean {
    if (!validId(cursorId)) return false;
    const previous = this.entries.get(cursorId);
    const key = anchor && cursorAnchor(anchor);
    const enabled = advertised(capabilities?.fork);
    if (previous) {
      // An omitted capability patch leaves the previous state intact. null
      // or a new object without fork removes permission to use this point.
      if (anchor && key !== previous.anchor) {
        previous.before = "";
        previous.enabled = false;
        return true;
      }
      if (
        capabilities === undefined ||
        previous.enabled === enabled ||
        !previous.before
      )
        return false;
      previous.enabled = enabled;
      return true;
    }
    if (!key || this.entries.size >= 1024) return false;
    const before =
      anchor &&
      CursorAnchor.isUserMessage(anchor) &&
      anchor.position === "before"
        ? this.replay?.ids.get(anchor.messageId)
        : key === this.live?.after
          ? this.live.before
          : undefined;
    if (!validId(before) || before === this.replay?.turns[0]?.id) return false;
    // In Claude v1 an end cursor can follow the insertion cursor with
    // the same anchor when nothing was emitted. Never move the cut forward.
    if (this.agent === "claude" && this.live) this.live = undefined;
    this.entries.set(cursorId, { anchor: key, before, enabled });
    return enabled;
  }

  get points(): ForkPoint[] {
    const points: ForkPoint[] = [];
    for (const [cursorId, entry] of this.entries) {
      if (entry.enabled) points.push({ before: entry.before, cursorId });
    }
    return points;
  }

  allows(id: string) {
    return this.entries.get(id)?.enabled === true;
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
  private pickers: Partial<Record<Picker, AcpModels>> = {};
  private quotaSupported = false;
  private steeringSupported = false;
  private steering = false;
  get supportsSteering(): boolean {
    return this.steeringSupported && !this.closed;
  }
  private acceptsImages = false;
  get supportsImages() {
    return this.acceptsImages;
  }
  private quotaRequest?: Promise<void>;
  private sessionId?: string;
  private loadingId?: string;
  private workspaceRoot?: string;
  private cursors?: ForkPoints;
  private started = false;
  private configuring = false;
  private readonly questions = new AcpQuestions();
  private activePrompt?: { userId?: string };
  private stopping?: NodeJS.Timeout;
  private closed?: ClientError;
  private outputBytes = 0;
  private messageId?: string;
  private emittedText = false;
  private toolSinceText = false;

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
    const { protocolVersion, agentCapabilities, _meta } =
      await this.connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          session: {
            cursors: {},
            compaction: {},
            notices: {},
            tokenUsage: {},
            promptSuggestions: {},
          },
          plan: {},
          subagents: {},
          _meta: { terminal_output_delta: true },
          elicitation: { form: {} },
        },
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
    // Both v1 adapters advertise the extension on the initialize result itself.
    const steering = _meta?.steering;
    this.steeringSupported =
      !!steering &&
      typeof steering === "object" &&
      "supported" in steering &&
      steering.supported === true;
    this.quotaSupported = advertised(agentCapabilities?.quota);
    this.acceptsImages = agentCapabilities?.promptCapabilities?.image === true;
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
      if (!advertised(agent?.sessionCapabilities?.options)) return;
      if (
        sessionId !== undefined &&
        (!validId(sessionId) || agent?.loadSession !== true)
      )
        return;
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
      // A separate local chat must be reopenable with session/load.
      if (
        agentCapabilities?.loadSession === true &&
        advertised(agentCapabilities.sessionCapabilities?.fork)
      ) {
        this.cursors = new ForkPoints(
          this.agent,
          resumeId === undefined ? undefined : userTurns
        );
      }
      if (
        tools?.tools.length &&
        agentCapabilities?.mcpCapabilities?.acp === true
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
      let id: string;
      if (resumeId === undefined) {
        const result = await this.connection.agent.request(session.new, {
          cwd,
          mcpServers: mcpServers(this.mcp?.source),
        });
        id = result.sessionId;
        config = result.configOptions;
      } else {
        if (!validId(resumeId) || agentCapabilities?.loadSession !== true) {
          throw new ClientError(
            "This agent cannot reopen the chat. Start a new chat."
          );
        }
        this.loadingId = resumeId;
        // Do not append the agent's history replay to Grida's retained transcript.
        const result = await this.connection.agent.request(session.load, {
          cwd,
          mcpServers: mcpServers(this.mcp?.source),
          sessionId: resumeId,
        });
        id = resumeId;
        config = result.configOptions;
      }
      if (!validId(id))
        throw new ClientError("The agent returned an invalid session ID.");
      if (this.closed) throw this.closed;
      this.sessionId = id;
      this.workspaceRoot = cwd;
      this.mcp?.attach(id);
      this.cursors?.loaded();
      const points = this.cursors?.points;
      if (points?.length) this.onEvent({ type: "forkPoints", points });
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
    return !!this.cursors && !!this.sessionId && !this.closed;
  }

  /** Ask the peer to copy the session. Keep this connection bound to the
   * source until its owner commits the new chat and retires the connection. */
  async fork(cursorId?: string): Promise<string> {
    const sessionId = this.idleSession();
    const cwd = this.workspaceRoot;
    if (!cwd || !this.cursors)
      throw new ClientError("This agent does not support branching.");
    if (cursorId !== undefined && !this.cursors.allows(cursorId))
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

  async prompt(
    text: string,
    userId?: string,
    frame?: string
  ): Promise<"completed" | "cancelled"> {
    const sessionId = this.idleSession();
    if (frame && !this.supportsImages)
      throw new ClientError("This agent cannot receive video frames.");
    validatePromptText(text);
    this.turnEvents.reset();
    this.childActivity.beginTurn();
    this.activePrompt = { userId };
    this.mcp?.beginTurn();
    this.cursors?.begin(userId, text);
    this.outputBytes = 0;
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
        prompt: [
          { type: "text", text },
          ...(frame
            ? [{ type: "image" as const, mimeType: "image/jpeg", data: frame }]
            : []),
        ],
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
      this.activePrompt = undefined;
      this.tools.clear();
      this.mcp?.endTurn();
      this.cursors?.end();
      this.cancelReviews();
    }
  }

  /** Only the workspace can decide whether to queue a missed correction.
   * No second prompt may start until the adapter answers for this session. */
  async steer(
    text: string,
    activeUserId: string
  ): Promise<"injected" | "promptRequired"> {
    const sessionId = this.sessionId;
    if (
      !this.supportsSteering ||
      !sessionId ||
      !validId(activeUserId) ||
      this.activePrompt?.userId !== activeUserId ||
      this.steering ||
      this.stopping
    ) {
      throw new ClientError("Cannot steer this turn.");
    }
    validatePromptText(text);

    const uncertain =
      "Could not confirm steering. Check the chat before retrying.";
    this.steering = true;
    const timer = setTimeout(() => this.disconnect(uncertain), 10_000);
    try {
      const receipt = await this.connection.agent.request("_session/steering", {
        sessionId,
        prompt: [{ type: "text", text }],
        // Without this option, an idle adapter can start an untracked turn.
        _meta: { steering: { idleBehavior: "promptRequired" } },
      });
      if (this.closed) throw this.closed;
      if (receipt && typeof receipt === "object" && "outcome" in receipt) {
        if (receipt.outcome === "injected") return "injected";
        if (
          receipt.outcome === "promptRequired" &&
          "reason" in receipt &&
          receipt.reason === "noRunningTurn"
        )
          return "promptRequired";
      }
      // A legacy fallback could have left an untracked turn running.
      this.disconnect(uncertain);
      throw new ClientError(uncertain);
    } catch (error) {
      throw this.failure(error, uncertain);
    } finally {
      clearTimeout(timer);
      this.steering = false;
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

  setModel(id: string): Promise<void> {
    return this.changePicker("model", id);
  }

  setEffort(id: string): Promise<void> {
    return this.changePicker("effort", id);
  }

  setSpeed(id: string): Promise<void> {
    return this.changePicker("speed", id);
  }

  setUltracode(id: string): Promise<void> {
    return this.changePicker("ultracode", id);
  }

  setMode(id: string): Promise<void> {
    return this.changePicker("mode", id);
  }

  setPlan(id: string): Promise<void> {
    return this.changePicker("plan", id);
  }

  private async changePicker(key: Picker, id: string): Promise<void> {
    const sessionId = this.idleSession();
    const current = this.pickers[key];
    const configId = configIds[this.agent][key];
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
    if (this.activePrompt || this.steering || this.configuring)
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
      return new LoginRequired(
        this.agent === "claude"
          ? "Claude couldn’t use your sign-in. Check your Claude account in Terminal."
          : "Sign in with codex login in a terminal, then reconnect."
      );
    }
    return new ClientError(fallback);
  }

  private disconnect(message: string, notify = true): void {
    if (this.closed) return;
    this.closed = new ClientError(message);
    this.childActivity.reset();
    this.mcp?.dispose();
    this.mcp = undefined;
    clearTimeout(this.stopping);
    this.cancelReviews();
    this.connection.close(this.closed);
    if (notify && this.sessionId)
      this.onEvent({ type: "disconnected", message });
  }

  private update({ sessionId, update }: SessionNotification): void {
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
        if (sessionId === this.sessionId) this.toolSinceText = true;
        return;
      }
      const routed = this.childActivity.route(this.sessionId, {
        sessionId,
        update,
      });
      if (routed.child) {
        this.toolSinceText = true;
        this.onEvent({
          type: "activity",
          item: { kind: "child", id: routed.child.id, child: routed.child },
        });
      }
      if (routed.handled) return;
    }
    if (sessionId !== (this.sessionId ?? this.loadingId)) return;
    if (this.cursors?.observe(update) && this.sessionId)
      this.onEvent({ type: "forkPoints", points: this.cursors.points });
    if (update.sessionUpdate === "usage_update") {
      const { used, size } = update;
      if (
        Number.isSafeInteger(used) &&
        used >= 0 &&
        Number.isSafeInteger(size) &&
        size > 0 &&
        used <= size
      )
        this.onEvent({ type: "usage", used, size });
      return;
    }
    if (update.sessionUpdate === "available_commands_update") {
      this.onEvent({
        type: "commands",
        commands: commands(update.availableCommands),
      });
      return;
    }
    if (!this.sessionId) return;
    if (update.sessionUpdate === "prompt_suggestions_update") {
      const suggestions = update.suggestions
        .slice(0, 3)
        .flatMap(({ prompt }) => {
          if (prompt.length !== 1 || prompt[0].type !== "text") return [];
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
    if (update.sessionUpdate === "config_option_update") {
      this.models(update.configOptions);
      return;
    }
    if (!this.activePrompt) return;
    if (this.turnEvents.consume(update, this.workspaceRoot!, this.onEvent)) {
      if (update.sessionUpdate !== "token_usage") this.toolSinceText = true;
      return;
    }
    switch (update.sessionUpdate) {
      case "current_mode_update":
        // Claude announces Plan before publishing the revised configuration.
        // Withdraw writes now. Only a full configuration updates the picker.
        if (this.agent === "claude" && update.currentModeId === "plan")
          this.onEvent({ type: "planStarted" });
        break;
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
        const state = toolState(
          this.workspaceRoot!,
          update,
          previous,
          this.mcp
        );
        if (!previous) this.toolSinceText = true;
        this.tools.set(id, state);
        this.onEvent({ type: "tool", tool: state.tool });
        break;
      }
    }
  }

  private choices(options?: SessionConfigOption[] | null) {
    // Every ACP config snapshot replaces all choices. A model switch can
    // change the effort range or remove fast mode entirely.
    const config =
      Array.isArray(options) && options.length <= 256 ? options : [];
    const ids = configIds[this.agent];
    const model = picker(config, ids.model, "model");
    const effort = picker(config, ids.effort, "thought_level");
    const speed = picker(config, ids.speed, "speed");
    const ultracode =
      ids.ultracode && picker(config, ids.ultracode, "model_config");
    // Codex collaboration is independent of the agent's permission mode.
    const plan = ids.plan && picker(config, ids.plan, "collaboration_mode");
    const mode = permissionMode(this.agent, picker(config, ids.mode, "mode"));
    return {
      models: model ?? { selected: "", options: [] },
      ...(effort && { effort }),
      ...(speed && { speed }),
      ...(ultracode && { ultracode }),
      ...(plan && { plan }),
      ...(mode && { mode }),
    };
  }

  private models(options?: SessionConfigOption[] | null): void {
    const choices = this.choices(options);
    const { models: model, effort, speed, ultracode, plan, mode } = choices;
    const previous = this.pickers;
    this.pickers = { model, effort, speed, ultracode, plan, mode };
    if (
      model.options.length ||
      effort ||
      speed ||
      ultracode ||
      plan ||
      mode ||
      previous.model?.options.length ||
      previous.effort ||
      previous.speed ||
      previous.ultracode ||
      previous.plan ||
      previous.mode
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
    const title =
      request.toolCall.title ||
      this.tools.get(request.toolCall.toolCallId)?.reviewTitle;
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
