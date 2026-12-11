import { chat_vocabulary } from "@/lib/agent-chat/chat-vocabulary";
import { getToolName } from "ai";
import type { ToolCallEntry } from "@/lib/agent-chat/types";
import type { NativeChatCommandAction } from "@grida/desktop-bridge";
import { SurfaceToolCall } from "./surface-tool";

const GENERATE_IMAGE = "generate_image";
const SKILL = "skill";

export type ToolDisplayAction =
  | "read"
  | "edit"
  | "write"
  | "list"
  | "web_search"
  | "search"
  | "tool_search"
  | "pick_references"
  | "view_image"
  | "generate_image"
  | "generate_video"
  | "plan"
  | "command"
  | "process"
  | "question"
  | "skill"
  | "open_tab"
  | "list_tabs"
  | "desktop_tool"
  | "tool";

export type ToolDisplayTone = "running" | "ok" | "warn" | "error";

export type ToolDisplayDescription = {
  action: ToolDisplayAction;
  title: string;
  detail?: string;
  target?: string;
  tone: ToolDisplayTone;
};

export namespace toolDisplay {
  export function describe(entry: ToolCallEntry): ToolDisplayDescription {
    const toolName = getToolName(entry);
    const input = readToolInput(entry);
    const args = asRecord(input);
    const path = stringValue(args.path);
    const tone = describeTone(entry);

    switch (toolName) {
      case "wait_agent":
        return {
          action: "tool",
          title: tone === "running" ? "Waiting for agents" : "Finished waiting",
          tone,
        };

      case chat_vocabulary.TOOL_NAMES.read_file:
        return {
          action: "read",
          title: describeTitle(
            tone,
            "Reading file",
            "Read file",
            "Failed to read file"
          ),
          detail: shortPath(path),
          target: path,
          tone,
        };

      case chat_vocabulary.TOOL_NAMES.edit_file:
        return {
          action: "edit",
          title: describeTitle(
            tone,
            "Editing file",
            "Edited file",
            "Failed to edit file"
          ),
          detail: describeEditDetail(entry, path),
          target: path,
          tone,
        };

      case chat_vocabulary.TOOL_NAMES.write_file:
        return {
          action: "write",
          title: describeTitle(
            tone,
            "Writing file",
            "Wrote file",
            "Failed to write file"
          ),
          detail: shortPath(path),
          target: path,
          tone,
        };

      case chat_vocabulary.TOOL_NAMES.list_files:
        return {
          action: "list",
          title: describeTitle(
            tone,
            "Listing files",
            "Listed files",
            "Failed to list files"
          ),
          detail: describeListDetail(entry),
          tone,
        };

      case "web_search": {
        const queries = Array.isArray(args.queries)
          ? args.queries
              .filter((q): q is string => typeof q === "string")
              .join(", ")
          : undefined;
        const label: [string, string, string] =
          args.type === "open_page"
            ? ["Opening web page", "Opened web page", "Couldn't open web page"]
            : args.type === "find_in_page"
              ? ["Searching page", "Searched page", "Couldn't search page"]
              : ["Searching the web", "Searched the web", "Web search failed"];
        return {
          action: "web_search",
          title: describeTitle(tone, ...label),
          detail:
            stringValue(args.query) ||
            queries ||
            stringValue(args.pattern) ||
            stringValue(args.url),
          tone,
        };
      }
      case chat_vocabulary.TOOL_NAMES.grep_files:
        return {
          action: "search",
          title: describeTitle(
            tone,
            "Searching files",
            "Searched files",
            "Failed to search files"
          ),
          detail: stringValue(args.pattern),
          tone,
        };

      case "tool_search":
        return {
          action: "tool_search",
          title: describeTitle(
            tone,
            "Searching tools",
            "Searched tools",
            "Failed to search tools"
          ),
          detail: stringValue(args.query),
          tone,
        };

      case chat_vocabulary.TOOL_NAMES.todo_write:
        return {
          action: "plan",
          title: describeTitle(
            tone,
            "Updating plan",
            "Updated plan",
            "Failed to update plan"
          ),
          detail: describeTodosDetail(entry),
          tone,
        };

      case chat_vocabulary.TOOL_NAMES.view_image:
        return {
          action: "view_image",
          title: describeTitle(
            tone,
            "Viewing image",
            "Viewed image",
            "Failed to view image"
          ),
          detail: shortPath(path),
          target: path,
          tone,
        };

      case GENERATE_IMAGE:
        return {
          action: "generate_image",
          title: describeTitle(
            tone,
            "Generating image",
            "Generated image",
            "Failed to generate image"
          ),
          detail: describeGenerationDetail(entry),
          tone,
        };

      case "generate_video":
        return {
          action: "generate_video",
          title: describeTitle(
            tone,
            "Generating video",
            "Generated video",
            "Failed to generate video"
          ),
          detail: describeGenerationDetail(entry),
          tone,
        };

      case chat_vocabulary.TOOL_NAMES.write_stdin: {
        const action = stringValue(args.description) ?? "used process";
        return {
          action: "process",
          title: describeTitle(
            tone,
            capitalize(action),
            capitalize(action),
            "Process input failed"
          ),
          tone,
        };
      }

      case chat_vocabulary.TOOL_NAMES.exec_command:
        return describeCommand(entry, tone);

      case "question":
      case "question_async":
        return {
          action: "question",
          title: describeTitle(
            tone,
            "Asking you",
            "Asked you",
            "Failed to ask you"
          ),
          detail: describeQuestionDetail(entry),
          tone,
        };

      case SKILL:
      case "read_skill":
        return {
          action: "skill",
          title: describeTitle(
            tone,
            "Loading skill",
            "Loaded skill",
            "Failed to load skill"
          ),
          detail: stringValue(args.name),
          tone,
        };

      case chat_vocabulary.TOOL_NAMES.design_search:
        return {
          action: "pick_references",
          title: describeTitle(
            tone,
            "Picking references",
            "Picked references",
            "Failed to pick references"
          ),
          // The tool input is only the picker's starting point: the user may
          // refine it repeatedly before choosing references. Keep that context
          // while pending, but don't attribute the final picks to that query.
          detail:
            tone === "running"
              ? chat_vocabulary.initialSearchQuery(args)
              : undefined,
          tone,
        };

      case chat_vocabulary.TOOL_NAMES.surface_open: {
        const surface = SurfaceToolCall.from(entry);
        const surfaceTone =
          surface?.data.kind === "open" &&
          surface.data.requested === false &&
          tone === "ok"
            ? "warn"
            : tone;
        return {
          action: "open_tab",
          title: describeTitle(
            surfaceTone,
            "Opening tab",
            "Opened tab",
            "Couldn’t open tab"
          ),
          detail:
            surface?.data.kind === "open"
              ? shortPath(surface.data.path)
              : undefined,
          target: surface?.data.kind === "open" ? surface.data.path : undefined,
          tone: surfaceTone,
        };
      }

      case chat_vocabulary.TOOL_NAMES.surface_list_open: {
        const surface = SurfaceToolCall.from(entry);
        const open = surface?.data.kind === "list" ? surface.data.open : null;
        return {
          action: "list_tabs",
          title: describeTitle(
            tone,
            "Checking open tabs",
            "Checked open tabs",
            "Couldn’t check open tabs"
          ),
          detail:
            open === null
              ? undefined
              : open.length === 0
                ? "No tabs open"
                : `${open.length} ${pluralize("tab", open.length)}`,
          tone,
        };
      }

      default:
        return {
          action:
            toolName.startsWith("workbench_") || toolName.startsWith("browser_")
              ? "desktop_tool"
              : "tool",
          title: describeTitle(tone, "Using tool", "Used tool", "Tool failed"),
          detail: toolName,
          tone,
        };
    }
  }

