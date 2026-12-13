import {
  useContext,
  useEffect,
  useState,
  type ComponentProps,
  type MouseEvent,
} from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { ScrollArea } from "radix-ui";
import {
  extractTableDataFromElement,
  StreamdownContext,
  tableDataToMarkdown,
} from "streamdown";
import { ScrollBar } from "@app/ui/components/scroll-area";
import { cn } from "@app/ui/lib/utils";

export function TranscriptTable({
  node: _node,
  className,
  ...props
}: ComponentProps<"table"> & { node?: unknown }) {
  const { isAnimating } = useContext(StreamdownContext);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copyMarkdown(event: MouseEvent<HTMLButtonElement>) {
    const table = event.currentTarget
      .closest('[data-streamdown="table-wrapper"]')
      ?.querySelector("table");
    if (!table || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(
        tableDataToMarkdown(extractTableDataFromElement(table))
      );
      setCopied(true);
    } catch {
      // Keep the button available to retry if clipboard access is refused.
    }
  }

  const CopyStateIcon = copied ? CheckIcon : CopyIcon;
  return (
    <div
      data-streamdown="table-wrapper"
      className="group/transcript-table relative min-w-0 [--table-copy-offset:0.75rem]"
    >
      <div className="pointer-events-none absolute end-1 -top-(--table-copy-offset) z-10 flex items-center rounded-full border bg-background px-1 opacity-0 shadow-sm transition-opacity group-hover/transcript-table:pointer-events-auto group-hover/transcript-table:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 motion-reduce:transition-none">
        <button
          type="button"
          className="cursor-pointer rounded-full! text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          disabled={isAnimating}
          title={copied ? "Copied" : "Copy table"}
          aria-label={copied ? "Table copied" : "Copy table as Markdown"}
          onClick={copyMarkdown}
        >
          <CopyStateIcon aria-hidden="true" className="size-3.5" />
        </button>
      </div>
      <ScrollArea.Root type="scroll" className="relative min-w-0">
        <ScrollArea.Viewport
          data-transcript-table-viewport=""
          role="region"
          aria-label="Scrollable table"
          tabIndex={0}
          className="focus-visible:outline-ring focus-visible:-outline-offset-1"
        >
          <table
            {...props}
            data-streamdown="table"
            className={cn("divide-y divide-border", className)}
          />
        </ScrollArea.Viewport>
        <ScrollBar
          orientation="horizontal"
          className="border-0 bg-transparent px-0.5 py-0.5 [&_[data-slot=scroll-area-thumb]]:bg-foreground/35"
        />
      </ScrollArea.Root>
    </div>
  );
}
