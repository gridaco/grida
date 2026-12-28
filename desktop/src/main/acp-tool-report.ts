import {
  ContentBlock,
  DiffChange,
  ToolCallContent,
  type Diff,
  type SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { posix } from "node:path";
import { ToolReport } from "../../../editor/lib/agent-chat/tool-report";

type ToolUpdate = Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }>;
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

// ACP v2 sends a Git patch, not two complete file bodies. Preserve distinct
// hunks, validate both ranges and never derive workspace paths from headers.
function hunks({ patch }: Diff) {
  if (patch?.format !== "git_patch" || patch.text.length > 65536) return;
  const lines = patch.text.split(/\r?\n/);
  const result: { before: string[]; after: string[] }[] = [];
  let i = lines.findIndex((line) => line.startsWith("@@ "));
  if (i < 0) return;
  if (lines.at(-1) === "") lines.pop();
  while (i < lines.length) {
    const ranges = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(lines[i++]);
    if (!ranges || result.length >= 64) return;
    const before: string[] = [],
      after: string[] = [];
    let side: string | undefined;
    while (i < lines.length && !lines[i].startsWith("@@ ")) {
      const line = lines[i++];
      if (side && line === "\\ No newline at end of file") {
        if (side !== "+")
          before[before.length - 1] = before[before.length - 1].slice(0, -1);
        if (side !== "-")
          after[after.length - 1] = after[after.length - 1].slice(0, -1);
        side = undefined;
        continue;
      }
      side = line[0];
      if (side !== " " && side !== "+" && side !== "-") return;
      const body = line.slice(1) + "\n";
      if (side !== "+") before.push(body);
      if (side !== "-") after.push(body);
    }
    if (
      before.length !== Number(ranges[1] ?? 1) ||
      after.length !== Number(ranges[2] ?? 1)
    )
      return;
    result.push({ before, after });
  }
  return result;
}

function diffPath(cwd: string, change: DiffChange) {
  if (DiffChange.isCustom(change)) return;
  if ("oldPath" in change && !pathLabel(cwd, change.oldPath)) return;
  return pathLabel(cwd, change.path);
}

