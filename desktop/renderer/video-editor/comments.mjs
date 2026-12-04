import {
  captureVideoComment,
  commentRegion,
  pictureContains,
} from "./comment-capture.mjs";
import { mountCommentOverlay } from "./comment-overlay.mjs";

export function mountVideoComments({
  shell,
  session,
  inspect,
  timeline,
  media,
  editingText,
  openComment,
  report,
}) {
  const query = (role) => shell.querySelector(`[data-role="${role}"]`);
  const tools = query("comment-tools");
  const selectTool = query("select-tool");
  const commentTool = query("comment-tool");
  const form = query("comment-composer");
  const input = query("comment-text");
  const label = query("comment-target");
  const cancel = query("comment-cancel");
  const submit = query("comment-open-chat");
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
  let submission;
  let attempt = 0;
  let capturing = false;
  let opening = false;
  let commentKeyHeld = false;
  let returnFocus;

  function releaseGesture(keepOutline = false) {
    if (!gesture) return;
    const { pane, pointerId } = gesture;
    gesture = undefined;
    if (pane.hasPointerCapture(pointerId))
      pane.releasePointerCapture(pointerId);
    if (!keepOutline) overlay.showDraft(draft);
  }

  function setActive(value) {
    active = value;
    selectTool.setAttribute("aria-pressed", String(!value));
    commentTool.setAttribute("aria-pressed", String(value));
    shell.toggleAttribute("data-commenting", value);
    releaseGesture();
  }

  function updateActions() {
    submit.disabled = opening || !input.value.trim();
    input.readOnly = cancel.disabled = opening;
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
    submission = undefined;
    overlay.showDraft();
    input.value = "";
    status.textContent = "";
    updateActions();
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
      target.closest(".timeline-transport")
    )
      return;
    if (
      surface === "preview" &&
      target instanceof Element &&
      target.closest("button, input, select, textarea, [contenteditable]")
    )
      return;
    return entry;
  }

  function point(event) {
    return [event.clientX, event.clientY];
  }

  function isRegion(from, to) {
    return Math.hypot(to[0] - from[0], to[1] - from[1]) >= 4;
  }

  async function select(surface, start, end, preview) {
    const id = ++attempt;
    capturing = true;
    try {
      const captured = await captureVideoComment({
        inspect,
        timeline,
        media,
        project: session.document.snapshot.name,
        surface,
        start,
        end,
        preview,
      });
      if (signal.aborted || id !== attempt) return;
      if (!captured) {
        overlay.showDraft(draft);
        return;
      }
      draft = captured;
      label.textContent = captured.label;
      status.textContent = "";
      updateActions();
      overlay.showDraft(draft);
      input.focus({ preventScroll: true });
    } catch (error) {
      if (!signal.aborted && id === attempt) {
        overlay.showDraft(draft);
        report(error);
      }
    } finally {
      if (id === attempt) capturing = false;
    }
  }

  function previewAt(coords) {
    if (session.state.playing) session.pause();
    const snapshot = inspect.preview();
    return snapshot && pictureContains(snapshot, coords) ? snapshot : undefined;
  }

  tools.hidden = false;
  selectTool.addEventListener("click", () => setActive(false), { signal });
  commentTool.addEventListener("click", () => setActive(!active), { signal });
  cancel.addEventListener("click", () => closeDraft(), { signal });
  shell.addEventListener(
    "contextmenu",
    (event) => {
      if (event.defaultPrevented || opening || capturing || editingText())
        return;
      const target = surfaceAt(event.target);
      if (!target) return;
      const [surface] = target;
      const at = point(event);
      const preview = surface === "preview" ? previewAt(at) : undefined;
      if (surface === "preview" && !preview) return;
      if (surface === "timeline" && !inspect.timelineAt(at)) return;
      if (surface === "media" && !media?.itemAt(at)) return;
      event.preventDefault();
      rememberFocus();
      void select(surface, at, undefined, preview);
    },
    { signal }
  );

  document.addEventListener(
    "pointerdown",
    (event) => {
      if (opening) return;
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
      const target = surfaceAt(event.target);
      if (!target) return;
      const [surface, pane] = target;
      const start = point(event);
      const preview = surface === "preview" ? previewAt(start) : undefined;
      if (surface === "preview" && !preview) return;
      if (surface === "timeline" && !inspect.timelineAt(start)) return;
      if (surface === "media" && !media?.itemAt(start)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      rememberFocus();
      gesture = { pointerId: event.pointerId, pane, surface, start, preview };
      pane.setPointerCapture(event.pointerId);
    },
    { signal, capture: true }
  );
  document.addEventListener(
    "pointermove",
    (event) => {
      if (gesture?.pointerId !== event.pointerId) return;
      event.stopImmediatePropagation();
      const { start, preview } = gesture;
      if (!preview) return;
      const end = point(event);
      const box =
        isRegion(start, end) && commentRegion(start, end, preview.bounds);
      if (box) overlay.drawRegion(box, start);
      else overlay.showDraft(draft);
    },
    { signal, capture: true }
  );
  document.addEventListener(
    "pointerup",
    (event) => {
      if (gesture?.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const { surface, start, preview } = gesture;
      const end = point(event);
      const moved = isRegion(start, end);
      const box = preview && moved && commentRegion(start, end, preview.bounds);
      if (box) overlay.drawRegion(box, start);
      releaseGesture(Boolean(box));
      if (box || !moved)
        void select(surface, start, box ? end : undefined, preview);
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
      if (!gesture?.preview) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    { signal, capture: true, passive: false }
  );
  window.addEventListener(
    "blur",
    () => {
      commentKeyHeld = false;
      releaseGesture();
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
      if (opening) return;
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
  input.addEventListener("input", updateActions, { signal });
  input.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      if (!event.repeat && !submit.disabled) form.requestSubmit(submit);
    },
    { signal }
  );
  form.addEventListener(
    "submit",
    async (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text || !draft || opening) return;
      if (!inspect.isCurrent(draft.snapshot)) {
        status.textContent =
          "The project changed. Choose the comment target again.";
        return;
      }
      opening = true;
      updateActions();
      status.textContent = "";
      try {
        if (submission?.draft !== draft || submission.text !== text)
          submission = { draft, text, requestId: crypto.randomUUID() };
        await openComment(
          {
            text,
            context: draft.context,
            label: draft.label,
            image: draft.image,
          },
          submission.requestId
        );
        closeDraft();
      } catch (error) {
        status.textContent =
          error instanceof Error ? error.message : String(error);
      } finally {
        opening = false;
        updateActions();
      }
    },
    { signal }
  );
  return () => {
    abort.abort();
    setActive(false);
    closeDraft(false);
  };
}
