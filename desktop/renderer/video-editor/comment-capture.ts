import {
  sameEditorTarget,
  type EditorTarget,
  type MediaKind,
} from "@nothing-sdk/editor/types";
import type {
  Inspection,
  TimelineController,
  TimelineRow,
} from "@nothing-sdk/editor/timeline";
import type {
  EditorPreviewSnapshot,
  EditorViewInspection,
  EditorViewSnapshot,
} from "@nothing-sdk/editor/viewer";
import {
  CommentGeometry,
  type CommentBounds,
  type CommentPoint,
  type CommentRegion,
} from "./comment-geometry";
import { captureCommentImage } from "./comment-image";
import type { MediaTarget } from "./media-browser";

type TimelineSources = Pick<Inspection, "placements" | "definitions">;
type TargetDescription = NonNullable<
  ReturnType<TimelineController["describeTarget"]>
>;
type TrackTarget = Extract<EditorTarget, { kind: "track" }> & {
  name: string;
  file?: string;
};
type CommentTarget =
  | TargetDescription
  | TrackTarget
  | { kind: "timeline"; name: string; file?: string }
  | { kind: "folder"; name: string; source: string }
  | {
      kind: "media";
      name: string;
      source: string;
      mediaKind: MediaKind;
      sourceFrame?: number;
    };

export type VideoCommentSurface = "preview" | "timeline" | "media";

/** A half-open interval on the project frame clock, including in nested timelines. */
export type TimelineCommentRange = {
  startFrame: number;
  endFrameExclusive: number;
};

export type CommentAnchor =
  | {
      at: CommentPoint;
      timelineRange?: TimelineCommentRange;
      backward?: boolean;
      pictureSize?: never;
      point?: never;
      region?: never;
      end?: never;
    }
  | {
      at: CommentPoint;
      timelineRange?: never;
      backward?: never;
      pictureSize: CommentPoint;
      point: CommentPoint;
      region?: never;
      end?: never;
    }
  | {
      at: CommentPoint;
      timelineRange?: never;
      backward?: never;
      pictureSize: CommentPoint;
      point: CommentPoint;
      region: CommentRegion;
      end: CommentPoint;
    };

export type CapturedVideoComment = {
  snapshot: EditorViewSnapshot;
  label: string;
  context: string;
  image?: File;
  anchor: CommentAnchor;
};

type CommentDetail = {
  pictureSize?: CommentPoint;
  region?: CommentRegion;
  point?: CommentPoint;
  timelineFrame?: number;
  timelineRange?: TimelineCommentRange;
};

type CommentContext = CommentDetail & {
  version: 1;
  project?: string;
  surface: VideoCommentSurface;
  sessionId: string;
  revision: number;
  scope?: string;
  projectFrame?: number;
  fps: EditorViewSnapshot["fps"];
  targets: CommentTarget[];
  omittedTargets?: number;
};

type TimelineSidebarRow = Pick<TimelineRow, "label" | "target">;

type TimelineCommentTarget =
  | NonNullable<ReturnType<EditorViewInspection["timelineAt"]>>
  | {
      document: EditorViewSnapshot;
      hit?: { kind: "row"; row: TimelineSidebarRow };
      frame?: undefined;
    };

function isTimelinePosition(hit: TimelineCommentTarget["hit"]) {
  return hit?.kind === "clip" || hit?.kind === "edge" || hit?.kind === "time";
}

