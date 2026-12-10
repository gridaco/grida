import type { TimelineController } from "@nothing-sdk/n4-editor/timeline";

/** Keep navigation history in accepted timeline scopes. */
export class TimelineNavigationHistory {
  private readonly scopes: string[];
  private index = 0;
  private requestedIndex: number | undefined;
  private readonly listeners = new Set<() => void>();
  private snapshot;
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly timeline: Pick<
      TimelineController,
      "enter" | "layout" | "subscribe"
    >
  ) {
    const layout = timeline.layout();
    this.scopes = [layout.scopePath];
    this.snapshot = this.readSnapshot(layout);
  }

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    this.unsubscribe ??= this.timeline.subscribe(() => this.sync());
    this.sync();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
      }
    };
  };

  move(direction: -1 | 1) {
    let next = this.index + direction;
    while (next >= 0 && next < this.scopes.length) {
      this.requestedIndex = next;
      if (this.timeline.enter(this.scopes[next])) break;

      // A document edit may have removed a previously visited occurrence.
      this.requestedIndex = undefined;
      this.scopes.splice(next, 1);
      if (direction === -1) this.index--;
      next = this.index + direction;
    }
    this.sync();
  }

  private sync() {
    const layout = this.timeline.layout();
    const { scopePath } = layout;
    if (scopePath !== this.scopes[this.index]) {
      if (
        this.requestedIndex !== undefined &&
        this.scopes[this.requestedIndex] === scopePath
      ) {
        this.index = this.requestedIndex;
      } else {
        this.scopes.splice(this.index + 1);
        this.scopes.push(scopePath);
        this.index++;
      }
      this.requestedIndex = undefined;
    }
    const snapshot = this.readSnapshot(layout);
    if (
      snapshot.layout === this.snapshot.layout &&
      snapshot.canGoBack === this.snapshot.canGoBack &&
      snapshot.canGoForward === this.snapshot.canGoForward
    )
      return;
    this.snapshot = snapshot;
    this.listeners.forEach((listener) => listener());
  }

  private readSnapshot(layout: ReturnType<TimelineController["layout"]>) {
    return {
      layout,
      canGoBack: this.index > 0,
      canGoForward: this.index + 1 < this.scopes.length,
    };
  }
}
