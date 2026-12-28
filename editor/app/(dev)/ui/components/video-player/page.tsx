"use client";

import Link from "next/link";
import { useState } from "react";
import { ArrowUpRight, PanelRight, RectangleHorizontal } from "lucide-react";
import { Button } from "@app/ui/components/button";
import { VideoPlayer } from "@/kits/video-player";

const clips = [
  { title: "Landscape", src: "/dummy/video/mp4/mp4-30s-5mb.mp4" },
  { title: "Portrait", src: "/www/2026-10/fx-campaign/motion-v2.mp4" },
];

export default function VideoPlayerGallery() {
  const [clip, setClip] = useState(clips[0]);
  const [narrow, setNarrow] = useState(false);
  return (
    <main className="mx-auto flex w-full max-w-4xl min-w-0 flex-col gap-6 px-5 py-8 sm:px-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Video Player</h1>
        <Link
          href="/ui/components/native-chat?scenario=inline-workspace-video"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          View in chat <ArrowUpRight className="size-4" />
        </Link>
      </header>
      <div className="flex flex-wrap justify-between gap-3">
        <div
          role="group"
          aria-label="Sample clip"
          className="flex items-center gap-1"
        >
          {clips.map((item) => (
            <Button
              key={item.src}
              size="sm"
              variant={clip === item ? "secondary" : "ghost"}
              aria-pressed={clip === item}
              onClick={() => setClip(item)}
            >
              {item.title}
            </Button>
          ))}
        </div>
        <div
          role="group"
          aria-label="Player width"
          className="flex items-center gap-1"
        >
          <Button
            size="sm"
            variant={narrow ? "ghost" : "secondary"}
            aria-pressed={!narrow}
            onClick={() => setNarrow(false)}
          >
            <RectangleHorizontal /> Viewer
          </Button>
          <Button
            size="sm"
            variant={narrow ? "secondary" : "ghost"}
            aria-pressed={narrow}
            onClick={() => setNarrow(true)}
          >
            <PanelRight /> Sidebar
          </Button>
        </div>
      </div>
      <div className="grid min-h-80 place-items-center rounded-xl border bg-muted/30 p-4 sm:p-7">
        <div className={narrow ? "w-full min-w-0 max-w-80" : "w-full min-w-0"}>
          <VideoPlayer
            src={clip.src}
            label={clip.title + " sample"}
            className="max-h-[60vh]"
          />
        </div>
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-2 text-xs text-muted-foreground">
        {[
          "Move the pointer to show controls",
          "Space · Play or pause",
          "← → · Seek 5s",
          "↑ ↓ · Volume",
          "M · Mute",
          "F · Fullscreen",
        ].map((hint) => (
          <span key={hint}>{hint}</span>
        ))}
      </div>
    </main>
  );
}
