import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ArrowDownIcon, ArrowUpIcon, SearchIcon, XIcon } from "lucide-react";
import { useConversationContext } from "@app/ui/ai-elements/conversation";
import type { NativeChatController } from "@/lib/agent-chat/native-chat-controller";
import type { NativeChatFindHistory } from "@/lib/agent-chat/native-chat-find-history";
import type { turn_activity } from "@/lib/agent-chat/turn-activity";
import { TranscriptFind } from "@/lib/agent-chat/transcript-find";
import { TranscriptHighlights } from "./transcript-highlights";
import type { DeferredTranscript } from "./deferred-transcript";

type Status = { count: number; label: string; retry: boolean };
const empty: Status = { count: 0, label: "", retry: false };

function resultLabel(
  status: ReturnType<NativeChatFindHistory["read"]>["status"],
  { total, position }: TranscriptFind
) {
  const counter = `${position} / ${total}`;
  if (status === "incomplete")
    return total ? counter + " · Incomplete" : "Search incomplete";
  if (status !== "complete")
    return total ? counter + " · Searching…" : "Searching earlier messages…";
  if (!total) return "No matches";
  return counter + (total === 1 ? " result" : " results");
}

/** Lifetime is the open panel. Typing never publishes into chat state. */
class FindSession {
  private readonly find = new TranscriptFind();
  private readonly highlights: TranscriptHighlights;
  private readonly unsubscribe: () => void;
  private blocks: readonly turn_activity.Block[] = [];
  private editing?: string;
  private query = "";
  private frame = 0;
  private delay = 0;
  private scanAllowed = false;
  private preparing?: Generator<void>;
  private status = empty;
  private lastHistory?: ReturnType<NativeChatFindHistory["read"]>;
  private pendingStep = 0;

  constructor(
    private readonly history: NativeChatFindHistory,
    private readonly deferred: DeferredTranscript,
    viewport: HTMLElement,
    private readonly stopScroll: () => void,
    panel: HTMLElement,
    reveal: (id?: string) => void,
    private readonly render: (status: Status) => void
  ) {
    this.highlights = new TranscriptHighlights(
      viewport,
      panel,
      this.find,
      reveal
    );
    this.unsubscribe = history.subscribe(() => {
      if (this.query && this.lastHistory !== history.read()) this.schedule();
    });
  }

  transcript(blocks: readonly turn_activity.Block[], editing?: string) {
    this.blocks = blocks;
    this.editing = editing;
    if (this.query) this.schedule();
  }

  input(text: string) {
    this.query = text.trim();
    this.pendingStep = 0;
    clearTimeout(this.delay);
    this.scanAllowed = false;
    if (this.query) {
      // Let a burst of typing settle before reading unmounted history.
      this.delay = window.setTimeout(() => {
        this.scanAllowed = true;
        this.scan();
      }, 160);
    }
    this.schedule();
  }

  private schedule() {
    if (!this.frame) this.frame = requestAnimationFrame(this.refresh);
  }

  private refresh = () => {
    this.frame = 0;
    const coverage = this.history.read();
    if (this.query) {
      // Finish a suspended slice, then check the current snapshot. History
      // or streaming text can change between frames. Unchanged pages are
      // cached, and any new Markdown still gets the same time budget.
      if (this.preparing && !this.preparing.next().done) {
        this.schedule();
        return;
      }
      this.preparing = this.find.prepare(this.blocks, coverage.pages);
      if (!this.preparing.next().done) {
        this.schedule();
        return;
      }
    }
    this.preparing = undefined;
    this.lastHistory = coverage;
    this.find.update(
      this.query,
      this.blocks,
      coverage.pages,
      this.editing,
      this.history.jump
    );
    this.highlights.update(false);
    if (this.find.total && !this.find.active)
      this.go(this.highlights.initial());
    else this.report();
    if (this.pendingStep) this.step(this.pendingStep);
    this.scan();
  };

  private scan() {
    if (this.scanAllowed && this.history.read().status === "more")
      void this.history.next();
  }

  retry() {
    void this.history.next();
  }

  move(delta: number) {
    if (this.frame) {
      cancelAnimationFrame(this.frame);
      this.refresh();
    }
    this.step(delta);
  }

  private step(delta: number) {
    const { position, total } = this.find;
    this.pendingStep = 0;
    if (!total) return;
    const index = position - 1 + delta;
    const { status } = this.history.read();
    // At the edge, a pending older page can change the next occurrence.
    // Wait for it before wrapping around the conversation.
    if (
      this.preparing ||
      ((status === "more" || status === "loading") &&
        (index < 0 || index >= total))
    ) {
      this.pendingStep = delta;
      return;
    }
    this.go(index);
  }

