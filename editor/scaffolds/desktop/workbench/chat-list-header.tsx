"use client";

import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useEffect,
  type ReactNode,
  type ComponentProps,
  type RefObject,
} from "react";
import { AgentMark, names, type ChatAgent } from "./chat-agents";
import {
  useChatDirectory,
  type ChatListController,
  type ChatListData,
} from "./use-chat-directory";
import { toast } from "sonner";
import { Command as CommandPrimitive } from "cmdk";
import { startOfToday, subDays } from "date-fns";
import { Dialog as DialogPrimitive } from "radix-ui";
import {
  ArchiveIcon,
  HashIcon,
  ListIcon,
  EllipsisVerticalIcon,
  ExternalLinkIcon,
  EyeOffIcon,
  PlusIcon,
  SearchIcon,
} from "lucide-react";
import { Button } from "@app/ui/components/button";
import { cn } from "@app/ui/lib/utils";
import { Dialog, DialogTrigger, DialogTitle } from "@app/ui/components/dialog";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuItem,
  DropdownMenuContent,
} from "@app/ui/components/dropdown-menu";
import {
  CommandDialog,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandItem,
} from "@app/ui/components/command";
import type { ChatActivity } from "@/lib/agent-chat/native-chat-activity";
import { ChatActivityIndicators } from "./chat-activity-indicators";
import { bindChatListDismissal } from "./chat-list-dismissal";
import { bindChatListOpening } from "./chat-list-opening";
import layout from "./native-chat-layout.module.css";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@app/ui/components/context-menu";

/** Radix restores focus after the exit animation. By then a different chat
 * or the drawer may already have received focus. Keep the original owner
 * through that last callback, including when a menu action closes it. */
export function useChatOptions<T extends string | number>(
  scope: T,
  current: () => T | undefined,
  drawer: RefObject<boolean>
) {
  const [menu, setMenu] = useState<{ scope: T } | null>(null);
  const openedFor = useRef<T>(scope);
  const active = menu?.scope === scope ? menu : null;
  const renaming = useRef(false);
  return {
    renaming,
    open: active !== null,
    onOpenChange(open: boolean) {
      if (open) openedFor.current = scope;
      setMenu(open ? { scope } : null);
    },
    close() {
      setMenu((menu) => (menu === active ? null : menu));
    },
    canRestore(event: Event) {
      if (drawer.current || openedFor.current !== current()) {
        event.preventDefault();
        return false;
      }
      if (document.activeElement?.closest("[data-composer-editor]"))
        event.preventDefault();
      return true;
    },
  };
}

function ChatListButton({ className, ...props }: ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn(
        "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md whitespace-nowrap outline-none transition-colors hover:bg-foreground/5 focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className
      )}
      {...props}
    />
  );
}

function ChatListNewChatButton(props: ComponentProps<"button">) {
  return (
    <ChatListButton
      className="mx-3 mt-3 h-8 justify-start px-2.5 text-sm"
      {...props}
    >
      <PlusIcon aria-hidden className="size-4 text-muted-foreground" />
      New chat
    </ChatListButton>
  );
}

function ChatListDivider() {
  return (
    <div
      aria-hidden
      data-slot="separator"
      className="my-1 h-px shrink-0 bg-linear-to-r from-foreground/12 to-transparent rtl:bg-linear-to-l"
    />
  );
}

function ChatListBackdrop() {
  return (
    <div aria-hidden className={layout.chatListBackdrop}>
      <span />
      <span />
      <span />
    </div>
  );
}

const chatListPanelClassName = `relative z-10 flex h-full flex-col font-normal text-foreground ${layout.chatListPanel}`;
const chatListRowClassName =
  "flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none select-none data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50";

function ChatListAgentMark({ agent }: { agent?: ChatAgent }) {
  return agent && agent !== "grida" ? <AgentMark agent={agent} /> : null;
}

function ChatListRowContents({
  title,
  unread,
  activity,
  agent,
}: {
  agent?: ChatAgent;
  title: string;
  unread?: boolean;
  activity: ChatActivity;
}) {
  return (
    <>
      <ChatListAgentMark agent={agent} />
      <span className={`min-w-0 flex-1 ${layout.chatListTitle}`}>
        <span>{title}</span>
      </span>
      {unread && (
        <span
          role="img"
          aria-label="Unread"
          className="size-2 shrink-0 rounded-full bg-primary"
        />
      )}
      <ChatActivityIndicators {...activity} appearance="tinted" />
    </>
  );
}

