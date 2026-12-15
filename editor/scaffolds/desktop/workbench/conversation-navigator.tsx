"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { cn } from "@app/ui/lib/utils";

const pitch = 10;
const maxTicks = 64;
const tickWidths = [26, 20, 14, 10];

type Entry = { key: string; request: string; answer?: string };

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
  const [height, setHeight] = useState(0);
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
  if (!visible) return null;

  // At high density a tick represents a group. Pointer position still spans
  // every pixel of the track, and the wheel and arrows step by single turns.
  const count = Math.min(entries.length, maxTicks, Math.floor(height / pitch));
  const last = entries.length - 1;
  const active = indices.get(pendingKey ?? activeKey ?? "") ?? last;
  const preview =
    previewKey === undefined ? undefined : indices.get(previewKey);
  const index = preview ?? active;
  const entry = entries[index];
  const slot = (i: number) => Math.round((i * (count - 1)) / last);
  const current = slot(active);
  const selected = slot(index);
  const center = height / 2 + (selected - (count - 1) / 2) * pitch;
  const clamp = (i: number) => Math.min(last, Math.max(0, i));
  const atPointer = (y: number) =>
    entries[clamp(Math.round(((y / pitch - 0.5) * last) / (count - 1)))];

  function jump(key: string) {
    setPreview(undefined);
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
          className="desktop-no-drag pointer-events-auto flex w-8 cursor-pointer flex-col justify-around rounded-md pl-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          style={{ height: count * pitch }}
          onPointerEnter={(event) =>
            setPreview(atPointer(event.nativeEvent.offsetY).key)
          }
          onPointerMove={(event) => {
            if (event.movementY || preview === undefined)
              setPreview(atPointer(event.nativeEvent.offsetY).key);
          }}
          onPointerLeave={() => setPreview(undefined)}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) =>
            jump(
              preview === undefined && event.detail
                ? atPointer(event.nativeEvent.offsetY).key
                : entry.key
            )
          }
          onWheel={(event) => {
            if (event.deltaY && !event.ctrlKey && !event.metaKey)
              setPreview(entries[clamp(index + Math.sign(event.deltaY))].key);
          }}
          onFocus={() => setPreview(entry.key)}
          onBlur={() => setPreview(undefined)}
          onKeyDown={(event) => {
            if (event.altKey || event.metaKey || event.ctrlKey) return;
            const targets: Record<string, number> = {
              Home: 0,
              End: last,
              ArrowUp: index - 1,
              ArrowLeft: index - 1,
              ArrowDown: index + 1,
              ArrowRight: index + 1,
              PageUp: index - 10,
              PageDown: index + 10,
            };
            if (Object.hasOwn(targets, event.key))
              setPreview(entries[clamp(targets[event.key])].key);
            else if (event.key === "Enter" || event.key === " ")
              jump(entry.key);
            else if (event.key === "Escape") setPreview(undefined);
            else return;
            event.stopPropagation();
            event.preventDefault();
          }}
        >
          {Array.from({ length: count }, (_, i) => {
            const width =
              preview === undefined
                ? i === current
                  ? 14
                  : 6
                : (tickWidths[Math.abs(i - selected)] ?? 6);
            return (
              <span
                key={i}
                aria-hidden
                className={cn(
                  "pointer-events-none h-[2px] w-[6px] origin-left transition-[transform,background-color] duration-100 motion-reduce:transition-none",
                  i === selected
                    ? "bg-foreground"
                    : i === current
                      ? "bg-foreground/55"
                      : "bg-foreground/20",
                  pendingKey && i === current && "motion-safe:animate-pulse"
                )}
                style={{ transform: `scaleX(${width / 6})` }}
              />
            );
          })}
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
