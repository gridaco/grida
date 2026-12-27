import { SiteAssets } from "@/www/assets";
import { ease, span, TomStory } from "./tom-story";

const DATA = "/www/2026-12/tom/tom.json";
const INK = "#2c161d";
const BLUE = "#3f6df6";
const PAPER = "#fdeaca";
const BACKDROP = ["sky", "city", "blocks", "moon", "roofs", "wire"] as const;
/** How far each part eases out of the drawing. The eyes stay on the face. */
const APART: Record<string, [number, number]> = {
  tail: [46, -8],
  hindFar: [4, 36],
  foreFar: [12, 42],
  earFar: [-30, -36],
  body: [0, -4],
  hindNear: [38, 30],
  foreNear: [-28, 30],
  head: [-38, -8],
  eyes: [-38, -8],
  earNear: [-4, -48],
};

/**
 * Paints Tom's drawings and their paths. The drawings, joints, outlines, timing
 * and camera all come from the film's project; see `tom.json`.
 */
export class TomCanvas {
  private readonly controller = new AbortController();
  private images: Record<string, HTMLImageElement> = {};
  private data: TomCanvas.Data | null = null;
  private paths = new Map<string, Path2D>();
  private view: TomCanvas.View = { width: 0, height: 0 };

  constructor(private readonly canvas: HTMLCanvasElement) {}

  get ready() {
    return this.data !== null;
  }

  async load(small: boolean) {
    const { signal } = this.controller;
    const size = small ? "-small" : "";
    const names: Record<string, SiteAssets.Name> = {
      paper: "home/tom-paper",
      parts: "home/tom-parts",
      stand: `home/tom-stand${size}`,
      turn: `home/tom-turn${size}`,
      near: `home/tom-near${size}`,
      land: `home/tom-land${size}`,
      run: `home/tom-run${size}`,
    };
    for (const id of BACKDROP) names[id] = `home/tom-set-${id}`;
    const [data] = await Promise.all([
      fetch(DATA, { signal }).then((response) => response.json()),
      ...Object.entries(names).map(async ([key, name]) => {
        const image = new Image();
        image.src = SiteAssets.url(name);
        await image.decode();
        this.images[key] = image;
      }),
    ]);
    if (!signal.aborted) this.data = data;
  }

  dispose() {
    this.controller.abort();
  }

  resize(view: TomCanvas.View) {
    this.view = view;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const width = Math.round(view.width * ratio);
    const height = Math.round(view.height * ratio);
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
  }

  paint(beat: TomStory.Beat) {
    const c = this.canvas.getContext("2d");
    if (!c || !this.data || !this.view.width) return;
    const ratio = this.canvas.width / this.view.width;
    c.setTransform(ratio, 0, 0, ratio, 0, 0);
    c.lineJoin = "round";
    this.paper(c);
    if (beat.land < 1) this.land(c, beat);
    else if (beat.strip === 0 && beat.trace === 0) this.sheet(c, beat);
    else if (beat.gather === 0) this.parts(c, beat);
    else this.run(c, beat);
  }

  // Placement

  private get portrait() {
    return this.view.width < this.view.height;
  }

  /** Tom at rest, alone on the paper. */
  private get close(): TomCanvas.Place {
    const { width, height } = this.view;
    const scale = this.portrait
      ? (width * 0.86) / 480
      : Math.min(width * 0.6, height * 0.95) / 500;
    return { x: width / 2 + 25 * scale, y: height * 0.53 + 110 * scale, scale };
  }

  private get exploded(): TomCanvas.Place {
    const { width, height } = this.view;
    const scale = this.portrait
      ? (width * 0.92) / 700
      : Math.min(width * 0.72, height * 1.3) / 700;
    return { x: width / 2 + 5 * scale, y: height * 0.5 + 112 * scale, scale };
  }

  /** Tom in the run. The world moves past him until the top of the jump. */
  private stripAt(frame: number): TomCanvas.Place {
    const { width, height } = this.view;
    const { apex } = this.data!.run;
    const scale = this.portrait
      ? width / 1000
      : Math.min(width, height * 1.7) / 1900;
    const go = ease(span(frame, TomStory.ENTER, apex));
    return {
      x: width * (this.portrait ? 0.4 - 0.12 * go : 0.52 - 0.14 * go),
      y: height * (this.portrait ? 0.5 : 0.6),
      scale,
    };
  }

