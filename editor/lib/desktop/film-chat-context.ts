import {
  parseNativeChatMessageContext,
  type NativeChatMessageContext,
} from "@grida/desktop-bridge";

export namespace FilmChatContext {
  export const maxFrameBytes = 300_000;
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
      modelText: `Nothing editor context captured with this comment\n${context}`,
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
    return `The active Nothing project entry is ${JSON.stringify(entry)} relative to the workspace root. When sharing a video or audio export, include a Markdown link using its workspace-relative path.`;
  }
}
