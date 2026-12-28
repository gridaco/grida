"use client";

import { cn } from "@app/ui/lib/utils";

/** Compact native speed menu shared by the audio and video controls. */
export function PlaybackSpeed({
  value,
  onChange,
  className,
}: {
  value: number;
  onChange: (speed: number) => void;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "relative inline-grid h-8 w-10 shrink-0 place-items-center rounded-md text-xs font-medium tabular-nums hover:bg-foreground/5 focus-within:ring-1",
        className
      )}
    >
      {value}×
      <select
        className="absolute inset-0 size-full cursor-pointer opacity-0"
        aria-label="Playback speed"
        title="Playback speed"
        value={value}
        onChange={(event) => onChange(Number(event.currentTarget.value))}
      >
        {[0.25, 0.5, 0.75, 1, 1.25, 1.5, 2].map((speed) => (
          <option key={speed} value={speed}>
            {speed}×
          </option>
        ))}
      </select>
    </span>
  );
}
