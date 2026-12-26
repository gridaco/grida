"use client";

import { useEffect, useMemo, useRef, type RefObject } from "react";
import { NATIVE_CHAT_MAX_ATTACHMENTS } from "@grida/desktop-bridge";
import { toast } from "sonner";
import { SquareIcon } from "lucide-react";
import type { ComposerCatalog } from "@/kits/composer";
import { WorkspaceMention } from "@/kits/composer/workspace-mention";
import type { AcpAction, AcpView } from "@/lib/agent-chat/acp-contract";
import { computeContextUsage } from "@/lib/agent-chat/context-usage";
import { AgentComposerLayout } from "../shared/agent-composer";
import type { AgentComposerDraft } from "../shared/agent-composer-input";
import { ContextMeter } from "../shared/context-meter";
import { AcpChatController } from "./acp-chat-controller";
import { AcpComposerQueue } from "./acp-composer-queue";
import { useAcpAccess } from "./acp-access";
import { AcpModelPicker } from "./acp-model-picker";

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

// Codex plans independently of access. Claude uses its permission selector.
// An advertised slash command alone cannot enable either control.
function planMode(view: AcpView) {
  const plan = view.agent === "claude" ? view.mode : view.plan;
  if (
    !plan ||
    !plan.options.some(({ id }) => id === "plan") ||
    !plan.options.some(({ id }) => id === "default")
  )
    return;
  return plan.selected;
}

function planAction(view: AcpView, enabled: boolean): AcpAction {
  const { agent, chatId } = view;
  if (agent === "claude")
    return {
      type: "mode",
      agent,
      chatId,
      id: enabled ? "plan" : (view.beforePlan ?? "default"),
    };
  return { type: "plan", chatId, id: enabled ? "plan" : "default" };
}

