"use client";

import { FilmIcon } from "lucide-react";
import Image from "next/image";
import { useEffect, useState } from "react";
import type { FeaturedExamples } from "./featured-examples";

const canPreview = "(hover: hover) and (prefers-reduced-motion: no-preference)";

export default function ExampleCard({
  href,
  title,
  poster,
  preview,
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
      className="group block rounded-2xl"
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
      <div className="relative grid aspect-video place-items-center overflow-hidden rounded-2xl bg-muted">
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
      </div>
      <h3 className="mt-3 truncate font-medium tracking-tight underline-offset-4 group-hover:underline">
        {title}
      </h3>
    </a>
  );
}
