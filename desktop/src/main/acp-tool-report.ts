import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import { posix } from "node:path";
import { ToolReport } from "../../../editor/lib/agent-chat/tool-report";

type ToolUpdate = Extract<
  SessionUpdate,
  { sessionUpdate: "tool_call" | "tool_call_update" }
>;
type Web = Extract<ToolReport, { kind: "web" }>;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function label(value: unknown) {
  const text = ToolReport.text(value);
  return text && !/[\r\n\t]/.test(text) ? text : undefined;
}

function pathLabel(cwd: string, path: unknown) {
  if (
    typeof path !== "string" ||
    !path ||
    path.length > 4096 ||
    !posix.isAbsolute(cwd) ||
    path
      .split("/")
      .some((segment) => segment.startsWith(".") && segment !== ".")
  )
    return;
  const relative = posix.relative(cwd, posix.resolve(cwd, path));
  return ToolReport.path(relative) ? relative : undefined;
}

function edits(
  cwd: string,
  content: NonNullable<ToolUpdate["content"]>
): ToolReport | undefined {
  const files: Extract<ToolReport, { kind: "edit" }>["files"] = [];
  // Keep whole hunks only. Never present a truncated string as an exact change.
  if (content.length > 64 || !content.every((block) => block.type === "diff"))
    return;
  for (const block of content) {
    if (files.length === 4) break;
    const path = pathLabel(cwd, block.path);
    if (
      !path ||
      (block.oldText ?? "").length > 2048 ||
      typeof block.newText !== "string" ||
      block.newText.length > 2048
    )
      continue;
    const file = { path, before: block.oldText ?? "", after: block.newText };
    if (ToolReport.valid({ kind: "edit", files: [file] })) files.push(file);
  }
  if (files.length)
    return {
      kind: "edit",
      files,
      ...(files.length < content.length && { truncated: true }),
    };
}

function web(
  update: ToolUpdate,
  name: string,
  input: Record<string, unknown>,
  prior?: Web
): Web {
  const action = record(input.action);
  const type =
    action.type === "openPage" || name === "WebFetch"
      ? "open"
      : action.type === "findInPage"
        ? "find"
        : (prior?.action ?? "search");
  const queries = Array.isArray(action.queries)
    ? action.queries.slice(0, 8).map(label).filter(Boolean).join(", ")
    : undefined;
  const query =
    label(action.pattern ?? action.query ?? queries) ??
    label(input.query) ??
    prior?.query;
  const url = ToolReport.link(action.url ?? input.url) ?? prior?.url;
  const hits = [...(prior?.hits ?? [])];
  let truncated = prior?.truncated;
  function add(rawTitle: unknown, rawUrl: unknown) {
    const url = ToolReport.link(rawUrl);
    if (!url || hits.some((hit) => hit.url === url)) return;
    if (hits.length >= 8) {
      truncated = true;
      return;
    }
    hits.push({ title: label(rawTitle) ?? new URL(url).hostname, url });
  }
  for (const block of update.content?.slice(0, 32) ?? []) {
    if (block.type !== "content") continue;
    const content = block.content;
    if (content.type === "resource_link") add(content.name, content.uri);
    // Claude reports search results as one "Title (URL)" per line.
    // Never retain or render the surrounding free-form response.
    if (content.type === "text" && type === "search") {
      for (const line of content.text.slice(0, 16384).split(/\r?\n/, 64)) {
        const match = /^(.{1,256}) \((https:\/\/[^\s()]+)\)$/.exec(line);
        if (match) add(match[1], match[2]);
      }
    }
  }
  return {
    kind: "web",
    action: type,
    ...(query && { query }),
    ...(url && { url }),
    ...(hits.length && { hits }),
    ...(truncated && { truncated }),
  };
}

// Codex may wrap a command in the user's login shell. Remove only a
// recognized invocation, then apply the same disclosure checks to its body.
function commandLabel(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 1024) return;
  const shell =
    /^(?:\/(?:usr\/)?bin\/)?(?:bash|zsh|sh)\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(
      raw
    );
  return ToolReport.text(shell?.[2] ?? raw, 512);
}

