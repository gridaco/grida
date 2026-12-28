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
import type { ChatLifecycle } from "./chat-lifecycle";

/** Default title for lifecycle notifications without a chat title. */
export const FALLBACK_TITLE = "Grida Agent";
const MAX_PREVIEW_LENGTH = 180;

type MarkdownNode = {
  type: string;
  value?: string;
  alt?: string | null;
  children?: readonly MarkdownNode[];
};

function plainText(node: MarkdownNode): string {
  switch (node.type) {
    case "html":
      return "";
    case "break":
      return "\n";
    case "root":
    case "list":
    case "listItem":
    case "blockquote":
      return node.children?.map(plainText).join("\n") ?? "";
    default:
      return (
        node.value ?? node.alt ?? node.children?.map(plainText).join("") ?? ""
      );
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
              plainText(fromMarkdown(event.question)).trim() ||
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
    const line = plainText(fromMarkdown(text))
      .replace(/[\s\p{Cc}]+/gu, " ")
      .trim();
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
