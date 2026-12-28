// GRIDA-SEC-004 — Other chats are workspace-scoped navigation entries only.
import type {
  DesktopChatCatalogPage,
  DesktopChatCatalogQuery,
} from "@grida/desktop-bridge";
import type {
  AcpIndex,
  ChatDestination,
  GridaChatSummary,
} from "../src/acp-contract";

type ArchivePage = {
  entries: readonly {
    sessionId: string;
    title: string | null;
    lastActivityAtMs?: number;
  }[];
  nextCursor: string | null;
};

export async function listGridaChats(
  list:
    | ((
        query: DesktopChatCatalogQuery,
        check: () => void
      ) => Promise<DesktopChatCatalogPage>)
    | undefined,
  workspaceId: string,
  check: () => void,
  archive?: (cursor: string | null) => Promise<ArchivePage>
) {
  const rows: GridaChatSummary[] = [];
  if (!list && !archive) throw new Error("Chat history unavailable");
  let cursor: string | null = null;
  const seen = new Set<string>();
  do {
    check();
    const result: DesktopChatCatalogPage | ArchivePage = archive
      ? await archive(cursor)
      : await list!({ workspaceId, cursor, limit: 32 }, check);
    check();
    for (const row of result.entries) {
      const summary = { id: row.sessionId, title: row.title || "New chat" };
      if ("workspaceId" in row) {
        if (row.workspaceId !== workspaceId) continue;
        rows.push({
          ...summary,
          updatedAtMs: row.lastActivityAtMs ?? row.lastMessageAtMs ?? undefined,
          unread: row.readState?.unread,
          running: row.running,
          inputNeeded: row.inputNeeded,
        });
      } else if (archive) {
        rows.push({
          ...summary,
          updatedAtMs: row.lastActivityAtMs,
          running: false,
        });
      }
    }
    cursor = result.nextCursor;
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  } while (seen.size < 32);
  return rows;
}

/** Do not forward arbitrary renderer data to a privileged workbench. */
export function chatDestination(
  value: unknown,
  index: AcpIndex,
  grida: readonly GridaChatSummary[]
): ChatDestination {
  if (value && typeof value === "object" && "agent" in value && "id" in value) {
    const { agent, id } = value;
    if (index.grida && (agent === "codex" || agent === "claude")) {
      // A missing installation can own an empty draft and show setup help.
      if (id === null && index.agents.some((a) => a.agent === agent))
        return { agent, id };
      if (
        typeof id === "string" &&
        index.chats.some(
          (c) =>
            c.agent === agent &&
            c.id === id &&
            !!c.archived === ("archived" in value && value.archived === true)
        )
      )
        return { agent, id };
    }
    if (
      !index.grida &&
      agent === "grida" &&
      "from" in value &&
      value.from === index.chatId &&
      (id === null ||
        (typeof id === "string" && grida.some((c) => c.id === id)))
    )
      return { agent, id, from: index.chatId };
  }
  throw new Error("Invalid chat destination");
}
