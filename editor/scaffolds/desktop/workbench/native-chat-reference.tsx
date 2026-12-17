import { useEffect, useState } from "react";
import { MessageCircleIcon } from "lucide-react";
import { GridaMarkInset } from "@grida/react-icons/logos";
import type {
  NativeChatDelivery,
  NativeChatReference,
} from "@grida/desktop-bridge";
import type { NativeChatReferences } from "@/lib/agent-chat/native-chat-references";
import type {
  NativeChatController,
  NativeChatSideChat,
} from "@/lib/agent-chat/native-chat-controller";

const linkStyle =
  "cursor-pointer text-blue-600 hover:underline focus-visible:underline dark:text-blue-400";
const rowLinkStyle = "min-w-0 truncate " + linkStyle;

/** A displayed title never selects a chat. The host checks the identity again on click. */
export function ChatReference({
  reference,
  references,
  fallback,
  inline = false,
}: {
  reference: NativeChatReference;
  references?: NativeChatReferences;
  fallback: string;
  inline?: boolean;
}) {
  const { workspace, owner, session } = reference;
  return (
    <VerifiedChatLink
      key={JSON.stringify([workspace, owner, session])}
      reference={reference}
      references={references}
      fallback={fallback}
      inline={inline}
    />
  );
}

function VerifiedChatLink({
  reference: { workspace, owner, session },
  references,
  fallback,
  inline,
}: {
  reference: NativeChatReference;
  references?: NativeChatReferences;
  fallback: string;
  inline: boolean;
}) {
  const [resolved, setResolved] = useState<{
    by: NativeChatReferences;
    title: string | null;
  }>();
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!references) return;
    let current = true;
    void references.resolve({ workspace, owner, session }).then((target) => {
      if (current)
        setResolved(target ? { by: references, ...target } : undefined);
    });
    return () => {
      current = false;
    };
  }, [references, workspace, owner, session]);
  if (failed)
    return (
      <span role="status" className="wrap-anywhere">
        Chat unavailable
      </span>
    );
  if (!resolved || !references || references !== resolved.by)
    return <bdi className="min-w-0 truncate">{fallback}</bdi>;
  const label = resolved.title?.trim() || fallback;
  return (
    <button
      type="button"
      className={
        inline ? "inline max-w-full align-baseline " + linkStyle : rowLinkStyle
      }
      title={label + "\n" + workspace + "\n" + session}
      disabled={opening}
      onClick={async () => {
        setOpening(true);
        const opened = await references.open({ workspace, owner, session });
        setOpening(false);
        if (!opened) setFailed(true);
      }}
    >
      {inline && (
        <MessageCircleIcon
          aria-hidden
          size="1em"
          className="me-1 inline align-[-0.15em]"
        />
      )}
      <bdi>{label}</bdi>
    </button>
  );
}

// Cross-window focus and sender identity (see test/desktop-agent-chat-received-navigation.md).
export function NativeMessageSender({
  delivery,
  controller,
  sides,
}: {
  delivery: NativeChatDelivery;
  controller: Pick<NativeChatController, "references" | "showSideChat">;
  sides: readonly NativeChatSideChat[];
}) {
  // A temporary source can only be one of this parent's live attachments.
  // Never fall back to a saved chat or create a new side if that one closes.
  const side = delivery.temporary
    ? sides.find(({ chat }) => chat.read().selected === delivery.session)
    : undefined;
  return (
    <div className="flex min-w-0 max-w-full items-center gap-1 self-end text-xs text-muted-foreground">
      <GridaMarkInset aria-hidden className="size-3.5 shrink-0" />
      <span className="shrink-0">Sent by Grida from</span>{" "}
      {delivery.temporary ? (
        side ? (
          <button
            type="button"
            className={rowLinkStyle}
            onClick={() => void controller.showSideChat(delivery.session)}
          >
            <bdi>{side.chat.sideChatTitle()}</bdi>
          </button>
        ) : (
          <span>a closed side chat</span>
        )
      ) : (
        <ChatReference
          reference={delivery}
          references={controller.references}
          fallback="another chat"
        />
      )}
    </div>
  );
}
