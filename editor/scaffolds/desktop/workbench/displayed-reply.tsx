import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { NativeChatReadState } from "@grida/desktop-bridge";

/** A renderer handoff can replace both the chat and its DOM in one commit. */
export function useDisplayedReplyTarget(
  sessionId: string | null,
  replyId: string | null | undefined
) {
  const [drawn, setDrawn] = useState<{
    node: HTMLDivElement;
    replyId: string;
    sessionId: string;
  } | null>(null);
  const bind = useCallback(
    (node: HTMLDivElement | null) => {
      setDrawn(
        node && replyId && sessionId ? { node, replyId, sessionId } : null
      );
    },
    [replyId, sessionId]
  );
  return {
    bind,
    message:
      drawn?.sessionId === sessionId && drawn.replyId === replyId
        ? drawn.node
        : null,
  };
}

/** A catalog read receipt is tied to the reply actually drawn in this pane. */
export function DisplayedReply({
  controller,
  sessionId,
  readState,
  presented,
  pane,
  message,
  historyLoaded,
}: {
  controller: {
    acknowledgeReply(
      sessionId: string,
      replyId: string | null,
      revision: number
    ): Promise<void>;
  };
  sessionId: string;
  readState: NativeChatReadState;
  pane: RefObject<HTMLDivElement | null>;
  presented: boolean;
  message: HTMLDivElement | null | "pane";
  historyLoaded: boolean;
}) {
  const displayed = useRef(readState);
  useLayoutEffect(() => {
    displayed.current = readState;
  }, [readState]);
  useEffect(() => {
    if (!presented || !pane.current) return;
    // A turn with no text bubble and a manual mark on an empty chat use
    // the pane itself. Wait until its history is on screen.
    const target =
      message === "pane" || readState.replyId === null
        ? historyLoaded && pane.current
        : message;
    if (!target) return;
    const observedReply = readState.replyId;
    return observeDisplayedReply(target, pane.current, () => {
      const { unread, replyId, revision } = displayed.current;
      if (unread && replyId === observedReply)
        void controller.acknowledgeReply(sessionId, replyId, revision);
    });
  }, [
    controller,
    sessionId,
    readState.replyId,
    historyLoaded,
    presented,
    pane,
    message,
  ]);
  return null;
}

/** A manual unread change while the same reply stays on screen is preserved. */
function observeDisplayedReply(
  node: Element,
  pane: Element,
  onView: () => void
) {
  const doc = node.ownerDocument;
  const window = doc.defaultView;
  if (!window) return;
  let focused =
    pane.contains(doc.activeElement) && !doc.activeElement?.closest("header");
  let intersects = false;
  let seen = false;
  let active = true;
  function check() {
    const visible = active && intersects && !doc.hidden && doc.hasFocus();
    if (visible && focused && !seen) {
      seen = true;
      onView();
    } else if (!visible) {
      seen = false;
    }
  }
  function interaction(event: Event) {
    const target = event.target;
    if (!(target instanceof Element) || target === doc.body) return;
    // A picker or options menu temporarily has focus. Dismissing it with the
    // same reply still in view must preserve an explicit Mark unread.
    if (target.closest("header, [role=menu], [role=dialog], [role=listbox]")) {
      focused = false;
      return;
    }
    focused = pane.contains(target);
    if (!focused) seen = false;
    check();
  }
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      intersects = entry.isIntersecting && entry.intersectionRect.height > 0;
      check();
    }
  });
  observer.observe(node);
  doc.addEventListener("focusin", interaction);
  doc.addEventListener("pointerdown", interaction);
  doc.addEventListener("visibilitychange", check);
  window.addEventListener("focus", check);
  window.addEventListener("blur", check);
  return () => {
    active = false;
    observer.disconnect();
    doc.removeEventListener("focusin", interaction);
    doc.removeEventListener("pointerdown", interaction);
    doc.removeEventListener("visibilitychange", check);
    window.removeEventListener("focus", check);
    window.removeEventListener("blur", check);
  };
}
