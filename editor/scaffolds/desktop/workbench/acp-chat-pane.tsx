"use client";

import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { CircleAlertIcon, ShieldQuestionIcon } from "lucide-react";
import { toast } from "sonner";
import {
  names,
  useChatAgents,
  usePreferredDraft,
  useRestoreChatWindow,
} from "./chat-agents";
import { AcpTranscript, type AcpTranscriptHandle } from "./acp-transcript";
import { Button } from "@app/ui/components/button";
import { TooltipProvider } from "@app/ui/components/tooltip";
import { AgentPromptCard, QuestionPrompt } from "@/kits/agent-chat";
import type {
  AcpBridge,
  AcpIndex,
  AcpView,
} from "@/lib/agent-chat/acp-contract";
import { AcpOutgoing } from "@/lib/agent-chat/acp-outgoing";
import { AcpChatController } from "./acp-chat-controller";
import { DisplayedReply, useDisplayedReplyTarget } from "./displayed-reply";
import { PanelIsPresented } from "./workbench-panel-content";
import type { Workspace } from "@/lib/desktop/bridge";
import {
  LocalAgentComposer,
  type AgentComposer,
} from "../shared/agent-composer";
import type { AgentComposerDraft } from "../shared/agent-composer-input";
import { useChatDrops } from "./use-chat-drops";
import { EmptyChatAgent } from "./empty-chat-agent";
import { AcpComposer } from "./acp-composer";
import { ChatWindowTitle } from "./chat-window";
import type { ChatPopOut } from "./chat-list-header";
import { AcpChatHeader } from "./acp-chat-header";
import {
  ChatComposerSkeleton,
  ChatPaneSkeleton,
  ChatPaneLayout,
  ChatPrompts,
  ChatSurface,
} from "./chat-layout";

export function AcpChatPane({
  bridge,
  workspace: project,
  bindController,
}: {
  bridge: AcpBridge;
  /** Only the workspace window has a filesystem bridge. */
  workspace?: Pick<Workspace, "id" | "root">;
  bindController?: (chat: AcpChatController) => () => void;
}) {
  const controller = useMemo(() => new AcpChatController(bridge), [bridge]);
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.read,
    controller.read
  );
  useEffect(controller.connect, [controller]);
  useEffect(() => bindController?.(controller), [controller, bindController]);
  const placement = bridge.window;
  const host = useChatAgents();
  const [moving, setMoving] = useState(false);
  const workspace = state.view?.workspace;
  useEffect(() => {
    if (placement?.role === "chat" && workspace)
      document.title = workspace + " · Chat";
  }, [placement, workspace]);
  const canMove =
    !moving &&
    !state.pending &&
    !!state.view &&
    !AcpChatController.hasOversizeDraft(state.view);
  async function move() {
    if (!placement || !canMove || !state.view) return;
    setMoving(true);
    try {
      if (placement.role === "workspace")
        await placement.popOut(state.view.chatId);
      else await placement.returnToMainWindow();
    } catch {
      toast.error(
        placement.role === "workspace"
          ? "Couldn’t pop out chat."
          : "Couldn’t return chat to the main window."
      );
    } finally {
      setMoving(false);
    }
  }
  useRestoreChatWindow(
    state.view?.agent,
    state.view?.chatId,
    canMove && placement?.role === "workspace",
    () => void move()
  );
  const popOut =
    placement?.role === "workspace"
      ? { open: () => void move(), disabled: !canMove, moving }
      : undefined;
  // A handoff supplies the new draft's identity before the first view arrives.
  // Paint the same, disabled controls while waiting for the controller.
  const index = host?.index;
  const openingDraft =
    !state.view &&
    !state.error &&
    index &&
    !index.grida &&
    !index.chats.some((row) => row.id === index.chatId && !row.draftOnly)
      ? index
      : undefined;
  const current = state.view ?? openingDraft;
  const editing = useRef<AgentComposerDraft>(null);
  const panelPresented = useContext(PanelIsPresented);
  const inert = moving || !!host?.changing;
  const { view } = state;
  const drops = useChatDrops({
    draft: editing,
    controller,
    scope: view ? view.agent + ":" + view.chatId : "",
    queuedInput: view?.queue?.editing?.id,
    queueCheckout: view?.queue?.editing?.checkoutId,
    available:
      panelPresented &&
      !inert &&
      !!view &&
      !AcpChatController.locksDraft(state),
    workspaceId: project?.id,
    workingDirectory: project?.root,
    isCurrent: () => {
      const latest = controller.read();
      return (
        !!view &&
        latest.view?.chatId === view.chatId &&
        latest.view.agent === view.agent &&
        latest.view.queue?.editing?.id === view.queue?.editing?.id &&
        latest.view.queue?.editing?.checkoutId ===
          view.queue?.editing?.checkoutId &&
        !AcpChatController.locksDraft(latest)
      );
    },
    attach: LocalAgentComposer.explainFiles,
  });
  return (
    <TooltipProvider>
      {placement?.role === "chat" && (
        <ChatWindowTitle
          workspace={workspace}
          onReturn={() => void move()}
          disabled={!canMove}
        />
      )}
      <ChatSurface
        inert={inert}
        drops={drops}
        data-testid="acp-chat-pane"
        role="region"
        aria-label="Local agent chat"
      >
        {current ? (
          <Chat
            controller={controller}
            state={state}
            current={current}
            editing={editing}
            panelPresented={panelPresented}
            onAttachmentTransfer={drops.onTransfer}
            popOut={popOut}
          />
        ) : (
          <div className="m-auto grid justify-items-center gap-2 p-4 text-center text-xs text-muted-foreground">
            {state.error ? (
              <>
                <p role="alert">{state.error}</p>
                <Button size="xs" variant="outline" onClick={controller.reload}>
                  Retry
                </Button>
              </>
            ) : (
              <span role="status">Opening chat…</span>
            )}
          </div>
        )}
      </ChatSurface>
    </TooltipProvider>
  );
}

