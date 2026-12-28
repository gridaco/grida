import { fromMarkdown } from "mdast-util-from-markdown";
import { MarkdownPreview } from "@/lib/agent-chat/markdown-preview";

/** Bounded, visible transcript excerpts for an informational tab preview. */
export namespace ChatTabPreview {
  export type Message = Readonly<{
    role: "user" | "assistant";
    text: string;
    attachments?: readonly Readonly<{ name: string }>[];
  }>;

  /** A chat already owned by its surface; observation starts no work. */
  export type Source = Readonly<{
    read: () => Readonly<{ messages: readonly Message[] }>;
    subscribe: (listener: () => void) => () => void;
  }>;

  export type Excerpt = Readonly<{
    role: Message["role"];
    text: string;
  }>;

  export const MAX_EXCERPT_LENGTH = 360;
  /** The last visible message of each role, in transcript order. */
  export function latest(messages: readonly Message[]): readonly Excerpt[] {
    const excerpts: Excerpt[] = [];
    const found = new Set<Message["role"]>();
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (found.has(message.role)) continue;
      const text = plainText(message.text);
      const attachment = message.attachments?.[0];
      const visible = text || (attachment && compact(attachment.name));
      if (!visible) continue;
      excerpts.push({ role: message.role, text: visible });
      found.add(message.role);
      if (found.size === 2) break;
    }
    return excerpts.reverse();
  }

  function plainText(markdown: string): string {
    // Parsing is bounded independently of how much transcript text was retained.
    const source = markdown.slice(0, MarkdownPreview.MAX_SOURCE_LENGTH);
    let root: MarkdownPreview.MarkdownNode;
    try {
      root = fromMarkdown(source, MarkdownPreview.options);
    } catch {
      // Pathological nesting must not take down the tab's informational preview.
      return compact(source, markdown.length > source.length);
    }
    return compact(
      MarkdownPreview.text(root, "tab"),
      markdown.length > source.length
    );
  }

  function compact(text: string, truncated = false): string {
    const normalized = text.trim().replace(/\s+/g, " ");
    return normalized.length > MAX_EXCERPT_LENGTH ||
      (truncated && normalized.length > 0)
      ? `${normalized.slice(0, MAX_EXCERPT_LENGTH - 1).trimEnd()}…`
      : normalized;
  }
}
