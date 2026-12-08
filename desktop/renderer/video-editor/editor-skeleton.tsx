import { Skeleton } from "@app/ui/components/skeleton";
import {
  WORKBENCH_CHAT_PANEL_PERCENT,
  WORKBENCH_CHAT_PANEL_SIZE,
} from "@/scaffolds/desktop/workbench/workbench-layout";

export const videoEditorFrameClassName =
  "mr-3 mb-3 rounded-lg border border-border bg-background shadow-[0_1px_2px_rgb(0_0_0/0.04),0_8px_24px_-8px_rgb(0_0_0/0.12)]";

export function VideoEditorSkeleton() {
  return (
    <div
      className="grid size-full grid-rows-[minmax(0,1fr)_clamp(155px,35%,380px)] gap-2 overflow-hidden bg-background p-2"
      role="status"
    >
      <span className="sr-only">Opening video editor…</span>
      <Skeleton aria-hidden className="motion-reduce:animate-none" />
      <Skeleton aria-hidden className="motion-reduce:animate-none" />
    </div>
  );
}

export function VideoWorkspaceLoading({ showChat }: { showChat?: boolean }) {
  return (
    <div className="flex h-svh flex-col bg-background">
      <div className="desktop-drag-area desktop-title-bar-height shrink-0" />
      <div
        className="grid min-h-0 flex-1 grid-cols-1"
        style={
          showChat
            ? {
                gridTemplateColumns: `minmax(${WORKBENCH_CHAT_PANEL_SIZE.minSize}, ${WORKBENCH_CHAT_PANEL_PERCENT}fr) minmax(0, ${100 - WORKBENCH_CHAT_PANEL_PERCENT}fr)`,
              }
            : undefined
        }
      >
        {showChat && <div aria-hidden="true" />}
        <div className={`min-w-0 overflow-hidden ${videoEditorFrameClassName}`}>
          <VideoEditorSkeleton />
        </div>
      </div>
    </div>
  );
}
