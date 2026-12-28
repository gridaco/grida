"use client";

import Link from "next/link";
import { useState } from "react";
import { ArrowUpRight, PanelRight, RectangleHorizontal } from "lucide-react";
import { Button } from "@app/ui/components/button";
import {
  AudioPlayer,
  type AudioPlayerVisualization,
} from "@/kits/audio-player";

const sample = "/dummy/audio/mp3/mp3-40s-700kb.mp3";
const views = [
  { id: "compact", label: "Compact" },
  { id: "waveform", label: "Waveform" },
  { id: "artwork", label: "Artwork" },
] as const;

export default function AudioPlayerGallery() {
  const [view, setView] = useState<AudioPlayerVisualization>("compact");
  const [narrow, setNarrow] = useState(false);
  return (
    <main className="mx-auto flex w-full max-w-4xl min-w-0 flex-col gap-6 px-5 py-8 sm:px-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Audio Player</h1>
        <Link
          href="/ui/components/native-chat?scenario=inline-workspace-audio"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          View in chat <ArrowUpRight className="size-4" />
        </Link>
      </header>
      <div className="flex flex-wrap justify-between gap-3">
        <div
          role="group"
          aria-label="Visualization"
          className="flex flex-wrap items-center gap-1"
        >
          {views.map(({ id, label }) => (
            <Button
              key={id}
              size="sm"
              variant={view === id ? "secondary" : "ghost"}
              aria-pressed={view === id}
              onClick={() => setView(id)}
            >
              {label}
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
      <div className="grid min-h-80 grid-cols-1 place-items-center rounded-xl border bg-muted/30 p-4 sm:p-7">
        <div className={narrow ? "w-full min-w-0 max-w-80" : "w-full min-w-0"}>
          <AudioPlayer
            source={sample}
            title="Studio mix.mp3"
            visualization={view}
          />
        </div>
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-2 text-xs text-muted-foreground">
        <span>
          {view === "compact"
            ? "Short clips show a waveform when ready"
            : "Drag to seek"}
        </span>
        <span>← → · Adjust the selected slider</span>
        <span>Home / End · Jump to either end</span>
      </div>
    </main>
  );
}
