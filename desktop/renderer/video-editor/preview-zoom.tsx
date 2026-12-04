import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "@app/ui/components/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@app/ui/components/popover";

const zoomLevels = [0.25, 0.5, 1, 2, 4, 8] as const;

type ZoomState = { level: number; fitted: boolean };
type PreviewZoom = ZoomState & { fit(): void; to(level: number): void };

function PreviewZoomControl({
  state,
  zoom,
  resizeMode,
}: {
  state: ZoomState;
  zoom: PreviewZoom;
  resizeMode?: HTMLSelectElement;
}) {
  const [open, setOpen] = useState(false);
  const percent = `${Math.round(state.level * 100)}%`;
  const choose = (level: number | "fit") => {
    if (level === "fit") zoom.fit();
    else zoom.to(level);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 gap-1.5 bg-background/90 px-2 font-mono text-xs tabular-nums dark:bg-background/90"
          aria-label={`Preview zoom, ${percent}`}
          aria-keyshortcuts="Shift+1 Shift+0 Shift+Z"
          title="Preview zoom"
        >
          {percent}
          <svg
            aria-hidden="true"
            className="size-3"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        aria-label="Preview zoom options"
        align="end"
        className="video-preview-zoom-menu grid w-52 gap-0.5 p-1"
      >
        <div role="group" aria-label="Zoom presets" className="grid gap-0.5">
          {(["fit", ...zoomLevels] as const).map((level) => (
            <Button
              key={level}
              type="button"
              size="xs"
              variant="ghost"
              className="justify-start aria-pressed:bg-accent aria-pressed:text-accent-foreground"
              aria-pressed={
                level === "fit"
                  ? state.fitted
                  : !state.fitted && state.level === level
              }
              onClick={() => choose(level)}
            >
              {level === "fit" ? "Fit" : `${Math.round(level * 100)}%`}
            </Button>
          ))}
        </div>
        {resizeMode && (
          <div className="mt-1 grid gap-1 border-t border-border px-1 pt-1.5 pb-1">
            <label
              htmlFor={resizeMode.id}
              className="text-xs text-muted-foreground"
            >
              Layer resize mode
            </label>
            <div ref={(container) => container?.append(resizeMode)} />
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function mountPreviewZoom(
  container: HTMLElement,
  zoom: PreviewZoom,
  resizeMode?: HTMLSelectElement
) {
  if (resizeMode) {
    resizeMode.remove();
    resizeMode.removeAttribute("style");
    resizeMode.id = "preview-resize-mode";
  }
  const root = createRoot(container);
  function show({ level, fitted }: ZoomState) {
    root.render(
      <PreviewZoomControl
        state={{ level, fitted }}
        zoom={zoom}
        resizeMode={resizeMode}
      />
    );
  }
  show(zoom);
  return { show, dispose: () => root.unmount() };
}
