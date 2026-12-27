"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  CircleAlertIcon,
  ShieldQuestionIcon,
  PanelLeftOpenIcon,
} from "lucide-react";
import { toast } from "sonner";
import {
  EmptyChatAgentPicker,
  names,
  useChatAgents,
  useRestoreChatWindow,
} from "./chat-agents";
import { AcpTranscript, type AcpTranscriptHandle } from "./acp-transcript";
import { Button } from "@app/ui/components/button";
import { TooltipProvider } from "@app/ui/components/tooltip";
import { AgentPromptCard, QuestionPrompt } from "@/kits/agent-chat";
import type { AcpBridge, AcpView } from "@/lib/agent-chat/acp-contract";
import { AcpChatController } from "./acp-chat-controller";
import type { AgentComposerDraft } from "../shared/agent-composer-input";
import { AcpComposer } from "./acp-composer";
import { AcpChatHeader } from "./acp-chat-header";
import layout from "./native-chat-layout.module.css";

export function AcpChatPane({
  bridge,
  bindController,
}: {
  bridge: AcpBridge;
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
    !AcpChatController.tooLong(state.view.draft);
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
  return (
    <TooltipProvider>
      {placement?.role === "chat" && (
        <header className="desktop-drag-area desktop-title-bar-height flex shrink-0 items-center gap-2 bg-background pr-3 pl-[90px] text-xs text-muted-foreground select-none">
          <h1 className="truncate font-medium text-foreground">{workspace}</h1>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="desktop-no-drag ms-auto"
            disabled={!canMove}
            aria-label="Return to main window"
            title="Return to main window"
            onClick={() => void move()}
          >
            <PanelLeftOpenIcon aria-hidden className="size-3.5" />
          </Button>
        </header>
      )}
      <section
        inert={moving}
        data-testid="acp-chat-pane"
        data-chat-list-swipe-surface=""
        aria-label="Local agent chat"
        className={`relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground ${layout.chatListSwipeSurface}`}
      >
        <div aria-hidden className={layout.chatListSwipeSpacer} />
        <div
          className={`relative flex min-h-0 flex-1 flex-col ${layout.chatListSwipeViewport}`}
        >
          {state.view ? (
            <Chat
              controller={controller}
              state={state}
              view={state.view}
              popOut={
                placement?.role === "workspace"
                  ? { open: () => void move(), disabled: !canMove, moving }
                  : undefined
              }
            />
          ) : (
            <div className="m-auto grid justify-items-center gap-2 p-4 text-center text-xs text-muted-foreground">
              {state.error ? (
                <>
                  <p role="alert">{state.error}</p>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={controller.reload}
                  >
                    Retry
                  </Button>
                </>
              ) : (
                <span role="status">Opening chat…</span>
              )}
            </div>
          )}
        </div>
      </section>
    </TooltipProvider>
  );
}

type ChatProps = {
  controller: AcpChatController;
  state: AcpChatController.Snapshot;
  view: AcpView;
  popOut?: { open: () => void; disabled: boolean; moving: boolean };
};

function Chat({ controller, state, view, popOut }: ChatProps) {
  const { dispatch } = controller;
  const host = useChatAgents();
  const { agent, chatId, messages, status } = view;
  const active = view.agents.find((entry) => entry.agent === agent);
  const editing = useRef<AgentComposerDraft>(null);
  const locked =
    !!state.pending ||
    AcpChatController.busy(view) ||
    AcpChatController.tooLong(view.draft);
  const needsNewChat = status === "uncertain" && !state.error;
  const permission = view.permissions[0];
  const questions = view.questions ?? [];
  const error =
    state.error ??
    view.error ??
    (status === "uncertain"
      ? "The last result is uncertain. Check your files before starting a new chat."
      : !active?.available
        ? active?.reason || names[agent] + " is unavailable."
        : undefined);
  const missingAgent = view.agents.some((entry) => !entry.available);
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
    if (view.error && status === "idle")
      void dispatch({ type: "refresh", installationsOnly: true });
  }, [dispatch, view.error, status]);

  const transcript = useRef<AcpTranscriptHandle>(null);
  const pane = useRef<HTMLDivElement>(null);

  return (
    <div ref={pane} className="relative flex min-h-0 flex-1 flex-col">
      <AcpChatHeader
        popOut={popOut}
        controller={controller}
        view={view}
        readOnly={locked}
        onFind={
          messages.length ? () => transcript.current?.openFind() : undefined
        }
        focusComposer={() => editing.current?.focus()}
      />
      {!messages.length && status === "idle" ? (
        <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 py-4 text-center">
          <EmptyChatAgentPicker
            agent={agent}
            agents={
              host
                ? [{ agent: "grida", available: true }, ...view.agents]
                : view.agents
            }
            disabled={locked || host?.changing}
            refresh={() => void dispatch({ type: "refresh" })}
            choose={(next) => {
              if (next === "grida") host?.open("grida", null, chatId);
              else void dispatch({ type: "select", agent: next });
            }}
            focusComposer={() => editing.current?.focus()}
          />
        </div>
      ) : (
        <AcpTranscript
          key={chatId}
          ref={transcript}
          pane={pane}
          controller={controller}
          state={state}
          view={view}
        />
      )}
      <div
        className={`flex max-h-[75%] shrink-0 flex-col gap-2 pt-2 pb-3 ${layout.contentInset}`}
      >
        {(error || permission || questions.length > 0) && (
          <div className="flex min-h-0 flex-col gap-2 overflow-y-auto">
            {error && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg bg-muted/60 px-3 py-2 text-xs leading-5"
              >
                <CircleAlertIcon
                  aria-hidden
                  className="mt-1 size-3.5 shrink-0"
                />
                <p className="min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap">
                  {error}
                </p>
                {!locked && (needsNewChat || state.error) && (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      needsNewChat
                        ? void dispatch({ type: "new", agent })
                        : void controller.reload()
                    }
                  >
                    {needsNewChat ? "Start fresh" : "Reload chat"}
                  </Button>
                )}
              </div>
            )}
            {permission && (
              <AgentPromptCard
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
                <p className="max-h-32 overflow-y-auto wrap-anywhere whitespace-pre-wrap">
                  {permission.title}
                </p>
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
          </div>
        )}
        {!locked &&
        !error &&
        !view.queue?.items.length &&
        !view.draft &&
        view.suggestions?.length &&
        messages.length > 0 ? (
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
        <AcpComposer
          key={chatId}
          editing={editing}
          controller={controller}
          state={state}
          view={view}
        />
      </div>
    </div>
  );
}
