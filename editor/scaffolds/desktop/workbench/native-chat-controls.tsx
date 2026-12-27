"use client";

import { useEffect, useRef, useState } from "react";
import {
  ModelPickerPopover,
  ModelEffortPanel,
  ModelPickerList,
  ModelPickerOption,
  type ModelSpeed,
} from "./model-picker";
import { toast } from "sonner";
import { app, useDesktopBridge } from "@/lib/desktop/bridge";
import { lifecycleFailures } from "../shared/chat-lifecycle-outcome";
import type {
  NativeChatEffort,
  NativeChatCatalogEntry,
  NativeChatSpeed,
  NativeChatTurnCapabilities,
  NativeChatProfileCatalog,
  NativeChatProfileSelection,
} from "@grida/desktop-bridge";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  RotateCcwIcon,
  EllipsisVerticalIcon,
  ExternalLinkIcon,
  EyeOffIcon,
  FolderIcon,
  GitForkIcon,
  PanelLeftOpenIcon,
  PencilIcon,
  SearchIcon,
  SparklesIcon,
  SettingsIcon,
  Trash2Icon,
} from "lucide-react";
import {
  OpenRouterLogo,
  VercelLogo,
  GridaMarkInset,
  OllamaLogo,
  OpenAILogo,
} from "@grida/react-icons/logos";
import { Button } from "@app/ui/components/button";
import { chatActivity } from "@/lib/agent-chat/native-chat-activity";
import { ChatActivityIndicators } from "./chat-activity-indicators";
import { cn } from "@app/ui/lib/utils";
import { NativeEffortSlider } from "./native-effort-slider";
import { ComposerControlSkeleton } from "../shared/composer-control-skeleton";
import {
  ComposerToolbarTooltip,
  composerToolbarButtonClassName,
} from "@/kits/composer";
import { CommandGroup, CommandItem } from "@app/ui/components/command";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from "@app/ui/components/dialog";
import { Input } from "@app/ui/components/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@app/ui/components/dropdown-menu";
import {
  NEW_CHAT_TITLE,
  type NativeChatController,
  type NativeChatView,
} from "@/lib/agent-chat/native-chat-controller";
import {
  ChatListHeader,
  ChatTitleInput,
  selectAll,
  CopyChatId,
  useChatOptions,
} from "./chat-list-header";
import { useChatAgents, useRestoreChatWindow } from "./chat-agents";
import { useNativeChatWindowState } from "./use-native-chat-window-state";
import { ChatGptRecoveryNotice } from "../shared/chatgpt-recovery-notice";
import { ChatGptSubscriptionRecovery } from "@/lib/agent-chat/chatgpt-subscription-recovery";

export function ReturnChatToMainWindowButton() {
  const returnToMainWindow = useDesktopBridge()?.nativeChat?.returnToMainWindow;
  const { canReturn } = useNativeChatWindowState();
  const [returning, setReturning] = useState(false);
  if (!canReturn || !returnToMainWindow) return null;

  async function returnChat() {
    if (!returnToMainWindow || returning) return;
    setReturning(true);
    try {
      await returnToMainWindow();
    } catch {
      toast.error("Couldn't return chat to the main window.");
    } finally {
      setReturning(false);
    }
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className="desktop-no-drag ms-auto"
      disabled={returning}
      aria-label="Return to main window"
      title="Return to main window"
      onClick={() => void returnChat()}
    >
      <PanelLeftOpenIcon aria-hidden className="size-3.5" />
    </Button>
  );
}

