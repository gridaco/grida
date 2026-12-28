/**
 * Notification policy for chat lifecycle facts — the PURE half of
 * `agent-notifications.ts` (RFC `docs/wg/ai/agent/events.md` §the first
 * consumer). Which facts become a notification and the copy. No electron
 * imports — this module is the contract, unit-tested headless in
 * `agent-notifications-policy.test.ts`; the Electron wiring (window
 * resolution, focus gate, Notification, click routing) stays in
 * `agent-notifications.ts`.
 */

import { fromMarkdown } from "mdast-util-from-markdown";
import { MarkdownPreview } from "../../../editor/lib/agent-chat/markdown-preview";
import type { ChatLifecycle } from "./chat-lifecycle";

/** Default title for lifecycle notifications without a chat title. */
export const FALLBACK_TITLE = "Grida Agent";
const MAX_PREVIEW_LENGTH = 180;

// Host UI instructions can precede a reply on their own line or share a
// line with its first sentence. Strip quoted metadata before Markdown splits
// a title into emphasis, links, etc. Keep literal pipes and ordinary colons.
const directive =
  /(^|[ \t])::[a-z][\w-]*\{(?:[\w-]+="(?:[^"\\\r\n]|\\.)*"[ \t]*)+\}[ \t]*/gm;

function attachmentRow(node: MarkdownPreview.MarkdownNode) {
  return (
    node.type === "paragraph" &&
    node.children?.every(
      (child) =>
        child.type === "image" ||
        child.type === "imageReference" ||
        child.type === "link" ||
        child.type === "linkReference" ||
        (child.type === "text" && /^[\s·•|–—-]*$/.test(child.value ?? ""))
    )
  );
}

function plainText(markdown: string, kind: "reply" | "question"): string {
  const source = markdown.slice(0, MarkdownPreview.MAX_SOURCE_LENGTH);
  try {
    const root = fromMarkdown(
      source.replace(directive, "$1"),
      MarkdownPreview.options
    );
    // Keep the explanation ahead of download controls and table data. If a
    // table or attachment is the entire answer, its visible text still helps.
    const hasProse =
      kind === "reply" &&
      root.children.some(
        (node) => node.type === "paragraph" && !attachmentRow(node)
      );
    const visible = hasProse
      ? {
          ...root,
          children: root.children.filter(
            (node) => node.type !== "table" && !attachmentRow(node)
          ),
        }
      : root;
    return MarkdownPreview.text(visible, "notification")
      .replace(/[\s\p{Cc}]+/gu, " ")
      .trim();
  } catch {
    // A malformed reply must not expose raw markup in the system banner.
    return "";
  }
}

export namespace agent_notifications {
  export type Content = { title: string; body: string };
  export type Decision = {
    scope: "workspace" | "chat";
    readPreview?: () => Promise<ChatLifecycle.Preview>;
    content(preview?: ChatLifecycle.Preview): Content;
  };

  /** One exhaustive decision owns suppression, visibility and copy.
   * Resolve private previews only after the host confirms eligibility. */
  export function decide(
    event: ChatLifecycle.Event,
    title = FALLBACK_TITLE
  ): Decision | null {
    switch (event.kind) {
      case "approval_required":
        return {
          scope: "workspace",
          content: () => ({ title, body: "Waiting for your approval" }),
        };
      case "question_asked":
        return {
          scope: "chat",
          content: () => ({
            title: event.title?.trim() || (event.side ? "Side chat" : title),
            body:
              plainText(event.question, "question") ||
              "Waiting for your answer",
          }),
        };
      case "automatic_compaction_settled":
        return null;
      case "settled": {
        const { status } = event;
        switch (status) {
          case "succeeded":
            return {
              scope: "chat",
              readPreview: event.readPreview,
              content: (preview) => ({
                title: preview?.title?.trim() || title,
                body: responsePreview(preview?.text) || "Turn completed",
              }),
            };
          case "failed":
          case "uncertain":
            return {
              scope: "chat",
              content: () => ({
                title,
                body:
                  status === "failed"
                    ? "Run failed"
                    : "Turn outcome needs review",
              }),
            };
          case "cancelled":
            return null;
          default:
            return silentOnUnknown(status);
        }
      }
      default:
        return silentOnUnknown(event);
    }
  }

  function responsePreview(text: string | null | undefined): string {
    if (!text) return "";
    const line = plainText(text, "reply");
    const characters = Array.from(line);
    if (characters.length <= MAX_PREVIEW_LENGTH) return line;
    return (
      characters
        .slice(0, MAX_PREVIEW_LENGTH - 1)
        .join("")
        .trimEnd() + "…"
    );
  }

  /**
   * The exhaustiveness alarm + the skew fallback in one place: `value` is
   * `never` when the switch covers the whole union (so a union growth is a
   * COMPILE error at the call site), and the runtime return is null (a fact
   * this build doesn't know stays silent, RFC `events` §when-to-notify).
   */
  function silentOnUnknown(value: never): null;
  function silentOnUnknown(): null {
    return null;
  }
}