  /** Ranked by call frequency, then by the most recent occurrence on ties. */
  export function group(entries: ReadonlyArray<ToolCallEntry>): {
    action: ToolDisplayAction;
    summary: string;
  } {
    const ranking = new Map<
      ToolDisplayAction,
      { count: number; last: number }
    >();
    const counts = new Map<ToolDisplayAction, number>();
    const files = new Map<ToolDisplayAction, Set<string>>();
    const runningCounts = new Map<ToolDisplayAction, number>();
    const failedCounts = new Map<ToolDisplayAction, number>();
    entries.forEach((entry, index) => {
      const desc = describe(entry);
      ranking.set(desc.action, {
        count: (ranking.get(desc.action)?.count ?? 0) + 1,
        last: index,
      });
      const count =
        desc.action === "question"
          ? asArray(asRecord(readToolInput(entry)).questions)?.length || 1
          : 1;
      if (desc.tone === "running") {
        runningCounts.set(
          desc.action,
          (runningCounts.get(desc.action) ?? 0) + count
        );
      } else if (desc.tone === "warn" || desc.tone === "error") {
        failedCounts.set(desc.action, (failedCounts.get(desc.action) ?? 0) + 1);
      } else if (isFileAction(desc.action) && desc.target) {
        const targets = files.get(desc.action) ?? new Set<string>();
        targets.add(desc.target);
        files.set(desc.action, targets);
      } else {
        counts.set(desc.action, (counts.get(desc.action) ?? 0) + count);
      }
    });
    for (const [action, targets] of files) {
      counts.set(action, (counts.get(action) ?? 0) + targets.size);
    }
    const actions = [...ranking]
      .sort(([, a], [, b]) => b.count - a.count || b.last - a.last)
      .map(([action]) => action);
    const clauses: string[] = [];
    for (const action of actions) {
      const [done, running, failed] = GROUP_VERBS[action];
      pushGroupClause(clauses, counts, action, done);
      if (action === "tool") {
        pushStatusClause(clauses, runningCounts.get(action) ?? 0, "running");
        pushStatusClause(clauses, failedCounts.get(action) ?? 0, "failed");
      } else {
        pushGroupClause(clauses, runningCounts, action, running);
        pushGroupClause(clauses, failedCounts, action, `failed to ${failed}`);
      }
    }
    return {
      action: actions[0] ?? "tool",
      summary: clauses.length
        ? capitalize(clauses.join(", "))
        : "No tool calls",
    };
  }

