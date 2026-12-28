import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useConversationContext } from "@app/ui/ai-elements/conversation";
import { NativeChatOutline } from "@/lib/agent-chat/native-chat-outline";
import type {
  NativeChatController,
  NativeChatView,
} from "@/lib/agent-chat/native-chat-controller";
import { ConversationNavigator } from "./conversation-navigator";

type Entries = ReturnType<NativeChatOutline["entries"]>;

/** Keep scroll events out of the chat render path. Reindex the mounted
 * anchors on layout changes, then binary search their actual positions. */
export class ReadingPosition {
  private frame = 0;
  private dirty = true;
  private nodes: HTMLElement[] = [];
  private readonly keys: Set<string>;
  private readonly observer: ResizeObserver;
  private readonly mutation: MutationObserver;

  constructor(
    private readonly viewport: HTMLElement,
    content: HTMLElement,
    entries: Entries,
    private readonly following: () => boolean,
    private readonly onChange: (key?: string) => void
  ) {
    this.keys = new Set(entries.map((entry) => entry.key));
    this.observer = new ResizeObserver(this.schedule);
    this.observer.observe(viewport);
    this.observer.observe(content);
    this.mutation = new MutationObserver(() => {
      this.dirty = true;
      this.schedule();
    });
    // Direct children include groups mounted on demand after a Find jump.
    this.mutation.observe(content, { childList: true });
    viewport.addEventListener("scroll", this.schedule, { passive: true });
    this.schedule();
  }

  private schedule = () => {
    if (!this.frame) this.frame = requestAnimationFrame(this.measure);
  };

  private measure = () => {
    this.frame = 0;
    const root = this.viewport;
    if (this.dirty) {
      this.dirty = false;
      this.nodes = Array.from(
        root.querySelectorAll<HTMLElement>("[data-transcript-request]")
      ).filter((node) => this.keys.has(node.dataset.transcriptRequest!));
    }
    const top =
      root.getBoundingClientRect().top + Math.min(root.clientHeight / 4, 96);
    let lo = 0;
    let hi = this.nodes.length;
    if (
      this.following() ||
      root.scrollTop + root.clientHeight >= root.scrollHeight - 2
    )
      lo = hi;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.nodes[mid].getBoundingClientRect().top <= top) lo = mid + 1;
      else hi = mid;
    }
    this.onChange(this.nodes[Math.max(0, lo - 1)]?.dataset.transcriptRequest);
  };

  dispose() {
    this.viewport.removeEventListener("scroll", this.schedule);
    this.mutation.disconnect();
    this.observer.disconnect();
    cancelAnimationFrame(this.frame);
  }
}

type NavigatorProps = {
  controller: NativeChatController;
  state: NativeChatView;
  earlierAnchor: RefObject<number | null>;
  reveal?: string;
  onReveal: (key?: string) => void;
};

/** The transcript owns its measure. Only borrow the unused left gutter
 * once it fits the 2rem hit target plus half a rem of clearance. */
