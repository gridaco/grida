import {
  moveThreshold,
  type TimelineController,
} from "@nothing-sdk/editor/timeline";
import type {
  Editor,
  EditorPreviewSnapshot,
  EditorViewInspection,
} from "@nothing-sdk/editor/viewer";
import type { VideoCommentSubmission } from "../video-comment-submission";
import {
  captureVideoComment,
  timelineCommentAt,
  type CapturedVideoComment,
  type TimelineCommentRange,
  type VideoCommentSurface,
} from "./comment-capture";
import {
  CommentGeometry,
  type CommentBox,
  type CommentPoint,
} from "./comment-geometry";
import { mountCommentOverlay } from "./comment-overlay";
import type {
  VideoContextDismissal,
  VideoContextRetarget,
} from "./context-dismissal";
import type { MediaContext, mountVideoMediaPane } from "./media-pane";

type CommentSession = Pick<Editor, "pause"> & {
  document: {
    snapshot: Pick<
      Editor["document"]["snapshot"],
      "name" | "placements" | "definitions"
    >;
  };
  state: Pick<Editor["state"], "playing">;
};

type CommentSelection = {
  target: Node;
  pane: HTMLElement;
  surface: VideoCommentSurface;
  start: CommentPoint;
  timelineTarget?: ReturnType<typeof timelineCommentAt>;
  timelineRange?: TimelineCommentRange;
  preview?: EditorPreviewSnapshot;
  viewport?: DOMRectReadOnly;
};

type CommentGesture = {
  pointerId: number;
  pane: HTMLElement;
  selection: CommentSelection;
  context?: ReturnType<VideoContextDismissal["begin"]>;
  intent?: VideoContextRetarget;
  cancelled?: boolean;
};

export type VideoCommentDraft = {
  label: string;
  signal?: AbortSignal;
  /** Bind the destination when Send is pressed, before the text is final. */
  prepareSend(): (text: string) => string | undefined;
};

export type OverlayCommentDraft = VideoCommentDraft & {
  signal: AbortSignal;
  close(): void;
};

