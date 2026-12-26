"use client";

import { useEffect, useMemo, useRef, type RefObject } from "react";
import { CheckIcon, ChevronDownIcon, RefreshCwIcon } from "lucide-react";
import { ClaudeLogo, CodexLogo } from "@grida/react-icons/logos";
import { Button } from "@app/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@app/ui/components/dropdown-menu";
import type { ComposerCatalog } from "@/kits/composer";
import { WorkspaceMention } from "@/kits/composer/workspace-mention";
import type { AcpView } from "@/lib/agent-chat/acp-contract";
import { computeContextUsage } from "@/lib/agent-chat/context-usage";
import { AgentComposerActions } from "../shared/agent-composer";
import {
  AgentComposerInput,
  type AgentComposerDraft,
} from "../shared/agent-composer-input";
import { ContextMeter } from "../shared/context-meter";
import { AcpChatController } from "./acp-chat-controller";
import { AcpModelPicker } from "./acp-model-picker";

const names = { claude: "Claude", codex: "Codex" };
const logos = { claude: ClaudeLogo, codex: CodexLogo };

// Session/account controls are deliberately absent from the completion menu.
// The local fork and negotiated plan actions take precedence over agent commands.
const hiddenCommands = new Set([
  "fork",
  "login",
  "logout",
  "permissions",
  "permission",
  "permissionmode",
  "acceptedits",
  "dontask",
  "mode",
  "plan",
  "planmode",
  "auto",
  "approvals",
  "sandbox",
  "yolo",
  "bypasspermissions",
]);

// Codex offers a separate collaboration mode. Claude's permission modes
// cannot opt into this control, even if a command also happens to be named plan.
function planMode(view: AcpView) {
  const { plan } = view;
  if (
    view.agent !== "codex" ||
    !plan ||
    !plan.options.some(({ id }) => id === "plan") ||
    !plan.options.some(({ id }) => id === "default")
  )
    return;
  return plan.selected;
}

const planCommand = { name: "plan", description: "Plan before making changes" };

// Keep unsubmitted text on either side of a Plan command. Only a command
// at the very end of a draft can be completed from a partial token.
function planRemainder(draft: string, partial = false) {
  if (/^\/plan(?:\s|$)/.test(draft)) return draft.replace(/^\/plan\s?/, "");
  const match = /(?:^|\s)\/([a-z]*)$/.exec(draft);
  if (match && (partial ? "plan".startsWith(match[1]) : match[1] === "plan"))
    return draft.slice(0, match.index);
}

function contextUsage(messages: AcpView["messages"], usage: AcpView["usage"]) {
  // The meter treats zero as unmeasured. After compaction the agent can
  // explicitly report zero, so don't estimate from the old conversation.
  if (!usage?.used || !usage.size) return;
  return computeContextUsage(
    messages.map(({ role, text, tools }) => ({
      role,
      parts: [
        { type: "text", text },
        ...tools.map(({ title }) => ({ type: "dynamic-tool", input: title })),
      ],
    })),
    usage.size,
    usage.used
  );
}

