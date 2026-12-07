import { sameEditorTarget } from "@nothing-sdk/n4-editor/types";
import { CommentGeometry } from "./comment-geometry.mjs";
import { captureCommentImage } from "./comment-image.mjs";

/** @typedef {Pick<import("@nothing-sdk/n4-editor/timeline").Inspection, "placements" | "definitions">} TimelineSources */

export function timelineCommentAt(inspect, start, sidebar) {
  const at = inspect.timelineAt(start);
  if (at) {
    const { hit } = at;
    if (hit.kind === "clip" || hit.kind === "edge" || hit.kind === "time")
      return at;
    if (
      sidebar &&
      hit.kind === "row" &&
      (hit.row.target?.kind === "track" || hit.row.target?.kind === "layer")
    )
      return at;
    return;
  }
  if (!sidebar) return;
  const document = inspect.document();
  return document && { document };
}

function pictureRegion(snapshot, viewport, start, end) {
  const box = CommentGeometry.stageRegion(
    start,
    end,
    viewport,
    snapshot.bounds
  );
  if (!box) return;
  const [x, y] = snapshot.toPicture([box.left, box.top]).map(Math.floor);
  const [right, bottom] = snapshot
    .toPicture([box.right, box.bottom])
    .map(Math.ceil);
  return {
    region: [x, y, right - x, bottom - y],
    end: snapshot.toPicture([
      end[0] < start[0] ? box.left : box.right,
      end[1] < start[1] ? box.top : box.bottom,
    ]),
  };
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

/** Find the authored file of a nested timeline from the public inspection. */
function scopeFile(inspection, scope, projectEntry) {
  if (!scope || scope === "root") return projectEntry;
  const pending = [...(inspection?.placements ?? [])];
  while (pending.length) {
    const placement = pending.pop();
    if (placement.path === scope)
      return inspection.definitions?.[placement.definition]?.file;
    pending.push(...(placement.children ?? []));
  }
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
  omittedTargets = 0,
  surface,
  region,
  point,
  timelineFrame,
  projectFrame,
}) {
  const [target] = targets;
  const targetName = target?.name?.trim().slice(0, 160);
  if (surface === "media") {
    const count = targets.length + omittedTargets;
    if (count > 1) return `${count} selected items`;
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
  if (surface === "preview" && !point && !region)
    return `Frame ${projectFrame}`;
  const name =
    targets.length > 1
      ? `${targets.length} selected items`
      : targetName || fallback;
  const frame = timelineFrame ?? projectFrame;
  return frame === undefined ? name : `${name} · Frame ${frame}`;
}

export async function captureVideoComment({
  inspect,
  timeline,
  mediaTargets = /** @type {import("./media-pane").MediaContext["targets"]} */ ([]),
  project,
  projectEntry = /** @type {string | undefined} */ (undefined),
  inspection = /** @type {TimelineSources | undefined} */ (undefined),
  surface,
  start,
  end,
  preview,
  viewport = /** @type {DOMRectReadOnly | undefined} */ (undefined),
  background = /** @type {string | undefined} */ (undefined),
  timelineSidebar = false,
  timelineTarget = /** @type {ReturnType<typeof timelineCommentAt>} */ (
    undefined
  ),
}) {
  let snapshot;
  let detail;
  let image;
  let targets = [];
  let anchor = { at: start };

  if (surface === "preview") {
    snapshot = preview ?? inspect.preview();
    if (!snapshot || !inspect.isCurrent(snapshot)) return;
    const { picture, selections } = snapshot;
    const size = snapshot.pictureSize ?? [picture.width, picture.height];
    if (end) {
      const capturedRegion = pictureRegion(
        snapshot,
        viewport ?? snapshot.bounds,
        start,
        end
      );
      if (!capturedRegion) return;
      const point = snapshot.toPicture(start);
      const { region, end: regionEnd } = capturedRegion;
      detail = { pictureSize: size, region };
      anchor = { at: start, pictureSize: size, point, region, end: regionEnd };
    } else if (!CommentGeometry.contains(snapshot.bounds, start)) {
      detail = { pictureSize: size };
    } else {
      const point = snapshot.toPicture(start);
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
    image = await captureCommentImage(picture, {
      pictureSize: size,
      region: detail.region,
      background,
    }).catch(() => undefined);
  } else if (surface === "timeline") {
    const at =
      timelineTarget ?? timelineCommentAt(inspect, start, timelineSidebar);
    if (!at) return;
    snapshot = at.document;
    const hit = at.hit;
    if (!hit) {
      const file = scopeFile(inspection, snapshot.scope, projectEntry);
      targets = [
        { kind: "timeline", name: file?.split("/").at(-1) || "Timeline", file },
      ];
    } else if (hit.kind === "row") {
      const { row } = hit;
      if (row.target?.kind === "track") {
        const file = scopeFile(inspection, row.target.scope, projectEntry);
        targets = [{ ...row.target, name: row.label, file }];
      } else if (row.target?.kind === "layer") {
        targets = describeTargets(timeline, row.target, snapshot.selections);
      }
      if (!targets.length) return;
    } else if (hit.kind === "clip" || hit.kind === "edge") {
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
    snapshot = inspect.document();
    if (!mediaTargets.length || !snapshot) return;
    targets = mediaTargets.map(
      ({ item: { source, name, kind }, sourceFrame }) =>
        kind === "folder"
          ? { kind: "folder", source: source || ".", name }
          : {
              kind: "media",
              source,
              name,
              mediaKind: kind,
              sourceFrame,
            }
    );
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