  export function summarize(entries: ReadonlyArray<ToolCallEntry>): string {
    return group(entries).summary;
  }
}

const GROUP_VERBS: Record<
  ToolDisplayAction,
  readonly [string, string, string]
> = {
  edit: ["edited", "editing", "edit"],
  write: ["wrote", "writing", "write"],
  read: ["read", "reading", "read"],
  generate_image: ["generated", "generating", "generate"],
  generate_video: ["generated", "generating", "generate"],
  view_image: ["viewed", "viewing", "view"],
  pick_references: ["picked", "picking", "pick"],
  search: ["searched", "searching", "search"],
  web_search: ["searched", "searching", "search"],
  tool_search: ["searched", "searching", "search"],
  list: ["listed", "listing", "list"],
  command: ["ran", "running", "run"],
  process: ["used", "using", "use"],
  plan: ["updated", "updating", "update"],
  question: ["asked", "asking", "ask"],
  skill: ["loaded", "loading", "load"],
  open_tab: ["opened", "opening", "open"],
  list_tabs: ["checked", "checking", "check"],
  desktop_tool: ["used", "using", "use"],
  tool: ["used", "using", "use"],
};

function pushGroupClause(
  clauses: string[],
  counts: Map<ToolDisplayAction, number>,
  action: ToolDisplayAction,
  verb: string
) {
  if (
    action === "web_search" ||
    action === "tool_search" ||
    action === "search" ||
    action === "list"
  ) {
    const count = counts.get(action);
    if (count) {
      const target =
        action === "web_search"
          ? "the web"
          : action === "tool_search"
            ? "tools"
            : "files";
      const clause = `${verb} ${target}`;
      clauses.push(count === 1 ? clause : `${clause} ${count} times`);
    }
  } else if (action === "pick_references")
    pushReferencePickerClause(clauses, counts, verb);
  else if (action === "list_tabs") pushTabsCheckClause(clauses, counts, verb);
  else pushClause(clauses, counts, action, verb);
}

function pushReferencePickerClause(
  clauses: string[],
  counts: Map<ToolDisplayAction, number>,
  verb: string
) {
  if (!counts.has("pick_references")) return;
  clauses.push(`${verb} references`);
}

function pushTabsCheckClause(
  clauses: string[],
  counts: Map<ToolDisplayAction, number>,
  verb: string
) {
  const count = counts.get("list_tabs");
  if (!count) return;
  clauses.push(
    count === 1 ? `${verb} open tabs` : `${verb} open tabs ${count} times`
  );
}

