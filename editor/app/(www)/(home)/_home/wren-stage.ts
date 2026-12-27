import { SceneClock } from "./scene-clock";
import { WrenCanvas } from "./wren-canvas";
import { WrenRig } from "./wren-rig";
import { WrenStory } from "./wren-story";

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const blend = (a: WrenRig.Pose, b: WrenRig.Pose, t: number): WrenRig.Pose => ({
  lift: mix(a.lift, b.lift, t),
  upper: mix(a.upper, b.upper, t),
  fore: mix(a.fore, b.fore, t),
  wag: mix(a.wag, b.wag, t),
  hand: mix(a.hand, b.hand, t),
  near: mix(a.near, b.near, t),
});

/** How far one press of an arrow key moves her hand. */
const STEPS: Record<string, WrenRig.Point | undefined> = {
  ArrowLeft: [-24, 0],
  ArrowRight: [24, 0],
  ArrowUp: [0, -24],
  ArrowDown: [0, 24],
};

/** Plays Wren's scene, and hands her arm to whoever takes it. */
export class WrenStage {
  private readonly controller = new AbortController();
  private readonly wren: WrenCanvas;
  private readonly clock: SceneClock;
  private readonly observer: ResizeObserver;
  /** Where a visitor has put her arm, and how far off centre they hold it. */
  private grip: { upper: number; fore: number; near: number } | null = null;
  private hold: WrenRig.Point | null = null;
  /** Her arm was let go while the scene was paused, and stays where it is. */
  private left = false;
  private wrist: WrenRig.Point = [0, 0];
  private mesh = 0;
  /** Her hand trails behind when it is shaken. */
  private flop = 0;
  private last = 0;

  constructor(private readonly parts: WrenStage.Parts) {
    const { root, canvas, handle } = parts;
    const { signal } = this.controller;
    this.wren = new WrenCanvas(canvas);
    handle.addEventListener("pointerdown", (event) => this.press(event), {
      signal,
    });
    handle.addEventListener("pointermove", (event) => this.drag(event), {
      signal,
    });
    for (const event of ["pointerup", "pointercancel"])
      handle.addEventListener(event, () => this.release(), { signal });
    handle.addEventListener("keydown", (event) => this.key(event), { signal });
    handle.addEventListener("blur", () => this.release(), { signal });
    this.clock = new SceneClock(
      root,
      (seconds) => this.draw(seconds),
      WrenStory.REST
    );
    this.observer = new ResizeObserver(() => this.measure());
    this.observer.observe(root);
    void this.wren
      .load()
      .then(() => {
        if (this.clock.playing) this.clock.seek(0);
        this.measure();
      })
      .catch(() => {});
  }

  dispose() {
    this.controller.abort();
    this.wren.dispose();
    this.clock.dispose();
    this.observer.disconnect();
  }

  toggle() {
    this.grip = null;
    this.clock.toggle();
  }

  private measure() {
    const { offsetWidth: width, offsetHeight: height } = this.parts.root;
    const { WIDTH, HEIGHT } = WrenCanvas;
    const tall = width <= 700;
    const scale = tall
      ? Math.min((width * 1.16) / WIDTH, (height * 0.62) / HEIGHT)
      : (height * 0.97) / HEIGHT;
    this.wren.resize(width, height, {
      x: tall
        ? width * 0.47 - 0.5 * WIDTH * scale
        : width * 0.67 - 0.5 * WIDTH * scale,
      y: height - HEIGHT * scale,
      scale,
    });
    this.draw(this.clock.seconds);
  }

