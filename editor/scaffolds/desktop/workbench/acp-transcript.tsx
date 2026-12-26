"use client";

import { EditorSelectionIndicator } from "@/kits/agent-chat/editor-selection-indicator";

import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
  type RefObject,
} from "react";
import { isSameDay } from "date-fns";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  GitForkIcon,
  LoaderCircleIcon,
  RotateCcwIcon,
  WrenchIcon,
} from "lucide-react";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
  useConversationContext,
} from "@app/ui/ai-elements/conversation";
import { MessageAction } from "@app/ui/ai-elements/message";
import { Shimmer } from "@app/ui/ai-elements/shimmer";
import type { NativeChatMessage } from "@grida/desktop-bridge";
import {
  ActivityGroupView,
  ChatMessageView,
  PendingTurnIndicator,
} from "@/kits/agent-chat";
import type {
  AcpMessage,
  AcpTool,
  AcpView,
} from "@/lib/agent-chat/acp-contract";
import { NativeChatFindHistory } from "@/lib/agent-chat/native-chat-find-history";
import { NativeChatOutline } from "@/lib/agent-chat/native-chat-outline";
import { turn_activity } from "@/lib/agent-chat/turn-activity";
import { AcpChatController } from "./acp-chat-controller";
import { ConversationNavigator } from "./conversation-navigator";
import { DeferredTranscript } from "./deferred-transcript";
import { NativeChatFind } from "./native-chat-find";
import { bindChatFindShortcut } from "./native-chat-find-shortcuts";
import { ReadingPosition } from "./native-conversation-navigator";
import { TurnTimeDivider } from "./native-turn-activity";
import layout from "./native-chat-layout.module.css";

type Row =
  | { kind: "message"; message: NativeChatMessage }
  | { kind: "tools"; tools: AcpTool[] };

// ACP stores a single text stream per reply. Break it only at recorded tool
// boundaries so the visible text, Find and navigator have identical anchors.
function split(message: AcpMessage): Row[] {
  const { id, role, text, tools } = message;
  const rows: Row[] = [];
  let start = 0;
  for (const tool of tools) {
    const end = Math.min(text.length, Math.max(start, tool.textOffset ?? 0));
    const before = text.slice(start, end);
    if (before.trim()) {
      rows.push({
        kind: "message",
        message: {
          messageId: id + ":" + start,
          role,
          text: before,
          phase: "progress",
        },
      });
    }
    const previous = rows.at(-1);
    if (previous?.kind === "tools") previous.tools.push(tool);
    else rows.push({ kind: "tools", tools: [tool] });
    start = end;
  }
  const answer = text.slice(start);
  if (answer.trim()) {
    rows.push({
      kind: "message",
      message: { messageId: id, role, text: answer },
    });
  }
  return rows;
}

// A local chat already contains its entire retained history. Find never
// opens a session, makes a request, or attempts to page past that history.
const localHistory = {
  createFindHistory: () =>
    new NativeChatFindHistory({
      boundary: () => ({
        scope: 0,
        before: null,
        waiting: false,
        incomplete: false,
      }),
      subscribe: () => () => {},
      page: async () => undefined,
      prepend: () => {},
    }),
};

export type AcpTranscriptHandle = { openFind(): void };
type Revision = { id: string; text: string };
type Fork = (messageId: string, text?: string) => void;

