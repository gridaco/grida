import { ease, span } from "./tom-story";

/**
 * One frame of a film, and the wall of work behind it. The wall is measured
 * from the middle of that frame, which is 1600 by 900. Owns no DOM.
 */
export class WallStory {
  static readonly FRAME: WallStory.Rect = {
    x: -800,
    y: -450,
    width: 1600,
    height: 900,
  };

  /** The board, on a wide screen and on a tall one. */
  private static readonly WALL: { wide: WallStory.Rect; tall: WallStory.Rect } =
    {
      wide: { x: -4200, y: -2640, width: 8400, height: 5040 },
      // The outer columns run off the sides.
      tall: { x: -2100, y: -3960, width: 4200, height: 7640 },
    };

  /** The frame, then one long step back, then time to look. */
  static at(progress: number): WallStory.Beat {
    return {
      travel: ease(span(progress, 0.05, 0.6)),
      // Everything comes out from behind the frame.
      spread: span(progress, 0.05, 0.62),
    };
  }

  /** One end or the other, for people who prefer reduced motion. */
  static settled(progress: number): WallStory.Beat {
    return WallStory.at(progress < 0.3 ? 0 : 1);
  }

  static portrait(stage: WallStory.Size): boolean {
    return stage.width < stage.height;
  }

  /** The middle of what the camera sees, and how much of the wall spans the stage. */
  static camera(
    { travel }: WallStory.Beat,
    stage: WallStory.Size
  ): WallStory.Camera {
    const { FRAME, WALL } = WallStory;
    const aspect = stage.width / stage.height;
    // The frame fills the stage, but a tall one keeps most of its width.
    const near = Math.max(
      Math.min(FRAME.width, FRAME.height * aspect),
      FRAME.width / 1.4
    );
    const wall = WallStory.portrait(stage) ? WALL.tall : WALL.wide;
    const far = Math.max(wall.width, wall.height * aspect);
    // Even steps of scale look like an even speed.
    const width = travel >= 1 ? far : near * (far / near) ** travel;
    const moved = (width - near) / (far - near);
    return {
      x: (wall.x + wall.width / 2) * moved,
      y: (wall.y + wall.height / 2) * moved,
      span: width,
    };
  }

  /** How far out of the frame a piece is. The nearest leave first. */
  static out(spread: number, distance: number): number {
    const wait = Math.min(1, distance / 6400) * 0.45;
    return ease(span(spread, wait, wait + 0.55));
  }

  /**
   * How loud a bar of the score is at a moment, from 0 to 1. Slow swells pass
   * through the line both ways, and every bar trembles at its own rate.
   */
  static heard(level: number, bar: number, time: number): number {
    const swell =
      0.5 +
      0.3 * Math.sin(bar * 0.043 - time * 2.1) +
      0.2 * Math.sin(bar * 0.019 + time * 1.3);
    // Neighbours are far apart in this sequence, so they never move in step.
    const own = (bar * 0.618034) % 1;
    const tremble = 0.72 + 0.28 * Math.sin(time * (5 + own * 5) + own * 40);
    return (0.3 + 0.7 * level) * swell * swell * tremble;
  }

  /** A point of a level line on its way out, and which way the line runs there. */
  static along(x: number, y: number, spread: number): WallStory.Point {
    const place = (at: number) => {
      const out = WallStory.out(spread, Math.hypot(at, y));
      return { out, x: at * out, y: y * out };
    };
    const [a, b] = [place(x - 8), place(x + 8)];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const length = Math.hypot(dx, dy) || 1;
    return {
      ...place(x),
      dx: dx / length,
      dy: dy / length,
      stretch: length / 16,
    };
  }
}

export namespace WallStory {
  export type Size = { width: number; height: number };
  export type Rect = Size & { x: number; y: number };
  export type Camera = { x: number; y: number; span: number };
  export type Point = {
    out: number;
    x: number;
    y: number;
    dx: number;
    dy: number;
    /** 1 is as far apart as the line ends up. */
    stretch: number;
  };
  export type Beat = {
    /** 0 is close on the frame, 1 is the whole board. */
    travel: number;
    /** How far everything else has come out from behind the frame. */
    spread: number;
  };
}
