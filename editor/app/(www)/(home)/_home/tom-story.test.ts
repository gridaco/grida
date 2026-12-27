import { describe, expect, it } from "vitest";
import { TomStory } from "./tom-story";

describe("TomStory", () => {
  it("starts with the leap, ends on the finished shot and starts over", () => {
    expect(TomStory.play(0)).toMatchObject({ land: 0, film: false });
    expect(TomStory.play(TomStory.FILM - 0.05).film).toBe(false);
    expect(TomStory.play(TomStory.FILM)).toMatchObject({ set: 1, film: true });
    expect(TomStory.play(TomStory.LOOP - 0.1).film).toBe(true);
    expect(TomStory.play(TomStory.LOOP)).toEqual(TomStory.play(0));
  });

  it("speeds up gently from the jump into the finished shot", () => {
    const { ENTER, TOUCH, FILM, SPEED } = TomStory;
    const speed = (at: number) =>
      ((TomStory.play(at + 0.05).run - TomStory.play(at).run) *
        (TOUCH - ENTER)) /
      0.05 /
      24;
    expect(speed(13.5)).toBeCloseTo(0.3, 2);
    expect(speed(15.2)).toBeCloseTo(0.3, 2);
    expect(speed(FILM - 0.06)).toBeGreaterThan(0.45);
    expect(speed(FILM - 0.06)).toBeLessThanOrEqual(SPEED);
  });

  it("finishes each move before the next one needs the drawing", () => {
    const beats = Array.from({ length: 201 }, (_, i) => TomStory.at(i / 200));
    const during = (key: "turn" | "apart" | "gather" | "set") =>
      beats.filter((beat) => beat[key] > 0);
    expect(during("turn").every(({ land }) => land === 1)).toBe(true);
    expect(
      during("apart").every(({ turn, wide }) => turn === 1 && wide === 0)
    ).toBe(true);
    expect(during("gather").every(({ apart }) => apart === 0)).toBe(true);
    // Past the top of the jump, on the way down.
    expect(during("set").every(({ run }) => run > 14 / 22)).toBe(true);
    expect(beats.filter(({ film }) => film).every(({ set }) => set === 1)).toBe(
      true
    );
  });

  it("starts every step at its own beat, and rests inside it", () => {
    for (const { id, from, still } of TomStory.PHASES) {
      expect(TomStory.play(from + 0.01).phase).toBe(id);
      expect(TomStory.play(still).phase).toBe(id);
    }
    expect(TomStory.play(5).wide).toBe(1);
    expect(TomStory.play(10.4).apart).toBe(1);
  });

  it("never lays the heading over the full sheet or the city", () => {
    const beats = Array.from({ length: 201 }, (_, i) => TomStory.at(i / 200));
    const busy = beats.filter(({ wide, set }) => wide > 0.1 || set > 0);
    expect(Math.max(...busy.map(({ title }) => title))).toBeCloseTo(0);
    expect(TomStory.at(0.145).title).toBe(1);
    expect(TomStory.at(0.5).title).toBe(1);
  });

  it("puts every view on the sheet once, with Tom's own drawing first", () => {
    const wide = TomStory.sheet(false);
    expect(wide[0]).toEqual({ standing: false, bearing: 0, x: 0, y: 0 });
    for (const standing of [true, false])
      expect(
        wide
          .filter((cell) => cell.standing === standing)
          .map(({ bearing }) => bearing)
          .sort()
      ).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    const tall = TomStory.sheet(true);
    expect(tall).toHaveLength(8);
    expect(new Set(tall.map(({ bearing }) => bearing)).size).toBe(4);
  });

  it("turns all the way around and comes back to the same drawing", () => {
    expect(TomStory.turned(0, 0, 36)).toBe(0);
    expect(TomStory.turned(0.5, 0, 36)).toBe(18);
    expect(TomStory.turned(1, 0, 36)).toBe(0);
    expect(TomStory.turned(0.9, 7, 36)).toBeLessThan(36);
  });

  it("fills a wide screen and keeps his run inside a tall one", () => {
    expect(TomStory.picture(1600, 900)).toEqual({
      x: 0,
      y: 0,
      width: 1600,
      height: 900,
    });
    const tall = TomStory.picture(375, 812);
    // He lands at 62% of the picture, and ends with his nose at 28%
    // and his heels at 6%.
    expect(tall.x + tall.width * 0.06).toBeGreaterThan(0);
    expect(tall.x + tall.width * 0.62).toBeLessThan(375);
  });
});
