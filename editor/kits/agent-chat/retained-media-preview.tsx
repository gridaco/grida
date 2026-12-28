"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import { ImageIcon } from "lucide-react";
import { NATIVE_CHAT_GENERATED_VIDEO_MAX_BYTES } from "@grida/desktop-bridge";
import { FullscreenImagePreview } from "@/kits/image-preview";
import { VideoPlayer } from "@/kits/video-player";

type Media = "image" | "video";

/** A retained raster display capability, independent from paths and model input. */
export namespace AttachmentImagePreview {
  export type Loader = (previewId: string) => Promise<Blob>;
  export type ReadImage = (digest: string) => Promise<Uint8Array>;
  type Snapshot = Readonly<{
    source: string | null;
    status: "idle" | "loading" | "ready" | "unavailable";
  }>;
  type Display = {
    create(blob: Blob): string;
    revoke(source: string): void;
    observe(target: Element, visible: () => void): () => void;
  };
  /** One visible preview owns one bounded read and its display URL. */
  export class Controller {
    private state: Snapshot = { source: null, status: "idle" };
    private readonly listeners = new Set<() => void>();
    private connection?: object;
    private pending?: Promise<Blob>;
    private blob?: Blob;
    private disconnect?: () => void;

    constructor(
      private readonly previewId: string,
      private readonly loader: Loader,
      private readonly display: Display = {
        create: (blob) => URL.createObjectURL(blob),
        revoke: (source) => URL.revokeObjectURL(source),
        observe: (target, visible) => {
          if (typeof IntersectionObserver === "undefined") {
            visible();
            return () => {};
          }
          const observer = new IntersectionObserver((entries) => {
            if (entries.some((entry) => entry.isIntersecting)) {
              observer.disconnect();
              visible();
            }
          });
          observer.observe(target);
          return () => observer.disconnect();
        },
      },
      private readonly maxBytes = 20 * 1024 * 1024,
      private readonly media: Media = "image"
    ) {}

    readonly read = () => this.state;

    readonly subscribe = (listener: () => void) => {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    };

    connect(target: Element | null): () => void {
      this.disconnect?.();
      const connection = {};
      this.connection = connection;
      const stop = target
        ? this.display.observe(target, () => {
            if (this.connection === connection)
              void this.load().catch(() => {});
          })
        : () => {};
      const disconnect = () => {
        stop();
        if (this.connection !== connection) return;
        this.connection = undefined;
        this.pending = undefined;
        this.blob = undefined;
        if (this.state.source) this.display.revoke(this.state.source);
        this.update({ source: null, status: "idle" });
      };
      this.disconnect = disconnect;
      return disconnect;
    }

    readonly load = (): Promise<Blob> => {
      const connection = this.connection;
      if (!connection)
        return Promise.reject(new Error("attachment_preview_unavailable"));
      if (this.blob) return Promise.resolve(this.blob);
      if (this.pending) return this.pending;
      this.update({ source: null, status: "loading" });
      const pending = Promise.resolve()
        .then(() => {
          if (this.connection !== connection)
            throw new Error("attachment_preview_unavailable");
          return this.loader(this.previewId);
        })
        .then(async (blob) => {
          await verify(blob, this.media, this.maxBytes);
          if (this.connection !== connection)
            throw new Error("attachment_preview_unavailable");
          const source = this.display.create(blob);
          this.blob = blob;
          this.update({ source, status: "ready" });
          return blob;
        })
        .catch(() => {
          if (this.connection === connection)
            this.update({ source: null, status: "unavailable" });
          throw new Error("attachment_preview_unavailable");
        })
        .finally(() => {
          if (this.pending === pending) this.pending = undefined;
        });
      this.pending = pending;
      return pending;
    };

    /** A browser decode failure retires only that exact display URL. */
    failed(source: string): void {
      if (this.state.source !== source) return;
      this.display.revoke(source);
      this.blob = undefined;
      this.update({ source: null, status: "unavailable" });
    }

    private update(state: Snapshot): void {
      this.state = state;
      for (const listener of this.listeners) listener();
    }
  }

