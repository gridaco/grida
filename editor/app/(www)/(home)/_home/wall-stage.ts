import { Approach } from "./approach";
import { WallCanvas } from "./wall-canvas";
import { WallStory } from "./wall-story";

/** Scroll moves the camera over the wall. The films on it keep their own time. */
export class WallStage {
  private readonly controller = new AbortController();
  private readonly wall: WallCanvas;
  private readonly observer: ResizeObserver;
  private readonly approach: Approach;
  private readonly visibility: IntersectionObserver;
  private readonly still = window.matchMedia(
    "(prefers-reduced-motion: reduce)"
  );
  /** How long the wall has been watched for. */
  private time = 0;
  private visible = false;
  private frame = 0;
  private last = 0;
  private progress = -1;

  constructor(private readonly parts: WallStage.Parts) {
    this.wall = new WallCanvas(parts.canvas, parts.works, parts.film);
    this.still.addEventListener(
      "change",
      () => {
        this.wake();
        this.draw();
      },
      { signal: this.controller.signal }
    );
    this.observer = new ResizeObserver(() => {
      const { offsetWidth: width, offsetHeight: height } = parts.stage;
      this.wall.resize({ width, height });
      this.draw();
    });
    this.observer.observe(parts.stage);
    this.approach = new Approach(parts.root, () => void this.load());
    this.visibility = new IntersectionObserver(
      ([entry]) => {
        this.visible = entry.isIntersecting;
        this.wake();
      },
      { rootMargin: "20%" }
    );
    this.visibility.observe(parts.root);
  }

  private async load() {
    Approach.fetch(this.parts.works);
    Approach.fetch(this.parts.film);
    try {
      await this.wall.load(window.innerWidth <= 700);
    } catch {
      return;
    }
    this.draw();
  }

  dispose() {
    this.controller.abort();
    this.approach.dispose();
    this.wall.dispose();
    this.observer.disconnect();
    this.visibility.disconnect();
    cancelAnimationFrame(this.frame);
  }

  private wake() {
    cancelAnimationFrame(this.frame);
    for (const film of [this.parts.film, this.parts.works]) {
      if (!this.visible || this.still.matches) film.pause();
      else void film.play().catch(() => {});
    }
    if (!this.visible) return;
    this.last = performance.now();
    this.frame = requestAnimationFrame(this.tick);
  }

  private readonly tick = (now: number) => {
    const passed = Math.min(0.1, Math.max(0, now - this.last) / 1000);
    this.last = now;
    this.frame = requestAnimationFrame(this.tick);
    const { root, stage } = this.parts;
    const track = root.getBoundingClientRect();
    const target = Math.min(
      1,
      Math.max(0, -track.top / Math.max(1, track.height - stage.offsetHeight))
    );
    const before = this.progress;
    // Evens out the steps of a mouse wheel.
    this.progress =
      before < 0 || this.still.matches || Math.abs(target - before) < 0.0001
        ? target
        : before + (target - before) * (1 - Math.exp(-passed * 14));
    if (this.still.matches) {
      if (this.progress !== before) this.draw();
      return;
    }
    this.time += passed;
    this.draw();
  };

  private draw() {
    const { stage } = this.parts;
    if (!this.wall.ready || this.progress < 0) return;
    const still = this.still.matches;
    const beat = still
      ? WallStory.settled(this.progress)
      : WallStory.at(this.progress);
    const size = { width: stage.offsetWidth, height: stage.offsetHeight };
    const camera = WallStory.camera(beat, size);
    this.wall.paint(camera, beat.spread, still ? 0 : this.time);
  }
}

export namespace WallStage {
  export type Parts = {
    root: HTMLElement;
    stage: HTMLElement;
    canvas: HTMLCanvasElement;
    /** Plays in the frame. Only the canvas shows it. */
    film: HTMLVideoElement;
    /** Every film on the wall, side by side. Only the canvas shows it. */
    works: HTMLVideoElement;
  };
}
