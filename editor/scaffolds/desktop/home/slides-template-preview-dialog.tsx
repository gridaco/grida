"use client";

import { useEffect, useMemo, useState } from "react";
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { WheelGesturesPlugin } from "embla-carousel-wheel-gestures";
import { Button } from "@app/ui/mira/components/button";
import { cn } from "@app/ui/lib/utils";
import {
  Carousel,
  CarouselContent,
  CarouselItem,
  type CarouselApi,
} from "@app/ui/mira/components/carousel";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@app/ui/mira/components/dialog";
import type { SlidesTemplate } from "@/lib/slides-templates";

/**
 * `SlidesTemplatePreviewDialog` — the "eye" button's larger-context view of a
 * template: a big page preview with prev/next paging and a filmstrip of every
 * page (a real embla {@link Carousel} — magnet snapping, arrow-key a11y, and
 * trackpad/mouse-wheel scrolling), plus a "Use this template" action that
 * SELECTS the deck into the composer (same as clicking the card) and closes —
 * or a "Selected" state that just closes when it's already picked. Pages are the
 * deck's REAL slides (see `@/lib/slides-templates`).
 */
export function SlidesTemplatePreviewDialog({
  template,
  selected,
  open,
  onOpenChange,
  onPick,
}: {
  template: SlidesTemplate;
  selected: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (template: SlidesTemplate) => void;
}) {
  const { openingPageIndex } = template;
  const count = template.pages.length;
  const [page, setPage] = useState(openingPageIndex);
  const [thumbApi, setThumbApi] = useState<CarouselApi>();

  // Carousel → page: track the snap CLOSEST to the LIVE scroll position on every
  // "scroll" tick and reflect it into `page` — so the big preview follows the
  // strip immediately as you wheel/drag, not once the momentum settles. (Embla's
  // "select" fires only on settle, which is why scrolling felt laggy while
  // single keyboard steps — which settle at once — felt instant.)
  useEffect(() => {
    if (!thumbApi) return;
    const update = () => {
      const snaps = thumbApi.scrollSnapList();
      const progress = thumbApi.scrollProgress();
      let closest = 0;
      let min = Infinity;
      for (let i = 0; i < snaps.length; i++) {
        const d = Math.abs(snaps[i] - progress);
        if (d < min) {
          min = d;
          closest = i;
        }
      }
      setPage(closest);
    };
    update();
    thumbApi.on("scroll", update);
    thumbApi.on("reInit", update);
    return () => {
      thumbApi.off("scroll", update);
      thumbApi.off("reInit", update);
    };
  }, [thumbApi]);

  // Reopen at the declared opening slide (jump, no animation).
  useEffect(() => {
    if (!open) return;
    thumbApi?.scrollTo(openingPageIndex, true);
    setPage(openingPageIndex);
  }, [open, openingPageIndex, thumbApi]);

  // Explicit navigation defers to embla: `scrollPrev`/`scrollNext` step from
  // embla's OWN target index, which it advances synchronously on each call — so
  // five fast clicks queue 1→2→3→4→5 and glide through, instead of all reading
  // the scroll-lagged `page` and landing on the same +1. `page` still follows
  // from the scroll listener above (it drives the preview/counter/highlight),
  // but it's never the source of a navigation target.

  // Memoized so embla isn't re-initialized on every render (page changes each
  // scroll tick) — a re-init would reset the scroll position mid-gesture.
  // `containScroll: false` lets the selected page center even at the ends (the
  // default "trimSnaps" would pin the first/last to the edge instead).
  const carouselOpts = useMemo(
    () => ({
      align: "center" as const,
      containScroll: false as const,
      startIndex: openingPageIndex,
    }),
    [openingPageIndex]
  );
  // Trackpad / mouse-wheel scrolling for the filmstrip (embla has no built-in
  // wheel support). `forceWheelAxis: "x"` maps a vertical mouse wheel onto the
  // horizontal strip, so a plain wheel scrubs it — not just trackpad panning.
  const carouselPlugins = useMemo(
    () => [WheelGesturesPlugin({ forceWheelAxis: "x" })],
    []
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-rows-[minmax(0,1fr)_auto_auto] overflow-auto p-0 sm:max-w-xl">
        <div className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)_auto] gap-4 px-4 pt-4">
          <DialogHeader className="pr-6">
            <DialogTitle>{template.title}</DialogTitle>
            <DialogDescription>{count} slides</DialogDescription>
          </DialogHeader>

          <div className="aspect-video min-h-0 max-h-full overflow-hidden rounded-lg border">
            {/* eslint-disable-next-line @next/next/no-img-element -- blob object URL; next/image can't optimize it */}
            <img
              src={template.pages[page]?.url}
              alt={template.pages[page]?.name}
              draggable={false}
              className="size-full object-contain"
            />
          </div>

          <div className="flex items-center justify-center gap-3">
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => thumbApi?.scrollPrev()}
              disabled={page === 0}
              aria-label="Previous slide"
            >
              <ChevronLeftIcon className="size-4" />
            </Button>
            <span className="text-xs tabular-nums text-muted-foreground">
              {page + 1} / {count}
            </span>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => thumbApi?.scrollNext()}
              disabled={page === count - 1}
              aria-label="Next slide"
            >
              <ChevronRightIcon className="size-4" />
            </Button>
          </div>
        </div>

        {/* Keep the full-width filmstrip inside the popup. The track inset
            lines up with the header, with room for the selected thumb ring. */}
        <div className="relative min-w-0">
          <Carousel
            setApi={setThumbApi}
            opts={carouselOpts}
            plugins={carouselPlugins}
            className="w-full"
          >
            <CarouselContent className="ml-0 gap-2 px-4 py-1.5">
              {template.pages.map((p, i) => (
                <CarouselItem key={p.id} className="basis-auto pl-0">
                  <button
                    type="button"
                    onClick={() => thumbApi?.scrollTo(i)}
                    aria-label={p.name}
                    aria-current={i === page}
                    className={cn(
                      "aspect-video w-16 shrink-0 overflow-hidden rounded border transition",
                      i === page
                        ? "border-primary ring-2 ring-primary/40"
                        : "border-transparent opacity-70 hover:opacity-100"
                    )}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element -- blob object URL; next/image can't optimize it */}
                    <img
                      src={p.url}
                      alt={p.name}
                      draggable={false}
                      className="size-full object-contain"
                    />
                  </button>
                </CarouselItem>
              ))}
            </CarouselContent>
          </Carousel>
          <div className="pointer-events-none absolute inset-y-0 left-0 z-10 w-4 bg-gradient-to-r from-popover to-transparent" />
          <div className="pointer-events-none absolute inset-y-0 right-0 z-10 w-4 bg-gradient-to-l from-popover to-transparent" />
        </div>

        <DialogFooter className="px-4 pb-4">
          {selected ? (
            // Already picked — don't offer a deselect here (the composer chip
            // and the card own removal); just let the user return to the home,
            // where the chip is waiting and Start builds from it.
            <Button variant="secondary" onClick={() => onOpenChange(false)}>
              <CheckIcon className="size-4" />
              Selected
            </Button>
          ) : (
            <Button
              onClick={() => {
                onPick(template);
                onOpenChange(false);
              }}
            >
              Use this template
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