function command(
  update: ToolUpdate,
  input: Record<string, unknown>,
  prior?: Extract<ToolReport, { kind: "command" }>
): ToolReport | undefined {
  const meta = record(update._meta);
  const command =
    input.command == null ? prior?.command : commandLabel(input.command);
  const exit =
    record(meta.terminal_exit).exit_code ?? record(update.rawOutput).exit_code;
  const exitCode =
    typeof exit === "number" && Number.isSafeInteger(exit)
      ? exit
      : prior?.exitCode;
  if (!command && exitCode === undefined) return;
  const block = update.content?.length === 1 ? update.content[0] : undefined;
  const text =
    block?.type === "content" && block.content.type === "text"
      ? block.content.text
      : undefined;
  const consoleText =
    text && text.length <= 65536
      ? text.match(/^\x60{3}console\r?\n([\s\S]*?)\r?\n\x60{3}\s*$/)?.[1]
      : undefined;
  // Only complete terminal reports. Individual deltas might split a private value.
  const complete =
    !!meta.terminal_exit ||
    update.status === "completed" ||
    update.status === "failed";
  const raw =
    consoleText ??
    (complete
      ? ((meta.terminal_exit ? text : undefined) ??
        record(meta.terminal_output).data)
      : undefined);
  const output =
    command && raw !== undefined ? ToolReport.text(raw, 65536) : prior?.output;
  return {
    kind: "command",
    ...(command && { command }),
    ...(exitCode !== undefined && { exitCode }),
    ...(output && { output: output.slice(0, 4096) }),
    ...(((output && output.length > 4096) || prior?.truncated) && {
      truncated: true,
    }),
  };
}

// Collaboration controls are ordinary tool calls even when the child
// transcript flows through native subagent notifications. Their arguments
// can contain entire delegated prompts, results and private thread IDs.
const agentActions = new Map<
  string,
  Extract<ToolReport, { kind: "agents" }>["action"]
>([
  ["wait", "wait"],
  ["Wait for agent activity", "wait"],
  ["spawnAgent", "start"],
  ["sendInput", "send"],
  ["sendMessage", "send"],
  ["followupTask", "send"],
  ["resumeAgent", "resume"],
  ["interruptAgent", "interrupt"],
  ["listAgents", "list"],
  ["closeAgent", "close"],
] as const);

