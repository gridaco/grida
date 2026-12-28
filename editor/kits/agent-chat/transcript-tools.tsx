"use client";

import { ActivityGroupView, type ToolCallEntry } from "@/kits/agent-chat";
import { ToolReportContent } from "@/kits/agent-chat/tool-report";
import { ToolReport } from "@/lib/agent-chat/tool-report";
import { ToolCardContent } from "@/kits/agent-chat/tool-card";
import {
  toolDisplay,
  type ToolDisplayAction,
} from "@/kits/agent-chat/tool-display";
import type { TranscriptActivity } from "@/lib/agent-chat/transcript-activity";
import { chat_vocabulary } from "@/lib/agent-chat/chat-vocabulary";

const gridaActivity = new Map([
  ["workbench_show", "Show in workbench"],
  ["workbench_list_tabs", "List open tabs"],
  ["workbench_close_tab", "Close tab"],
  ["read_skill", "Read skill"],
  ["browser_action", "Interact with page"],
  ["browser_help", "Read browser help"],
  ["browser_snapshot", "Read page"],
  ["browser_open", "Open browser page"],
  ["browser_navigate", "Navigate browser"],
  ["browser_close", "Close page"],
  ["browser_evaluate", "Run JavaScript on page"],
  ["browser_wait", "Wait for page"],
  ["browser_diagnostics", "Read browser diagnostics"],
  ["browser_capture", "Capture page"],
  ["svg_inspect_selection", "Inspect selection"],
  ["svg_read_selected_text", "Read selected text"],
  ["svg_replace_selected_text", "Replace selected text"],
  ["svg_set_selection_opacity", "Set selection opacity"],
]);

// Some peers retain an exact tool label but omit its kind. Only these
// file cards can be built from a single workspace path without a payload.
const names = chat_vocabulary.TOOL_NAMES;
const fileTools = new Map([
  ["Read", names.read_file],
  ["Read file", names.read_file],
  ["Edit", names.edit_file],
  ["Edit file", names.edit_file],
  ["Write", names.write_file],
  ["Write file", names.write_file],
  ["Create file", names.write_file],
  ["List files", names.list_files],
  ["Grep", names.grep_files],
]);

const agentTitles = {
  wait: ["Wait for agents", "Waiting for agents", "Finished waiting"],
  start: ["Start agent", "Starting agent", "Started agent"],
  send: ["Message agents", "Messaging agents", "Messaged agents"],
  resume: ["Resume agents", "Resuming agents", "Resumed agents"],
  interrupt: ["Interrupt agents", "Interrupting agents", "Interrupted agents"],
  list: ["List agents", "Listing agents", "Listed agents"],
  close: ["Close agents", "Closing agents", "Closed agents"],
};

function pending(tool: TranscriptActivity.Tool) {
  return tool.status === "pending" || tool.status === "in_progress";
}

// Project only the operations reported by the host. A title isn't a
// command, a search query or a result. Never pass it to a generic JSON card.
function activity(tool: TranscriptActivity.Tool, active: boolean) {
  const { locations, status, kind } = tool;
  const report = ToolReport.valid(tool.report) ? tool.report : undefined;
  const changes =
    report?.kind === "edit"
      ? new Set(report.files.map((file) => file.path))
      : undefined;
  const multiple =
    changes && (changes.size > 1 || (locations?.length ?? 0) > 1);
  const path =
    report?.kind === "file"
      ? report.path
      : report?.kind === "edit"
        ? multiple
          ? undefined
          : report.files[0].path
        : locations?.length === 1
          ? locations[0].path
          : undefined;
  const name = /^(?:mcp\.grida\.|mcp__grida__)(\w+)$/.exec(tool.title)?.[1];
  const grida = name && gridaActivity.get(name);
  let title = grida || (name ? "Grida tool" : tool.title);
  const unconfirmed = !active && pending(tool);
  const running = active && pending(tool);

  let toolName: string | undefined;
  let action: ToolDisplayAction = "tool";
  let locationCard = false;
  let input: Record<string, unknown> = {};
  if (report?.kind === "web") {
    toolName = "web_search";
    action = "web_search";
    input = {
      type:
        report.action === "open"
          ? "open_page"
          : report.action === "find"
            ? "find_in_page"
            : "search",
      query: report.query,
      url: report.url,
    };
  } else if (report?.kind === "command") {
    toolName = names.exec_command;
    action = "command";
    input = { command: report.command };
  } else if (report?.kind === "file") {
    toolName =
      report.action === "read"
        ? names.read_file
        : report.action === "list"
          ? names.list_files
          : names.grep_files;
    action = report.action;
    input = { path, pattern: report.query };
  } else if (multiple) {
    // A single patch can affect many files. Don't count it as one file.
    title = running
      ? "Editing files"
      : status === "completed"
        ? "Edited files"
        : "Edit files";
    action = "edit";
  } else if (report?.kind === "edit") {
    toolName =
      fileTools.get(title) === names.write_file
        ? names.write_file
        : names.edit_file;
    action = "edit";
    input = { path };
  } else if (report?.kind === "skill") {
    toolName = "skill";
    action = "skill";
    input = { name: report.name };
  } else if (grida) {
    toolName = name === "workbench_list_tabs" ? names.surface_list_open : name;
  } else if (report?.kind === "tools") {
    toolName = "tool_search";
    action = "tool_search";
    input = { query: report.query };
  } else if (report?.kind === "agents") {
    title =
      agentTitles[report.action][running ? 1 : status === "completed" ? 2 : 0];
  } else if (report?.kind === "review") {
    title = "Safety review";
  } else if (report?.kind === "wait") {
    title = running ? "Waiting" : status === "completed" ? "Waited" : "Wait";
  } else if (report?.kind === "mcp" || report?.kind === "other") {
    title = report.name
      .replace(/[_-]+/g, " ")
      .replace(/^./, (letter) => letter.toUpperCase());
  } else if (title === "WebSearch" || title === "Web search") {
    toolName = "web_search";
    action = "web_search";
  } else if (
    kind === "execute" ||
    title === "Bash" ||
    title === "Run command"
  ) {
    toolName = names.exec_command;
    action = "command";
  } else {
    if (kind === "read" || kind === "edit" || kind === "search") action = kind;
    // A search with no location might have been a web search. A list of
    // locations doesn't tell us how many files were actually changed.
    if (path) {
      toolName = fileTools.get(title);
      if (!toolName && kind === "read") toolName = names.read_file;
      if (!toolName && kind === "edit") toolName = names.edit_file;
      if (!toolName && kind === "search") toolName = names.grep_files;
      locationCard = !!toolName;
    }
  }

  const base = {
    type: "dynamic-tool" as const,
    toolName: toolName ?? "tool",
    toolCallId: tool.id,
    input: locationCard ? { path } : input,
  };
  const entry: ToolCallEntry = running
    ? { ...base, state: "input-available" }
    : status === "failed"
      ? { ...base, state: "output-error", errorText: "" }
      : {
          ...base,
          state: "output-available",
          output:
            report?.kind === "command"
              ? { exit_code: report.exitCode }
              : undefined,
        };
  const description =
    toolName && !unconfirmed ? toolDisplay.describe(entry) : undefined;
  // Preserve specific Grida verbs (e.g. "Capture page") when the shared
  // vocabulary knows only that this is a desktop tool.
  const semantic =
    description &&
    description.action !== "desktop_tool" &&
    description.action !== "tool";
  const showPath =
    locationCard ||
    (path &&
      (report?.kind === "edit" ||
        (report?.kind === "file" && report.action === "read")));
  return {
    tool,
    report,
    title: semantic
      ? [description.title, showPath && description.detail]
          .filter(Boolean)
          .join(" · ")
      : title,
    action: description?.action ?? action,
    running,
    unconfirmed,
    entry: unconfirmed || multiple ? undefined : entry,
    card: locationCard && !unconfirmed ? entry : undefined,
    known: !!description && description.action !== "tool",
    failed: status === "failed",
    semantic,
  };
}

