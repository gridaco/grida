import type { SkimHold } from "./skim-hold";

type Backdrop = EventTarget & Pick<HTMLElement, "hidden">;
type Point = [number, number];
type ContextKind = "comment" | "media";
type Context = {
  kind: ContextKind;
  readText(): string;
  dismiss(): void;
  close(): void;
};

type ContextLease = { show(): void; release(): void };

export type VideoContextRetarget = {
  target: EventTarget;
  at: Point;
  input: "click" | "contextmenu";
  moveTo(kind: ContextKind, open: (text: string) => void): boolean;
};

/** Owns an editor-scoped backdrop for a contextual interaction's full click. */
export class VideoContextDismissal {
  private readonly entries: (Context & { shown: boolean; release(): void })[] =
    [];
  private readonly handlers = new Set<
    (intent: VideoContextRetarget) => boolean
  >();
  private retargetId = 0;

  constructor(
    private readonly backdrop: Backdrop,
    private readonly skimHold: SkimHold,
    private readonly signal: AbortSignal,
    readonly hitTest: (at: Point) => EventTarget | null,
    private readonly retargetSkim: (target: EventTarget, at: Point) => void
  ) {
    backdrop.hidden = true;
    backdrop.addEventListener(
      "pointerdown",
      (event) => event.preventDefault(),
      { signal }
    );
    backdrop.addEventListener(
      "click",
      (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!this.retarget(event as MouseEvent, "click"))
          this.active()?.dismiss();
      },
      { signal }
    );
    backdrop.addEventListener(
      "contextmenu",
      (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.retarget(event as MouseEvent, "contextmenu");
      },
      { signal }
    );
    signal.addEventListener(
      "abort",
      () => {
        while (this.entries.length) this.entries[0].release();
        this.handlers.clear();
      },
      { once: true }
    );
  }

  private retarget(
    event: MouseEvent,
    input: VideoContextRetarget["input"]
  ): boolean {
    const intent = this.prepareRetarget([event.clientX, event.clientY], input);
    if (!intent) return false;
    for (const handler of this.handlers) if (handler(intent)) return true;
    return false;
  }

  /** A drag can address the underlying surface before the backdrop's click. */
  prepareRetarget(
    at: Point,
    input: VideoContextRetarget["input"]
  ): VideoContextRetarget | undefined {
    const target = this.hitTest(at);
    const from = this.active();
    const id = ++this.retargetId;
    if (!target || !from) return;
    return {
      target,
      at,
      input,
      moveTo: (kind, open) => {
        if (id !== this.retargetId || this.active() !== from) return false;
        this.retargetId++;
        const text = from.readText();
        this.retargetSkim(target, at);
        open(text);
        if (kind !== from.kind) from.close();
        return true;
      },
    };
  }

  owns(target: EventTarget | null): boolean {
    return target === this.backdrop;
  }

  onRetarget(handler: (intent: VideoContextRetarget) => boolean): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  private active() {
    return this.entries.findLast((entry) => entry.shown);
  }

  /** Hold the skim before capturing input, then show the backdrop when needed. */
  begin(context: Context): ContextLease {
    if (this.signal.aborted) return { show() {}, release() {} };
    const releaseSkim = this.skimHold.acquire();
    const entry = {
      ...context,
      shown: false,
      release: () => {
        const index = this.entries.indexOf(entry);
        if (index === -1) return;
        this.entries.splice(index, 1);
        this.backdrop.hidden = !this.active();
        releaseSkim();
      },
    };
    this.entries.push(entry);
    return {
      show: () => {
        const index = this.entries.indexOf(entry);
        if (index === -1 || entry.shown) return;
        entry.shown = true;
        this.entries.splice(index, 1);
        this.entries.push(entry);
        this.backdrop.hidden = false;
      },
      release: entry.release,
    };
  }

  open(context: Context): () => void {
    const lease = this.begin(context);
    lease.show();
    return lease.release;
  }
}