export function AcpTranscript({
  ref,
  pane,
  controller,
  state,
  view,
}: {
  ref: Ref<AcpTranscriptHandle>;
  pane: RefObject<HTMLDivElement | null>;
  controller: AcpChatController;
  state: AcpChatController.Snapshot;
  view: AcpView;
}) {
  const { messages, chatId, status } = view;
  const last = messages.at(-1);
  const running = status === "running";
  const working = running && !view.permissions.length;
  const locked =
    !!state.pending ||
    AcpChatController.busy(view) ||
    AcpChatController.tooLong(view.draft);
  const [edit, setEdit] = useState<Revision>();
  const [find, setFind] = useState<{
    restore: HTMLElement | null;
    reveal?: string;
  }>();
  const input = useRef<HTMLInputElement>(null);
  const earlierAnchor = useRef<number | null>(null);
  const [deferred] = useState(() => new DeferredTranscript());

  const openFind = useCallback(() => {
    if (!pane.current || pane.current.closest("[inert]")) return;
    if (input.current) {
      input.current.focus({ preventScroll: true });
      input.current.select();
      return;
    }
    const active = pane.current.ownerDocument.activeElement;
    setFind({
      restore:
        active instanceof HTMLElement && pane.current.contains(active)
          ? active
          : null,
    });
  }, [pane]);
  useImperativeHandle(ref, () => ({ openFind }), [openFind]);
  useEffect(() => {
    if (pane.current && messages.length)
      return bindChatFindShortcut(pane.current, openFind);
  }, [pane, openFind, messages.length]);
  const revealMatch = useCallback((reveal?: string) => {
    setFind((current) =>
      current && current.reveal !== reveal ? { ...current, reveal } : current
    );
  }, []);
  const dismiss = useCallback(() => setFind(undefined), []);
  const fork = useCallback<Fork>(
    (messageId, text) => {
      const snapshot = controller.read();
      if (
        snapshot.pending ||
        snapshot.view?.chatId !== chatId ||
        !AcpChatController.canFork(snapshot.view, messageId)
      )
        return;
      void controller.dispatch({
        type: "fork",
        chatId,
        messageId,
        ...(text !== undefined && { text }),
      });
    },
    [controller, chatId]
  );

  const forkable = useMemo(
    () => AcpChatController.forkableMessages(view),
    [view]
  );
  const rows = useMemo(() => messages.map(split), [messages]);
  const blocks = useMemo(
    () => rows.flat().filter((row) => row.kind === "message"),
    [rows]
  );
  return (
    <Conversation
      initial="instant"
      resize={running ? "smooth" : "instant"}
      className="min-h-0 flex-1"
    >
      <ConversationContent
        scrollbar="custom"
        scrollClassName="desktop-native-drag-scroll-viewport scroll-fade-y scroll-fade-4 scroll-py-5"
        className={`gap-4 pb-4 ${layout.contentInset} ${layout.transcript}`}
      >
        {messages.map((message, index) => {
          const active =
            message === last &&
            message.role === "assistant" &&
            (running || status === "stopping") &&
            !view.preparing;
          return (
            <TranscriptMessage
              key={message.id}
              message={message}
              rows={rows[index]}
              previous={messages[index - 1]}
              active={active}
              uncertain={message === last && status === "uncertain"}
              reveal={find?.reveal}
              dismiss={dismiss}
              edit={edit?.id === message.id ? edit.text : undefined}
              setEdit={setEdit}
              submitting={state.pending === "fork"}
              disabled={locked || (!!edit && edit.id !== message.id)}
              fork={forkable.has(message.id) ? fork : undefined}
            />
          );
        })}
        {working && (
          <PendingTurnIndicator
            key={last?.id}
            progress={JSON.stringify([last?.text.length, last?.tools])}
            immediate={
              last?.role !== "assistant" || (!last.text && !last.tools.length)
            }
          />
        )}
      </ConversationContent>
      <Navigator blocks={blocks} dismiss={dismiss} />
      <ConversationScrollButton working={working} />
      {find && pane.current && (
        <NativeChatFind
          controller={localHistory}
          pane={pane.current}
          input={input}
          deferred={deferred}
          blocks={blocks}
          editing={edit?.id}
          earlierAnchor={earlierAnchor}
          onReveal={revealMatch}
          onClose={() => {
            dismiss();
            if (find.restore?.isConnected)
              find.restore.focus({ preventScroll: true });
          }}
        />
      )}
    </Conversation>
  );
}

