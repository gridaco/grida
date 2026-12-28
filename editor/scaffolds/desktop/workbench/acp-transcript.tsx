"use client";

import { MessageContextParts } from "@/kits/agent-chat/message-context-parts";
import { EditorSelectionIndicator } from "@/kits/agent-chat/editor-selection-indicator";

import {
  memo,
  useCallback,
  useContext,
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
import { GitForkIcon } from "lucide-react";
import { useConversationContext } from "@app/ui/ai-elements/conversation";
import { MessageAction } from "@app/ui/ai-elements/message";
import { TranscriptActivity } from "@/lib/agent-chat/transcript-activity";
import { reply_media } from "@/kits/agent-chat/reply-media";
import {
  TranscriptActivityView,
  TranscriptUsage,
  type ReadImage,
} from "@/kits/agent-chat/transcript-activity";
import {
  type ChatMessageEdit,
  ChatMessageView,
  messageRevisionNote,
  ChatResponseCards,
  PendingTurnIndicator,
  workspace_links,
} from "@/kits/agent-chat";
import type { AcpMessage, AcpView } from "@/lib/agent-chat/acp-contract";
import { ResponseCards } from "@/lib/agent-chat/response-cards";
import { BrowserOpen } from "@/lib/desktop/browser-open-context";
import { NativeChatFindHistory } from "@/lib/agent-chat/native-chat-find-history";
import { NativeChatOutline } from "@/lib/agent-chat/native-chat-outline";
import { turn_activity } from "@/lib/agent-chat/turn-activity";
import { TranscriptTools } from "@/kits/agent-chat/transcript-tools";
import { AcpOutgoing } from "@/lib/agent-chat/acp-outgoing";
import { OutgoingMessage, OutgoingMessageStatus } from "./outgoing-message";
import { AcpChatController } from "./acp-chat-controller";
import { ConversationNavigator } from "./conversation-navigator";
import { DeferredTranscript } from "./deferred-transcript";
import { NativeChatFind } from "./native-chat-find";
import { bindChatFindShortcut } from "./native-chat-find-shortcuts";
import { ReadingPosition } from "./native-conversation-navigator";
import {
  TurnTimeDivider,
  ModelChangeDivider,
  TurnDisclosure,
} from "./native-turn-activity";
import { ChatTranscript } from "./chat-layout";

type Row = TranscriptActivity.Row;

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

/** Count displayed messages, including steers but excluding empty replies and
 * additional text fragments of a reply interrupted by tools. */
function subsequentMessages(rows: Row[][], index: number) {
  let count = 0;
  for (let i = index + 1; i < rows.length; i++) {
    let visible = false;
    for (const row of rows[i]) {
      if (row.kind === "message" && row.message.steering) count++;
      else if (
        row.kind === "message" ||
        (row.kind === "activity" && row.item.kind === "image")
      )
        visible = true;
    }
    if (visible) count++;
  }
  return count;
}

export function AcpTranscript({
  ref,
  bindReply,
  pane,
  controller,
  state,
  view,
}: {
  ref: Ref<AcpTranscriptHandle>;
  bindReply: Ref<HTMLDivElement>;
  pane: RefObject<HTMLDivElement | null>;
  controller: AcpChatController;
  state: AcpChatController.Snapshot;
  view: AcpView;
}) {
  const { messages, chatId, status } = view;
  const openWorkspaceLink = useCallback(
    (path: string) => {
      const target = workspace_links.workspacePath(path);
      if (target)
        void controller.dispatch({ type: "openFile", chatId, path: target });
    },
    [controller, chatId]
  );
  const last = messages.at(-1);
  const running = status === "running";
  const sending = AcpOutgoing.sending(view);
  const working =
    (running || !!sending) &&
    !view.permissions.length &&
    !view.questions?.length;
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
  const fork = useCallback(
    (messageId: string) => {
      void controller.dispatch({ type: "fork", chatId, messageId });
    },
    [controller, chatId]
  );

  const historyActions = useMemo(
    () => AcpChatController.historyActions(view),
    [view]
  );
  const rows = useMemo(
    () => messages.map((m) => TranscriptActivity.project(m)),
    [messages]
  );
  const readImage = useMemo(() => {
    const load = controller.readImage;
    return load ? (id: string) => load(chatId, id) : undefined;
  }, [controller, chatId]);
  const imageReferences = useMemo(
    () => TranscriptActivity.imageReferences(messages),
    [messages]
  );
  const blocks = useMemo(
    () => rows.flat().filter((row) => row.kind === "message"),
    [rows]
  );
  // The confirmed replacement has a new id. A receipt alone doesn't mean
  // the edit was applied, and a refused revision must keep the user's text.
  let editor: ChatMessageEdit | undefined;
  if (edit) {
    const { id, text } = edit;
    const index = messages.findIndex((message) => message.id === id);
    if (index === -1) setEdit(undefined);
    else {
      const issue = AcpChatController.revisionIssue(text);
      editor = {
        text,
        submitting: state.pending === "revise",
        submitDisabled: locked || !!issue || historyActions.get(id) !== "edit",
        onChange: (value) => setEdit({ id, text: value }),
        onCancel: () => setEdit(undefined),
        onSubmit: () =>
          void controller.dispatch({
            type: "revise",
            chatId,
            messageId: id,
            text,
          }),
        note: issue ?? messageRevisionNote(subsequentMessages(rows, index)),
      };
    }
  }
  return (
    <workspace_links.Opener.Provider
      value={view.film ? null : openWorkspaceLink}
    >
      <ChatTranscript
        running={running || !!sending}
        working={working}
        questions={!!view.questions?.length}
        navigator={<Navigator blocks={blocks} dismiss={dismiss} />}
        find={
          find &&
          pane.current && (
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
          )
        }
      >
        {messages.map((message, index) => {
          const active =
            message === last &&
            message.role === "assistant" &&
            (running || status === "stopping") &&
            !view.preparing;
          const action = historyActions.get(message.id);
          return (
            <TranscriptMessage
              key={message.id}
              bindReply={
                view.readState?.replyId === message.id ? bindReply : undefined
              }
              message={message}
              readImage={readImage}
              lookup={imageReferences[index]}
              priorModel={messages[index - 2]?.model}
              rows={rows[index]}
              previous={messages[index - 1]}
              active={active}
              uncertain={message === last && status === "uncertain"}
              reveal={find?.reveal}
              dismiss={dismiss}
              edit={edit?.id === message.id ? editor : undefined}
              disabled={locked || (!!edit && edit.id !== message.id)}
              onEdit={action === "edit" ? setEdit : undefined}
              fork={action === "fork" ? fork : undefined}
            />
          );
        })}
        {view.outgoing?.map(({ id, text, status }) => {
          const editable =
            status === "failed" &&
            !locked &&
            view.status === "idle" &&
            !AcpChatController.archived(view);
          const change = (change: "edit" | "dismiss") =>
            controller.dispatch({ type: "outgoing", chatId, id, change });
          return (
            <OutgoingMessage key={id} text={text}>
              <OutgoingMessageStatus
                status={status}
                onEdit={
                  editable ? async () => !!(await change("edit")) : undefined
                }
                onDismiss={editable ? () => void change("dismiss") : undefined}
              />
            </OutgoingMessage>
          );
        })}
        {working && (
          <PendingTurnIndicator
            key={last?.id}
            progress={JSON.stringify([last?.text.length, last?.tools])}
            immediate={
              !!sending ||
              last?.role !== "assistant" ||
              (!last.text && !last.tools.length)
            }
          />
        )}
      </ChatTranscript>
    </workspace_links.Opener.Provider>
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

// Keep live activity, restored history and the detached view aligned
// (see test/desktop-agent-chat-local-transcript.md).
function TranscriptMessage({
  bindReply,
  priorModel,
  readImage,
  lookup,
  message,
  rows,
  previous,
  active,
  uncertain,
  reveal,
  dismiss,
  edit,
  onEdit,
  disabled,
  fork,
}: {
  bindReply?: Ref<HTMLDivElement>;
  message: AcpMessage;
  rows: Row[];
  priorModel?: string;
  readImage?: ReadImage;
  lookup?: TranscriptActivity.ImageLookup;
  previous?: AcpMessage;
  active: boolean;
  uncertain: boolean;
  reveal?: string;
  dismiss: () => void;
  edit?: ChatMessageEdit;
  onEdit?: (draft: Revision) => void;
  disabled: boolean;
  fork?: (messageId: string) => void;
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
  const lastText = rows.findLastIndex(
    (item) => item.kind === "message" && !item.message.steering
  );
  const hasWork = rows.some(
    (row) =>
      row.kind === "tools" ||
      (row.kind === "activity" && row.item.kind !== "image")
  );
  const showHeader =
    role === "assistant" &&
    !active &&
    (stopped ||
      !!message.failure ||
      uncertain ||
      (hasWork && (end !== undefined || lastText === -1)));
  const canCollapse =
    showHeader &&
    !stopped &&
    !message.failure &&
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
    stopped
      ? "cancelled"
      : uncertain
        ? "uncertain"
        : message.failure
          ? "failed"
          : "succeeded",
    duration
  );

  return (
    <reply_media.Retained
      value={readImage && lookup ? { lookup, readImage } : undefined}
    >
      {priorModel && message.model && message.model !== priorModel && (
        <ModelChangeDivider from={priorModel} to={message.model} />
      )}
      {divider && <TurnTimeDivider atMs={start} />}
      {role === "user" && message.messageContext && (
        <div className="flex justify-end">
          <MessageContextParts parts={message.messageContext.displayParts} />
        </div>
      )}
      {role === "user" && message.selectionLabel && (
        <div className="flex justify-end">
          <EditorSelectionIndicator label={message.selectionLabel} />
        </div>
      )}
      {showHeader && (
        <div className="flex items-center justify-between border-b pb-1">
          <TurnDisclosure
            open={open}
            onToggle={
              canCollapse
                ? () => {
                    if (revealing) dismiss();
                    setExpanded(!open);
                  }
                : undefined
            }
            label={label}
          />
          {lastText === -1 && fork && (
            <ForkChatAction disabled={disabled} onClick={() => fork(id)} />
          )}
        </div>
      )}
      {message.failure && (
        <p role="status" className="text-xs text-muted-foreground">
          {message.failure}
        </p>
      )}
      {rows.map((row, index) => {
        if (
          !open &&
          index !== rows.length - 1 &&
          !(row.kind === "message" && row.message.steering) &&
          !(
            row.kind === "activity" &&
            (row.item.kind === "image" ||
              (row.item.kind === "notice" && row.item.warning))
          )
        )
          return null;
        if (row.kind === "activity")
          return (
            <TranscriptActivityView
              key={row.item.id}
              item={row.item}
              active={active}
              readImage={readImage}
            />
          );
        if (row.kind === "tools")
          return (
            <TranscriptTools
              key={"tool:" + row.tools[0].id}
              tools={row.tools}
              active={active}
            />
          );
        const { messageId, text, steering } = row.message;
        if (steering)
          return (
            <div key={messageId}>
              {steering.messageContext && (
                <div className="flex justify-end">
                  <MessageContextParts
                    parts={steering.messageContext.displayParts}
                  />
                </div>
              )}
              <Bubble
                id={messageId}
                sourceId={messageId}
                role="user"
                text={text}
                at={steering.createdAtMs}
                streaming={false}
                completed={false}
                hidden={false}
                reveal={reveal === messageId}
                disabled={disabled}
              />
              {steering.uncertain && (
                <p className="text-muted-foreground text-right text-xs">
                  Delivery unconfirmed. Check the reply before resending.
                </p>
              )}
            </div>
          );
        const final = index === lastText;
        return (
          <Bubble
            key={messageId}
            ref={final ? bindReply : undefined}
            id={messageId}
            sourceId={id}
            role={role}
            text={text}
            at={at}
            usage={final ? message.usage : undefined}
            streaming={active}
            completed={
              role === "assistant" &&
              !active &&
              !stopped &&
              !uncertain &&
              end !== undefined &&
              index === rows.length - 1
            }
            hidden={!final}
            reveal={reveal === messageId}
            edit={final ? edit : undefined}
            onEdit={final ? onEdit : undefined}
            disabled={disabled}
            fork={final ? fork : undefined}
          />
        );
      })}
      {message.usage && lastText === -1 && (
        <TranscriptUsage usage={message.usage} />
      )}
    </reply_media.Retained>
  );
}

function ForkChatAction({
  disabled,
  onClick,
}: {
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <MessageAction tooltip="Fork chat" disabled={disabled} onClick={onClick}>
      <GitForkIcon />
    </MessageAction>
  );
}

// Snapshots arrive as cloned objects. Keep completed Markdown out of the
// render path while another reply streams or the composer draft changes.
const Bubble = memo(function Bubble({
  ref,
  id,
  sourceId,
  role,
  text,
  at,
  streaming,
  usage,
  completed,
  hidden,
  reveal,
  edit,
  onEdit,
  disabled,
  fork,
}: {
  ref?: Ref<HTMLDivElement>;
  id: string;
  sourceId: string;
  role: AcpMessage["role"];
  text: string;
  at?: number;
  usage?: TranscriptActivity.Usage;
  streaming: boolean;
  completed: boolean;
  hidden: boolean;
  reveal: boolean;
  edit?: ChatMessageEdit;
  onEdit?: (draft: Revision) => void;
  disabled: boolean;
  fork?: (messageId: string) => void;
}) {
  const openWeb = useContext(BrowserOpen);
  const cards =
    completed && openWeb ? ResponseCards.forReply({ text }) : undefined;
  return (
    <ChatMessageView
      ref={ref}
      message={{ id, role, parts: [{ type: "text", text }] }}
      isStreaming={streaming}
      responseFooter={
        openWeb && cards?.length ? (
          <ChatResponseCards cards={cards} open={openWeb} />
        ) : undefined
      }
      revealText={reveal}
      actions={{
        sentAtMs: at,
        hidden,
        disabled,
        onEdit: onEdit ? () => onEdit({ id: sourceId, text }) : undefined,
        extra: (
          <>
            {fork && (
              <ForkChatAction
                disabled={disabled}
                onClick={() => fork(sourceId)}
              />
            )}
            {usage && <TranscriptUsage usage={usage} />}
          </>
        ),
      }}
      edit={edit}
    />
  );
});
