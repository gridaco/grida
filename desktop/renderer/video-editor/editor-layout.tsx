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
import type { Editor } from "@nothing-sdk/n4-editor/viewer";
import { Bolt, BookmarkPlus, ChevronLeft, ChevronRight } from "lucide-react";
import {
  useCallback,
  useId,
  useMemo,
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
import { TimelineNavigationHistory } from "./timeline-navigation";
import { VideoTimelineRows } from "./timeline-rows";

export const VIDEO_TIMELINE_RULER_HEIGHT = 32;

export function VideoEditorLayout({
  mediaWidth,
  projectRoot,
  readMediaContext,
  prepareMediaComment,
  contextDismissal,
  mediaPanelRef,
  timelineHeight,
  editor,
  report,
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
  editor?: Editor;
  report(error: unknown): void;
}) {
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
              </div>
              <div
                className="visible absolute top-2 left-2 z-10"
                data-role="preview-error"
              />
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
                {editor && (
                  <TimelineMarkerButton
                    timeline={editor.timeline}
                    report={report}
                  />
                )}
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
          <nav
            className="timeline-toolbar gap-1 px-2 text-xs"
            aria-label="Timeline navigation"
          >
            <TimelineNavigation timeline={editor?.timeline} />
          </nav>
          <div className="timeline-body">
            <div className="timeline-sidebar" data-role="timeline-sidebar">
              <div
                className="timeline-transport"
                data-role="timeline-transport"
                style={{ height: VIDEO_TIMELINE_RULER_HEIGHT }}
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
                  <PlayFilledRoundedIcon
                    className="play-icon"
                    aria-hidden="true"
                  />
                  <PauseFilledRoundedIcon
                    className="pause-icon"
                    aria-hidden="true"
                  />
                </Button>
                <div className="timeline-time-control">
                  <label className="timeline-time-field">
                    <Input
                      className="h-full w-[10ch] min-w-0 rounded-none border-0 bg-transparent p-0 text-xs tabular-nums shadow-none focus-visible:ring-0 data-[time-unit=frames]:w-[9ch] md:text-xs dark:bg-transparent"
                      data-role="timeline-position"
                      aria-label="Timeline position"
                      title="Enter a time such as 0:01.500 or 1500 ms"
                      placeholder="—"
                      autoComplete="off"
                      spellCheck={false}
                      disabled
                    />
                    <span data-role="timeline-time-unit" aria-hidden="true">
                      ms
                    </span>
                  </label>
                  {editor && (
                    <TimelineOptions editor={editor} report={report} />
                  )}
                </div>
              </div>
              {editor && <VideoTimelineRows editor={editor} />}
            </div>
            <div className="timeline-plot" data-role="timeline-plot" />
          </div>
        </section>
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}

function useTimelineSubscription(timeline: TimelineController) {
  return useCallback(
    (listener: () => void) => timeline.subscribe(listener),
    [timeline]
  );
}

function TimelineMarkerButton({
  timeline,
  report,
}: {
  timeline: TimelineController;
  report(error: unknown): void;
}) {
  const subscribe = useTimelineSubscription(timeline);
  const canAdd = useSyncExternalStore(subscribe, () => timeline.canEditMarkers);
  const pending = useSyncExternalStore(subscribe, () => timeline.addingMarker);
  if (!canAdd) return null;

  return (
    <button
      type="button"
      data-role="add-marker"
      aria-label="Add marker"
      aria-keyshortcuts="M"
      title="Add marker (M)"
      disabled={pending}
      onClick={() => void timeline.addMarkerAtSkim().catch(report)}
    >
      <BookmarkPlus aria-hidden="true" />
    </button>
  );
}

function TimelineOptions({
  editor,
  report,
}: {
  editor: Editor;
  report(error: unknown): void;
}) {
  const { timeline } = editor;
  const subscribe = useTimelineSubscription(timeline);
  const subscribeEditor = useCallback(
    (listener: () => void) => editor.subscribeState(listener),
    [editor]
  );
  const unit = useSyncExternalStore(subscribe, () => timeline.timeUnit);
  const snap = useSyncExternalStore(subscribe, () => timeline.skimSnapEnabled);
  const loop = useSyncExternalStore(
    subscribeEditor,
    () => editor.state.loopPlayback
  );
  const unitsId = useId();
  const [loopPending, setLoopPending] = useState(false);

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="h-full rounded-s-none rounded-e-md border-s border-background text-foreground focus-visible:ring-inset"
          aria-label="Timeline options"
          title="Timeline options"
        >
          <Bolt className="size-3" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        aria-label="Timeline options"
        align="start"
        className="grid w-56 gap-2 p-2"
      >
        <div className="flex items-center justify-between gap-2 px-1">
          <label htmlFor={unitsId} className="text-xs text-muted-foreground">
            Units
          </label>
          <NativeSelect
            id={unitsId}
            size="sm"
            className="text-xs"
            value={unit}
            onChange={(event) =>
              timeline.setTimeUnit(
                event.currentTarget.value === "frames"
                  ? "frames"
                  : "milliseconds"
              )
            }
          >
            <NativeSelectOption value="milliseconds">
              Milliseconds
            </NativeSelectOption>
            <NativeSelectOption value="frames">Frames</NativeSelectOption>
          </NativeSelect>
        </div>
        <label className="flex items-center justify-between gap-2 px-1 text-xs">
          Snapping
          <input
            type="checkbox"
            className="accent-primary"
            checked={snap}
            onChange={(event) =>
              timeline.setSkimSnapEnabled(event.currentTarget.checked)
            }
          />
        </label>
        {loop !== undefined && (
          <label className="flex items-center justify-between gap-2 px-1 text-xs">
            Loop playback
            <input
              type="checkbox"
              className="accent-primary"
              checked={loop}
              disabled={loopPending}
              onChange={(event) => {
                setLoopPending(true);
                void editor
                  .setLoopPlayback(event.currentTarget.checked)
                  .catch(report)
                  .finally(() => setLoopPending(false));
              }}
            />
          </label>
        )}
      </PopoverContent>
    </Popover>
  );
}

const subscribeToEmptyHistory = () => () => {};
const emptyHistory = () => undefined;

function TimelineNavigation({ timeline }: { timeline?: TimelineController }) {
  const history = useMemo(
    () => timeline && new TimelineNavigationHistory(timeline),
    [timeline]
  );
  const navigation = useSyncExternalStore(
    history?.subscribe ?? subscribeToEmptyHistory,
    history?.getSnapshot ?? emptyHistory
  );
  const scopeName = navigation?.layout.scopePath
    ? timeline?.scopeNavigation.ancestors.at(-1)?.name
    : undefined;
  const title = scopeName?.replace(/(.+)\.[a-z][a-z\d]*$/i, "$1") || "Index";
  const use = navigation?.layout.use;

  return (
    <>
      <div className="timeline-navigation">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Back"
          title="Back"
          disabled={!navigation?.canGoBack}
          onClick={() => history?.move(-1)}
        >
          <ChevronLeft aria-hidden="true" />
        </Button>
        <span className="truncate text-center" title={title}>
          {title}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Forward"
          title="Forward"
          disabled={!navigation?.canGoForward}
          onClick={() => history?.move(1)}
        >
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>
      {use && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="col-start-3 justify-self-end"
          aria-label="Next use of this sequence"
          onClick={() => timeline?.navigate("nextUse")}
        >
          Use {use}
        </Button>
      )}
    </>
  );
}
