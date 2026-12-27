import { SiteAssets } from "@/www/assets";
import { ease, span } from "./tom-story";
import { WallStory } from "./wall-story";

const DATA = "/www/2026-12/wall/wall.json";

/**
 * The sheets the picture is made of, from the back. The player stays in one
 * piece, with the trumpet in his hands.
 */
const SHEETS = [
  ["curtain"],
  ["lamp"],
  ["wing"],
  ["light"],
  ["arm", "body", "head", "trumpet", "hands"],
] as const;

/** The films on the wall, in the order they are packed into `works.mp4`. */
const WORKS: Record<string, Box> = {
  rally: [-3760, -2260, 1350, 760],
  breach: [-2350, -2260, 1350, 760],
  night: [1000, -880, 1350, 760],
  train: [2410, -2260, 1350, 760],
  rounds: [-3760, -60, 1350, 760],
  cafe: [-2350, -1440, 1350, 760],
  band: [1000, -60, 1350, 760],
  offbeat: [2410, -1440, 1350, 760],
  ring: [-3760, 760, 1350, 760],
  glass: [-2350, -620, 1350, 760],
  overprint: [1000, 760, 1350, 760],
  spore: [2410, 760, 1350, 760],
  sun: [-3760, -1440, 1350, 1320],
  lamps: [-2350, 200, 1350, 1320],
  wheel: [1000, -2260, 1350, 1320],
  // The one still: every pose of a bird, side by side.
  sheet: [2410, -620, 1350, 1320],
};
const COLUMNS = 4;
const ROWS = 4;

const IMAGES = [
  "works-still",
  "center-still",
  ...SHEETS.flat().map((name) => `layer-${name}` as const),
] as const;
/** On a tall screen the outer columns move above and below the others. */
const TALL: Record<string, Box> = {
  rounds: [-800, -3880, 1600, 900],
  ring: [-800, -2920, 1600, 900],
  train: [-800, 1140, 1600, 900],
  spore: [-800, 2100, 1600, 900],
  sun: [-2350, -3640, 1350, 1320],
  rally: [-2350, 1580, 1350, 760],
  offbeat: [1000, -3080, 1350, 760],
  sheet: [1000, 1580, 1350, 1320],
};
const INK = "#181818";

/** Paints the frame, and the wall of whoever made it. */
export class WallCanvas {
  private readonly controller = new AbortController();
  private readonly images = new Map<(typeof IMAGES)[number], ImageBitmap>();
  private readonly font: string;
  private data: WallCanvas.Data | null = null;
  private pieces: WallCanvas.Piece[] = [];
  private size: WallStory.Size = { width: 0, height: 0 };

  constructor(
    private readonly canvas: HTMLCanvasElement,
    /** Every film on the wall, side by side in one picture. */
    private readonly works: HTMLVideoElement,
    /** The one in the frame. */
    private readonly film: HTMLVideoElement
  ) {
    this.font = getComputedStyle(canvas).fontFamily;
  }

  async load(small: boolean) {
    const { signal } = this.controller;
    const [data] = await Promise.all([
      fetch(DATA, { signal }).then(
        (response) => response.json() as Promise<WallCanvas.Data>
      ),
      ...IMAGES.map(async (name) => {
        const url = SiteAssets.url(`home/${name}${small ? "-small" : ""}`);
        const response = await fetch(url, { signal });
        // Decoded away from the page's own thread, and stays decoded.
        this.images.set(name, await createImageBitmap(await response.blob()));
      }),
    ]);
    if (signal.aborted) return this.release();
    this.data = data;
    this.pieces = this.hang();
    // Hands every picture to the GPU now, not as the camera first pulls back.
    this.paint(WallStory.camera(WallStory.at(1), this.size), 1, 0);
  }

  dispose() {
    this.controller.abort();
    this.release();
  }

  private release() {
    for (const image of this.images.values()) image.close();
    this.images.clear();
    this.data = null;
  }

  get ready() {
    return this.data !== null;
  }

  resize(size: WallStory.Size) {
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    this.size = size;
    this.canvas.width = Math.round(size.width * ratio);
    this.canvas.height = Math.round(size.height * ratio);
  }

