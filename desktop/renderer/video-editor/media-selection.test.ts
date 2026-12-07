import { describe, expect, it } from "vitest";
import { MediaSelection } from "./media-selection";

const viewport = { left: 0, top: 0, right: 100, bottom: 100 };
const card = { left: 20, top: 20, right: 60, bottom: 60 };
const point = (clientX: number, clientY: number) => ({ clientX, clientY });

describe("Media marquee", () => {
  it.each([
    ["right", point(0, 35), point(90, 35)],
    ["left", point(90, 35), point(0, 35)],
    ["down", point(45, 0), point(45, 90)],
    ["up", point(45, 90), point(45, 0)],
  ])("selects a crossed card during a straight drag %s", (_, start, end) => {
    expect(MediaSelection.passedMarqueeThreshold(start, end)).toBe(true);
    const box = MediaSelection.marqueeBounds(start, end, viewport, 0);
    expect(MediaSelection.marqueeIntersects(box, card)).toBe(true);
  });

  it.each([
    [point(0, 19), point(90, 19)],
    [point(19, 0), point(19, 90)],
  ])(
    "leaves nearby cards unselected when a straight drag misses them",
    (start, end) => {
      const box = MediaSelection.marqueeBounds(start, end, viewport, 0);
      expect(MediaSelection.marqueeIntersects(box, card)).toBe(false);
    }
  );

  it("treats a press and small movement as a click", () => {
    expect(
      MediaSelection.passedMarqueeThreshold(point(0, 35), point(0, 35))
    ).toBe(false);
    expect(
      MediaSelection.passedMarqueeThreshold(point(0, 35), point(3, 35))
    ).toBe(false);
  });

  it("keeps the starting point attached to the scrolled content", () => {
    const box = MediaSelection.marqueeBounds(
      point(25, 50),
      point(110, 120),
      viewport,
      60
    );
    expect(box).toEqual({ left: 25, top: -10, right: 100, bottom: 100 });
  });

  it("commits the marquee selection and restores it if the next marquee is canceled", () => {
    const selection = new MediaSelection();
    selection.replace(["clip.mp4"]);
    selection.beginMarquee();
    selection.updateMarquee(["B-Roll", "score.wav"]);
    selection.endMarquee(true);
    expect([...selection.paths]).toEqual(["B-Roll", "score.wav"]);

    selection.beginMarquee();
    selection.updateMarquee(["other.mp4"]);
    selection.endMarquee(false);
    expect([...selection.paths]).toEqual(["B-Roll", "score.wav"]);
  });

  it("adds Shift marquee hits and removes them when the marquee shrinks", () => {
    const selection = new MediaSelection();
    selection.replace(["B-Roll"]);
    selection.beginMarquee();
    selection.updateMarquee(["clip.mp4", "score.wav"], { shiftKey: true });
    expect([...selection.paths]).toEqual(["B-Roll", "clip.mp4", "score.wav"]);

    selection.updateMarquee(["score.wav"], { shiftKey: true });
    expect([...selection.paths]).toEqual(["B-Roll", "score.wav"]);
  });

  it("toggles Command marquee hits against the selection at drag start", () => {
    const selection = new MediaSelection();
    selection.replace(["B-Roll", "clip.mp4"]);
    selection.beginMarquee();
    for (let frame = 0; frame < 2; frame++) {
      selection.updateMarquee(["clip.mp4", "score.wav"], { metaKey: true });
      expect([...selection.paths]).toEqual(["B-Roll", "score.wav"]);
    }

    selection.updateMarquee(["score.wav"], { metaKey: true });
    expect([...selection.paths]).toEqual(["B-Roll", "clip.mp4", "score.wav"]);
    selection.updateMarquee(["score.wav"]);
    expect([...selection.paths]).toEqual(["score.wav"]);
    selection.endMarquee(false);
    expect([...selection.paths]).toEqual(["B-Roll", "clip.mp4"]);
  });
});

describe("Media modifier selection", () => {
  const order = ["A-Roll", "B-Roll", "clip.mp4", "score.wav"];

  it("toggles individual cards with Command and replaces the group with a plain click", () => {
    const selection = new MediaSelection();
    selection.select("A-Roll", order);
    selection.select("score.wav", order, { metaKey: true });
    expect([...selection.paths]).toEqual(["A-Roll", "score.wav"]);

    selection.select("A-Roll", order, { metaKey: true });
    expect([...selection.paths]).toEqual(["score.wav"]);
    selection.select("clip.mp4", order);
    expect([...selection.paths]).toEqual(["clip.mp4"]);
  });

  it("keeps the Shift range anchor when the range shrinks or reverses", () => {
    const selection = new MediaSelection();
    selection.select("B-Roll", order);
    selection.select("score.wav", order, { shiftKey: true });
    expect([...selection.paths]).toEqual(["B-Roll", "clip.mp4", "score.wav"]);

    selection.retain(order);
    selection.select("clip.mp4", order, { shiftKey: true });
    expect([...selection.paths]).toEqual(["B-Roll", "clip.mp4"]);
    selection.select("A-Roll", order, { shiftKey: true });
    expect([...selection.paths]).toEqual(["A-Roll", "B-Roll"]);
  });

  it("adds a Command-Shift range without replacing earlier picks", () => {
    const selection = new MediaSelection();
    selection.select("A-Roll", order);
    selection.select("clip.mp4", order, { metaKey: true });
    selection.select("score.wav", order, { shiftKey: true, metaKey: true });
    expect([...selection.paths]).toEqual(["A-Roll", "clip.mp4", "score.wav"]);
  });

  it("clears the range anchor even after Command deselects the last card", () => {
    const selection = new MediaSelection();
    selection.select("A-Roll", order);
    selection.select("A-Roll", order, { metaKey: true });
    expect(selection.paths.size).toBe(0);

    selection.clear();
    selection.select("score.wav", order, { shiftKey: true });
    expect([...selection.paths]).toEqual(["score.wav"]);
  });
});

describe("Media context selection", () => {
  it("keeps the whole group when opening actions on a selected item", () => {
    const selection = new MediaSelection();
    selection.replace(["B-Roll", "score.wav"]);

    expect(selection.selectForContext("score.wav")).toBe(false);
    expect([...selection.paths]).toEqual(["B-Roll", "score.wav"]);
  });

  it("selects only the clicked item when it is outside the group", () => {
    const selection = new MediaSelection();
    selection.replace(["B-Roll", "score.wav"]);

    expect(selection.selectForContext("other.mp4")).toBe(true);
    expect([...selection.paths]).toEqual(["other.mp4"]);
  });
});
