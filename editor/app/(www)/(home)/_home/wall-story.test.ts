import { describe, expect, it } from "vitest";
import { WallStory } from "./wall-story";

const wide = { width: 1440, height: 900 };
const tall = { width: 375, height: 812 };

describe("WallStory", () => {
  it("starts on the frame alone", () => {
    const beat = WallStory.at(0);
    expect(beat.spread).toBe(0);
    const { x, y, span } = WallStory.camera(beat, wide);
    expect(x).toBeCloseTo(0);
    expect(y).toBeCloseTo(0);
    // The frame covers the stage.
    expect(span).toBeLessThanOrEqual(1600);
    expect((span * wide.height) / wide.width).toBeLessThanOrEqual(900);
  });

  it("steps back once, and stays there", () => {
    for (const stage of [wide, tall]) {
      const end = WallStory.camera(WallStory.at(1), stage);
      expect(WallStory.at(0.65).spread).toBe(1);
      expect(WallStory.camera(WallStory.at(0.65), stage)).toEqual(end);
      let last = 0;
      for (let i = 0; i <= 100; i++) {
        const { span } = WallStory.camera(WallStory.at(i / 100), stage);
        expect(span).toBeGreaterThanOrEqual(last);
        last = span;
      }
    }
  });

  it("puts every piece away behind the frame", () => {
    for (const distance of [0, 3000, 9000]) {
      expect(WallStory.out(0, distance)).toBe(0);
      expect(WallStory.out(1, distance)).toBe(1);
    }
  });

  it("bends the score around the frame, then lays it flat", () => {
    const bent = (x: number) => WallStory.along(x, 2490, 0.6);
    expect(bent(0).y).toBeGreaterThan(bent(3000).y);
    expect(bent(3000).y).toBeCloseTo(bent(-3000).y);
    expect(bent(3000).dy).toBeLessThan(0);
    expect(WallStory.along(3000, 2490, 1)).toMatchObject({
      x: 3000,
      y: 2490,
      dy: 0,
      stretch: 1,
    });
  });

  it("moves without a jump, on any screen", () => {
    for (const stage of [wide, tall]) {
      let last = WallStory.camera(WallStory.at(0), stage);
      for (let i = 1; i <= 2000; i++) {
        const next = WallStory.camera(WallStory.at(i / 2000), stage);
        const moved = Math.hypot(next.x - last.x, next.y - last.y);
        expect(moved / last.span).toBeLessThan(0.05);
        expect(Math.abs(Math.log(next.span / last.span))).toBeLessThan(0.05);
        last = next;
      }
    }
  });

  it("keeps the score moving in place, without jumps or clipping", () => {
    for (let bar = 0; bar < 700; bar += 7) {
      const heard = Array.from({ length: 300 }, (_, i) =>
        WallStory.heard(1, bar, i / 60)
      );
      const steps = heard.slice(1).map((v, i) => Math.abs(v - heard[i]));
      expect(Math.min(...heard)).toBeGreaterThanOrEqual(0);
      expect(Math.max(...heard)).toBeLessThanOrEqual(1);
      expect(Math.max(...steps)).toBeLessThan(0.1);
      expect(Math.max(...heard) - Math.min(...heard)).toBeGreaterThan(0.3);
    }
  });
});