  // Beats

  private paper(c: Ctx) {
    const { width, height } = this.view;
    const cover = Math.max(width / 1600, height / 900);
    c.fillStyle = PAPER;
    c.fillRect(0, 0, width, height);
    c.drawImage(this.images.paper, 0, 0, 1600 * cover, 900 * cover);
  }

  /** He leaps in from the right and settles into the first drawing on the sheet. */
  private land(c: Ctx, beat: TomStory.Beat) {
    const { land } = this.data!;
    const index = Math.min(land.count - 1, Math.floor(beat.land * land.count));
    const { x, y, scale } = this.close;
    const go = 1 - (1 - span(beat.land, 0, 0.75)) ** 1.6;
    const place = {
      x: mix(this.view.width + 40 * scale, x - TomStory.HIP * scale, go),
      y: y - land.lift[index] * scale,
      scale,
    };
    const lifted = land.lift[index] / 260;
    this.shadow(
      c,
      { x: place.x + TomStory.HIP * scale, y, scale },
      1 - 0.7 * lifted
    );
    this.cel(c, "land", index, place);
    this.box(c, place, land.bounds[index], 1 - span(beat.land, 0.86, 1));
  }

  private sheet(c: Ctx, beat: TomStory.Beat) {
    const { width, height } = this.view;
    const cells = TomStory.sheet(this.portrait);
    const close = this.close;
    const columns = this.portrait ? 2 : 4;
    const fit = Math.min(
      (width * 0.94) / (columns * 600),
      (height * 0.86) / 1640
    );
    const scale = zoom(close.scale, fit, beat.wide);
    const x = mix(close.x, width / 2 - 280 * fit, beat.wide);
    const y = mix(close.y, height * 0.48 + 435 * fit, beat.wide);
    cells.forEach((cell, index) => {
      const place = { x: x + cell.x * scale, y: y + cell.y * scale, scale };
      const sheet = cell.standing ? "stand" : "turn";
      c.globalAlpha = index === 0 ? 1 : span(beat.wide, 0.1, 0.7);
      this.shadow(c, place, c.globalAlpha, cell.standing ? 0.7 : 1);
      this.cel(
        c,
        sheet,
        TomStory.turned(beat.turn, cell.bearing, this.data![sheet].count),
        place
      );
    });
    c.globalAlpha = 1;
  }

  private parts(c: Ctx, beat: TomStory.Beat) {
    const { parts, joints } = this.data!;
    const enter = this.stripAt(TomStory.ENTER);
    const near = this.close;
    const open = this.exploded;
    const opening = ease(span(beat.trace, 0, 1));
    const strip = {
      ...enter,
      x: enter.x + TomStory.HIP * enter.scale,
    };
    // Settle on the run while the lines fade, never back to the close-up.
    const target = beat.strip > 0 ? strip : near;
    const from = beat.strip > 0 ? open : near;
    const to = beat.strip > 0 ? target : open;
    const go = beat.strip > 0 ? beat.strip : opening;
    const place = {
      x: mix(from.x, to.x, go),
      y: mix(from.y, to.y, go),
      scale: zoom(from.scale, to.scale, go),
    };
    const { scale } = place;
    this.shadow(c, place, 1 - beat.apart);
    c.save();
    c.translate(place.x, place.y);
    c.scale(scale, scale);
    const offset = (id: string) =>
      (APART[id] ?? [0, 0]).map((value) => value * beat.apart);

    if (beat.plan > 0) {
      c.restore();
      this.plan(
        c,
        beat,
        { ...place, x: place.x - TomStory.HIP * scale },
        TomStory.ENTER
      );
      c.save();
      c.translate(place.x, place.y);
      c.scale(scale, scale);
    }

    for (const { id, source, box } of parts) {
      const [x, y] = offset(id);
      const [sx, sy, sw, sh] = source;
      const [bx, by, bw, bh] = box;
      c.drawImage(this.images.parts, sx, sy, sw, sh, bx + x, by + y, bw, bh);
    }
    if (beat.trace > 0) {
      c.globalAlpha = beat.trace;
      c.strokeStyle = BLUE;
      for (const { id, outline } of parts) {
        const [x, y] = offset(id);
        c.save();
        c.translate(x, y);
        c.lineWidth = 1.5 / scale;
        for (const path of outline) c.stroke(this.path(path));
        if (id !== "eyes") this.anchors(c, outline[0], scale);
        c.restore();
      }
      const home: [string, TomCanvas.Point][] = [
        ["tail", joints.hip],
        ["hindFar", joints.hindFar[0]],
        ["hindNear", joints.hindNear[0]],
        ["foreFar", joints.foreFar[0]],
        ["foreNear", joints.foreNear[0]],
        ["head", joints.skull],
        ["earFar", [-143, -170]],
        ["earNear", [-138, -168]],
      ];
      c.lineWidth = 1.25 / scale;
      c.setLineDash([4 / scale, 4 / scale]);
      for (const [id, [x, y]] of home) {
        const [dx, dy] = offset(id);
        c.beginPath();
        c.moveTo(x, y);
        c.lineTo(x + dx, y + dy);
        c.stroke();
      }
      c.setLineDash([]);
      for (const [id, [x, y]] of home) {
        const [dx, dy] = offset(id);
        this.joint(c, x + dx, y + dy, scale);
      }
    }
    c.restore();
    c.globalAlpha = 1;
  }

