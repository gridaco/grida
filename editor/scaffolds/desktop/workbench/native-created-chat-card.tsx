import { useEffect, useRef, useState } from "react";
import { MessageCircleIcon } from "lucide-react";
import type { NativeChatReferenceMetadata } from "@grida/desktop-bridge";
import type {
  NativeChatReferences,
  ObserveChatCatalog,
} from "@/lib/agent-chat/native-chat-references";
import { observeResponseCard } from "@/lib/agent-chat/response-card-visibility";
import type { ResponseCards } from "@/lib/agent-chat/response-cards";

const statusLabel = {
  archived: "Archived",
  idle: "Idle",
  interrupted: "Interrupted",
  needsAnswer: "Needs an answer",
  needsApproval: "Needs approval",
  paused: "Paused",
  running: "Working",
} satisfies Record<NonNullable<NativeChatReferenceMetadata["status"]>, string>;

export function NativeCreatedChatCard({
  card,
  references,
  observeCatalog,
}: {
  card: ResponseCards.CreatedChat;
  references: NativeChatReferences;
  observeCatalog: ObserveChatCatalog;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [target, setTarget] = useState<Pick<
    NativeChatReferenceMetadata,
    "title" | "status"
  > | null>();
  const [opening, setOpening] = useState(false);
  const { workspace, owner, session } = card.reference;

  useEffect(() => {
    if (!button.current) return;
    return observeResponseCard(button.current, () =>
      references.observe(
        { workspace, owner, session },
        observeCatalog,
        setTarget
      )
    );
  }, [workspace, owner, session, references, observeCatalog]);

  const title = target?.title || card.title;
  const status =
    target === null
      ? "Chat unavailable"
      : target?.status && statusLabel[target.status];
  return (
    <button
      type="button"
      ref={button}
      disabled={!target || opening}
      className="flex w-full min-w-0 items-center gap-3 rounded-lg border bg-card px-4 py-3 text-left text-card-foreground transition-colors focus-visible:ring-2 focus-visible:ring-ring enabled:cursor-pointer enabled:hover:bg-accent/40"
      onClick={async () => {
        setOpening(true);
        if (!(await references.open(card.reference))) setTarget(null);
        setOpening(false);
      }}
    >
      <MessageCircleIcon
        className="size-5 shrink-0 text-muted-foreground"
        aria-hidden
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <bdi className="truncate text-sm font-medium">{title}</bdi>
        {status && (
          <span className="truncate text-xs text-muted-foreground">
            {status}
          </span>
        )}
      </span>
    </button>
  );
}
