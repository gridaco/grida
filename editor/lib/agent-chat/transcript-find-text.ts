import type { NativeChatMessage } from "@grida/desktop-bridge";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { SkillMentions } from "./skill-mentions";
import { user_message_markdown } from "./user-message-markdown";

/** Search message prose even when the message is collapsed or on an older page. */
export namespace transcript_find_text {
  const options = {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  };

  export function normalize(text: string): string {
    return text.trim().replace(/\s+/g, " ");
  }

  export function of(message: NativeChatMessage): string {
    if (!message.text.trim()) return "";
    if (message.role === "assistant")
      return normalize(prose(message.text, false));

    // A quoted question is literal. A batch replaces the fallback message
    // entirely and formats each answer like an ordinary user message.
    if (message.questionReplies?.length)
      return normalize(
        message.questionReplies
          .flatMap((reply) => [
            reply.question,
            reply.skipped ? "Skipped" : prose(reply.answer, true),
          ])
          .join(" ")
      );
    const answer = prose(message.text, true, message.displayParts);
    return normalize(
      message.questionReply
        ? message.questionReply.question + " " + answer
        : answer
    );
  }

  // Leave inline runs adjoining so a query can cross a bold or link boundary.
  const blockContainers = new Set([
    "root",
    "blockquote",
    "list",
    "listItem",
    "table",
    "tableRow",
    "footnoteDefinition",
  ]);

  function prose(
    source: string,
    user: boolean,
    parts?: NativeChatMessage["displayParts"]
  ): string {
    // Plain prose and standalone code pastes are common, including long
    // messages. Avoid building a Markdown tree on these unambiguous paths.
    if (
      !/[\\`*_<~&[|]/.test(source) &&
      !/^[ \t]*(?:[#>+=-]|\d+[.)](?:\s|$))/m.test(source)
    )
      return source;
    const fence = /^```([\w-]*)\r?\n([\s\S]*)\n```$/.exec(source);
    if (fence && fence[1] !== "mermaid" && !fence[2].includes("```"))
      return fence[2];

    let root: user_message_markdown.Node;
    let skills: Map<number, string> | undefined;
    try {
      root = fromMarkdown(source, options);
      if (parts?.length && source.includes("](grida-skill:")) {
        skills = new Map(
          SkillMentions.inline(source, parts).map(({ from, label }) => [
            from,
            label.slice(1),
          ])
        );
      }
    } catch {
      // Keep malformed or pathologically nested messages from breaking Find.
      return source;
    }

    const pending: (user_message_markdown.Node | string)[] = [root];
    const text: string[] = [];
    while (pending.length) {
      const node = pending.pop()!;
      if (typeof node === "string") {
        text.push(node);
        continue;
      }
      if (user && node !== root) {
        const literal = user_message_markdown.literal(node, source);
        if (literal !== undefined) {
          text.push(literal);
          continue;
        }
        const skill =
          node.type === "link" &&
          skills?.get(node.position?.start.offset ?? -1);
        if (skill) {
          text.push(skill);
          continue;
        }
      }
      switch (node.type) {
        case "text":
        case "code":
        case "inlineCode":
          text.push(node.value ?? "");
          break;
        case "break":
          text.push(" ");
          break;
        case "html":
          // Streamdown renders inline HTML line breaks in assistant prose.
          if (/^<br(?:\s|\/?>)/i.test(node.value ?? "")) text.push(" ");
          break;
        default: {
          const children = node.children;
          if (!children) break;
          const separate = blockContainers.has(node.type);
          for (let i = children.length - 1; i >= 0; i--) {
            pending.push(children[i]);
            if (i && separate) pending.push(" ");
          }
        }
      }
    }
    return text.join("");
  }
}