export function AcpComposer({
  controller,
  state,
  view,
  editing,
}: {
  controller: AcpChatController;
  state: AcpChatController.Snapshot;
  view: AcpView;
  editing: RefObject<AgentComposerDraft | null>;
}) {
  const { agent, chatId, status, messages, draft } = view;
  const { dispatch, searchPaths } = controller;
  const Logo = logos[agent];
  const fresh = !messages.length && status !== "uncertain";
  const busy = AcpChatController.busy(view);
  const readOnly = AcpChatController.locksDraft(state);
  const canStop =
    busy &&
    status !== "stopping" &&
    (!state.pending || state.pending === "fork");
  const previous = messages.findLast((m) => m.role === "user");
  const command = draft.trim();
  const plan = planMode(view);
  const unprepared = !view.models && !view.plan && !view.commands;
  const canChangePlan =
    !busy &&
    status === "idle" &&
    !state.pending &&
    !AcpChatController.tooLong(draft);
  const requestedPlan = useRef<{
    source: AcpView;
    text?: string;
    preparing: boolean;
  } | null>(null);
  const fork = command === "/fork";
  const forkWarning =
    state.pending === "fork" || !/^\/fork(?:\s|$)/i.test(command)
      ? undefined
      : !fork
        ? "Use /fork without arguments to branch this chat."
        : busy
          ? "Wait for this turn to finish before forking."
          : !AcpChatController.canFork(view)
            ? "Forking is unavailable in this chat."
            : undefined;
  const canSend = AcpChatController.canSend(state) && !forkWarning;
  const usage = useMemo(
    () => contextUsage(messages, view.usage),
    [messages, view.usage]
  );

  const mentions = useMemo<ComposerCatalog["searchMentions"]>(
    () =>
      searchPaths &&
      (async (query, signal) => {
        signal.throwIfAborted();
        const matches = await searchPaths(chatId, query);
        signal.throwIfAborted();
        return matches
          .filter(({ path }) => WorkspaceMention.isPath(path))
          .map(({ path, kind }) => ({
            id: path,
            label: WorkspaceMention.name(path),
            path,
            kind: kind === "directory" ? "folder" : "file",
          }));
      }),
    [chatId, searchPaths]
  );

  const offerFork = !!view.canFork && !!messages.length;
  const catalog = useMemo<ComposerCatalog>(() => {
    const commands = (view.commands ?? [])
      .filter(
        ({ name }) =>
          !hiddenCommands.has(name.toLowerCase().replace(/[-_]/g, ""))
      )
      .map(({ name, description, hint }) => ({
        id: name,
        title: name,
        description: hint || description,
      }));
    if (offerFork)
      commands.unshift({
        id: "fork",
        title: "fork",
        description: "Continue this chat in a new branch",
      });
    if (plan)
      commands.unshift({
        id: "plan",
        title: "plan",
        description: planCommand.description,
      });
    return { commands, mentions: [], searchMentions: mentions };
  }, [view.commands, plan, offerFork, mentions]);

  // The Plan command can arrive before the preview. Never submit a typed
  // command or consume a superseding edit while waiting for confirmation.
  useEffect(() => {
    const request = requestedPlan.current;
    if (!request || state.pending || view.preparing) return;
    if (request.source === view && !state.error) return;
    if (state.error || view.error || request.source.agent !== agent || !plan) {
      requestedPlan.current = null;
      return;
    }
    if (plan === "plan") {
      requestedPlan.current = null;
      if (request.text !== undefined && request.source.draft === draft)
        void dispatch({ type: "draft", chatId, text: request.text });
    } else if (request.preparing) {
      request.preparing = false;
      void dispatch({ type: "plan", chatId, id: "plan" });
    }
  }, [plan, state.pending, state.error, view, draft, chatId, agent, dispatch]);

  function enablePlan(text?: string) {
    if (!canChangePlan) return;
    if (plan === "plan") {
      if (text !== undefined) void dispatch({ type: "draft", chatId, text });
      return;
    }
    requestedPlan.current = { source: view, text, preparing: !plan };
    if (plan) void dispatch({ type: "plan", chatId, id: "plan" });
    else void dispatch({ type: "prepare", chatId });
  }

  const planAvailable =
    !!plan ||
    (agent === "codex" &&
      unprepared &&
      view.agents.some((entry) => entry.agent === agent && entry.available));

  return (
    <div
      onKeyDownCapture={(event) => {
        if (
          event.key === "/" &&
          !draft &&
          !view.commands &&
          !event.repeat &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.nativeEvent.isComposing &&
          event.nativeEvent.keyCode !== 229 &&
          event.target instanceof Element &&
          event.target.closest("[data-composer-editor]")
        ) {
          void dispatch({ type: "prepare", chatId });
        }
      }}
    >
      {forkWarning && (
        <p role="status" className="px-3 pb-1 text-xs text-muted-foreground">
          {forkWarning}
        </p>
      )}
      {AcpChatController.tooLong(draft) && (
        <p role="alert" className="px-3 pb-1 text-xs text-destructive">
          Shorten this message to 64 KiB or less to save and send it.
        </p>
      )}
      <AgentComposerInput
        catalog={catalog}
        draftRef={editing}
        autofocus
        submissionScope={chatId}
        prompt={{
          text: draft,
          onChange: (text) => {
            void dispatch({ type: "draft", text, chatId });
          },
        }}
        history={{
          previous: () =>
            messages
              .filter((m) => m.role === "user" && m.text.trim())
              .slice(-32)
              .reverse(),
        }}
        selectionLabel={view.selectionLabel}
        onClearSelection={() =>
          void dispatch({ type: "clearSelection", chatId })
        }
        onCommandSelect={({ id }) => {
          if (id !== "plan" || !plan) return false;
          enablePlan(planRemainder(draft, true));
          return "retain";
        }}
        isStreaming={busy}
        activeTurnId={canStop ? status + ":" + (previous?.id ?? "") : undefined}
        readOnly={readOnly}
        submitting={busy && !canStop}
        canSubmit={canSend}
        onStop={() => {
          if (canStop) void dispatch({ type: "stop" });
        }}
        onSubmit={() => {
          if (!canSend) return;
          const text = planAvailable ? planRemainder(draft) : undefined;
          if (text !== undefined) enablePlan(text);
          else if (fork) void dispatch({ type: "fork", chatId, command: true });
          else void dispatch({ type: "send", chatId, text: draft });
          editing.current?.focus();
        }}
        toolbarStart={
          <AgentComposerActions
            access={null}
            actions={{
              plan: planAvailable
                ? {
                    active: plan === "plan",
                    disabled: !canChangePlan,
                    onChange: (active) => {
                      if (active) enablePlan();
                      else
                        void dispatch({ type: "plan", chatId, id: "default" });
                      editing.current?.focus();
                    },
                  }
                : undefined,
            }}
          >
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  aria-label="Choose agent"
                  size="xs"
                  variant="ghost"
                  className="max-w-[58%] gap-1.5"
                  disabled={
                    busy ||
                    !!state.pending ||
                    AcpChatController.tooLong(view.draft)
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
          </AgentComposerActions>
        }
        toolbarEnd={
          <>
            {usage && <ContextMeter usage={usage} />}
            <AcpModelPicker
              key={chatId + agent}
              controller={controller}
              state={state}
              view={view}
            />
          </>
        }
      />
    </div>
  );
}
