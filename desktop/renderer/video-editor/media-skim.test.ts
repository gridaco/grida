import { describe, expect, it } from "vitest";
import { MediaSkim } from "./media-skim";

describe("MediaSkim", () => {
  it("projects the same frame and head position for hover and an explicit target", () => {
    expect(MediaSkim.sample(60, 120, 48)).toEqual({ frame: 24, offset: 48 });
    expect(MediaSkim.sample(60, 120, -5)).toEqual({ frame: 0, offset: 0 });
    expect(MediaSkim.sample(60, 120, 125)).toEqual({
      frame: 59,
      offset: 119,
    });
    expect(MediaSkim.sample(1, 120, 48)).toBeUndefined();
    expect(MediaSkim.sample(60, 0, 48)).toBeUndefined();
  });

  it("retargets within a held tile and discards stale picture requests", () => {
    const skim = new MediaSkim<string>();
    skim.aim("clip", 3, false);
    const hover = skim.next(false)!;
    skim.aim("clip", 7, false);
    expect(hover.settle(false)).toBe(true);
    expect(skim.next(true)).toBeUndefined();

    const pending = skim.next(false)!;
    skim.aim("clip", 10, true);
    expect(pending.settle(true)).toBe(false);
    const first = skim.next(true)!;
    expect(first.frame).toBe(10);

    skim.aim("clip", 19, true);
    expect(first.settle(true)).toBe(false);
    const latest = skim.next(true)!;
    expect(latest.frame).toBe(19);
    expect(latest.settle(true)).toBe(true);
    expect(skim.next(true)).toBeUndefined();
  });

  it("holds the displayed frame when a hover resolves during a comment and retries when released", () => {
    const skim = new MediaSkim<string>();
    skim.aim("clip", 3, false);
    const hover = skim.next(false)!;
    expect(hover.settle(true)).toBe(false);
    expect(skim.next(true)).toBeUndefined();

    const resumed = skim.next(false)!;
    expect(resumed.frame).toBe(3);
    expect(resumed.settle(false)).toBe(true);
  });

  it("uses a pending hover frame if the comment explicitly targets that frame", () => {
    const skim = new MediaSkim<string>();
    skim.aim("clip", 3, false);
    const hover = skim.next(false)!;

    skim.aim("clip", 3, true);
    expect(hover.settle(true)).toBe(true);
    expect(skim.next(true)).toBeUndefined();
  });

  it("invalidates the old tile when retargeting or clearing the skim", () => {
    const skim = new MediaSkim<string>();
    skim.aim("clip-a", 6, true);
    const first = skim.next(true)!;

    skim.aim("clip-b", 6, true);
    const second = skim.next(true)!;
    expect(first.settle(true)).toBe(false);
    expect(second.tile).toBe("clip-b");

    skim.clear();
    expect(skim.next(true)).toBeUndefined();
    skim.aim("clip-b", 6, true);
    expect(second.settle(true)).toBe(false);
    expect(skim.next(true)?.settle(true)).toBe(true);
  });
});
