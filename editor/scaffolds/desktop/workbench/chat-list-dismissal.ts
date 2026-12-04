import { ChatListSwipe } from "./chat-list-swipe";

const PROGRESS = "--chat-list-swipe-progress";

export function bindChatListDismissal(
  dialog: HTMLDivElement,
  panel: HTMLDivElement,
  backdrop: HTMLButtonElement,
  gutter: HTMLDivElement,
  dismiss: (source: "gesture" | "click") => void
) {
  const listeners = new AbortController();
  const { signal } = listeners;
  const rtl = dialog.matches(":dir(rtl)");
  const swipe = new ChatListSwipe(rtl ? "rtl" : "ltr");
  let rendered = swipe.state;
  let transition: CSSTransition | undefined;
  let catchOffset: number | undefined;
  let dismissFrame: number | undefined;

  function render() {
    const state = swipe.state;
    if (rendered === state || dialog.dataset.state !== "open") return;
    rendered = state;
    if (state.phase === "ready") delete dialog.dataset.swipeSettling;
    if (state.phase === "settling") {
      // Commit the final direct-manipulation frame before starting the transition.
      dialog.style.setProperty(PROGRESS, String(state.from));
      getComputedStyle(dialog).getPropertyValue(PROGRESS);
      dialog.style.setProperty(
        "--chat-list-settle-duration",
        `${state.duration}ms`
      );
      dialog.style.setProperty("--chat-list-settle-curve", state.easing);
      dialog.dataset.swipeSettling =
        state.target === "commit" ? "dismiss" : "restore";
      // A pointer dismissal also needs scroll range for the next wheel gesture.
      if (state.target === "commit" && dialog.scrollLeft === 0)
        dialog.scrollLeft = (rtl ? -1 : 1) * panel.offsetWidth * state.from;
    }
    dialog.style.setProperty(PROGRESS, String(state.progress));
    if (state.phase !== "settling") return;

    transition = dialog
      .getAnimations()
      .find(
        (animation): animation is CSSTransition =>
          animation instanceof CSSTransition &&
          animation.transitionProperty === PROGRESS
      );
    const finish = () => {
      if (signal.aborted) return;
      const shouldDismiss = swipe.finishSettling(state);
      render();
      if (!shouldDismiss) return;
      // Keep the backdrop mounted through a captured pointer's release and click.
      dismissFrame = window.requestAnimationFrame(() => {
        if (dialog.dataset.state === "open") dismiss("gesture");
      });
    };
    if (transition) void transition.finished.then(finish, finish);
    else finish();
  }

  dialog.addEventListener(
    "wheel",
    (event) => {
      if (event.ctrlKey || Math.abs(event.deltaX) <= Math.abs(event.deltaY))
        return;
      if ("momentum" in event && event.momentum === true) {
        swipe.momentum(event.timeStamp);
      } else if (
        dialog.dataset.swipeSettling === "dismiss" &&
        event.deltaX * dialog.scrollLeft < 0
      ) {
        const progress = Number(
          getComputedStyle(dialog).getPropertyValue(PROGRESS)
        );
        const offset = swipe.interruptCommit(
          progress,
          panel.offsetWidth,
          event.timeStamp
        );
        if (offset !== null) {
          transition?.cancel();
          dialog.scrollLeft = offset;
          catchOffset = dialog.scrollLeft;
        }
      }
      render();
    },
    // Rebase scrollLeft before Chromium applies the first delta of the new swipe.
    { passive: false, signal }
  );
  dialog.addEventListener(
    "scroll",
    (event) => {
      if (dialog.scrollLeft === catchOffset) return;
      catchOffset = undefined;
      swipe.scrollTo(dialog.scrollLeft, panel.offsetWidth, event.timeStamp);
      render();
    },
    { signal }
  );
  dialog.addEventListener(
    "scrollend",
    (event) => {
      // Setting scrollLeft to catch the animation can emit its own scrollend
      // before Chromium delivers the reverse gesture's first scroll.
      if (dialog.scrollLeft === catchOffset) return;
      swipe.endScroll(event.timeStamp);
      // Each swipe starts at the inline edge. The sticky viewport stays in place
      // while the model animates the panel back or finishes dismissing it.
      if (
        !(swipe.state.phase === "settling" && swipe.state.target === "commit")
      )
        dialog.scrollLeft = 0;
      render();
    },
    { signal }
  );

  dialog.addEventListener(
    "pointerdown",
    (event) => {
      const target = event.target;
      if (
        !(target instanceof HTMLElement) ||
        (target !== backdrop && target !== gutter) ||
        dialog.dataset.state !== "open" ||
        !event.isPrimary ||
        event.button !== 0
      )
        return;
      if (
        swipe.beginPointer(
          event.pointerId,
          event.clientX,
          event.clientY,
          event.timeStamp,
          panel.offsetWidth
        )
      ) {
        target.setPointerCapture(event.pointerId);
      }
      render();
    },
    { signal }
  );
  dialog.addEventListener(
    "pointermove",
    (event) => {
      swipe.movePointer(
        event.pointerId,
        event.clientX,
        event.clientY,
        event.timeStamp
      );
      render();
    },
    { signal }
  );
  dialog.addEventListener(
    "pointerup",
    (event) => {
      swipe.endPointer(
        event.pointerId,
        event.clientX,
        event.clientY,
        event.timeStamp
      );
      render();
    },
    { signal }
  );
  const cancelPointer = (event: PointerEvent) => {
    swipe.cancelPointer(event.pointerId);
    render();
  };
  dialog.addEventListener("pointercancel", cancelPointer, { signal });
  dialog.addEventListener("lostpointercapture", cancelPointer, { signal });
  dialog.addEventListener(
    "click",
    (event) => {
      if (
        event.defaultPrevented ||
        (event.target !== backdrop && event.target !== gutter) ||
        (event.detail > 0 && swipe.consumePointerClick())
      )
        return;
      dismiss("click");
    },
    { signal }
  );

  return () => {
    listeners.abort();
    if (dismissFrame !== undefined) window.cancelAnimationFrame(dismissFrame);
  };
}