function project(
  cwd: string,
  update: ToolUpdate,
  prior?: ToolReport
): ToolReport | undefined {
  const input = record(update.rawInput);
  const meta = record(update._meta);
  const reported = update.name ?? record(meta.claudeCode).toolName;
  const name =
    typeof reported === "string" && reported.length <= 256 ? reported : "";
  const title = update.title && update.title.length <= 4096 ? update.title : "";
  if (update.content?.[0]?.type === "diff") return edits(cwd, update.content);
  if (prior?.kind === "edit" && update.content?.length === 0) return;
  if (
    input.type === "webSearch" ||
    name === "WebFetch" ||
    name === "WebSearch" ||
    prior?.kind === "web" ||
    (update.kind === "search" &&
      /^(?:Web search|Open page|Find in page)\b/.test(title))
  ) {
    return web(update, name, input, prior?.kind === "web" ? prior : undefined);
  }
  if (title === "Guardian Review" || prior?.kind === "review") {
    const review = record(record(update.rawOutput).review ?? input.review);
    const status = label(review.status);
    const risk = label(review.riskLevel);
    const reason = ToolReport.text(review.rationale, 512);
    return {
      ...(prior?.kind === "review" && prior),
      kind: "review",
      ...(status && { status }),
      ...(risk && { risk }),
      ...(reason && { reason }),
    };
  }
  if (typeof input.durationMs === "number" && /^Sleep \d+(?:ms|s)$/.test(title))
    return { kind: "wait", durationMs: input.durationMs };
  const agentAction = agentActions.get(title);
  if (agentAction && Array.isArray(input.receiverThreadIds)) {
    const count = input.receiverThreadIds.length;
    return {
      kind: "agents",
      action: agentAction,
      ...(count > 0 && count <= 256 && { count }),
    };
  }
  if (
    name === "ToolSearch" ||
    name === "tool_search" ||
    prior?.kind === "tools"
  ) {
    const query =
      label(input.query) ?? (prior?.kind === "tools" ? prior.query : undefined);
    return { kind: "tools", ...(query && { query }) };
  }
  const mcp =
    /^mcp__([a-zA-Z0-9_.-]+?)__(.+)$/.exec(name) ??
    /^mcp\.([a-zA-Z0-9_-]+)\.(.+)$/.exec(name);
  const server = label(mcp?.[1] ?? input.server);
  const tool = label(mcp?.[2] ?? input.tool);
  if (name === "Skill" || name === "read_skill" || tool === "read_skill") {
    const skill = label(
      input.skill ?? input.name ?? record(input.arguments).name
    );
    if (skill) return { kind: "skill", name: skill };
  }
  if (prior?.kind === "skill") return prior;
  if (
    (server && tool && (mcp || meta.is_mcp_tool_call === true)) ||
    prior?.kind === "mcp"
  ) {
    const progress = ToolReport.text(record(meta.mcp_output_delta).data, 512);
    if (prior?.kind === "mcp") return progress ? { ...prior, progress } : prior;
    if (tool)
      return {
        kind: "mcp",
        ...(server && { server }),
        name: tool,
        ...(progress && { progress }),
      };
  }
  if (
    prior?.kind === "command" ||
    name === "Bash" ||
    name === "PowerShell" ||
    (update.kind === "execute" && typeof input.command === "string")
  ) {
    return command(
      update,
      input,
      prior?.kind === "command" ? prior : undefined
    );
  }
  // Codex classifies a single shell action as a file operation. Only decode
  // its specific labels, never treat arbitrary titles as command lines.
  const list = /^List files(?: in '([^']+)')?$/.exec(title);
  const read = /^Read file '([^']+)'$/.exec(title);
  const search = /^Search for '([^']+)'(?: in (.+))?$/.exec(title);
  const folder = /^Search in '([^']+)'$/.exec(title);
  if (
    name === "Read" ||
    name === "Grep" ||
    name === "Glob" ||
    (update.kind === "read" && (list || read)) ||
    (update.kind === "search" && (search || folder)) ||
    prior?.kind === "file"
  ) {
    const previous = prior?.kind === "file" ? prior : undefined;
    const action =
      previous?.action ??
      (name === "Glob" || list
        ? "list"
        : name === "Grep" || search || folder
          ? "search"
          : "read");
    const path =
      pathLabel(
        cwd,
        input.file_path ??
          input.path ??
          list?.[1] ??
          read?.[1] ??
          search?.[2] ??
          folder?.[1]
      ) ?? previous?.path;
    const query =
      label(input.pattern ?? input.query ?? search?.[1]) ?? previous?.query;
    if (path || query || action === "list")
      return {
        kind: "file",
        action,
        ...(path && { path }),
        ...(query && { query }),
      };
    return;
  }
  if (prior) return prior;
  if (
    name &&
    !/^(?:Edit|Write|MultiEdit|NotebookEdit|Skill|Task|Agent|AskUserQuestion|TodoWrite|ExitPlanMode|EnterPlanMode|image_generation|apply_patch|shell|exec_command|mcp__.*)$/.test(
      name
    )
  )
    return { kind: "other", name };
}

export namespace AcpToolReport {
  export function read(
    cwd: string,
    update: ToolUpdate,
    previous?: ToolReport
  ): ToolReport | undefined {
    const report = project(cwd, update, previous);
    return report && ToolReport.valid(report) ? report : undefined;
  }
}
