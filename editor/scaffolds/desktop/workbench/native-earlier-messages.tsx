"use client";

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { useConversationContext } from "@app/ui/ai-elements/conversation";

/** How far above the top edge the next page starts loading. */
const PRELOAD_MARGIN_PX = 400;

/**
 * The top of a transcript with older pages. Scrolling near it loads the next
 * page, which is prepended without moving what the reader is looking at.
 * See test/desktop-agent-chat-transcript-history.md.
 */
export function NativeEarlierMessages({
  anchor,
  canLoad,
  loading,
  error,
  count,
  onLoad,
}: {
  /** Distance from the bottom when loading started. A Find jump cancels it. */
  anchor: RefObject<number | null>;
  canLoad: boolean;
  loading: boolean;
  error: string | null;
  /** Loaded message count; a change after a load restores the scroll. */
  count: number;
  onLoad: () => void;
}) {
  const { scrollRef, state } = useConversationContext();
  const sentinel = useRef<HTMLDivElement>(null);
  const load = useRef(onLoad);
  load.current = onLoad;

  useEffect(() => {
    const root = scrollRef.current;
    const target = sentinel.current;
    if (!root || !target || !canLoad || loading || error) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        // On mount the sentinel can intersect before the initial follow
        // reaches the latest message. That isn't a request for older history.
        if (
          state.isAtBottom &&
          (state.lastScrollTop === undefined ||
            state.animation ||
            state.resizeDifference) &&
          root.scrollHeight - root.clientHeight >
            PRELOAD_MARGIN_PX + target.offsetHeight
        )
          return;
        anchor.current = root.scrollHeight - root.scrollTop;
        load.current();
      },
      { root, rootMargin: `${PRELOAD_MARGIN_PX}px 0px 0px 0px` }
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [scrollRef, state, canLoad, loading, error, anchor]);

  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root || anchor.current === null || loading) return;
    root.scrollTop = root.scrollHeight - anchor.current;
    anchor.current = null;
  }, [scrollRef, count, loading, anchor]);

  if (!canLoad && !error) return null;
  return (
    <div
      ref={sentinel}
      className="text-muted-foreground flex min-h-6 items-center justify-center text-xs"
    >
      {error ? (
        <span role="status">
          {error}{" "}
          <button
            type="button"
            className="underline underline-offset-2"
            onClick={() => {
              const root = scrollRef.current;
              if (root) anchor.current = root.scrollHeight - root.scrollTop;
              onLoad();
            }}
          >
            Try again
          </button>
        </span>
      ) : loading ? (
        <span role="status">Loading earlier messages…</span>
      ) : null}
    </div>
  );
}
