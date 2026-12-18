import { describe, expect, it } from "vitest";
import {
  isGenerateImageEntry,
  isMediaPending,
  isMediaToolEntry,
  isViewImageEntry,
  mediaError,
  mediaImageSrc,
  mediaPath,
  mediaPrompt,
} from "./tool-media";
import type { ToolCallEntry } from "@/lib/agent-chat/types";

/** A completed tool result entry (mirrors the AI SDK UIMessage tool part). */
function result(
  toolName: string,
  input: unknown,
  output: unknown
): ToolCallEntry {
  return {
    type: `tool-${toolName}`,
    toolCallId: "1",
    input,
    output,
    state: "output-available",
  } as ToolCallEntry;
}

describe("tool-media — recognition", () => {
  it("recognizes the image tools, and only those", () => {
    const v = result("view_image", { path: "/x.png" }, { ok: true });
    const g = result("image_generation", { prompt: "a cat" }, { ok: true });
    const r = result("read_file", { path: "/x" }, { ok: true });
    expect([isViewImageEntry(v), isGenerateImageEntry(g)]).toEqual([
      true,
      true,
    ]);
    expect([
      isMediaToolEntry(v),
      isMediaToolEntry(g),
      isMediaToolEntry(r),
    ]).toEqual([true, true, false]);
  });
});

describe("tool-media — view_image", () => {
  const ok = result(
    "view_image",
    { path: "/shots/a.png" },
    { ok: true, mime: "image/png", width: 8, height: 8, bytes: 3, data: "AAAA" }
  );

  it("path is the viewed input file; src is the data: URL; no prompt", () => {
    expect(mediaPath(ok)).toBe("/shots/a.png");
    expect(mediaImageSrc(ok)).toBe("data:image/png;base64,AAAA");
    expect(mediaPrompt(ok)).toBeUndefined();
  });

  it("error result: no src, surfaces the message (never JSON), path still shows", () => {
    const err = result(
      "view_image",
      { path: "/missing.png" },
      { ok: false, reason: "not_found", message: "No file at /missing.png." }
    );
    expect(mediaImageSrc(err)).toBeUndefined();
    expect(mediaError(err)).toBe("No file at /missing.png.");
    expect(mediaPath(err)).toBe("/missing.png");
  });

  it("surfaces the native failed-tool message instead of silently showing only its path", () => {
    const failed: ToolCallEntry = {
      type: "tool-view_image",
      toolCallId: "view-failed",
      input: { path: "/missing.png" },
      state: "output-error",
      errorText: "The source image could not be read.",
    } as ToolCallEntry;
    expect(mediaError(failed)).toBe("The source image could not be read.");
    expect(mediaImageSrc(failed)).toBeUndefined();
    expect(mediaPath(failed)).toBe("/missing.png");
  });
});

describe("tool-media — generation", () => {
  const ok = result(
    "generate_video",
    { prompt: "a wide shot of a lighthouse at dusk" },
    {
      status: "retained",
      path: "/tmp/scratch/clip.mp4",
      generatedVideo: { previewId: "verified-video" },
    }
  );

  it("uses the prompt and retained output path for video generation", () => {
    expect(mediaPrompt(ok)).toBe("a wide shot of a lighthouse at dusk");
    expect(mediaPath(ok)).toBe("/tmp/scratch/clip.mp4");
  });

  it("is pending while in flight (args sent, no result) — drives the pending prompt view", () => {
    const inflight = {
      type: "tool-image_generation",
      toolCallId: "1",
      input: { prompt: "a slow render" },
      state: "input-available",
    } as ToolCallEntry;
    expect(isMediaPending(inflight)).toBe(true);
    // The prompt is available to show in the placeholder while waiting.
    expect(mediaPrompt(inflight)).toBe("a slow render");
    // A settled result is not pending.
    expect(
      isMediaPending(result("image_generation", { prompt: "x" }, { ok: true }))
    ).toBe(false);
  });
});
