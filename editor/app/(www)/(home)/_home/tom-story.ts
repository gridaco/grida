/**
 * How Tom gets from a model sheet to the finished shot, as numbers.
 * Distances inside a drawing are in the film's own pencil units. Owns no DOM.
 */
export class TomStory {
  /** Where each step starts playing, and the moment that stands for it at rest. */
  static readonly PHASES = [
    { id: "sheet", label: "Sheet", from: 2.3, still: 5 },
    { id: "parts", label: "Parts", from: 7.6, still: 10.4 },
    { id: "poses", label: "Poses", from: 12.2, still: 14.8 },
    { id: "shot", label: "Shot", from: 15.37, still: 16.18 },
  ] as const;

  /** When each point of the story happens, in seconds. Evenly paced in between. */
  private static readonly SCORE = [
    [0, 0.045],
    [1, 0.14],
    [2.3, 0.155],
    [3.4, 0.23],
    [6.6, 0.34],
    [7.6, 0.4],
    [8.5, 0.44],
    [9.6, 0.51],
    [11.2, 0.57],
    [12.2, 0.62],
    [13.4, 0.69],
    // Up at 0.3 of the film's speed, then 0.5 by the time he lands.
    [15.344, 0.82364],
    [15.553, 0.83915],
    [15.761, 0.85705],
    [15.969, 0.87733],
    [16.18, 0.9],
  ] as const;
  /** The finished shot takes over as his feet touch the wire, and runs on into the night. */
  static readonly FILM = 16.18;
  /** The finished shot carries on at the speed he lands with. */
  static readonly SPEED = 0.5;
  /** Pictures in the finished shot. The next one would show the edge of a sign. */
  static readonly SHOT = 60;
  /** Cuts back to the start while he is still running. */
  static readonly LOOP = TomStory.FILM + TomStory.SHOT / 24 / TomStory.SPEED;

  static play(seconds: number): TomStory.Beat {
    const { SCORE, LOOP } = TomStory;
    const s = seconds % LOOP;
    const next = SCORE.findIndex(([at]) => at > s);
    if (next < 0) return TomStory.at(1);
    const [t0, a] = SCORE[next - 1];
    const [t1, b] = SCORE[next];
    return TomStory.at(a + ((b - a) * (s - t0)) / (t1 - t0));
  }

  /** The running drawings are registered ahead of the hips, the resting ones on them. */
  static readonly HIP = 244;
  /** The run enters here, a few drawings before Tom pushes off. */
  static readonly ENTER = 8;
  /** His feet touch down here, on the first frame of the finished shot. */
  static readonly TOUCH = 30;

  static at(t: number): TomStory.Beat {
    const wide = ease(span(t, 0.16, 0.23)) * (1 - ease(span(t, 0.34, 0.4)));
    return {
      land: span(t, 0.045, 0.14),
      // Makes room for the full sheet, and is gone before the city arrives.
      title:
        span(t, 0.08, 0.11) *
        (1 - span(t, 0.15, 0.17) + span(t, 0.39, 0.41)) *
        (1 - span(t, 0.795, 0.82)),
      wide,
      turn: span(t, 0.15, 0.4),
      trace: span(t, 0.4, 0.44) * (1 - span(t, 0.61, 0.64)),
      apart: ease(span(t, 0.44, 0.51)) * (1 - ease(span(t, 0.57, 0.62))),
      strip: ease(span(t, 0.62, 0.68)),
      plan: span(t, 0.64, 0.7),
      gather: span(t, 0.665, 0.69),
      run: span(t, 0.69, 0.9),
      // The city slides in as he falls towards it.
      set: span(t, 0.825, 0.896),
      film: t >= 0.9,
      phase:
        t < 0.4 ? "sheet" : t < 0.62 ? "parts" : t < 0.825 ? "poses" : "shot",
    };
  }

  /** The drawings on the model sheet. The first is the one the camera leaves and returns to. */
  static sheet(portrait: boolean): TomStory.Cell[] {
    const columns = portrait ? 2 : 4;
    const home = portrait ? 0 : 1;
    const cells: TomStory.Cell[] = [];
    for (let row = 0; row < 4; row++)
      for (let column = 0; column < columns; column++) {
        const bearing =
          ((column - home + (row % 2) * columns) * (8 / (columns * 2)) + 8) % 8;
        cells.push({
          standing: row < 2,
          bearing,
          x: (column - home) * 600,
          y: [-815, -355, 0, 345][row],
        });
      }
    return cells.sort((a, b) => rank(a) - rank(b));
  }

  /** Which drawing of a full turn faces the camera. */
  static turned(turn: number, bearing: number, count: number): number {
    // The end of the turn is its first drawing again.
    return Math.floor((turn + bearing / 8) * count + 1e-6) % count;
  }

  /** Where the film's picture sits. Tall screens keep the whole of his run in view. */
  static picture(width: number, height: number): TomStory.Rect {
    const w = Math.min(Math.max(width, (height * 16) / 9), width * 1.4);
    const h = (w * 9) / 16;
    // He ends up near the left edge, so more is lost on the right.
    return { x: (width - w) * 0.2, y: (height - h) / 2, width: w, height: h };
  }
}

function rank(cell: TomStory.Cell) {
  return cell.x === 0 && cell.y === 0 ? 0 : 1;
}

export function span(value: number, from: number, to: number) {
  return Math.min(1, Math.max(0, (value - from) / (to - from)));
}

export function ease(value: number) {
  return value * value * (3 - 2 * value);
}

export namespace TomStory {
  export type Phase = (typeof TomStory.PHASES)[number]["id"];
  export type Rect = { x: number; y: number; width: number; height: number };
  /** Bearing runs from 0 to 8, one step per 45 degrees. */
  export type Cell = {
    standing: boolean;
    bearing: number;
    x: number;
    y: number;
  };
  export type Beat = {
    /** From out of the picture to his feet on the paper. */
    land: number;
    title: number;
    /** 0 is Tom up close, 1 is the whole sheet. */
    wide: number;
    turn: number;
    trace: number;
    apart: number;
    /** The camera settling on the run. */
    strip: number;
    /** Outlines of the poses still to come. */
    plan: number;
    gather: number;
    run: number;
    set: number;
    /** The finished shot takes over. */
    film: boolean;
    phase: Phase;
  };
}
