/**
 * Plays a scene in its own time while it is on screen. The scene never follows
 * the scroll; scrolling only decides whether it is worth playing.
 */
export class SceneClock {
  private readonly controller = new AbortController();
  private readonly visibility: IntersectionObserver;
  private readonly still = window.matchMedia(
    "(prefers-reduced-motion: reduce)"
  );
  private visible = false;
  private stopped: boolean;
  private frame = 0;
  private last = 0;
  seconds: number;

  constructor(
    private readonly root: HTMLElement,
    private readonly draw: (seconds: number, playing: boolean) => void,
    /** The moment to show when nothing should move. */
    private readonly rest: number
  ) {
    this.stopped = this.still.matches;
    this.seconds = this.stopped ? rest : 0;
    this.still.addEventListener(
      "change",
      () => {
        this.stopped = this.still.matches;
        if (this.stopped) this.seconds = this.rest;
        this.sync();
      },
      { signal: this.controller.signal }
    );
    this.visibility = new IntersectionObserver(
      ([entry]) => {
        this.visible = entry.isIntersecting;
        this.sync();
      },
      { threshold: 0.35 }
    );
    this.visibility.observe(root);
    this.sync();
  }

  dispose() {
    this.controller.abort();
    this.visibility.disconnect();
    cancelAnimationFrame(this.frame);
  }

  get playing() {
    return this.visible && !this.stopped;
  }

  toggle() {
    this.stopped = !this.stopped;
    this.sync();
  }

  seek(seconds: number) {
    this.seconds = seconds;
    this.draw(this.seconds, this.playing);
  }

  private sync() {
    cancelAnimationFrame(this.frame);
    this.root.toggleAttribute("data-playing", !this.stopped);
    this.last = performance.now();
    this.draw(this.seconds, this.playing);
    if (this.playing) this.frame = requestAnimationFrame(this.tick);
  }

  private readonly tick = (now: number) => {
    // A tab that slept should not skip ahead.
    this.seconds += Math.min(0.1, Math.max(0, now - this.last) / 1000);
    this.last = now;
    this.draw(this.seconds, true);
    this.frame = requestAnimationFrame(this.tick);
  };
}