type ChatProps = {
  controller: AcpChatController;
  state: AcpChatController.Snapshot;
  current: AcpView | AcpIndex;
  editing: RefObject<AgentComposerDraft | null>;
  panelPresented: boolean;
  onAttachmentTransfer: AgentComposer.Props["onAttachmentTransfer"];
  popOut?: ChatPopOut;
};

function Chat({
  controller,
  state,
  current,
  popOut,
  editing,
  panelPresented,
  onAttachmentTransfer,
}: ChatProps) {
  const { dispatch } = controller;
  const host = useChatAgents();
  const { agent, chatId, agents } = current;
  const { view } = state;
  const status = view?.status;
  const active = agents.find((entry) => entry.agent === agent);
  const canNavigate = AcpChatController.canNavigate(state);
  const locked = !canNavigate || !view || AcpChatController.busy(view);
  const needsNewChat = status === "uncertain" && !state.error;
  const permission = view?.permissions[0];
  const questions = view?.questions ?? [];
  const error =
    state.error ??
    view?.error ??
    (status === "uncertain"
      ? "The last result is uncertain. Check your files before starting a new chat."
      : !active?.available
        ? active?.reason || names[agent] + " is unavailable."
        : undefined);
  const missingAgent = agents.some((entry) => !entry.available);
  useEffect(() => {
    const refresh = () => void dispatch({ type: "refresh" });
    window.addEventListener("focus", refresh);
    const timer = missingAgent
      ? window.setInterval(() => {
          if (!document.hidden)
            void dispatch({ type: "refresh", installationsOnly: true });
        }, 5_000)
      : undefined;
    return () => {
      window.removeEventListener("focus", refresh);
      window.clearInterval(timer);
    };
  }, [dispatch, missingAgent]);
  // The CLI can change between its last check and launch. Recheck the
  // installation after a failure, without replaying the user's request.
  useEffect(() => {
    if (view?.error && status === "idle")
      void dispatch({ type: "refresh", installationsOnly: true });
  }, [dispatch, view?.error, status]);

  const transcript = useRef<AcpTranscriptHandle>(null);
  const pane = useRef<HTMLDivElement>(null);
  const replyId = view?.readState?.replyId;
  const replyTarget = useDisplayedReplyTarget(chatId, replyId);
  const tracked = replyId
    ? view?.messages.findLast((message) => message.id === replyId)
    : undefined;

  const empty = !view || (!AcpOutgoing.hasInput(view) && status === "idle");
  const { opening, retryDefault } = usePreferredDraft(
    // While a selection is in flight the visible owner can still be stale.
    state.pending === "select" || state.pending === "new" ? undefined : agent,
    () => {
      if (!view) return "pending";
      if (
        !empty ||
        locked ||
        view.draft ||
        editing.current?.readDocument() ||
        permission ||
        questions.length ||
        view.parentChatId ||
        view.chats.some(
          (row) => row.id === chatId && (row.archived || !row.draftOnly)
        )
      )
        return "owned";
      return "empty";
    },
    { id: chatId, select: (agent) => void dispatch({ type: "select", agent }) }
  );
  if (empty && opening) return <ChatPaneSkeleton />;
  return (
    <ChatPaneLayout
      ref={pane}
      header={
        <AcpChatHeader
          popOut={popOut}
          controller={controller}
          view={current}
          readOnly={!canNavigate}
          onFind={
            view?.messages.length
              ? () => transcript.current?.openFind()
              : undefined
          }
          focusComposer={() => editing.current?.focus()}
        />
      }
      composer={
        view ? (
          <AcpComposer
            onAttachmentTransfer={onAttachmentTransfer}
            key={chatId}
            editing={editing}
            controller={controller}
            state={state}
            view={view}
          />
        ) : (
          <ChatComposerSkeleton />
        )
      }
    >
      {view?.readState && (
        <DisplayedReply
          controller={controller}
          sessionId={chatId}
          readState={view.readState}
          pane={pane}
          message={
            tracked && !tracked.text.trim() ? "pane" : replyTarget.message
          }
          historyLoaded
          presented={panelPresented}
        />
      )}
      {empty ? (
        <EmptyChatAgent
          agent={agent}
          onReselect={locked ? undefined : retryDefault}
        />
      ) : (
        <AcpTranscript
          key={chatId}
          ref={transcript}
          bindReply={replyTarget.bind}
          pane={pane}
          controller={controller}
          state={state}
          view={view}
        />
      )}
      {view && (
        <ChatPrompts key={`prompts:${chatId}`}>
          {error && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg bg-muted/60 px-3 py-2 text-xs leading-5"
            >
              <CircleAlertIcon aria-hidden className="mt-1 size-3.5 shrink-0" />
              <p className="min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap">
                {error}
              </p>
              {!locked && (needsNewChat || state.error) && (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={needsNewChat && host?.newChatBlocked}
                  onClick={() =>
                    needsNewChat
                      ? host?.preferred === "grida"
                        ? host.open("grida", null, chatId)
                        : void dispatch({
                            type: "new",
                            agent: host?.preferred ?? agent,
                          })
                      : void controller.reload()
                  }
                >
                  {needsNewChat ? "Start fresh" : "Reload chat"}
                </Button>
              )}
            </div>
          )}
          {!error && view.integrationNotice && (
            <p role="status" className="px-2 text-xs text-muted-foreground">
              {view.integrationNotice}
            </p>
          )}
          {permission && (
            <AgentPromptCard
              key={permission.id}
              role="group"
              aria-label="Permission request"
              className="min-w-0 shrink-0 p-3"
            >
              <div
                role="status"
                className="flex items-center gap-2 text-xs font-medium text-muted-foreground"
              >
                <ShieldQuestionIcon aria-hidden className="size-4" />
                {names[agent]} asks for permission
                {view.permissions.length > 1 && (
                  <span>· {view.permissions.length} pending</span>
                )}
              </div>
              <div className="max-h-32 space-y-1 overflow-y-auto wrap-anywhere whitespace-pre-wrap">
                <p>{permission.title}</p>
                {permission.description && (
                  <p className="text-xs text-muted-foreground">
                    {permission.description}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap justify-end gap-1.5">
                {permission.options.map((option) => (
                  <Button
                    key={option.id}
                    size="sm"
                    title={option.kind.replaceAll("_", " ")}
                    variant={
                      option.kind === "allow_once" ? "default" : "outline"
                    }
                    className="h-auto max-w-full py-1.5 wrap-anywhere whitespace-normal"
                    disabled={!!state.pending || status === "stopping"}
                    onClick={() =>
                      void dispatch({
                        type: "answer",
                        chatId,
                        id: permission.id,
                        option: option.id,
                      })
                    }
                  >
                    {option.label}
                  </Button>
                ))}
              </div>
            </AgentPromptCard>
          )}
          {questions.map((question) => (
            <div className="min-w-0 shrink-0" key={question.id}>
              {question.owner && (
                <p className="mb-1 truncate text-xs text-muted-foreground">
                  {question.owner.name}
                </p>
              )}
              <QuestionPrompt
                input={question}
                submitDisabled={!!state.pending || status !== "running"}
                onSubmit={async (survey) =>
                  (await dispatch({
                    type: "answerQuestion",
                    chatId,
                    id: question.id,
                    answers: survey.questions.map((_, i) =>
                      survey.answersFor(i)
                    ),
                  })) === true
                }
              />
            </div>
          ))}
          {!locked &&
          !error &&
          !view.queue?.items.length &&
          !view.draft &&
          view.suggestions?.length &&
          view.messages.length > 0 ? (
            <div
              className="flex flex-wrap gap-1.5"
              aria-label="Suggested follow-ups"
            >
              {view.suggestions.map((text) => (
                <Button
                  key={text}
                  size="sm"
                  variant="outline"
                  className="max-w-full"
                  onClick={() => {
                    const latest = controller.read().view;
                    if (
                      !latest ||
                      latest.chatId !== chatId ||
                      latest.draft ||
                      latest.status !== "idle" ||
                      !latest.suggestions?.includes(text)
                    )
                      return;
                    void dispatch({ type: "draft", text, chatId });
                    editing.current?.focus();
                  }}
                >
                  <span className="truncate">{text}</span>
                </Button>
              ))}
            </div>
          ) : null}
        </ChatPrompts>
      )}
    </ChatPaneLayout>
  );
}