export function NativeChatHeader({
  controller,
  state,
  workspaceId,
  workingDirectory,
  disabled = false,
  onChatSelected,
  onFind,
  onOpenWindow,
  onOpenDraftWindow,
}: {
  controller: NativeChatController;
  state: NativeChatView;
  workspaceId?: string;
  workingDirectory?: string;
  disabled?: boolean;
  onChatSelected?: () => void;
  onFind?: () => void;
  onOpenWindow?: (attachmentId: string) => Promise<void>;
  onOpenDraftWindow?: () => Promise<void>;
}) {
  const catalog = useDesktopBridge()?.chatCatalog;
  const [openingWindow, setOpeningWindow] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{
    scope: number;
    entry: NativeChatCatalogEntry;
  } | null>(null);
  const chatListTrigger = useRef<HTMLButtonElement>(null);
  const pickerOpen = useRef(false);
  const renaming = useRef(false);
  const openingFind = useRef(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const title = state.selected
    ? controller.chatTitle(state.selected)
    : NEW_CHAT_TITLE;
  const entry = state.catalogEntry;
  const options = useChatOptions(
    state.scope,
    () => controller.read().scope,
    pickerOpen
  );
  const canOpenWindow =
    !!onOpenWindow &&
    !disabled &&
    !state.loading &&
    state.selected !== null &&
    !!controller.presentedAttachmentId;
  const canOpenDraftWindow =
    !!onOpenDraftWindow &&
    !disabled &&
    !state.loading &&
    state.selected === null &&
    !!controller.windowDraftId;
  useRestoreChatWindow(
    "grida",
    state.selected,
    canOpenWindow || canOpenDraftWindow,
    () => void openChatWindow()
  );
  const showOptions =
    state.selected !== null &&
    (entry || state.catalogEntryError || canOpenWindow || onFind);
  useEffect(() => {
    if (disabled) return;
    const visible = () => pickerOpen.current && !document.hidden;
    const release = controller.observeChatList(
      visible,
      workspaceId && catalog
        ? async () =>
            (await catalog.list({ workspaceId, limit: 1 })).hasUnreadChats
        : undefined
    );
    const restore = () => {
      if (visible()) void controller.listChats(controller.read().catalogCursor);
    };
    document.addEventListener("visibilitychange", restore);
    return () => {
      document.removeEventListener("visibilitychange", restore);
      release();
    };
  }, [catalog, controller, disabled, workspaceId]);
  async function openChatWindow() {
    const { scope, selected, loading } = controller.read();
    const attachmentId = controller.presentedAttachmentId;
    const open =
      selected && attachmentId && onOpenWindow
        ? () => onOpenWindow(attachmentId)
        : canOpenDraftWindow
          ? onOpenDraftWindow
          : undefined;
    if (
      !open ||
      disabled ||
      openingWindow ||
      loading ||
      scope !== state.scope ||
      selected !== state.selected
    )
      return;
    setOpeningWindow(true);
    try {
      await open();
      options.close();
    } catch (error) {
      if (
        !selected &&
        error instanceof Error &&
        !error.message.startsWith("native_chat_")
      )
        toast.error(error.message);
      else toast.error("Couldn't pop out this chat.");
    } finally {
      setOpeningWindow(false);
    }
  }

  async function archiveChat() {
    const profileId = state.profiles?.active ?? undefined;
    const archived = await controller.setChatArchived(true);
    if (!archived) return;
    const view = {
      label: "View",
      onClick: () => void controller.focusChat(archived.sessionId, profileId),
    };
    const { undo } = archived;
    toast("Chat archived", {
      icon: <ArchiveIcon aria-hidden className="size-4" />,
      description: lifecycleFailures(archived.failed, "archived"),
      ...(undo
        ? {
            cancel: view,
            actionButtonStyle: { marginInlineStart: 0 },
            action: {
              label: "Undo",
              onClick: () => {
                void undo()
                  .then((result) => {
                    const failure = lifecycleFailures(
                      result?.failed,
                      "restored"
                    );
                    if (failure) toast.warning(failure);
                  })
                  .catch(() => {
                    toast.error("Couldn't undo archiving this chat.");
                  });
              },
            },
          }
        : { action: view }),
    });
  }

  async function restoreChat() {
    const restored = await controller.setChatArchived(false);
    if (!restored) return;
    toast("Chat unarchived", {
      icon: <ArchiveRestoreIcon aria-hidden className="size-4" />,
      description: lifecycleFailures(restored.failed, "restored"),
    });
  }

  async function deleteChat() {
    if (await controller.deleteSavedChat()) {
      toast("Chat deleted", {
        icon: <Trash2Icon aria-hidden className="size-4" />,
      });
    }
  }

  async function renameFromList(sessionId: string) {
    if (
      controller.read().selected !== sessionId &&
      controller.canRenameSavedChat
    ) {
      const { scope } = controller.read();
      const entry = await controller.renameSavedChat(sessionId);
      if (controller.read().scope === scope) setRenameTarget({ scope, entry });
      return;
    }
    if (controller.read().selected !== sessionId)
      await controller.select(sessionId);
    const { scope, selected, catalogEntry } = controller.read();
    if (selected === sessionId && catalogEntry?.sessionId !== sessionId)
      await controller.readChatDetails();
    const current = controller.read();
    if (current.scope !== scope) return;
    if (current.catalogEntry?.sessionId === sessionId) controller.beginRename();
    else onChatSelected?.();
  }
  return (
    <ChatListHeader
      testId="native-chat-header"
      controller={controller}
      state={state}
      activityFor={(id) => chatActivity(state, id)}
      openRef={pickerOpen}
      chatListTrigger={chatListTrigger}
      disabled={disabled}
      onChatSelected={onChatSelected}
      renderOptions={(id, afterClose) => (
        <ChatMenuItems
          controller={controller}
          state={state}
          sessionId={id}
          listed
          workingDirectory={workingDirectory}
          onRename={
            (id === state.selected ? !!entry : controller.canOrganizeChats)
              ? () =>
                  afterClose(
                    () =>
                      void renameFromList(id).catch(() => {
                        toast.error("Couldn't load this chat to rename it.");
                        onChatSelected?.();
                      })
                  )
              : undefined
          }
          onArchive={archiveChat}
          onRestore={restoreChat}
          onDelete={deleteChat}
        />
      )}
    >
      {renameTarget && renameTarget.scope === state.scope && (
        <RenameSavedChatDialog
          controller={controller}
          entry={renameTarget.entry}
          close={() => setRenameTarget(null)}
          restoreFocus={() => chatListTrigger.current?.focus()}
        />
      )}
      {state.catalogDraft ? (
        <ChatTitleInput
          inputRef={titleInput}
          focusOnMount={!renaming.current}
          value={state.catalogDraft.text}
          disabled={state.catalogChanging}
          onChange={(text) => controller.changeTitle(text)}
          onCommit={() => void controller.saveTitle()}
          onCancel={() => controller.cancelRename()}
        />
      ) : (
        <span
          className="min-w-0 flex-1 truncate text-muted-foreground"
          title={title}
          onDoubleClick={() => controller.beginRename()}
        >
          <ChatTitleText
            key={state.selected ?? "new"}
            text={title}
            reveal={!!state.selected && state.titleArrived === state.selected}
            onRevealed={() => controller.acknowledgeTitle()}
          />
          {state.catalogEntry?.archived && " · Archived"}
        </span>
      )}
      <ChatActivityIndicators {...chatActivity(state)} running={false} />
      {(canOpenWindow || canOpenDraftWindow) && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={openingWindow}
          aria-busy={openingWindow}
          aria-label="Pop out chat"
          title="Pop out chat"
          onClick={() => void openChatWindow()}
        >
          <ExternalLinkIcon aria-hidden className="size-3.5" />
        </Button>
      )}
      {showOptions && (
        <DropdownMenu open={options.open} onOpenChange={options.onOpenChange}>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Chat options"
              title="Chat options"
            >
              <EllipsisVerticalIcon className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="w-52"
            onCloseAutoFocus={(e) => {
              if (!options.canRestore(e)) {
                openingFind.current = false;
                renaming.current = false;
                return;
              }
              if (openingFind.current) {
                openingFind.current = false;
                // Let Radix restore the trigger before Find captures focus.
                if (onFind) queueMicrotask(onFind);
              }
              // Hand focus to the title field a rename just opened, with the
              // whole title selected.
              if (renaming.current) {
                e.preventDefault();
                selectAll(titleInput.current);
                requestAnimationFrame(() => selectAll(titleInput.current));
              }
              renaming.current = false;
            }}
          >
            {onFind && (
              <DropdownMenuItem
                onSelect={() => {
                  openingFind.current = true;
                }}
              >
                <SearchIcon aria-hidden />
                Find in chat
              </DropdownMenuItem>
            )}
            <ChatMenuItems
              controller={controller}
              state={state}
              sessionId={state.selected}
              workingDirectory={workingDirectory}
              openingWindow={openingWindow}
              onPopOut={
                canOpenWindow
                  ? (event) => {
                      event.preventDefault();
                      void openChatWindow();
                    }
                  : undefined
              }
              onRename={
                entry
                  ? () => {
                      renaming.current = true;
                      controller.beginRename();
                    }
                  : undefined
              }
              onArchive={archiveChat}
              onRestore={restoreChat}
              onDelete={deleteChat}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </ChatListHeader>
  );
}

function RenameSavedChatDialog({
  controller,
  entry,
  close,
  restoreFocus,
}: {
  controller: NativeChatController;
  entry: NativeChatCatalogEntry;
  close: () => void;
  restoreFocus: () => void;
}) {
  const [basis, setBasis] = useState(entry);
  const [title, setTitle] = useState(entry.title ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);

  async function save() {
    const value = title.trim();
    if (saving) return;
    if (/\p{Cc}/u.test(value) || new TextEncoder().encode(value).length > 256) {
      setError(
        "Use a title of at most 256 UTF-8 bytes without control characters."
      );
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      await controller.renameSavedChat(basis.sessionId, {
        title: value || null,
        revision: basis.revision,
      });
      close();
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("session_catalog_revision_changed")
      ) {
        const current = await controller
          .renameSavedChat(basis.sessionId)
          .catch(() => null);
        if (current) setBasis(current);
        setError("The chat changed. Review its details and try again.");
      } else {
        setError("Couldn't rename this chat. Try again.");
      }
    } finally {
      setSaving(false);
    }
  }
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          selectAll(input.current);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus();
        }}
      >
        <DialogTitle>Rename saved chat</DialogTitle>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Input
            ref={input}
            aria-label="Chat title"
            value={title}
            disabled={saving}
            onChange={(event) => setTitle(event.target.value)}
          />
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              Rename
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ChatMenuItems({
  controller,
  state,
  sessionId,
  listed = false,
  workingDirectory,
  openingWindow = false,
  onPopOut,
  onRename,
  onArchive,
  onRestore,
  onDelete,
}: {
  controller: NativeChatController;
  state: NativeChatView;
  sessionId: string | null;
  listed?: boolean;
  workingDirectory?: string;
  openingWindow?: boolean;
  onPopOut?: (event: Event) => void;
  onRename?: () => void;
  onArchive: () => void;
  onRestore: () => void;
  onDelete: () => void;
}) {
  const active = state.selected === sessionId;
  const entry = active ? state.catalogEntry : null;
  const copyId = entry?.sessionId ?? (listed ? sessionId : null);
  const canMarkUnread = copyId && controller.chatReadState(copyId);
  const canFork = entry && controller.commandChoices.includes("fork");
  const canArchive = entry && !entry.archived;
  const canDelete = entry?.deletionAvailable;
  const canRetry = active && state.catalogEntryError;

  return (
    <>
      {onPopOut && (
        <>
          <DropdownMenuItem disabled={openingWindow} onSelect={onPopOut}>
            <ExternalLinkIcon aria-hidden />
            {openingWindow ? "Popping out chat…" : "Pop out chat"}
          </DropdownMenuItem>
          {(copyId || canRetry) && <DropdownMenuSeparator />}
        </>
      )}
      {onRename && (
        <DropdownMenuItem disabled={state.catalogChanging} onSelect={onRename}>
          <PencilIcon aria-hidden />
          Rename
        </DropdownMenuItem>
      )}
      {copyId && canMarkUnread && (
        <DropdownMenuItem
          onSelect={() => void controller.markChatUnread(copyId)}
        >
          <EyeOffIcon aria-hidden />
          Mark as unread
        </DropdownMenuItem>
      )}
      {(onRename || canMarkUnread) && <DropdownMenuSeparator />}
      {canFork && (
        <>
          <DropdownMenuItem
            disabled={state.acting || !!state.commandRunning}
            onSelect={() =>
              void controller.runComposerCommand("fork").catch(() => {})
            }
          >
            <GitForkIcon aria-hidden />
            Fork chat
          </DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      )}
      {copyId && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <CopyIcon aria-hidden />
            Copy
          </DropdownMenuSubTrigger>
          <DropdownMenuPortal>
            <DropdownMenuSubContent
              sideOffset={8}
              className="w-max max-w-(--radix-dropdown-menu-content-available-width)"
            >
              <CopyChatId id={copyId} />
              {workingDirectory && (
                <DropdownMenuItem
                  onSelect={() =>
                    void copyChatValue(
                      workingDirectory,
                      "Working directory copied"
                    )
                  }
                >
                  <FolderIcon aria-hidden />
                  Copy working directory
                </DropdownMenuItem>
              )}
            </DropdownMenuSubContent>
          </DropdownMenuPortal>
        </DropdownMenuSub>
      )}
      {(entry || canDelete) && <DropdownMenuSeparator />}
      {canArchive && (
        <DropdownMenuItem disabled={state.catalogChanging} onSelect={onArchive}>
          <ArchiveIcon aria-hidden />
          Archive
        </DropdownMenuItem>
      )}
      {entry?.archived && (
        <DropdownMenuItem disabled={state.catalogChanging} onSelect={onRestore}>
          <ArchiveRestoreIcon aria-hidden />
          Unarchive
        </DropdownMenuItem>
      )}
      {canDelete && (
        <DropdownMenuItem
          disabled={!controller.canDeleteSavedChat}
          onSelect={onDelete}
        >
          <Trash2Icon aria-hidden />
          Permanently delete
        </DropdownMenuItem>
      )}
      {canRetry && (
        <>
          {copyId && <DropdownMenuSeparator />}
          <DropdownMenuItem onSelect={() => void controller.readChatDetails()}>
            Retry chat details
          </DropdownMenuItem>
        </>
      )}
    </>
  );
}

