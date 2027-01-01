// GRIDA-SEC-004 — only a listed ID goes back to Main for installation.
import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRightIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FilmIcon,
  LoaderCircleIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { Badge } from "@app/ui/components/badge";
import { Button } from "@app/ui/components/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@app/ui/components/dialog";
import { VideoPlayer } from "@/kits/video-player";
import { GalleryVideo } from "@/scaffolds/desktop/home/gallery-video";
import type { VideoExample } from "../src/bridge/video-comment";
import type { VideoProjectsState } from "./video-projects-controller";

function duration(seconds: number) {
  const total = Math.max(1, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  return [
    ...(hours ? [String(hours), String(minutes).padStart(2, "0")] : [minutes]),
    String(total % 60).padStart(2, "0"),
  ].join(":");
}

function ExamplePreview({ example }: { example: VideoExample }) {
  const [failed, setFailed] = useState<"video" | "poster">();
  const source = example.videoUrl ?? example.previewUrl;
  if (failed || !source) {
    if (example.thumbnailUrl && failed !== "poster")
      return (
        <img
          alt={example.name}
          src={example.thumbnailUrl}
          crossOrigin="anonymous"
          onError={() => setFailed("poster")}
          className="absolute inset-0 size-full object-contain"
        />
      );
    return (
      <p className="absolute inset-0 grid place-items-center text-sm text-white/70">
        Video preview unavailable.
      </p>
    );
  }
  return (
    <VideoPlayer
      label={example.name}
      autoPlay
      crossOrigin="anonymous"
      poster={example.thumbnailUrl}
      src={source}
      onError={() => setFailed("video")}
      className="absolute inset-0 h-full"
    />
  );
}

type ExampleProps = {
  example: VideoExample;
  disabled: boolean;
  onUse(): void;
};

function ExampleDetails({ example, disabled, onUse }: ExampleProps) {
  const { name, description, tags, width, height, fps, durationSeconds } =
    example;
  const details = [
    width && height && `${width} × ${height}`,
    fps && `${fps} fps`,
    durationSeconds && duration(durationSeconds),
  ].filter(Boolean);
  return (
    <DialogContent
      showCloseButton={false}
      className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] grid-cols-1 grid-rows-[auto_minmax(0,1fr)] gap-4 overflow-hidden rounded-xl p-4 sm:max-w-xl md:max-w-6xl md:grid-cols-[minmax(0,1fr)_clamp(16rem,26vw,20rem)] md:grid-rows-1 md:gap-6 md:p-6"
    >
      <div className="relative min-h-0 min-w-0 overflow-hidden rounded-lg bg-black">
        <div className="aspect-video max-h-[42dvh] w-full md:max-h-none">
          <ExamplePreview example={example} />
        </div>
      </div>
      <div className="flex min-h-0 min-w-0 flex-col gap-5 md:min-h-[min(20rem,calc(100dvh-5rem))]">
        <DialogHeader className="min-h-0 gap-3 overflow-y-auto overscroll-contain text-left">
          <DialogTitle className="text-xl leading-snug tracking-tight text-balance wrap-anywhere md:pr-9">
            {name}
          </DialogTitle>
          <DialogDescription className="leading-relaxed wrap-anywhere">
            {description ?? "Create a new project from this example."}
          </DialogDescription>
          {!!tags?.length && (
            <ul aria-label="Tags" className="flex flex-wrap gap-1.5">
              {tags.map((tag) => (
                <li key={tag} className="max-w-full">
                  <Badge
                    variant="secondary"
                    className="max-w-full font-normal wrap-anywhere whitespace-normal capitalize"
                  >
                    {tag.replaceAll("-", " ")}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
          <a
            href={`https://grida.co/examples/${encodeURIComponent(example.id)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex w-fit items-center gap-1 rounded-sm text-sm font-medium underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            View on website
            <ArrowUpRightIcon aria-hidden="true" className="size-4" />
          </a>
        </DialogHeader>
        <DialogFooter className="mt-auto shrink-0 flex-col gap-3 border-t pt-4 sm:flex-col">
          {details.length > 0 && (
            <p className="text-xs text-muted-foreground tabular-nums">
              {details.join(" · ")}
            </p>
          )}
          <DialogClose asChild>
            <Button type="button" disabled={disabled} onClick={onUse}>
              <PlusIcon aria-hidden="true" />
              Create project…
            </Button>
          </DialogClose>
        </DialogFooter>
      </div>
      <DialogClose asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Close"
          className="absolute top-6 right-6 rounded-full max-md:bg-black/60 max-md:text-white max-md:hover:bg-black/80 md:top-5 md:right-5"
        >
          <XIcon aria-hidden="true" />
        </Button>
      </DialogClose>
    </DialogContent>
  );
}

function ExampleCard({
  creating,
  ...props
}: ExampleProps & { creating: boolean }) {
  const [hovered, setHovered] = useState(false);
  const { example, disabled } = props;
  const { name, thumbnailUrl, previewUrl } = example;
  return (
    <li className="relative min-w-0 snap-start">
      <div className="relative grid aspect-video place-items-center overflow-hidden rounded-xl bg-muted">
        <FilmIcon aria-hidden="true" className="size-6 text-muted-foreground" />
        {thumbnailUrl && (
          <img
            src={thumbnailUrl}
            crossOrigin="anonymous"
            alt=""
            loading="lazy"
            draggable={false}
            onError={(event) => {
              event.currentTarget.hidden = true;
            }}
            className="absolute inset-0 size-full object-cover"
          />
        )}
        {hovered && !disabled && previewUrl && (
          <div className="absolute inset-0">
            <GalleryVideo src={previewUrl} poster={thumbnailUrl} />
          </div>
        )}
        {creating && (
          <span
            role="status"
            className="absolute inset-0 flex items-center justify-center gap-2 bg-black/60 text-sm font-medium text-white"
          >
            <LoaderCircleIcon
              aria-hidden="true"
              className="size-4 motion-safe:animate-spin"
            />
            Creating project…
          </span>
        )}
      </div>
      <h3 className="mt-2.5 truncate text-sm font-medium">{name}</h3>
      {/* Even without media, creation starts only from the preview dialog
          (see test/desktop-video-example-gallery.md). */}
      <Dialog>
        <DialogTrigger asChild>
          <button
            type="button"
            data-video-project-card=""
            disabled={disabled}
            onPointerEnter={(event) =>
              setHovered(event.pointerType === "mouse")
            }
            onPointerLeave={() => setHovered(false)}
            onClick={() => setHovered(false)}
            aria-label={`Preview ${name}`}
            aria-busy={creating}
            className="absolute inset-0 cursor-pointer rounded-xl focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring disabled:cursor-default"
          />
        </DialogTrigger>
        <ExampleDetails {...props} />
      </Dialog>
    </li>
  );
}

export function VideoExampleGallery({
  examples,
  creatingExample,
  disabled,
  onBlank,
  onRetry,
  onUse,
}: Pick<VideoProjectsState, "examples" | "creatingExample"> & {
  disabled: boolean;
  onBlank(): void;
  onRetry(): void;
  onUse(id: string): void;
}) {
  const loading = !examples || examples === "loading";
  const strip = useRef<HTMLUListElement>(null);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);

  useEffect(() => {
    const list = strip.current;
    if (!list || loading) {
      setCanGoBack(false);
      setCanGoForward(false);
      return;
    }
    const update = () => {
      const { scrollLeft, scrollWidth, clientWidth } = list;
      setCanGoBack(scrollLeft > 1);
      setCanGoForward(scrollLeft + clientWidth < scrollWidth - 1);
    };
    const observer = new ResizeObserver(update);
    observer.observe(list);
    list.addEventListener("scroll", update);
    update();
    return () => {
      observer.disconnect();
      list.removeEventListener("scroll", update);
    };
  }, [examples, loading]);

  function page(direction: -1 | 1) {
    const list = strip.current;
    if (list) list.scrollBy({ left: direction * list.clientWidth });
  }

  return (
    <section aria-labelledby="video-examples-heading" className="@container">
      <div className="mb-3 flex h-6 items-center justify-between">
        <h2
          id="video-examples-heading"
          className="text-sm font-medium text-muted-foreground"
        >
          New project
        </h2>
        {(canGoBack || canGoForward) && (
          <div className="flex gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Previous examples"
              disabled={!canGoBack}
              onClick={() => page(-1)}
            >
              <ChevronLeftIcon />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Next examples"
              disabled={!canGoForward}
              onClick={() => page(1)}
            >
              <ChevronRightIcon />
            </Button>
          </div>
        )}
      </div>
      {loading && (
        <span role="status" className="sr-only">
          Loading examples…
        </span>
      )}
      {/* Fade within the side gutters so snapped cards and titles stay clear. */}
      <ul
        ref={strip}
        data-video-project-row=""
        aria-labelledby="video-examples-heading"
        className="-mx-4 -my-1.5 grid snap-x snap-mandatory scroll-px-4 auto-cols-[calc((100%-1rem)/2)] grid-flow-col gap-4 overflow-x-auto overscroll-x-contain px-4 py-1.5 motion-safe:scroll-smooth [scrollbar-width:none] @xl:auto-cols-[calc((100%-2rem)/3)] @3xl:auto-cols-[calc((100%-3rem)/4)]"
        style={{
          maskImage:
            canGoBack || canGoForward
              ? `linear-gradient(to right, ${canGoBack ? "transparent, black 1rem" : "black"}, ${canGoForward ? "black calc(100% - 1rem), transparent" : "black"})`
              : undefined,
        }}
      >
        <li className="min-w-0 snap-start">
          <button
            type="button"
            data-video-project-card=""
            aria-label="Blank video project"
            disabled={disabled}
            onClick={onBlank}
            className="group flex w-full cursor-pointer flex-col gap-2.5 rounded-xl text-left text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring disabled:cursor-default disabled:opacity-60"
          >
            <span className="grid aspect-video w-full place-items-center rounded-xl border border-dashed border-foreground/20 bg-muted/40 text-muted-foreground transition-colors group-hover:bg-muted group-hover:text-foreground group-focus-visible:text-foreground">
              <PlusIcon
                aria-hidden="true"
                className="size-8"
                strokeWidth={1.5}
              />
            </span>
            Blank
          </button>
        </li>
        {loading ? (
          [0, 1, 2].map((index) => (
            <li
              key={index}
              aria-hidden="true"
              className="snap-start motion-safe:animate-pulse"
            >
              <div className="aspect-video rounded-xl bg-muted" />
              <div className="mt-3 h-4 w-2/3 rounded bg-muted" />
            </li>
          ))
        ) : examples === "failed" || !examples.length ? (
          <li className="flex flex-wrap items-center gap-3 self-center text-sm text-muted-foreground @xl:col-span-2 @3xl:col-span-3">
            <p role="status">
              {examples === "failed"
                ? "Couldn’t load examples."
                : "No video examples are available."}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled}
              onClick={onRetry}
            >
              Try again
            </Button>
          </li>
        ) : (
          examples.map((example) => (
            <ExampleCard
              key={example.id}
              example={example}
              disabled={disabled}
              creating={creatingExample === example.id}
              onUse={() => onUse(example.id)}
            />
          ))
        )}
      </ul>
    </section>
  );
}