  private go(index: number) {
    this.find.select(index);
    const hit = this.find.active;
    if (hit) {
      this.stopScroll();
      if (this.find.needsPage(hit.id))
        this.history.reveal(hit.id, this.deferred.prepend);
      this.highlights.update(true);
    }
    this.report();
  }

  private report() {
    const count = this.find.total;
    const retry = !!this.query && this.history.canRetry;
    const label = this.query
      ? resultLabel(this.history.read().status, this.find)
      : "";
    if (
      this.status.label !== label ||
      this.status.retry !== retry ||
      this.status.count !== count
    ) {
      this.status = { label, count, retry };
      this.render(this.status);
    }
  }

  dispose() {
    clearTimeout(this.delay);
    cancelAnimationFrame(this.frame);
    this.unsubscribe();
    this.highlights.dispose();
    this.history.dispose();
  }
}

export function NativeChatFind({
  earlierAnchor,
  deferred,
  input,
  pane,
  controller,
  blocks,
  editing,
  onReveal,
  onClose,
}: {
  earlierAnchor: RefObject<number | null>;
  deferred: DeferredTranscript;
  input: RefObject<HTMLInputElement | null>;
  pane: HTMLElement;
  controller: Pick<NativeChatController, "createFindHistory">;
  blocks: readonly turn_activity.Block[];
  editing?: string;
  onReveal: (id?: string) => void;
  onClose: () => void;
}) {
  const { scrollRef, stopScroll, scrollToBottom, state } =
    useConversationContext();
  const panel = useRef<HTMLElement>(null);
  const session = useRef<FindSession | null>(null);
  const [status, setStatus] = useState(empty);
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (!panel.current || !viewport) return;
    let resume = false;
    const search = new FindSession(
      controller.createFindHistory(),
      deferred,
      viewport,
      () => {
        earlierAnchor.current = null;
        resume ||= state.isAtBottom;
        stopScroll();
      },
      panel.current,
      onReveal,
      setStatus
    );
    session.current = search;
    input.current?.focus({ preventScroll: true });
    return () => {
      session.current = null;
      search.dispose();
      if (
        resume &&
        viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 2
      )
        void scrollToBottom("instant");
    };
  }, [
    controller,
    earlierAnchor,
    deferred,
    scrollRef,
    stopScroll,
    scrollToBottom,
    state,
    input,
    onReveal,
  ]);
  useLayoutEffect(() => {
    session.current?.transcript(blocks, editing);
  }, [blocks, editing]);

  const action =
    "inline-flex size-7 shrink-0 items-center justify-center rounded-lg hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40";
  return createPortal(
    <header
      role="search"
      aria-label="Find in chat"
      ref={panel}
      className="absolute top-2 right-3 z-10 w-[min(340px,calc(100%-1.5rem))] rounded-[20px] border bg-muted text-sm text-foreground shadow-lg"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.stopPropagation();
          event.preventDefault();
          onClose();
        } else if (event.key === "Enter" && event.target === input.current) {
          event.stopPropagation();
          event.preventDefault();
          session.current?.move(event.shiftKey ? -1 : 1);
        }
      }}
    >
      <div className="flex h-11 items-center gap-2 pr-2.5 pl-4">
        <SearchIcon className="size-3.5 shrink-0" aria-hidden />
        <input
          ref={input}
          aria-label="Find in chat"
          placeholder="Find in chat"
          autoComplete="off"
          spellCheck={false}
          className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
          onChange={(event) =>
            session.current?.input(event.currentTarget.value)
          }
        />
        <span className="h-4 border-l" />
        <button
          type="button"
          className={action}
          onClick={onClose}
          aria-label="Close find"
          title="Close (Esc)"
        >
          <XIcon className="size-3.5" />
        </button>
      </div>
      <div className="flex h-9 items-center border-t pr-4 pl-2.5 text-muted-foreground">
        <button
          type="button"
          className={action}
          disabled={!status.count}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => session.current?.move(-1)}
          aria-label="Previous match"
          title="Previous match (Shift+Enter)"
        >
          <ArrowUpIcon className="size-4" />
        </button>
        <button
          type="button"
          className={action}
          disabled={!status.count}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => session.current?.move(1)}
          aria-label="Next match"
          title="Next match (Enter)"
        >
          <ArrowDownIcon className="size-4" />
        </button>
        <span
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="ml-auto truncate tabular-nums"
        >
          {status.label}
        </span>
        {status.retry && (
          <button
            type="button"
            className="ml-2 underline"
            onClick={() => {
              input.current?.focus({ preventScroll: true });
              session.current?.retry();
            }}
          >
            Retry
          </button>
        )}
      </div>
    </header>,
    pane
  );
}
