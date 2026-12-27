import { describe, expect, it } from "vitest";
import { ReelStory } from "./reel-story";

describe("ReelStory", () => {
  it("lays the shots end to end across the reel", () => {
    const { SHOTS, FRAMES } = ReelStory;
    expect(SHOTS[0].from).toBe(0);
    expect(SHOTS.at(-1)?.to).toBe(FRAMES);
    expect(SHOTS.slice(1).map((shot) => shot.from)).toEqual(
      SHOTS.slice(0, -1).map((shot) => shot.to)
    );
  });

  it("finds the shot under the playhead, cuts included", () => {
    expect(ReelStory.shotAt(0)).toBe(0);
    expect(ReelStory.shotAt(119.9)).toBe(0);
    expect(ReelStory.shotAt(120)).toBe(1);
    expect(ReelStory.shotAt(99999)).toBe(ReelStory.SHOTS.length - 1);
    // The whale's jump, from its first frame.
    expect(ReelStory.SHOTS[ReelStory.shotAt(ReelStory.START)]).toMatchObject({
      film: "Crosswind",
      from: ReelStory.START,
    });
  });

  it("covers the stage at first and rests on the preview at the end", () => {
    const stage = { width: 1280, height: 800 };
    const preview = { x: 300, y: 180, width: 800, height: 450 };
    const start = ReelStory.camera(stage, preview, 0);
    expect(preview.width * start.scale).toBeCloseTo((800 * 16) / 9);
    expect(start.x + preview.x * start.scale).toBeLessThanOrEqual(0);
    expect(start.y + preview.y * start.scale).toBeCloseTo(0);
    const end = ReelStory.camera(stage, preview, 1);
    expect(end.scale).toBeCloseTo(1);
    expect(end.x).toBeCloseTo(0);
    expect(end.y).toBeCloseTo(0);
  });

  describe("on a tall screen", () => {
    const stage = { width: 390, height: 844 };
    const preview = { x: 16, y: 230, width: 358, height: 201.375 };
    const picture = (pull: number) => {
      const { x, y, scale } = ReelStory.camera(stage, preview, pull);
      return {
        left: x + preview.x * scale,
        top: y + preview.y * scale,
        width: preview.width * scale,
        height: preview.height * scale,
      };
    };

    it("fills the screen at first, and shows the whole picture at rest", () => {
      const { top, height } = picture(0);
      expect(top).toBeCloseTo(0);
      expect(height).toBeCloseTo(stage.height);
      expect(picture(1).left).toBeCloseTo(preview.x);
      expect(picture(1).width).toBeCloseTo(preview.width);
    });

    it("brings the subject to the middle", () => {
      const { left, width } = picture(0);
      const pan = ReelStory.pan(stage, picture(0), 0.7);
      expect(left + pan + 0.7 * width).toBeCloseTo(stage.width / 2);
    });

    it("never uncovers an edge, and stops sliding once everything fits", () => {
      for (let pull = 0; pull <= 1; pull += 0.05)
        for (const focus of [0, 0.3, 1]) {
          const { left, width } = picture(pull);
          const pan = ReelStory.pan(stage, picture(pull), focus);
          const covers = left <= 0 && left + width >= stage.width;
          const slid = left + pan;
          expect(pan === 0 || (covers && slid <= 0.001)).toBe(true);
          expect(pan === 0 || slid + width >= stage.width - 0.001).toBe(true);
        }
      expect(ReelStory.pan(stage, picture(1), 0)).toBe(0);
    });
  });

  it("shows only the film at the start and the whole editor by the hold", () => {
    expect(ReelStory.at(0)).toMatchObject({ title: 1, chrome: 0, pull: 0 });
    expect(ReelStory.at(0.8)).toMatchObject({ title: 0, chrome: 1, pull: 1 });
  });

  it("only rests at whole zooms with reduced motion", () => {
    for (let p = 0; p <= 1; p += 0.05)
      expect([0, 1]).toContain(ReelStory.settled(p).pull);
  });

  it("formats the playhead like the editor", () => {
    expect(ReelStory.timecode(0)).toBe("00:00:000");
    expect(ReelStory.timecode(36)).toBe("00:01:500");
    expect(ReelStory.timecode(1500)).toBe("01:02:500");
  });
});
