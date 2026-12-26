"use client";

import { EditorSelectionIndicator } from "@/kits/agent-chat/editor-selection-indicator";

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  FileIcon,
  FolderIcon,
  ListChecksIcon,
  RefreshCwIcon,
  SquareIcon,
} from "lucide-react";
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
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@app/ui/components/popover";
import { Textarea } from "@app/ui/components/textarea";
import {
  ComposerMention,
  ComposerToolbarChip,
  ComposerToolbarTooltip,
} from "@/kits/composer";
import { WorkspaceMention } from "@/kits/composer/workspace-mention";
import type { AcpView } from "@/lib/agent-chat/acp-contract";
import { computeContextUsage } from "@/lib/agent-chat/context-usage";
import { ContextMeter } from "../shared/context-meter";
import { AcpChatController } from "./acp-chat-controller";
import { AcpModelPicker } from "./acp-model-picker";

const names = { claude: "Claude", codex: "Codex" };
const logos = { claude: ClaudeLogo, codex: CodexLogo };

type Command = NonNullable<AcpView["commands"]>[number];
type Option = Command & { path?: string; folder?: boolean };
type PathQuery = {
  chatId: string;
  draft: string;
  query: string;
  from: number;
  to: number;
};

function pathQuery(
  input: HTMLTextAreaElement,
  chatId: string
): PathQuery | undefined {
  const { value: draft, selectionStart: to, selectionEnd } = input;
  if (selectionEnd !== to) return;
  const match = /(?:^|\s)@(\S+)$/u.exec(draft.slice(0, to));
  if (!match) return;
  return {
    chatId,
    draft,
    query: match[1].toLowerCase(),
    from: to - match[1].length - 1,
    to,
  };
}