function describeTitle(
  tone: ToolDisplayTone,
  running: string,
  succeeded: string,
  failed: string
): string {
  if (tone === "running") return running;
  return tone === "ok" ? succeeded : failed;
}

function isFileAction(action: ToolDisplayAction): boolean {
  return action === "read" || action === "edit" || action === "write";
}

function pushClause(
  clauses: string[],
  counts: Map<ToolDisplayAction, number>,
  action: ToolDisplayAction,
  verb: string,
  nounOverride?: string
) {
  const count = counts.get(action);
  if (!count) return;
  const noun = nounOverride ?? nounForAction(action);
  clauses.push(`${verb} ${count} ${pluralize(noun, count)}`);
}

function pushStatusClause(
  clauses: string[],
  count: number,
  status: "running" | "failed"
) {
  if (count === 0) return;
  clauses.push(`${count} ${pluralize("tool", count)} ${status}`);
}

function nounForAction(action: ToolDisplayAction): string {
  switch (action) {
    case "read":
    case "edit":
    case "write":
      return "file";
    case "web_search":
      return "web search";
    case "search":
      return "search";
    case "tool_search":
      return "tool search";
    case "pick_references":
      return "reference";
    case "view_image":
    case "generate_image":
      return "image";
    case "generate_video":
      return "video";
    case "list":
      return "listing";
    case "command":
      return "command";
    case "process":
      return "process";
    case "plan":
      return "plan update";
    case "question":
      return "question";
    case "skill":
      return "skill";
    case "open_tab":
      return "tab";
    case "list_tabs":
      return "tab check";
    case "desktop_tool":
      return "desktop tool";
    case "tool":
      return "tool call";
  }
}

function pluralize(noun: string, count: number): string {
  if (count === 1) return noun;
  if (noun === "search") return "searches";
  if (noun === "process") return "processes";
  return `${noun}s`;
}

function capitalize(value: string): string {
  return value.length === 0 ? value : value[0].toUpperCase() + value.slice(1);
}

function describeTone(entry: ToolCallEntry): ToolDisplayTone {
  if (isActive(entry)) return "running";
  if (entry.state === "output-error" || entry.state === "output-denied") {
    return "error";
  }
  const output = readToolOutput(entry);
  if (
    output &&
    typeof output === "object" &&
    (output as { ok?: boolean }).ok === false
  ) {
    return "warn";
  }
  return "ok";
}

function describeEditDetail(
  entry: ToolCallEntry,
  path?: string
): string | undefined {
  const result = asRecord(readToolOutput(entry));
  const occurrences = numberValue(result.occurrences);
  const base = shortPath(path);
  if (!base) return occurrences ? `${occurrences} occurrences` : undefined;
  if (!occurrences || occurrences <= 1) return base;
  return `${base}, ${occurrences} occurrences`;
}

function describeListDetail(entry: ToolCallEntry): string | undefined {
  const entries = asArray(asRecord(readToolOutput(entry)).files);
  if (!entries) return undefined;
  // A listing marks each folder with a trailing slash.
  const folders = entries.filter(
    (name) => typeof name === "string" && name.endsWith("/")
  ).length;
  const files = entries.length - folders;
  const parts = [
    ...(files || !folders ? [`${files} ${pluralize("file", files)}`] : []),
    ...(folders ? [`${folders} ${pluralize("folder", folders)}`] : []),
  ];
  return parts.join(", ");
}

function describeTodosDetail(entry: ToolCallEntry): string | undefined {
  const argsTodos = asArray(asRecord(readToolInput(entry)).todos);
  const result = asRecord(readToolOutput(entry));
  const resultTodos = asArray(result.todos);
  const count =
    numberValue(result.count) ?? resultTodos?.length ?? argsTodos?.length;
  if (count === undefined) return undefined;
  return `${count} ${pluralize("item", count)}`;
}

function describeQuestionDetail(entry: ToolCallEntry): string | undefined {
  const input = asRecord(readToolInput(entry));
  const prompt = stringValue(input.question);
  if (prompt) return prompt;
  const questions = asArray(input.questions);
  if (!questions || questions.length === 0) return undefined;
  if (questions.length === 1) {
    return stringValue(asRecord(questions[0]).question);
  }
  return `${questions.length} questions`;
}

