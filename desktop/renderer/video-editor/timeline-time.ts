import {
  formatTimelineTime,
  parseTimelineTime,
  type TimelineController,
  type TimelineTimeUnit,
} from "@nothing-sdk/n4-editor/timeline";

export function mountTimelineTime(
  input: HTMLInputElement,
  timeline: TimelineController,
  getPreviewFrame: () => number | undefined,
  seek: (frame: number) => void
) {
  const abort = new AbortController();
  const { signal } = abort;
  let unit: TimelineTimeUnit = "milliseconds";

  function sync() {
    const [start, end] = timeline.layout().scope;
    const frame = getPreviewFrame();
    const value =
      frame === undefined || frame < start || frame >= end
        ? ""
        : formatTimelineTime(frame - start, timeline.fps, unit);
    if (input.value !== value) input.value = value;
  }

  function reset() {
    input.removeAttribute("aria-invalid");
    sync();
  }

  function refresh() {
    if (document.activeElement !== input) sync();
  }
  const unsubscribe = timeline.subscribe(refresh);
  input.disabled = false;
  sync();
  input.addEventListener("focus", () => input.select(), { signal });
  input.addEventListener("input", () => input.removeAttribute("aria-invalid"), {
    signal,
  });
  input.addEventListener("blur", reset, { signal });
  input.addEventListener(
    "keydown",
    (event) => {
      // The timeline owns arrow keys when the ruler is focused.
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        reset();
        input.blur();
      } else if (event.key === "Enter") {
        event.preventDefault();
        const frame = parseTimelineTime(input.value, timeline.fps, unit);
        if (frame === undefined) {
          input.setAttribute("aria-invalid", "true");
          input.select();
          return;
        }
        const [start, end] = timeline.layout().scope;
        if (end > start) seek(start + Math.min(frame, end - start - 1));
        reset();
        input.blur();
      }
    },
    { signal }
  );

  return {
    refresh,
    setUnit(next: TimelineTimeUnit) {
      unit = next;
      input.inputMode = unit === "frames" ? "numeric" : "text";
      input.title =
        unit === "frames"
          ? "Enter a frame number and press Enter"
          : "Enter a time such as 0:01.500 or 1500 ms and press Enter";
      reset();
    },
    dispose() {
      abort.abort();
      unsubscribe();
      input.disabled = true;
    },
  };
}
