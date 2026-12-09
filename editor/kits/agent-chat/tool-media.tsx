/**
 * Dedicated rendering for the image tools (`view_image`, `generate_image`).
 * Their input/output shapes are known and fixed, so they get their OWN compact
 * UI instead of the generic `ToolInput`/`ToolOutput` JSON view (which would
 * splat a multi-MB base64 string into the transcript):
 *
 *   - view_image      → the viewed path, then the image.
 *   - generate_image  → WHILE GENERATING (it's slow): the shimmering prompt
 *     plus optional references. DONE: the image first, then the prompt below.
 *
 * Native viewed images carry opaque retained-result references and a host
 * loader. Legacy inline results carry base64 `data`. Kept in the editor kit, which
 * owns the agent's tool vocabulary — the shared `@app/ui` primitives stay
 * tool-agnostic.
 */

import { useEffect, useState, type ReactNode } from "react";
import { NATIVE_CHAT_GENERATED_IMAGE_MAX_BYTES } from "@grida/desktop-bridge";
import { getToolName } from "ai";
import { chat_vocabulary } from "@/lib/agent-chat/chat-vocabulary";
import { FullscreenImagePreview } from "@/kits/image-preview";
import { AttachmentImagePreview } from "./attachment-image-preview";
import type { ToolCallEntry } from "@/lib/agent-chat/types";

// The image generation tool name is a locked literal, like `skill` and
// `question` in `tool-display.ts`.
const GENERATE_IMAGE = "generate_image";

export function isViewImageEntry(entry: ToolCallEntry): boolean {
  return getToolName(entry) === chat_vocabulary.TOOL_NAMES.view_image;
}

export function isGenerateImageEntry(entry: ToolCallEntry): boolean {
  return getToolName(entry) === GENERATE_IMAGE;
}

/** Tools that render as media (path/prompt + image) rather than JSON. */
export function isMediaToolEntry(entry: ToolCallEntry): boolean {
  return isViewImageEntry(entry) || isGenerateImageEntry(entry);
}

