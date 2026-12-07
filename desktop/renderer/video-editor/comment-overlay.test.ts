import { afterEach, expect, test, vi } from "vitest";
import { mountCommentOverlay } from "./comment-overlay";

class Rect {
  constructor(
    readonly left: number,
    readonly top: number,
    readonly width: number,
    readonly height: number
  ) {}

  get right() {
    return this.left + this.width;
  }

  get bottom() {
    return this.top + this.height;
  }
}

afterEach(() => vi.unstubAllGlobals());

test("keeps a committed off-stage region and its endpoints in the viewport as the stage pans", () => {
  class Observer {
    observe() {}
    disconnect() {}
  }
  const window = new EventTarget();
  vi.stubGlobal("window", window);
  vi.stubGlobal("DOMRect", Rect);
  vi.stubGlobal("MutationObserver", Observer);
  vi.stubGlobal("ResizeObserver", Observer);

  const element = () => ({ hidden: true, style: {} });
  const viewport = new Rect(0, 0, 360, 240);
  let stage = new Rect(100, 60, 160, 100);
  const frame = { sessionId: "film", revision: 1, frame: 20 };
  const marker = { ...element(), offsetWidth: 26 };
  const region = element();
  const origin = element();
  const nodes: Record<string, unknown> = {
    "comment-overlay": {
      matches: () => false,
      showPopover() {},
      hidePopover() {},
    },
    "comment-composer": { ...element(), offsetWidth: 90, offsetHeight: 45 },
    "comment-mark": marker,
    "comment-region": region,
    "comment-region-origin": origin,
    preview: { getBoundingClientRect: () => stage },
    viewport: { getBoundingClientRect: () => viewport },
  };
  const shell = {
    getBoundingClientRect: () => viewport,
    querySelector: (selector: string) => nodes[selector.split('"')[1]],
  };
  const lifetime = new AbortController();
  try {
    const overlay = mountCommentOverlay(
      shell as unknown as HTMLElement,
      { preview: () => frame },
      lifetime.signal
    );
    overlay.showDraft({
      snapshot: frame,
      anchor: {
        at: [40, 90],
        pictureSize: [160, 100],
        point: [-60, 30],
        end: [210, 85],
        region: [-60, 30, 270, 55],
      },
    });
    expect(region).toEqual({
      hidden: false,
      style: { left: "40px", top: "90px", width: "270px", height: "55px" },
    });
    expect(origin).toEqual({
      hidden: false,
      style: { left: "40px", top: "90px" },
    });
    expect(marker).toMatchObject({
      hidden: false,
      style: { left: "310px", top: "145px" },
    });

    stage = new Rect(160, 60, 160, 100);
    window.dispatchEvent(new Event("resize"));
    expect(region.style).toMatchObject({ left: "100px", width: "260px" });
    expect(origin).toMatchObject({ hidden: false, style: { left: "100px" } });
    expect(marker).toMatchObject({ hidden: false, style: { left: "360px" } });

    stage = new Rect(370, 60, 160, 100);
    window.dispatchEvent(new Event("resize"));
    expect(region.hidden).toBe(true);
    expect(origin.hidden).toBe(true);
    expect(marker.hidden).toBe(true);
  } finally {
    lifetime.abort();
  }
});