  private run(c: Ctx, beat: TomStory.Beat) {
    const { run, land, shot } = this.data!;
    const { width, height } = this.view;
    const { ENTER, TOUCH } = TomStory;
    const frame = Math.min(
      TOUCH,
      ENTER + Math.floor(beat.run * (TOUCH - ENTER + 1) + 1e-6)
    );
    // The camera glides between drawings; Tom stays on ones.
    const glide = ENTER + beat.run * (TOUCH - ENTER);
    const strip = this.stripAt(glide);
    if (beat.set > 0) this.backdrop(c, beat.set);
    c.globalAlpha = 1 - span(beat.set, 0, 0.25);
    if (c.globalAlpha > 0) {
      const alpha = c.globalAlpha;
      this.plan(c, beat, strip, glide, alpha);
      this.graph(c, glide, alpha * span(beat.gather, 0, 0.6));
    }
    c.globalAlpha = 1;
    const place = {
      ...strip,
      x: strip.x + (glide - frame) * run.step * strip.scale,
      y: strip.y,
    };
    if (beat.set > 0) {
      const go = ease(beat.set);
      const picture = TomStory.picture(width, height);
      place.x = mix(place.x, picture.x + shot.x * picture.width, go);
      place.y = mix(place.y, picture.y + shot.y * picture.height, go);
      place.scale = zoom(place.scale, shot.scale * picture.width, go);
    }
    place.y -= run.lift[frame] * place.scale;
    if (beat.run === 0) {
      // Out of the resting pose, back through the drawings he settled with.
      const index = land.count - 1 - Math.min(2, Math.floor(beat.gather * 3));
      this.cel(c, "land", index, { ...strip });
    } else this.cel(c, "run", frame, place);
  }

  // Pieces

  /** One line around each pose ahead of Tom, paint behind him, and the arc of the leap. */
  private plan(
    c: Ctx,
    beat: TomStory.Beat,
    tom: TomCanvas.Place,
    now: number,
    alpha = 1
  ) {
    const { run } = this.data!;
    const { scale } = tom;
    const at = (index: number): TomCanvas.Place => ({
      x: tom.x + (now - index) * run.step * scale,
      y: tom.y - run.lift[index] * scale,
      scale,
    });
    const shown = (index: number) =>
      alpha * span(beat.plan * 1.35 - (index - 4) / 44, 0, 0.35);

    c.strokeStyle = INK;
    c.lineWidth = 1;
    c.globalAlpha = 0.35 * alpha * beat.plan;
    c.beginPath();
    c.moveTo(0, tom.y);
    c.lineTo(this.view.width, tom.y);
    c.stroke();

    for (const index of run.keys) {
      if (index <= TomStory.ENTER) continue;
      const place = at(index);
      if (index < now) {
        c.globalAlpha = 0.26 * alpha;
        this.cel(c, "run", index, place);
        continue;
      }
      const outline = this.path(run.outlines[index][0]);
      // It gives way as he arrives in it.
      const line = shown(index) * span(index - now, 0, 3);
      c.save();
      c.translate(place.x, place.y);
      c.scale(scale, scale);
      // Paper inside the line, so that one pose never tangles with the next.
      c.globalAlpha = 0.8 * line;
      c.fillStyle = PAPER;
      c.fill(outline);
      c.globalAlpha = line;
      c.strokeStyle = BLUE;
      c.lineWidth = 1.75 / scale;
      c.stroke(outline);
      c.restore();
    }

    const arc = (index: number): TomCanvas.Point => {
      const { x, y } = at(index);
      return [x + 170 * scale, y - 330 * scale];
    };
    c.globalAlpha = 0.7 * alpha * beat.plan;
    c.strokeStyle = BLUE;
    c.lineWidth = 1.5;
    const [first, last] = [run.keys[0], run.keys[run.keys.length - 1]];
    curve(
      c,
      Array.from({ length: last - first + 1 }, (_, i) => arc(first + i))
    );
    c.stroke();
    c.globalAlpha = alpha * beat.plan;
    c.fillStyle = BLUE;
    for (const index of run.keys) dot(c, arc(index), 3.5);
    c.globalAlpha = 1;
  }

