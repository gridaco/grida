import { Editor } from "@nothing-sdk/n4-editor/viewer";
import type {
  ViewerBridge,
  ViewerDocument,
} from "@nothing-sdk/n4-editor/types";
// The SDK uses these styles for the source picture and drop ghost in the preview.
import "@nothing-sdk/n4-editor/media.css";
import "@nothing-sdk/n4-editor/timeline.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { VideoHostBridge } from "../../src/bridge/video-comment";
import type { VideoWorkspaceController } from "../video-workspace-controller";
import {
  VIDEO_TIMELINE_RULER_HEIGHT,
  VideoEditorLayout,
} from "./editor-layout";
import { mountVideoComments } from "./comments";
import { mountVideoMediaPane } from "./media-pane";
import { mountPreviewError } from "./preview-error";
import { mountPreviewZoom } from "./preview-zoom";
import { mountTimelineTime } from "./timeline-time";
import { mountVideoMarkerDetails } from "./timeline-marker-details";
import { bindVideoPlaybackShortcut } from "./playback-shortcut";
import { SkimHold } from "./skim-hold";
import { VideoContextDismissal } from "./context-dismissal";

export function mountVideoEditor(
  shell: HTMLElement,
  bridge: VideoHostBridge,
  projectId: string,
  projectRoot: string | undefined,
  projectEntry: string | undefined,
  viewer: ViewerBridge | undefined,
  submitComment: VideoWorkspaceController["trySubmitComment"] | undefined,
  onCommentDraftChange: (
    draft: { label: string; signal: AbortSignal } | undefined
  ) => void,
  onReady: (projectId: string | undefined) => void
) {
  function element<T extends HTMLElement = HTMLElement>(role: string): T {
    const node = shell.querySelector<T>(`[data-role="${role}"]`);
    if (!node) throw new Error(`Missing video editor element: ${role}`);
    return node;
  }
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const skimHold = new SkimHold();
  const backdrop = element("context-dismissal");
  let media: ReturnType<typeof mountVideoMediaPane> | undefined;
  let session: Editor | undefined;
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
      if (target.closest('[data-role="timeline-plot"]')) {
        media?.clearSkim();
        session?.setTimelineSkim(at);
      } else if (target.closest('[data-role="media"]')) {
        session?.setTimelineSkim(null);
        media?.skimAt(target, at);
      }
    }
  );
  let layout: Root | undefined;
  const defaultMediaWidth = () =>
    Math.min(244, Math.max(152, shell.clientWidth * 0.2));
  const timelineHeight = Math.min(
    380,
    Math.max(155, shell.clientHeight * 0.35)
  );
  let mediaPanel: { resize(size: number): void } | null = null;
  const mediaPanelRef = (panel: typeof mediaPanel) => {
    mediaPanel = panel;
  };
  let timelineTime: ReturnType<typeof mountTimelineTime> | undefined;
  let comments: ReturnType<typeof mountVideoComments> | undefined;
  const readMediaContext = (target: Element, at?: [number, number]) =>
    media?.contextFor(target, at);
  const renderLayout = (mediaWidth?: number, editor?: Editor) =>
    flushSync(() =>
      layout?.render(
        createElement(VideoEditorLayout, {
          mediaWidth,
          projectRoot,
          mediaPanelRef,
          timelineHeight,
          editor,
          report,
          readMediaContext,
          prepareMediaComment: comments?.prepareMediaComment,
          contextDismissal,
        })
      )
    );
  let unsubscribeDocument: (() => void) | undefined;
  let unsubscribeState: (() => void) | undefined;
  let previewError: ReturnType<typeof mountPreviewError> | undefined;
  let previewZoom: ReturnType<typeof mountPreviewZoom> | undefined;
  let mediaResize: ResizeObserver | undefined;
  let closed = false;
  const report = (error: unknown) => {
    if (!closed) previewError?.show(error);
  };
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
      queueMicrotask(() => {
        previewError?.dispose();
        root.unmount();
      });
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
    previewError = mountPreviewError(element("preview-error"));
    const playback = element<HTMLButtonElement>("playback");
    const timelinePane = element("timeline");
    let mounted = false;
    let previewFrame: number | undefined;
    let readyReported = false;
    let editingText = false;
    let title: string;

    const togglePlayback = () => {
      if (closed || !session) return;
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
          event.target instanceof Node &&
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
      previewError?.clear();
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
      const editor = await Editor.open(viewer);
      if (closed) {
        await editor.close();
        return;
      }
      session = editor;
      const showDocument = (doc: ViewerDocument) => {
        const name = doc.snapshot.name;
        if (title === name) return;
        title = name;
        if (readyReported)
          void bridge.projectReady(projectId, name).catch(report);
      };
      showDocument(session.document);
      unsubscribeDocument = session.subscribe(showDocument);
      const preview = await session.mountPreview({
        preview: element<HTMLCanvasElement>("preview"),
        hud: element<HTMLCanvasElement>("hud"),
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
          skimHold,
          contextDismissal
        );
      }
      const stage = element("editor-stage");
      const mediaPanelWidth = () =>
        Math.round(
          stage.getBoundingClientRect().left -
            timelinePane.getBoundingClientRect().left
        );
      const syncSidebarWidth = () =>
        timelinePane.style.setProperty(
          "--timeline-sidebar-width",
          mediaPanelWidth() + "px"
        );
      if (media) syncSidebarWidth();
      // Grida's Appearance setting changes the root class independently of the OS theme.
      const themeRoot = shell.ownerDocument.documentElement;
      let dark = themeRoot.classList.contains("dark");
      const themeObserver = new MutationObserver(() => {
        const nextDark = themeRoot.classList.contains("dark");
        if (nextDark === dark) return;
        dark = nextDark;
        editor.refreshTimelinePalette();
      });
      themeObserver.observe(themeRoot, { attributeFilter: ["class"] });
      signal.addEventListener("abort", () => themeObserver.disconnect(), {
        once: true,
      });
      const timeline = await session.mountTimeline({
        timeline: element("timeline-plot"),
        mountMarkerDetails: mountVideoMarkerDetails,
        timelineHeights: { ruler: VIDEO_TIMELINE_RULER_HEIGHT },
        timelineSkimHold: skimHold,
      });
      if (closed) return;
      timelineTime = mountTimelineTime(
        element<HTMLInputElement>("timeline-position"),
        element("timeline-time-unit"),
        timeline,
        () => previewFrame,
        (frame: number) => editor.seek(frame)
      );
      previewZoom = mountPreviewZoom(
        element("preview-zoom"),
        preview.zoom,
        shell.querySelector<HTMLSelectElement>('[data-role="resize-mode"]') ??
          undefined
      );
      mounted = true;
      if (media) {
        mediaResize = new ResizeObserver(() => {
          syncSidebarWidth();
          const nextWidth = defaultMediaWidth();
          if (nextWidth === mediaWidth) return;
          const previousWidth = mediaWidth;
          mediaWidth = nextWidth;
          // Chat can resize the video view after the editor mounts.
          requestAnimationFrame(() => {
            if (
              !closed &&
              nextWidth === mediaWidth &&
              Math.abs(mediaPanelWidth() - previousWidth) < 2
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
      renderLayout(media ? mediaWidth : undefined, editor);

      const showPlayback = ({ playing }: Editor["state"]) => {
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
          if (command && editor.document.editable) {
            if (event.code === "KeyZ") {
              event.preventDefault();
              if (!event.repeat) {
                const edit = event.shiftKey ? editor.redo() : editor.undo();
                void edit.catch(report);
              }
            } else if (event.code === "KeyY" && !event.shiftKey) {
              event.preventDefault();
              if (!event.repeat) void editor.redo().catch(report);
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
            timeline.canEditMarkers
          ) {
            event.preventDefault();
            if (!event.repeat) void timeline.addMarkerAtSkim().catch(report);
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