async function copyChatValue(value: string, confirmation: string) {
  try {
    await navigator.clipboard.writeText(value);
    toast.success(confirmation);
  } catch {
    toast.error("Couldn't copy to the clipboard.");
  }
}

/** Effort stops from least to most, as shown on the slider. */
const EFFORT_STOPS = ["low", "medium", "high", "xhigh", "ultra"] as const;
type EffortStop = (typeof EFFORT_STOPS)[number];
const EFFORT_LABEL: Record<EffortStop, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  ultra: "Ultra",
};
const DEFAULT_EFFORT: EffortStop = "medium";

function effortStop(effort: NativeChatEffort | undefined): EffortStop {
  return !effort || effort === "standard" ? DEFAULT_EFFORT : effort;
}

const OPENAI_MODEL_LIST_ERRORS = {
  unavailable: "Couldn’t load OpenAI API models.",
  keyRejected: "OpenAI rejected the project key. Replace it in Settings.",
  modelsForbidden: "The OpenAI project key needs permission to list models.",
  noCompatibleModels: "This OpenAI project has no compatible models.",
} satisfies Record<
  Exclude<NonNullable<NativeChatProfileCatalog["openAiIssue"]>, "loading">,
  string
>;

const OPENAI_MODEL_REFRESH_INTERVAL_MS = 500;

