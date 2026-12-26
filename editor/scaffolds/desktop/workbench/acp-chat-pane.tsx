"use client";

import { memo, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  FolderIcon,
  ListIcon,
  LoaderCircleIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldQuestionIcon,
  SquareIcon,
  WrenchIcon,
} from "lucide-react";
import { ClaudeLogo, CodexLogo } from "@grida/react-icons/logos";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@app/ui/ai-elements/conversation";
import { Button } from "@app/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@app/ui/components/dropdown-menu";
import { Textarea } from "@app/ui/components/textarea";
import { TooltipProvider } from "@app/ui/components/tooltip";
import {
  AgentPromptCard,
  ChatMessageView,
  PendingTurnIndicator,
} from "@/kits/agent-chat";
import type {
  AcpBridge,
  AcpMessage,
  AcpView,
} from "@/lib/agent-chat/acp-contract";
import { AcpChatController } from "./acp-chat-controller";
import layout from "./native-chat-layout.module.css";

const names = { claude: "Claude Code", codex: "Codex" };
const logos = { claude: ClaudeLogo, codex: CodexLogo };
const statuses = {
  idle: "ACP",
  connecting: "Connecting…",
  running: "Working…",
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
  return (
    <TooltipProvider>
      <section
        data-testid="acp-chat-pane"
        aria-label="Local agent chat"
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground"
      >
        {state.view ? (
          <Chat controller={controller} state={state} view={state.view} />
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
      </section>
    </TooltipProvider>
  );
}

type ChatProps = {
  controller: AcpChatController;
  state: AcpChatController.Snapshot;
  view: AcpView;
};

function Chat({ controller, state, view }: ChatProps) {
  const { dispatch } = controller;
  const { agent, chatId, chats, messages, status, workspace } = view;
  const active = view.agents.find((entry) => entry.agent === agent);
  const title = chats.find((entry) => entry.id === chatId)?.title;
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
  const last = messages.at(-1);
  const running = status === "running";

  return (
    <>
      <div className="flex min-w-0 shrink-0 items-center gap-1 px-3 py-2">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Chat history"
              title="Chat history"
              disabled={locked}
            >
              <ListIcon className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            className="w-72 max-w-[calc(100vw-2rem)]"
          >
            <DropdownMenuLabel>Local chats</DropdownMenuLabel>
            {!chats.length && (
              <p className="px-2 py-1.5 text-xs text-muted-foreground">
                No saved chats
              </p>
            )}
            {chats.map((chat) => {
              const Mark = logos[chat.agent];
              return (
                <DropdownMenuItem
                  key={chat.id}
                  onSelect={() => void dispatch({ type: "open", id: chat.id })}
                >
                  <Mark aria-hidden className="size-4" />
                  <span className="sr-only">{names[chat.agent]}</span>
                  <span className="min-w-0 flex-1 truncate">
                    {chat.title || "New chat"}
                  </span>
                  {chat.id === chatId && <CheckIcon />}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
        <span
          className="min-w-0 flex-1 truncate px-1 text-sm font-medium"
          title={title}
        >
          {title || "New chat"}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          title="New chat"
          aria-label="New chat"
          disabled={locked}
          onClick={() => void dispatch({ type: "new", agent })}
        >
          <PlusIcon className="size-4" />
        </Button>
      </div>
      {!messages.length && status === "idle" ? (
        <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 py-4 text-center">
          <div className="my-auto flex max-w-72 flex-col items-center gap-2">
            <Logo className="mb-1 size-8" aria-hidden />
            <h2 className="text-base font-medium">{names[agent]}</h2>
            <p className="text-sm leading-5 text-muted-foreground">
              {active?.available
                ? "Runs with your local sign-in. The agent can edit files, run commands and use the network."
                : "Install the command-line app and sign in from Terminal, then check again."}
            </p>
          </div>
        </div>
      ) : (
        <Conversation
          key={chatId}
          initial="instant"
          resize={running ? "smooth" : "instant"}
          className="min-h-0 flex-1"
        >
          <ConversationContent
            scrollbar="custom"
            scrollClassName="desktop-native-drag-scroll-viewport scroll-fade-y scroll-fade-4 scroll-py-5"
            className={`gap-4 pb-4 ${layout.contentInset} ${layout.transcript}`}
          >
            {messages.map((message) => (
              <Message
                key={message.id}
                message={message}
                streaming={
                  running && message === last && message.role === "assistant"
                }
              />
            ))}
            {running && !permission && (
              <PendingTurnIndicator
                progress={last?.text}
                immediate={
                  last?.role !== "assistant" ||
                  (!last.text && !last.tools.length)
                }
              />
            )}
          </ConversationContent>
          <ConversationScrollButton working={running} />
        </Conversation>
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
        <Composer controller={controller} state={state} view={view} />
        <div className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
          <FolderIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate" title={workspace}>
            Local CLI ·{" "}
            {workspace.split(/[\\/]/).filter(Boolean).at(-1) || workspace}
          </span>
          <span role="status" className="shrink-0">
            {permission && running ? "Needs approval" : statuses[status]}
          </span>
        </div>
      </div>
    </>
  );
}

// Snapshots arrive as cloned objects. Keep completed Markdown out of the
// render path when a later turn streams or the user edits a draft.
const Bubble = memo(function Bubble({
  id,
  role,
  text,
  streaming,
}: Pick<AcpMessage, "id" | "role" | "text"> & { streaming: boolean }) {
  return (
    <ChatMessageView
      message={{ id, role, parts: [{ type: "text", text }] }}
      isStreaming={streaming}
    />
  );
});

function Message({
  message,
  streaming,
}: {
  message: AcpMessage;
  streaming: boolean;
}) {
  return (
    <>
      {message.tools.length > 0 && (
        <div className="grid gap-1.5 text-xs text-muted-foreground">
          {message.tools.map((tool) => {
            const active =
              tool.status === "pending" || tool.status === "in_progress";
            const failed = tool.status === "failed";
            const Icon = failed
              ? CircleAlertIcon
              : active && streaming
                ? LoaderCircleIcon
                : WrenchIcon;
            return (
              <div key={tool.id} className="flex min-w-0 items-center gap-2">
                <Icon
                  aria-hidden
                  className={
                    active && streaming
                      ? "size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                      : "size-3.5 shrink-0"
                  }
                />
                <span className="truncate" title={tool.title}>
                  {tool.title}
                </span>
                {failed && <span className="text-destructive">Failed</span>}
                {active && !streaming && <span>Unconfirmed</span>}
              </div>
            );
          })}
        </div>
      )}
      {message.text && (
        <Bubble
          id={message.id}
          role={message.role}
          text={message.text}
          streaming={streaming}
        />
      )}
    </>
  );
}

function Composer({ controller, state, view }: ChatProps) {
  const { agent, chatId, models, status } = view;
  const { dispatch } = controller;
  const Logo = logos[agent];
  const editing = useRef<HTMLTextAreaElement>(null);
  const modelName = models?.options.find(
    (model) => model.id === models.selected
  )?.name;
  const busy = AcpChatController.busy(view);
  const canSend = AcpChatController.canSend(state);
  const fresh = !view.messages.length && status !== "uncertain";
  useEffect(() => {
    editing.current?.focus({ preventScroll: true });
  }, [chatId]);

  function send() {
    if (canSend) void dispatch({ type: "send", chatId, text: view.draft });
    editing.current?.focus({ preventScroll: true });
  }

  return (
    <div className="rounded-xl border bg-background shadow-[0_1px_2px_rgb(0_0_0/0.03),0_4px_24px_rgb(0_0_0/0.04)] transition-colors focus-within:border-foreground/25 dark:bg-accent">
      <Textarea
        ref={editing}
        aria-label="Message"
        placeholder={`Message ${names[agent]}`}
        className="max-h-48 min-h-12 resize-none border-none bg-transparent px-3 pt-2.5 text-sm leading-[23px] shadow-none focus-visible:ring-0 dark:bg-transparent"
        value={view.draft}
        readOnly={AcpChatController.locksDraft(state)}
        onChange={(event) =>
          void dispatch({
            type: "draft",
            chatId,
            text: event.currentTarget.value,
          })
        }
        onKeyDown={(event) => {
          if (
            event.key !== "Enter" ||
            event.shiftKey ||
            event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === 229
          )
            return;
          event.preventDefault();
          if (!event.repeat) send();
        }}
      />
      {AcpChatController.tooLong(view.draft) && (
        <p role="alert" className="px-3 pb-1 text-xs text-destructive">
          Shorten this message to 64 KiB or less to save and send it.
        </p>
      )}
      <div className="flex min-w-0 items-center gap-1 px-2 pt-1 pb-2 [--accent:color-mix(in_oklab,var(--foreground)_8%,transparent)]">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              aria-label="Choose agent"
              size="xs"
              variant="ghost"
              className="max-w-[58%] gap-1.5"
              disabled={
                busy || !!state.pending || AcpChatController.tooLong(view.draft)
              }
            >
              <Logo aria-hidden className="size-3.5" />
              <span className="truncate">{names[agent]}</span>
              <ChevronDownIcon className="text-muted-foreground" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side="top"
            align="start"
            className="w-60 max-w-[calc(100vw-2rem)]"
          >
            <DropdownMenuLabel>
              {fresh ? "Choose agent" : "Start a new chat with"}
            </DropdownMenuLabel>
            {view.agents.map((entry) => {
              const Mark = logos[entry.agent];
              return (
                <DropdownMenuItem
                  key={entry.agent}
                  disabled={!entry.available}
                  onSelect={() =>
                    void dispatch({
                      type: fresh ? "select" : "new",
                      agent: entry.agent,
                    })
                  }
                >
                  <Mark aria-hidden className="size-4" />
                  <span className="min-w-0 flex-1">
                    {names[entry.agent]}
                    {!entry.available && (
                      <span className="block text-xs wrap-anywhere text-muted-foreground">
                        {entry.reason || "Unavailable"}
                      </span>
                    )}
                  </span>
                  {fresh && agent === entry.agent && <CheckIcon />}
                </DropdownMenuItem>
              );
            })}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => void dispatch({ type: "refresh" })}
            >
              <RefreshCwIcon /> Check again
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="ml-auto min-w-0">
          {models && models.options.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="xs"
                  className="max-w-full text-muted-foreground"
                  aria-label="Choose model"
                  title={modelName}
                  disabled={busy || !!state.pending || status === "uncertain"}
                >
                  <span className="truncate">{modelName || "Model"}</span>
                  <ChevronDownIcon />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                side="top"
                align="end"
                className="max-w-[min(20rem,calc(100vw-2rem))]"
              >
                <DropdownMenuLabel>Model</DropdownMenuLabel>
                {models.options.map((model) => (
                  <DropdownMenuItem
                    key={model.id}
                    onSelect={() =>
                      void dispatch({ type: "model", id: model.id })
                    }
                  >
                    <span className="min-w-0 flex-1 wrap-anywhere">
                      {model.name}
                    </span>
                    {models.selected === model.id && <CheckIcon />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
        <Button
          aria-label={busy ? "Stop" : "Send"}
          title={busy ? "Stop" : "Send (Enter)"}
          size="icon-xs"
          className="ml-1 size-7 rounded-full"
          disabled={busy ? status === "stopping" || !!state.pending : !canSend}
          onClick={busy ? () => void dispatch({ type: "stop" }) : send}
        >
          {busy ? (
            <SquareIcon className="size-3 fill-current" />
          ) : (
            <ArrowUpIcon className="size-4" />
          )}
        </Button>
      </div>
    </div>
  );
}