/** The gesture preview is visual only. Mounting cmdk would scroll its selected
 *  row into view and move the very scroll surface driving the gesture. */
function ChatListSwipePreview({
  controller,
  state,
  activityFor,
}: ChatListData) {
  return (
    <div aria-hidden inert data-swipe-preview="" className={layout.chatList}>
      <div className={`@container ${layout.chatListViewport}`}>
        <ChatListBackdrop />
        <div className={chatListPanelClassName}>
          <div className="flex min-h-0 flex-1 flex-col">
            <ChatListNewChatButton />
            <ChatListDivider />
            <div className="min-h-0 flex-1 overflow-clip px-2">
              {state.sessions.length === 0 && (
                <p className="py-6 text-center text-sm">
                  {state.catalogLoading ? "Loading chats…" : "No chats found."}
                </p>
              )}
              {chatsByDate(state.sessions, controller).map(([heading, ids]) => (
                <div key={heading} className="overflow-hidden p-1">
                  <div className="px-2 py-1.5 text-xs text-muted-foreground">
                    {heading}
                  </div>
                  {ids.map((id) => (
                    <div
                      key={id}
                      className={cn(
                        chatListRowClassName,
                        state.selected === id && "bg-foreground/8"
                      )}
                    >
                      <ChatListRowContents
                        agent={controller.chatAgent?.(id)}
                        title={controller.chatTitle(id)}
                        unread={controller.chatReadState(id)?.unread}
                        activity={activityFor(id)}
                      />
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
          {state.catalogError && (
            <p className="px-5 py-2 text-xs text-destructive">
              {state.catalogError}
            </p>
          )}
          <div className="flex shrink-0 flex-wrap items-center gap-1 px-3 pt-1 pb-3">
            <ChatListButton className="size-6">
              <SearchIcon aria-hidden className="size-3" />
            </ChatListButton>
            {(state.catalogCursor || state.catalogError) && (
              <ChatListButton className="h-6 px-2 text-xs">
                Newest chats
              </ChatListButton>
            )}
            {state.nextCatalogCursor && (
              <ChatListButton className="h-6 px-2 text-xs">
                Older chats
              </ChatListButton>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The drawer owns gestures, selection, keyboard search and focus. Each agent
 * surface supplies its own saved chats and the actions it can perform. */
export function ChatListHeader({
  controller: source,
  state: ownState,
  activityFor: ownActivity,
  activeLocalChat,
  archived = false,
  disabled = false,
  readOnly = false,
  onChatSelected,
  renderOptions,
  testId,
  children,
  footer,
  chatListTrigger,
  openRef,
}: ChatListData & {
  activeLocalChat?: string;
  archived?: boolean;
  disabled?: boolean;
  /** Allow browsing, search and row menus while a chat cannot be switched. */
  readOnly?: boolean;
  onChatSelected?: () => void;
  renderOptions: (
    id: string,
    afterClose: (action: () => void) => void
  ) => ReactNode;
  testId?: string;
  children: ReactNode;
  footer?: ReactNode;
  chatListTrigger?: RefObject<HTMLButtonElement | null>;
  openRef?: RefObject<boolean>;
}) {
  const {
    state,
    controller,
    activityFor,
    entryFor,
    changing,
    newChatBlocked,
    archives,
    browsingArchive,
    setBrowsingArchive,
  } = useChatDirectory({
    controller: source,
    state: ownState,
    activityFor: ownActivity,
    activeLocalChat,
    archived,
  });
  const localOpen = useRef(false);
  const pickerOpen = openRef ?? localOpen;
  const [presentation, setPresentation] = useState<
    "closed" | "preview" | "open" | "swipe"
  >("closed");
  const open = presentation === "open" || presentation === "swipe";
  const selectionDisabled = readOnly || state.profileBusy || changing;
  const previewing = presentation === "preview";
  const pickerPreview = useRef(false);
  const returnFocusToTrigger = useRef(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const chatListPanel = useRef<HTMLDivElement>(null);
  const chatListGutter = useRef<HTMLDivElement>(null);
  const selecting = useRef(false);
  // The previous row can finish its exit animation after another row opens.
  const rowMenu = useRef<string | null>(null);
  const afterDismiss = useRef<(() => void) | null>(null);
  const closeChatList = useCallback(() => {
    pickerOpen.current = false;
    pickerPreview.current = false;
    rowMenu.current = null;
    setSearchOpen(false);
    setPresentation("closed");
  }, [pickerOpen]);
  // Keep the swipe listeners mounted across title and activity refreshes.
  const loadList = useRef(controller);
  useLayoutEffect(() => {
    loadList.current = controller;
  }, [controller]);
  const openChatList = useCallback(
    (presentation: "open" | "swipe") => {
      pickerOpen.current = true;
      pickerPreview.current = false;
      returnFocusToTrigger.current = presentation === "open";
      setBrowsingArchive(false);
      setPresentation(presentation);
      selecting.current = false;
      afterDismiss.current = null;
      void loadList.current.listChats?.(null, false);
    },
    [pickerOpen]
  );

  const bindOpening = useCallback(
    (header: HTMLElement | null) => {
      const surface = header?.closest<HTMLDivElement>(
        "[data-chat-list-swipe-surface]"
      );
      const spacer = surface?.querySelector<HTMLElement>(
        `:scope > .${layout.chatListSwipeSpacer}`
      );
      if (!surface || !spacer || disabled) return;
      return bindChatListOpening(
        surface,
        spacer,
        () => !pickerOpen.current && !header?.closest("[inert]"),
        () => {
          pickerPreview.current = true;
          setPresentation("preview");
        },
        (opened) => {
          if (!pickerPreview.current) return;
          if (opened) openChatList("swipe");
          else closeChatList();
        }
      );
    },
    [closeChatList, disabled, openChatList, pickerOpen]
  );

  const bindChatList = useCallback(
    (backdrop: HTMLButtonElement | null) => {
      // Own the gesture for the lifetime of this DOM node. Radix can recompose
      // its Content ref during the same open dialog and interrupt a live swipe.
      const dialog = backdrop?.closest<HTMLDivElement>('[role="dialog"]');
      const panel = chatListPanel.current;
      const gutter = chatListGutter.current;
      if (dialog && panel && backdrop && gutter)
        return bindChatListDismissal(
          dialog,
          panel,
          backdrop,
          gutter,
          (source) => {
            if (source === "gesture") returnFocusToTrigger.current = false;
            closeChatList();
          }
        );
    },
    [closeChatList]
  );

  function selectChatFromList(sessionId: string | null) {
    if (selectionDisabled) return;
    selecting.current = true;
    void controller.select(sessionId);
    closeChatList();
  }

  return (
    <header
      ref={bindOpening}
      data-testid={testId}
      className={`flex h-10 shrink-0 items-center gap-2 text-xs font-medium ${layout.contentInset}`}
    >
      {previewing && (
        <ChatListSwipePreview
          controller={controller}
          state={state}
          activityFor={activityFor}
        />
      )}
      <Dialog
        modal={false}
        open={open}
        onOpenChange={(next) => {
          if (next) openChatList("open");
          else closeChatList();
        }}
      >
        <DialogTrigger asChild>
          <Button
            ref={chatListTrigger}
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={disabled}
            className="relative"
            aria-label="Open chat list"
            aria-description={state.hasUnreadChats ? "Unread chats" : undefined}
            title="Open chat list"
          >
            <ListIcon className="size-3.5" />
            {state.hasUnreadChats && (
              <span
                aria-hidden
                className="pointer-events-none absolute end-0.5 top-0.5 size-1.5 rounded-full bg-primary"
              />
            )}
          </Button>
        </DialogTrigger>
        <DialogPrimitive.Content
          aria-describedby={undefined}
          inert={!open}
          data-swipe-opened={presentation === "swipe" ? "" : undefined}
          className={layout.chatList}
          onOpenAutoFocus={(event) => {
            if (presentation === "swipe") event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            if (!returnFocusToTrigger.current) event.preventDefault();
            const action = afterDismiss.current;
            afterDismiss.current = null;
            if (action) {
              event.preventDefault();
              action();
              return;
            }
            // Selecting a chat hands focus to its composer.
            if (selecting.current) {
              event.preventDefault();
              onChatSelected?.();
            }
            selecting.current = false;
          }}
        >
          <div className={`@container ${layout.chatListViewport}`}>
            <DialogTitle className="sr-only">Chat list</DialogTitle>
            <ChatListBackdrop />
            <div ref={chatListPanel} className={chatListPanelClassName}>
              {/* cmdk selects the first saved chat for an empty value. Use a
                  distinct value to keep New chat clear until keyboard navigation. */}
              <CommandPrimitive
                tabIndex={0}
                className="flex min-h-0 flex-1 flex-col rounded-md outline-none"
                label="Chats"
                shouldFilter={false}
                disablePointerSelection
                defaultValue={
                  !selectionDisabled && state.selected
                    ? `chat:${state.selected}`
                    : "none"
                }
              >
                <ChatListNewChatButton
                  disabled={disabled || selectionDisabled || newChatBlocked}
                  onKeyDown={(event) => event.stopPropagation()}
                  onClick={() => selectChatFromList(null)}
                />
                <ChatListDivider />
                <CommandPrimitive.List
                  label="Chats"
                  className="min-h-0 flex-1 scroll-py-1 overflow-x-hidden overflow-y-auto outline-none [inline-size:100cqi] [scrollbar-width:none] [&>[cmdk-list-sizer]]:relative [&>[cmdk-list-sizer]]:min-h-full"
                >
                  <div className="[inline-size:var(--chat-list-panel-width)] px-2">
                    <CommandEmpty>
                      {state.catalogLoading
                        ? "Loading chats…"
                        : "No chats found."}
                    </CommandEmpty>
                    {chatsByDate(state.sessions, controller).map(
                      ([heading, ids]) => (
                        <CommandPrimitive.Group
                          key={heading}
                          value={heading}
                          heading={heading}
                          className="overflow-hidden p-1 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:text-muted-foreground"
                        >
                          {ids.map((id) => {
                            const chatTitle = controller.chatTitle(id);
                            const agent = controller.chatAgent?.(id);
                            const readState = controller.chatReadState(id);
                            const activeRow = state.selected === id;
                            const entry = entryFor(id);
                            const row = (
                              <CommandPrimitive.Item
                                value={`chat:${id}`}
                                disabled={selectionDisabled}
                                aria-label={chatTitle}
                                aria-description={
                                  agent ? names[agent] : undefined
                                }
                                aria-current={activeRow ? "true" : undefined}
                                className={cn(
                                  chatListRowClassName,
                                  activeRow
                                    ? "bg-foreground/8"
                                    : "group-hover/chat-row:bg-foreground/5 data-[selected=true]:bg-foreground/5"
                                )}
                                onSelect={() => selectChatFromList(id)}
                              >
                                <ChatListRowContents
                                  agent={agent}
                                  title={chatTitle}
                                  unread={readState?.unread}
                                  activity={activityFor(id)}
                                />
                              </CommandPrimitive.Item>
                            );
                            return (
                              <div
                                key={id}
                                className={`group/chat-row ${layout.chatListRow}`}
                              >
                                {readState && !entry ? (
                                  <ContextMenu>
                                    <ContextMenuTrigger asChild>
                                      {row}
                                    </ContextMenuTrigger>
                                    <ContextMenuContent>
                                      <ContextMenuItem
                                        disabled={readOnly}
                                        onSelect={() =>
                                          void controller.markChatUnread(id)
                                        }
                                      >
                                        <EyeOffIcon aria-hidden />
                                        Mark as unread
                                      </ContextMenuItem>
                                    </ContextMenuContent>
                                  </ContextMenu>
                                ) : (
                                  row
                                )}
                                <DropdownMenu
                                  modal={false}
                                  onOpenChange={(open) => {
                                    if (open) rowMenu.current = id;
                                  }}
                                >
                                  <DropdownMenuTrigger asChild>
                                    <ChatListButton
                                      aria-label={`Options for ${chatTitle}`}
                                      disabled={state.profileBusy}
                                      className={`absolute top-1/2 size-6 -translate-y-1/2 ${layout.chatListRowMenu}`}
                                      onKeyDown={(event) =>
                                        event.stopPropagation()
                                      }
                                    >
                                      <EllipsisVerticalIcon className="size-3.5" />
                                    </ChatListButton>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent
                                    side="right"
                                    align="start"
                                    className="w-52"
                                    onCloseAutoFocus={(event) => {
                                      if (rowMenu.current !== id)
                                        event.preventDefault();
                                      else rowMenu.current = null;
                                    }}
                                    onKeyDown={(event) =>
                                      event.stopPropagation()
                                    }
                                  >
                                    {entry ? (
                                      <>
                                        <DropdownMenuItem
                                          disabled={selectionDisabled}
                                          onSelect={() =>
                                            selectChatFromList(id)
                                          }
                                        >
                                          Open chat
                                        </DropdownMenuItem>
                                        <CopyChatId id={entry.id} />
                                      </>
                                    ) : (
                                      renderOptions(id, (action) => {
                                        afterDismiss.current = action;
                                        closeChatList();
                                      })
                                    )}
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              </div>
                            );
                          })}
                        </CommandPrimitive.Group>
                      )
                    )}
                  </div>
                  <div
                    ref={chatListGutter}
                    aria-hidden
                    className="absolute inset-y-0 end-0 start-(--chat-list-panel-width) [touch-action:pan-y_pinch-zoom]"
                  />
                </CommandPrimitive.List>
              </CommandPrimitive>
              {state.catalogError && (
                <p role="alert" className="px-5 py-2 text-xs text-destructive">
                  {state.catalogError}
                </p>
              )}
              <div className="flex shrink-0 flex-wrap items-center gap-1 px-3 pt-1 pb-3">
                <CommandDialog
                  open={searchOpen}
                  onOpenChange={setSearchOpen}
                  title="Search chats"
                  description="Search the current page of saved chats"
                  onCloseAutoFocus={(event) => {
                    if (!pickerOpen.current) event.preventDefault();
                  }}
                  trigger={
                    <ChatListButton
                      aria-label="Search chats"
                      className="size-6"
                    >
                      <SearchIcon aria-hidden className="size-3" />
                    </ChatListButton>
                  }
                >
                  <CommandInput placeholder="Search chats…" className="pe-10" />
                  <CommandList label="Chat search results">
                    <CommandEmpty>
                      {state.catalogLoading
                        ? "Loading chats…"
                        : "No matches on this page."}
                    </CommandEmpty>
                    {state.sessions.map((id) => {
                      const title = controller.chatTitle(id);
                      const agent = controller.chatAgent?.(id);
                      return (
                        <CommandItem
                          key={id}
                          aria-label={title}
                          aria-description={agent ? names[agent] : undefined}
                          value={`${id} ${title} ${agent ? names[agent] : ""}`}
                          disabled={selectionDisabled}
                          onSelect={() => selectChatFromList(id)}
                        >
                          <ChatListAgentMark agent={agent} />
                          <span className="min-w-0 flex-1 truncate">
                            {title}
                          </span>
                          <ChatActivityIndicators {...activityFor(id)} />
                        </CommandItem>
                      );
                    })}
                  </CommandList>
                </CommandDialog>
                {archives ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-pressed={browsingArchive}
                    onClick={() => setBrowsingArchive(!browsingArchive)}
                  >
                    <ArchiveIcon aria-hidden className="size-3" />
                    {browsingArchive ? "All chats" : "Archived"}
                  </Button>
                ) : (
                  footer
                )}
                {(state.catalogCursor || state.catalogError) && (
                  <ChatListButton
                    className="h-6 px-2 text-xs"
                    disabled={state.catalogLoading}
                    onClick={() => {
                      setBrowsingArchive(false);
                      void controller.listChats?.();
                    }}
                  >
                    Newest chats
                  </ChatListButton>
                )}
                {state.nextCatalogCursor && (
                  <ChatListButton
                    className="h-6 px-2 text-xs"
                    disabled={state.catalogLoading}
                    onClick={() =>
                      void controller.listChats?.(state.nextCatalogCursor)
                    }
                  >
                    Older chats
                  </ChatListButton>
                )}
              </div>
            </div>
            <button
              ref={bindChatList}
              type="button"
              aria-label="Close chat list"
              className="absolute inset-0 cursor-default [touch-action:pan-y_pinch-zoom] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            />
          </div>
        </DialogPrimitive.Content>
      </Dialog>
      {children}
    </header>
  );
}

function chatsByDate(ids: readonly string[], controller: ChatListController) {
  const today = startOfToday().getTime();
  const yesterday = subDays(today, 1).getTime();
  const groups: Record<string, string[]> = {
    Today: [],
    Yesterday: [],
    Earlier: [],
    Undated: [],
  };
  for (const id of ids) {
    const atMs = controller.chatLastActivityAtMs(id);
    if (atMs === undefined) groups.Undated.push(id);
    else if (atMs >= today) groups.Today.push(id);
    else if (atMs >= yesterday) groups.Yesterday.push(id);
    else groups.Earlier.push(id);
  }
  return Object.entries(groups).filter(([, ids]) => ids.length > 0);
}

export type ChatPopOut = {
  open: () => void;
  moving: boolean;
  disabled: boolean;
};

export function ChatPopOutItem({
  moving,
  disabled,
  onSelect,
}: {
  moving?: boolean;
  disabled?: boolean;
  onSelect: (event: Event) => void;
}) {
  return (
    <DropdownMenuItem disabled={disabled} onSelect={onSelect}>
      <ExternalLinkIcon aria-hidden />
      {moving ? "Popping out chat…" : "Pop out chat"}
    </DropdownMenuItem>
  );
}

/** One action order and one focus handoff for every conversation. */
export function ChatHeaderControls({
  title,
  titleText,
  archived,
  inputNeeded,
  edit,
  onRename,
  popOut,
  options,
  onFind,
  children,
}: {
  title: string;
  titleText?: ReactNode;
  archived?: boolean;
  inputNeeded: boolean;
  edit?: Omit<
    ComponentProps<typeof ChatTitleInput>,
    "inputRef" | "focusOnMount"
  >;
  onRename?: () => void;
  popOut?: ChatPopOut;
  options: ReturnType<typeof useChatOptions>;
  onFind?: () => void;
  children?: ReactNode;
}) {
  const titleInput = useRef<HTMLInputElement>(null);
  const openingFind = useRef(false);
  return (
    <>
      {edit ? (
        <ChatTitleInput
          {...edit}
          inputRef={titleInput}
          focusOnMount={!options.renaming.current}
        />
      ) : (
        <span
          className="min-w-0 flex-1 truncate text-muted-foreground"
          title={title}
          onDoubleClick={onRename}
        >
          {titleText ?? title}
          {archived && " · Archived"}
        </span>
      )}
      <ChatActivityIndicators running={false} inputNeeded={inputNeeded} />
      {popOut && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={popOut.disabled}
          aria-busy={popOut.moving}
          aria-label="Pop out chat"
          title="Pop out chat"
          onClick={popOut.open}
        >
          <ExternalLinkIcon aria-hidden className="size-3.5" />
        </Button>
      )}
      {children && (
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
            onCloseAutoFocus={(event) => {
              const find = openingFind.current;
              openingFind.current = false;
              options.renaming.current = false;
              if (!options.canRestore(event)) return;
              // Let Radix restore the trigger before Find captures focus.
              if (find && onFind) queueMicrotask(onFind);
              if (titleInput.current) {
                event.preventDefault();
                selectAll(titleInput.current);
                requestAnimationFrame(() => selectAll(titleInput.current));
              }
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
            {children}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  );
}

function ChatTitleInput({
  inputRef,
  focusOnMount,
  value,
  disabled,
  onChange,
  onCommit,
  onCancel,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  /** False when a closing menu hands focus over instead. */
  focusOnMount: boolean;
  value: string;
  disabled: boolean;
  onChange: (text: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const cancelled = useRef(false);
  const focus = useRef(focusOnMount);
  useEffect(() => {
    if (focus.current) selectAll(inputRef.current);
  }, [inputRef]);
  return (
    <input
      ref={inputRef}
      aria-label="Chat title"
      maxLength={256}
      value={value}
      disabled={disabled}
      placeholder="New chat"
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          e.preventDefault();
          cancelled.current = true;
          onCancel();
        }
      }}
      onBlur={() => {
        if (!cancelled.current) onCommit();
      }}
      // Outlined so editing reads differently from selected text; the
      // negative margin keeps the text where the title was.
      className="-mx-1 min-w-0 flex-1 truncate rounded-sm border-0 bg-transparent px-1 py-0.5 text-xs font-medium text-foreground outline-none ring-1 ring-ring"
    />
  );
}

export function selectAll(input: HTMLInputElement | null) {
  if (!input) return;
  input.focus();
  input.select();
}

export function CopyChatId({ id }: { id: string }) {
  return (
    <DropdownMenuItem
      onSelect={() =>
        void navigator.clipboard.writeText(id).then(
          () => toast.success("Chat ID copied"),
          () => toast.error("Couldn't copy to the clipboard.")
        )
      }
    >
      <HashIcon aria-hidden />
      Copy chat ID
    </DropdownMenuItem>
  );
}
