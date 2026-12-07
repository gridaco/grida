import { Button } from "@app/ui/components/button";
import { Input } from "@app/ui/components/input";
import {
  NativeSelect,
  NativeSelectOption,
} from "@app/ui/components/native-select";
import {
  PauseFilledRoundedIcon,
  PlayFilledRoundedIcon,
} from "@grida/react-icons";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@app/ui/components/popover";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@app/ui/components/resizable";

import type { TimelineController } from "@nothing-sdk/n4-editor/timeline";
import {
  useCallback,
  useId,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import {
  VideoMediaContextMenu,
  type PrepareMediaComment,
} from "./media-context-menu";
import type { MediaContext } from "./media-pane";
import type { VideoContextDismissal } from "./context-dismissal";

type TimelineTimeUnit = "milliseconds" | "frames";

export function VideoEditorLayout({
  mediaWidth,
  projectRoot,
  readMediaContext,
  prepareMediaComment,
  contextDismissal,
  mediaPanelRef,
  timelineHeight,
  timeline,
  onTimelineUnitChange,
}: {
  mediaWidth?: number;
  projectRoot?: string;
  readMediaContext(
    target: Element,
    at?: [number, number]
  ): MediaContext | undefined;
  prepareMediaComment?: PrepareMediaComment;
  contextDismissal: VideoContextDismissal;
  mediaPanelRef: ComponentProps<typeof ResizablePanel>["panelRef"];
  timelineHeight: number;
  timeline?: TimelineController;
  onTimelineUnitChange(unit: TimelineTimeUnit): void;
}) {
  const unitsId = useId();
  const [unit, setUnit] = useState<TimelineTimeUnit>("milliseconds");

  return (
    <ResizablePanelGroup orientation="vertical">
      <ResizablePanel id="video-body">
        <ResizablePanelGroup orientation="horizontal">
          {mediaWidth !== undefined && (
            <>
              <ResizablePanel
                id="video-media"
                panelRef={mediaPanelRef}
                defaultSize={mediaWidth - 1}
                minSize={120}
                maxSize="55%"
                groupResizeBehavior="preserve-pixel-size"
              >
                <VideoMediaContextMenu
                  projectRoot={projectRoot}
                  readContext={readMediaContext}
                  prepareComment={prepareMediaComment}
                  contextDismissal={contextDismissal}
                />
              </ResizablePanel>
              <ResizableHandle
                aria-label="Resize Media panel"
                className="z-10"
              />
            </>
          )}
          <ResizablePanel key="preview" id="video-preview">
            <section
              className="editor-stage"
              data-role="editor-stage"
              aria-label="Preview"
            >
              <div className="viewport" data-role="viewport">
                <canvas data-role="preview" aria-label="Video preview"></canvas>
                <canvas
                  className="hud"
                  data-role="hud"
                  aria-hidden="true"
                ></canvas>
                <p
                  className="status editor-status"
                  data-role="editor-status"
                  role="status"
                />
              </div>
              <div
                className="absolute top-2 right-2 z-10"
                data-role="preview-zoom"
              />
              <div
                className="stage-controls"
                role="group"
                aria-label="Video tools"
              >
                <div
                  className="stage-tools"
                  data-role="comment-tools"
                  role="group"
                  aria-label="Editing mode"
                  hidden
                >
                  <button
                    type="button"
                    data-role="select-tool"
                    aria-label="Select"
                    aria-keyshortcuts="V"
                    aria-pressed="true"
                    title="Select (V)"
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="m4 4 7.1 16 2.6-6.3 6.3-2.6L4 4Z" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    data-role="comment-tool"
                    aria-label="Comment"
                    aria-keyshortcuts="C"
                    aria-pressed="false"
                    title="Comment (C)"
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M21 11.5a8.4 8.4 0 0 1-8.5 8.5H3l1.7-4A8.5 8.5 0 1 1 21 11.5Z" />
                      <path d="M9 11.5h6m-3-3v6" />
                    </svg>
                  </button>
                </div>
              </div>
            </section>
          </ResizablePanel>
        </ResizablePanelGroup>
      </ResizablePanel>
      <ResizableHandle aria-label="Resize Timeline pane" className="z-10" />
      <ResizablePanel
        id="video-timeline"
        defaultSize={timelineHeight - 1}
        minSize={110}
        maxSize="65%"
        groupResizeBehavior="preserve-pixel-size"
      >
        <section
          className="editor-timeline"
          data-role="timeline"
          aria-label="Timeline"
        >
          <div
            className="timeline-transport"
            data-role="timeline-transport"
            hidden
          >
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="text-foreground"
              data-role="playback"
              aria-label="Play"
              aria-keyshortcuts="Space"
              title="Play (Space)"
              disabled
            >
              <PlayFilledRoundedIcon className="play-icon" aria-hidden="true" />
              <PauseFilledRoundedIcon
                className="pause-icon"
                aria-hidden="true"
              />
            </Button>
            <Input
              className="h-6 min-w-0 flex-1 border-transparent bg-muted px-1.5 py-0 font-mono text-xs tabular-nums shadow-none md:text-xs dark:bg-muted"
              data-role="timeline-position"
              aria-label="Timeline position"
              title="Enter a time such as 0:01.500 or 1500 ms"
              placeholder="—"
              autoComplete="off"
              spellCheck={false}
              disabled
            />
            {timeline && (
              <Popover>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="text-muted-foreground"
                    aria-label="Timeline options"
                    title="Timeline options"
                  >
                    <svg
                      viewBox="0 0 24 24"
                      aria-hidden="true"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                    >
                      <circle cx="5" cy="12" r="1" />
                      <circle cx="12" cy="12" r="1" />
                      <circle cx="19" cy="12" r="1" />
                    </svg>
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  aria-label="Timeline options"
                  align="start"
                  className="grid w-56 gap-2 p-2"
                  onOpenAutoFocus={(event) => {
                    event.preventDefault();
                    if (event.currentTarget instanceof HTMLElement) {
                      event.currentTarget.focus({ preventScroll: true });
                    }
                  }}
                >
                  <div className="flex items-center justify-between gap-2 px-1">
                    <label
                      htmlFor={unitsId}
                      className="text-xs text-muted-foreground"
                    >
                      Units
                    </label>
                    <NativeSelect
                      id={unitsId}
                      size="sm"
                      className="text-xs"
                      value={unit}
                      onChange={(event) => {
                        const next =
                          event.currentTarget.value === "frames"
                            ? "frames"
                            : "milliseconds";
                        setUnit(next);
                        onTimelineUnitChange(next);
                      }}
                    >
                      <NativeSelectOption value="milliseconds">
                        Milliseconds
                      </NativeSelectOption>
                      <NativeSelectOption value="frames">
                        Frames
                      </NativeSelectOption>
                    </NativeSelect>
                  </div>
                  <div className="flex justify-end gap-1 px-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="Zoom out"
                      onClick={() => timeline.navigate("wider")}
                    >
                      −
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="Zoom in"
                      onClick={() => timeline.navigate("closer")}
                    >
                      +
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      aria-label="Fit timeline"
                      onClick={() => timeline.navigate("fit")}
                    >
                      Fit
                    </Button>
                  </div>
                  <TimelineNavigation timeline={timeline} />
                </PopoverContent>
              </Popover>
            )}
          </div>
        </section>
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}

function TimelineNavigation({ timeline }: { timeline: TimelineController }) {
  const subscribe = useCallback(
    (listener: () => void) => timeline.subscribe(listener),
    [timeline]
  );
  const { scopePath, use } = useSyncExternalStore(subscribe, () =>
    timeline.layout()
  );
  if (!scopePath) return null;

  return (
    <div className="flex items-center justify-between gap-2 px-1">
      <Button variant="ghost" size="xs" onClick={() => timeline.navigate("up")}>
        Back to parent timeline
      </Button>
      {use && (
        <Button
          variant="ghost"
          size="xs"
          aria-label="Next use of this sequence"
          onClick={() => timeline.navigate("nextUse")}
        >
          Use {use}
        </Button>
      )}
    </div>
  );
}
