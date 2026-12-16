"use client";

import { Button } from "@app/ui/components/button";
import { cn } from "@app/ui/lib/utils";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@app/ui/components/tooltip";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@app/ui/components/hover-card";
import {
  ApplicationPreset,
  type ApplicationPresetId,
  type ApplicationPresetSpec,
} from "./application-preset";
import { HomeAccountMenu } from "./home-account-menu";
import { DesktopUpdateButton } from "./desktop-update-button";

/**
 * The home-scoped, icon-only sidebar. Its tabs share the Welcome surface.
 * The account menu sits at the bottom of the rail.
 */
export function PresetRail({
  value,
  onChange,
  videoAvailable,
  className,
}: {
  value: ApplicationPresetId;
  onChange: (id: ApplicationPresetId) => void;
  videoAvailable: boolean;
  className?: string;
}) {
  const renderItem = (p: ApplicationPresetSpec) => {
    const Icon = p.icon;
    const active = p.id === value;
    const isAlpha = p.id === "video";
    const label = isAlpha ? `${p.label}, Alpha` : p.label;
    const unavailable = !ApplicationPreset.isAvailable(p, videoAvailable);
    const status = p.comingSoon ? "Coming soon" : "Unavailable on this device";
    // Keep unavailable modes hoverable so the tooltip can explain their status.
    const button = (
      <Button
        type="button"
        variant="ghost"
        size="icon-lg"
        data-preset={p.id}
        onClick={unavailable ? undefined : () => onChange(p.id)}
        aria-label={unavailable ? `${label} (${status})` : label}
        aria-current={active ? "page" : undefined}
        aria-disabled={unavailable || undefined}
        className={cn(
          "text-muted-foreground",
          active && "bg-accent text-accent-foreground",
          unavailable &&
            "cursor-not-allowed opacity-40 hover:bg-transparent hover:text-muted-foreground"
        )}
      >
        <Icon className="size-4" />
      </Button>
    );
    if (!p.art) {
      return (
        <Tooltip key={p.id}>
          <TooltipTrigger asChild>{button}</TooltipTrigger>
          <TooltipContent side="right">
            {unavailable ? `${p.label} — ${status}` : p.label}
          </TooltipContent>
        </Tooltip>
      );
    }
    return (
      <HoverCard key={p.id} openDelay={120} closeDelay={80}>
        <HoverCardTrigger asChild>{button}</HoverCardTrigger>
        <HoverCardContent
          side="right"
          align="start"
          sideOffset={10}
          onPointerDownOutside={(event) => {
            const target = event.detail.originalEvent.target;
            // The trigger is outside the portaled card, but still part of the preview.
            if (
              target instanceof Element &&
              target
                .closest("button[data-preset]")
                ?.getAttribute("data-preset") === p.id
            ) {
              event.preventDefault();
            }
          }}
          className="relative aspect-8/5 w-64 overflow-hidden p-0"
        >
          <picture>
            {p.reducedMotionArt && (
              <source
                media="(prefers-reduced-motion: reduce)"
                srcSet={p.reducedMotionArt}
              />
            )}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={p.art}
              alt=""
              className="absolute inset-0 size-full object-cover"
            />
          </picture>
          <div
            className={cn(
              "absolute inset-x-0 bottom-0 bg-linear-to-t via-45% to-transparent px-3 pt-4 pb-2.5",
              p.artTone === "light"
                ? "from-white/35 via-white/15 text-neutral-900 text-shadow-[0_1px_2px_rgb(255_255_255_/_0.5)]"
                : "from-black/35 via-black/15 text-white text-shadow-[0_1px_3px_rgb(0_0_0_/_0.8)]"
            )}
          >
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
              <div className="text-xs font-semibold">{p.label}</div>
              {isAlpha && (
                <span className="font-handwritten text-lg leading-none font-semibold">
                  Alpha
                </span>
              )}
              {unavailable && (
                <span className="rounded-full bg-current/15 px-1.5 text-[10px] leading-4 font-medium">
                  {status}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[11px] leading-4 opacity-90">
              {p.description}
            </p>
          </div>
        </HoverCardContent>
      </HoverCard>
    );
  };

  const homeItem = ApplicationPreset.byId(ApplicationPreset.DEFAULT);
  const presetItems = ApplicationPreset.list.filter(
    (p) => p.id !== homeItem.id
  );

  return (
    <TooltipProvider>
      <nav
        data-testid="desktop-home-preset-rail"
        aria-label="Welcome navigation"
        className={cn(
          "relative flex w-14 shrink-0 flex-col items-center gap-0.5 bg-background py-2 after:pointer-events-none after:absolute after:inset-y-0 after:right-0 after:w-px after:bg-linear-to-b after:from-transparent after:to-border after:to-[3rem]",
          className
        )}
      >
        {renderItem(homeItem)}
        {presetItems.map(renderItem)}

        <div className="mt-auto flex flex-col items-center gap-0.5">
          <DesktopUpdateButton />
          <HomeAccountMenu />
        </div>
      </nav>
    </TooltipProvider>
  );
}
