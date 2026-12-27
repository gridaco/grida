import { Approach } from "./approach";
import { SceneClock } from "./scene-clock";
import { TomCanvas } from "./tom-canvas";
import { TomStory } from "./tom-story";

/** Plays Tom's story on the canvas, then hands over to the finished shot. */
export class TomStage {
  private readonly tom: TomCanvas;
  private readonly clock: SceneClock;
  private readonly observer: ResizeObserver;
  private readonly approach: Approach;
  private rolling = false;
  private beat = TomStory.play(0);

  constructor(private readonly parts: TomStage.Parts) {
    const { root, canvas, finale } = parts;
    finale.defaultPlaybackRate = finale.playbackRate = TomStory.SPEED;
    this.tom = new TomCanvas(canvas);
    this.clock = new SceneClock(
      root,
      (seconds, playing) => this.draw(seconds, playing),
      TomStory.PHASES[0].still
    );
    this.observer = new ResizeObserver(() => this.measure());
    this.observer.observe(root);
    this.approach = new Approach(root, () => void this.load());
  }

  private async load() {
    Approach.fetch(this.parts.finale);
    try {
      await this.tom.load(window.innerWidth <= 700);
    } catch {
      return;
    }
    // The drawings may arrive late; he still makes his entrance.
    if (this.clock.playing) this.clock.seek(0);
    this.tom.paint(this.beat);
  }

  dispose() {
    this.approach.dispose();
    this.tom.dispose();
    this.clock.dispose();
    this.observer.disconnect();
  }

  toggle() {
    this.clock.toggle();
  }

  /** Jump to one of the steps. */
  go(id: TomStory.Phase) {
    const step = TomStory.PHASES.find((phase) => phase.id === id)!;
    this.rolling = false;
    this.clock.seek(this.clock.playing ? step.from : step.still);
  }

  private measure() {
    const { root, finale } = this.parts;
    const { offsetWidth: width, offsetHeight: height } = root;
    this.tom.resize({ width, height });
    const picture = TomStory.picture(width, height);
    finale.style.left = `${picture.x}px`;
    finale.style.top = `${picture.y}px`;
    finale.style.width = `${picture.width}px`;
    finale.style.height = `${picture.height}px`;
    this.tom.paint(this.beat);
  }

  private draw(seconds: number, playing: boolean) {
    const { root, finale } = this.parts;
    const beat = (this.beat = TomStory.play(seconds));
    root.dataset.step = beat.phase;
    root.style.setProperty("--title", beat.title.toFixed(3));
    if (!beat.film) this.tom.paint(beat);
    if (beat.film !== this.rolling) {
      this.rolling = beat.film;
      finale.currentTime = 0;
    }
    root.toggleAttribute("data-rolling", beat.film);
    if (beat.film && playing) {
      if (finale.paused && !finale.ended) void finale.play().catch(() => {});
    } else if (!finale.paused) finale.pause();
  }
}

export namespace TomStage {
  export type Parts = {
    root: HTMLElement;
    canvas: HTMLCanvasElement;
    /** The finished shot, from the drawing where Tom hangs over the wire. */
    finale: HTMLVideoElement;
  };
}
