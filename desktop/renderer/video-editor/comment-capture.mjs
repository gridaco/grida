import { imageData } from "@nothing-sdk/n4-editor/preview";
import { sameEditorTarget } from "@nothing-sdk/n4-editor/types";

export function pictureContains(snapshot, [x, y]) {
  const { left, right, top, bottom } = snapshot.bounds;
  return x >= left && x < right && y >= top && y < bottom;
}

export function commentRegion(start, end, bounds) {
  const left = Math.max(bounds.left, Math.min(start[0], end[0]));
  const top = Math.max(bounds.top, Math.min(start[1], end[1]));
  const right = Math.min(bounds.right, Math.max(start[0], end[0]));
  const bottom = Math.min(bounds.bottom, Math.max(start[1], end[1]));
  if (left < right && top < bottom)
    return new DOMRect(left, top, right - left, bottom - top);
}

function pictureRegion(snapshot, size, start, end) {
  const box = commentRegion(start, end, snapshot.bounds);
  if (!box) return;
  const from = [box.left, box.top];
  const to = [box.right, box.bottom];
  const [x1, y1] = snapshot.toPicture(from).map(Math.floor);
  const [x2, y2] = snapshot.toPicture(to).map(Math.ceil);
  const x = Math.max(0, x1);
  const y = Math.max(0, y1);
  const width = Math.min(size[0], x2) - x;
  const height = Math.min(size[1], y2) - y;
  if (width > 0 && height > 0)
    return {
      region: [x, y, width, height],
      end: snapshot.toPicture([
        end[0] < start[0] ? box.left : box.right,
        end[1] < start[1] ? box.top : box.bottom,
      ]),
    };
}

function rasterRegion(picture, size, [x, y, width, height]) {
  const scaleX = picture.width / size[0];
  const scaleY = picture.height / size[1];
  const left = Math.floor(x * scaleX);
  const top = Math.floor(y * scaleY);
  const right = Math.min(picture.width, Math.ceil((x + width) * scaleX));
  const bottom = Math.min(picture.height, Math.ceil((y + height) * scaleY));
  return [left, top, right - left, bottom - top];
}

async function captureImage(picture, region) {
  const [x, y, width, height] = region ?? [0, 0, picture.width, picture.height];
  const scale = Math.min(1, 640 / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const graphics = canvas.getContext("2d");
  if (!graphics) return;
  const bitmap = await createImageBitmap(
    imageData(picture),
    x,
    y,
    width,
    height,
    {
      resizeWidth: canvas.width,
      resizeHeight: canvas.height,
    }
  );
  try {
    graphics.drawImage(bitmap, 0, 0);
  } finally {
    bitmap.close();
  }
  const image = await new Promise((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", 0.8)
  );
  if (image?.type === "image/jpeg" && image.size <= 300_000)
    return new File([image], "Video frame.jpg", { type: image.type });
}

function describeTargets(timeline, hit, selections) {
  if (!hit) return [];
  const match = selections.some(
    (target) =>
      sameEditorTarget(hit, target) ||
      (target.kind === "layer" &&
        hit.kind === "layer" &&
        target.occurrence === hit.occurrence &&
        target.layers.length < hit.layers.length &&
        target.layers.every((layer, index) => layer === hit.layers[index]))
  );
  return (match ? selections : [hit]).slice(0, 8).flatMap((target) => {
    if (target.kind !== "layer" && target.kind !== "placement") return [];
    const detail = timeline.describeTarget(target);
    return [detail ?? target];
  });
}

export async function captureVideoComment({
  inspect,
  timeline,
  media,
  project,
  surface,
  start,
  end,
  preview,
}) {
  let snapshot;
  let detail;
  let image;
  let label;
  let anchor = { at: start };

  if (surface === "preview") {
    snapshot = preview ?? inspect.preview();
    if (
      !snapshot ||
      !inspect.isCurrent(snapshot) ||
      !pictureContains(snapshot, start)
    )
      return;
    const { picture, selections } = snapshot;
    const size = snapshot.pictureSize ?? [picture.width, picture.height];
    const point = snapshot.toPicture(start);
    let crop;
    if (end) {
      const capturedRegion = pictureRegion(snapshot, size, start, end);
      if (!capturedRegion) return;
      const { region, end: regionEnd } = capturedRegion;
      detail = { pictureSize: size, region };
      anchor = { at: start, pictureSize: size, point, region, end: regionEnd };
      crop = rasterRegion(picture, size, region);
      label = `Region at frame ${snapshot.frame}`;
    } else {
      const result = await inspect.hitPreview(snapshot, point);
      if (!result) return;
      const layer = result.hits[0];
      const hit = layer
        ? { kind: "layer", ...layer }
        : result.fallbackPlacement && {
            kind: "placement",
            occurrence: result.fallbackPlacement,
          };
      const targets = describeTargets(timeline, hit, selections);
      detail = { pictureSize: size, point: point.map(Math.floor), targets };
      anchor = { at: start, pictureSize: size, point };
      label = targets[0]?.name ?? `Preview frame ${snapshot.frame}`;
    }
    image = await captureImage(picture, crop).catch(() => undefined);
  } else if (surface === "timeline") {
    const at = inspect.timelineAt(start);
    if (!at) return;
    snapshot = at.document;
    const hit = at.hit;
    if (hit.kind === "clip" || hit.kind === "edge") {
      const targets = describeTargets(
        timeline,
        { kind: "placement", occurrence: hit.clip.placement.path },
        snapshot.selections
      );
      detail = { timelineFrame: at.frame, targets };
      label = targets[0]?.name ?? `Timeline frame ${at.frame}`;
    } else if (hit.kind === "time") {
      detail = { timelineFrame: hit.frame };
      label = `Timeline frame ${hit.frame}`;
    } else return;
  } else if (surface === "media") {
    const at = media?.itemAt(start);
    snapshot = inspect.document();
    if (!at || !snapshot) return;
    const { source, name, kind } = at.item;
    detail = { source, name, mediaKind: kind, sourceFrame: at.sourceFrame };
    label = name;
  }

  if (!snapshot || !inspect.isCurrent(snapshot)) return;
  const context = JSON.stringify(
    {
      project,
      surface,
      revision: snapshot.revision,
      scope: snapshot.scope,
      projectFrame: snapshot.frame,
      fps: snapshot.fps,
      ...detail,
    },
    (_, value) => (typeof value === "string" ? value.slice(0, 500) : value)
  );
  return { snapshot, label, context, image, anchor };
}
