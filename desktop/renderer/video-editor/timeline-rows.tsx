import {
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { Editor } from "@nothing-sdk/n4-editor/viewer";

export function VideoTimelineRows({ editor }: { editor: Editor }) {
  const { timeline } = editor;
  const sidebar = useRef<HTMLDivElement>(null);
  const hovered = useRef<string | undefined>(undefined);
  const subscribe = useCallback(
    (change: () => void) => timeline.subscribe(change),
    [timeline]
  );
  const { scope, rows, scrollTop, viewportHeight } = useSyncExternalStore(
    subscribe,
    () => timeline.rowLayout()
  );
  const visible = rows.filter(
    ({ top, height }) =>
      top - scrollTop < viewportHeight && top + height > scrollTop
  );

  useEffect(() => {
    const element = sidebar.current;
    if (!element) return;
    function scroll(event: WheelEvent) {
      if (
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        Math.abs(event.deltaX) > Math.abs(event.deltaY)
      )
        return;
      event.preventDefault();
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? timeline.layout().heights.row
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? timeline.rowLayout().viewportHeight
            : 1;
      timeline.scrollRows(event.deltaY * unit);
    }
    element.addEventListener("wheel", scroll, { passive: false });
    return () => {
      element.removeEventListener("wheel", scroll);
      if (hovered.current !== undefined) editor.setHover(null);
    };
  }, [editor, timeline]);

  useEffect(() => {
    if (
      hovered.current !== undefined &&
      !visible.some(({ id }) => JSON.stringify([scope, id]) === hovered.current)
    ) {
      hovered.current = undefined;
      editor.setHover(null);
    }
  }, [editor, scope, visible]);

  return (
    <div
      className="timeline-rows"
      aria-label="Timeline rows"
      ref={sidebar}
      onKeyDown={(event) => {
        if (
          !event.defaultPrevented &&
          !(
            event.key === "Enter" && event.target instanceof HTMLButtonElement
          ) &&
          timeline.keyboard(
            event.key,
            event.shiftKey,
            event.metaKey || event.ctrlKey
          )
        )
          event.preventDefault();
      }}
    >
      <div className="timeline-row-list">
        {visible.map((row) => {
          const key = JSON.stringify([scope, row.id]);
          const track = row.track;
          const sound = track?.track.startsWith("A");
          const ToggleIcon = sound
            ? track?.enabled
              ? Volume2
              : VolumeX
            : track?.enabled
              ? Eye
              : EyeOff;
          const toggleLabel = sound
            ? track?.enabled
              ? "Mute "
              : "Unmute "
            : track?.enabled
              ? "Hide "
              : "Show ";
          return (
            <div
              key={key}
              className="timeline-row"
              data-timeline-row={row.id}
              data-selected={row.selected || undefined}
              data-disabled-track={track?.enabled === false || undefined}
              style={{
                top: row.top - scrollTop,
                height: row.height,
                paddingInlineStart: 8 + row.depth * 12,
              }}
              onPointerEnter={(event) => {
                if (
                  event.pointerType !== "touch" &&
                  !event.buttons &&
                  row.kind === "layer" &&
                  row.target?.kind === "layer"
                ) {
                  hovered.current = key;
                  editor.setHover(row.target);
                }
              }}
              onPointerLeave={() => {
                if (hovered.current === key) {
                  hovered.current = undefined;
                  editor.setHover(null);
                }
              }}
            >
              {row.expandable ? (
                <button
                  type="button"
                  data-role="timeline-row-disclosure"
                  aria-label={
                    (row.expanded ? "Collapse " : "Expand ") + row.label
                  }
                  aria-expanded={row.expanded}
                  onClick={() => timeline.setRowExpanded(row.id, !row.expanded)}
                >
                  {row.expanded ? (
                    <ChevronDown aria-hidden="true" />
                  ) : (
                    <ChevronRight aria-hidden="true" />
                  )}
                </button>
              ) : row.kind !== "lane" ? (
                <span className="timeline-row-indent" />
              ) : null}
              <button
                type="button"
                className="timeline-row-label"
                data-role="timeline-row"
                aria-pressed={row.selected}
                title={row.kind === "lane" ? undefined : row.label}
                onClick={() =>
                  row.target
                    ? timeline.selectTarget(row.target)
                    : timeline.selectRow(row.id)
                }
              >
                {row.label}
              </button>
              {track?.editable && (
                <button
                  type="button"
                  data-role="timeline-track-toggle"
                  title={toggleLabel + row.label}
                  aria-label={toggleLabel + row.label}
                  onClick={() =>
                    timeline.setTrackEnabled(track, !track.enabled)
                  }
                >
                  <ToggleIcon aria-hidden="true" />
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
