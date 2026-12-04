import { describe, expect, it } from "vitest";
import { ChatListSwipe } from "./chat-list-swipe";

describe("ChatListSwipe", () => {
  it.each([60, 320])(
    "settles at halfway after a hold on a %i px drawer",
    (width) => {
      const settle = (distance: number) => {
        const swipe = new ChatListSwipe("ltr");
        swipe.scrollTo(1, width, 0);
        swipe.scrollTo(distance, width, 20);
        swipe.endScroll(200);
        return swipe.state;
      };

      expect(settle(width / 2 - 1)).toMatchObject({
        phase: "settling",
        target: "restore",
      });
      expect(settle(width / 2)).toMatchObject({
        phase: "settling",
        target: "commit",
      });
    }
  );

  it("can hold fully offscreen and reverse during the same scroll", () => {
    const swipe = new ChatListSwipe("ltr");
    swipe.scrollTo(200, 200, 10);
    expect(swipe.state).toEqual({ phase: "ready", progress: 1 });
    swipe.scrollTo(40, 200, 2010);
    expect(swipe.state.progress).toBe(0.2);
    swipe.endScroll(2020);
    expect(swipe.state).toMatchObject({ phase: "settling", target: "restore" });
  });

  it("lets inertia finish dismissal once", () => {
    const swipe = new ChatListSwipe("ltr");
    swipe.scrollTo(150, 200, 10);
    swipe.endScroll(20);
    const settle = swipe.state;
    if (settle.phase !== "settling") throw Error("Expected settle");
    swipe.scrollTo(10, 200, 21);
    expect(swipe.state).toBe(settle);
    expect(swipe.finishSettling(settle)).toBe(true);
    swipe.endScroll(22);
    expect(swipe.finishSettling(settle)).toBe(false);
    expect(swipe.state.phase).toBe("committed");
    expect(swipe.interruptCommit(1, 200, 30)).toBeNull();
  });

  it.each(["ltr", "rtl"] as const)(
    "catches a dismissal mid-motion in %s",
    (dir) => {
      const swipe = new ChatListSwipe(dir);
      const sign = dir === "ltr" ? 1 : -1;
      swipe.scrollTo(sign * 100, 200, 10);
      swipe.momentum(20);
      const closing = swipe.state;
      if (closing.phase !== "settling") throw Error("Expected settle");
      swipe.scrollTo(sign * 110, 200, 25);
      expect(swipe.state).toBe(closing);
      expect(swipe.interruptCommit(0.7, 200, 40)).toBe(sign * 140);
      expect(swipe.state.progress).toBe(0.7);
      expect(swipe.finishSettling(closing)).toBe(false);
      swipe.scrollTo(sign * 120, 200, 50);
      swipe.endScroll(52);
      expect(swipe.state).toMatchObject({
        phase: "settling",
        target: "restore",
      });
    }
  );

  it.each([
    { pull: 8, target: "restore" },
    { pull: 4, target: "restore" },
    { pull: 1, target: "commit" },
  ])(
    "settles a nearly closed drawer to $target after a $pull px reverse swipe",
    ({ pull, target }) => {
      const swipe = new ChatListSwipe("ltr");
      swipe.scrollTo(180, 320, 0);
      swipe.endScroll(10);
      swipe.interruptCommit(0.95, 320, 40);
      swipe.scrollTo(304 - pull, 320, 80);
      swipe.endScroll(88);
      expect(swipe.state).toMatchObject({ phase: "settling", target });
    }
  );

  it.each([
    { last: 64, target: "restore" },
    { last: 130, target: "commit" },
  ])(
    "settles to $target when pointer samples share a timestamp",
    ({ last, target }) => {
      const swipe = new ChatListSwipe("ltr");
      swipe.beginPointer(1, 200, 0, 0, 256);
      swipe.movePointer(1, 120, 0, 20);
      swipe.endPointer(1, 200 - last, 0, 20);
      expect(swipe.state).toMatchObject({ phase: "settling", target });
    }
  );

  it("ignores inertia through the end of a restore and accepts the next swipe", () => {
    const swipe = new ChatListSwipe("ltr");
    swipe.scrollTo(30, 200, 0);
    swipe.momentum(10);
    const restore = swipe.state;
    if (restore.phase !== "settling") throw Error("Expected settle");
    expect(swipe.finishSettling(restore)).toBe(false);
    swipe.scrollTo(120, 200, 200);
    expect(swipe.state.progress).toBe(0);
    swipe.endScroll(240);
    swipe.scrollTo(50, 200, 250);
    expect(swipe.state.progress).toBe(0.25);
  });

  it("ignores a scroll started during restore through its final sample", () => {
    const swipe = new ChatListSwipe("ltr");
    swipe.scrollTo(25, 200, 0);
    swipe.endScroll(10);
    const restore = swipe.state;
    if (restore.phase !== "settling") throw Error("Expected settle");
    swipe.scrollTo(10, 200, 11);
    swipe.finishSettling(restore);
    swipe.scrollTo(120, 200, 200);
    expect(swipe.state.progress).toBe(0);
    swipe.endScroll(210);
  });

  it("keeps a tap clickable and suppresses a drag's release click", () => {
    const swipe = new ChatListSwipe("ltr");
    expect(swipe.beginPointer(1, 200, 20, 0, 200)).toBe(true);
    swipe.endPointer(1, 197, 20, 10);
    expect(swipe.consumePointerClick()).toBe(false);

    swipe.beginPointer(2, 200, 20, 20, 200);
    swipe.movePointer(2, 160, 20, 120);
    swipe.movePointer(2, 150, 80, 130);
    expect(swipe.state.progress).toBe(0.25);
    swipe.endPointer(2, 98, 90, 220);
    expect(swipe.state).toMatchObject({ phase: "settling", target: "commit" });
    expect(swipe.consumePointerClick()).toBe(true);
    expect(swipe.consumePointerClick()).toBe(false);
  });

  it("does not turn a vertical pointer drag into a swipe", () => {
    const swipe = new ChatListSwipe("ltr");
    swipe.beginPointer(1, 200, 20, 0, 200);
    swipe.movePointer(1, 198, 40, 120);
    swipe.endPointer(1, 90, 40, 220);
    expect(swipe.state).toEqual({ phase: "ready", progress: 0 });
    expect(swipe.consumePointerClick()).toBe(true);
  });

  it("restores on pointer cancellation and ignores mismatched or stale releases", () => {
    const swipe = new ChatListSwipe("ltr");
    swipe.beginPointer(1, 200, 20, 0, 200);
    swipe.movePointer(1, 90, 20, 120);
    swipe.endPointer(2, 80, 20, 220);
    expect(swipe.state).toEqual({ phase: "ready", progress: 0.55 });
    swipe.cancelPointer(1);
    const restore = swipe.state;
    swipe.endPointer(1, 80, 20, 220);
    expect(swipe.state).toBe(restore);
    expect(restore).toMatchObject({ phase: "settling", target: "restore" });
    expect(swipe.beginPointer(2, 200, 20, 230, 200)).toBe(false);
    expect(swipe.consumePointerClick()).toBe(true);
  });

  it("keeps pointer and wheel input from taking over one another's gesture", () => {
    const swipe = new ChatListSwipe("ltr");
    swipe.scrollTo(35, 200, 0);
    expect(swipe.beginPointer(1, 200, 20, 10, 200)).toBe(false);
    swipe.scrollTo(0, 200, 15);
    swipe.endScroll(20);
    expect(swipe.beginPointer(2, 200, 20, 25, 200)).toBe(true);
    swipe.movePointer(2, 160, 20, 120);
    swipe.scrollTo(100, 200, 125);
    expect(swipe.state.progress).toBe(0.2);
    swipe.endPointer(2, 160, 20, 220);
    swipe.endScroll(225);
    expect(swipe.state).toMatchObject({ phase: "settling", target: "restore" });
  });

  it("swipes toward inline start in RTL and can dismiss a narrow drawer", () => {
    const wheel = new ChatListSwipe("rtl");
    wheel.scrollTo(-60, 60, 0);
    expect(wheel.state.progress).toBe(1);
    wheel.endScroll(10);
    expect(wheel.state).toMatchObject({ phase: "settling", target: "commit" });

    const pointer = new ChatListSwipe("rtl");
    pointer.beginPointer(1, 100, 20, 0, 200);
    pointer.movePointer(1, 140, 20, 120);
    expect(pointer.state.progress).toBe(0.2);
  });

  it("uses release velocity for both destination and the spring's initial slope", () => {
    function released(position: number, lift: number) {
      const swipe = new ChatListSwipe("ltr");
      swipe.scrollTo(1, 200, 0);
      swipe.scrollTo(position, 200, 20);
      swipe.endScroll(lift);
      if (swipe.state.phase !== "settling") throw Error("Expected settle");
      return swipe.state;
    }
    expect(released(40, 20).target).toBe("commit");
    expect(released(40, 200).target).toBe("restore");
    const flick = released(110, 20);
    const hold = released(110, 200);
    expect(flick.target).toBe(hold.target);
    expect(flick.from).toBe(hold.from);
    expect(flick.duration).toBe(hold.duration);
    const stops = (curve: string) => curve.slice(7, -1).split(",").map(Number);
    const fast = stops(flick.easing),
      slow = stops(hold.easing);
    expect(fast[0]).toBe(0);
    expect(slow[0]).toBe(0);
    expect(fast[1]).toBeGreaterThan(slow[1]);
    expect(fast.at(-1)).toBe(1);
    expect(slow.at(-1)).toBe(1);
  });
});
