/** Formatting shared by the sent-message renderer and transcript Find. */
export namespace user_message_markdown {
  // Match the formatting supported by ComposerTiptap. Recognize extended
  // syntax as a unit before displaying its source.
  const composerSyntax = new Set([
    "paragraph",
    "text",
    "emphasis",
    "strong",
    "inlineCode",
    "code",
    "blockquote",
    "list",
    "listItem",
    "break",
    "link",
  ]);

  export type Node = {
    type: string;
    children?: Node[];
    value?: string;
    lang?: string | null;
    checked?: boolean | null;
    position?: {
      start: { offset?: number };
      end: { offset?: number };
    };
  };

  /** Return the literal source for unsupported constructs. */
  export function literal(node: Node, source: string): string | undefined {
    const start = node.position?.start.offset;
    if (
      !composerSyntax.has(node.type) ||
      (node.type === "code" && node.lang === "mermaid") ||
      (node.type === "link" &&
        (start === undefined || source[start] !== "[")) ||
      (node.type === "list" &&
        node.children?.some((item) => typeof item.checked === "boolean"))
    ) {
      const end = node.position?.end.offset;
      return start !== undefined && end !== undefined
        ? source.slice(start, end)
        : (node.value ?? "");
    }
  }
}