  async function verify(blob: Blob, media: Media, maxBytes: number) {
    if (
      !(blob instanceof Blob) ||
      blob.size < 12 ||
      blob.size > maxBytes ||
      !isPreviewHeader(
        media,
        blob.type,
        new Uint8Array(await blob.slice(0, 24).arrayBuffer())
      )
    )
      throw new Error("attachment_preview_unavailable");
    return blob;
  }

  const retainedLimit = 6 * 1024 * 1024;

  /** A chat's retained image has the same reader in a tool result and a reply. */
  export function Retained({
    digest,
    mime,
    name,
    readImage,
    linked = false,
    trigger,
  }: {
    digest: string;
    mime: string;
    name: string;
    readImage?: ReadImage;
    linked?: boolean;
    trigger?: ComponentProps<typeof FullscreenImagePreview>["trigger"];
  }) {
    const load = useCallback(
      async (id: string) => {
        if (!readImage) throw Error("Image unavailable");
        return new Blob([new Uint8Array(await readImage(id))], { type: mime });
      },
      [mime, readImage]
    );
    const loadOriginal = useCallback(
      async () => verify(await load(digest), "image", retainedLimit),
      [load, digest]
    );
    if (trigger)
      return (
        <FullscreenImagePreview
          loadImage={loadOriginal}
          alt={name}
          title={`Preview ${name}`}
          downloadName={name}
          trigger={trigger}
        />
      );
    return linked ? (
      <Inline
        previewId={digest}
        loader={load}
        fallback={name}
        className="inline-block max-w-52"
      />
    ) : (
      <View
        previewId={digest}
        loader={load}
        name={name}
        maxBytes={retainedLimit}
      />
    );
  }

  export function View({
    previewId,
    loader,
    name,
    maxBytes,
    disclosure,
  }: {
    previewId: string;
    loader: Loader;
    name: string;
    maxBytes?: number;
    disclosure?: ComponentProps<typeof FullscreenImagePreview>["disclosure"];
  }) {
    const { preview, state, target } = usePreview<HTMLSpanElement>(
      previewId,
      loader,
      maxBytes
    );
    return (
      <span ref={target} className="block">
        <FullscreenImagePreview
          loadImage={preview.load}
          alt={name}
          title={`Preview ${name}`}
          downloadName={name}
          disclosure={disclosure}
        >
          {state.source ? (
            <Thumbnail
              source={state.source}
              name={name}
              onError={() => preview.failed(state.source!)}
            />
          ) : (
            <span
              className="flex h-36 w-52 max-w-full items-center justify-center rounded-lg bg-muted/30"
              aria-busy={state.status === "loading"}
            >
              <span className="flex min-w-0 flex-col items-center gap-2 p-3 text-xs text-muted-foreground">
                <ImageIcon className="size-6" />
                {state.status === "unavailable" && (
                  <span className="max-w-full truncate font-medium text-foreground">
                    {name}
                  </span>
                )}
                {state.status === "loading"
                  ? "Loading preview…"
                  : state.status === "unavailable"
                    ? "Preview unavailable"
                    : "Image"}
              </span>
            </span>
          )}
        </FullscreenImagePreview>
      </span>
    );
  }

  /** A non-interactive preview for a card that already supplies its action. */
  export function Inline({
    previewId,
    loader,
    fallback,
    className,
  }: {
    previewId: string;
    loader: Loader;
    fallback: ReactNode;
    className?: string;
  }) {
    const { preview, state, target } = usePreview<HTMLSpanElement>(
      previewId,
      loader
    );
    return (
      <span ref={target} aria-hidden="true" className={className}>
        {state.source ? (
          // eslint-disable-next-line @next/next/no-img-element -- locally verified preview bytes.
          <img
            src={state.source}
            alt=""
            decoding="async"
            onError={() => preview.failed(state.source!)}
            className="size-full object-cover"
          />
        ) : (
          fallback
        )}
      </span>
    );
  }

