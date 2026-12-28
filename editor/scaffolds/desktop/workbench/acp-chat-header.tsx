"use client";

import { useMemo, useRef, useState } from "react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CopyIcon,
  EyeOffIcon,
  FolderIcon,
  GitForkIcon,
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
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuPortal,
  DropdownMenuSubContent,
} from "@app/ui/components/dropdown-menu";
import { Input } from "@app/ui/components/input";
import { WorkspaceMention } from "@/kits/composer/workspace-mention";
import type { AcpIndex, AcpView } from "@/lib/agent-chat/acp-contract";
import { useChatAgents } from "./chat-agents";
import { AcpChatController } from "./acp-chat-controller";
import {
  ChatListHeader,
  ChatHeaderControls,
  ChatPopOutItem,
  type ChatPopOut,
  selectAll,
  CopyChatId,
  useChatOptions,
} from "./chat-list-header";

type Row = AcpView["chats"][number];
type Edit = { kind: "rename" | "delete"; row: Row };

export function AcpChatHeader({
  controller,
  view,
  readOnly,
  focusComposer,
  onFind,
  popOut,
}: {
  controller: AcpChatController;
  view: AcpView | AcpIndex;
  readOnly: boolean;
  focusComposer: () => void;
  onFind?: () => void;
  popOut?: ChatPopOut;
}) {
  const { dispatch } = controller;
  const { chats, agent, chatId } = view;
  const host = useChatAgents();
  const preferred = host?.preferred;
  const nextAgent = preferred && preferred !== "grida" ? preferred : agent;
  // The workspace can paint a new chat before its controller has connected.
  const active = "status" in view ? view : undefined;
  const trigger = useRef<HTMLButtonElement>(null);
  const pickerOpen = useRef(false);
  const options = useChatOptions(
    chatId,
    () => controller.read().view?.chatId,
    pickerOpen
  );
  const titleInput = useRef<HTMLInputElement>(null);
  const [editing, setEditing] = useState<Edit>();
  const [title, setTitle] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const rows = useMemo(
    () =>
      new Map(
        chats.map((chat) => [
          chat.id,
          {
            ...chat,
            title: WorkspaceMention.previewText(chat.title),
          },
        ])
      ),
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
      chatAgent: (id: string) => rows.get(id)?.agent,
      chatReadState: (id: string) => ({ unread: !!rows.get(id)?.unread }),
      chatLastActivityAtMs: (id: string) => rows.get(id)?.updatedAtMs,
      markChatUnread: (id: string) => dispatch({ type: "unread", id }),
      select: (id: string | null) =>
        dispatch(
          id === null ? { type: "new", agent: nextAgent } : { type: "open", id }
        ),
      listChats: () => setShowArchived(false),
    }),
    [nextAgent, dispatch, rows]
  );

  function begin(kind: Edit["kind"], row: Row) {
    setTitle(row.title);
    setEditing({ kind, row });
  }
  async function deleteChat(id: string) {
    if (!(await dispatch({ type: "delete", id })) || id !== chatId) return;
    // Main prefers the next surviving chat. Respect its owner and select a
    // new default only when removing the last chat created a fresh draft.
    const replacement = controller.read().view;
    if (
      !replacement ||
      rows.has(replacement.chatId) ||
      replacement.draft ||
      replacement.messages.length ||
      replacement.status !== "idle" ||
      replacement.agent === preferred
    )
      return;
    if (host?.preferred === "grida")
      host.open("grida", null, replacement.chatId);
    else if (preferred && preferred !== "grida")
      await dispatch({ type: "select", agent: preferred });
  }
  function save() {
    if (!editing || readOnly) return;
    const id = editing.row.id;
    if (editing.kind === "delete") void deleteChat(id);
    else if (title.trim() !== editing.row.title)
      void dispatch({ type: "rename", id, title: title.trim() });
    setEditing(undefined);
  }
  function cancel() {
    setEditing(undefined);
  }

  async function showChat(id: string) {
    if (await dispatch({ type: "open", id }))
      requestAnimationFrame(focusComposer);
    else toast.error("Couldn't open this chat.");
  }

  async function restore(id: string, replacement?: string) {
    if (!(await dispatch({ type: "restore", id }))) {
      toast.error("Couldn't unarchive this chat.");
      return;
    }
    toast("Chat unarchived", {
      id: `archive-${id}`,
      icon: <ArchiveRestoreIcon aria-hidden className="size-4" />,
    });
    // Undo can outlive the draft that archiving opened. Never navigate away
    // from a different chat or a draft the user has started editing.
    const latest = controller.read().view;
    if (
      replacement &&
      latest?.chatId === replacement &&
      latest.agent === nextAgent &&
      !latest.draft &&
      !latest.messages.length
    )
      await showChat(id);
  }

  async function archive(id: string) {
    if (!(await dispatch({ type: "archive", id }))) return;
    const current = id === chatId && controller.read().view?.chatId === id;
    if (current && host?.preferred === "grida") {
      // Switching to Grida retires the local controller. Reopen the archived
      // chat through navigation so Unarchive runs with its new controller.
      host.open("grida", null, chatId);
      toast("Chat archived", {
        id: "archive-" + id,
        icon: <ArchiveIcon aria-hidden className="size-4" />,
        action: {
          label: "View",
          onClick: () => host.open(agent, id, undefined, { archived: true }),
        },
      });
      return;
    }
    let replacement: string | undefined;
    if (current && (await dispatch({ type: "new", agent: nextAgent }))) {
      replacement = controller.read().view?.chatId;
      requestAnimationFrame(focusComposer);
    }
    toast("Chat archived", {
      id: `archive-${id}`,
      icon: <ArchiveIcon aria-hidden className="size-4" />,
      cancel: { label: "View", onClick: () => void showChat(id) },
      actionButtonStyle: { marginInlineStart: 0 },
      action: { label: "Undo", onClick: () => void restore(id, replacement) },
    });
  }

  function actions(row: Row, afterClose: (action: () => void) => void) {
    if (!active) return null;
    const { id } = row;
    const canRemove = !readOnly && AcpChatController.canRemove(active, id);
    return (
      <>
        {id === chatId && popOut && (
          <>
            <ChatPopOutItem
              moving={popOut.moving}
              disabled={popOut.disabled}
              onSelect={() => afterClose(popOut.open)}
            />
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem
          disabled={readOnly}
          onSelect={() => afterClose(() => begin("rename", row))}
        >
          <PencilIcon aria-hidden />
          Rename
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={readOnly}
          onSelect={() => void list.markChatUnread(id)}
        >
          <EyeOffIcon aria-hidden />
          Mark as unread
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {id === chatId && AcpChatController.canFork(active) && (
          <>
            <DropdownMenuItem
              disabled={readOnly}
              onSelect={() => void dispatch({ type: "fork", chatId })}
            >
              <GitForkIcon aria-hidden />
              Fork chat
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        {id === chatId &&
          active.parentChatId &&
          rows.has(active.parentChatId) && (
            <DropdownMenuItem
              disabled={readOnly}
              onSelect={() =>
                void dispatch({ type: "open", id: active.parentChatId! })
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
            <DropdownMenuSubContent
              sideOffset={8}
              className="w-max max-w-(--radix-dropdown-menu-content-available-width)"
            >
              <CopyChatId id={id} />
              {controller.canCopyWorkingDirectory && (
                <DropdownMenuItem
                  onSelect={() =>
                    void controller.copyWorkingDirectory().then(
                      () => toast.success("Working directory copied"),
                      () => toast.error("Couldn't copy to the clipboard.")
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
        <DropdownMenuSeparator />
        {row.archived ? (
          <DropdownMenuItem
            disabled={readOnly}
            onSelect={() => void restore(id)}
          >
            <ArchiveRestoreIcon aria-hidden />
            Unarchive
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem
            disabled={!canRemove}
            onSelect={() => afterClose(() => void archive(id))}
          >
            <ArchiveIcon aria-hidden />
            Archive
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          disabled={!canRemove}
          onSelect={() => afterClose(() => begin("delete", row))}
        >
          <Trash2Icon aria-hidden />
          Delete local chat…
        </DropdownMenuItem>
      </>
    );
  }

  const inputNeeded =
    !!active?.permissions.length || !!active?.questions?.length;
  const inline = editing?.kind === "rename" && editing.row.id === chatId;
  const deleting = editing?.kind === "delete";
  return (
    <ChatListHeader
      chatListTrigger={trigger}
      openRef={pickerOpen}
      activeLocalChat={chatId}
      archived={archived}
      controller={list}
      state={{
        sessions: visible.map((row) => row.id),
        selected: current?.draftOnly ? null : chatId,
        hasUnreadChats: chats.some((chat) => !chat.archived && chat.unread),
      }}
      activityFor={(id) => {
        if (id === chatId && active)
          return { running: AcpChatController.busy(active), inputNeeded };
        const row = rows.get(id);
        return { running: !!row?.running, inputNeeded: !!row?.inputNeeded };
      }}
      disabled={!active || !!editing}
      readOnly={readOnly}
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
      <ChatHeaderControls
        title={activeTitle}
        archived={current?.archived}
        inputNeeded={inputNeeded}
        onRename={
          current?.title && !readOnly
            ? () => begin("rename", current)
            : undefined
        }
        edit={
          inline
            ? {
                value: title,
                disabled: readOnly,
                onChange: setTitle,
                onCommit: save,
                onCancel: cancel,
              }
            : undefined
        }
        popOut={editing ? undefined : popOut}
        options={options}
        onFind={onFind}
      >
        {current?.title && !inline && actions(current, (action) => action())}
      </ChatHeaderControls>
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
                  disabled={readOnly}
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
