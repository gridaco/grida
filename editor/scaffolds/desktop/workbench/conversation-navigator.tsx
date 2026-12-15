"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { cn } from "@app/ui/lib/utils";

const pitch = 10;
const maxTicks = 64;
const tickWidths = [26, 20, 14, 10];

type Entry = { key: string; request: string; answer?: string };

function requestAt(rail: HTMLElement, clientY: number, length: number) {
  const { top, bottom } = rail.getBoundingClientRect();
  if (clientY < top || clientY >= bottom) return;
  const row = Math.floor((rail.scrollTop + clientY - top) / pitch);
  return Math.max(0, Math.min(length - 1, row));
}

/** Keep the reading position clear of the faded edges without moving the
 * rail on every step through the middle of the visible requests. */
function reveal(rail: HTMLElement, index: number, count: number) {
  const margin = Math.min(3, Math.floor((count - 1) / 2));
  const top = (index - margin) * pitch;
  const bottom = (index + 1 + margin - count) * pitch;
  if (rail.scrollTop > top) rail.scrollTop = top;
  else if (rail.scrollTop < bottom) rail.scrollTop = bottom;
}

/** One tab stop for the whole conversation. Only committing a preview moves
 * the transcript. Keep the selection by identity while older pages arrive. */
export function ConversationNavigator({
  entries,
  activeKey,
  pendingKey,
  onNavigate,
}: {
  entries: readonly Entry[];
  activeKey: string | undefined;
  pendingKey?: string;
  onNavigate: (key: string) => void;
}) {
  const area = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const pointerClientY = useRef<number | null>(null);
  const [height, setHeight] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [previewKey, setPreview] = useState<string>();
  const indices = useMemo(() => {
    const map = new Map<string, number>();
    entries.forEach(({ key }, index) => map.set(key, index));
    return map;
  }, [entries]);
  const visible = entries.length > 1;
  useLayoutEffect(() => {
    if (!area.current) return;
    const observer = new ResizeObserver(([size]) =>
      setHeight(size.contentRect.height)
    );
    observer.observe(area.current);
    return () => observer.disconnect();
  }, [visible]);
  const count = Math.min(entries.length, maxTicks, Math.floor(height / pitch));
  const last = entries.length - 1;
  const active = indices.get(pendingKey ?? activeKey ?? "") ?? last;
  const preview =
    previewKey === undefined ? undefined : indices.get(previewKey);
  const previous = useRef({ indices, height, count });
  useLayoutEffect(() => {
    const rail = track.current;
    const before = previous.current;
    previous.current = { indices, height, count };
    if (!rail) return;
    const clientY = pointerClientY.current;
    if (preview !== undefined && clientY !== null) {
      if (before.indices === indices && before.height === height) return;
      // Keep the end pinned as the pane settles. Elsewhere compensate for
      // older requests arriving above the hovered request.
      const prior = before.indices.get(entries[preview].key);
      if (
        count < before.count &&
        rail.scrollTop >= (before.indices.size - before.count) * pitch
      )
        rail.scrollTop = (entries.length - count) * pitch;
      else if (prior !== undefined && prior !== preview)
        rail.scrollTop += (preview - prior) * pitch;
      const row = requestAt(rail, clientY, entries.length);
      if (row === undefined) {
        pointerClientY.current = null;
        setPreview(undefined);
        return;
      }
      setPreview(entries[row].key);
    } else reveal(rail, preview ?? active, count);
    setScrollTop(rail.scrollTop);
  }, [active, count, entries, height, indices, preview]);

  if (!visible) return null;
  const index = preview ?? active;
  const entry = entries[index];
  // The spacer provides native scrolling. Mount only the marks whose
  // centers fall inside this viewport, including during fractional scrolls.
  const first = Math.max(
    0,
    Math.min(entries.length - count, Math.round(scrollTop / pitch))
  );
  const center =
    (height - count * pitch) / 2 + (index + 0.5) * pitch - scrollTop;
  const clamp = (i: number) => Math.min(last, Math.max(0, i));

  function point(rail: HTMLElement, clientY: number) {
    const row = requestAt(rail, clientY, entries.length);
    if (row === undefined) return dismiss();
    pointerClientY.current = clientY;
    setPreview(entries[row].key);
  }

  function dismiss() {
    pointerClientY.current = null;
    setPreview(undefined);
  }

  function select(position: number) {
    pointerClientY.current = null;
    setPreview(entries[clamp(position)].key);
  }

  function jump(key: string) {
    dismiss();
    if (key !== pendingKey) onNavigate(key);
  }

  return (
    <div
      ref={area}
      data-testid="conversation-navigator"
      aria-live="off"
      className="pointer-events-none absolute inset-x-0 inset-y-2 z-[5] flex items-center select-none"
    >
      {count >= 2 && (
        <div
          ref={track}
          role="slider"
          tabIndex={0}
          aria-label="Conversation navigator"
          aria-description="Use the arrow keys to preview turns. Press Enter to jump or Escape to cancel."
          aria-orientation="vertical"
          aria-valuemin={1}
          aria-valuemax={entries.length}
          aria-valuenow={index + 1}
          aria-valuetext={`Turn ${index + 1} of ${entries.length}. ${entry.request}`}
          aria-busy={pendingKey !== undefined}
          className={cn(
            "desktop-no-drag pointer-events-auto max-h-full w-9 cursor-pointer overflow-x-hidden overflow-y-auto overscroll-y-contain rounded-md outline-none [overflow-anchor:none] [scrollbar-width:none] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
            entries.length > count &&
              "scroll-fade-y [--scroll-fade-reveal:10px] [--scroll-fade-size:min(20%,2rem)]"
          )}
          style={{ height: count * pitch }}
          onScroll={({ currentTarget: rail }) => {
            setScrollTop(rail.scrollTop);
            if (pointerClientY.current !== null)
              point(rail, pointerClientY.current);
          }}
          onPointerEnter={(event) => point(event.currentTarget, event.clientY)}
          onWheel={(event) => {
            // A click or keyboard selection dismissed the last preview.
            if (
              pointerClientY.current === null &&
              !event.ctrlKey &&
              !event.metaKey
            )
              point(event.currentTarget, event.clientY);
          }}
          onPointerMove={(event) => {
            if (event.movementY || preview === undefined)
              point(event.currentTarget, event.clientY);
          }}
          onPointerLeave={() => {
            if (pointerClientY.current !== null) dismiss();
          }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={({ currentTarget: rail, clientY, detail }) => {
            const row = detail
              ? requestAt(rail, clientY, entries.length)
              : index;
            if (row !== undefined) jump(entries[row].key);
          }}
          onFocus={() => {
            if (preview === undefined) select(active);
          }}
          onBlur={dismiss}
          onKeyDown={(event) => {
            if (event.altKey || event.metaKey || event.ctrlKey) return;
            const targets: Record<string, number> = {
              Home: 0,
              End: last,
              ArrowUp: index - 1,
              ArrowLeft: index - 1,
              ArrowDown: index + 1,
              ArrowRight: index + 1,
              PageUp: index - count,
              PageDown: index + count,
            };
            if (Object.hasOwn(targets, event.key)) select(targets[event.key]);
            else if (event.key === "Enter" || event.key === " ")
              jump(entry.key);
            else if (event.key === "Escape") dismiss();
            else return;
            event.stopPropagation();
            event.preventDefault();
          }}
        >
          <div
            aria-hidden
            className="pointer-events-none relative"
            style={{ height: entries.length * pitch }}
          >
            {Array.from({ length: count }, (_, offset) => {
              const i = first + offset;
              const width =
                preview === undefined
                  ? i === active
                    ? 14
                    : 6
                  : (tickWidths[Math.abs(i - index)] ?? 6);
              return (
                <span
                  key={entries[i].key}
                  className={cn(
                    "absolute left-2 h-[2px] w-[6px] origin-left transition-[transform,background-color] duration-100 motion-reduce:transition-none",
                    i === index
                      ? "bg-foreground"
                      : i === active
                        ? "bg-foreground/55"
                        : "bg-foreground/20",
                    pendingKey && i === active && "motion-safe:animate-pulse"
                  )}
                  style={{
                    top: (i + 0.5) * pitch - 1,
                    transform: `scaleX(${width / 6})`,
                  }}
                />
              );
            })}
          </div>
        </div>
      )}
      {preview !== undefined && count >= 2 && (
        <div
          aria-hidden
          className="absolute right-2 left-11 max-h-full max-w-80 overflow-hidden rounded-xl border bg-popover p-2 text-[13px]/5 text-popover-foreground shadow-lg"
          style={{
            top: center,
            // Center on the tick, clamping by the card's actual height.
            transform: `translateY(clamp(${-center}px, -50%, calc(${height - center}px - 100%)))`,
          }}
        >
          <p dir="auto" className="truncate font-medium">
            {entry.request}
          </p>
          {entry.answer && (
            <p
              dir="auto"
              className="mt-1 line-clamp-3 text-muted-foreground [overflow-wrap:anywhere]"
            >
              {entry.answer}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
