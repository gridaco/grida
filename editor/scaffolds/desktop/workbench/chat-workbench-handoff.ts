// GRIDA-SEC-004 — The project commits tab ownership only after Main accepts the destination.
import type {
  AcpHandoff,
  AcpIndex,
  ChatDestination,
} from "@/lib/agent-chat/acp-contract";
import type { NativeChatEditorSurfaces } from "@/lib/agent-chat/native-chat-controller";

export type WorkspaceChatSurfaces = NativeChatEditorSurfaces & {
  enterChat?(id: string | null, current: () => boolean): void;
};

/** Native session IDs and local chat IDs can both be UUIDs. Keep the local
 * key outside the native session alphabet and out of agent requests. */
export function localWorkbenchId(id: string): string {
  return JSON.stringify(["local", id]);
}

// (see test/desktop-agent-chat-agent-choice.md)
/** Switch tab groups as soon as the workspace accepts a destination. Saved
 * transcripts can be visible long before a model connection is ready. */
export async function handoffChat(
  surfaces: WorkspaceChatSurfaces | undefined,
  destination: ChatDestination & { from: string },
  handoff: (target: AcpHandoff) => Promise<AcpIndex>,
  current: () => boolean
): Promise<AcpIndex | undefined> {
  const { agent, id } = destination;
  const key = id && (agent === "grida" ? id : localWorkbenchId(id));
  let index: AcpIndex;
  try {
    const allowed = await surfaces?.beforeWorkbenchChange?.(
      current,
      key ? { kind: "chat", id: key } : undefined
    );
    if (allowed === false || !current()) return;
    index = await handoff(
      agent === "grida"
        ? { type: "grida", chatId: destination.from }
        : id
          ? { type: "open", id }
          : { type: "draft", agent }
    );
  } catch (error) {
    if (current()) surfaces?.cancelWorkbenchChange?.();
    throw error;
  }
  if (!current()) return;
  surfaces?.enterChat?.(
    index.grida ? id : localWorkbenchId(index.chatId),
    current
  );
  return index;
}