export function timelineCommentAt(
  inspect: Pick<EditorViewInspection, "timelineAt" | "document">,
  start: CommentPoint,
  sidebar: boolean,
  sidebarRow?: TimelineSidebarRow
): TimelineCommentTarget | undefined {
  if (sidebar && sidebarRow) {
    if (
      sidebarRow.target?.kind !== "track" &&
      sidebarRow.target?.kind !== "layer"
    )
      return;
    const document = inspect.document();
    return document && { document, hit: { kind: "row", row: sidebarRow } };
  }
  const at = inspect.timelineAt(start);
  if (at) {
    const { hit } = at;
    if (isTimelinePosition(hit)) return at;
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

function pictureRegion(
  snapshot: EditorPreviewSnapshot,
  viewport: CommentBounds,
  start: CommentPoint,
  end: CommentPoint
): { region: CommentRegion; end: CommentPoint } | undefined {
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

function describeTargets(
  timeline: Pick<TimelineController, "describeTarget">,
  hit: EditorTarget | undefined,
  selections: readonly EditorTarget[]
) {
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
function scopeFile(
  inspection: TimelineSources | undefined,
  scope: string,
  projectEntry?: string
) {
  if (!scope || scope === "root") return projectEntry;
  const pending = [...(inspection?.placements ?? [])];
  while (pending.length) {
    const placement = pending.pop()!;
    if (placement.path === scope)
      return placement.definition === undefined
        ? undefined
        : inspection?.definitions?.[placement.definition]?.file;
    pending.push(...(placement.children ?? []));
  }
}

const textEncoder = new TextEncoder();

function boundContext({ targets, ...context }: CommentContext) {
  // Chat embeds this JSON as text. Leave room for its escaping, the
  // display chip, and first-message guidance within the 16 KiB limit.
  const bounded: CommentContext = {
    ...context,
    targets: [],
    omittedTargets: targets.length,
  };
  const byteLength = (value: CommentContext | CommentTarget) =>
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
  const omittedTargets = targets.length - bounded.targets.length;
  if (omittedTargets) bounded.omittedTargets = omittedTargets;
  else delete bounded.omittedTargets;
  return bounded;
}

function commentLabel({
  targets,
  omittedTargets = 0,
  surface,
  region,
  point,
  timelineFrame,
  timelineRange,
  projectFrame,
}: CommentContext) {
  if (timelineRange)
    return `Timeline · Frames ${timelineRange.startFrame}–${timelineRange.endFrameExclusive - 1}`;
  const [target] = targets;
  const targetName = target?.name?.trim().slice(0, 160);
  if (surface === "media") {
    const count = targets.length + omittedTargets;
    if (count > 1) return `${count} selected items`;
    const name = targetName || "Media";
    return target.kind !== "media" || target.sourceFrame === undefined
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
  mediaTargets = [],
  project,
  projectEntry,
  inspection,
  surface,
  start,
  end,
  preview,
  viewport,
  background,
  timelineSidebar = false,
  timelineTarget,
  timelineRange,
}: {
  inspect: EditorViewInspection;
  timeline: Pick<TimelineController, "describeTarget">;
  mediaTargets?: readonly MediaTarget[];
  project?: string;
  projectEntry?: string;
  inspection?: TimelineSources;
  surface: VideoCommentSurface;
  start: CommentPoint;
  end?: CommentPoint;
  preview?: EditorPreviewSnapshot;
  viewport?: CommentBounds;
  background?: string;
  timelineSidebar?: boolean;
  timelineTarget?: TimelineCommentTarget;
  timelineRange?: TimelineCommentRange;
}): Promise<CapturedVideoComment | undefined> {
  let snapshot: EditorViewSnapshot | undefined;
  let detail: CommentDetail | undefined;
  let image: File | undefined;
  let targets: CommentTarget[] = [];
  let anchor: CommentAnchor = { at: start };

  if (surface === "preview") {
    const frame = preview ?? inspect.preview();
    if (!frame || !inspect.isCurrent(frame)) return;
    snapshot = frame;
    const { picture, selections } = frame;
    const size: CommentPoint = frame.pictureSize ?? [
      picture.width,
      picture.height,
    ];
    if (end) {
      const capturedRegion = pictureRegion(
        frame,
        viewport ?? frame.bounds,
        start,
        end
      );
      if (!capturedRegion) return;
      const point = frame.toPicture(start);
      const { region, end: regionEnd } = capturedRegion;
      detail = { pictureSize: size, region };
      anchor = { at: start, pictureSize: size, point, region, end: regionEnd };
    } else if (!CommentGeometry.contains(frame.bounds, start)) {
      detail = { pictureSize: size };
    } else {
      const point = frame.toPicture(start);
      const result = await inspect.hitPreview(frame, point);
      if (!result) return;
      const layer = result.hits[0];
      const hit: EditorTarget | undefined = layer
        ? { kind: "layer", ...layer }
        : result.fallbackPlacement
          ? { kind: "placement", occurrence: result.fallbackPlacement }
          : undefined;
      targets = describeTargets(timeline, hit, selections);
      detail = {
        pictureSize: size,
        point: [Math.floor(point[0]), Math.floor(point[1])],
      };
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
    if (timelineRange) {
      if (timelineSidebar || !isTimelinePosition(hit)) return;
      // A range can cross clips and tracks, even when it starts on a selection.
      detail = { timelineRange };
      anchor = {
        at: end ?? start,
        timelineRange,
        backward: end ? end[0] < start[0] : false,
      };
    } else if (!hit) {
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
