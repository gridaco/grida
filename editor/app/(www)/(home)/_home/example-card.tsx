"use client";

import { ArrowUpRightIcon, FilmIcon } from "lucide-react";
import Image from "next/image";
import { useEffect, useState } from "react";
import type { FeaturedExamples } from "./featured-examples";

const canPreview = "(hover: hover) and (prefers-reduced-motion: no-preference)";

export default function ExampleCard({
  href,
  title,
  poster,
  preview,
  duration,
}: FeaturedExamples.Card) {
  const [hovered, setHovered] = useState(false);

  useEffect(() => {
    if (!hovered) return;
    const preference = window.matchMedia(canPreview);
    const stop = () => setHovered(false);
    preference.addEventListener("change", stop);
    return () => preference.removeEventListener("change", stop);
  }, [hovered]);

  return (
    <a
      href={href}
      className="group relative grid aspect-video min-h-full w-full place-items-center overflow-hidden rounded-xl bg-muted md:rounded-2xl"
      onPointerEnter={(event) => {
        if (
          preview &&
          event.pointerType === "mouse" &&
          window.matchMedia(canPreview).matches
        ) {
          setHovered(true);
        }
      }}
      onPointerLeave={() => setHovered(false)}
      onPointerCancel={() => setHovered(false)}
    >
      <FilmIcon aria-hidden="true" className="size-6 text-muted-foreground" />
      <Image
        alt=""
        src={poster}
        fill
        unoptimized
        loading="lazy"
        draggable={false}
        className="object-cover"
        onError={(event) => {
          event.currentTarget.hidden = true;
        }}
      />
      {hovered && preview && (
        <video
          aria-hidden="true"
          src={preview}
          poster={poster}
          muted
          autoPlay
          playsInline
          loop
          onError={() => setHovered(false)}
          className="pointer-events-none absolute inset-0 size-full object-cover"
        />
      )}
      <h3 className="absolute inset-x-0 bottom-0 flex items-center gap-1 bg-linear-to-t from-black/80 to-transparent px-3 pt-8 pb-2.5 text-sm font-medium tracking-tight text-white opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 motion-safe:transition-opacity md:px-5 md:pt-14 md:pb-4 md:text-base">
        <span className="truncate">{title}</span>
        <ArrowUpRightIcon aria-hidden="true" className="size-4 shrink-0" />
      </h3>
      {duration && (
        <span className="absolute right-2 bottom-2 rounded bg-black/65 px-1.5 py-0.5 text-xs font-medium text-white tabular-nums group-hover:opacity-0 group-focus-visible:opacity-0 motion-safe:transition-opacity md:right-3 md:bottom-3">
          {duration}
        </span>
      )}
    </a>
  );
}
