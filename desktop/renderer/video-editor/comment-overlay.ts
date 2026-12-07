import type { EditorViewSnapshot } from "@nothing-sdk/n4-editor/viewer";
import type { CommentAnchor } from "./comment-capture";
import {
  CommentGeometry,
  type CommentBounds,
  type CommentBox,
  type CommentPoint,
} from "./comment-geometry";

type FrameIdentity = Pick<
  EditorViewSnapshot,
  "sessionId" | "revision" | "frame"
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

export function mountCommentOverlay(
  shell: HTMLElement,
  inspect: { preview(): FrameIdentity | undefined },
  signal: AbortSignal
) {
  // The mounted video editor provides all overlay and preview elements.
  const query = (role: string) =>
    shell.querySelector<HTMLElement>(`[data-role="${role}"]`)!;
  const overlay = query("comment-overlay");
  const composer = query("comment-composer");
  const marker = query("comment-mark");
  const region = query("comment-region");
  const regionOrigin = query("comment-region-origin");
  const picture = query("preview");
  const viewport = query("viewport");
  let draft: OverlayDraft | undefined;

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
    if (!draft || composer.hidden) return;
    const shellBounds = shell.getBoundingClientRect();
    const { at, pictureSize, point, region: pixels, end } = draft.anchor;
    let anchor = at;
    let outline: CommentBox | undefined;
    let regionStart: CommentPoint | undefined;
    let direction: DragDirection | undefined;
    let visible: boolean | undefined = true;
    if (pictureSize) {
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
  resize.observe(composer);
  const pictureChanges = new MutationObserver(layoutDraft);
  pictureChanges.observe(picture, {
    attributeFilter: ["style", "data-frame", "data-revision"],
  });
  window.addEventListener("resize", layoutDraft, { signal });
  signal.addEventListener(
    "abort",
    () => {
      resize.disconnect();
      pictureChanges.disconnect();
      overlay.hidePopover();
    },
    { once: true }
  );

  return {
    showDraft(value?: OverlayDraft) {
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
      composer.hidden = marker.hidden = true;
      showOverlay();
      showRegion(box, start);
    },
  };
}