  private draw(seconds: number) {
    if (!this.wren.ready) return;
    const beat = WrenStory.at(seconds);
    const { grip, hold } = this;
    if (this.clock.playing) this.left = false;
    const kept = hold !== null || this.left;
    const lead = grip ?? { ...beat.lead, near: 0.12 };
    const held = kept ? 1 : beat.held;
    const film = this.wren.film(beat.frame);
    let frame = held > 0 ? WrenStory.drawing(lead.fore) : beat.frame;
    let { R: right, L: left } = film;
    if (held > 0) {
      const at = this.wren.film(frame);
      // While she is held, the rest of her follows the hand.
      const reached = { ...at.R, ...lead, wag: 0, hand: at.R.hand + this.flop };
      right = blend(film.R, reached, held);
      left = blend(film.L, at.L, held);
    }
    if (grip && !kept && seconds < 0) {
      const from = WrenStory.drawing(grip.fore);
      const dropped = this.wren.film(from);
      const sulk = this.wren.film(WrenStory.SULK);
      frame = mix(from, WrenStory.SULK, beat.back);
      right = blend({ ...dropped.R, ...grip }, sulk.R, beat.back);
      left = blend(dropped.L, sulk.L, beat.back);
    }
    // A hand taken by a visitor brings the mesh with it, however far along it was.
    this.mesh = hold
      ? Math.min(1, this.mesh + 0.05)
      : this.left
        ? this.mesh
        : seconds < 0
          ? Math.max(0, this.mesh - 0.04)
          : beat.mesh;
    const { wrist, keys } = this.wren.paint({
      frame,
      right,
      left,
      mesh: this.mesh,
    });
    this.wrist = wrist;
    this.flop *= 0.86;
    if (!hold && seconds >= 0 && beat.held === 0 && this.clock.playing)
      this.grip = null;

    const { root, sliders } = this.parts;
    const [x, y] = this.wren.toPage(wrist);
    const { style } = root;
    style.setProperty("--x", `${x.toFixed(1)}px`);
    style.setProperty("--y", `${y.toFixed(1)}px`);
    style.setProperty("--ring", (kept ? 1 : beat.ring).toFixed(3));
    style.setProperty("--reach", beat.reach.toFixed(3));
    style.setProperty("--pointer", (grip ? 0 : beat.pointer).toFixed(3));
    for (const [name, slider] of Object.entries(sliders))
      slider.style.setProperty(
        "--value",
        keys[name as keyof WrenRig.Keys].toFixed(3)
      );
  }

  private at(event: PointerEvent): WrenRig.Point {
    const { left, top } = this.parts.root.getBoundingClientRect();
    return this.wren.toDrawing(event.clientX - left, event.clientY - top);
  }

  private press(event: PointerEvent) {
    if (event.button !== 0 || !this.wren.ready) return;
    event.preventDefault();
    this.parts.handle.setPointerCapture(event.pointerId);
    const [x, y] = this.at(event);
    this.take([this.wrist[0] - x, this.wrist[1] - y], x);
    this.drag(event);
  }

  /** Enter takes her hand and lets it go; the arrows move it in between. */
  private key(event: KeyboardEvent) {
    const { key } = event;
    const step = STEPS[key];
    const toggles = key === "Enter" || key === " ";
    if (!this.wren.ready || !(toggles || (this.hold && step))) return;
    event.preventDefault();
    const [x, y] = this.wrist;
    if (step) this.pull([x + step[0], y + step[1]], x + step[0]);
    else if (event.repeat) return;
    else if (this.hold) this.release();
    else {
      this.take([0, 0], x);
      this.pull([x, y], x);
    }
  }

  private take(hold: WrenRig.Point, x: number) {
    this.hold = hold;
    this.left = false;
    this.last = x;
    this.parts.root.toggleAttribute("data-held", true);
    this.parts.handle.setAttribute("aria-pressed", "true");
  }

  private drag(event: PointerEvent) {
    if (!this.hold) return;
    const [x, y] = this.at(event);
    this.pull([x + this.hold[0], y + this.hold[1]], x);
  }

  private pull(target: WrenRig.Point, x: number) {
    const from = this.grip ?? { upper: -40, fore: 150 };
    // Twice, because moving the hand also moves the shoulder it hangs from.
    let grip = this.wren.reach(target, WrenStory.drawing(from.fore), from);
    grip = this.wren.reach(target, WrenStory.drawing(grip.fore), grip);
    this.grip = grip;
    this.flop = Math.max(-38, Math.min(38, this.flop - (x - this.last) * 1.1));
    this.last = x;
    this.draw(this.clock.seconds);
  }

  private release() {
    if (!this.hold || !this.grip) return;
    this.hold = null;
    this.parts.root.toggleAttribute("data-held", false);
    this.parts.handle.setAttribute("aria-pressed", "false");
    // A paused scene leaves her arm where it was put.
    this.left = !this.clock.playing;
    if (!this.left) this.clock.seek(WrenStory.after(this.grip.fore));
  }
}

export namespace WrenStage {
  export type Parts = {
    root: HTMLElement;
    canvas: HTMLCanvasElement;
    /** Sits on her wrist. */
    handle: HTMLElement;
    sliders: Record<keyof WrenRig.Keys, HTMLElement>;
  };
}