function Navigator({
  blocks,
  dismiss,
}: {
  blocks: readonly Extract<Row, { kind: "message" }>[];
  dismiss: () => void;
}) {
  const {
    scrollRef,
    contentRef,
    stopScroll,
    state: scroll,
  } = useConversationContext();
  const [outline] = useState(() => new NativeChatOutline());
  const [fits, setFits] = useState(false);
  const [active, setActive] = useState<string>();
  const entries = useMemo(
    () => (fits ? outline.entries(blocks.map(({ message }) => message)) : []),
    [fits, blocks, outline]
  );
  useLayoutEffect(() => {
    const root = scrollRef.current;
    const content = contentRef.current;
    if (!root || !content) return;
    const observer = new ResizeObserver(() => {
      const rem = parseFloat(
        getComputedStyle(content.ownerDocument.documentElement).fontSize
      );
      setFits(parseFloat(getComputedStyle(content).paddingLeft) >= 2.5 * rem);
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [contentRef, scrollRef]);
  useLayoutEffect(() => {
    if (entries.length < 2 || !scrollRef.current || !contentRef.current) return;
    const position = new ReadingPosition(
      scrollRef.current,
      contentRef.current,
      entries,
      () => scroll.isNearBottom,
      setActive
    );
    return () => position.dispose();
  }, [scroll, entries, contentRef, scrollRef]);
  return fits ? (
    <ConversationNavigator
      entries={entries}
      activeKey={active}
      onNavigate={(id) => {
        const root = scrollRef.current;
        const target = root?.querySelector<HTMLElement>(
          `[data-transcript-request="${CSS.escape(id)}"]`
        );
        if (!root || !target) return;
        dismiss();
        stopScroll();
        root.scrollTop +=
          target.getBoundingClientRect().top -
          root.getBoundingClientRect().top -
          24;
        setActive(id);
      }}
    />
  ) : null;
}

function TranscriptMessage({
  message,
  rows,
  previous,
  active,
  uncertain,
  reveal,
  dismiss,
  edit,
  setEdit,
  submitting,
  disabled,
  fork,
}: {
  message: AcpMessage;
  rows: Row[];
  previous?: AcpMessage;
  active: boolean;
  uncertain: boolean;
  reveal?: string;
  dismiss: () => void;
  edit?: string;
  setEdit: (draft?: Revision) => void;
  submitting: boolean;
  disabled: boolean;
  fork?: Fork;
}) {
  const [expanded, setExpanded] = useState(false);
  const { id, role, createdAtMs: start, completedAtMs: end, stopped } = message;
  const at = role === "user" ? start : end;
  const previousStart = previous?.createdAtMs;
  const previousEnd = previous?.completedAtMs;
  const divider =
    role === "user" &&
    start !== undefined &&
    previousStart !== undefined &&
    start >= previousStart &&
    (!isSameDay(start, previousStart) ||
      (previousEnd !== undefined && start - previousEnd >= 10 * 60_000));
  // Keep partial output in view. With no final answer, the work itself may
  // contain the only response. ACP doesn't provide a separate answer phase.
  const lastText = rows.findLastIndex((item) => item.kind === "message");
  const hasWork = message.tools.length > 0;
  const showHeader =
    role === "assistant" &&
    !active &&
    (stopped ||
      uncertain ||
      (hasWork && (end !== undefined || lastText === -1)));
  const canCollapse =
    showHeader &&
    !stopped &&
    !uncertain &&
    hasWork &&
    rows.at(-1)?.kind === "message";
  const revealing =
    canCollapse &&
    !!reveal &&
    rows.some(
      (row) =>
        row.kind === "message" &&
        row.message.messageId === reveal &&
        reveal !== id
    );
  const open = !canCollapse || expanded || revealing;
  const duration =
    start !== undefined && end !== undefined && end >= start
      ? end - start
      : null;
  const label = turn_activity.header(
    stopped ? "cancelled" : uncertain ? "uncertain" : "succeeded",
    duration
  );
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;

  return (
    <>
      {divider && <TurnTimeDivider atMs={start} />}
      {role === "user" && message.selectionLabel && (
        <div className="flex justify-end">
          <EditorSelectionIndicator label={message.selectionLabel} />
        </div>
      )}
      {showHeader && (
        <div className="flex items-center justify-between border-b pb-1">
          {canCollapse ? (
            <button
              type="button"
              aria-expanded={open}
              className="flex cursor-pointer items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => {
                if (revealing) dismiss();
                setExpanded(!open);
              }}
            >
              {label}
              <Chevron className="size-3.5" aria-hidden />
            </button>
          ) : (
            <p className="text-xs text-muted-foreground">{label}</p>
          )}
          {lastText === -1 && fork && (
            <MessageAction
              tooltip="Fork chat"
              disabled={disabled}
              onClick={() => fork(id)}
            >
              <GitForkIcon />
            </MessageAction>
          )}
        </div>
      )}
      {rows.map((row, index) => {
        if (!open && index !== rows.length - 1) return null;
        if (row.kind === "tools")
          return (
            <ToolRows
              key={"tool:" + row.tools[0].id}
              tools={row.tools}
              active={active}
            />
          );
        const { messageId, text } = row.message;
        const final = index === lastText;
        return (
          <Bubble
            key={messageId}
            id={messageId}
            sourceId={id}
            role={role}
            text={text}
            at={at}
            streaming={active}
            hidden={!final}
            reveal={reveal === messageId}
            edit={edit}
            setEdit={setEdit}
            disabled={disabled}
            submitting={submitting}
            fork={!active && final ? fork : undefined}
          />
        );
      })}
    </>
  );
}

// Snapshots arrive as cloned objects. Keep completed Markdown out of the
// render path while another reply streams or the composer draft changes.
const Bubble = memo(function Bubble({
  id,
  sourceId,
  role,
  text,
  at,
  streaming,
  hidden,
  reveal,
  edit,
  setEdit,
  submitting,
  disabled,
  fork,
}: {
  id: string;
  sourceId: string;
  role: AcpMessage["role"];
  text: string;
  at?: number;
  streaming: boolean;
  hidden: boolean;
  reveal: boolean;
  edit?: string;
  setEdit: (draft?: Revision) => void;
  submitting: boolean;
  disabled: boolean;
  fork?: Fork;
}) {
  const user = role === "user";
  const tooLong = edit !== undefined && AcpChatController.tooLong(edit);
  const forkCommand =
    edit !== undefined && /^\/fork(?:\s|$)/i.test(edit.trimStart());
  return (
    <ChatMessageView
      message={{ id, role, parts: [{ type: "text", text }] }}
      isStreaming={streaming}
      revealText={reveal}
      actions={{
        sentAtMs: at,
        hidden,
        disabled,
        onEdit:
          user && fork ? () => setEdit({ id: sourceId, text }) : undefined,
        extra: fork && (
          <MessageAction
            label={user ? "Rewind to here" : "Fork chat"}
            tooltip={
              user
                ? "Rewind to here. Opens a new chat. Files stay unchanged."
                : "Fork chat"
            }
            disabled={disabled}
            onClick={() => fork(sourceId)}
          >
            {user ? <RotateCcwIcon /> : <GitForkIcon />}
          </MessageAction>
        ),
      }}
      edit={
        edit !== undefined
          ? {
              text: edit,
              submitting,
              submitDisabled: disabled || tooLong || !fork || forkCommand,
              onChange: (value) => setEdit({ id: sourceId, text: value }),
              onCancel: () => setEdit(),
              onSubmit: () => fork?.(sourceId, edit),
              note: tooLong
                ? "Shorten this message to 64 KiB or less."
                : forkCommand
                  ? "Use /fork in the composer to fork the full chat."
                  : "Sends in a new chat. Rewinding doesn’t undo file changes.",
            }
          : undefined
      }
    />
  );
});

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

function activityTitle(title: string) {
  const name = /^(?:mcp\.grida\.|mcp__grida__)(\w+)$/.exec(title)?.[1];
  return name && gridaActivity.has(name) ? gridaActivity.get(name)! : title;
}

function ToolRows({ tools, active }: { tools: AcpTool[]; active: boolean }) {
  const pending = (tool: AcpTool) =>
    tool.status === "pending" || tool.status === "in_progress";
  const failed = tools.filter((tool) => tool.status === "failed").length;
  const rows = tools.map((tool) => {
    const title = activityTitle(tool.title);
    const running = active && pending(tool);
    const failed = tool.status === "failed";
    const Icon = failed
      ? CircleAlertIcon
      : running
        ? LoaderCircleIcon
        : WrenchIcon;
    return (
      <div
        key={tool.id}
        className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground"
        title={title}
      >
        <Icon
          aria-hidden
          className={
            running
              ? "size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
              : "size-3.5 shrink-0"
          }
        />
        {running ? (
          <Shimmer as="span" className="min-w-0 truncate">
            {title}
          </Shimmer>
        ) : (
          <span className="min-w-0 truncate">{title}</span>
        )}
        {failed && <span className="text-destructive">Failed</span>}
        {pending(tool) && !active && <span>Unconfirmed</span>}
      </div>
    );
  });
  return tools.length === 1 ? (
    rows[0]
  ) : (
    <ActivityGroupView
      icon={WrenchIcon}
      title={tools.length + " tool calls"}
      shimmer={active && tools.some(pending)}
      status={
        failed > 0 ? (
          <span className="shrink-0 text-destructive">{failed} failed</span>
        ) : !active && tools.some(pending) ? (
          <span>Unconfirmed</span>
        ) : undefined
      }
    >
      {rows}
    </ActivityGroupView>
  );
}
