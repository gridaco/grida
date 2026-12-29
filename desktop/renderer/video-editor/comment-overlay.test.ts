import { afterEach, expect, test, vi } from "vitest";
import { TimelineController } from "@nothing-sdk/editor/timeline";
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

function fixture(devicePixelRatio = 1) {
  class Observer {
    observe() {}
    disconnect() {}
  }
  const window = Object.assign(new EventTarget(), { devicePixelRatio });
  vi.stubGlobal("window", window);
  vi.stubGlobal("getComputedStyle", () => ({
    getPropertyValue: (key: string) =>
      key === "--comment-accent" ? "blue" : "",
  }));
  vi.stubGlobal("DOMRect", Rect);
  vi.stubGlobal("MutationObserver", Observer);
  vi.stubGlobal("ResizeObserver", Observer);

  const element = () => ({ hidden: true, style: {} });
  const viewport = new Rect(0, 0, 360, 240);
  let stage = new Rect(100, 60, 160, 100);
  const frame = { sessionId: "film", revision: 1, frame: 20, scope: "root" };
  const plot = new Rect(64, 140, 296, 100);
  const timeline = new TimelineController(
    {
      name: "Film",
      duration: 144,
      fps: [24, 1],
      placements: [],
      definitions: {},
      fontReport: { missingFamilies: [] },
    },
    () => {},
    undefined,
    undefined,
    0
  );
  timeline.usePlotLayout();
  timeline.resize(plot.width, plot.height);
  timeline.fit();
  const fills: { alpha: number; rect: number[] }[] = [];
  const context = {
    fillStyle: "",
    globalAlpha: 1,
    clearRect() {
      fills.length = 0;
    },
    fillRect(...rect: number[]) {
      fills.push({ alpha: this.globalAlpha, rect });
    },
  };
  const band = { ...element(), width: 0, height: 0, getContext: () => context };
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
    "comment-time-range": band,
    "timeline-plot": { getBoundingClientRect: () => plot },
    preview: { getBoundingClientRect: () => stage },
    viewport: { getBoundingClientRect: () => viewport },
  };
  const shell = {
    getBoundingClientRect: () => viewport,
    querySelector: (selector: string) => nodes[selector.split('"')[1]],
  };
  const lifetime = new AbortController();
  const overlay = mountCommentOverlay(
    shell as unknown as HTMLElement,
    {
      preview: () => frame,
      isCurrent: (snapshot) => snapshot.revision === frame.revision,
    },
    lifetime.signal,
    timeline
  );
  return {
    frame,
    marker,
    region,
    origin,
    overlay,
    lifetime,
    band,
    fills,
    plot,
    timeline,
    moveStage(next: Rect) {
      stage = next;
      window.dispatchEvent(new Event("resize"));
    },
  };
}

test("keeps a committed off-stage region and its endpoints in the viewport as the stage pans", () => {
  const { frame, marker, region, origin, overlay, lifetime, moveStage } =
    fixture();
  try {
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

    moveStage(new Rect(160, 60, 160, 100));
    expect(region.style).toMatchObject({ left: "100px", width: "260px" });
    expect(origin).toMatchObject({ hidden: false, style: { left: "100px" } });
    expect(marker).toMatchObject({ hidden: false, style: { left: "360px" } });

    moveStage(new Rect(370, 60, 160, 100));
    expect(region.hidden).toBe(true);
    expect(origin.hidden).toBe(true);
    expect(marker.hidden).toBe(true);
  } finally {
    lifetime.abort();
  }
});

test.each([1, 1.25, 1.5, 2])(
  "the range has matching 2px top and side edges and an open bottom at %sx",
  (ratio) => {
    const { overlay, lifetime, band, fills, plot, timeline } = fixture(ratio);
    try {
      overlay.drawTimelineRange(
        { startFrame: 24, endFrameExclusive: 48 },
        false
      );
      const height = plot.height * ratio;
      const ruler = Math.round(timeline.layout().bodyTop * ratio);
      const left = 56 * ratio;
      const width = 48 * ratio;
      const stroke = Math.round(2 * ratio);
      expect(band).toMatchObject({ width: plot.width * ratio, height });
      expect(band.getContext().fillStyle).toBe("blue");
      expect(fills).toEqual([
        { alpha: 0.26, rect: [left, 0, width, ruler] },
        { alpha: 0.12, rect: [left, ruler, width, height - ruler] },
        { alpha: 1, rect: [left, 0, width, stroke] },
        { alpha: 1, rect: [left, 0, stroke, height] },
        { alpha: 1, rect: [left + width - stroke, 0, stroke, height] },
      ]);
    } finally {
      lifetime.abort();
    }
  }
);

test("a range follows the mounted ruler and clips at the plot while keeping its release edge", () => {
  const { frame, marker, origin, overlay, lifetime, band, fills, timeline } =
    fixture();
  const timelineRange = { startFrame: 24, endFrameExclusive: 48 };
  try {
    overlay.drawTimelineRange(timelineRange, true);
    expect(band).toMatchObject({
      hidden: false,
      style: { left: "64px", top: "140px", width: "296px", height: "100px" },
    });
    expect(marker.hidden).toBe(true);
    expect(origin.style).toMatchObject({ left: "168px" });
    const anchor = {
      at: [121, 190] as [number, number],
      timelineRange,
      backward: true,
    };
    overlay.showDraft({ snapshot: frame, anchor });
    expect(origin.hidden).toBe(true);
    expect(marker).toMatchObject({ hidden: false, style: { left: "120px" } });
    timeline.zoom(0.5, 36);
    expect(fills).toContainEqual({ alpha: 1, rect: [32, 0, 96, 2] });
    timeline.pan(120);
    expect(fills).toContainEqual({ alpha: 1, rect: [0, 0, 8, 2] });
    timeline.pan(140);
    expect(band.hidden).toBe(true);
    expect(marker.hidden).toBe(true);
    timeline.fit();
    expect(band.hidden).toBe(false);
    overlay.showDraft({ snapshot: { ...frame, revision: 0 }, anchor });
    expect(band.hidden).toBe(true);
    overlay.showDraft({ snapshot: frame, anchor: { at: [140, 190] } });
    expect(band.hidden).toBe(true);
    expect(marker.hidden).toBe(false);
  } finally {
    lifetime.abort();
  }
});
