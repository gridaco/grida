import { ChatListSwipe } from "./chat-list-swipe";

const PROGRESS = "--chat-list-opening-progress";

export function bindChatListOpening(
  surface: HTMLDivElement,
  canOpen: () => boolean,
  preview: () => void,
  finish: (opened: boolean) => void
) {
  const listeners = new AbortController();
  const { signal } = listeners;
  const rtl = surface.matches(":dir(rtl)");
  const direction = rtl ? -1 : 1;
  let swipe = new ChatListSwipe(rtl ? "rtl" : "ltr");
  let width = 0;
  let openingWheelAt: number | undefined;
  let previewing = false;

  function resetScroll() {
    // The inline end is the closed position. The viewport stays pinned as the
    // browser scrolls back toward the inline start during an opening swipe.
    surface.scrollLeft = direction * width;
  }

  function complete(opened: boolean) {
    previewing = false;
    swipe = new ChatListSwipe(rtl ? "rtl" : "ltr");
    delete surface.dataset.swipeOpeningSettling;
    resetScroll();
    finish(opened);
  }

  function measure() {
    const range = surface.scrollWidth - surface.clientWidth;
    if (range === width) return;
    width = range;
    openingWheelAt = undefined;
    if (previewing) complete(false);
    else {
      swipe = new ChatListSwipe(rtl ? "rtl" : "ltr");
      resetScroll();
    }
  }

  surface.dataset.swipeEnabled = "";
  measure();
  const resize = new ResizeObserver(measure);
  resize.observe(surface);

  // TODO: Verify hold, reversal, and momentum on a physical Mac trackpad.
  // WheelEvent and scrollend do not expose finger lift or reliable momentum
  // phases. Use native trackpad phases if that distinction proves necessary.
  // See test/desktop-agent-chat-composer-intents.md.
  surface.addEventListener(
    "wheel",
    (event) => {
      if (previewing) return;
      openingWheelAt =
        canOpen() &&
        !event.ctrlKey &&
        -direction * event.deltaX > Math.abs(event.deltaY)
          ? event.timeStamp
          : undefined;
    },
    { passive: true, signal }
  );

  surface.addEventListener(
    "scroll",
    (event) => {
      if (
        !canOpen() ||
        width === 0 ||
        surface.hasAttribute("data-swipe-opening-settling")
      )
        return;
      // A wheel over a nested scroller may never reach this scroll surface.
      if (
        !previewing &&
        (openingWheelAt === undefined || event.timeStamp - openingWheelAt > 100)
      )
        return;
      swipe.scrollTo(
        direction * width - surface.scrollLeft,
        width,
        event.timeStamp
      );
      const { progress } = swipe.state;
      surface.style.setProperty(PROGRESS, String(progress));
      if (progress > 0 && !previewing) {
        previewing = true;
        preview();
      }
    },
    { signal }
  );

  surface.addEventListener(
    "scrollend",
    (event) => {
      openingWheelAt = undefined;
      resetScroll();
      if (!previewing || surface.hasAttribute("data-swipe-opening-settling"))
        return;

      swipe.endScroll(event.timeStamp);

      const state = swipe.state;
      if (state.phase !== "settling" || !canOpen()) {
        complete(false);
        return;
      }
      surface.style.setProperty(PROGRESS, String(state.from));
      getComputedStyle(surface).getPropertyValue(PROGRESS);
      surface.style.setProperty(
        "--chat-list-settle-duration",
        `${state.duration}ms`
      );
      surface.style.setProperty("--chat-list-settle-curve", state.easing);
      surface.dataset.swipeOpeningSettling = "";
      surface.style.setProperty(PROGRESS, String(state.progress));
      const transition = surface
        .getAnimations()
        .find(
          (animation) =>
            animation instanceof CSSTransition &&
            animation.transitionProperty === PROGRESS
        );
      const settle = () => {
        if (signal.aborted || swipe.state !== state) return;
        const opened = swipe.finishSettling(state);
        complete(opened && canOpen());
      };
      if (transition) void transition.finished.then(settle, settle);
      else settle();
    },
    { signal }
  );

  return () => {
    listeners.abort();
    resize.disconnect();
    if (previewing) finish(false);
    delete surface.dataset.swipeEnabled;
    delete surface.dataset.swipeOpeningSettling;
    surface.style.removeProperty(PROGRESS);
    surface.style.removeProperty("--chat-list-settle-duration");
    surface.style.removeProperty("--chat-list-settle-curve");
  };
}
