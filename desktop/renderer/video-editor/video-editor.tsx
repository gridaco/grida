import { useEffect, useRef, useState } from "react";
import type { ViewerBridge } from "@nothing-sdk/n4-editor/types";
import { VideoCommentComposer } from "./comment-composer";
import { VideoCommentPin } from "./comment-pin";
import type { VideoWorkspaceController } from "../video-workspace-controller";
import type { VideoHostBridge } from "../../src/bridge/video-comment";
import { VideoEditorSkeleton } from "./editor-skeleton";
import { mountVideoEditor } from "./renderer";

export function VideoEditorSurface({
  bridge,
  projectId,
  projectRoot,
  projectEntry,
  onReady,
  submitComment,
}: {
  bridge: VideoHostBridge;
  projectId: string;
  projectRoot?: string;
  projectEntry?: string;
  onReady(projectId: string | undefined): void;
  submitComment?: VideoWorkspaceController["trySubmitComment"];
}) {
  const shell = useRef<HTMLElement>(null);
  const [comment, setComment] = useState<{
    label: string;
    signal: AbortSignal;
  }>();
  useEffect(() => {
    if (!shell.current) return;
    const viewer = (window as Window & { n4Viewer?: ViewerBridge }).n4Viewer;
    return mountVideoEditor(
      shell.current,
      bridge,
      projectId,
      projectRoot,
      projectEntry,
      viewer,
      submitComment,
      setComment,
      onReady
    );
  }, [bridge, projectId, projectRoot, projectEntry, submitComment, onReady]);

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
      <div data-role="marker-icon" hidden>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M19 21l-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
          <path d="M12 7v6m-3-3h6" />
        </svg>
      </div>
      <div
        className="comment-overlay"
        data-role="comment-overlay"
        popover="manual"
      >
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
        <VideoCommentComposer
          className="comment-composer motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:duration-150"
          label={comment?.label}
          draftSignal={comment?.signal}
          sendDisabled={!comment}
          hidden
        />
      </div>
    </section>
  );
}
