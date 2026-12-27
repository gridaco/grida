import { ReelFocus } from "./reel-focus";
import { ReelStory } from "./reel-story";

/**
 * Binds the reel section's DOM to the story. Scroll moves the camera and
 * nothing else; the film plays on, and only a click moves its playhead.
 */
export class ReelStage {
  private readonly controller = new AbortController();
  private readonly observer: ResizeObserver;
  private readonly visibility: IntersectionObserver;
  private readonly media = window.matchMedia(
    "(prefers-reduced-motion: reduce)"
  );
  private preview: ReelStory.Rect = { x: 0, y: 0, width: 16, height: 9 };
  private visible = false;
  private stopped: boolean;
  private frame = 0;
  private watch = 0;
  /** The frame on screen, and what the camera makes of the picture. */
  private shown = ReelStory.START;
  private picture = { left: 0, width: 0, scale: 1 };
  private shot = -1;
  private dragging = false;

  constructor(private readonly parts: ReelStage.Parts) {
    const { signal } = this.controller;
    const { root, stage, video, plot } = parts;
    this.stopped = this.media.matches;
    window.addEventListener("scroll", () => this.render(), {
      signal,
      passive: true,
    });
    this.media.addEventListener(
      "change",
      () => {
        this.stopped = this.media.matches;
        this.render();
        this.sync();
      },
      { signal }
    );
    plot.addEventListener("pointerdown", (event) => this.press(event), {
      signal,
    });
    plot.addEventListener("pointermove", (event) => this.drag(event), {
      signal,
    });
    for (const event of ["pointerup", "pointercancel"])
      plot.addEventListener(event, () => (this.dragging = false), { signal });
    video.addEventListener("seeked", () => this.showTime(), { signal });
    for (const event of ["play", "pause"])
      video.addEventListener(
        event,
        () => {
          root.toggleAttribute("data-playing", !video.paused);
          this.tick();
        },
        { signal }
      );
    this.observer = new ResizeObserver(() => {
      this.measure();
      this.render();
    });
    this.observer.observe(stage);
    this.visibility = new IntersectionObserver(([entry]) => {
      this.visible = entry.isIntersecting;
      this.sync();
    });
    this.visibility.observe(stage);
    // Matches the poster, so the first frame is already in place.
    if (video.currentTime === 0)
      video.currentTime = (ReelStory.START + 0.5) / ReelStory.FPS;
    this.showTime();
    this.follow();
  }

  dispose() {
    this.controller.abort();
    this.observer.disconnect();
    this.visibility.disconnect();
    cancelAnimationFrame(this.frame);
    this.parts.video.cancelVideoFrameCallback?.(this.watch);
  }

  toggle() {
    this.stopped = !this.parts.video.paused;
    this.sync();
  }

  private press(event: PointerEvent) {
    if (event.button !== 0) return;
    this.dragging = true;
    if (event.pointerType === "mouse")
      this.parts.plot.setPointerCapture(event.pointerId);
    this.drag(event);
  }

  private drag(event: PointerEvent) {
    if (!this.dragging) return;
    const { left, width } = this.parts.plot.getBoundingClientRect();
    const fraction = (event.clientX - left) / width;
    const frame = Math.min(0.999, Math.max(0, fraction)) * ReelStory.FRAMES;
    this.parts.video.currentTime = frame / ReelStory.FPS;
  }

  private measure() {
    const { stage, preview } = this.parts;
    // Layout offsets ignore the camera transform.
    let x = 0;
    let y = 0;
    for (
      let node: HTMLElement | null = preview;
      node && node !== stage;
      node = node.offsetParent as HTMLElement | null
    ) {
      x += node.offsetLeft;
      y += node.offsetTop;
    }
    this.preview = {
      x,
      y,
      width: preview.offsetWidth,
      height: preview.offsetHeight,
    };
  }

  private render() {
    const { root, stage } = this.parts;
    const track = root.getBoundingClientRect();
    if (track.bottom < 0) return;
    const progress = Math.min(
      1,
      Math.max(0, -track.top / Math.max(1, track.height - stage.offsetHeight))
    );
    const beat = this.media.matches
      ? ReelStory.settled(progress)
      : ReelStory.at(progress);
    const camera = ReelStory.camera(
      { width: stage.offsetWidth, height: stage.offsetHeight },
      this.preview,
      beat.pull
    );
    const { style } = stage;
    style.setProperty("--x", `${camera.x}px`);
    style.setProperty("--y", `${camera.y}px`);
    style.setProperty("--zoom", String(camera.scale));
    style.setProperty("--title", beat.title.toFixed(4));
    style.setProperty("--chrome", beat.chrome.toFixed(4));
    style.setProperty("--said", beat.said.toFixed(4));
    root.dataset.phase = beat.phase;
    root.toggleAttribute("data-chrome", beat.chrome > 0);
    this.picture = {
      left: camera.x + this.preview.x * camera.scale,
      width: this.preview.width * camera.scale,
      scale: camera.scale,
    };
    this.aim();
  }

  /** Keeps whoever the shot is about on a screen that crops it. */
  private aim() {
    const { stage, video } = this.parts;
    const pan = ReelStory.pan(
      { width: stage.offsetWidth, height: stage.offsetHeight },
      this.picture,
      ReelFocus.at(this.shown)
    );
    video.style.transform = pan
      ? `translateX(${(pan / this.picture.scale).toFixed(2)}px)`
      : "";
  }

  /** Runs with each frame of the film, so that a cut and its aim land together. */
  private readonly follow = (_?: number, shown?: { mediaTime: number }) => {
    if (shown) {
      // Half a frame in, to be clear of rounding at a cut.
      this.shown = Math.floor(shown.mediaTime * ReelStory.FPS + 0.5);
      this.aim();
    }
    this.watch = this.parts.video.requestVideoFrameCallback?.(this.follow) ?? 0;
  };

  private sync() {
    const { video } = this.parts;
    if (this.visible && !this.stopped) void video.play().catch(() => {});
    else video.pause();
  }

  private readonly tick = () => {
    cancelAnimationFrame(this.frame);
    this.showTime();
    if (!this.parts.video.paused) this.frame = requestAnimationFrame(this.tick);
  };

  private showTime() {
    const { stage, video, time, shots } = this.parts;
    const frame = video.currentTime * ReelStory.FPS;
    stage.style.setProperty("--time", (frame / ReelStory.FRAMES).toFixed(5));
    time.textContent = ReelStory.timecode(frame);
    // An older browser does not report its frames, so the playhead has to do.
    if (!video.requestVideoFrameCallback) {
      this.shown = Math.floor(frame);
      this.aim();
    }
    const shot = ReelStory.shotAt(frame);
    if (shot === this.shot) return;
    shots[this.shot]?.removeAttribute("data-current");
    shots[shot]?.setAttribute("data-current", "");
    this.shot = shot;
  }
}

export namespace ReelStage {
  export type Parts = {
    root: HTMLElement;
    stage: HTMLElement;
    preview: HTMLElement;
    video: HTMLVideoElement;
    time: HTMLElement;
    /** The timeline from its first frame to its last. */
    plot: HTMLElement;
    shots: readonly HTMLElement[];
  };
}
