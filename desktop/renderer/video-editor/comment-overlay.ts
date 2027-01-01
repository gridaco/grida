import type { TimelineController } from "@nothing-sdk/editor/timeline";
import type {
  EditorViewInspection,
  EditorViewSnapshot,
} from "@nothing-sdk/editor/viewer";
import type { CommentAnchor, TimelineCommentRange } from "./comment-capture";
import {
  CommentGeometry,
  type CommentBounds,
  type CommentBox,
  type CommentPoint,
} from "./comment-geometry";

type FrameIdentity = Pick<
  EditorViewSnapshot,
  "sessionId" | "revision" | "frame" | "scope"
>;
type OverlayDraft = { anchor: CommentAnchor; snapshot: FrameIdentity };
type DragDirection = [rightward: boolean, downward: boolean];

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

function clampPoint([x, y]: CommentPoint, bounds: CommentBounds): CommentPoint {
  return [
    clamp(x, bounds.left, bounds.right),
    clamp(y, bounds.top, bounds.bottom),
  ];
}

function preferredPosition(
  preferred: number,
  alternate: number,
  min: number,
  max: number
) {
  if (preferred >= min && preferred <= max) return preferred;
  return alternate >= min && alternate <= max ? alternate : preferred;
}

const RANGE_STROKE = 2;

function paintTimelineRange(
  canvas: HTMLCanvasElement,
  plot: DOMRect,
  [start, end]: [number, number],
  bodyTop: number
) {
  const accent = getComputedStyle(canvas).getPropertyValue("--comment-accent");
  // Keep the bitmap plot-sized as the range moves. Snap all edges to device pixels.
  const ratio = window.devicePixelRatio;
  const px = (value: number) => Math.round(value * ratio);
  const width = px(plot.width);
  const height = px(plot.height);
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  canvas.style.width = `${plot.width}px`;
  canvas.style.height = `${plot.height}px`;

  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const left = px(start);
  const right = px(end);
  const span = right - left;
  const ruler = Math.min(px(bodyTop), height);
  const stroke = Math.min(px(RANGE_STROKE), span);

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = accent;
  ctx.globalAlpha = 0.26;
  ctx.fillRect(left, 0, span, ruler);
  ctx.globalAlpha = 0.12;
  ctx.fillRect(left, ruler, span, height - ruler);
  ctx.globalAlpha = 1;
  ctx.fillRect(left, 0, span, stroke);
  ctx.fillRect(left, 0, stroke, height);
  ctx.fillRect(right - stroke, 0, stroke, height);
}

