import { useEffect, useRef, useState } from "react";
import { TooltipPortalContainer } from "@app/ui/components/tooltip";
import { VideoDocument } from "../../src/bridge/video-document";
import { VideoCommentComposer } from "./comment-composer";
import { VideoCommentPin } from "./comment-pin";
import type { VideoCommentSubmission } from "../video-comment-submission";
import type { OverlayCommentDraft } from "./comments";
import {
  VIDEO_VIEWER,
  type VideoHostBridge,
} from "../../src/bridge/video-comment";
import { VideoEditorSkeleton } from "./editor-skeleton";
import { mountVideoEditor } from "./renderer";

export function VideoEditorSurface({
  bridge,
  projectId,
  projectRoot,
  projectEntry,
  onReady,
  captureSubmit,
}: {
  bridge: VideoHostBridge;
  projectId: string;
  projectRoot?: string;
  projectEntry?: string;
  onReady(projectId: string | undefined): void;
  captureSubmit?: VideoCommentSubmission["captureSubmit"];
}) {
  const shell = useRef<HTMLElement>(null);
  const [tooltipContainer, setTooltipContainer] =
    useState<HTMLDivElement | null>(null);
  const [comment, setComment] = useState<OverlayCommentDraft>();
  useEffect(() => {
    if (!shell.current) return;
    const viewer = (window as Window & { [VIDEO_VIEWER]?: VideoDocument.Wire })[
      VIDEO_VIEWER
    ];
    return mountVideoEditor(
      shell.current,
      bridge,
      projectId,
      projectRoot,
      projectEntry,
      viewer && VideoDocument.connect(viewer),
      captureSubmit,
      setComment,
      onReady
    );
  }, [bridge, projectId, projectRoot, projectEntry, captureSubmit, onReady]);

  return (
    <section
      aria-label="Video editor"
      className="editor-shell"
      data-role="editor-shell"
      data-video-editor=""
      ref={shell}
      tabIndex={-1}
    >
      <div className="editor-loading absolute inset-0">
        <VideoEditorSkeleton />
      </div>
      <div className="editor-frame" data-role="editor-layout" />
      <div
        className="absolute inset-0 z-40"
        data-role="context-dismissal"
        aria-hidden
        hidden
      />
      <div
        className="comment-overlay"
        data-role="comment-overlay"
        popover="manual"
      >
        <canvas
          className="absolute"
          data-role="comment-time-range"
          aria-hidden="true"
          hidden
        />
        <div
          className="comment-region"
          data-role="comment-region"
          aria-hidden="true"
          hidden
        />
        <div
          className="comment-region-origin"
          data-role="comment-region-origin"
          aria-hidden="true"
          hidden
        />
        <VideoCommentPin className="absolute" hidden />
        <TooltipPortalContainer value={tooltipContainer}>
          <VideoCommentComposer
            className="comment-composer motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:duration-150"
            draft={comment}
            onSent={comment?.close}
            hidden
          />
        </TooltipPortalContainer>
        <div ref={setTooltipContainer} className="pointer-events-auto" />
      </div>
    </section>
  );
}