export function mountVideoComments({
  shell,
  session,
  projectEntry,
  inspect,
  timeline,
  media,
  contextDismissal,
  editingText,
  captureSubmit,
  onDraftChange,
  report,
}: {
  shell: HTMLElement;
  session: CommentSession;
  projectEntry?: string;
  inspect: EditorViewInspection;
  timeline: Pick<
    TimelineController,
    | "describeTarget"
    | "rowLayout"
    | "frameAt"
    | "layout"
    | "markBounds"
    | "shownScope"
    | "subscribe"
  >;
  media?: Pick<
    ReturnType<typeof mountVideoMediaPane>,
    "contextFor" | "clearSkim"
  >;
  contextDismissal: VideoContextDismissal;
  editingText(): boolean;
  captureSubmit: VideoCommentSubmission["captureSubmit"];
  onDraftChange(draft: OverlayCommentDraft | undefined): void;
  report(error: unknown): void;
}) {
  function query<T extends HTMLElement = HTMLElement>(role: string): T {
    const element = shell.querySelector<T>(`[data-role="${role}"]`);
    if (!element) throw new Error(`Missing video comment element: ${role}`);
    return element;
  }
  const tools = query("comment-tools");
  const selectTool = query("select-tool");
  const commentTool = query("comment-tool");
  const form = query("comment-composer");
  const input = query<HTMLTextAreaElement>("comment-text");
  const plot = query("timeline-plot");
  const panes: [VideoCommentSurface, HTMLElement | null][] = [
    ["preview", query("viewport")],
    ["timeline", query("timeline")],
    ["media", shell.querySelector<HTMLElement>('[data-role="media"]')],
  ];
  const abort = new AbortController();
  const { signal } = abort;
  const overlay = mountCommentOverlay(shell, inspect, signal, timeline);
  let active = false;
  let gesture: CommentGesture | undefined;
  let draft: CapturedVideoComment | undefined;
  let draftLifetime: AbortController | undefined;
  let pendingContext: (() => void) | undefined;
  let draftContext: (() => void) | undefined;
  let attempt = 0;
  let capturing = false;
  let commentKeyHeld = false;
  let returnFocus: HTMLElement | undefined;
  let cursor: { target: EventTarget | null; at: CommentPoint } | undefined;

  function restoreDraft() {
    overlay.showDraft(draft);
    if (draft) input.focus({ preventScroll: true });
  }

  function releaseGesture(commit = false) {
    if (!gesture) return;
    const { pane, pointerId, context } = gesture;
    gesture = undefined;
    if (pane.hasPointerCapture(pointerId))
      pane.releasePointerCapture(pointerId);
    if (commit) return context;
    context?.release();
    restoreDraft();
  }

  function setActive(value: boolean) {
    active = value;
    selectTool.setAttribute("aria-pressed", String(!value));
    commentTool.setAttribute("aria-pressed", String(value));
    releaseGesture();
    updateCommentCursor();
  }

  function rememberFocus() {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && !form.contains(focused))
      returnFocus = focused;
  }

  function closeDraft(restoreFocus = true) {
    attempt++;
    capturing = false;
    draft = undefined;
    pendingContext?.();
    pendingContext = undefined;
    draftContext?.();
    draftContext = undefined;
    draftLifetime?.abort();
    draftLifetime = undefined;
    onDraftChange(undefined);
    overlay.showDraft();
    input.value = "";
    if (restoreFocus) returnFocus?.focus({ preventScroll: true });
    returnFocus = undefined;
  }

  function surfaceAt(target: Node) {
    const entry = panes.find(([, pane]) => pane?.contains(target));
    const surface = entry?.[0];
    if (
      surface === "timeline" &&
      target instanceof Element &&
      target.closest(
        '.timeline-toolbar, [data-role="timeline-transport"], [data-role="timeline-track-toggle"], [data-role="timeline-row-disclosure"]'
      )
    )
      return;
    if (
      target instanceof Element &&
      (surface === "preview" || surface === "media")
    ) {
      const control = target.closest(
        "button, input, select, textarea, [contenteditable]"
      );
      if (
        control &&
        !(surface === "media" && control.matches('button[role="option"]'))
      )
        return;
    }
    return entry;
  }

  function point(event: MouseEvent): CommentPoint {
    return [event.clientX, event.clientY];
  }

  function updateCommentCursor() {
    let canComment = false;
    if (active && cursor && !editingText()) {
      const { target, at } = cursor;
      const hit = contextDismissal.owns(target)
        ? contextDismissal.hitTest(at)
        : target;
      canComment = !!gesture || !!targetAt(hit, at);
    }
    shell.toggleAttribute("data-comment-target", canComment);
  }

  function rememberCursor(event: PointerEvent) {
    if (event.pointerType === "touch") return;
    cursor = { target: event.target, at: point(event) };
    if (active) updateCommentCursor();
  }

  function dragTarget(
    { preview, start, viewport, timelineTarget }: CommentSelection,
    end: CommentPoint
  ):
    | "point"
    | { box: CommentBox }
    | { range: TimelineCommentRange }
    | undefined {
    const dx = Math.abs(end[0] - start[0]);
    if (timelineTarget && timelineTarget.document.scope !== timeline.shownScope)
      return;
    if (Math.hypot(dx, end[1] - start[1]) < moveThreshold) return "point";
    if (preview && viewport) {
      const box = CommentGeometry.stageRegion(
        start,
        end,
        viewport,
        preview.bounds
      );
      return box && { box };
    }
    if (timelineTarget?.frame === undefined || dx < moveThreshold) return;
    // The SDK also exposes unused source frames in a nested timeline. Only
    // include frames in this use, regardless of which lanes the drag crosses.
    const from = timelineTarget.frame;
    const to = timeline.frameAt(end[0] - plot.getBoundingClientRect().left);
    const [first, limit] = timeline.layout().scope;
    const startFrame = Math.max(first, Math.min(from, to));
    const endFrameExclusive = Math.min(limit, Math.max(from, to) + 1);
    if (endFrameExclusive <= startFrame) return;
    if (endFrameExclusive === startFrame + 1)
      return from === startFrame ? "point" : undefined;
    return { range: { startFrame, endFrameExclusive } };
  }

  function capture(
    {
      surface,
      start,
      preview,
      pane,
      viewport,
      mediaTargets,
      timelineTarget,
      timelineRange,
    }: Omit<CommentSelection, "target" | "pane"> & {
      pane?: HTMLElement;
      mediaTargets?: MediaContext["targets"];
    },
    end?: CommentPoint
  ) {
    const inspection = session.document.snapshot;
    const background =
      preview && end && pane?.parentElement
        ? getComputedStyle(pane.parentElement).backgroundColor
        : undefined;
    return captureVideoComment({
      inspect,
      timeline,
      mediaTargets,
      project: inspection.name,
      projectEntry,
      inspection,
      surface,
      start,
      end,
      preview,
      viewport,
      background,
      timelineTarget,
      timelineRange,
    });
  }

  function commentDraft({
    label,
    context,
    image,
    snapshot,
    anchor,
  }: CapturedVideoComment): VideoCommentDraft {
    return {
      label,
      prepareSend() {
        const submit = captureSubmit();
        return (text) => {
          if (
            signal.aborted ||
            !inspect.isCurrent(snapshot) ||
            (anchor.timelineRange && snapshot.scope !== timeline.shownScope)
          )
            return "The project changed. Choose the comment target again.";
          return submit({ text, context, label, image });
        };
      },
    };
  }

  function beginContext() {
    return contextDismissal.begin({
      kind: "comment",
      readText: () => input.value,
      dismiss: () => {
        if (!input.value.trim()) closeDraft();
      },
      close: () => closeDraft(false),
    });
  }

  function openContext(context = beginContext()) {
    context.show();
    return context.release;
  }

  async function select(
    selection: CommentSelection,
    end?: CommentPoint,
    intent?: VideoContextRetarget,
    gestureContext?: CommentGesture["context"]
  ) {
    const id = ++attempt;
    capturing = true;
    if (!intent) {
      const release = openContext(gestureContext);
      pendingContext?.();
      pendingContext = release;
    }
    try {
      const mediaTargets =
        selection.surface === "media" && selection.target instanceof Element
          ? media?.contextFor(selection.target, intent?.at)?.targets
          : undefined;
      const captured = await capture({ ...selection, mediaTargets }, end);
      if (signal.aborted || id !== attempt) return;
      if (!captured) {
        restoreDraft();
        return;
      }
      const show = (text?: string) => {
        const context = intent ? openContext() : pendingContext;
        if (intent) pendingContext?.();
        draftContext?.();
        draftContext = context;
        pendingContext = undefined;
        draft = captured;
        if (text !== undefined) input.value = text;
        draftLifetime?.abort();
        draftLifetime = new AbortController();
        onDraftChange({
          ...commentDraft(captured),
          signal: draftLifetime.signal,
          close: () => closeDraft(form.contains(document.activeElement)),
        });
        restoreDraft();
      };
      if (!intent) show();
      else if (!intent.moveTo("comment", show)) restoreDraft();
    } catch (error) {
      if (!signal.aborted && id === attempt) {
        restoreDraft();
        report(error);
      }
    } finally {
      if (id === attempt) {
        pendingContext?.();
        pendingContext = undefined;
        capturing = false;
      }
    }
  }

  function targetAt(
    target: EventTarget | null,
    start: CommentPoint
  ): CommentSelection | undefined {
    if (!(target instanceof Node)) return;
    const entry = surfaceAt(target);
    if (!entry) return;
    const [surface, pane] = entry;
    if (!pane) return;
    const timelineSidebar =
      surface === "timeline" && target instanceof Element
        ? target.closest('[data-role="timeline-sidebar"]')
        : null;
    const rowId =
      timelineSidebar && target instanceof Element
        ? target.closest<HTMLElement>("[data-timeline-row]")?.dataset
            .timelineRow
        : undefined;
    const row =
      rowId === undefined
        ? undefined
        : timeline.rowLayout().rows.find((candidate) => candidate.id === rowId);
    const timelineTarget =
      surface === "timeline"
        ? timelineCommentAt(inspect, start, !!timelineSidebar, row)
        : undefined;
    if (surface === "timeline" && !timelineTarget) return;
    return {
      target,
      pane,
      surface,
      start,
      timelineTarget,
    };
  }

  function commentAt(
    target: EventTarget | null,
    start: CommentPoint,
    intent?: VideoContextRetarget
  ) {
    const selection = targetAt(target, start);
    if (selection?.surface !== "preview") return selection;
    // Clear the Media overlay before inspecting the film snapshot.
    if (intent) media?.clearSkim();
    const preview = inspect.preview();
    if (!preview) return;
    if (session.state.playing) session.pause();
    return { ...selection, preview };
  }

  function requestComment(
    target: EventTarget | null,
    at: CommentPoint,
    intent?: VideoContextRetarget
  ) {
    if (gesture || (!intent && capturing) || editingText()) return false;
    const toolClick = intent?.input === "click";
    if (toolClick && !active) return false;
    const selection = commentAt(target, at, intent);
    if (!selection || (selection.surface === "media" && !toolClick))
      return false;
    if (!draft && !intent) rememberFocus();
    void select(selection, undefined, intent);
    return true;
  }

  tools.hidden = false;
  selectTool.addEventListener("click", () => setActive(false), { signal });
  commentTool.addEventListener("click", () => setActive(!active), { signal });
  for (const type of ["pointerover", "pointermove"] as const) {
    window.addEventListener(type, rememberCursor, { signal, capture: true });
  }
  signal.addEventListener(
    "abort",
    contextDismissal.onRetarget((intent) =>
      requestComment(intent.target, intent.at, intent)
    ),
    { once: true }
  );
  shell.addEventListener(
    "contextmenu",
    (event) => {
      if (!event.defaultPrevented && requestComment(event.target, point(event)))
        event.preventDefault();
    },
    { signal }
  );

  document.addEventListener(
    "pointerdown",
    (event) => {
      const backdrop = contextDismissal.owns(event.target);
      const target = event.target;
      if (
        !backdrop &&
        !form.hidden &&
        !(target instanceof Node && form.contains(target)) &&
        !input.value.trim()
      )
        closeDraft(false);
      if (
        !active ||
        gesture ||
        capturing ||
        editingText() ||
        event.button !== 0
      )
        return;
      const start = point(event);
      // An open draft covers the timeline. Keep its text and skim hold until
      // a new gesture succeeds, including a drag starting on the backdrop.
      const intent = backdrop
        ? contextDismissal.prepareRetarget(start, "click")
        : undefined;
      const selection = backdrop
        ? targetAt(intent?.target ?? null, start)
        : commentAt(event.target, start);
      if (backdrop && selection?.timelineTarget?.frame === undefined) return;
      if (!selection) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      rememberFocus();
      if (selection.preview)
        selection.viewport = selection.pane.getBoundingClientRect();
      gesture = {
        pointerId: event.pointerId,
        pane: selection.pane,
        selection,
        context: intent ? undefined : beginContext(),
        intent,
      };
      try {
        selection.pane.setPointerCapture(event.pointerId);
      } catch (error) {
        releaseGesture();
        report(error);
      }
    },
    { signal, capture: true }
  );

  function updateGesture(
    { cancelled, selection }: CommentGesture,
    end: CommentPoint
  ) {
    if (cancelled) return;
    const target = dragTarget(selection, end);
    if (!target || target === "point") {
      overlay.showDraft(draft);
    } else if ("box" in target) {
      overlay.drawRegion(target.box, selection.start);
    } else {
      // Hiding the focused composer would send Escape to the document body.
      if (draft && !form.hidden) shell.focus({ preventScroll: true });
      overlay.drawTimelineRange(target.range, end[0] < selection.start[0]);
    }
    return target;
  }

  document.addEventListener(
    "pointermove",
    (event) => {
      if (gesture?.pointerId !== event.pointerId) return;
      event.stopImmediatePropagation();
      updateGesture(gesture, point(event));
    },
    { signal, capture: true }
  );
  document.addEventListener(
    "pointerup",
    (event) => {
      if (gesture?.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const { selection, intent } = gesture;
      const end = point(event);
      const target = updateGesture(gesture, end);
      const context = releaseGesture(!!target);
      if (!target) return;
      if (target !== "point" && "range" in target)
        selection.timelineRange = target.range;
      void select(
        selection,
        target === "point" ? undefined : end,
        intent,
        context
      );
    },
    { signal, capture: true }
  );
  for (const type of ["pointercancel", "lostpointercapture"] as const) {
    document.addEventListener(
      type,
      (event) => {
        if (gesture?.pointerId === event.pointerId) releaseGesture();
      },
      { signal, capture: true }
    );
  }
  // The draft backdrop owns clicks, but the mounted plot still owns wheel
  // navigation, including trackpad pinch and the user's scroll units.
  shell.addEventListener(
    "wheel",
    (event) => {
      if (!draft?.anchor.timelineRange || !contextDismissal.owns(event.target))
        return;
      const target = contextDismissal.hitTest(point(event));
      if (!(target instanceof Node) || !plot.contains(target)) return;
      event.preventDefault();
      event.stopPropagation();
      target.dispatchEvent(new WheelEvent("wheel", event));
    },
    { signal, passive: false }
  );
  query("viewport").addEventListener(
    "wheel",
    (event) => {
      if (!gesture?.selection.preview) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    { signal, capture: true, passive: false }
  );
  window.addEventListener(
    "blur",
    () => {
      commentKeyHeld = false;
      cursor = undefined;
      releaseGesture();
      updateCommentCursor();
    },
    { signal }
  );
  window.addEventListener("resize", () => releaseGesture(), { signal });

  shell.addEventListener(
    "keydown",
    (event) => {
      if (event.defaultPrevented || event.isComposing) return;
      // A held C can start repeating after the gesture focuses the textarea.
      if (commentKeyHeld && event.code === "KeyC" && event.repeat) {
        event.preventDefault();
        return;
      }
      const target = event.target;
      const typesText =
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.closest("input, textarea, select, [role='textbox']"));
      if (
        target instanceof Element &&
        target.closest("dialog, [data-slot='popover-content']")
      )
        return;
      if (typesText && !form.contains(target)) return;
      if (event.key === "Escape" && (draft || active || capturing)) {
        event.preventDefault();
        event.stopPropagation();
        if (gesture && draft) {
          // Keep capture until pointerup so the backdrop can't retarget on click.
          gesture.cancelled = true;
          restoreDraft();
          return;
        }
        if (active) setActive(false);
        if (draft || capturing) closeDraft();
        return;
      }
      if (
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        editingText() ||
        typesText
      )
        return;
      if (event.code !== "KeyC" && !(active && event.code === "KeyV")) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) {
        commentKeyHeld = event.code === "KeyC";
        setActive(commentKeyHeld && !active);
      }
    },
    { signal, capture: true }
  );
  window.addEventListener(
    "keyup",
    (event) => {
      if (event.code === "KeyC") commentKeyHeld = false;
    },
    { signal }
  );
  return {
    async prepareMediaComment(
      targets: MediaContext["targets"],
      at: CommentPoint
    ) {
      const captured = await capture({
        surface: "media",
        start: at,
        mediaTargets: targets,
      });
      if (!captured)
        throw new Error("The media target is no longer available.");
      return commentDraft(captured);
    },
    dispose() {
      abort.abort();
      setActive(false);
      closeDraft(false);
    },
  };
}
