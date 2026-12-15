import type {
  NativeChatMessage,
  NativeChatTranscriptPage,
} from "@grida/desktop-bridge";
import { transcript_find_text } from "./transcript-find-text";
import { turn_activity } from "./turn-activity";

type Hit = Readonly<{ id: string; occurrence: number }>;
type Row = Readonly<{ id: string; first: number; count: number }>;

/**
 * One open Find panel. Positions are relative to the message, so prepending
 * older pages and replacing a streaming message don't shift the active hit.
 * Only store counts for other messages, even for a one-character query.
 */
export class TranscriptFind {
  private readonly text = new WeakMap<NativeChatMessage, string>();
  private readonly older = new WeakMap<
    NativeChatTranscriptPage,
    NativeChatMessage[]
  >();
  private readonly ordered = new WeakMap<
    readonly turn_activity.Block[],
    NativeChatMessage[]
  >();
  private readonly prepared = new WeakSet<readonly NativeChatMessage[]>();
  private counts = new WeakMap<NativeChatMessage, number>();
  private rows: Row[] = [];
  private byId = new Map<string, Row>();
  private loaded = new Set<string>();
  private query = "";
  pattern: RegExp | null = null;
  total = 0;
  active: Hit | null = null;

  get position() {
    if (!this.active) return 0;
    return this.byId.get(this.active.id)!.first + this.active.occurrence + 1;
  }

  row(id: string) {
    return this.byId.get(id);
  }

  /** A page can overlap a newer, already loaded copy of this message. */
  needsPage(id: string) {
    return this.byId.has(id) && !this.loaded.has(id);
  }

  /** Keep the same order as the mounted turn, including steers during work. */
  private *messages(blocks: readonly turn_activity.Block[]) {
    for (const block of blocks) {
      if (block.kind === "message") yield block.message;
      if (block.kind !== "turn") continue;
      yield* block.requests;
      for (const item of turn_activity.merge(block.work, [], block.turnId).work)
        if (item.kind === "commentary") yield item.message;
      yield* block.answers;
    }
  }

  private mounted(blocks: readonly turn_activity.Block[]) {
    let messages = this.ordered.get(blocks);
    if (!messages) {
      messages = Array.from(this.messages(blocks));
      this.ordered.set(blocks, messages);
    }
    return messages;
  }

  /** Parse new Markdown in small slices. Already scanned pages are skipped. */
  *prepare(
    blocks: readonly turn_activity.Block[],
    pages: readonly NativeChatTranscriptPage[]
  ) {
    let start = performance.now();
    for (const messages of [
      this.mounted(blocks),
      ...pages.map((page) => page.messages),
    ]) {
      if (this.prepared.has(messages)) continue;
      for (const message of messages) {
        if (this.text.has(message)) continue;
        this.text.set(message, transcript_find_text.of(message));
        if (performance.now() - start > 5) {
          yield;
          start = performance.now();
        }
      }
      this.prepared.add(messages);
    }
  }

  update(
    input: string,
    blocks: readonly turn_activity.Block[],
    pages: readonly NativeChatTranscriptPage[],
    editing?: string,
    jump?: { prefix: ReadonlySet<string>; scanned(id: string): boolean }
  ) {
    const query = transcript_find_text.normalize(input);
    if (query !== this.query) {
      this.active = null;
      this.query = query;
      this.pattern = query
        ? new RegExp(query.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&"), "giu")
        : null;
      this.counts = new WeakMap();
    }
    this.total = 0;
    this.rows = [];
    this.byId.clear();
    this.loaded.clear();
    if (!this.pattern) return;
    const mounted = this.mounted(blocks);
    for (const message of mounted) this.loaded.add(message.messageId);
    const seen = new Set<string>();
    const add = (message: NativeChatMessage) => {
      const id = message.messageId;
      if (id === editing || seen.has(id)) return;
      seen.add(id);
      let count = this.counts.get(message);
      if (count === undefined) {
        let text = this.text.get(message);
        if (text === undefined) {
          text = transcript_find_text.of(message);
          this.text.set(message, text);
        }
        count = 0;
        const pattern = this.pattern!;
        pattern.lastIndex = 0;
        while (pattern.test(text)) count++;
        this.counts.set(message, count);
      }
      if (!count) return;
      const row = { id, first: this.total, count };
      this.rows.push(row);
      this.byId.set(id, row);
      this.total += count;
    };
    // A direct jump mounts two windows. Find scans back from the recent
    // one, first filling the gap and then crossing the earlier window.
    // A tool-only record can start the recent window without appearing in
    // searchable text, so identify the earlier messages by their own IDs.
    const jumped = new Map<string, NativeChatMessage>();
    if (jump && pages.length) {
      for (const message of mounted) {
        if (!jump.prefix.has(message.messageId)) continue;
        if (jump.scanned(message.messageId))
          jumped.set(message.messageId, message);
        else add(message);
      }
    }
    for (const page of pages) {
      let messages = this.older.get(page);
      if (!messages) {
        messages = Array.from(
          this.messages(
            turn_activity.group(
              page.messages,
              page.turns ?? [],
              null,
              undefined
            )
          )
        );
        this.older.set(page, messages);
      }
      for (const message of messages) {
        const visible = jumped.get(message.messageId);
        if (visible) add(visible);
        else if (!this.loaded.has(message.messageId)) add(message);
      }
    }
    for (const message of mounted) add(message);
    if (
      this.active &&
      (this.row(this.active.id)?.count ?? 0) <= this.active.occurrence
    )
      this.active = null;
  }

  /** Select by zero-based position. Navigation wraps in both directions. */
  select(index: number) {
    if (!this.total) return;
    const at = ((index % this.total) + this.total) % this.total;
    let low = 0,
      high = this.rows.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (this.rows[mid].first <= at) low = mid;
      else high = mid - 1;
    }
    const row = this.rows[low];
    this.active = { id: row.id, occurrence: at - row.first };
  }
}
