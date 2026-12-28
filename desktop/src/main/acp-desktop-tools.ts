// GRIDA-SEC-004 / GRIDA-SEC-016 — only the project document supplies tools.
// The adapter receives ordinary MCP schemas, never a renderer or a host handle.
import { randomUUID } from "node:crypto";
import { DesktopWorkbenchTools } from "./desktop-workbench-tools";
import type { AcpMcpTools } from "./acp-client";
import type { AcpExtensions } from "./acp-extensions";
import type { AcpSelectionHost } from "./acp-selection-host";
import type { BrowserAutomationTarget } from "./browser-host";
import { DesktopBrowserMcp } from "./desktop-browser-mcp";
import type { DesktopBrowserToolLease } from "./desktop-browser-tools";
import { DesktopSelectedSvgSelection } from "./desktop-selected-svg-selection";
import { NativeDesktopTools } from "./native-desktop-tools";

type Capture = Awaited<ReturnType<AcpSelectionHost["capture"]>>;
type Owner = {
  root: string;
  browser?: () => DesktopBrowserToolLease | undefined;
  selection?: AcpSelectionHost;
  check(): Promise<void>;
};
type Turn = {
  lease?: DesktopBrowserToolLease;
  tools: readonly NativeDesktopTools.Tool[];
  signal: AbortSignal;
  presentation: AbortController;
  writes: AbortController;
};
type Review = (title: string, signal: AbortSignal) => Promise<boolean>;

function failed(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

function selectionTools(capture?: Capture) {
  return DesktopSelectedSvgSelection.bind(
    capture?.targetId ?? "",
    capture?.deliver ?? (async () => ({ kind: "unavailable" })),
    { subject: capture?.subject, supportsText: true }
  );
}

function fileTarget(root: string, name: string, args: Record<string, unknown>) {
  if (
    name !== "workbench_show" ||
    !args.target ||
    typeof args.target !== "object"
  )
    return;
  const target = args.target as Record<string, unknown>;
  if (target.kind === "file" && typeof target.path === "string") {
    const path = DesktopWorkbenchTools.editorPath(root, target.path);
    if (path) return { ...args, target: { ...target, path } };
  }
}

function httpOrigin(value: unknown) {
  if (typeof value !== "string") return;
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:")
      return url.origin;
  } catch {
    return;
  }
}