  /** `time` is how many seconds the wall has been watched for. */
  paint(camera: WallStory.Camera, spread: number, time: number): void {
    if (!this.data) return;
    const c = this.canvas.getContext("2d")!;
    const k = this.canvas.width / camera.span;
    const { width, height } = this.canvas;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, width, height);
    // "high" costs several times as much when the camera is close, and at this
    // resolution looks the same.
    c.imageSmoothingQuality = "medium";
    const left = camera.x - camera.span / 2;
    const top = camera.y - height / k / 2;
    const right = left + camera.span;
    const bottom = top + height / k;
    c.setTransform(k, 0, 0, k, -left * k, -top * k);
    // Ahead of the rest, so its curve runs around the outside.
    this.wave(c, Math.min(1, spread * 1.35), time);
    const portrait = WallStory.portrait(this.size);
    for (const { tall, wide, paint } of this.pieces) {
      const piece = portrait ? tall : wide;
      const x = piece.x + piece.width / 2;
      const y = piece.y + piece.height / 2;
      const out = WallStory.out(spread, Math.hypot(x, y));
      if (out === 0) continue;
      const reach = Math.hypot(piece.width, piece.height) / 2;
      if (
        x * out + reach < left ||
        x * out - reach > right ||
        y * out + reach < top ||
        y * out - reach > bottom
      )
        continue;
      const scale = k * (0.1 + 0.9 * out);
      const angle = ((1 - out) * (x > 0 ? 9 : -9) * Math.PI) / 180;
      const cos = Math.cos(angle) * scale;
      const sin = Math.sin(angle) * scale;
      c.setTransform(
        cos,
        sin,
        -sin,
        cos,
        (x * out - left) * k,
        (y * out - top) * k
      );
      c.translate(-piece.width / 2, -piece.height / 2);
      paint(c, piece.width, piece.height, time);
    }
    c.setTransform(k, 0, 0, k, -left * k, -top * k);
    const { x, y, width: w, height: h } = WallStory.FRAME;
    const playing = this.film.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
    c.drawImage(
      playing ? this.film : this.images.get("center-still")!,
      x,
      y,
      w,
      h
    );
  }

  private hang(): WallCanvas.Piece[] {
    const pieces: WallCanvas.Piece[] = [];
    const add = (
      wide: Box,
      paint: WallCanvas.Piece["paint"],
      tall: Box = wide
    ) => pieces.push({ wide: rect(wide), tall: rect(tall), paint });
    Object.entries(WORKS).forEach(([name, box], index) =>
      add(box, (c, w, h) => this.work(c, index, w, h), TALL[name])
    );
    add([-800, -1960, 1600, 1100], (c, w, h, time) =>
      this.layers(c, w, h, time)
    );
    add([-800, 560, 1660, 480], (c) => {
      c.fillStyle = INK;
      c.textBaseline = "alphabetic";
      // As wide as the frame above it.
      c.font = `500 306px ${this.font}`;
      c.letterSpacing = "-19px";
      c.fillText("On purpose.", -17, 298);
      c.letterSpacing = "0px";
    });
    return pieces;
  }

  /** One film out of the many, as it plays. */
  private work(c: Ctx, index: number, w: number, h: number) {
    const film = this.works;
    const live = film.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
    const image = live ? film : this.images.get("works-still")!;
    const width = (live ? film.videoWidth : image.width) / COLUMNS;
    const height = (live ? film.videoHeight : image.height) / ROWS;
    // Just inside its edge, or its neighbour shows.
    const inset = width * 0.004;
    // The squarer ones fill only the left of their place.
    const used = Math.min(width, (height * w) / h);
    c.drawImage(
      image,
      (index % COLUMNS) * width + inset,
      Math.floor(index / COLUMNS) * height + inset,
      used - inset * 2,
      height - inset * 2,
      0,
      0,
      w,
      h
    );
  }

  /** Clear sheets, seen from the side, that close into one picture. */
  private layers(c: Ctx, w: number, h: number, time: number) {
    const t = time % WallCanvas.LAYERS;
    const last = SHEETS.length - 1;
    const drift = time === 0 ? 0 : Math.sin(time * 0.9) * 14;
    const flat = w / 1600;
    const open = { width: w * 0.48, height: h * 0.8, rise: h * 0.12 };
    SHEETS.forEach((names, index) => {
      // The back sheet settles first, and is the last to leave.
      const close =
        ease(span(t, 0.7 + index * 0.14, 2.2 + index * 0.14)) *
        (1 - ease(span(t, 8.2 + (last - index) * 0.1, 9.8)));
      const mix = (from: number, to: number) => from + (to - from) * close;
      c.save();
      c.transform(
        mix(open.width / 1600, flat),
        mix(-open.rise / 1600, 0),
        0,
        mix(open.height / 900, flat),
        mix((index / last) * (w - open.width), 0),
        mix((h - open.height + open.rise) / 2, (h - 900 * flat) / 2)
      );
      c.beginPath();
      c.rect(0, 0, 1600, 900);
      c.fillStyle = "#ffffff";
      c.globalAlpha = 0.14 * (1 - close);
      c.fill();
      c.globalAlpha = 1;
      c.save();
      c.clip();
      // The nearer it is, the further it moves, and the larger it is painted so
      // that its edge never shows.
      const near = (index / last) * close;
      c.translate(800 + drift * near, 450);
      c.scale(1 + 0.02 * near, 1 + 0.02 * near);
      for (const name of names) {
        const { box } = this.data!.layers.find((layer) => layer.name === name)!;
        c.drawImage(
          this.images.get(`layer-${name}`)!,
          box[0] - 800,
          box[1] - 450,
          box[2] - box[0],
          box[3] - box[1]
        );
      }
      c.restore();
      c.strokeStyle = INK;
      c.globalAlpha = 0.28 * (1 - close);
      c.lineWidth = 5;
      c.stroke();
      c.restore();
    });
  }

  /**
   * The score, from edge to edge, swelling where it stands as if it were being
   * heard. Every bar leaves on its own, so the line bends as it opens.
   */
  private wave(c: Ctx, spread: number, time: number) {
    const { wave } = this.data!;
    const { BAR, REACH, LOUD } = WallCanvas;
    const y = WallStory.portrait(this.size) ? 3340 : 1900;
    c.fillStyle = INK;
    c.beginPath();
    for (let i = 0; i * BAR < REACH * 2; i++) {
      const level = WallStory.heard(wave[i % wave.length], i, time);
      const bar = WallStory.along(i * BAR - REACH, y, spread);
      if (bar.out === 0) continue;
      const scale = 0.1 + 0.9 * bar.out;
      // Half the thickness along the line, half the height across it.
      const w = BAR * 0.3 * Math.min(1, bar.stretch);
      const h = Math.max(3, level * LOUD) * scale;
      const [ax, ay] = [bar.dx * w, bar.dy * w];
      const [bx, by] = [-bar.dy * h, bar.dx * h];
      c.moveTo(bar.x - ax - bx, bar.y - ay - by);
      c.lineTo(bar.x + ax - bx, bar.y + ay - by);
      c.lineTo(bar.x + ax + bx, bar.y + ay + by);
      c.lineTo(bar.x - ax + bx, bar.y - ay + by);
      c.closePath();
    }
    c.fill();
  }
}

type Ctx = CanvasRenderingContext2D;
type Box = readonly [number, number, number, number];

const rect = ([x, y, width, height]: Box): WallStory.Rect => ({
  x,
  y,
  width,
  height,
});

export namespace WallCanvas {
  export type Data = {
    layers: { name: string; box: [number, number, number, number] }[];
    wave: number[];
  };
  export type Piece = {
    wide: WallStory.Rect;
    tall: WallStory.Rect;
    paint: (c: Ctx, width: number, height: number, time: number) => void;
  };
}

export namespace WallCanvas {
  /** How long the layers take to close and open again. */
  export const LAYERS = 11;
  /** From one bar of the score to the next. */
  export const BAR = 18;
  /** How far the score runs to either side, past the edge of any screen. */
  export const REACH = 6300;
  /** Half the height of the loudest bar. */
  export const LOUD = 190;
}
