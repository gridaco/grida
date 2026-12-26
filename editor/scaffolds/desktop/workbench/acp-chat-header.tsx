"use client";

import { useMemo, useRef, useState } from "react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CopyIcon,
  EllipsisVerticalIcon,
  EyeOffIcon,
  ExternalLinkIcon,
  GitForkIcon,
  HashIcon,
  SearchIcon,
  Undo2Icon,
  PencilIcon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@app/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@app/ui/components/dialog";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuPortal,
  DropdownMenuSubContent,
} from "@app/ui/components/dropdown-menu";
import { Input } from "@app/ui/components/input";
import type { AcpView } from "@/lib/agent-chat/acp-contract";
import { AcpChatController } from "./acp-chat-controller";
import { ChatListHeader, ChatTitleInput, selectAll } from "./chat-list-header";

type Row = AcpView["chats"][number];
type Edit = { kind: "rename" | "delete"; row: Row };

export function AcpChatHeader({
  controller,
  view,
  disabled,
  focusComposer,
  onFind,
  popOut,
}: {
  controller: AcpChatController;
  view: AcpView;
  disabled: boolean;
  focusComposer: () => void;
  onFind?: () => void;
  popOut?: { open: () => void; disabled: boolean; moving: boolean };
}) {
  const { dispatch } = controller;
  const { chats, agent, chatId } = view;
  const trigger = useRef<HTMLButtonElement>(null);
  const openingFind = useRef(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const [editing, setEditing] = useState<Edit>();
  const [title, setTitle] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const rows = useMemo(
    () => new Map(chats.map((chat) => [chat.id, chat])),
    [chats]
  );
  const current = rows.get(chatId);
  const activeTitle = current?.draftOnly
    ? "New chat"
    : current?.title || "New chat";
  const hasArchived = chats.some((chat) => chat.archived);
  const archived = hasArchived && showArchived;
  // Hide empty drafts because the list already offers New chat.
  const visible = chats.filter(
    (chat) => !!chat.archived === archived && (chat.title || chat.archived)
  );
  const list = useMemo(
    () => ({
      chatTitle: (id: string) => rows.get(id)?.title || "New chat",
      chatReadState: (id: string) => ({ unread: !!rows.get(id)?.unread }),
      chatLastActivityAtMs: (id: string) => rows.get(id)?.updatedAtMs,
      markChatUnread: (id: string) => dispatch({ type: "unread", id }),
      select: (id: string | null) =>
        dispatch(id === null ? { type: "new", agent } : { type: "open", id }),
      listChats: () => setShowArchived(false),
    }),
    [agent, dispatch, rows]
  );

  function begin(kind: Edit["kind"], row: Row) {
    setTitle(row.title);
    setEditing({ kind, row });
  }
  function save() {
    if (!editing || disabled) return;
    const id = editing.row.id;
    if (editing.kind === "delete") void dispatch({ type: "delete", id });
    else if (title.trim() !== editing.row.title)
      void dispatch({ type: "rename", id, title: title.trim() });
    setEditing(undefined);
  }
  function cancel() {
    setEditing(undefined);
  }

  function actions(row: Row, afterClose: (action: () => void) => void) {
    const { id } = row;
    const uncertain = id === chatId && view.status === "uncertain";
    return (
      <>
        {id === chatId && popOut && (
          <>
            <DropdownMenuItem
              disabled={popOut.disabled}
              onSelect={() => afterClose(popOut.open)}
            >
              <ExternalLinkIcon aria-hidden />
              {popOut.moving ? "Popping out chat…" : "Pop out chat"}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem
          onSelect={() => afterClose(() => begin("rename", row))}
        >
          <PencilIcon aria-hidden />
          Rename
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void list.markChatUnread(id)}>
          <EyeOffIcon aria-hidden />
          Mark as unread
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {id === chatId && AcpChatController.canFork(view) && (
          <>
            <DropdownMenuItem
              onSelect={() => void dispatch({ type: "fork", chatId })}
            >
              <GitForkIcon aria-hidden />
              Fork chat
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        {id === chatId && view.parentChatId && rows.has(view.parentChatId) && (
          <DropdownMenuItem
            onSelect={() =>
              void dispatch({ type: "open", id: view.parentChatId! })
            }
          >
            <Undo2Icon aria-hidden />
            Open original chat
          </DropdownMenuItem>
        )}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <CopyIcon aria-hidden />
            Copy
          </DropdownMenuSubTrigger>
          <DropdownMenuPortal>
            <DropdownMenuSubContent sideOffset={8}>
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
            </DropdownMenuSubContent>
          </DropdownMenuPortal>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        {row.archived ? (
          <DropdownMenuItem
            onSelect={() => void dispatch({ type: "restore", id })}
          >
            <ArchiveRestoreIcon aria-hidden />
            Unarchive
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem
            disabled={uncertain}
            onSelect={() => void dispatch({ type: "archive", id })}
          >
            <ArchiveIcon aria-hidden />
            Archive
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          disabled={uncertain}
          onSelect={() => afterClose(() => begin("delete", row))}
        >
          <Trash2Icon aria-hidden />
          Delete local chat…
        </DropdownMenuItem>
      </>
    );
  }

  const inline = editing?.kind === "rename" && editing.row.id === chatId;
  const deleting = editing?.kind === "delete";
  return (
    <ChatListHeader
      chatListTrigger={trigger}
      controller={list}
      state={{
        sessions: visible.map((row) => row.id),
        selected: chatId,
        hasUnreadChats: chats.some((chat) => !chat.archived && chat.unread),
        profileBusy: disabled,
      }}
      activityFor={(id) => ({
        running: id === chatId && AcpChatController.busy(view),
        inputNeeded: id === chatId && view.permissions.length > 0,
      })}
      disabled={disabled || !!editing}
      onChatSelected={focusComposer}
      renderOptions={(id, afterClose) => {
        const row = rows.get(id);
        return row && actions(row, afterClose);
      }}
      footer={
        hasArchived && (
          <Button
            size="xs"
            variant="ghost"
            aria-pressed={archived}
            onClick={() => setShowArchived(!archived)}
          >
            <ArchiveIcon aria-hidden className="size-3" />
            {archived ? "All chats" : "Archived"}
          </Button>
        )
      }
    >
      {inline ? (
        <ChatTitleInput
          inputRef={titleInput}
          focusOnMount
          value={title}
          disabled={disabled}
          onChange={setTitle}
          onCommit={save}
          onCancel={cancel}
        />
      ) : (
        <span
          className="min-w-0 flex-1 truncate text-muted-foreground"
          title={activeTitle}
          onDoubleClick={() => {
            if (current?.title && !disabled) begin("rename", current);
          }}
        >
          {activeTitle}
          {current?.archived && " · Archived"}
        </span>
      )}
      {popOut && !editing && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Pop out chat"
          title="Pop out chat"
          aria-busy={popOut.moving}
          disabled={popOut.disabled}
          onClick={popOut.open}
        >
          <ExternalLinkIcon aria-hidden className="size-3.5" />
        </Button>
      )}
      {current?.title && !inline && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={disabled}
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
              if (openingFind.current) {
                openingFind.current = false;
                if (onFind) queueMicrotask(onFind);
              }
              if (titleInput.current) {
                event.preventDefault();
                selectAll(titleInput.current);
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
            {actions(current, (action) => action())}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {editing && !inline && (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next) cancel();
          }}
        >
          <DialogContent
            {...(deleting ? {} : { "aria-describedby": undefined })}
            onOpenAutoFocus={(event) => {
              if (!deleting) {
                event.preventDefault();
                selectAll(titleInput.current);
              }
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              trigger.current?.focus();
            }}
          >
            <DialogTitle>
              {deleting ? "Delete local chat?" : "Rename saved chat"}
            </DialogTitle>
            <form
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                save();
              }}
            >
              {deleting ? (
                <DialogDescription className="wrap-anywhere">
                  Remove “{editing.row.title}” from Grida on this Mac? This
                  cannot be undone. The agent keeps its own history.
                </DialogDescription>
              ) : (
                <Input
                  ref={titleInput}
                  aria-label="Chat title"
                  maxLength={256}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                />
              )}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={cancel}>
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant={deleting ? "destructive" : "default"}
                  disabled={disabled}
                >
                  {deleting ? "Delete local chat" : "Rename"}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </ChatListHeader>
  );
}