function reviewFor(
  name: string,
  args: Record<string, unknown>,
  lease?: DesktopBrowserToolLease,
  reviewedOrigin?: string
) {
  const target = args.target as Record<string, unknown> | undefined;
  const tabs = DesktopBrowserMcp.hasDefinition(name)
    ? lease?.workbench?.tabs()?.tabs
    : undefined;
  const page = tabs?.find((tab) => tab.tabId === (target?.tabId ?? args.tabId));
  const origin = reviewedOrigin ?? httpOrigin(page?.url);
  const subject = origin ? "the page at " + origin : "this browser page";
  switch (name) {
    case "browser_help":
    case "svg_read_selected_text":
    case "svg_inspect_selection":
    case "read_skill":
      return;
    case "workbench_list_tabs":
      return tabs?.length === 0
        ? undefined
        : "Share the titles and addresses of open browser tabs?";
    case "svg_set_selection_opacity":
      return typeof args.opacity === "number"
        ? "Set the selection’s opacity to " +
            Number((args.opacity * 100).toFixed(3)) +
            "%?"
        : "Change the selection’s opacity?";
    case "svg_replace_selected_text":
      return "Replace the selected text in the editor?";
    case DesktopBrowserMcp.closeTabName:
      return "Close " + subject + "?";
    case "workbench_show": {
      const focus = args.presentation === "focus";
      if (target?.kind === "file")
        return focus
          ? "Show this file and bring Grida to the front?"
          : undefined;
      if (target?.kind === "url")
        return (
          "Open " +
          (httpOrigin(target.url) ?? "this URL") +
          (focus ? " and bring Grida to the front?" : " in Grida?")
        );
      return focus
        ? "Show this tab and bring Grida to the front?"
        : "Show this tab in Grida?";
    }
    case "browser_open":
      return (
        "Open " + (httpOrigin(args.url) ?? "this URL") + " in the background?"
      );
    case "browser_close":
      return "Close this background page?";
    case "browser_capture":
      return "Take a screenshot of " + subject + "?";
    case "browser_snapshot":
      return "Read " + subject + "?";
    case "browser_diagnostics":
      return "Read console messages and errors from " + subject + "?";
    case "browser_evaluate":
      return (
        "Run JavaScript on " +
        subject +
        "? This can read or change its contents."
      );
    case "browser_wait":
      return "Check the contents of " + subject + "?";
    case "browser_navigate": {
      const action = args.action as
        | { kind?: unknown; url?: unknown }
        | undefined;
      switch (action?.kind) {
        case "goto":
          return (
            "Navigate " +
            subject +
            " to " +
            (httpOrigin(action.url) ?? "a new address") +
            "?"
          );
        case "back":
          return "Go back on " + subject + "?";
        case "forward":
          return "Go forward on " + subject + "?";
        case "reload":
          return "Reload " + subject + "?";
        case "stop":
          return "Stop loading " + subject + "?";
        default:
          return "Navigate " + subject + "?";
      }
    }
    case "browser_action": {
      const action = (args.action as { kind?: unknown } | undefined)?.kind;
      const label =
        action === "click"
          ? "Click an element"
          : action === "fill"
            ? "Fill a field"
            : action === "press"
              ? "Press a key"
              : action === "select"
                ? "Choose an option"
                : action === "hover"
                  ? "Hover over an element"
                  : action === "scroll"
                    ? "Scroll"
                    : "Interact";
      return label + " on " + subject + "?";
    }
    default:
      return "Use this tool in Grida?";
  }
}

/** Definitions last for a connection. Rights are captured afresh on Send. */
export class AcpDesktopTools implements AcpMcpTools {
  private lease?: DesktopBrowserToolLease;
  private turn?: Turn;
  readonly tools: AcpMcpTools["tools"];
  readonly instructions: string;
  constructor(
    private readonly host: Owner,
    private readonly extensions: AcpExtensions.Grant | undefined,
    private readonly review: Review
  ) {
    this.tools = [
      ...(host.browser ? DesktopBrowserMcp.bind(undefined, true) : []),
      ...(host.selection ? selectionTools() : []),
      ...(extensions?.tools ?? []),
    ].map(({ definition: { name, description, inputSchema } }) => ({
      name,
      description:
        name === "workbench_show"
          ? description +
            " Use a workspace-relative path like report.md or an absolute path inside this workspace."
          : description,
      inputSchema,
    }));
    this.instructions = [
      host.browser &&
        "Use workbench_show to present a project file or page in Grida. Use the browser tools for Grida browser tabs.",
      host.selection &&
        "For a selection in Grida use svg_inspect_selection first. Live edits are undoable and unsaved. Never substitute a disk edit for a stale selection.",
      extensions?.instructions,
    ]
      .filter(Boolean)
      .join(" ");
  }

  /** Commands use the agent's PATH. Editor tools use a separate MCP link.
   * Losing either must leave the other available, including ordinary chat. */
  integrationNotice(connected: boolean) {
    const missing: string[] = [];
    if (!this.extensions) missing.push("bundled commands");
    else missing.push(...this.extensions.unavailable);
    if (this.tools.length && !connected) missing.push("Grida tools");
    return missing.length
      ? "This chat can’t use " + missing.join(", ") + "."
      : undefined;
  }

  begin(
    signal: AbortSignal,
    restriction?: "plan" | "read-only",
    capture?: Capture,
    attached = true
  ) {
    if (!attached || !this.lease?.ready()) {
      this.lease?.close();
      this.lease = attached ? this.host.browser?.() : undefined;
    }
    this.turn = {
      signal,
      presentation: new AbortController(),
      writes: new AbortController(),
      lease: this.lease,
      tools: [
        ...(this.lease ? DesktopBrowserMcp.bind(this.lease, true) : []),
        ...(capture ? selectionTools(capture) : []),
        ...(this.extensions?.tools ?? []),
      ],
    };
    if (restriction) this.restrict(restriction);
  }

