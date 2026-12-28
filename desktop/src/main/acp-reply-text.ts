const replyLimit = 512 * 1024;

export type ReplyTextUpdate = {
  type: "text";
  text: string;
  replace?: { from: number; to: number };
};

/** ACP messages have independent IDs, while a Grida turn retains a single
 * string with activity positions. Keep offsets only. The common streaming
 * case emits a plain append, without copying the existing reply. */
export class AcpReplyText {
  private parts = new Map<string, { start: number; end: number }>();
  private length = 0;
  constructor(
    private readonly limit = replyLimit,
    private readonly maxParts = 1024
  ) {}

  write(
    id: string,
    text: string,
    append: boolean
  ): ReplyTextUpdate | undefined {
    if (this.length > this.limit) return;
    const part = this.parts.get(id);
    if (!part) {
      if (!text || this.parts.size >= this.maxParts) return;
      const start = this.length + (this.length ? 2 : 0);
      const out = this.length ? "\n\n" + text : text;
      this.length = start + text.length;
      this.parts.set(id, { start, end: this.length });
      return { type: "text", text: out };
    }
    if (append && !text) return;
    if (append && part.end === this.length) {
      part.end += text.length;
      this.length = part.end;
      return { type: "text", text };
    }

    let from = append ? part.end : part.start;
    let to = part.end;
    if (!text) {
      // Remove exactly one separator together with an emptied message.
      if (from > 0) from -= 2;
      else if (to < this.length) to += 2;
      this.parts.delete(id);
    }
    const delta = text.length - (to - from);
    this.length += delta;
    for (const next of this.parts.values()) {
      if (next.start > part.start) {
        next.start += delta;
        next.end += delta;
      }
    }
    part.end += delta;
    return { type: "text", text, replace: { from, to } };
  }
}

/** Apply a patch to text and its dependent offsets atomically. A shortened
 * reply must still pass the retained transcript checks when reopened. */
export function applyReplyText(
  reply: {
    text: string;
    timeline?: { at: number }[];
    tools?: { textOffset?: number }[];
  },
  event: ReplyTextUpdate,
  limit = replyLimit
) {
  const { text, replace } = event;
  if (!replace) {
    const room = limit - reply.text.length;
    reply.text += text.slice(0, room);
    return text.length <= room;
  }
  const { from, to } = replace;
  const next = reply.text.slice(0, from) + text + reply.text.slice(to);
  const delta = next.length - reply.text.length;
  reply.text = next.slice(0, limit);
  const shift = (at: number) =>
    Math.min(
      reply.text.length,
      at < from ? at : at >= to ? at + delta : Math.min(at, from + text.length)
    );
  for (const row of reply.timeline ?? []) row.at = shift(row.at);
  for (const tool of reply.tools ?? [])
    if (tool.textOffset !== undefined) tool.textOffset = shift(tool.textOffset);
  return next.length <= limit;
}