  /** The one curve under the leap, and where he is on it. */
  private graph(c: Ctx, now: number, alpha: number) {
    const { run } = this.data!;
    const { width, height } = this.view;
    const h = Math.min(64, height * 0.09);
    // Clear of the heading: above it on tall screens, to its right on wide ones.
    const heading = this.portrait
      ? 0
      : clamp(width * 0.05, 24, 88) + clamp(width * 0.076, 52, 128) * 3.4;
    const left = Math.max((width - 560) / 2, heading + (heading ? 40 : 24));
    const w = Math.min(560, width - 24 - left);
    const top = height - h - (this.portrait ? 224 : 112);
    const points = run.curve.map(
      (value, index): TomCanvas.Point => [
        left + (index / (run.count - 1)) * w,
        top + value * h,
      ]
    );
    c.lineCap = "round";
    c.lineWidth = 2;
    c.strokeStyle = c.fillStyle = INK;
    c.globalAlpha = 0.18 * alpha;
    curve(c, points);
    c.stroke();
    // Full strength up to the drawing he is on.
    const whole = Math.floor(now);
    const [ax, ay] = points[whole];
    const [bx, by] = points[Math.min(run.count - 1, whole + 1)];
    const here: TomCanvas.Point = [
      mix(ax, bx, now - whole),
      mix(ay, by, now - whole),
    ];
    c.globalAlpha = alpha;
    c.save();
    c.beginPath();
    c.rect(left - 4, top - 8, here[0] - left + 4, h + 16);
    c.clip();
    curve(c, points);
    c.stroke();
    c.restore();
    dot(c, here, 6);
    c.lineCap = "butt";
    c.globalAlpha = 1;
  }

  /** The city slides in behind him, far to near. */
  private backdrop(c: Ctx, set: number) {
    const { width, height } = this.view;
    const picture = TomStory.picture(width, height);
    c.globalAlpha = span(set, 0, 0.4);
    c.fillStyle = "#0a0a0a";
    if (picture.height < height - 1) c.fillRect(0, 0, width, height);
    c.save();
    c.beginPath();
    c.rect(picture.x, picture.y, picture.width, picture.height);
    c.clip();
    BACKDROP.forEach((id, index) => {
      const still = id === "sky" || id === "moon";
      const go = still
        ? 1
        : 1 - (1 - span(set, 0.1 + index * 0.07, 0.6 + index * 0.08)) ** 3;
      c.globalAlpha = still ? span(set, index * 0.06, 0.4 + index * 0.08) : 1;
      c.drawImage(
        this.images[id],
        picture.x,
        picture.y + (1 - go) * picture.height * 0.62,
        picture.width,
        picture.height
      );
    });
    c.restore();
    c.globalAlpha = 1;
  }

  private cel(
    c: Ctx,
    sheet: "turn" | "near" | "stand" | "land" | "run",
    index: number,
    { x, y, scale }: TomCanvas.Place
  ) {
    const { turn, near } = this.data!;
    // Up close he comes from a larger sheet, which only has the drawings that
    // are ever seen at that size.
    if (sheet === "turn" && scale > 0.8) {
      const close = (index - near.first! + turn.count) % turn.count;
      if (close < near.count) {
        sheet = "near";
        index = close + near.first!;
      }
    }
    const { columns, count, box, first = 0, cels = count } = this.data![sheet];
    const image = this.images[sheet];
    const w = image.naturalWidth / columns;
    const h = image.naturalHeight / Math.ceil(cels / columns);
    index -= first;
    c.drawImage(
      image,
      (index % columns) * w,
      Math.floor(index / columns) * h,
      w,
      h,
      x + box[0] * scale,
      y + box[1] * scale,
      (box[2] - box[0]) * scale,
      (box[3] - box[1]) * scale
    );
  }

