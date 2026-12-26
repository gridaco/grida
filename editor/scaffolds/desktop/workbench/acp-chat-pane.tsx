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
  FolderIcon,
  ShieldQuestionIcon,
  PanelLeftOpenIcon,
} from "lucide-react";
import { toast } from "sonner";
import { ClaudeLogo, CodexLogo } from "@grida/react-icons/logos";
import { AcpTranscript, type AcpTranscriptHandle } from "./acp-transcript";
import { Button } from "@app/ui/components/button";
import { TooltipProvider } from "@app/ui/components/tooltip";
import { AgentPromptCard } from "@/kits/agent-chat";
import type { AcpBridge, AcpView } from "@/lib/agent-chat/acp-contract";
import { AcpChatController } from "./acp-chat-controller";
import { AcpComposer } from "./acp-composer";
import { AcpChatHeader } from "./acp-chat-header";
import layout from "./native-chat-layout.module.css";

const names = { claude: "Claude", codex: "Codex" };
const logos = { claude: ClaudeLogo, codex: CodexLogo };
const statuses = {
  idle: null,
  connecting: "Connecting…",
  running: null,
  stopping: "Stopping…",
  uncertain: "Unconfirmed",
};

export function AcpChatPane({ bridge }: { bridge: AcpBridge }) {
  const controller = useMemo(() => new AcpChatController(bridge), [bridge]);
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.read,
    controller.read
  );
  useEffect(controller.connect, [controller]);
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
  const { agent, chatId, messages, status, workspace } = view;
  const active = view.agents.find((entry) => entry.agent === agent);
  const editing = useRef<HTMLTextAreaElement>(null);
  const locked =
    !!state.pending ||
    AcpChatController.busy(view) ||
    AcpChatController.tooLong(view.draft);
  const needsNewChat = status === "uncertain" && !state.error;
  const Logo = logos[agent];
  const permission = view.permissions[0];
  const error =
    state.error ??
    view.error ??
    (status === "uncertain"
      ? "The last result is uncertain. Check your files before starting a new chat."
      : !active?.available
        ? active?.reason || names[agent] + " is unavailable."
        : undefined);
  const transcript = useRef<AcpTranscriptHandle>(null);
  const pane = useRef<HTMLDivElement>(null);
  const running = status === "running";
  const statusText =
    permission && running ? "Needs approval" : statuses[status];

  return (
    <div ref={pane} className="relative flex min-h-0 flex-1 flex-col">
      <AcpChatHeader
        popOut={popOut}
        controller={controller}
        view={view}
        disabled={locked}
        onFind={
          messages.length ? () => transcript.current?.openFind() : undefined
        }
        focusComposer={() => editing.current?.focus({ preventScroll: true })}
      />
      {!messages.length && status === "idle" ? (
        <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 py-4 text-center">
          <div className="my-auto flex max-w-72 flex-col items-center gap-2">
            <Logo className="mb-1 size-8" aria-hidden />
            <h2 className="text-base font-medium">{names[agent]}</h2>
          </div>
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
        className={`flex max-h-[75%] shrink-0 flex-col gap-2 overflow-y-auto pt-2 pb-3 ${layout.contentInset}`}
      >
        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg bg-muted/60 px-3 py-2 text-xs leading-5"
          >
            <CircleAlertIcon aria-hidden className="mt-1 size-3.5 shrink-0" />
            <p className="min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap">
              {error}
            </p>
            {!locked && (
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  needsNewChat
                    ? void dispatch({ type: "new", agent })
                    : state.error
                      ? void controller.reload()
                      : void dispatch({ type: "refresh" })
                }
              >
                {needsNewChat ? "Start fresh" : "Check again"}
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
                  variant={option.kind === "allow_once" ? "default" : "outline"}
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
        <AcpComposer
          key={chatId}
          editing={editing}
          controller={controller}
          state={state}
          view={view}
        />
        <div className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
          <FolderIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate" title={workspace}>
            {workspace.split(/[\\/]/).filter(Boolean).at(-1) || workspace}
          </span>
          {statusText && (
            <span role="status" className="shrink-0">
              {statusText}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