  // An agent can enter Plan while a tool is waiting for consent. Withdraw
  // pending writes immediately. Only a new Send can renew them.
  restrict(mode: "plan" | "read-only") {
    this.turn?.writes.abort(mode);
  }

  end() {
    this.turn = undefined;
  }

  /** A different chat or document can never inherit a turn's editor and
   * browser authority. Project extensions have their own lifetime. */
  detachView() {
    this.turn?.presentation.abort();
    this.lease?.close();
    this.lease = undefined;
  }

  detach() {
    this.detachView();
    this.end();
  }

  close() {
    this.detach();
    this.extensions?.close();
  }

  async call(
    name: string,
    args: Record<string, unknown>,
    request: AbortSignal
  ) {
    const turn = this.turn;
    const tool = turn?.tools.find((item) => item.definition.name === name);
    if (!turn || !tool)
      return failed(
        name.startsWith("svg_")
          ? "No matching live SVG selection was attached to this message."
          : "Tool unavailable."
      );
    const browser = DesktopBrowserMcp.hasDefinition(name);
    const writes =
      tool.definition.annotations?.readOnlyHint !== true
        ? turn.writes.signal
        : undefined;
    const restricted = () =>
      failed(
        writes?.reason === "plan"
          ? "This action is unavailable in Plan mode."
          : "This action is unavailable in read-only mode."
      );
    if (writes?.aborted) return restricted();
    const signals = [turn.signal, request];
    if (writes) signals.push(writes);
    if (browser || name.startsWith("svg_"))
      signals.push(turn.presentation.signal);
    const signal = AbortSignal.any(signals);
    const current = async () => {
      await this.host.check();
      return (
        this.turn === turn &&
        !signal.aborted &&
        (!browser || turn.lease?.ready())
      );
    };
    const expired = () =>
      failed("The project or tool changed. Check the result before retrying.");
    if (!(await current())) return expired();
    const file = fileTarget(this.host.root, name, args);
    if (
      name === "workbench_show" &&
      (args.target as { kind?: unknown } | undefined)?.kind === "file" &&
      !file
    )
      return failed("Use a file path inside the project.");
    const target =
      name === DesktopBrowserMcp.closeTabName
        ? { kind: "workbench" as const, tabId: args.tabId as string }
        : name.startsWith("browser_")
          ? (args.target as BrowserAutomationTarget | undefined)
          : undefined;
    const page = target && turn.lease?.reviewPage?.(target);
    if (target && !page) return expired();
    try {
      const review = reviewFor(name, args, turn.lease, page?.origin);
      if (review && !(await this.review(review, signal)))
        return writes?.aborted
          ? restricted()
          : failed("The user declined this action.");
      if (!(await current()) || (page && !page.current())) return expired();
      // Tabs may appear during the last project check even without a review.
      if (browser && reviewFor(name, args, turn.lease, page?.origin) !== review)
        return expired();
    } finally {
      page?.release();
    }
    const reply = await NativeDesktopTools.reply(
      {
        jsonrpc: "2.0",
        id: randomUUID(),
        method: "tools/call",
        params: {
          name,
          arguments: file ?? args,
          _meta: { "co.grida/definitionRevision": tool.revision },
        },
      },
      [tool],
      { signal, expiresAtMs: Date.now() + 30000 }
    );
    if (!(await current())) return expired();
    if (!reply || "error" in reply) return failed("Invalid tool request.");
    if (!Array.isArray(reply.result.content))
      return failed("Missing tool result.");
    const { content, structuredContent, isError } =
      reply.result as typeof reply.result & NativeDesktopTools.ToolResult;
    // Some clients only present text blocks, including for structured results.
    const blocks = [...content];
    if (structuredContent && !blocks.some((block) => block.type === "text"))
      blocks.push({ type: "text", text: JSON.stringify(structuredContent) });
    return { content: blocks, structuredContent, isError };
  }
}