export function NativeModelPicker({
  profiles,
  busy,
  onSelect,
  onRefresh,
  refreshError,
  loading,
  initialError,
  effort,
  onEffort,
  speed,
  ultraAvailable,
  ultraOffered = true,
  defaultUnavailable,
  goal = false,
  subscription,
}: {
  profiles: NativeChatProfileCatalog | null;
  busy: boolean;
  /**
   * Choose another model. Absent when this chat runs on a fixed connection,
   * such as a deck nested in a project; the picker then offers effort only.
   */
  onSelect?: (selection: NativeChatProfileSelection) => void;
  onRefresh: () => void;
  /** Last catalogue reload failed; existing choices remain usable. */
  refreshError?: string | null;
  /** Initial catalogue or saved selection is still being read. */
  loading?: boolean;
  /** A first read failed before the picker had a resolved selection. */
  initialError?: string | null;
  effort?: NativeChatEffort;
  onEffort?: (effort: NativeChatEffort) => void;
  speed?: {
    value: NativeChatSpeed;
    capabilities: NativeChatTurnCapabilities | null;
    onChange(speed: NativeChatSpeed): void;
    refresh(): void;
  };
  /** Negotiated harness support; absent until the installed host is checked. */
  ultraAvailable?: boolean;
  /**
   * False when this chat cannot use Ultra on any connection, such as a side
   * chat; effort then stops at Extra high.
   */
  ultraOffered?: boolean;
  /** The default connection cannot run; ask for an explicit choice. */
  defaultUnavailable?: boolean;
  /** The next send starts a goal, whose turns keep the model's reasoning. */
  goal?: boolean;
  subscription?: {
    notice?: ChatGptSubscriptionRecovery.Notice;
    progress?: ChatGptSubscriptionRecovery.Progress;
    reconnected?: boolean;
    onReconnect?: () => void;
    onCancel?: () => void;
  };
}) {
  const desktop = useDesktopBridge();
  const [open, setOpen] = useState(false);
  const hosted = useChatAgents()?.hosted !== false;
  const [view, setView] = useState<"effort" | "models">("effort");
  const [allModels, setAllModels] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const stop = effortStop(effort);
  const stops: readonly EffortStop[] = ultraOffered
    ? EFFORT_STOPS
    : EFFORT_STOPS.filter((value) => value !== "ultra");
  const savedSelection = profiles?.saved.find((p) => p.id === profiles.active);
  const selected =
    savedSelection ?? profiles?.choices.find((p) => p.id === profiles.active);
  const label =
    selected?.model ??
    (hosted &&
    !defaultUnavailable &&
    (profiles?.active === null || (!profiles && !onSelect))
      ? "Default model"
      : !profiles || !onSelect
        ? "Model"
        : "Choose model");
  const selectedId = selected?.id;
  const models = [
    ...(profiles?.choices ?? []).map((p) => ({
      ...p,
      saved: !!profiles?.saved.some((saved) => saved.id === p.id),
      available: true,
    })),
    ...(profiles?.saved ?? [])
      .filter(
        (saved) =>
          (!saved.subscriptionPreferenceId || saved.id === selectedId) &&
          !profiles?.choices.some((p) => p.id === saved.id)
      )
      .map((p) => ({ ...p, saved: true })),
  ];
  // Keep the current connection close at hand; search always spans the catalogue.
  // (see test/desktop-agent-chat-model-refresh.md)
  const nearbyModels = selected
    ? models
        .filter(
          (p) => p.connection === selected.connection && p.id !== selectedId
        )
        .slice(0, 4)
    : models;
  const compact = !!selected && !allModels && !modelSearch.trim();
  const visibleModels = compact
    ? models.filter((p) => p.id === selectedId || nearbyModels.includes(p))
    : models;
  const modelGroups = Array.from(
    new Set(visibleModels.map((p) => p.connection)),
    (connection) => ({
      connection,
      models: visibleModels.filter((p) => p.connection === connection),
    })
  );
  // Catalogue support can offer Ultra before startup; an actual negotiated
  // refusal takes precedence over that optimistic installed-host metadata.
  const ultra = ultraOffered && (ultraAvailable ?? selected?.ultra === true);
  const choose = (selection: NativeChatProfileSelection) => {
    onSelect?.(selection);
    setView("effort");
    setAllModels(false);
    setModelSearch("");
    if (!onEffort) setOpen(false);
  };
  // Model-list entry reloads choices; effort changes leave them alone.
  // (see test/desktop-agent-chat-model-refresh.md)
  const showModels = !!onSelect && (!onEffort || view === "models");
  const showEffort = !showModels && !!onEffort;
  const subscriptionNotice = subscription?.notice;
  const editingEffort = open && showEffort;
  const speedAvailable = !!speed?.capabilities?.speeds.length;
  const responseSpeed: ModelSpeed | undefined = speed && {
    value: speed.value,
    available: speed.capabilities?.speeds ?? [],
    onChange: (value) => speed.onChange(value),
  };
  const speedStatus = speed?.capabilities?.status;
  const speedError = subscriptionNotice
    ? null
    : speedStatus === "reauthenticationRequired"
      ? "Sign in to ChatGPT again to check faster speeds."
      : speedStatus === "unavailable"
        ? "Couldn’t check available speeds."
        : null;
  const resetSpeed =
    !!speed?.capabilities && speed.value !== "standard" && !speedAvailable;
  const discoveryIssue =
    !subscriptionNotice && !subscription?.progress
      ? profiles?.subscriptionIssue
      : undefined;
  const modelListError =
    subscriptionNotice?.kind === "unavailable"
      ? undefined
      : (refreshError ??
        (discoveryIssue === "unavailable"
          ? "Couldn’t load ChatGPT models."
          : discoveryIssue === "reauthenticationRequired" &&
              !subscription?.onReconnect
            ? "Sign in to ChatGPT again to load its models."
            : undefined));
  const gatewayApiKeyError =
    profiles?.gatewayApiKeyIssue === "unavailable"
      ? "Couldn’t load models for the Grida Gateway API-key connection."
      : profiles?.gatewayApiKeyIssue === "noCompatibleModels"
        ? "Grida Gateway has no compatible chat models available."
        : undefined;
  const openAiIssue = profiles?.openAiIssue;
  const openAiLoading = openAiIssue === "loading" && !refreshError;
  const openAiModelError =
    openAiIssue &&
    openAiIssue !== "loading" &&
    OPENAI_MODEL_LIST_ERRORS[openAiIssue];
  const refreshOpenAi =
    open && showModels && openAiLoading && !busy && !loading && !initialError;
  const refreshModels = useRef(onRefresh);
  useEffect(() => {
    refreshModels.current = onRefresh;
  }, [onRefresh]);
  useEffect(() => {
    if (!refreshOpenAi) return;
    // The profile reader shares overlapping reads. Poll only while the list
    // can show the result of Main's pending discovery.
    const timer = setInterval(
      () => refreshModels.current(),
      OPENAI_MODEL_REFRESH_INTERVAL_MS
    );
    return () => clearInterval(timer);
  }, [refreshOpenAi]);
  if (initialError)
    return (
      <ComposerToolbarTooltip label={initialError}>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label="Retry loading models"
          className={cn(
            composerToolbarButtonClassName,
            "w-32 min-w-16 shrink text-muted-foreground"
          )}
          disabled={busy}
          onClick={onRefresh}
        >
          <RotateCcwIcon className="size-3.5" />
          Retry
        </Button>
      </ComposerToolbarTooltip>
    );
  if (loading) return <ComposerControlSkeleton kind="model" />;
  return (
    <ModelPickerPopover
      open={open}
      disabled={busy}
      editingEffort={editingEffort}
      label={label}
      icon={<ConnectionIcon connection={selected?.connection} />}
      effort={onEffort ? EFFORT_LABEL[stop] : undefined}
      speed={responseSpeed}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setView("effort");
          setAllModels(false);
          setModelSearch("");
          setSettingsError(null);
          speed?.refresh();
          if (onSelect && !onEffort) onRefresh();
        }
      }}
    >
      {showEffort && (
        <ModelEffortPanel
          title={EFFORT_LABEL[stop]}
          label={
            !onSelect && label === "Default model"
              ? "This chat uses the default model"
              : label
          }
          icon={
            (onSelect || selected) && (
              <ConnectionIcon connection={selected?.connection} />
            )
          }
          speed={responseSpeed}
          disabled={busy}
          onModels={
            onSelect
              ? () => {
                  setView("models");
                  setAllModels(false);
                  setModelSearch("");
                  onRefresh();
                }
              : undefined
          }
          onReset={
            stop !== DEFAULT_EFFORT ? () => onEffort(DEFAULT_EFFORT) : undefined
          }
        >
          <NativeEffortSlider
            labels={stops.map((value) => EFFORT_LABEL[value])}
            value={Math.min(stops.indexOf(stop), stops.length - 1)}
            onValueChange={(index) => {
              const next = stops[index];
              if (next && next !== stop && (next !== "ultra" || ultra))
                onEffort(next);
            }}
          />
          {goal && (
            <p className="text-[11px] text-muted-foreground">
              Goal turns use the model&apos;s default reasoning. Ultra adds an
              independent review.
            </p>
          )}
          {!goal && selected && !selected.reasoning && (
            <p className="text-[11px] text-muted-foreground">
              This model uses its own reasoning level.
              {ultra && " Ultra still extends the work."}
            </p>
          )}
        </ModelEffortPanel>
      )}
      {showModels && (
        <ModelPickerList
          onBack={onEffort ? () => setView("effort") : undefined}
          search={modelSearch}
          onSearchChange={setModelSearch}
          empty="No models found. Add a provider in Settings."
        >
          {!compact && hosted && (
            <CommandGroup>
              <CommandItem
                value="Default model"
                onSelect={() => choose({ kind: "default" })}
              >
                <GridaMarkInset className="size-3.5" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span>Default</span>
                  <span className="text-[10px] text-muted-foreground">
                    Recommended model
                  </span>
                </span>
                {profiles?.active === null && !defaultUnavailable && (
                  <CheckIcon className="ml-auto size-3.5" />
                )}
              </CommandItem>
            </CommandGroup>
          )}
          {modelGroups.map((group) => (
            <CommandGroup key={group.connection} heading={group.connection}>
              {group.models.map((p) => (
                <ModelPickerOption
                  key={p.id}
                  label={p.model}
                  icon={<ConnectionIcon connection={p.connection} />}
                  selected={(selectedId ?? profiles?.active) === p.id}
                  value={`${p.connection} ${p.model} ${p.id}`}
                  disabled={
                    !p.available ||
                    (!!subscription?.progress &&
                      ChatGptSubscriptionRecovery.isSubscription(p))
                  }
                  onSelect={() =>
                    choose({
                      kind: p.saved ? "saved" : "new",
                      id: p.id,
                    })
                  }
                >
                  {!p.available &&
                    (p.id !== selected?.id || !subscriptionNotice) && (
                      <span className="text-[10px] text-muted-foreground">
                        Unavailable
                      </span>
                    )}
                </ModelPickerOption>
              ))}
            </CommandGroup>
          ))}
          {!modelSearch.trim() &&
            (compact || desktop?.window.open_settings) && (
              <CommandGroup className="border-t">
                <CommandItem
                  value={compact ? "Show all models" : "Manage models"}
                  onSelect={() => {
                    if (compact) {
                      setAllModels(true);
                    } else {
                      setOpen(false);
                      void app.openSettings("models").catch(() => {
                        setSettingsError(
                          "Couldn't open Settings. Restart Desktop and try again."
                        );
                        setView("models");
                        setOpen(true);
                      });
                    }
                  }}
                  className="text-muted-foreground"
                >
                  {!compact && <SettingsIcon className="size-3.5" />}
                  {compact ? "Show all models" : "Manage models"}
                  <ChevronRightIcon className="ml-auto size-3.5" />
                </CommandItem>
              </CommandGroup>
            )}
        </ModelPickerList>
      )}
      {subscriptionNotice && (
        <div className="border-t px-3 py-2">
          <ChatGptRecoveryNotice
            notice={subscriptionNotice}
            disabled={busy}
            onReconnect={subscription?.onReconnect}
            onCancel={subscription?.onCancel}
            onRetry={onRefresh}
          />
        </div>
      )}
      {showEffort && speed && (speedError || resetSpeed) && (
        <div className="flex flex-wrap items-center gap-1.5 border-t px-3 py-2">
          {speedError && (
            <p className="w-full text-xs text-muted-foreground">{speedError}</p>
          )}
          {speedStatus === "unavailable" && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={speed.refresh}
            >
              Retry availability
            </Button>
          )}
          {resetSpeed && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => speed.onChange("standard")}
            >
              Use Standard
            </Button>
          )}
        </div>
      )}
      {showModels && settingsError && (
        <p role="alert" className="px-3 py-2 text-xs text-destructive">
          {settingsError}
        </p>
      )}
      {showModels && openAiLoading && (
        <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
          Loading OpenAI API models…
        </p>
      )}
      {showModels &&
        (modelListError || openAiModelError || gatewayApiKeyError) && (
          <div
            role="alert"
            className="flex items-center gap-2 px-3 py-2 text-xs"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-1 text-muted-foreground">
              {modelListError && <span>{modelListError}</span>}
              {openAiModelError && <span>{openAiModelError}</span>}
              {gatewayApiKeyError && <span>{gatewayApiKeyError}</span>}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={busy}
              onClick={onRefresh}
            >
              Retry
            </Button>
          </div>
        )}
    </ModelPickerPopover>
  );
}

