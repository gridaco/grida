import { useEffect, useRef } from "react";
import { EditorSelectionIndicator } from "@/kits/agent-chat/editor-selection-indicator";
import type { VideoWorkspaceController } from "../video-workspace-controller";
import type { VideoHostBridge } from "../../src/bridge/video-comment";
import { VideoEditorSkeleton } from "./editor-skeleton";
import { mountVideoEditor } from "./renderer.mjs";

export function VideoEditorSurface({
  bridge,
  projectId,
  submitComment,
}: {
  bridge: VideoHostBridge;
  projectId: string;
  submitComment?: VideoWorkspaceController["submitComment"];
}) {
  const shell = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!shell.current) return;
    const viewer = (window as Window & { n4Viewer?: unknown }).n4Viewer;
    return mountVideoEditor(
      shell.current,
      bridge,
      projectId,
      viewer,
      submitComment
    );
  }, [bridge, projectId, submitComment]);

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
        <div
          className="comment-mark"
          data-role="comment-mark"
          aria-hidden="true"
          hidden
        >
          <svg viewBox="0 0 24 24">
            <path d="M21 11.5a8.4 8.4 0 0 1-8.5 8.5H3l1.7-4A8.5 8.5 0 1 1 21 11.5Z" />
          </svg>
        </div>
        <form
          className="comment-composer motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:duration-150"
          data-role="comment-composer"
          aria-label="Video comment"
          hidden
        >
          <div className="comment-field">
            <div className="mx-2 mt-1 min-w-0">
              <EditorSelectionIndicator
                label={
                  <span id="video-comment-target" data-role="comment-target" />
                }
              />
            </div>
            <div className="flex items-end gap-1 pl-2">
              <textarea
                id="video-comment"
                data-role="comment-text"
                aria-label="Comment"
                aria-describedby="video-comment-target"
                rows={1}
                maxLength={4000}
                placeholder="Add a comment…"
                required
              />
              <button
                type="button"
                data-role="comment-cancel"
                aria-label="Cancel comment"
                title="Cancel (Esc)"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="m6 6 12 12M18 6 6 18" />
                </svg>
              </button>
              <button
                type="submit"
                data-role="comment-open-chat"
                aria-label="Send to Chat"
                title="Send to Chat (Enter)"
                disabled
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12 19V5m-6 6 6-6 6 6" />
                </svg>
              </button>
            </div>
          </div>
          <p className="status" data-role="comment-error" role="status" />
        </form>
      </div>
    </section>
  );
}