function usePathOptions(controller: AcpChatController, token?: PathQuery) {
  const [result, setResult] = useState<{
    token: PathQuery;
    options: Option[];
  }>();
  useEffect(() => {
    const search = controller.searchPaths;
    if (!token || !search) return;
    let current = true;
    const timer = setTimeout(() => {
      void search(token.chatId, token.query)
        .then((matches) => {
          if (!current) return;
          const options = matches.flatMap(({ path, kind }) => {
            if (!WorkspaceMention.isPath(path)) return [];
            const folder = kind === "directory";
            const parts = ComposerMention.pathParts({
              id: path,
              path,
              kind: folder ? "folder" : "file",
              label: WorkspaceMention.name(path),
            });
            return parts
              ? [{ path, folder, name: parts.name, description: parts.parent }]
              : [];
          });
          setResult({ token, options });
        })
        .catch(() => {
          if (current) setResult({ token, options: [] });
        });
    }, 90);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [controller, token]);
  return result?.token === token ? result?.options : undefined;
}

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

function suggestions(view: AcpView, offerPlan: boolean): Command[] {
  if (!/^\/[^\s/]*$/.test(view.draft)) return offerPlan ? [planCommand] : [];
  const prefix = view.draft.slice(1).toLowerCase();
  const options = (view.commands ?? []).filter(
    ({ name }) => !hiddenCommands.has(name.toLowerCase().replace(/[-_]/g, ""))
  );
  if (view.canFork && view.messages.length) {
    options.unshift({
      name: "fork",
      description: "Continue this chat in a new branch",
    });
  }
  // A fully typed agent command is ready to send. Plan is a composer action.
  if (options.some(({ name }) => name.toLowerCase() === prefix)) return [];
  if (offerPlan) options.unshift(planCommand);
  return options.filter(({ name }) => name.toLowerCase().startsWith(prefix));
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
  editing: RefObject<HTMLTextAreaElement | null>;
}) {
  const { agent, chatId, status, messages, draft } = view;
  const { dispatch } = controller;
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
  const canChangePlan =
    !!plan &&
    !busy &&
    status === "idle" &&
    !state.pending &&
    !AcpChatController.tooLong(draft);
  const planText = plan ? planRemainder(draft, true) : undefined;
  const requestedPlan = useRef<{ source: AcpView; text: string } | null>(null);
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
  const [completion, setCompletion] = useState<number>();
  const [lookup, setLookup] = useState<PathQuery>();
  const mention =
    completion !== undefined &&
    !readOnly &&
    lookup?.chatId === chatId &&
    lookup.draft === draft
      ? lookup
      : undefined;
  const paths = usePathOptions(controller, mention);
  const searching = !!mention && !paths;
  const options: Option[] =
    completion === undefined || readOnly
      ? []
      : mention
        ? (paths ?? [])
        : suggestions(view, planText !== undefined);
  const selected = Math.min(completion ?? 0, options.length - 1);
  const menu = useId();
  const replacing = useRef(false);
  const activeOption = useRef<HTMLButtonElement>(null);
  const [confirmUntil, setConfirmUntil] = useState(0);
  const turn = canStop ? status + ":" + (previous?.id ?? "") : undefined;

  useEffect(() => {
    editing.current?.focus({ preventScroll: true });
  }, [chatId, editing]);
  useEffect(() => {
    activeOption.current?.scrollIntoView({ block: "nearest" });
  }, [selected, draft]);
  useEffect(() => {
    setConfirmUntil(0);
  }, [turn]);
  useEffect(() => {
    if (!confirmUntil) return;
    const timer = setTimeout(
      () => setConfirmUntil(0),
      Math.max(0, confirmUntil - Date.now())
    );
    return () => clearTimeout(timer);
  }, [confirmUntil]);

  // Acknowledgement can arrive after a rejection or another keystroke.
  // Never strip the token from an unconfirmed or superseded draft.
  useEffect(() => {
    const request = requestedPlan.current;
    if (!request || state.pending === "plan") return;
    if (request.source === view && !state.error) return;
    if (!plan || state.error || view.error || request.source.draft !== draft) {
      requestedPlan.current = null;
    } else if (plan === "plan") {
      requestedPlan.current = null;
      void dispatch({ type: "draft", chatId, text: request.text });
    }
  }, [plan, state.pending, state.error, view, draft, chatId, dispatch]);

  function enablePlan(text: string) {
    if (!canChangePlan) return;
    setCompletion(undefined);
    editing.current?.focus({ preventScroll: true });
    if (plan === "plan") {
      void dispatch({ type: "draft", chatId, text });
      return;
    }
    requestedPlan.current = { source: view, text };
    void dispatch({ type: "plan", chatId, id: "plan" });
  }

  function send() {
    if (canSend) {
      setCompletion(undefined);
      const text = plan ? planRemainder(draft) : undefined;
      if (text !== undefined) enablePlan(text);
      else if (fork) void dispatch({ type: "fork", chatId, command: true });
      else void dispatch({ type: "send", chatId, text: draft });
    }
    editing.current?.focus({ preventScroll: true });
  }

  function replaceDraft(text: string, from = 0, to = draft.length) {
    const input = editing.current;
    if (!input || readOnly) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(from, to);
    // Chromium's editing command makes recall and completion a single native
    // undo step and emits the same input event as ordinary typing.
    replacing.current = true;
    if (!input.ownerDocument.execCommand("insertText", false, text))
      void dispatch({
        type: "draft",
        chatId,
        text: draft.slice(0, from) + text + draft.slice(to),
      });
    replacing.current = false;
    setCompletion(undefined);
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const { key, nativeEvent } = event;
    if (
      event.defaultPrevented ||
      nativeEvent.isComposing ||
      nativeEvent.keyCode === 229
    )
      return;
    if (key !== "Escape") setConfirmUntil(0);
    if (
      event.shiftKey ||
      (key !== "Enter" && (event.altKey || event.metaKey || event.ctrlKey))
    )
      return;
    if (key === "Escape") {
      if (!options.length && !searching && !canStop) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (options.length || searching) setCompletion(undefined);
      else if (Date.now() < confirmUntil) {
        setConfirmUntil(0);
        void dispatch({ type: "stop" });
      } else setConfirmUntil(Date.now() + 2000);
      return;
    }
    if (searching && (key === "Enter" || key === "Tab")) {
      // A fast confirmation while the menu is loading must not send the partial prompt.
      event.preventDefault();
      return;
    }
    if (options.length) {
      if (key === "ArrowDown" || key === "ArrowUp") {
        event.preventDefault();
        const offset = key === "ArrowDown" ? 1 : -1;
        setCompletion((selected + offset + options.length) % options.length);
        return;
      }
      if (key === "Tab" || key === "Enter") {
        event.preventDefault();
        if (!event.repeat) choose(options[selected]);
        return;
      }
    }
    if (key === "ArrowUp" && !draft && previous?.text && !readOnly) {
      event.preventDefault();
      if (!event.repeat) replaceDraft(previous.text);
    } else if (key === "Enter") {
      event.preventDefault();
      if (!event.repeat) send();
    }
  }

  function choose(option: Option) {
    if (option.path) {
      if (
        !mention ||
        editing.current?.selectionStart !== mention.to ||
        editing.current?.selectionEnd !== mention.to
      )
        return;
      // ACP gets only the same relative path the user sees in their text.
      const path = "./" + option.path + (option.folder ? "/" : "");
      const literal = /[\s"'`]/u.test(path) ? JSON.stringify(path) : path;
      return replaceDraft(
        literal + (mention.to === draft.length ? " " : ""),
        mention.from,
        mention.to
      );
    }
    if (option.name === "plan" && planText !== undefined)
      return enablePlan(planText);
    replaceDraft("/" + option.name + (option.hint ? " " : ""));
  }

  return (
    <Popover
      open={!!options.length}
      onOpenChange={(open) => {
        if (!open) setCompletion(undefined);
      }}
    >
      <PopoverAnchor asChild>
        <div className="@container rounded-xl border bg-background shadow-[0_1px_2px_rgb(0_0_0/0.03),0_4px_24px_rgb(0_0_0/0.04)] transition-colors focus-within:border-foreground/25 dark:bg-accent">
          {view.selectionLabel && (
            <div className="flex px-3 pt-2">
              <EditorSelectionIndicator
                label={view.selectionLabel}
                onClear={() => {
                  void dispatch({ type: "clearSelection", chatId });
                  editing.current?.focus();
                }}
              />
            </div>
          )}
          <Textarea
            ref={editing}
            aria-label="Message"
            aria-autocomplete="list"
            aria-controls={options.length ? menu : undefined}
            aria-activedescendant={
              options.length ? menu + "-" + selected : undefined
            }
            placeholder={"Message " + names[agent]}
            className="max-h-48 min-h-12 resize-none border-none bg-transparent px-3 pt-2.5 text-sm leading-[23px] shadow-none focus-visible:ring-0 dark:bg-transparent"
            value={draft}
            readOnly={readOnly}
            onBlur={() => {
              setCompletion(undefined);
              setConfirmUntil(0);
            }}
            onPointerDown={() => setConfirmUntil(0)}
            onSelect={(event) => {
              const input = event.currentTarget;
              if (
                mention &&
                input.value === mention.draft &&
                (input.selectionStart !== mention.to ||
                  input.selectionEnd !== mention.to)
              )
                setCompletion(undefined);
            }}
            onChange={(event) => {
              const text = event.currentTarget.value;
              void dispatch({ type: "draft", chatId, text });
              requestedPlan.current = null;
              const inlinePlan =
                agent === "codex" && /(?:^|\s)\/[a-z]*$/.test(text);
              const token =
                !replacing.current && controller.searchPaths
                  ? pathQuery(event.currentTarget, chatId)
                  : undefined;
              setLookup(token);
              setCompletion(
                !replacing.current &&
                  (token || text.startsWith("/") || inlinePlan)
                  ? 0
                  : undefined
              );
              // Startup belongs to an explicit gesture. Restoring drafts, recalling
              // prompts and pasting an absolute path must not start a session.
              if (
                !replacing.current &&
                ((!draft && text === "/") ||
                  (inlinePlan && text.endsWith(" /plan"))) &&
                !view.plan &&
                !view.commands &&
                !view.models &&
                (event.nativeEvent as InputEvent).inputType === "insertText"
              ) {
                void dispatch({ type: "prepare", chatId });
              }
            }}
            onKeyDown={keyDown}
          />
          {forkWarning && (
            <p
              role="status"
              className="px-3 pb-1 text-xs text-muted-foreground"
            >
              {forkWarning}
            </p>
          )}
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
            {plan === "plan" && (
              <ComposerToolbarChip
                icon={<ListChecksIcon />}
                label="Plan"
                tooltip={planCommand.description}
                disabled={!canChangePlan}
                onRemove={() => {
                  void dispatch({ type: "plan", chatId, id: "default" });
                  editing.current?.focus({ preventScroll: true });
                }}
              />
            )}
            <div className="ml-auto flex min-w-0 items-center justify-end">
              {usage && <ContextMeter usage={usage} />}
              <AcpModelPicker
                key={chatId + agent}
                controller={controller}
                state={state}
                view={view}
              />
            </div>
            <ComposerToolbarTooltip
              label={busy ? "Stop" : "Send"}
              shortcut={busy ? "Esc ×2" : "Enter"}
            >
              <Button
                aria-label={busy ? "Stop" : "Send"}
                aria-keyshortcuts={busy ? "Escape" : "Enter"}
                size="icon-xs"
                className="ml-1 size-7 rounded-full"
                disabled={busy ? !canStop : !canSend}
                onClick={busy ? () => void dispatch({ type: "stop" }) : send}
              >
                {canStop && confirmUntil ? (
                  <kbd
                    aria-hidden
                    className="font-sans text-[10px] font-semibold"
                  >
                    Esc
                  </kbd>
                ) : busy ? (
                  <SquareIcon className="size-3 fill-current" />
                ) : (
                  <ArrowUpIcon className="size-4" />
                )}
              </Button>
            </ComposerToolbarTooltip>
            <span className="sr-only" role="status">
              {canStop && confirmUntil ? "Press Escape again to stop." : ""}
            </span>
          </div>
        </div>
      </PopoverAnchor>
      <PopoverContent
        id={menu}
        role="listbox"
        aria-label={mention ? "Workspace paths" : "Commands"}
        side="top"
        sideOffset={8}
        className="max-h-[min(16rem,var(--radix-popover-content-available-height))] w-[var(--radix-popover-trigger-width)] overflow-y-auto rounded-xl p-1"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          if (event.repeat || event.isComposing || event.keyCode === 229)
            event.preventDefault();
        }}
      >
        {options.map((option, index) => (
          <button
            key={option.path ?? option.name}
            id={menu + "-" + index}
            type="button"
            role="option"
            disabled={!option.path && option.name === "plan" && !canChangePlan}
            aria-selected={index === selected}
            ref={index === selected ? activeOption : undefined}
            tabIndex={-1}
            title={option.path ?? option.description}
            className="flex w-full items-baseline gap-2 rounded-md px-2 py-1 text-start text-sm aria-selected:bg-accent disabled:opacity-50"
            onMouseDown={(event) => event.preventDefault()}
            onMouseMove={() => setCompletion(index)}
            onClick={() => choose(option)}
          >
            {option.path &&
              (option.folder ? (
                <FolderIcon
                  aria-hidden
                  className="size-3.5 shrink-0 self-center text-muted-foreground"
                />
              ) : (
                <FileIcon
                  aria-hidden
                  className="size-3.5 shrink-0 self-center text-muted-foreground"
                />
              ))}
            <span className="max-w-full truncate">
              {option.path ? "" : "/"}
              {option.name}
            </span>
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              {option.hint || option.description}
            </span>
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