function ConnectionIcon({ connection }: { connection?: string }) {
  const Icon =
    connection === "OpenRouter"
      ? OpenRouterLogo
      : connection === "Vercel AI Gateway"
        ? VercelLogo
        : connection === "ChatGPT Subscription" ||
            connection === "OpenAI API · Project billing"
          ? OpenAILogo
          : connection === "Ollama"
            ? OllamaLogo
            : SparklesIcon;
  return <Icon aria-hidden className="size-3.5 shrink-0" />;
}

/**
 * Renames the chat in place: the title itself becomes editable, selected and
 * in the same type. Enter or leaving the field saves; Escape cancels.
 */
/** How long a newly arrived title takes to type in. */
const TITLE_REVEAL_MS = 600;

/**
 * A chat title. When `reveal` turns on, the title types in from the left so
 * the person notices it replace the new-chat label; it appears at once when
 * they prefer reduced motion.
 */
function ChatTitleText({
  text,
  reveal,
  onRevealed,
}: {
  text: string;
  reveal: boolean;
  /** Called once the title is fully shown, so it is revealed only once. */
  onRevealed: () => void;
}) {
  const characters = Array.from(text);
  const [shown, setShown] = useState(characters.length);
  const revealed = useRef(onRevealed);
  revealed.current = onRevealed;
  useEffect(() => {
    const total = Array.from(text).length;
    if (
      !reveal ||
      total === 0 ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      setShown(total);
      if (reveal) revealed.current();
      return;
    }
    setShown(0);
    const started = performance.now();
    let frame = requestAnimationFrame(function step(now) {
      const next = Math.ceil(
        (Math.min(now - started, TITLE_REVEAL_MS) / TITLE_REVEAL_MS) * total
      );
      setShown(next);
      if (next < total) frame = requestAnimationFrame(step);
      else revealed.current();
    });
    return () => cancelAnimationFrame(frame);
  }, [text, reveal]);
  if (shown >= characters.length) return <>{text}</>;
  return (
    <span aria-label={text}>
      <span aria-hidden>{characters.slice(0, shown).join("")}</span>
      <span aria-hidden className="animate-pulse text-foreground/40">
        {shown > 0 ? "▍" : ""}
      </span>
    </span>
  );
}
