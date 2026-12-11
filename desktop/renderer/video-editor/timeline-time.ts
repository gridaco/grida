import {
  formatTimelineTime,
  parseTimelineTime,
  type TimelineController,
  type TimelineTimeUnit,
} from "@nothing-sdk/n4-editor/timeline";

function frameClockRate([rate, scale]: [number, number]) {
  return Math.max(1, Math.round(rate / scale));
}

function formatPosition(
  frame: number,
  fps: [number, number],
  unit: TimelineTimeUnit
) {
  if (unit === "frames" && frame >= 0) {
    const rate = frameClockRate(fps);
    const seconds = Math.floor(frame / rate);
    return [Math.floor(seconds / 60), seconds % 60, frame % rate]
      .map((value) => String(value).padStart(2, "0"))
      .join(":");
  }
  const value = formatTimelineTime(frame, fps, unit);
  return unit === "milliseconds"
    ? value.replace(/^(\d):/, "0$1:").replace(".", ":")
    : value;
}

function parsePosition(
  text: string,
  fps: [number, number],
  unit: TimelineTimeUnit
) {
  const value = text.trim();
  if (unit === "frames") {
    const timecode = /^(\d+):([0-5]?\d):(\d+)$/.exec(value);
    if (timecode) {
      const [, minutes, seconds, frameText] = timecode;
      const rate = frameClockRate(fps);
      const frames = Number(frameText);
      const frame = (Number(minutes) * 60 + Number(seconds)) * rate + frames;
      return frames < rate && Number.isSafeInteger(frame) ? frame : undefined;
    }
    return parseTimelineTime(value, fps, unit);
  }
  return parseTimelineTime(
    value.replace(/^(\d+(?::\d{1,2}){1,2}):(\d{3})$/, "$1.$2"),
    fps,
    unit
  );
}

export function mountTimelineTime(
  input: HTMLInputElement,
  unitLabel: HTMLElement,
  timeline: TimelineController,
  getPreviewFrame: () => number | undefined,
  seek: (frame: number) => void
) {
  const abort = new AbortController();
  const { signal } = abort;
  function sync() {
    const { timeUnit, skimFrame, previewFrame, playheadPosition, scopeZero } =
      timeline;
    const [start, end] = timeline.layout().source;
    const frame = skimFrame ?? previewFrame;
    const position = skimFrame ?? playheadPosition;
    const value =
      getPreviewFrame() === undefined || frame < start || frame >= end
        ? ""
        : formatPosition(position - scopeZero, timeline.fps, timeUnit);
    if (input.value !== value) input.value = value;
  }

  function reset() {
    input.removeAttribute("aria-invalid");
    sync();
  }

  function refresh() {
    const { timeUnit } = timeline;
    if (input.dataset.timeUnit !== timeUnit) {
      const frames = timeUnit === "frames";
      input.dataset.timeUnit = timeUnit;
      unitLabel.textContent = frames ? "f" : "ms";
      input.title = frames
        ? "Enter a frame number or a timecode such as 00:01:12 and press Enter"
        : "Enter a time such as 0:01.500 or 1500 ms and press Enter";
    }
    if (input.ownerDocument.activeElement !== input) sync();
  }
  const unsubscribe = timeline.subscribe(refresh);
  input.disabled = false;
  refresh();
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
        const { timeUnit, fps } = timeline;
        const frame = parsePosition(input.value, fps, timeUnit);
        if (frame === undefined) {
          input.setAttribute("aria-invalid", "true");
          input.select();
          return;
        }
        const [start, end] = timeline.layout().source;
        if (start < end) {
          seek(Math.max(start, Math.min(timeline.scopeZero + frame, end - 1)));
        }
        reset();
        input.blur();
      }
    },
    { signal }
  );

  return {
    refresh,
    dispose() {
      abort.abort();
      unsubscribe();
      input.disabled = true;
    },
  };
}
