export type Point = { clientX: number; clientY: number };
export type SelectionModifiers = { shiftKey?: boolean; metaKey?: boolean };

type Box = { left: number; top: number; right: number; bottom: number };

export class MediaSelection {
  private selected = new Set<string>();
  private anchor?: string;
  private beforeMarquee?: { selected: Set<string>; anchor?: string };

  get paths(): ReadonlySet<string> {
    return this.selected;
  }

  replace(paths: Iterable<string>) {
    this.selected = new Set(paths);
    this.anchor = this.selected.values().next().value;
  }

  clear(): boolean {
    if (!this.selected.size && this.anchor === undefined) return false;
    this.replace([]);
    return true;
  }

  retain(paths: readonly string[]) {
    const visible = new Set(paths);
    this.selected = new Set(
      [...this.selected].filter((path) => visible.has(path))
    );
    if (this.anchor === undefined || !visible.has(this.anchor))
      this.anchor = this.selected.values().next().value;
  }

  select(
    path: string,
    order: readonly string[],
    { shiftKey, metaKey }: SelectionModifiers = {}
  ) {
    if (shiftKey && this.anchor !== undefined) {
      const start = order.indexOf(this.anchor);
      const end = order.indexOf(path);
      if (start >= 0 && end >= 0) {
        const range = order.slice(
          Math.min(start, end),
          Math.max(start, end) + 1
        );
        this.selected = metaKey
          ? new Set([...this.selected, ...range])
          : new Set(range);
        return;
      }
    }

    this.anchor = path;
    if (metaKey) this.selected = this.toggle(this.selected, [path]);
    else this.selected = new Set([path]);
  }

  selectForContext(path: string): boolean {
    if (this.selected.has(path)) return false;
    this.replace([path]);
    return true;
  }

  beginMarquee() {
    this.beforeMarquee = { selected: this.selected, anchor: this.anchor };
  }

  updateMarquee(
    paths: readonly string[],
    { shiftKey, metaKey }: SelectionModifiers = {}
  ) {
    const base = this.beforeMarquee?.selected;
    if (!base) return;
    if (metaKey) this.selected = this.toggle(base, paths);
    else this.selected = new Set(shiftKey ? [...base, ...paths] : paths);
  }

  endMarquee(commit: boolean) {
    if (!this.beforeMarquee) return;
    if (!commit) {
      this.selected = this.beforeMarquee.selected;
      this.anchor = this.beforeMarquee.anchor;
    } else if (this.anchor === undefined || !this.selected.has(this.anchor))
      this.anchor = this.selected.values().next().value;
    this.beforeMarquee = undefined;
  }

  private toggle(
    base: ReadonlySet<string>,
    paths: readonly string[]
  ): Set<string> {
    const selected = new Set(base);
    for (const path of paths) {
      if (!selected.delete(path)) selected.add(path);
    }
    return selected;
  }

  static passedMarqueeThreshold(start: Point, end: Point): boolean {
    return (
      Math.hypot(end.clientX - start.clientX, end.clientY - start.clientY) >= 4
    );
  }

  static marqueeBounds(
    start: Point,
    end: Point,
    viewport: Box,
    scrollDelta: number
  ): Box {
    const x = Math.max(viewport.left, Math.min(viewport.right, end.clientX));
    const y = Math.max(viewport.top, Math.min(viewport.bottom, end.clientY));
    const startY = start.clientY - scrollDelta;
    return {
      left: Math.min(start.clientX, x),
      right: Math.max(start.clientX, x),
      top: Math.min(startY, y),
      bottom: Math.max(startY, y),
    };
  }

  static marqueeIntersects(box: Box, card: Box): boolean {
    return (
      card.left <= box.right &&
      card.right >= box.left &&
      card.top <= box.bottom &&
      card.bottom >= box.top
    );
  }
}
