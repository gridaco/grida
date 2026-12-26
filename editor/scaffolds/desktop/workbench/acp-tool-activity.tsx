"use client";

import { ActivityGroupView, type ToolCallEntry } from "@/kits/agent-chat";
import { ToolCardContent } from "@/kits/agent-chat/tool-card";
import {
  toolDisplay,
  type ToolDisplayAction,
} from "@/kits/agent-chat/tool-display";
import type { AcpTool } from "@/lib/agent-chat/acp-contract";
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

function pending(tool: AcpTool) {
  return tool.status === "pending" || tool.status === "in_progress";
}

// Project only the operations reported by the host. An ACP title isn't a
// command, a search query or a result. Never pass it to a generic JSON card.
function activity(tool: AcpTool, active: boolean) {
  const { locations, status, kind } = tool;
  const path = locations?.length === 1 ? locations[0].path : undefined;
  const name = /^(?:mcp\.grida\.|mcp__grida__)(\w+)$/.exec(tool.title)?.[1];
  const grida = name && gridaActivity.get(name);
  const title = grida || (name ? "Grida tool" : tool.title);
  const unconfirmed = !active && pending(tool);
  const running = active && pending(tool);

  let toolName: string | undefined;
  let action: ToolDisplayAction = "tool";
  let locationCard = false;
  if (grida) {
    toolName = name === "workbench_list_tabs" ? names.surface_list_open : name;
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
    input: locationCard ? { path } : {},
  };
  const entry: ToolCallEntry = running
    ? { ...base, state: "input-available" }
    : status === "failed"
      ? { ...base, state: "output-error", errorText: "" }
      : { ...base, state: "output-available", output: undefined };
  const description =
    toolName && !unconfirmed ? toolDisplay.describe(entry) : undefined;
  // Preserve specific Grida verbs (e.g. "Capture page") when the shared
  // vocabulary knows only that this is a desktop tool.
  const semantic =
    description &&
    description.action !== "desktop_tool" &&
    description.action !== "tool";
  return {
    tool,
    title: semantic
      ? [description.title, locationCard && description.detail]
          .filter(Boolean)
          .join(" · ")
      : title,
    action: description?.action ?? action,
    running,
    unconfirmed,
    entry: unconfirmed ? undefined : entry,
    card: locationCard && !unconfirmed ? entry : undefined,
    known: !!description && description.action !== "tool",
    failed: status === "failed",
    semantic,
  };
}

type Activity = ReturnType<typeof activity>;

function ToolRow({ row }: { row: Activity }) {
  const { tool, running, failed, unconfirmed, card, title, action } = row;
  const { detail, locations } = tool;
  const line = card && locations?.[0].line;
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
      {detail || locations?.length ? (
        <div className="space-y-1 text-[11px] text-muted-foreground">
          {detail && <div>{detail}</div>}
          {card ? (
            <>
              <ToolCardContent entry={card} />
              {line !== undefined && <div>Line {line}</div>}
            </>
          ) : (
            locations?.map(({ path, line }, index) => (
              <div key={index} className="truncate font-mono" title={path}>
                {path}
                {line !== undefined && `:${line}`}
              </div>
            ))
          )}
        </div>
      ) : null}
    </ActivityGroupView>
  );
}

export function AcpToolActivity({
  tools,
  active,
}: {
  tools: AcpTool[];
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