  /** A supplied display source: image pixels only, metadata stays accessible. */
  export function Image({
    source,
    name,
    downloadName,
    disclosure,
  }: {
    source: string;
    name: string;
    downloadName?: string;
    disclosure?: ComponentProps<typeof FullscreenImagePreview>["disclosure"];
  }) {
    const [failedSource, setFailedSource] = useState<string | null>(null);
    return (
      <FullscreenImagePreview
        src={source}
        alt={name}
        title={`Preview ${name}`}
        downloadName={downloadName ?? name}
        disclosure={disclosure}
      >
        {failedSource === source ? (
          <span className="flex w-52 max-w-full items-center gap-2 rounded-lg border bg-background p-2 text-xs">
            <ImageIcon className="size-5 shrink-0 text-muted-foreground" />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate font-medium">{name}</span>
              <span className="text-muted-foreground">Preview unavailable</span>
            </span>
          </span>
        ) : (
          <Thumbnail
            source={source}
            name={name}
            onError={() => setFailedSource(source)}
          />
        )}
      </FullscreenImagePreview>
    );
  }

  function Thumbnail({
    source,
    name,
    onError,
  }: {
    source: string;
    name: string;
    onError?: () => void;
  }) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={source}
        alt={name}
        loading="lazy"
        decoding="async"
        onError={onError}
        className="h-auto w-auto max-h-64 max-w-52 rounded-lg object-contain"
      />
    );
  }
}

/** Play only the verified media returned for this retained result. */
export function GeneratedVideoPreview({
  previewId,
  loader,
}: {
  previewId: string;
  loader: AttachmentImagePreview.Loader;
}) {
  const { preview, state, target } = usePreview<HTMLDivElement>(
    previewId,
    loader,
    NATIVE_CHAT_GENERATED_VIDEO_MAX_BYTES,
    "video"
  );
  return (
    <div ref={target}>
      {state.source ? (
        <VideoPlayer
          label="Generated video"
          className="max-h-96 max-w-xl"
          src={state.source}
          onError={() => preview.failed(state.source!)}
        />
      ) : (
        <div
          aria-busy={state.status === "loading"}
          className="flex h-36 w-64 max-w-full items-center justify-center rounded-lg bg-muted/30 text-xs text-muted-foreground"
        >
          {state.status === "unavailable"
            ? "Preview unavailable"
            : "Loading preview…"}
        </div>
      )}
    </div>
  );
}

function usePreview<T extends HTMLElement>(
  previewId: string,
  loader: AttachmentImagePreview.Loader,
  maxBytes?: number,
  media?: Media
) {
  const preview = useMemo(
    () =>
      new AttachmentImagePreview.Controller(
        previewId,
        loader,
        undefined,
        maxBytes,
        media
      ),
    [previewId, loader, maxBytes, media]
  );
  const state = useSyncExternalStore(
    preview.subscribe,
    preview.read,
    preview.read
  );
  const target = useRef<T>(null);
  useEffect(() => preview.connect(target.current), [preview]);
  return { preview, state, target };
}

function isPreviewHeader(
  media: Media,
  type: string,
  header: Uint8Array
): boolean {
  const matches = (signature: number[], offset = 0) =>
    signature.every((byte, index) => header[offset + index] === byte);
  if (media === "video")
    return type === "video/mp4" && matches([102, 116, 121, 112], 4); // ftyp
  switch (type) {
    case "image/jpeg":
      return matches([255, 216, 255]);
    case "image/gif":
      return matches([71, 73, 70, 56]);
    case "image/webp":
      return matches([82, 73, 70, 70]) && matches([87, 69, 66, 80], 8);
    case "image/png": {
      if (
        header.length < 24 ||
        !matches([137, 80, 78, 71, 13, 10, 26, 10]) ||
        !matches([73, 72, 68, 82], 12)
      )
        return false;
      const dimensions = new DataView(header.buffer);
      const width = dimensions.getUint32(16);
      const height = dimensions.getUint32(20);
      return (
        dimensions.getUint32(8) === 13 &&
        width > 0 &&
        height > 0 &&
        width * height <= 64 * 1024 * 1024
      );
    }
    default:
      return false;
  }
}
