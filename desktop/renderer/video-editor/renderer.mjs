import { Editor } from "@nothing-sdk/n4-editor/viewer";
// The SDK uses these styles for the source picture and drop ghost in the preview.
import "@nothing-sdk/n4-editor/media.css";
import "@nothing-sdk/n4-editor/timeline.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { VideoEditorLayout } from "./editor-layout";
import { mountVideoComments } from "./comments.mjs";
import { mountVideoMediaPane } from "./media-pane";
import { mountPreviewZoom } from "./preview-zoom";
import { mountTimelineTime } from "./timeline-time.mjs";
import { bindVideoPlaybackShortcut } from "./playback-shortcut.mjs";
import { SkimHold } from "./skim-hold";
import { VideoContextDismissal } from "./context-dismissal";

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

export function mountVideoEditor(
  shell,
  bridge,
  projectId,
  projectRoot,
  projectEntry,
  viewer,
  submitComment,
  onCommentDraftChange,
  onReady
) {
  const element = (role) => shell.querySelector(`[data-role="${role}"]`);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const skimHold = new SkimHold();
  const backdrop = element("context-dismissal");
  let media;
  let session;
  const contextDismissal = new VideoContextDismissal(
    backdrop,
    skimHold,
    signal,
    ([x, y]) =>
      document
        .elementsFromPoint(x, y)
        .find(
          (target) =>
            target !== backdrop && target !== shell && shell.contains(target)
        ) ?? null,
    (target, at) => {
      if (!(target instanceof Element)) return;
      if (target.closest('[data-role="timeline"]')) {
        media?.clearSkim();
        session?.setTimelineSkim?.(at);
      } else if (target.closest('[data-role="media"]')) {
        session?.setTimelineSkim?.(null);
        media?.skimAt(target, at);
      }
    }
  );
  let layout;
  const defaultMediaWidth = () =>
    Math.min(244, Math.max(152, shell.clientWidth * 0.2));
  const timelineHeight = Math.min(
    380,
    Math.max(155, shell.clientHeight * 0.35)
  );
  let mediaPanel;
  const mediaPanelRef = (panel) => {
    mediaPanel = panel;
  };
  let timelineTime;
  const onTimelineUnitChange = (unit) => timelineTime?.setUnit(unit);
  let comments;
  const readMediaContext = (target, at) => media?.contextFor(target, at);
  const renderLayout = (mediaWidth, timelineHeader) =>
    flushSync(() =>
      layout.render(
        createElement(VideoEditorLayout, {
          mediaWidth,
          projectRoot,
          mediaPanelRef,
          timelineHeight,
          timelineHeader,
          onTimelineUnitChange,
          readMediaContext,
          prepareMediaComment: comments?.prepareMediaComment,
          contextDismissal,
        })
      )
    );
  let status;
  let unsubscribeDocument;
  let unsubscribeState;
  let previewZoom;
  let mediaResize;
  let closed = false;
  const setStatus = (message, isError = false) => {
    if (closed) return;
    status.toggleAttribute("data-error", isError);
    status.textContent = message;
  };
  const report = (error) => setStatus(errorMessage(error), true);
  const closeSession = async (closeViewer = true) => {
    unsubscribeDocument?.();
    unsubscribeDocument = undefined;
    unsubscribeState?.();
    unsubscribeState = undefined;
    timelineTime?.dispose();
    timelineTime = undefined;
    previewZoom?.dispose();
    previewZoom = undefined;
    comments?.dispose();
    comments = undefined;
    mediaResize?.disconnect();
    mediaResize = undefined;
    media?.dispose();
    media = undefined;
    const active = session;
    session = undefined;
    if (closeViewer) await active?.close();
  };
  function stop(closeViewer = true) {
    if (!closed) {
      closed = true;
      lifetime.abort();
      onReady(undefined);
      void closeSession(closeViewer).catch(() => {});
    }
    delete shell.dataset.presented;
    delete shell.dataset.ready;
    if (layout) {
      const root = layout;
      layout = undefined;
      queueMicrotask(() => root.unmount());
    }
  }

  // Main revokes the window's project grant when document navigation starts.
  window.addEventListener("pagehide", () => stop(false), {
    once: true,
    signal,
  });
  queueMicrotask(() => {
    if (!closed) void start();
  });
  return stop;

  async function start() {
    layout = createRoot(element("editor-layout"));
    renderLayout();
    status = element("editor-status");
    const playback = element("playback");
    const timelinePane = element("timeline");
    let mounted = false;
    let previewFrame;
    let readyReported = false;
    let editingText = false;
    let title;

    const togglePlayback = () => {
      if (closed) return;
      if (session.state.playing) session.pause();
      else void session.play().catch(report);
    };
    bindVideoPlaybackShortcut(window, {
      canToggle: () => readyReported && !editingText && !closed,
      toggle: togglePlayback,
      signal,
    });

    // The N4 SDK listens for removal shortcuts at window scope. Keep those
    // shortcuts in the film when another part of this renderer has focus.
    document.addEventListener(
      "keydown",
      (event) => {
        if (
          (event.key === "Delete" || event.key === "Backspace") &&
          !shell.contains(event.target)
        )
          event.stopPropagation();
      },
      { signal }
    );

    function ready() {
      if (!mounted || previewFrame === undefined || closed || readyReported)
        return;
      readyReported = true;
      setStatus("");
      playback.disabled = false;
      shell.dataset.presented = "true";
      void bridge
        .projectReady(projectId, title)
        .then(() => {
          if (!closed) {
            shell.dataset.ready = "true";
            onReady(projectId);
          }
        })
        .catch(report);
      if (document.activeElement === document.body)
        element("viewport").focus({ preventScroll: true });
    }

    try {
      if (!viewer) throw new Error("The N4 viewer is unavailable.");
      session = await Editor.open(viewer);
      if (closed) {
        await session.close();
        return;
      }
      const showDocument = (doc) => {
        const name = doc.snapshot.name;
        if (title === name) return;
        title = name;
        if (readyReported)
          void bridge.projectReady(projectId, name).catch(report);
      };
      showDocument(session.document);
      unsubscribeDocument = session.subscribe(showDocument);
      const preview = await session.mountPreview({
        preview: element("preview"),
        hud: element("hud"),
        onPicture: (frame) => {
          previewFrame = frame;
          timelineTime?.refresh();
          ready();
        },
        onEditorState: (state) => {
          editingText = Boolean(state.textEdit);
        },
        onZoom: (zoom) => previewZoom?.show(zoom),
        onEditorFeedback: (feedback) => report(feedback.message),
        onNotice: (message) => console.warn("[N4]", message),
        onError: report,
      });
      if (closed) return;
      let mediaWidth = defaultMediaWidth();
      if (preview.media) {
        renderLayout(mediaWidth);
        media = mountVideoMediaPane(
          element("media"),
          preview.media,
          report,
          skimHold
        );
      }
      const stage = element("editor-stage");
      const gutterWidth = () =>
        Math.round(
          stage.getBoundingClientRect().left -
            timelinePane.getBoundingClientRect().left
        );
      const timeline = await session.mountTimeline({
        timeline: timelinePane,
        timelineGutterWidth: media ? gutterWidth() : undefined,
        timelineHeights: { ruler: 32 },
        timelineSkimHold: skimHold,
      });
      if (closed) return;
      const { marker, header } = mountTimelineChrome(shell, timelinePane);
      timelineTime = mountTimelineTime(
        element("timeline-position"),
        timeline,
        () => previewFrame,
        (frame) => session.seek(frame)
      );
      previewZoom = mountPreviewZoom(
        element("preview-zoom"),
        preview.zoom,
        element("resize-mode") ?? undefined
      );
      mounted = true;
      if (media) {
        mediaResize = new ResizeObserver(() => {
          timeline.setGutterWidth(gutterWidth());
          const nextWidth = defaultMediaWidth();
          if (nextWidth === mediaWidth) return;
          const previousWidth = mediaWidth;
          mediaWidth = nextWidth;
          // Chat can resize the video view after the editor mounts.
          requestAnimationFrame(() => {
            if (
              !closed &&
              nextWidth === mediaWidth &&
              Math.abs(gutterWidth() - previousWidth) < 2
            ) {
              mediaPanel?.resize(nextWidth - 1);
            }
          });
        });
        mediaResize.observe(stage);
      }

      if (preview.inspect && submitComment) {
        comments = mountVideoComments({
          shell,
          session,
          projectEntry,
          inspect: preview.inspect,
          timeline,
          media,
          contextDismissal,
          editingText: () => editingText,
          submitComment,
          onDraftChange: onCommentDraftChange,
          report,
        });
      }
      if (header || comments)
        renderLayout(media ? mediaWidth : undefined, header);

      const showPlayback = ({ playing }) => {
        const label = playing ? "Pause" : "Play";
        if (playback.getAttribute("aria-label") === label) return;
        playback.setAttribute("aria-label", label);
        playback.title = `${label} (Space)`;
        playback.toggleAttribute("data-playing", playing);
      };
      showPlayback(session.state);
      unsubscribeState = session.subscribeState(showPlayback);
      playback.onclick = togglePlayback;
      shell.addEventListener(
        "keydown",
        (event) => {
          if (
            closed ||
            previewFrame === undefined ||
            event.defaultPrevented ||
            event.isComposing ||
            event.altKey ||
            editingText
          )
            return;

          const target = event.target;
          if (
            target instanceof HTMLElement &&
            (target.isContentEditable ||
              target.closest("input, textarea, select, [role='textbox']"))
          )
            return;

          const command = event.metaKey || event.ctrlKey;
          if (command && session.document.editable) {
            if (event.code === "KeyZ") {
              event.preventDefault();
              if (!event.repeat) {
                const edit = event.shiftKey ? session.redo() : session.undo();
                void edit.catch(report);
              }
            } else if (event.code === "KeyY" && !event.shiftKey) {
              event.preventDefault();
              if (!event.repeat) void session.redo().catch(report);
            }
          } else if (
            !command &&
            event.shiftKey &&
            (event.code === "Digit1" ||
              event.code === "Digit0" ||
              event.code === "KeyZ")
          ) {
            event.preventDefault();
            if (!event.repeat) {
              if (event.code === "Digit0") preview.zoom.to(1);
              else preview.zoom.fit();
            }
          } else if (
            !command &&
            !event.shiftKey &&
            event.code === "KeyM" &&
            marker &&
            !marker.hidden
          ) {
            event.preventDefault();
            if (!event.repeat) marker.click();
          }
        },
        { signal }
      );
      ready();
    } catch (error) {
      report(error);
      closed = true;
      lifetime.abort();
      await closeSession().catch(() => {});
    }
  }
}

function mountTimelineChrome(shell, timelinePane) {
  // The kit owns these controls and updates them as the timeline changes.
  const transport = shell.querySelector('[data-role="timeline-transport"]');
  const time = timelinePane.querySelector('[data-role="timeline-time"]');
  const header = timelinePane.querySelector(".n4-timeline-header");
  const marker = timelinePane.querySelector('[data-role="add-marker"]');

  if (time) {
    time.replaceWith(transport);
    transport.hidden = false;
  }
  if (marker) {
    marker.className = "";
    marker.setAttribute("aria-keyshortcuts", "M");
    const icon = shell.querySelector('[data-role="marker-icon"] svg');
    marker.replaceChildren(icon.cloneNode(true));
    shell.querySelector('[data-role="comment-tools"]').after(marker);
  }
  return { marker, header };
}