/** The call is still in flight — args sent, no result yet. */
export function isMediaPending(entry: ToolCallEntry): boolean {
  return entry.state === "input-streaming" || entry.state === "input-available";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The `data:` URL for the produced/viewed image, or undefined when there's
 * nothing to show (an error result, or bytes absent). Shared by both tools —
 * the ok-result carries base64 `data` + `mime`.
 */
export function mediaImageSrc(entry: ToolCallEntry): string | undefined {
  const out = asRecord("output" in entry ? entry.output : undefined);
  if (out.ok !== true) return undefined;
  const mime = str(out.mime);
  const data = str(out.data);
  return mime && data ? `data:${mime};base64,${data}` : undefined;
}

/** The refusal message for an error result (`ok: false`), if any. */
export function mediaError(entry: ToolCallEntry): string | undefined {
  if (entry.state === "output-error")
    return entry.errorText || "Couldn't view this image.";
  if (entry.state === "output-denied") return "Image viewing was declined.";
  const out = asRecord("output" in entry ? entry.output : undefined);
  return out.ok === false ? str(out.message) : undefined;
}

/** generate_image's prompt (its input); undefined for view_image. */
export function mediaPrompt(entry: ToolCallEntry): string | undefined {
  if (!isGenerateImageEntry(entry)) return undefined;
  return str(asRecord("input" in entry ? entry.input : undefined).prompt);
}

/** generate_image's image-to-image references, if the call used them. */
export function mediaReferences(entry: ToolCallEntry): string[] {
  if (!isGenerateImageEntry(entry)) return [];
  const references = asRecord(
    "input" in entry ? entry.input : undefined
  ).references;
  return Array.isArray(references)
    ? references.filter(
        (value): value is string =>
          typeof value === "string" && value.length > 0
      )
    : [];
}

/**
 * The file path to show: generate_image returns the SAVED path in its output;
 * view_image's path is the file it was asked to view (its input).
 */
export function mediaPath(entry: ToolCallEntry): string | undefined {
  if (isGenerateImageEntry(entry)) {
    return str(asRecord("output" in entry ? entry.output : undefined).path);
  }
  return str(asRecord("input" in entry ? entry.input : undefined).path);
}

const imageClass = "max-h-96 max-w-full rounded-md border object-contain";
const ELAPSED_REVEAL_AFTER_MS = 3000;

/** `view_image`: the viewed path, then the image (or refusal message). */
function ViewImageBody({
  entry,
  loadToolImage,
}: {
  entry: ToolCallEntry;
  loadToolImage?: AttachmentImagePreview.Loader;
}): ReactNode {
  const path = mediaPath(entry);
  const src = mediaImageSrc(entry);
  const error = mediaError(entry);
  const output = asRecord("output" in entry ? entry.output : undefined);
  const images =
    output.ok === true && Array.isArray(output.images)
      ? output.images.slice(0, 8).flatMap((value) => {
          const image = asRecord(value);
          const id = str(image.previewId);
          return id && image.mimeType === "image/png" ? [id] : [];
        })
      : [];
  return (
    <div className="space-y-2">
      {path && (
        <div
          className="truncate font-mono text-muted-foreground text-xs"
          title={path}
        >
          {path}
        </div>
      )}
      {error ? (
        <div className="text-muted-foreground text-xs">{error}</div>
      ) : images.length > 0 && loadToolImage ? (
        images.map((previewId) => (
          <AttachmentImagePreview.View
            key={previewId}
            previewId={previewId}
            loader={loadToolImage}
            name={path ?? "Viewed image"}
          />
        ))
      ) : src ? (
        /* Interaction contract: test/desktop-agent-chat-media-preview.md */
        <FullscreenImagePreview
          src={src}
          alt={path ?? "viewed image"}
          title={path}
          downloadName={path}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt={path ?? "viewed image"}
            loading="lazy"
            decoding="async"
            className={imageClass}
          />
        </FullscreenImagePreview>
      ) : (
        <div className="text-muted-foreground text-xs">
          {isMediaPending(entry) ? "Viewing image…" : "Preview unavailable"}
        </div>
      )}
    </div>
  );
}

/**
 * `generate_image`: a producer that takes a while.
 *  - pending → the shimmering prompt, then optional references;
 *  - done    → the image as the default view, then the muted prompt below;
 *  - failed / no bytes → prompt + path + the refusal message.
 */
function GenerateImageBody({
  entry,
  loadGeneratedImage,
}: {
  entry: ToolCallEntry;
  loadGeneratedImage?: AttachmentImagePreview.Loader;
}): ReactNode {
  const prompt = mediaPrompt(entry);
  const path = mediaPath(entry);
  const src = mediaImageSrc(entry);
  const error = mediaError(entry);
  const references = mediaReferences(entry);
  const output = asRecord("output" in entry ? entry.output : undefined);
  const previewId = str(asRecord(output.generatedImage).previewId);

  if (isMediaPending(entry)) {
    return (
      <div className="max-w-full space-y-2 py-1 text-left">
        <PendingPrompt prompt={prompt} />
        <ReferenceStrip references={references} />
      </div>
    );
  }

  if (entry.state === "output-available" && previewId && loadGeneratedImage) {
    return (
      <div className="space-y-2">
        <AttachmentImagePreview.View
          previewId={previewId}
          loader={loadGeneratedImage}
          name="Generated image"
          maxBytes={NATIVE_CHAT_GENERATED_IMAGE_MAX_BYTES}
        />
        {prompt && <GeneratedImagePrompt prompt={prompt} />}
        <ReferenceStrip references={references} />
      </div>
    );
  }

  if (src) {
    return (
      <div className="space-y-2">
        <FullscreenImagePreview
          src={src}
          alt={prompt ?? "generated image"}
          title={prompt}
          downloadName={path}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt={prompt ?? "generated image"}
            loading="lazy"
            decoding="async"
            className={imageClass}
          />
        </FullscreenImagePreview>
        {prompt && <GeneratedImagePrompt prompt={prompt} />}
        <ReferenceStrip references={references} />
      </div>
    );
  }

  return (
    <div className="space-y-2 p-4">
      {entry.state === "output-available" && output.status === "retained" && (
        <div className="text-xs text-muted-foreground">
          {path ? "Preview unavailable" : "Image saved in Tools → Recents."}
        </div>
      )}
      {prompt && <div className="text-foreground text-xs">{prompt}</div>}
      <ReferenceStrip references={references} />
      {path && (
        <div
          className="truncate font-mono text-muted-foreground text-xs"
          title={path}
        >
          {path}
        </div>
      )}
      {error && <div className="text-muted-foreground text-xs">{error}</div>}
    </div>
  );
}

function GeneratedImagePrompt({ prompt }: { prompt: string }): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const expandable = prompt.length > 180;
  return (
    <div className="max-w-prose space-y-1">
      <p
        className={`whitespace-pre-wrap text-muted-foreground text-xs leading-5 ${
          expandable && !expanded ? "line-clamp-3" : ""
        }`}
      >
        {prompt}
      </p>
      {expandable && (
        <button
          type="button"
          className="text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

function PendingPrompt({ prompt }: { prompt?: string }): ReactNode {
  const elapsed = useElapsedSeconds();
  return (
    <div className="max-w-prose space-y-0.5">
      <p className="shimmer max-w-prose text-xs text-muted-foreground">
        {prompt ?? "Generating image"}
      </p>
      {elapsed * 1000 >= ELAPSED_REVEAL_AFTER_MS && (
        <div className="tabular-nums text-[10px] text-muted-foreground">
          {formatElapsed(elapsed)}
        </div>
      )}
    </div>
  );
}

function ReferenceStrip({ references }: { references: string[] }): ReactNode {
  if (references.length === 0) return null;
  return (
    <div className="flex max-w-full items-center gap-1.5 overflow-x-auto">
      {references.map((reference, index) => {
        const src = renderableReferenceSrc(reference);
        return src ? (
          <FullscreenImagePreview
            key={`${reference}-${index}`}
            src={src}
            alt={`Reference ${index + 1}`}
            title={reference}
            downloadName={reference}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={src}
              alt={`Reference ${index + 1}`}
              loading="lazy"
              decoding="async"
              className="size-9 rounded-sm border object-cover"
            />
          </FullscreenImagePreview>
        ) : (
          <div
            key={`${reference}-${index}`}
            className="max-w-40 truncate rounded-sm border bg-muted/40 px-1.5 py-1 font-mono text-[10px] text-muted-foreground"
            title={reference}
          >
            {reference}
          </div>
        );
      })}
    </div>
  );
}

function renderableReferenceSrc(reference: string): string | undefined {
  if (
    reference.startsWith("data:image/") ||
    reference.startsWith("https://") ||
    reference.startsWith("http://")
  ) {
    return reference;
  }
  return undefined;
}

export function useElapsedSeconds(): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const startedAt = Date.now();
    const id = setInterval(() => {
      setSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => clearInterval(id);
  }, []);
  return seconds;
}

export function formatElapsed(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

/** The whole image-tool call body — dispatched by tool. No JSON, ever. */
export function MediaToolContent({
  entry,
  loadToolImage,
  loadGeneratedImage,
}: {
  entry: ToolCallEntry;
  loadToolImage?: AttachmentImagePreview.Loader;
  loadGeneratedImage?: AttachmentImagePreview.Loader;
}): ReactNode {
  return isGenerateImageEntry(entry) ? (
    <GenerateImageBody entry={entry} loadGeneratedImage={loadGeneratedImage} />
  ) : (
    <ViewImageBody entry={entry} loadToolImage={loadToolImage} />
  );
}