function describeCommand(
  entry: ToolCallEntry,
  tone: ToolDisplayTone
): ToolDisplayDescription {
  const result = asRecord(readToolOutput(entry));
  const exitCode = numberValue(result.exit_code);
  if (exitCode !== undefined && exitCode !== 0) tone = "error";
  const activity = entry.commandActivity;
  if (!activity?.actions.length || result.process_id !== undefined) {
    return {
      action: "command",
      title: describeTitle(
        tone,
        "Running command",
        "Ran command",
        "Command failed"
      ),
      detail: describeCommandDetail(entry),
      tone,
    };
  }

  const stoppedTitle =
    activity.outcome === "cancelled"
      ? "Command stopped"
      : activity.outcome === "uncertain"
        ? "Command outcome unconfirmed"
        : undefined;
  const actions = activity.actions.map(describeCommandAction);
  const firstAction = activity.actions[0];
  const piped = "piped" in firstAction && firstAction.piped === true;
  if (actions.length === 1 && !piped && !stoppedTitle) {
    const commandAction = activity.actions[0];
    const { action, target, intent, running, succeeded } = actions[0];
    return {
      action,
      title: `${describeTitle(tone, running, succeeded, `Failed to ${intent}`)} ${target}`,
      ...(commandAction.kind === "read" && {
        target: commandReadTarget(entry, commandAction.path),
      }),
      tone,
    };
  }

  // A command has one outcome, even when the input contains several actions.
  // Some of those actions may have been skipped by shell control flow.
  return {
    action: "command",
    title:
      stoppedTitle ??
      describeTitle(
        tone,
        "Exploring files",
        piped && actions.length === 1 ? "Ran command" : "Explored files",
        "Command failed"
      ),
    detail: actions
      .map(({ intent, target }) => `${intent} ${target}`)
      .join(", "),
    tone,
  };
}

function commandReadTarget(entry: ToolCallEntry, path: string): string {
  if (path.startsWith("/")) return path;
  const input = asRecord(readToolInput(entry));
  const workdir = stringValue(input.workdir);
  const directory = stringValue(input.directory);
  return workdir || directory
    ? `${workdir ?? ""}\0${directory ?? ""}\0${path}`
    : path;
}

function describeCommandAction(action: NativeChatCommandAction): {
  action: "read" | "list" | "search";
  target: string;
  intent: string;
  running: string;
  succeeded: string;
} {
  switch (action.kind) {
    case "read":
      return {
        action: "read",
        target: shortPath(action.path) ?? action.path,
        intent: "read",
        running: "Reading",
        succeeded: "Read",
      };
    case "list_files":
      return {
        action: "list",
        target: action.path ? `files in ${action.path}` : "files",
        intent: "list",
        running: "Listing",
        succeeded: "Listed",
      };
    case "search":
      return {
        action: "search",
        target: action.path
          ? `${action.query} in ${action.path}`
          : action.query,
        intent: "search for",
        running: "Searching for",
        succeeded: "Searched for",
      };
  }
}

function describeCommandDetail(entry: ToolCallEntry): string | undefined {
  const args = asRecord(readToolInput(entry));
  const description = stringValue(args.description);
  if (description) return description;
  const command = stringValue(args.command);
  const argv = asArray(args.args)
    ?.filter((item): item is string => typeof item === "string")
    .join(" ");
  if (!command) return undefined;
  return argv ? `${command} ${argv}` : command;
}

function describeGenerationDetail(entry: ToolCallEntry): string | undefined {
  const args = asRecord(readToolInput(entry));
  const prompt = stringValue(args.prompt);
  if (prompt) return prompt;
  return shortPath(stringValue(asRecord(readToolOutput(entry)).path));
}

function isActive(entry: ToolCallEntry): boolean {
  return (
    entry.state === "input-streaming" ||
    entry.state === "input-available" ||
    entry.state === "approval-requested" ||
    entry.state === "approval-responded"
  );
}

function readToolInput(entry: ToolCallEntry): unknown {
  return "input" in entry ? entry.input : undefined;
}

function readToolOutput(entry: ToolCallEntry): unknown {
  return "output" in entry ? entry.output : undefined;
}

function shortPath(path?: string): string | undefined {
  if (!path) return undefined;
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}
