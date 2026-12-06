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
  if (image?.type === "image/jpeg" && image.size > 0 && image.size <= 300_000)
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
  return (match ? selections : [hit]).flatMap((target) => {
    if (target.kind !== "layer" && target.kind !== "placement") return [];
    const detail = timeline.describeTarget(target);
    return detail ? [detail] : [];
  });
}

const textEncoder = new TextEncoder();

function boundContext({ targets, ...context }) {
  // Chat embeds this JSON as text. Leave room for its escaping, the
  // display chip, and first-message guidance within the 16 KiB limit.
  const bounded = { ...context, targets: [], omittedTargets: targets.length };
  const byteLength = (value) =>
    textEncoder.encode(JSON.stringify(JSON.stringify(value))).byteLength;
  const limit = 12 * 1024;
  let remaining = limit - byteLength(bounded);
  if (remaining < 0) {
    delete bounded.scope;
    remaining = limit - byteLength(bounded);
  }
  for (const target of targets) {
    // Subtract the surrounding string quotes and account for a list comma.
    const bytes = byteLength(target) - 2 + (bounded.targets.length ? 1 : 0);
    if (bytes > remaining) continue;
    bounded.targets.push(target);
    remaining -= bytes;
  }
  bounded.omittedTargets -= bounded.targets.length;
  if (!bounded.omittedTargets) delete bounded.omittedTargets;
  return bounded;
}

function commentLabel({
  targets,
  surface,
  region,
  point,
  timelineFrame,
  projectFrame,
}) {
  const [target] = targets;
  const targetName = target?.name?.trim().slice(0, 160);
  if (surface === "media") {
    const name = targetName || "Media";
    return target.sourceFrame === undefined
      ? name
      : `${name} · Source frame ${target.sourceFrame}`;
  }
  const fallback = region
    ? "Picture region"
    : point
      ? "Picture point"
      : "Timeline";
  const name =
    targets.length > 1
      ? `${targets.length} selected items`
      : targetName || fallback;
  return `${name} · Frame ${timelineFrame ?? projectFrame}`;
}

export async function captureVideoComment({
  inspect,
  timeline,
  mediaItem,
  project,
  surface,
  start,
  end,
  preview,
}) {
  let snapshot;
  let detail;
  let image;
  let targets = [];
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
      targets = describeTargets(timeline, hit, selections);
      detail = { pictureSize: size, point: point.map(Math.floor) };
      anchor = { at: start, pictureSize: size, point };
    }
    image = await captureImage(picture, crop).catch(() => undefined);
  } else if (surface === "timeline") {
    const at = inspect.timelineAt(start);
    if (!at) return;
    snapshot = at.document;
    const hit = at.hit;
    if (hit.kind === "clip" || hit.kind === "edge") {
      targets = describeTargets(
        timeline,
        { kind: "placement", occurrence: hit.clip.placement.path },
        snapshot.selections
      );
      detail = { timelineFrame: at.frame };
    } else if (hit.kind === "time") {
      detail = { timelineFrame: hit.frame };
    } else return;
  } else if (surface === "media") {
    const at = mediaItem;
    snapshot = inspect.document();
    if (!at || !snapshot) return;
    const { source, name: itemName, kind } = at.item;
    targets = [
      {
        kind: "media",
        source,
        name: itemName,
        mediaKind: kind,
        sourceFrame: at.sourceFrame,
      },
    ];
  }

  if (!snapshot || !inspect.isCurrent(snapshot)) return;
  const context = boundContext({
    version: 1,
    project: project?.slice(0, 500),
    surface,
    sessionId: snapshot.sessionId,
    revision: snapshot.revision,
    scope: snapshot.scope,
    // Only a preview comment targets the frame in its snapshot.
    ...(surface === "preview" && { projectFrame: snapshot.frame }),
    fps: snapshot.fps,
    targets,
    ...detail,
  });
  if (surface === "media" && !context.targets.length)
    throw new Error("This media target is too large to attach to Chat.");
  return {
    snapshot,
    label: commentLabel(context),
    context: JSON.stringify(context),
    image,
    anchor,
  };
}
