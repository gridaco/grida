import { expect, test, vi } from "vitest";
import {
  VideoContextDismissal,
  type VideoContextRetarget,
} from "./context-dismissal";
import { SkimHold } from "./skim-hold";

function editor() {
  const backdrop = Object.assign(new EventTarget(), { hidden: false });
  const timeline = new EventTarget();
  const seek = vi.fn<(event: Event) => void>();
  timeline.addEventListener("pointerdown", seek);
  const lifetime = new AbortController();
  const skim = new SkimHold();
  const retargetSkim = vi.fn<
    (target: EventTarget, at: VideoContextRetarget["at"]) => void
  >(() => expect(skim.held).toBe(true));
  const dismissal = new VideoContextDismissal(
    backdrop,
    skim,
    lifetime.signal,
    () => timeline,
    retargetSkim
  );
  const pointer = (type: string, clientX = 0, clientY = 0) => {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      clientX,
      clientY,
    });
    (backdrop.hidden ? timeline : backdrop).dispatchEvent(event);
    return event;
  };
  return {
    backdrop,
    dismissal,
    lifetime,
    pointer,
    retargetSkim,
    seek,
    skim,
    timeline,
  };
}

function comment(close: () => void, readText = () => "") {
  return { kind: "comment" as const, dismiss: close, close, readText };
}

test("a press holds the skim before it owns outside clicks", () => {
  const { backdrop, dismissal, pointer, skim } = editor();
  const shown = vi.fn<() => void>(() => releaseShown());
  const releaseShown = dismissal.open(comment(shown));
  const unshown = vi.fn<() => void>();
  const lease = dismissal.begin(comment(unshown));

  pointer("click");
  expect(shown).toHaveBeenCalledOnce();
  expect(unshown).not.toHaveBeenCalled();
  expect(backdrop.hidden).toBe(true);
  expect(skim.held).toBe(true);

  lease.release();
  lease.show();
  expect(backdrop.hidden).toBe(true);
  expect(skim.held).toBe(false);
});

test("the first outside click dismisses the context and the second reaches the timeline", () => {
  const { backdrop, dismissal, pointer, seek, skim } = editor();
  const close = vi.fn<() => void>(() => release());
  const release = dismissal.open(comment(close));

  expect(pointer("pointerdown").defaultPrevented).toBe(true);
  expect(backdrop.hidden).toBe(false);
  expect(skim.held).toBe(true);
  pointer("pointerup");
  expect(close).not.toHaveBeenCalled();
  expect(pointer("click").defaultPrevented).toBe(true);
  expect(close).toHaveBeenCalledOnce();
  expect(seek).not.toHaveBeenCalled();
  expect(backdrop.hidden).toBe(true);
  expect(skim.held).toBe(false);

  pointer("pointerdown");
  pointer("pointerup");
  pointer("click");
  expect(seek).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

test("closing a superseded context keeps the current backdrop and skim hold until teardown", () => {
  const { backdrop, dismissal, lifetime, pointer, skim } = editor();
  const closePrevious = vi.fn<() => void>();
  const releasePrevious = dismissal.open(comment(closePrevious));
  const closeCurrent = vi.fn<() => void>();
  dismissal.open(comment(closeCurrent));
  releasePrevious();
  expect(dismissal.owns(backdrop)).toBe(true);
  expect(backdrop.hidden).toBe(false);
  expect(skim.held).toBe(true);

  lifetime.abort();
  expect(backdrop.hidden).toBe(true);
  expect(skim.held).toBe(false);
  pointer("click");
  expect(closePrevious).not.toHaveBeenCalled();
  expect(closeCurrent).not.toHaveBeenCalled();
});

test("a repeated right-click routes the underlying target and carries the draft across surfaces", () => {
  const { backdrop, dismissal, pointer, retargetSkim, seek, skim, timeline } =
    editor();
  const closeMedia = vi.fn<() => void>(() => releaseMedia());
  const releaseMedia = dismissal.open({
    ...comment(closeMedia, () => "Keep this draft"),
    kind: "media",
  });
  const skimTransitions: boolean[] = [];
  skim.subscribe(() => skimTransitions.push(skim.held));
  const show = vi.fn<(text: string) => () => void>((text) =>
    dismissal.open(
      comment(
        () => {},
        () => text
      )
    )
  );
  dismissal.onRetarget((intent) => {
    expect(intent.target).toBe(timeline);
    expect(intent.at).toEqual([42, 60]);
    return intent.moveTo("comment", show);
  });

  expect(pointer("contextmenu", 42, 60).defaultPrevented).toBe(true);
  expect(show).toHaveBeenCalledExactlyOnceWith("Keep this draft");
  expect(retargetSkim).toHaveBeenCalledExactlyOnceWith(timeline, [42, 60]);
  expect(closeMedia).toHaveBeenCalledOnce();
  expect(skimTransitions).toEqual([]);
  expect(backdrop.hidden).toBe(false);
  expect(seek).not.toHaveBeenCalled();
});

test("a newer right-click supersedes pending capture and dismissal invalidates the remaining intent", () => {
  const { dismissal, pointer, backdrop, retargetSkim } = editor();
  const release = dismissal.open(comment(() => release()));
  const pending: VideoContextRetarget[] = [];
  dismissal.onRetarget((intent) => {
    if (intent.input !== "contextmenu") return false;
    pending.push(intent);
    return true;
  });
  pointer("contextmenu", 30, 10);
  pointer("contextmenu", 40, 20);

  const show = vi.fn<(text: string) => void>();
  expect(pending[0]?.moveTo("comment", show)).toBe(false);
  expect(backdrop.hidden).toBe(false);
  pointer("click");
  expect(pending[1]?.moveTo("media", show)).toBe(false);
  expect(show).not.toHaveBeenCalled();
  expect(retargetSkim).not.toHaveBeenCalled();
});

test("moving within the same composer keeps its draft open at the new target", () => {
  const { dismissal, pointer, backdrop } = editor();
  const closeOriginal = vi.fn<() => void>();
  const releaseOriginal = dismissal.open(comment(closeOriginal, () => "Draft"));
  const closeMoved = vi.fn<() => void>();
  let commentToolActive = true;
  const show = vi.fn<(text: string) => void>((text) => {
    const releaseMoved = dismissal.open(
      comment(
        () => {
          closeMoved();
          releaseMoved();
        },
        () => text
      )
    );
    releaseOriginal();
  });
  dismissal.onRetarget(
    (intent) =>
      (intent.input === "contextmenu" || commentToolActive) &&
      intent.moveTo("comment", show)
  );

  pointer("click", 30, 10);
  expect(show).toHaveBeenCalledExactlyOnceWith("Draft");
  expect(closeOriginal).not.toHaveBeenCalled();
  expect(backdrop.hidden).toBe(false);
  commentToolActive = false;
  pointer("click");
  expect(closeMoved).toHaveBeenCalledOnce();
  expect(backdrop.hidden).toBe(true);
});
