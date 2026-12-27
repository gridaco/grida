import { describe, expect, it } from "vitest";
import { ReelFocus } from "./reel-focus";
import { ReelStory } from "./reel-story";

describe("ReelFocus", () => {
  it("changes at a cut at once, not a little before", () => {
    // From the end of the roulette wheel to the boy with the ball.
    expect(ReelFocus.at(761)).toBeGreaterThan(0.6);
    expect(ReelFocus.at(762)).toBeCloseTo(0.36);
  });

  it("stays inside the picture and moves calmly within a take", () => {
    let fast = 0;
    for (let frame = 1; frame < ReelStory.FRAMES; frame++) {
      const place = ReelFocus.at(frame);
      expect(place).toBeGreaterThan(0.13);
      expect(place).toBeLessThan(0.87);
      if (Math.abs(place - ReelFocus.at(frame - 1)) > 0.03) fast++;
    }
    // What is left are the cuts.
    expect(fast).toBeLessThan(30);
  });
});
