import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useConversationContext } from "@app/ui/ai-elements/conversation";
import type {
  NativeChatMessage,
  NativeChatTranscriptPage,
} from "@grida/desktop-bridge";
import type { turn_activity } from "@/lib/agent-chat/turn-activity";

type Block = turn_activity.Block;

// Only a Find jump can add hundreds of older messages in one render. Keep
// the transcript continuous, but mount skipped stretches as the reader
// approaches them. Never recycle mounted content or split a turn.
const GROUP_SIZE = 16;

function firstMessage(block: Block) {
  if (block.kind === "message") return block.message;
  if (block.kind === "turn")
    return (
      block.requests[0] ??
      block.work.find((item) => item.kind === "commentary")?.message ??
      block.answers[0]
    );
}

export class DeferredTranscript {
  private groups?: WeakMap<NativeChatMessage, string>;

  readonly prepend = (pages: readonly NativeChatTranscriptPage[]) => {
    const messages = pages.flatMap((page) => page.messages);
    if (messages.length <= GROUP_SIZE * 2) return;
    this.groups ??= new WeakMap();
    // The first group contains the start of the destination page.
    for (let i = GROUP_SIZE; i < messages.length; i++) {
      const first = i - (i % GROUP_SIZE);
      this.groups.set(messages[i], messages[first].messageId);
    }
  };

  render(
    blocks: readonly Block[],
    reveal: string | undefined,
    renderBlock: (block: Block) => ReactNode
  ) {
    if (!this.groups) return blocks.map(renderBlock);
    const items: ReactNode[] = [];
    for (let i = 0; i < blocks.length; ) {
      const first = firstMessage(blocks[i]);
      const group = first && this.groups.get(first);
      if (!first || !group) {
        items.push(renderBlock(blocks[i++]));
        continue;
      }
      const start = i++;
      while (i < blocks.length) {
        const next = firstMessage(blocks[i]);
        if (!next || this.groups.get(next) !== group) break;
        i++;
      }
      items.push(
        <DeferredGroup
          key={"history-" + first.messageId}
          blocks={blocks.slice(start, i)}
          reveal={reveal}
          renderBlock={renderBlock}
        />
      );
    }
    return items;
  }
}

function DeferredGroup({
  blocks,
  reveal,
  renderBlock,
}: {
  blocks: readonly Block[];
  reveal?: string;
  renderBlock: (block: Block) => ReactNode;
}) {
  const { scrollRef } = useConversationContext();
  const placeholder = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(false);
  const matches = (message: NativeChatMessage) => message.messageId === reveal;
  const show =
    mounted ||
    (!!reveal &&
      blocks.some((block) =>
        block.kind === "message"
          ? matches(block.message)
          : block.kind === "turn" &&
            (block.requests.some(matches) ||
              block.answers.some(matches) ||
              block.work.some(
                (item) => item.kind === "commentary" && matches(item.message)
              ))
      ));
  useLayoutEffect(() => {
    if (mounted) return;
    if (show || !placeholder.current) {
      setMounted(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) setMounted(true);
      },
      { root: scrollRef.current, rootMargin: "400px 0px" }
    );
    observer.observe(placeholder.current);
    return () => observer.disconnect();
  }, [mounted, show, scrollRef]);

  if (show) return blocks.map(renderBlock);
  return (
    <div
      aria-hidden
      className="shrink-0"
      ref={placeholder}
      style={{ height: blocks.length * 96 }}
    />
  );
}
