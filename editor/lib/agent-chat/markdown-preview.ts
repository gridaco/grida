import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

/** Read the visible parts of chat Markdown, without following links or
 * loading attachments. Bound the parser independently of the output size. */
export namespace MarkdownPreview {
  export const MAX_SOURCE_LENGTH = 16 * 1024;
  export const options = {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  };

  export type MarkdownNode = Readonly<{
    type: string;
    value?: string;
    alt?: string | null;
    children?: readonly MarkdownNode[];
  }>;

  export function text(
    root: MarkdownNode,
    surface: "notification" | "tab"
  ): string {
    const pending: (MarkdownNode | string)[] = [root];
    const fragments: string[] = [];
    while (pending.length) {
      const node = pending.pop()!;
      if (typeof node === "string") {
        fragments.push(node);
        continue;
      }
      switch (node.type) {
        case "text":
        case "inlineCode":
        case "code":
          fragments.push(node.value ?? "");
          break;
        case "html":
          // A tab can quote literal source. Keep markup out of OS previews.
          if (surface === "tab") fragments.push(node.value ?? "");
          else if (/^<br(?:\s|\/?>)/i.test(node.value ?? ""))
            fragments.push(" ");
          break;
        case "image":
        case "imageReference":
          fragments.push(node.alt ?? "");
          break;
        case "break":
          fragments.push(" ");
          break;
        case "definition":
          break;
        default: {
          const children = node.children ?? [];
          const inline = [
            "paragraph",
            "heading",
            "emphasis",
            "strong",
            "delete",
            "link",
            "linkReference",
            "tableCell",
          ].includes(node.type);
          for (let index = children.length - 1; index >= 0; index--) {
            pending.push(children[index]);
            if (index > 0 && !inline) pending.push(" ");
          }
        }
      }
    }
    return fragments.join("");
  }
}
