import { captureVideoComment, timelineCommentAt } from "./comment-capture.mjs";
import { CommentGeometry } from "./comment-geometry.mjs";
import { mountCommentOverlay } from "./comment-overlay.mjs";

export function mountVideoComments({
  shell,
  session,
  projectEntry,
  inspect,
  timeline,
  media,
  contextDismissal,
  editingText,
  submitComment,
  onDraftChange,
  report,
}) {
  const query = (role) => shell.querySelector(`[data-role="${role}"]`);
  const tools = query("comment-tools");
  const selectTool = query("select-tool");
  const commentTool = query("comment-tool");
  const form = query("comment-composer");
  const input = query("comment-text");
  const status = query("comment-error");
  const panes = [
    ["preview", query("viewport")],
    ["timeline", query("timeline")],
    ["media", query("media")],
  ];
  const abort = new AbortController();
  const { signal } = abort;
  const overlay = mountCommentOverlay(shell, inspect, signal);
  let active = false;
  let gesture;
  let draft;
  let draftLifetime;
  let pendingContext;
  let draftContext;
  let attempt = 0;
  let capturing = false;
  let commentKeyHeld = false;
  let returnFocus;
  let cursor;

  function releaseGesture(commit = false) {
    if (!gesture) return;
    const { pane, pointerId, context } = gesture;
    gesture = undefined;
    if (pane.hasPointerCapture(pointerId))
      pane.releasePointerCapture(pointerId);
    if (commit) return context;
    context.release();
    overlay.showDraft(draft);
  }

  function setActive(value) {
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
    status.textContent = "";
    if (restoreFocus) returnFocus?.focus({ preventScroll: true });
    returnFocus = undefined;
  }

  function surfaceAt(target) {
    if (!(target instanceof Node)) return;
    const entry = panes.find(([, pane]) => pane?.contains(target));
    const surface = entry?.[0];
    if (
      surface === "timeline" &&
      target instanceof Element &&
      target.closest('.timeline-transport, [data-role="timeline-track-toggle"]')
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

  function point(event) {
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

  function rememberCursor(event) {
    if (event.pointerType === "touch") return;
    cursor = { target: event.target, at: point(event) };
    if (active) updateCommentCursor();
  }

  function isRegion(from, to) {
    return Math.hypot(to[0] - from[0], to[1] - from[1]) >= 4;
  }

  function dragRegion({ preview, start, viewport }, end) {
    if (!preview || !isRegion(start, end)) return;
    return CommentGeometry.stageRegion(start, end, viewport, preview.bounds);
  }

  function capture(
    { surface, start, preview, pane, viewport, mediaTargets, timelineTarget },
    end
  ) {
    const inspection = session.document.snapshot;
    const background =
      end && pane?.parentElement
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
    });
  }

  function submitDraft(captured, text) {
    if (signal.aborted || !inspect.isCurrent(captured.snapshot))
      return "The project changed. Choose the comment target again.";
    return submitComment({
      text,
      context: captured.context,
      label: captured.label,
      image: captured.image,
    });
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

  async function select(selection, end, intent, gestureContext) {
    const id = ++attempt;
    capturing = true;
    if (!intent) {
      const release = openContext(gestureContext);
      pendingContext?.();
      pendingContext = release;
    }
    try {
      const mediaTargets =
        selection.surface === "media"
          ? media?.contextFor(selection.target, intent?.at)?.targets
          : undefined;
      const captured = await capture({ ...selection, mediaTargets }, end);
      if (signal.aborted || id !== attempt) return;
      if (!captured) {
        overlay.showDraft(draft);
        return;
      }
      const show = (text) => {
        const context = intent ? openContext() : pendingContext;
        if (intent) pendingContext?.();
        draftContext?.();
        draftContext = context;
        pendingContext = undefined;
        draft = captured;
        if (text !== undefined) input.value = text;
        draftLifetime?.abort();
        draftLifetime = new AbortController();
        onDraftChange({ label: captured.label, signal: draftLifetime.signal });
        status.textContent = "";
        overlay.showDraft(draft);
        input.focus({ preventScroll: true });
      };
      if (intent) intent.moveTo("comment", show);
      else show();
    } catch (error) {
      if (!signal.aborted && id === attempt) {
        overlay.showDraft(draft);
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

  function targetAt(target, start) {
    const entry = surfaceAt(target);
    if (!entry) return;
    const [surface, pane] = entry;
    const timelineSidebar =
      surface === "timeline" &&
      target instanceof Element &&
      !!target.closest('[data-role="timeline-sidebar"]');
    const timelineTarget =
      surface === "timeline"
        ? timelineCommentAt(inspect, start, timelineSidebar)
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

  function commentAt(target, start, intent) {
    const selection = targetAt(target, start);
    if (selection?.surface !== "preview") return selection;
    // N4 exposes the film snapshot only while the Media overlay is cleared.
    if (intent) media?.clearSkim();
    const preview = inspect.preview();
    if (!preview) return;
    if (session.state.playing) session.pause();
    return { ...selection, preview };
  }

  function requestComment(target, at, intent) {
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
  for (const type of ["pointerover", "pointermove"]) {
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
      if (contextDismissal.owns(event.target)) return;
      if (!form.hidden && !form.contains(event.target) && !input.value.trim())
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
      const selection = commentAt(event.target, start);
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
        context: beginContext(),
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

  function showGestureRegion(box) {
    if (box) {
      overlay.drawRegion(box, gesture.selection.start);
    } else {
      overlay.showDraft(draft);
    }
  }

  document.addEventListener(
    "pointermove",
    (event) => {
      if (gesture?.pointerId !== event.pointerId) return;
      event.stopImmediatePropagation();
      if (gesture.selection.preview)
        showGestureRegion(dragRegion(gesture.selection, point(event)));
    },
    { signal, capture: true }
  );
  document.addEventListener(
    "pointerup",
    (event) => {
      if (gesture?.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const { selection } = gesture;
      const { start } = selection;
      const end = point(event);
      const moved = isRegion(start, end);
      const box = dragRegion(selection, end);
      if (box) showGestureRegion(box);
      const commit = Boolean(box) || !moved;
      const context = releaseGesture(commit);
      if (commit)
        void select(selection, box ? end : undefined, undefined, context);
    },
    { signal, capture: true }
  );
  for (const type of ["pointercancel", "lostpointercapture"]) {
    document.addEventListener(
      type,
      (event) => {
        if (gesture?.pointerId === event.pointerId) releaseGesture();
      },
      { signal, capture: true }
    );
  }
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
  form.addEventListener(
    "submit",
    (event) => {
      event.preventDefault();
      if (!draft) return;
      const error = submitDraft(draft, input.value.trim());
      if (error === undefined) closeDraft();
      else status.textContent = error;
    },
    { signal }
  );
  return {
    async prepareMediaComment(targets, at) {
      const captured = await capture({
        surface: "media",
        start: at,
        mediaTargets: targets,
      });
      if (!captured)
        throw new Error("The media target is no longer available.");
      return {
        label: captured.label,
        send: (text) => submitDraft(captured, text),
      };
    },
    dispose() {
      abort.abort();
      setActive(false);
      closeDraft(false);
    },
  };
}
