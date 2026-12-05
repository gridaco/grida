import {
  parseNativeChatMessageContext,
  type NativeChatMessageContext,
} from "@grida/desktop-bridge";

export namespace FilmChatContext {
  const commentPart = { kind: "film.comment", version: 1 } as const;

  export function comment({
    context,
    label,
  }: {
    context: string;
    label: string;
  }): NativeChatMessageContext | null {
    if (!context.trim() || !label.trim()) return null;
    return parseNativeChatMessageContext({
      modelText: `N4 editor context captured with this comment\n${context}`,
      displayParts: [{ ...commentPart, data: { label } }],
    });
  }

  export function commentLabel({
    kind,
    version,
    data,
  }: Record<string, unknown>) {
    if (
      kind === commentPart.kind &&
      version === commentPart.version &&
      data &&
      typeof data === "object" &&
      "label" in data &&
      typeof data.label === "string" &&
      data.label.trim()
    )
      return data.label;
  }

  export function firstRequestGuidance(entry?: string): string | undefined {
    if (!entry) return;
    return [
      `This workspace is open in Grida Film. The active N4 project entry is ${JSON.stringify(entry)} relative to the workspace root.`,
      "Read the project's instructions and relevant timeline or scene files before editing. Preserve media references unless asked to change them.",
      "If a comment includes editor context, use the captured frame, range, or source to locate the requested edit. The capture describes the editor at the time of the comment.",
    ].join(" ");
  }
}
