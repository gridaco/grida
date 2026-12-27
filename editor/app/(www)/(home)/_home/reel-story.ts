import { ease, span } from "./tom-story";

/**
 * The reel section as numbers: what is on the timeline, and how far the camera
 * has pulled back at each point of the scroll. Owns no DOM.
 */
export class ReelStory {
  static readonly FPS = 24;
  static readonly FRAMES = 1545;
  /** The first look at the reel is the whale leaving the water. It loops from there. */
  static readonly START = 1044;

  /** Name, first frame, end frame (exclusive). Taken from the reel's cut list. */
  static readonly SHOTS: readonly ReelStory.Shot[] = (
    [
      ["Pickup", 0, 120],
      ["Night Run", 120, 152],
      ["Night Run", 152, 228],
      ["Night Run", 228, 301],
      ["In Tune", 301, 333],
      ["UI Assembly", 333, 381],
      ["Overtone", 381, 431],
      ["Crosswind", 431, 545],
      ["Night Run", 545, 598],
      ["Passenger Side", 598, 712],
      ["Relay", 712, 762],
      ["Service", 762, 901],
      ["Service", 901, 908],
      ["Little Wave", 908, 956],
      ["A Grain", 956, 994],
      ["Afterimage", 994, 1044],
      ["Crosswind", 1044, 1179],
      ["Closing Time", 1179, 1229],
      ["Stellar Parallax", 1229, 1269],
      ["Stellar Parallax", 1269, 1425],
      ["Stellar Parallax", 1425, 1477],
      ["Grida Logo Motion", 1477, 1545],
    ] as const
  ).map(([film, from, to]) => ({ film, from, to }));

  /** Films on the upper picture track. The cut reads better split over two. */
  private static readonly UPPER = new Set([
    "Night Run",
    "UI Assembly",
    "Passenger Side",
    "Service",
    "A Grain",
    "Closing Time",
    "Grida Logo Motion",
  ]);

  /** Everything else on the timeline, arranged to be read at a glance. */
  static readonly TITLES: readonly ReelStory.Shot[] = (
    [
      ["Opening", 8, 112],
      ["Night Run", 158, 290],
      ["Service", 770, 892],
      ["Stellar Parallax", 1275, 1418],
      ["Logo", 1484, 1545],
    ] as const
  ).map(([film, from, to]) => ({ film, from, to }));
  static readonly EFFECTS: readonly ReelStory.Shot[] = (
    [
      ["Footsteps", 126, 300],
      ["Clicks", 336, 380],
      ["Waves", 436, 544],
      ["Engine", 600, 711],
      ["Rally", 764, 900],
      ["Wind", 1046, 1178],
      ["Rumble", 1270, 1470],
    ] as const
  ).map(([film, from, to]) => ({ film, from, to }));

  static trackOf(film: string): "V1" | "V2" {
    return ReelStory.UPPER.has(film) ? "V2" : "V1";
  }

  static shotAt(frame: number): number {
    const last = ReelStory.SHOTS.length - 1;
    if (frame >= ReelStory.FRAMES) return last;
    return Math.max(
      0,
      ReelStory.SHOTS.findIndex(({ to }) => frame < to)
    );
  }

  static timecode(frame: number): string {
    const seconds = Math.floor(frame / ReelStory.FPS);
    const ms = Math.round(((frame % ReelStory.FPS) / ReelStory.FPS) * 1000);
    const pad = (value: number, size = 2) => String(value).padStart(size, "0");
    return `${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}:${pad(Math.min(ms, 999), 3)}`;
  }

  /** Scrolling only moves the camera. The film keeps its own time. */
  static at(progress: number): ReelStory.Beat {
    return {
      pull: ease(span(progress, 0.04, 0.72)),
      title: 1 - span(progress, 0.03, 0.2),
      chrome: span(progress, 0.1, 0.36),
      said: span(progress, 0.62, 0.78),
      phase: progress < 0.2 ? "film" : "editor",
    };
  }

  /** Whole beats for people who prefer reduced motion. */
  static settled(progress: number): ReelStory.Beat {
    return ReelStory.at(progress < 0.3 ? 0 : 1);
  }

  /**
   * Move the whole editor so its preview starts out covering the stage.
   */
  static camera(
    stage: ReelStory.Size,
    preview: ReelStory.Rect,
    pull: number
  ): { x: number; y: number; scale: number } {
    const width = Math.max(stage.width, (stage.height * 16) / 9);
    const height = (width * 9) / 16;
    const rest = 1 - pull;
    const scale = Math.pow(width / preview.width, rest);
    // Follow the zoom, so the picture holds a straight path on screen.
    const amount =
      width === preview.width
        ? rest
        : (scale - 1) / (width / preview.width - 1);
    const left = preview.x + ((stage.width - width) / 2 - preview.x) * amount;
    const top =
      preview.y + ((stage.height - height) * 0.28 - preview.y) * amount;
    return { x: left - preview.x * scale, y: top - preview.y * scale, scale };
  }

  /**
   * How far to slide the picture to bring `focus` to the middle of the stage.
   * Only what hangs over both sides is spent, so an edge never shows, and the
   * slide is gone by the time the whole picture fits.
   */
  static pan(
    stage: ReelStory.Size,
    picture: { left: number; width: number },
    focus: number
  ): number {
    const { left, width } = picture;
    const spare = Math.max(0, Math.min(-left, left + width - stage.width));
    const wanted = stage.width / 2 - left - focus * width;
    return Math.min(spare, Math.max(-spare, wanted));
  }
}

export namespace ReelStory {
  export type Shot = { film: string; from: number; to: number };
  export type Size = { width: number; height: number };
  export type Rect = Size & { x: number; y: number };
  export type Beat = {
    /** 0 is the full-screen film, 1 is the editor at rest. */
    pull: number;
    title: number;
    chrome: number;
    /** The line under the editor. */
    said: number;
    phase: "film" | "editor";
  };
}
