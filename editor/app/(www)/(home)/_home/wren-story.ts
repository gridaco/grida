import { ease, span } from "./tom-story";

const mix = (a: number, b: number, t: number) => a + (b - a) * t;

/**
 * Wren sulks until someone takes her hand. Frames are the film's own, counted
 * from the start of her second wave. Owns no DOM.
 */
export class WrenStory {
  static readonly FPS = 24;
  /** Hand on hip, unimpressed. The film ends here. */
  static readonly HIP = 106;
  /** Arms crossed again, drawn for this page to meet the first drawing. */
  static readonly LAST = 148;
  /** Arms crossed. */
  static readonly SULK = 4;
  /** Hand up, about to wave. */
  static readonly READY = 24;

  /** The pointer takes her hand, lets go, she waves, and folds her arms again. */
  static readonly GRAB = 1.3;
  static readonly LET_GO = 5.4;
  static readonly FOLD = 10.1;
  static readonly LOOP = 12.6;
  /** How long a hand dropped down low takes to go back. */
  static readonly RETURN = 1.1;
  /** The still for people who prefer reduced motion. */
  static readonly REST = 3.4;

  /** Where the pointer leads her arm: seconds, upper arm, forearm. */
  private static readonly LEAD = [
    [1.3, -21, 114],
    [2, -46, 172],
    [2.7, -112, 212],
    [3.4, -84, 262],
    [4, -96, 196],
    [4.6, -58, 238],
    [5.4, -70, 214],
  ] as const;

  static at(seconds: number): WrenStory.Beat {
    const { SULK, READY, HIP, LAST, GRAB, LET_GO, FOLD, LOOP, FPS } = WrenStory;
    // Before the beginning, a dropped hand finds its way back.
    const s = seconds < 0 ? 0 : seconds % LOOP;
    const folded = FOLD + (LAST - HIP) / FPS;
    return {
      frame:
        s < LET_GO
          ? SULK
          : s < FOLD
            ? Math.min(HIP, READY + Math.max(0, s - LET_GO - 0.2) * FPS)
            : Math.min(LAST, HIP + (s - FOLD) * FPS),
      back: ease(1 - span(-seconds, 0, WrenStory.RETURN)),
      lead: WrenStory.lead(s),
      held:
        s < GRAB
          ? 0
          : s < LET_GO
            ? 1
            : 1 - ease(span(s, LET_GO, LET_GO + 0.35)),
      mesh:
        ease(span(s, GRAB - 0.1, GRAB + 0.9)) *
        (1 - ease(span(s, LET_GO + 0.5, LET_GO + 1.4))),
      reach: ease(span(s, 0.3, GRAB - 0.1)),
      pointer: span(s, 0.3, 0.6) * (1 - span(s, LET_GO + 0.1, LET_GO + 0.4)),
      ring:
        1 - span(s, LET_GO, LET_GO + 0.3) + span(s, folded - 0.3, folded + 0.1),
    };
  }

  /** A curve through the pointer's stops. */
  private static lead(s: number): { upper: number; fore: number } {
    const { LEAD } = WrenStory;
    const next = LEAD.findIndex(([time]) => time > s);
    if (next === 0) return { upper: LEAD[0][1], fore: LEAD[0][2] };
    if (next < 0) {
      const [, upper, fore] = LEAD[LEAD.length - 1];
      return { upper, fore };
    }
    const stop = (index: number) =>
      LEAD[Math.min(LEAD.length - 1, Math.max(0, index))];
    const [p, a, b, q] = [-2, -1, 0, 1].map((by) => stop(next + by));
    const t = (s - a[0]) / (b[0] - a[0]);
    const through = (k: 1 | 2) =>
      a[k] +
      0.5 *
        t *
        (b[k] -
          p[k] +
          t *
            (2 * p[k] -
              5 * a[k] +
              4 * b[k] -
              q[k] +
              t * (3 * (a[k] - b[k]) + q[k] - p[k])));
    return { upper: through(1), fore: through(2) };
  }

  /** Letting go of a raised hand earns a wave. A low one goes back to sulking. */
  static after(fore: number): number {
    return fore > 175 && fore < 320 ? WrenStory.LET_GO : -WrenStory.RETURN;
  }

  /** The drawing of the rest of her that suits where her hand has gone. */
  static drawing(fore: number): number {
    return mix(WrenStory.SULK, 28, span(fore, 112, 222));
  }
}

export namespace WrenStory {
  export type Beat = {
    frame: number;
    /** The way back from a hand dropped down low. */
    back: number;
    lead: { upper: number; fore: number };
    /** How much of the arm follows the pointer instead of the film. */
    held: number;
    /** The mesh, spreading from her hand. */
    mesh: number;
    reach: number;
    pointer: number;
    ring: number;
  };
}