type Activity = ReturnType<typeof activity>;

function hasDetail(report: ToolReport) {
  switch (report.kind) {
    case "web":
      return !!(report.query || report.url || report.hits);
    case "file":
      return !!(report.query || report.path);
    case "agents":
      return !!report.count;
    case "tools":
      return !!report.query;
    case "review":
      return !!(report.status || report.reason || report.risk);
    case "wait":
      return report.durationMs !== undefined;
    case "command":
      return (
        !!(report.command || report.output) || report.exitCode !== undefined
      );
    default:
      return true;
  }
}

function ToolRow({ row }: { row: Activity }) {
  const { tool, running, failed, unconfirmed, card, title, action } = row;
  const { detail } = tool;
  const { report } = row;
  const single = tool.locations?.length === 1 ? tool.locations[0] : undefined;
  const locations = tool.locations?.filter(
    ({ path, line }) =>
      (line !== undefined && !single) ||
      !(
        (report?.kind === "file" && report.path === path) ||
        (report?.kind === "edit" &&
          report.files.some((file) => file.path === path))
      )
  );
  const showReport = report && hasDetail(report);
  const line = card || !locations?.length ? single?.line : undefined;
  return (
    <ActivityGroupView
      action={action}
      title={title}
      shimmer={running}
      status={
        unconfirmed ? (
          <span>Unconfirmed</span>
        ) : (
          failed &&
          !row.semantic && <span className="text-destructive">Failed</span>
        )
      }
    >
      {detail || locations?.length || showReport ? (
        <div className="space-y-1 text-[11px] text-muted-foreground">
          {detail && <div>{detail}</div>}
          {showReport && <ToolReportContent report={report} />}
          {card ? (
            <ToolCardContent entry={card} />
          ) : (
            locations?.map(({ path, line }, index) => (
              <div key={index} className="truncate font-mono" title={path}>
                {path}
                {line !== undefined && `:${line}`}
              </div>
            ))
          )}
          {line !== undefined && <div>Line {line}</div>}
        </div>
      ) : null}
    </ActivityGroupView>
  );
}

export function TranscriptTools({
  tools,
  active,
}: {
  tools: TranscriptActivity.Tool[];
  active: boolean;
}) {
  const rows = tools.map((tool) => activity(tool, active));
  if (rows.length === 1) return <ToolRow row={rows[0]} />;

  const entries = rows.flatMap(({ entry }) => (entry ? [entry] : []));
  // Never count an interrupted call as a success. Old transcripts can
  // contain only titles, with no basis for a more specific summary.
  const group =
    entries.length === rows.length && rows.some((row) => row.known)
      ? toolDisplay.group(entries)
      : undefined;
  const failed = rows.filter((row) => row.failed).length;
  const unconfirmed = rows.some((row) => row.unconfirmed);
  return (
    <ActivityGroupView
      action={group?.action ?? "tool"}
      title={group?.summary ?? `${rows.length} tool calls`}
      shimmer={rows.some((row) => row.running)}
      status={
        !group && (
          <>
            {failed > 0 && (
              <span className="shrink-0 text-destructive">{failed} failed</span>
            )}
            {unconfirmed && <span>Unconfirmed</span>}
          </>
        )
      }
    >
      {rows.map((row) => (
        <ToolRow key={row.tool.id} row={row} />
      ))}
    </ActivityGroupView>
  );
}
