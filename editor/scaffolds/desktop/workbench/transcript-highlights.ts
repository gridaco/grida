import type { TranscriptFind } from "@/lib/agent-chat/transcript-find";

const TEXT = "[data-transcript-text]";
const NORMAL = "grida-chat-find";
const CURRENT = "grida-chat-current";
const LARGE_MESSAGE_MATCHES = 512;
let openPanels = 0;

/** Match across inline Markdown, with the same whitespace rule as the index.
 * Keep an offset per text run, not a mapping entry for every character. */
function ranges(element: HTMLElement, pattern: RegExp) {
  const pieces: { node: Text; start: number; offset: number }[] = [];
  let text = "";
  let space = false;
  function walk(node: Node) {
    if (node instanceof Text) {
      for (const token of node.data.matchAll(/\S+/g)) {
        if (text && (space || token.index > 0)) text += " ";
        pieces.push({ node, start: text.length, offset: token.index });
        text += token[0];
        space = false;
      }
      if (/\s$/.test(node.data)) space = true;
      return;
    }
    if (
      !(node instanceof HTMLElement) ||
      node.matches(
        'button, [hidden], [aria-hidden="true"], [data-transcript-ignore], [data-streamdown="code-block-header"], .sr-only'
      )
    )
      return;
    const block = /^(P|DIV|LI|BLOCKQUOTE|BR|H[1-6]|TD|TH|PRE|TR)$/.test(
      node.tagName
    );
    if (block) space = true;
    for (const child of node.childNodes) walk(child);
    if (block) space = true;
  }
  walk(element);
  // A single paste can contain tens of thousands of one-character
  // matches. Retain offsets, creating live DOM ranges only for nearby lines.
  const offsets: number[] = [];
  pattern.lastIndex = 0;
  for (const match of text.matchAll(pattern))
    offsets.push(match.index, match.index + match[0].length - 1);
  const count = offsets.length / 2;

  function locate(at: number) {
    let lo = 0,
      hi = pieces.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (pieces[mid].start <= at) lo = mid;
      else hi = mid;
    }
    return pieces[lo];
  }
  function at(index: number) {
    const first = offsets[2 * index];
    const last = offsets[2 * index + 1];
    const start = locate(first);
    const end = locate(last);
    const range = element.ownerDocument.createRange();
    range.setStart(start.node, start.offset + first - start.start);
    range.setEnd(end.node, end.offset + last - end.start + 1);
    return range;
  }
  function firstBelow(y: number) {
    let lo = 0,
      hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (at(mid).getBoundingClientRect().bottom < y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  const painted = new Map<number, Range>();
  return { at, count, firstBelow, painted };
}

/** Paint only messages near the viewport. The registry belongs to the whole
 * window, so another pane's ranges must survive this panel closing. */
export class TranscriptHighlights {
  private readonly elements = new Map<string, HTMLElement>();
  private readonly nearby = new Set<HTMLElement>();
  private readonly painted = new Map<HTMLElement, ReturnType<typeof ranges>>();
  private readonly visible: IntersectionObserver;
  private readonly changes: MutationObserver;
  private readonly normal: Highlight;
  private readonly current: Highlight;
  private active?: Range;
  private pattern: RegExp | null = null;
  private frame = 0;
  private pending = false;
  private revealed?: string;
  private headroom = 0;

  constructor(
    private readonly viewport: HTMLElement,
    private readonly panel: HTMLElement,
    private readonly find: TranscriptFind,
    private readonly reveal: (id?: string) => void
  ) {
    openPanels++;
    this.normal = CSS.highlights.get(NORMAL) ?? new Highlight();
    this.current = CSS.highlights.get(CURRENT) ?? new Highlight();
    this.current.priority = 1;
    CSS.highlights.set(NORMAL, this.normal);
    CSS.highlights.set(CURRENT, this.current);
    this.visible = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          const el = target as HTMLElement;
          if (isIntersecting && this.viewport.contains(el)) this.nearby.add(el);
          else this.nearby.delete(el);
        }
        this.schedule();
      },
      { root: viewport, rootMargin: "160px 0px" }
    );
    this.track(viewport, true);
    viewport.addEventListener("scroll", this.onScroll);
    this.changes = new MutationObserver((records) => {
      for (const record of records) {
        const parent =
          record.target instanceof Element
            ? record.target
            : record.target.parentElement;
        const body = parent?.closest<HTMLElement>(TEXT);
        if (body) this.forget(body);
        else {
          record.removedNodes.forEach((el) => this.track(el, false));
          record.addedNodes.forEach((el) => this.track(el, true));
        }
      }
      this.schedule();
    });
    this.changes.observe(viewport, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ["data-transcript-overflow"],
    });
  }

  private track(node: Node, added: boolean) {
    if (!(node instanceof HTMLElement)) return;
    const register = (el: HTMLElement) => {
      const id = el.dataset.transcriptText!;
      if (added) {
        this.elements.set(id, el);
        this.visible.observe(el);
      } else {
        if (this.elements.get(id) === el) this.elements.delete(id);
        this.visible.unobserve(el);
        this.nearby.delete(el);
        this.forget(el);
      }
    };
    if (node.matches(TEXT)) register(node);
    node.querySelectorAll<HTMLElement>(TEXT).forEach(register);
  }

  private forget(el: HTMLElement) {
    for (const range of this.painted.get(el)?.painted.values() ?? [])
      this.normal.delete(range);
    this.painted.delete(el);
  }

  private readonly onScroll = () => {
    for (const list of this.painted.values())
      if (list.count > LARGE_MESSAGE_MATCHES) return this.schedule();
  };

  private paint(el: HTMLElement) {
    let list = this.painted.get(el);
    if (!list) {
      if (!this.find.pattern || !this.find.row(el.dataset.transcriptText!))
        return;
      list = ranges(el, this.find.pattern);
      this.painted.set(el, list);
    }
    const { count, painted, at, firstBelow } = list;
    let first = 0,
      end = count;
    if (count > LARGE_MESSAGE_MATCHES) {
      const view = this.viewport.getBoundingClientRect();
      first = firstBelow(view.top - 160);
      end = firstBelow(view.bottom + 160);
      for (const [i, range] of painted) {
        if (i >= first && i < end) continue;
        this.normal.delete(range);
        painted.delete(i);
      }
    } else if (painted.size) return list;
    for (let i = first; i < end; i++) {
      if (painted.has(i)) continue;
      const range = at(i);
      painted.set(i, range);
      this.normal.add(range);
    }
    return list;
  }

  /** Prefer an actual visible occurrence, including one midway through a long answer. */
  initial() {
    const bounds = this.viewport.getBoundingClientRect();
    let first = Infinity;
    let previous = -1;
    let next = Infinity;
    for (const [id, el] of this.elements) {
      const row = this.find.row(id);
      if (!row) continue;
      const box = el.getBoundingClientRect();
      if (box.bottom < bounds.top)
        previous = Math.max(previous, row.first + row.count - 1);
      else if (box.top > bounds.bottom) next = Math.min(next, row.first);
      else {
        const list = this.paint(el);
        if (!list) continue;
        const i = Math.min(list.firstBelow(bounds.top), row.count);
        if (i > 0) previous = Math.max(previous, row.first + i - 1);
        if (i >= list.count || i >= row.count) continue;
        if (list.at(i).getBoundingClientRect().top < bounds.bottom)
          first = Math.min(first, row.first + i);
        else next = Math.min(next, row.first + i);
      }
    }
    return Number.isFinite(first)
      ? first
      : previous >= 0
        ? previous
        : Number.isFinite(next)
          ? next
          : this.find.total - 1;
  }

  update(navigate: boolean) {
    if (this.pattern !== this.find.pattern) {
      this.pattern = this.find.pattern;
      for (const el of this.painted.keys()) this.forget(el);
    }
    if (navigate) this.pending = true;
    if (!this.find.total) {
      this.pending = false;
      this.setReveal();
      this.clearHeadroom();
    }
    this.schedule();
  }

  private clearHeadroom() {
    if (!this.headroom) return;
    const top = this.viewport.scrollTop;
    this.viewport.style.removeProperty("--chat-find-inset");
    this.viewport.scrollTop = Math.max(0, top - this.headroom);
    this.headroom = 0;
  }

  private setReveal(id?: string) {
    if (this.revealed === id) return false;
    this.revealed = id;
    this.reveal(id);
    return true;
  }

  private schedule() {
    if (!this.frame)
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.draw();
      });
  }

  private draw() {
    const hit = this.find.active;
    const target = hit && this.elements.get(hit.id);
    if (this.active) this.current.delete(this.active);
    this.active = undefined;
    for (const el of this.painted.keys())
      if (el !== target && !this.nearby.has(el)) this.forget(el);
    if (!hit) return;
    for (const el of this.nearby) if (el !== target) this.paint(el);
    if (!target) {
      this.setReveal(hit.id);
      this.pending = true;
      return;
    }
    // A disclosure can move the target (or change the scrollable height).
    // Wait for the expanded layout before measuring its actual text range.
    if (
      this.pending &&
      this.revealed !== hit.id &&
      this.setReveal(
        target.hasAttribute("data-transcript-overflow") ? hit.id : undefined
      )
    ) {
      this.schedule();
      return;
    }
    // A React commit may arrive several frames after the reveal request.
    // Keep the pending scroll until the observer sees the unclipped body.
    if (this.pending && target.dataset.transcriptOverflow === "collapsed")
      return;
    const list = this.paint(target);
    if (!list || hit.occurrence >= list.count) return;
    this.active = list.painted.get(hit.occurrence) ?? list.at(hit.occurrence);
    this.current.add(this.active);
    if (this.pending) {
      this.pending = false;
      this.scroll(this.active);
    }
  }

  private scroll(range: Range) {
    const view = this.viewport.getBoundingClientRect();
    const overlay = this.panel.getBoundingClientRect();
    const rect = range.getBoundingClientRect();
    const top =
      Math.max(
        view.top,
        rect.right > overlay.left ? overlay.bottom : view.top
      ) + 10;
    const bottom = view.bottom - 12;
    if (rect.top < top || rect.bottom > bottom) {
      this.viewport.scrollTop +=
        rect.top < top || rect.height > bottom - top
          ? rect.top - top
          : rect.bottom - bottom;
    }
    // At scrollTop zero there may be no space above the first message.
    // Keep the navigation buttons stationary even in a narrow pane.
    const actual = range.getBoundingClientRect();
    if (
      actual.top < overlay.bottom &&
      actual.right > overlay.left &&
      this.viewport.scrollTop === 0
    ) {
      this.headroom += Math.ceil(top - actual.top);
      this.viewport.style.setProperty(
        "--chat-find-inset",
        this.headroom + "px"
      );
    }
    for (
      let el = range.startContainer.parentElement;
      el && el !== this.viewport;
      el = el.parentElement
    ) {
      if (
        el.scrollWidth <= el.clientWidth ||
        !/auto|scroll/.test(getComputedStyle(el).overflowX)
      )
        continue;
      const box = el.getBoundingClientRect();
      if (actual.left < box.left) el.scrollLeft += actual.left - box.left - 8;
      else if (actual.right > box.right)
        el.scrollLeft += actual.right - box.right + 8;
    }
  }

  dispose() {
    this.clearHeadroom();
    this.viewport.removeEventListener("scroll", this.onScroll);
    this.visible.disconnect();
    this.changes.disconnect();
    cancelAnimationFrame(this.frame);
    for (const el of this.painted.keys()) this.forget(el);
    if (this.active) this.current.delete(this.active);
    if (--openPanels === 0) {
      CSS.highlights.delete(NORMAL);
      CSS.highlights.delete(CURRENT);
    }
  }
}
