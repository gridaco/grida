const COMMIT_DISTANCE = 72;
const AXIS_RATIO = 1.5;
const POINTER_SLOP = 6;

const VELOCITY_WINDOW_MS = 64;
const PROJECTION_MS = 100;
const REVERSE_SPEED_PX_PER_MS = 0.12;
const CATCH_REVERSAL_DISTANCE = 2;
const SETTLE_MS = 180;

type Axis = "horizontal" | "vertical";
type Settling = Readonly<{
  phase: "settling";
  target: "restore" | "commit";
  progress: 0 | 1;
  from: number;
  duration: number;
  easing: string;
}>;
type Motion =
  | Readonly<{ phase: "ready"; progress: number }>
  | Settling
  | Readonly<{ phase: "committed"; progress: 1 }>;

/** The chat list's gesture decisions. Callers supply input and monotonic time. */
export class ChatListSwipe {
  private motion: Motion = { phase: "ready", progress: 0 };
  private readonly direction: 1 | -1;
  private scrollWidth = 0;
  private caughtPosition: number | undefined;
  private ignoreScroll = false;
  private pointer: {
    id: number;
    x: number;
    y: number;
    width: number;
    axis: Axis | null;
  } | null = null;
  private lastMove = { time: 0, position: 0, velocity: 0 };
  private suppressClick = false;

  constructor(direction: "ltr" | "rtl") {
    this.direction = direction === "rtl" ? -1 : 1;
  }

  get state(): Motion {
    return this.motion;
  }

  /** Catch the committed animation at its displayed position before the new wheel delta. */
  interruptCommit(
    progress: number,
    width: number,
    time: number
  ): number | null {
    if (this.motion.phase !== "settling" || this.motion.target !== "commit")
      return null;
    progress = Math.max(0, Math.min(1, progress));
    this.scrollWidth = Math.max(1, width);
    const position = progress * this.scrollWidth;
    this.caughtPosition = position;
    this.lastMove = { time, position, velocity: 0 };
    this.ignoreScroll = false;
    this.motion = { phase: "ready", progress };
    return this.direction * position;
  }

  /** Browser scrolling owns the bounds, axis and lifetime of a trackpad swipe. */
  scrollTo(offset: number, width: number, time: number): void {
    if (!offset && !this.scrollWidth) return;
    if (this.motion.phase !== "ready" || this.pointer) this.ignoreScroll = true;
    if (this.ignoreScroll) return;
    if (!this.scrollWidth) this.lastMove = { time, position: 0, velocity: 0 };
    this.scrollWidth = Math.max(1, width);
    this.move(offset * this.direction, this.scrollWidth, time);
  }

  /** Commit at the first inertial sample when the browser identifies one. */
  momentum(time: number): void {
    if (!this.scrollWidth || this.ignoreScroll) return;
    this.settle(this.scrollWidth, time);
    this.ignoreScroll = true;
  }

  endScroll(time: number): void {
    if (this.scrollWidth && !this.ignoreScroll)
      this.settle(this.scrollWidth, time);
    this.scrollWidth = 0;
    this.caughtPosition = undefined;
    this.ignoreScroll = false;
    if (!this.pointer) this.lastMove = { time, position: 0, velocity: 0 };
  }

  beginPointer(
    id: number,
    x: number,
    y: number,
    now: number,
    width: number
  ): boolean {
    if (this.motion.phase !== "ready" || this.pointer || this.scrollWidth > 0) {
      this.suppressClick = true;
      return false;
    }

    this.lastMove = { time: now, position: 0, velocity: 0 };
    this.pointer = { id, x, y, width: Math.max(1, width), axis: null };
    this.suppressClick = false;
    return true;
  }

  movePointer(id: number, x: number, y: number, time: number): void {
    const gesture = this.pointer;
    if (gesture?.id !== id) return;
    const horizontal = (gesture.x - x) * this.direction;
    const vertical = gesture.y - y;
    if (gesture.axis === null) {
      if (Math.hypot(horizontal, vertical) <= POINTER_SLOP) return;
      gesture.axis = this.axis(horizontal, vertical);
    }
    if (gesture.axis === "horizontal")
      this.move(horizontal, gesture.width, time);
  }