export function mountCommentOverlay(
  shell: HTMLElement,
  inspect: Pick<EditorViewInspection, "isCurrent"> & {
    preview(): FrameIdentity | undefined;
  },
  signal: AbortSignal,
  timeline: Pick<
    TimelineController,
    "layout" | "shownScope" | "markBounds" | "subscribe"
  >
) {
  // The mounted video editor provides all overlay and preview elements.
  const query = <T extends HTMLElement = HTMLElement>(role: string) =>
    shell.querySelector<T>(`[data-role="${role}"]`)!;
  const overlay = query("comment-overlay");
  const composer = query("comment-composer");
  const marker = query("comment-mark");
  const region = query("comment-region");
  const regionOrigin = query("comment-region-origin");
  const plot = query("timeline-plot");
  const band = query<HTMLCanvasElement>("comment-time-range");
  const picture = query("preview");
  const viewport = query("viewport");
  let draft: OverlayDraft | undefined;
  let drag:
    | { range: TimelineCommentRange; backward: boolean; scope: string }
    | undefined;

  function position(element: HTMLElement, x: number, y: number) {
    element.style.left = `${x}px`;
    element.style.top = `${y}px`;
  }

  function showRegion(box: CommentBox | undefined, start?: CommentPoint) {
    region.hidden = !box;
    regionOrigin.hidden = !box || !start;
    if (!box) return;
    position(region, box.left, box.top);
    region.style.width = `${box.width}px`;
    region.style.height = `${box.height}px`;
    if (start) position(regionOrigin, ...start);
  }

  // markBounds uses the mounted plot's CSS pixels and clips to its visible span.
  function showRange(
    { startFrame, endFrameExclusive }: TimelineCommentRange,
    backward: boolean,
    atY?: number
  ) {
    const span = timeline.markBounds([startFrame, endFrameExclusive]);
    band.hidden = !span;
    regionOrigin.hidden = !drag || !span;
    if (!span) return;
    const bounds = plot.getBoundingClientRect();
    const { bodyTop } = timeline.layout();
    const left = bounds.left + span[0];
    const right = bounds.left + span[1];
    paintTimelineRange(band, bounds, span, bodyTop);
    position(band, bounds.left, bounds.top);
    if (drag)
      position(
        regionOrigin,
        backward ? right : left,
        bounds.top + RANGE_STROKE / 2
      );
    return [
      backward ? left : right,
      clamp(atY ?? bounds.top, bounds.top + bodyTop, bounds.bottom),
    ] as CommentPoint;
  }

  function placeComposer(
    [x, y]: CommentPoint,
    bounds: CommentBox,
    direction?: DragDirection
  ) {
    const gap = 8;
    composer.style.maxWidth = `${Math.max(0, bounds.width - gap * 2)}px`;
    const { offsetWidth: width, offsetHeight: height } = composer;
    const markerSize = marker.offsetWidth;
    const right = x + markerSize + gap;
    const left = x - width - gap;
    const above = y - markerSize - height - gap;
    const below = y + gap;
    const minX = bounds.left + gap;
    const maxX = bounds.right - width - gap;
    const minY = bounds.top + gap;
    const maxY = bounds.bottom - height - gap;
    if (direction) {
      const [rightward, downward] = direction;
      const leftEdge = rightward
        ? preferredPosition(right, left, minX, maxX)
        : preferredPosition(left, right, minX, maxX);
      const topEdge = downward
        ? preferredPosition(below, above, minY, maxY)
        : preferredPosition(above, below, minY, maxY);
      position(
        composer,
        clamp(leftEdge, minX, maxX),
        clamp(topEdge, minY, maxY)
      );
      return;
    }

    const fitsRight = right <= maxX;
    const fitsLeft = left >= minX;
    const top =
      fitsRight || fitsLeft
        ? y - (markerSize + height) / 2
        : above >= minY
          ? above
          : below;
    position(
      composer,
      clamp(fitsRight ? right : fitsLeft ? left : x - width / 2, minX, maxX),
      clamp(top, minY, maxY)
    );
  }

  function layoutDraft() {
    if (drag) {
      if (drag.scope === timeline.shownScope)
        showRange(drag.range, drag.backward);
      else band.hidden = regionOrigin.hidden = true;
      return;
    }
    if (!draft || composer.hidden) return;
    const shellBounds = shell.getBoundingClientRect();
    const {
      at,
      pictureSize,
      point,
      region: pixels,
      end,
      timelineRange,
      backward,
    } = draft.anchor;
    let anchor = at;
    let outline: CommentBox | undefined;
    let regionStart: CommentPoint | undefined;
    let direction: DragDirection | undefined;
    let visible: boolean | undefined = true;
    if (timelineRange) {
      const current =
        draft.snapshot.scope === timeline.shownScope &&
        inspect.isCurrent(draft.snapshot);
      const endpoint = current
        ? showRange(timelineRange, !!backward, at[1])
        : undefined;
      band.hidden = !endpoint;
      visible = !!endpoint;
      if (endpoint) anchor = endpoint;
      direction = [!backward, false];
    } else if (pictureSize) {
      const frame = picture.getBoundingClientRect();
      const viewportBounds = viewport.getBoundingClientRect();
      const toClient = ([x, y]: CommentPoint): CommentPoint => [
        frame.left + (x * frame.width) / pictureSize[0],
        frame.top + (y * frame.height) / pictureSize[1],
      ];
      const current = inspect.preview();
      const onFrame =
        current &&
        current.sessionId === draft.snapshot.sessionId &&
        current.revision === draft.snapshot.revision &&
        current.frame === draft.snapshot.frame;
      if (pixels) {
        const [x, y, width, height] = pixels;
        anchor = clampPoint(toClient(end), viewportBounds);
        direction = [end[0] >= point[0], end[1] >= point[1]];
        if (onFrame) {
          outline = CommentGeometry.stageRegion(
            toClient([x, y]),
            toClient([x + width, y + height]),
            viewportBounds,
            frame
          );
          if (outline)
            regionStart = clampPoint(toClient(point), viewportBounds);
        }
        visible = Boolean(outline);
      } else {
        const bounds = CommentGeometry.clip(
          [frame.left, frame.top],
          [frame.right, frame.bottom],
          viewportBounds
        );
        anchor = toClient(point);
        visible = onFrame && bounds && CommentGeometry.contains(bounds, anchor);
        if (bounds) anchor = clampPoint(anchor, bounds);
      }
    }

    showRegion(outline, regionStart);
    marker.hidden =
      !visible || (!pixels && !CommentGeometry.contains(shellBounds, anchor));
    position(marker, ...anchor);
    placeComposer(anchor, shellBounds, direction);
  }

  function showOverlay() {
    if (!overlay.matches(":popover-open")) overlay.showPopover();
  }

  const resize = new ResizeObserver(layoutDraft);
  resize.observe(shell);
  resize.observe(viewport);
  resize.observe(plot);
  resize.observe(composer);
  const unsubscribe = timeline.subscribe(() => {
    if (drag || draft?.anchor.timelineRange) layoutDraft();
  });
  const pictureChanges = new MutationObserver(layoutDraft);
  pictureChanges.observe(picture, {
    attributeFilter: ["style", "data-frame", "data-revision"],
  });
  window.addEventListener("resize", layoutDraft, { signal });
  signal.addEventListener(
    "abort",
    () => {
      resize.disconnect();
      unsubscribe();
      pictureChanges.disconnect();
      overlay.hidePopover();
    },
    { once: true }
  );

  return {
    showDraft(value?: OverlayDraft) {
      drag = undefined;
      band.hidden = true;
      draft = value;
      composer.hidden = !draft;
      if (draft) {
        showOverlay();
        layoutDraft();
      } else {
        overlay.hidePopover();
      }
    },
    drawRegion(box: CommentBox, start?: CommentPoint) {
      drag = undefined;
      band.hidden = composer.hidden = marker.hidden = true;
      showOverlay();
      showRegion(box, start);
    },
    drawTimelineRange(range: TimelineCommentRange, backward: boolean) {
      drag = { range, backward, scope: timeline.shownScope };
      region.hidden = composer.hidden = marker.hidden = true;
      showOverlay();
      layoutDraft();
    },
  };
}
