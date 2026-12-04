import { Spinner } from "@app/ui/components/spinner";
import { cn } from "@app/ui/lib/utils";
import type { ChatActivity } from "@/lib/agent-chat/native-chat-activity";

export function ChatActivityIndicators({
  running,
  inputNeeded,
  appearance = "solid",
}: ChatActivity & { appearance?: "solid" | "tinted" }) {
  return (
    <>
      {running && <Spinner aria-label="Running" className="size-3.5" />}
      {inputNeeded && (
        <span
          className={cn(
            "inline-flex w-fit shrink-0 items-center rounded-full border border-transparent px-2 py-0.5 text-[10px] whitespace-nowrap",
            appearance === "tinted"
              ? "bg-foreground/8 text-foreground"
              : "bg-secondary font-medium text-secondary-foreground"
          )}
        >
          Input needed
        </span>
      )}
    </>
  );
}