  endPointer(id: number, x: number, y: number, time: number): void {
    const gesture = this.pointer;
    if (gesture?.id !== id) return;
    this.movePointer(id, x, y, time);
    this.pointer = null;
    if (gesture.axis === null) return;
    this.suppressClick = true;
    if (gesture.axis === "horizontal") {
      this.settle(gesture.width, time);
    }
  }

  cancelPointer(id: number): void {
    if (this.pointer?.id !== id) return;
    const { width } = this.pointer;
    this.pointer = null;
    this.suppressClick = true;
    this.settle(width, 0, true);
  }

  /** Pointer releases after a drag cannot activate the backdrop as a click. */
  consumePointerClick(): boolean {
    const suppress = this.suppressClick;
    this.suppressClick = false;
    return suppress;
  }

  /** Only the current settle can commit, and it can do so once. */
  finishSettling(settling: Settling): boolean {
    if (this.motion !== settling) return false;
    if (settling.target === "commit") {
      this.motion = { phase: "committed", progress: 1 };
      return true;
    }
    this.motion = { phase: "ready", progress: 0 };
    return false;
  }

  private axis(x: number, y: number): Axis {
    return Math.abs(x) > Math.abs(y) * AXIS_RATIO ? "horizontal" : "vertical";
  }

  private move(distance: number, width: number, time: number): number {
    const bounded = Math.max(0, Math.min(width, distance));
    const progress = bounded / width;
    if (progress !== this.motion.progress) {
      const elapsed = time - this.lastMove.time;
      const delta = bounded - this.lastMove.position;
      const velocity =
        elapsed > 0
          ? delta / elapsed
          : delta < 0
            ? Math.min(0, this.lastMove.velocity)
            : this.lastMove.velocity;
      this.lastMove = { time, position: bounded, velocity };
      this.motion = { phase: "ready", progress };
    }
    return bounded;
  }

  private settle(width: number, time: number, cancelled = false): void {
    const position = this.motion.progress * width;
    // A held drawer comes to rest; reversing uses the new direction immediately.
    const recency = Math.max(
      0,
      1 - (time - this.lastMove.time) / VELOCITY_WINDOW_MS
    );
    const velocity = cancelled ? 0 : this.lastMove.velocity * recency;
    // A deliberate reversal can restore even near the committed edge.
    const commit =
      !cancelled &&
      velocity > -REVERSE_SPEED_PX_PER_MS &&
      (this.caughtPosition === undefined ||
        this.caughtPosition - position < CATCH_REVERSAL_DISTANCE) &&
      position > 0 &&
      (position === width ||
        position + velocity * PROJECTION_MS >=
          Math.min(COMMIT_DISTANCE, width));
    if (!commit && position === 0) return;
    const remaining = (commit ? width : 0) - position;
    this.motion = {
      phase: "settling",
      target: commit ? "commit" : "restore",
      progress: commit ? 1 : 0,
      from: this.motion.progress,
      duration: remaining === 0 ? 0 : SETTLE_MS,
      easing: remaining === 0 ? "linear" : releaseCurve(velocity / remaining),
    };
  }
}

// Sample a critically damped spring once at release. Velocity is expressed as
// fractions of the remaining distance per millisecond, so its initial slope
// matches the finger even when the same target is approached at different speeds.
function releaseCurve(velocity: number): string {
  const rate = 8 / SETTLE_MS;
  const stops = Array.from({ length: 33 }, (_, index) => {
    if (index === 32) return 1;
    const t = (index * SETTLE_MS) / 32;
    return Number(
      (1 - (1 + (rate - velocity) * t) * Math.exp(-rate * t)).toFixed(5)
    );
  });
  return `linear(${stops.join(",")})`;
}