  private shadow(
    c: Ctx,
    { x, y, scale }: TomCanvas.Place,
    alpha: number,
    size = 1
  ) {
    if (alpha <= 0) return;
    c.save();
    c.globalAlpha = alpha;
    c.fillStyle = "#59243830";
    c.beginPath();
    c.ellipse(
      x - 50 * (size === 1 ? 1 : 0) * scale,
      y,
      140 * size * scale,
      7 * scale,
      0,
      0,
      Math.PI * 2
    );
    c.fill();
    c.restore();
  }

  private box(
    c: Ctx,
    { x, y, scale }: TomCanvas.Place,
    [left, top, right, bottom]: number[],
    alpha: number
  ) {
    const a = x + left * scale - 6;
    const b = y + top * scale - 6;
    const w = (right - left) * scale + 12;
    const h = (bottom - top) * scale + 12;
    c.globalAlpha = alpha;
    c.strokeStyle = BLUE;
    c.lineWidth = 1.5;
    c.strokeRect(a, b, w, h);
    c.fillStyle = "#fff";
    for (const [px, py] of [
      [a, b],
      [a + w, b],
      [a, b + h],
      [a + w, b + h],
    ]) {
      c.fillRect(px - 4, py - 4, 8, 8);
      c.strokeRect(px - 4, py - 4, 8, 8);
    }
    c.globalAlpha = 1;
  }

  private joint(c: Ctx, x: number, y: number, scale: number) {
    c.beginPath();
    c.arc(x, y, 5 / scale, 0, Math.PI * 2);
    c.fillStyle = "#fff";
    c.fill();
    c.stroke();
  }

  /** Square points on the path, as the editor shows them. */
  private anchors(c: Ctx, path: string, scale: number) {
    const r = 2.6 / scale;
    c.fillStyle = "#fff";
    for (const [, body] of path.matchAll(/[MCQL]([^MCQLZ]+)/g)) {
      const [x, y] = body.trim().split(/\s+/).map(Number).slice(-2);
      c.fillRect(x - r, y - r, r * 2, r * 2);
      c.strokeRect(x - r, y - r, r * 2, r * 2);
    }
  }

  private path(source: string) {
    let path = this.paths.get(source);
    if (!path) this.paths.set(source, (path = new Path2D(source)));
    return path;
  }
}

type Ctx = CanvasRenderingContext2D;

function mix(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

function dot(c: Ctx, [x, y]: TomCanvas.Point, radius: number) {
  c.beginPath();
  c.arc(x, y, radius, 0, Math.PI * 2);
  c.fill();
}

function clamp(value: number, low: number, high: number) {
  return Math.min(high, Math.max(low, value));
}

/** One soft line through the points. */
function curve(c: Ctx, points: TomCanvas.Point[]) {
  c.beginPath();
  c.moveTo(...points[0]);
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i];
    const [nx, ny] = points[i + 1];
    c.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2);
  }
  c.lineTo(...points[points.length - 1]);
}

function zoom(a: number, b: number, t: number) {
  return a * Math.pow(b / a, t);
}

export namespace TomCanvas {
  export type Point = [number, number];
  export type Place = { x: number; y: number; scale: number };
  export type View = { width: number; height: number };
  type Cels = {
    columns: number;
    count: number;
    box: number[];
    /** The drawing the sheet starts from, and how many it has, if not all. */
    first?: number;
    cels?: number;
  };
  export type Data = {
    turn: Cels;
    near: Cels;
    stand: Cels;
    land: Cels & { bounds: number[][]; lift: number[] };
    run: Cels & {
      apex: number;
      step: number;
      lift: number[];
      keys: number[];
      outlines: Record<string, string[]>;
      /** From 0 at the top to 1. */
      curve: number[];
    };
    /** Tom's place in the finished shot, relative to the picture. */
    shot: Place;
    parts: { id: string; source: number[]; box: number[]; outline: string[] }[];
    joints: Record<"hip" | "chest" | "skull", Point> &
      Record<"hindFar" | "hindNear" | "foreFar" | "foreNear", [Point, Point]>;
  };
}
