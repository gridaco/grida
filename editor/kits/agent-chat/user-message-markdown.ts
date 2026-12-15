import { defaultRemarkPlugins } from "streamdown";
import { SkillMentions } from "@/lib/agent-chat/skill-mentions";
import { user_message_markdown } from "@/lib/agent-chat/user-message-markdown";
import { WorkspaceMention } from "@/kits/composer/workspace-mention";

const SKILL_MARKER_ORIGIN = "https://grida-skill.invalid/";

export function isUserMessageSkillMarker(href: string | undefined): boolean {
  return href?.startsWith(SKILL_MARKER_ORIGIN) ?? false;
}

/** Accept inline positioning only for the display parts bound to this input. */
export function projectUserMessageSkills(
  text: string,
  parts?: readonly unknown[]
) {
  const context = parts ?? [];
  const inline = SkillMentions.inline(text, context);
  const links = new Map<string, { label: string; source?: string }>();
  const hasWorkspaceMentions = WorkspaceMention.inline(text).length > 0;
  if (!inline.length) return { text, context, links, hasWorkspaceMentions };

  let start = 0;
  let markdown = "";
  const positioned = new Set<string>();
  for (const match of inline) {
    const { label, source, uri } = match;
    // The renderer consumes this local marker as a span. Including the source
    // keeps the Markdown view current when the host confirms an optimistic send.
    const href =
      SKILL_MARKER_ORIGIN +
      encodeURIComponent(uri) +
      "#" +
      encodeURIComponent(source ?? "");
    links.set(href, { label: label.slice(1), source });
    positioned.add(uri);
    markdown +=
      text.slice(start, match.from) + SkillMentions.markup(label, href);
    start = match.to;
  }
  return {
    text: markdown + text.slice(start),
    context: context.filter((part) => !positioned.has(skillUri(part) ?? "")),
    links,
    hasWorkspaceMentions,
  };
}

function skillUri(part: unknown): string | undefined {
  if (
    !part ||
    typeof part !== "object" ||
    !("kind" in part) ||
    part.kind !== "skill" ||
    !("version" in part) ||
    part.version !== 1 ||
    !("data" in part) ||
    !part.data ||
    typeof part.data !== "object" ||
    !("uri" in part.data) ||
    typeof part.data.uri !== "string"
  )
    return;
  return part.data.uri;
}

function literalUnsupportedMarkdown() {
  return (tree: user_message_markdown.Node, file: { value: unknown }) => {
    if (typeof file.value !== "string") return;
    const source = file.value;

    function visit(parent: user_message_markdown.Node) {
      const blockContent =
        parent.type === "root" ||
        parent.type === "blockquote" ||
        parent.type === "listItem";

      parent.children = parent.children?.map((node) => {
        const value = user_message_markdown.literal(node, source);
        if (value !== undefined) {
          const text = { type: "text", value };
          return blockContent ? { type: "paragraph", children: [text] } : text;
        }

        visit(node);
        return node;
      });
    }

    visit(tree);
  };
}

export const userMessageRemarkPlugins = [
  ...Object.values(defaultRemarkPlugins),
  literalUnsupportedMarkdown,
];
