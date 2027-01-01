"use client";

import { useEffect, useRef } from "react";

/** Play a published preview silently while its Home card is visible. */
export function GalleryVideo({
  src,
  poster,
}: {
  src: string;
  poster?: string;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const preference = matchMedia("(prefers-reduced-motion: reduce)");
    let visible = false;

    const showPoster = () => {
      video.pause();
      if (video.hasAttribute("src")) {
        video.removeAttribute("src");
        video.load();
      }
    };
    const syncPlayback = () => {
      if (preference.matches) {
        showPoster();
        return;
      }
      if (!visible) {
        video.pause();
        return;
      }
      if (!video.hasAttribute("src")) video.src = src;
      // A browser that declines autoplay can still show the poster.
      void video.play().catch(() => {});
    };

    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      syncPlayback();
    });
    video.addEventListener("error", showPoster);
    observer.observe(video);
    preference.addEventListener("change", syncPlayback);
    return () => {
      observer.disconnect();
      video.removeEventListener("error", showPoster);
      preference.removeEventListener("change", syncPlayback);
      showPoster();
    };
  }, [src]);

  return (
    <video
      ref={videoRef}
      poster={poster}
      crossOrigin="anonymous"
      muted
      loop
      playsInline
      preload="none"
      aria-hidden="true"
      className="size-full object-cover"
    />
  );
}
