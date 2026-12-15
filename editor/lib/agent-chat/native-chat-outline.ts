import type {
  NativeChatMessage,
  NativeChatTranscriptOutline,
  NativeChatTranscriptOutlineEntry,
} from "@grida/desktop-bridge";

type Entry = {
  key: string;
  turnId?: string;
  request: string;
  answer?: string;
  anchor?: string;
};

function preview(text: string) {
  return text.slice(0, 256).replace(/\s+/g, " ").trim();
}

/** A single attachment and history view. Keep previews separate from the
 * message cache: enumerating prompts must never publish transcript changes. */
export class NativeChatOutline {
  private retained: readonly Entry[] = [];
  private complete = false;
  private basis?: string;
  private readonly turns = new Set<string>();
  private readonly ids = new Set<string>();
  private projected: readonly Entry[] = [];
  private local: Entry[] = [];
  private prefix = 0;

  private install(rows: NativeChatTranscriptOutlineEntry[]) {
    this.turns.clear();
    this.ids.clear();
    this.retained = rows.flatMap(
      ({ messageId, turnId, prompt, answer, anchor }) => {
        if (this.ids.has(messageId) || (turnId && this.turns.has(turnId)))
          return [];
        this.ids.add(messageId);
        if (turnId) this.turns.add(turnId);
        return [
          {
            key: messageId,
            turnId,
            anchor,
            request: preview(prompt) || "Attachment",
            answer: answer && preview(answer),
          },
        ];
      }
    );
    this.projected = this.retained;
    this.local = [];
  }

  /** Newest first on the wire, chronological within each page. On a normal
   * append, stop at the first overlap with the already enumerated history. */
  async load(
    read: (before?: string) => Promise<NativeChatTranscriptOutline | undefined>,
    current: () => boolean,
    changed: () => void,
    basis?: string
  ) {
    if (basis !== undefined && this.complete && this.basis === basis) return;
    const pages: NativeChatTranscriptOutlineEntry[][] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    while (current()) {
      const page = await read(cursor);
      if (!current() || !page) return;
      const overlap =
        this.complete &&
        page.entries.find((entry) => this.ids.has(entry.messageId));
      pages.push([...page.entries]);
      if (overlap || !page.older) {
        const rows = pages.reverse().flat();
        if (overlap) {
          const end = this.retained.findIndex(
            (row) => row.key === overlap.messageId
          );
          // Keep all older anchors. The overlapping page can include a newly
          // completed answer or an updated cut within a running turn.
          const prefix = this.retained.slice(0, end);
          this.install(rows);
          for (const entry of prefix) {
            this.ids.add(entry.key);
            if (entry.turnId) this.turns.add(entry.turnId);
          }
          this.retained = this.projected = [...prefix, ...this.retained];
        } else this.install(rows);
        this.complete = true;
        this.basis = basis;
        changed();
        return;
      }
      if (seen.has(page.older)) return;
      seen.add(page.older);
      // Give people a usable rail early, then publish geometrically to avoid
      // repeatedly rebuilding a long index for each page.
      if (!this.complete && (pages.length & (pages.length - 1)) === 0) {
        this.install(pages.slice().reverse().flat());
        changed();
      }
      cursor = page.older;
    }
  }

  /** Short chats need no IPC. For paged history add just the new live tail.
   * A steer, a question reply and intermediate commentary are never new turns. */
  entries(messages: readonly NativeChatMessage[]) {
    const local: Entry[] = [];
    const turns = new Set<string>();
    let opening: Entry | undefined;
    let beforeRetained: number | undefined;
    for (const message of messages) {
      const { turnId, messageId, role, text } = message;
      if (this.ids.has(messageId) || (turnId && this.turns.has(turnId))) {
        beforeRetained ??= local.length;
        opening = undefined;
        continue;
      }
      if (role === "user") {
        if (
          message.questionReply ||
          message.questionReplies ||
          (turnId && turns.has(turnId))
        )
          continue;
        if (turnId) turns.add(turnId);
        opening = {
          key: messageId,
          turnId,
          request:
            preview(text) || message.attachments?.[0]?.name || "Attachment",
        };
        local.push(opening);
      } else if (
        opening &&
        opening.turnId === turnId &&
        (message.phase === "answer" ||
          (!message.phase && !message.activity?.length))
      ) {
        opening.answer = preview(text);
      }
    }
    const prefix = beforeRetained ?? 0;
    if (
      prefix !== this.prefix ||
      local.length !== this.local.length ||
      local.some((entry, i) => {
        const old = this.local[i];
        return (
          old.key !== entry.key ||
          old.request !== entry.request ||
          old.answer !== entry.answer
        );
      })
    ) {
      this.local = local;
      this.prefix = prefix;
      this.projected = [
        ...local.slice(0, prefix),
        ...this.retained,
        ...local.slice(prefix),
      ];
    }
    return this.projected;
  }
}