export function NativeConversationNavigator(props: NavigatorProps) {
  const { scrollRef, contentRef } = useConversationContext();
  const [fits, setFits] = useState(false);
  const source = props.controller.outlineSource;
  // Resizing a split pane can repeatedly cross the threshold. Keep the
  // current view's completed index without any observers in the narrow pane.
  const outline = useMemo(
    () => new NativeChatOutline(),
    [
      props.controller,
      props.state.scope,
      props.state.selected,
      source?.view,
      source?.attachmentId,
    ]
  );
  useLayoutEffect(() => {
    const root = scrollRef.current;
    const content = contentRef.current;
    if (!root || !content) return;
    const observer = new ResizeObserver(() => {
      const rem = parseFloat(
        getComputedStyle(content.ownerDocument.documentElement).fontSize
      );
      setFits(parseFloat(getComputedStyle(content).paddingLeft) >= rem * 2.5);
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [scrollRef, contentRef]);
  return fits ? <NavigatorContent {...props} outline={outline} /> : null;
}

function NavigatorContent({
  controller,
  state,
  earlierAnchor,
  reveal,
  onReveal,
  outline,
}: NavigatorProps & { outline: NativeChatOutline }) {
  const {
    scrollRef,
    contentRef,
    stopScroll,
    state: scroll,
  } = useConversationContext();
  const source = controller.outlineSource;
  const view = source?.view;
  const [revision, redraw] = useState(0);
  const [retry, reload] = useState(0);
  const [activeKey, setActive] = useState<string>();
  const [pending, setPending] = useState<string>();
  const [failed, setFailed] = useState(false);
  const request = useRef<object | null>(null);
  const last = state.observation?.snapshot.latest;
  useEffect(() => {
    if (view === undefined) return;
    let current = true;
    void outline
      .load(
        (before) => controller.readOutline(view, before),
        () => current,
        () => redraw((n) => n + 1),
        JSON.stringify([source?.before, last?.turnId, last?.status, retry])
      )
      .catch(() => {
        // Keep navigation of loaded turns available during connection recovery.
        if (current) setFailed(true);
      });
    return () => {
      current = false;
    };
  }, [
    controller,
    outline,
    view,
    source?.before,
    last?.turnId,
    last?.status,
    retry,
  ]);

  const entries = useMemo(
    () => outline.entries(state.messages),
    [state.messages, outline, revision]
  );
  useLayoutEffect(() => {
    if (entries.length < 2 || !scrollRef.current || !contentRef.current) return;
    const position = new ReadingPosition(
      scrollRef.current,
      contentRef.current,
      entries,
      () => scroll.isNearBottom,
      setActive
    );
    return () => position.dispose();
  }, [entries, scrollRef, contentRef, scroll]);

  useLayoutEffect(() => {
    setPending(undefined);
    setFailed(false);
    return () => {
      request.current = null;
    };
  }, [outline]);

  async function jump(key: string) {
    const entry = entries.find((item) => item.key === key);
    if (!entry) return;
    const token = {};
    request.current = token;
    const current = () => request.current === token;
    setFailed(false);
    setPending(key);
    try {
      if (!state.messages.some((message) => message.messageId === key)) {
        if (
          !entry.anchor ||
          view === undefined ||
          !(await controller.jumpToRequest(view, key, entry.anchor, current))
        ) {
          if (current()) setFailed(true);
          return;
        }
      }
      if (!current()) return;
      earlierAnchor.current = null;
      stopScroll();
      onReveal(key);
    } catch {
      if (current()) setFailed(true);
    } finally {
      if (current()) setPending(undefined);
    }
  }

  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root || !reveal) return;
    const target = root.querySelector<HTMLElement>(
      `[data-transcript-request="${CSS.escape(reveal)}"]`
    );
    if (target) {
      stopScroll();
      root.scrollTop +=
        target.getBoundingClientRect().top -
        root.getBoundingClientRect().top -
        24;
      setActive(reveal);
    } else setFailed(true);
    onReveal();
  }, [scrollRef, reveal, stopScroll, onReveal]);

  return (
    <>
      <ConversationNavigator
        entries={entries}
        activeKey={activeKey}
        pendingKey={pending ?? reveal}
        onNavigate={jump}
      />
      {failed && (
        <div
          role="status"
          className="absolute bottom-3 left-3 z-10 rounded-lg border bg-popover p-2 text-xs text-popover-foreground shadow-sm"
        >
          Couldn’t load conversation history.{" "}
          <button
            type="button"
            className="underline"
            onClick={() => {
              setFailed(false);
              reload((n) => n + 1);
            }}
          >
            Refresh
          </button>
        </div>
      )}
    </>
  );
}

/** Fill the skipped section as the reader scrolls forward from a jump.
 * Never chase the end while the reader is looking at the latest answer. */
export function NativeNewerMessages({
  controller,
  gap,
}: {
  controller: NativeChatController;
  gap: NonNullable<NativeChatView["newerMessages"]>;
}) {
  const { scrollRef } = useConversationContext();
  const marker = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = scrollRef.current;
    if (gap.loading || gap.failed || !root || !marker.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (
          entry?.isIntersecting &&
          entry.boundingClientRect.top >= root.getBoundingClientRect().top
        )
          void controller.loadNewerMessages();
      },
      { root, rootMargin: "0px 0px 400px 0px" }
    );
    observer.observe(marker.current);
    return () => observer.disconnect();
  }, [gap, controller, scrollRef]);
  return (
    <div
      ref={marker}
      className="flex min-h-6 items-center justify-center text-xs text-muted-foreground"
    >
      {gap.loading ? (
        <span role="status">Loading newer messages…</span>
      ) : (
        <button
          type="button"
          className="underline underline-offset-2"
          onClick={() => void controller.loadNewerMessages()}
        >
          {gap.failed
            ? "Couldn’t load newer messages. Try again"
            : "Load newer messages"}
        </button>
      )}
    </div>
  );
}