const forkCommand = /^\/fork(?:\s|$)/i;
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
  const { agent, chatId, status, messages, queue, turnId } = view;
  const edit = queue?.editing;
  const draft = edit?.text ?? view.draft;
  const followUp = status === "running" && !!turnId;
  const issue = AcpChatController.followUpIssue(view);
  const { dispatch, searchPaths, pickFiles } = controller;
  const { access, confirmation } = useAcpAccess(controller, state, view);
  const busy = AcpChatController.busy(view);
  const readOnly = AcpChatController.locksDraft(state);
  const canStop =
    busy &&
    status !== "stopping" &&
    AcpChatController.canStopPending(state.pending);
  const stop = () => {
    if (canStop) void dispatch({ type: "stop" });
  };
  const previous = messages.findLast((m) => m.role === "user");
  const plan = planMode(view);
  const unprepared = !view.models && !view.plan && !view.mode && !view.commands;
  const canChangePlan =
    !queue?.items.length &&
    !AcpChatController.archived(view) &&
    !busy &&
    status === "idle" &&
    !state.pending &&
    !AcpChatController.tooLong(draft);
  const requestedPlan = useRef<{
    source: AcpView;
    text?: string;
    preparing: boolean;
  } | null>(null);
  const command = draft.trim();
  const forkWarning =
    issue || state.pending === "fork" || !forkCommand.test(command)
      ? undefined
      : command !== "/fork"
        ? "Use /fork without arguments to branch this chat."
        : busy
          ? "Wait for this turn to finish before forking."
          : !AcpChatController.canFork(view)
            ? "Forking is unavailable in this chat."
            : undefined;
  const usage = useMemo(
    () => contextUsage(messages, view.usage),
    [messages, view.usage]
  );

  const picking = useRef<object | null>(null);
  useEffect(
    () => () => {
      picking.current = null;
    },
    [agent, chatId, controller, edit?.id]
  );

  async function addFiles() {
    if (!pickFiles || picking.current || readOnly) return;
    const request = (picking.current = {});
    const current = () => {
      const latest = controller.read();
      return (
        picking.current === request &&
        latest.view?.chatId === chatId &&
        latest.view.agent === agent &&
        latest.view.queue?.editing?.id === edit?.id &&
        (latest.view.queue?.editing?.text ?? latest.view.draft) === draft &&
        !AcpChatController.locksDraft(latest)
      );
    };
    try {
      const paths = await pickFiles(chatId);
      if (!current()) return;
      if (!paths.length) {
        editing.current?.focus();
        return;
      }
      const references = paths.map((path) => ({ kind: "file" as const, path }));
      if (!editing.current?.appendWorkspaceMentions?.(references))
        toast.error("Couldn’t add the selected files to this draft.");
    } catch {
      if (current()) {
        toast.error(
          `Choose up to ${NATIVE_CHAT_MAX_ATTACHMENTS} available files in this project.`
        );
        editing.current?.focus();
      }
    } finally {
      if (picking.current === request) picking.current = null;
    }
  }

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

  const offerFork =
    !!view.canFork && !!messages.length && !followUp && !queue?.items.length;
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
    if (plan && !followUp && !queue?.items.length)
      commands.unshift({
        id: "plan",
        title: "plan",
        description: planCommand.description,
      });
    return { commands, mentions: [], searchMentions: mentions };
  }, [view.commands, plan, offerFork, mentions, followUp, queue?.items.length]);

  // The Plan command can arrive before the preview. Never submit a typed
  // command or consume a superseding edit while waiting for confirmation.
  useEffect(() => {
    const request = requestedPlan.current;
    if (!request || state.pending || view.preparing) return;
    if (request.source === view && !state.error) return;
    if (
      state.error ||
      view.error ||
      request.source.agent !== agent ||
      request.source.chatId !== chatId ||
      !plan
    ) {
      requestedPlan.current = null;
      return;
    }
    if (plan === "plan") {
      requestedPlan.current = null;
      if (request.text !== undefined && request.source.draft === draft)
        void dispatch({ type: "draft", chatId, text: request.text });
    } else if (request.preparing) {
      request.preparing = false;
      void dispatch(planAction(view, true));
    }
  }, [plan, state.pending, state.error, view, draft, chatId, agent, dispatch]);

  function enablePlan(text?: string, source = view) {
    if (!canChangePlan) return;
    if (plan === "plan") {
      if (text !== undefined) void dispatch({ type: "draft", chatId, text });
      return;
    }
    requestedPlan.current = { source, text, preparing: !plan };
    if (plan) void dispatch(planAction(view, true));
    else void dispatch({ type: "prepare", chatId });
  }

  const canPreparePlan =
    unprepared &&
    view.agents.some((entry) => entry.agent === agent && entry.available);
  const planAvailable = !!plan || (agent === "codex" && canPreparePlan);
  const streamingOnly = busy && !edit && (!followUp || !!issue);
  const canSubmit = edit
    ? !state.pending &&
      !state.error &&
      !issue &&
      !queue?.steeringId &&
      !view.preparing &&
      (status === "idle" || status === "running") &&
      !AcpChatController.tooLong(draft)
    : followUp
      ? AcpChatController.canEnqueue(state)
      : AcpChatController.canSubmit(state) && !forkWarning;

  return (
    <div
      onKeyDownCapture={(event) => {
        if (
          !edit &&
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
      {(issue || forkWarning) && (
        <p role="status" className="px-3 pb-1 text-xs text-muted-foreground">
          {issue ?? forkWarning}
        </p>
      )}
      {view.queueNotice && (
        <p role="status" className="px-3 pb-1 text-xs text-muted-foreground">
          {view.queueNotice}
        </p>
      )}
      {AcpChatController.tooLong(draft) && (
        <p role="alert" className="px-3 pb-1 text-xs text-destructive">
          Shorten this message to 64 KiB or less to save and send it.
        </p>
      )}
      {confirmation}
      <AcpComposerQueue
        view={view}
        controller={controller}
        pending={!!state.pending}
      />
      <AgentComposerLayout
        key={edit?.id}
        catalog={catalog}
        draftRef={editing}
        autofocus
        submissionScope={agent + ":" + chatId}
        editing={
          edit && queue
            ? {
                id: edit.id,
                text: edit.text,
                onCancel: () =>
                  void dispatch({
                    type: "queue",
                    chatId,
                    revision: queue.revision,
                    change: { type: "cancel", id: edit.id },
                  }),
              }
            : undefined
        }
        prompt={{
          text: draft,
          onChange: (text) => {
            if (edit && queue)
              void dispatch({
                type: "queue",
                chatId,
                revision: queue.revision,
                change: { type: "write", id: edit.id, text },
              });
            else void dispatch({ type: "draft", text, chatId });
          },
        }}
        history={{
          beforeRecall: async (current) => {
            const last = queue?.items.at(-1);
            if (!queue || !last) return "recall";
            if (!current()) return "blocked";
            const accepted = await dispatch({
              type: "queue",
              chatId,
              revision: queue.revision,
              change: { type: "edit", id: last.id },
            });
            return accepted ? "handled" : "blocked";
          },
          recallBlockedMessage: "This queued message can’t be recalled.",
          previous: () =>
            messages
              .filter((m) => m.role === "user" && m.text.trim())
              .slice(-32)
              .reverse(),
        }}
        selectionLabel={edit ? undefined : view.selectionLabel}
        onClearSelection={() =>
          void dispatch({ type: "clearSelection", chatId })
        }
        onCommandSelect={({ id }) => {
          if (id !== "plan" || !plan) return false;
          enablePlan(planRemainder(draft, true));
          return "retain";
        }}
        busy={busy}
        isStreaming={streamingOnly}
        emptyAction={
          canStop && followUp
            ? {
                label: "Stop",
                icon: <SquareIcon className="size-3 fill-current" />,
                onClick: stop,
                confirmWithEscape: true,
              }
            : undefined
        }
        activeTurnId={
          canStop ? (turnId ?? status + ":" + (previous?.id ?? "")) : undefined
        }
        readOnly={readOnly}
        submitting={busy && !canStop}
        canSubmit={canSubmit}
        onStop={stop}
        onSubmit={async (prompt) => {
          // Finishing dictation can update the controlled draft and send it
          // before React renders again. Keep the authored Markdown and spacing.
          const latest = controller.read().view;
          if (
            latest?.chatId !== chatId ||
            latest.agent !== agent ||
            latest.queue?.editing?.id !== edit?.id
          )
            return;
          if (edit && queue) {
            if (latest.queue?.editing?.text !== prompt) return;
            await dispatch({
              type: "queue",
              chatId,
              revision: queue.revision,
              change: { type: "apply", id: edit.id, text: prompt },
            });
            return;
          }
          if (latest.draft.trim() !== prompt) return;
          if (followUp) {
            await dispatch({
              type: "enqueue",
              chatId,
              turnId,
              text: latest.draft,
              delivery: AcpChatController.delivery(view),
            });
            return;
          }
          const text =
            plan || canPreparePlan ? planRemainder(latest.draft) : undefined;
          if (text !== undefined) enablePlan(text, latest);
          else if (forkCommand.test(prompt)) {
            if (prompt !== "/fork") return;
            void dispatch({ type: "fork", chatId, command: true });
          } else void dispatch({ type: "send", chatId, text: latest.draft });
          editing.current?.focus();
        }}
        access={access}
        actions={{
          files: pickFiles
            ? {
                disabled: readOnly || AcpChatController.tooLong(draft),
                onSelect: () => void addFiles(),
              }
            : undefined,
          plan: planAvailable
            ? {
                active: plan === "plan",
                disabled: !canChangePlan,
                onChange: (active) => {
                  if (active) enablePlan();
                  else void dispatch(planAction(view, false));
                  editing.current?.focus();
                },
              }
            : undefined,
        }}
        modelLeading={<ContextMeter usage={usage} quota={view.quota} />}
        modelPicker={
          <AcpModelPicker
            key={chatId + agent}
            controller={controller}
            state={state}
            view={view}
          />
        }
      />
    </div>
  );
}
