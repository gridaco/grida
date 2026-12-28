"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ChatActivity } from "@/lib/agent-chat/native-chat-activity";
import { useChatAgents, type ChatAgent, type OtherChat } from "./chat-agents";

type ChatListState = {
  sessions: readonly string[];
  selected: string | null;
  hasUnreadChats?: boolean;
  profileBusy?: boolean;
  catalogLoading?: boolean;
  catalogError?: string | null;
  catalogCursor?: string | null;
  nextCatalogCursor?: string | null;
};

export type ChatListController = {
  chatTitle(id: string): string;
  chatAgent?(id: string): ChatAgent | undefined;
  chatReadState(id: string): { unread: boolean } | undefined;
  chatLastActivityAtMs(id: string): number | undefined;
  markChatUnread(id: string): void;
  select(id: string | null): void;
  listChats?(cursor?: string | null, archived?: boolean): void;
};

export type ChatListData = {
  state: ChatListState;
  controller: ChatListController;
  activityFor(id: string): ChatActivity;
};

// Neither runtime owns another runtime's IDs. The presentation key cannot
// collide with an admitted native session ID or a locally issued UUID.
function otherChatKey(chat: Pick<OtherChat, "agent" | "id">) {
  return JSON.stringify([chat.agent, chat.id]);
}

/** Merge navigation metadata while retaining a single authority for each chat.
 * The ordinary single-agent drawer passes its controller straight through. */
export function useChatDirectory({
  controller: source,
  state: ownState,
  activityFor: ownActivity,
  activeLocalChat,
  archived,
}: ChatListData & { activeLocalChat?: string; archived: boolean }) {
  const host = useChatAgents();
  const [browsingArchive, setBrowsingArchive] = useState(false);
  const [archivedChats, setArchivedChats] = useState<OtherChat[]>();
  const [archiveError, setArchiveError] = useState<string>();
  const archives = host?.archives;
  useEffect(() => {
    if (!archives || !browsingArchive) return;
    let current = true;
    setArchivedChats(undefined);
    setArchiveError(undefined);
    void archives().then(
      ({ rows, warning }) => {
        if (!current) return;
        setArchivedChats(rows);
        setArchiveError(warning);
      },
      () => {
        if (current) setArchiveError("Couldn’t load archived chats.");
      }
    );
    return () => {
      current = false;
    };
  }, [archives, browsingArchive]);
  // Archived rows already in this local controller keep its own commands.
  // Unattached sessions offer navigation only. No cross-owner mutation.
  const ownedArchive = useCallback(
    (row: OtherChat) =>
      row.agent !== "grida" && source.chatAgent?.(row.id) === row.agent,
    [source]
  );
  const other = useMemo(
    () =>
      new Map(
        (browsingArchive
          ? (archivedChats ?? [])
          : archived
            ? []
            : (host?.others ?? [])
        )
          .filter((row) => !ownedArchive(row))
          .map((row) => [otherChatKey(row), row])
      ),
    [archived, host?.others, browsingArchive, archivedChats, ownedArchive]
  );
  const controller = useMemo<ChatListController>(
    () =>
      host
        ? {
            chatTitle: (id) => other.get(id)?.title ?? source.chatTitle(id),
            chatAgent: (id) =>
              other.get(id)?.agent ?? source.chatAgent?.(id) ?? "grida",
            chatReadState(id) {
              const entry = other.get(id);
              return entry
                ? { unread: !!entry.unread }
                : source.chatReadState(id);
            },
            chatLastActivityAtMs: (id) =>
              other.has(id)
                ? other.get(id)?.updatedAtMs
                : source.chatLastActivityAtMs(id),
            markChatUnread: (id) => source.markChatUnread(id),
            listChats: (cursor, archived) => {
              host.refresh();
              return source.listChats?.(cursor, archived);
            },
            select(id) {
              const next = host.preferred;
              if (
                id === null &&
                next &&
                host.index.grida !== (next === "grida")
              ) {
                host.open(next, null, activeLocalChat);
                return;
              }
              const entry = id === null ? undefined : other.get(id);
              if (!entry) source.select(id);
              else if (host.index.grida === (entry.agent === "grida"))
                source.select(entry.id);
              else
                host.open(entry.agent, entry.id, activeLocalChat, {
                  archived: browsingArchive,
                });
            },
          }
        : source,
    [host, source, other, activeLocalChat, browsingArchive]
  );
  const selectedArchive =
    browsingArchive &&
    archivedChats?.find(
      (row) =>
        row.id === ownState.selected &&
        (row.agent === "grida") === host?.index.grida
    );
  const state = useMemo(
    () =>
      host
        ? {
            ...ownState,
            catalogError: ownState.catalogError ?? host.historyError,
            ...(browsingArchive && {
              selected: selectedArchive
                ? ownedArchive(selectedArchive)
                  ? selectedArchive.id
                  : otherChatKey(selectedArchive)
                : null,
              catalogLoading: !archivedChats && !archiveError,
              catalogError: archiveError ?? null,
              catalogCursor: null,
              nextCatalogCursor: null,
            }),
            sessions: [
              ...(browsingArchive
                ? (archivedChats ?? [])
                    .filter(ownedArchive)
                    .map((row) => row.id)
                : ownState.sessions),
              ...other.keys(),
            ].sort(
              (a, b) =>
                (controller.chatLastActivityAtMs(b) ?? -1) -
                (controller.chatLastActivityAtMs(a) ?? -1)
            ),
            hasUnreadChats:
              ownState.hasUnreadChats ||
              [...other.values()].some((chat) => chat.unread),
          }
        : ownState,
    [
      host,
      ownState,
      controller,
      other,
      selectedArchive,
      ownedArchive,
      archivedChats,
      archiveError,
      browsingArchive,
    ]
  );
  function activityFor(id: string) {
    const entry = other.get(id);
    return entry
      ? { running: !!entry.running, inputNeeded: !!entry.inputNeeded }
      : ownActivity(id);
  }
  return {
    state,
    controller,
    activityFor,
    entryFor: (id: string) => other.get(id),
    changing: host?.changing,
    newChatBlocked: host?.newChatBlocked,
    archives,
    browsingArchive,
    setBrowsingArchive,
  };
}
