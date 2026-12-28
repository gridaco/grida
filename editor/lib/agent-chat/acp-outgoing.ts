import type { AcpView } from "./acp-contract";

/** The renderer projects the same transition Main performs before connecting.
 * Only Main can move a staged message into confirmed conversation history. */
export namespace AcpOutgoing {
  type Draft = Pick<AcpView, "draft" | "outgoing" | "restoredDraftId">;

  /** A queued first input already owns its chat and agent, including when
   * a connection fails before the first transcript entry exists. */
  export function hasInput(
    chat: Pick<AcpView, "messages" | "queue" | "outgoing">
  ) {
    return !!(
      chat.messages.length ||
      chat.queue?.items.length ||
      chat.outgoing?.length
    );
  }

  /** While an independent input connects, typing belongs to the next draft.
   * A fork or revision still needs exclusive use of the original draft. */
  export function canWriteWhileConnecting(
    chat: Draft & Pick<AcpView, "queue">
  ) {
    return !!chat.queue?.items.length || !!sending(chat);
  }

  export function stage({ draft, outgoing }: Draft, id: string): Draft {
    return {
      draft: "",
      restoredDraftId: undefined,
      outgoing: [...(outgoing ?? []), { id, text: draft, status: "sending" }],
    };
  }

  export function sending({ outgoing }: Draft) {
    const last = outgoing?.at(-1);
    return last?.status === "sending" ? last : undefined;
  }

  export function remove(chat: Draft, id: string) {
    const rest = chat.outgoing?.filter((row) => row.id !== id);
    chat.outgoing = rest?.length ? rest : undefined;
  }

  /** Stop, startup failure and restart all leave the text unsent. Never
   * overwrite the next draft, even if it happens to have the same text. */
  export function recover(chat: Draft) {
    const row = sending(chat);
    if (!row) return;
    if (chat.draft) {
      chat.outgoing = chat.outgoing?.map((item) =>
        item === row ? { ...item, status: "failed" } : item
      );
    } else {
      chat.draft = row.text;
      remove(chat, row.id);
      return row.id;
    }
  }

  /** A keystroke sent before recovery edits the next draft. A keystroke
   * sent after the restored prompt became visible edits that prompt. */
  export function write(
    source: Draft,
    edit: { text: string; restoredDraftId?: string }
  ): Draft {
    const { draft, outgoing, restoredDraftId } = source;
    if (restoredDraftId && restoredDraftId !== edit.restoredDraftId) {
      if (!edit.text) return { draft, outgoing, restoredDraftId };
      return {
        draft: edit.text,
        restoredDraftId: undefined,
        outgoing: [
          ...(outgoing ?? []),
          { id: restoredDraftId, text: draft, status: "failed" },
        ],
      };
    }
    return { draft: edit.text, outgoing, restoredDraftId };
  }

  export function valid(rows: Draft["outgoing"]) {
    if (rows === undefined) return true;
    return (
      Array.isArray(rows) &&
      rows.every(
        (row, i) =>
          typeof row?.id === "string" &&
          !!row.id &&
          typeof row.text === "string" &&
          !!row.text.trim() &&
          row.text.length <= 65536 &&
          (row.status === "failed" ||
            (i === rows.length - 1 && row.status === "sending"))
      ) &&
      new Set(rows.map((row) => row.id)).size === rows.length
    );
  }
}
