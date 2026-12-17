import { useId, useState } from "react";
import {
  Archive,
  ChevronRight,
  Clock,
  MessageCircle,
  SquarePen,
  Trash2,
} from "lucide-react";
import { Shimmer } from "@app/ui/ai-elements/shimmer";
import { ChatOperations } from "@/lib/agent-chat/chat-operations";
import type { NativeChatReferences } from "@/lib/agent-chat/native-chat-references";
import { ChatReference } from "./native-chat-reference";

const icons = {
  archive: Archive,
  clock: Clock,
  message: MessageCircle,
  create: SquarePen,
  delete: Trash2,
};

function TargetName({
  target,
  references,
}: {
  target: ChatOperations.Target;
  references?: NativeChatReferences;
}) {
  return target.reference ? (
    <ChatReference
      reference={target.reference}
      references={references}
      fallback={target.name}
    />
  ) : (
    <bdi className="min-w-0 truncate" title={target.name}>
      {target.name}
    </bdi>
  );
}

/** Disclosure and navigation are separate controls. Reading activity never takes focus. */
export function NativeChatOperation({
  call,
  references,
}: {
  call: ChatOperations.Call;
  references?: NativeChatReferences;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { title, summary, rows, target, message, details, icon } =
    ChatOperations.describe(call);
  const Icon = icons[icon];
  const expandable = !!(
    rows.length ||
    details.length ||
    message ||
    target?.id ||
    target?.workspace
  );
  const caption = (
    <>
      <Icon aria-hidden className="size-4 shrink-0" />
      {call.outcome === "running" ? (
        <Shimmer as="span" className="motion-reduce:animate-none">
          {title}
        </Shimmer>
      ) : (
        <span>{title}</span>
      )}
      {summary && <span className="text-foreground/80">{summary}</span>}
    </>
  );
  return (
    <div
      data-chat-operation={call.callId}
      className="min-w-0 text-xs text-muted-foreground"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pl-6">
        {expandable ? (
          <button
            type="button"
            className="-ml-6 flex min-w-0 max-w-[calc(100%+1.5rem)] shrink-0 cursor-pointer items-center gap-2 text-left wrap-anywhere transition-colors hover:text-foreground"
            aria-expanded={open}
            aria-controls={open ? id : undefined}
            onClick={() => setOpen(!open)}
          >
            {caption}
            <ChevronRight
              aria-hidden
              className={
                "size-3 shrink-0 transition-transform motion-reduce:transition-none" +
                (open ? " rotate-90" : "")
              }
            />
          </button>
        ) : (
          <div className="-ml-6 flex min-w-0 max-w-full flex-wrap items-center gap-2">
            {caption}
          </div>
        )}
        {target && <TargetName target={target} references={references} />}
      </div>
      {expandable && open && (
        <div
          id={id}
          className="mt-2 ml-2 space-y-2 border-l pl-4 wrap-anywhere"
        >
          {target && (
            <p className="space-y-1">
              {target.workspace && (
                <bdi className="block">{target.workspace}</bdi>
              )}
              {target.id && <bdi className="block">{target.id}</bdi>}
            </p>
          )}
          {message && (
            <blockquote
              className="whitespace-pre-wrap text-foreground"
              dir="auto"
            >
              {message}
            </blockquote>
          )}
          {rows.length > 0 && (
            <ul className="space-y-3">
              {rows.map((item, index) => (
                <li
                  key={JSON.stringify([item.workspace, item.id, index])}
                  className="min-w-0 space-y-1"
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <TargetName target={item} references={references} />
                    {item.status && (
                      <span className="shrink-0">{item.status}</span>
                    )}
                  </div>
                  {item.workspace && (
                    <bdi className="block">{item.workspace}</bdi>
                  )}
                  {item.answer && (
                    <blockquote
                      className="whitespace-pre-wrap text-foreground"
                      dir="auto"
                    >
                      {item.answer}
                    </blockquote>
                  )}
                  {item.shortened && <p>Shortened</p>}
                </li>
              ))}
            </ul>
          )}
          {details.map((detail, index) => (
            <p key={index} dir="auto">
              {detail}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