function edits(
  cwd: string,
  content: NonNullable<ToolUpdate["content"]>
): ToolReport | undefined {
  const files: Extract<ToolReport, { kind: "edit" }>["files"] = [];
  // Keep whole hunks only. Never present a truncated string as an exact change.
  if (content.length > 64 || !content.every(ToolCallContent.isDiff)) return;
  let count = 0;
  for (const block of content) {
    const path = block.changes.length === 1 && diffPath(cwd, block.changes[0]);
    const changes = path && hunks(block);
    if (!path || !changes) {
      count++;
      continue;
    }
    count += changes.length;
    for (const { before, after } of changes) {
      if (files.length === 4) break;
      const file = { path, before: before.join(""), after: after.join("") };
      if (ToolReport.valid({ kind: "edit", files: [file] })) files.push(file);
    }
  }
  if (files.length)
    return {
      kind: "edit",
      files,
      ...(files.length < count && { truncated: true }),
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
    update.rawInput === undefined
      ? prior?.query
      : (label(action.pattern ?? action.query ?? queries) ??
        label(input.query));
  const url =
    update.rawInput === undefined
      ? prior?.url
      : ToolReport.link(action.url ?? input.url);
  // v2 replaces the complete contents of a tool. Keep sources across
  // status-only updates and drop them on a replacement or withdrawal.
  const hits = update.content === undefined ? [...(prior?.hits ?? [])] : [];
  let truncated = update.content === undefined ? prior?.truncated : undefined;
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
    if (!ToolCallContent.isContent(block)) continue;
    const content = block.content;
    if (ContentBlock.isResourceLink(content)) add(content.name, content.uri);
    // Claude reports search results as one "Title (URL)" per line.
    // Never retain or render the surrounding free-form response.
    if (ContentBlock.isText(content) && type === "search") {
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
  terminal?: AcpToolReport.Terminal,
  prior?: Extract<ToolReport, { kind: "command" }>
): ToolReport | undefined {
  const command =
    update.rawInput === undefined
      ? prior?.command
      : commandLabel(input.command);
  const previous =
    command && command === prior?.command && update.content === undefined
      ? prior
      : undefined;
  const exit = terminal?.exitCode ?? record(update.rawOutput).exit_code;
  const exitCode =
    typeof exit === "number" && Number.isSafeInteger(exit)
      ? exit
      : update.rawOutput === undefined
        ? previous?.exitCode
        : undefined;
  if (!command && exitCode === undefined) return;
  const block = update.content?.length === 1 ? update.content[0] : undefined;
  const text =
    block &&
    ToolCallContent.isContent(block) &&
    ContentBlock.isText(block.content)
      ? block.content.text
      : undefined;
  const consoleText =
    text && text.length <= 65536
      ? text.match(/^\x60{3}console\r?\n([\s\S]*?)\r?\n\x60{3}\s*$/)?.[1]
      : undefined;
  const raw = consoleText ?? terminal?.output;
  const output =
    command && raw !== undefined
      ? ToolReport.text(raw, 65536)
      : previous?.output;
  return {
    kind: "command",
    ...(command && { command }),
    ...(exitCode !== undefined && { exitCode }),
    ...(output && { output: output.slice(0, 4096) }),
    ...(((output && output.length > 4096) ||
      (raw === undefined && previous?.truncated)) && {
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
  prior?: ToolReport,
  terminal?: AcpToolReport.Terminal
): ToolReport | undefined {
  const input = record(update.rawInput);
  const meta = record(update._meta);
  const reported = update.name ?? record(meta.claudeCode).toolName;
  const name =
    typeof reported === "string" && reported.length <= 256 ? reported : "";
  const title = update.title && update.title.length <= 4096 ? update.title : "";
  if (update.content?.[0]?.type === "diff") return edits(cwd, update.content);
  if (prior?.kind === "edit" && update.content !== undefined) return;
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
      update.rawInput === undefined && prior?.kind === "tools"
        ? prior.query
        : label(input.query);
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
  if (prior?.kind === "skill")
    return update.rawInput === undefined ? prior : undefined;
  if (
    (server && tool && (mcp || meta.is_mcp_tool_call === true)) ||
    prior?.kind === "mcp"
  ) {
    const progress = ToolReport.text(record(meta.mcp_output_delta).data, 512);
    if (prior?.kind === "mcp") {
      if (progress) return { ...prior, progress };
      if (meta.mcp_output_delta === null || update._meta === null) {
        const { progress: _progress, ...rest } = prior;
        return rest;
      }
      return prior;
    }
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
      terminal,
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
    name === "view_image" ||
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
    // Codex's view_image supplies a path and a resource link only. Retain
    // the workspace label, without dereferencing the link or reading a file.
    const path =
      update.rawInput === undefined
        ? (pathLabel(
            cwd,
            list?.[1] ?? read?.[1] ?? search?.[2] ?? folder?.[1]
          ) ?? previous?.path)
        : pathLabel(cwd, input.file_path ?? input.path);
    const query =
      update.rawInput === undefined
        ? (label(search?.[1]) ?? previous?.query)
        : label(input.pattern ?? input.query);
    if (path || query || action === "list")
      return {
        kind: "file",
        action,
        ...(path && { path }),
        ...(query && { query }),
      };
    return;
  }
  if (prior && update.rawInput !== null) return prior;
  if (
    name &&
    !/^(?:Edit|Write|MultiEdit|NotebookEdit|Skill|Task|Agent|AskUserQuestion|TodoWrite|ExitPlanMode|EnterPlanMode|image_generation|apply_patch|shell|exec_command|mcp__.*)$/.test(
      name
    )
  )
    return { kind: "other", name };
}

export namespace AcpToolReport {
  export type Terminal = { exitCode?: number; output?: string };

  export function diffSummary(
    cwd: string,
    content: NonNullable<ToolUpdate["content"]>
  ) {
    if (content.length > 64) return;
    const diffs = content.filter(ToolCallContent.isDiff);
    if (!diffs.length) return;
    const paths = new Set<string>();
    let before = 0,
      after = 0,
      complete = true;
    for (const diff of diffs) {
      for (const change of diff.changes.slice(0, 64)) {
        const path = diffPath(cwd, change);
        if (path && paths.size < 8) paths.add(path);
      }
      const ranges = hunks(diff);
      if (!ranges) complete = false;
      else
        for (const range of ranges) {
          before += range.before.length;
          after += range.after.length;
        }
    }
    const locations = Array.from(paths, (path) => ({ path }));
    if (!complete) return { locations };
    return {
      locations,
      detail:
        (diffs.length > 1 ? diffs.length + " diffs · " : "") +
        before +
        " → " +
        after +
        (after === 1 ? " line" : " lines"),
    };
  }

  export function read(
    cwd: string,
    update: ToolUpdate,
    previous?: ToolReport,
    terminal?: Terminal
  ): ToolReport | undefined {
    const report = project(cwd, update, previous, terminal);
    return report && ToolReport.valid(report) ? report : undefined;
  }
}
