"use client";

import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  MoonIcon,
  RotateCcwIcon,
  SunIcon,
} from "lucide-react";
import { ClaudeLogo, CodexLogo } from "@grida/react-icons/logos";
import { Button } from "@app/ui/components/button";
import { TooltipProvider } from "@app/ui/components/tooltip";
import { AcpChatPane } from "@/scaffolds/desktop/workbench/acp-chat-pane";
import { TranscriptTools } from "@/kits/agent-chat/transcript-tools";
import {
  TranscriptActivityView,
  TranscriptUsage,
} from "@/kits/agent-chat/transcript-activity";
import { ComposerDemoVoice } from "../composer/demo-voice";
import { sampleImage, scenes, scenario } from "./fixtures";

type Scene = (typeof scenes)[number];

function Logo({ scene }: { scene: Scene }) {
  const Icon = scene.agent === "claude" ? ClaudeLogo : CodexLogo;
  return (
    <Icon
      className="size-4 shrink-0"
      aria-label={scene.agent === "claude" ? "Claude" : "Codex"}
    />
  );
}

function Examples({ scene }: { scene: Scene }) {
  const active = scene.state === "running";
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {scene.events.map((event) =>
        "title" in event && "status" in event ? (
          <TranscriptTools key={event.id} tools={[event]} active={active} />
        ) : (
          <TranscriptActivityView
            key={event.id}
            item={event}
            active={active}
            readImage={sampleImage}
          />
        )
      )}
      {scene.id === "lifecycle" && (
        <TranscriptUsage
          usage={{ total: 3548, input: 3100, output: 448, cached: 2060 }}
        />
      )}
    </div>
  );
}

function SampleChat({ scene }: { scene: Scene }) {
  const bridge = useMemo(() => scenario(scene), [scene]);
  return (
    <ComposerDemoVoice>
      <AcpChatPane bridge={bridge} />
    </ComposerDemoVoice>
  );
}

function Detail({ scene }: { scene: Scene }) {
  const [generation, reset] = useState(0);
  const [width, setWidth] = useState(420);
  return (
    <div className="grid min-w-0 gap-6 md:grid-cols-[202px_minmax(0,1fr)]">
      <nav
        aria-label="Examples"
        className="flex gap-1 overflow-x-auto md:flex-col"
      >
        {scenes.map((s) => (
          <a
            key={s.id}
            href={"#" + s.id}
            aria-current={scene === s ? "page" : undefined}
            className="hover:bg-muted aria-[current=page]:bg-muted flex items-center gap-2.5 rounded-md px-3 py-2 text-sm whitespace-nowrap"
          >
            <Logo scene={s} />
            {s.name}
          </a>
        ))}
      </nav>
      <div className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1">
            {[320, 420, 740].map((w) => (
              <Button
                key={w}
                variant={w === width ? "secondary" : "ghost"}
                size="sm"
                aria-pressed={width === w}
                onClick={() => setWidth(w)}
              >
                {w}px
              </Button>
            ))}
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => reset((v) => v + 1)}
          >
            <RotateCcwIcon />
            Reset
          </Button>
        </div>
        <div className="flex min-w-0 justify-center rounded-xl border bg-muted/40 py-4 sm:p-6">
          <div
            className="flex h-[clamp(540px,70vh,800px)] max-w-full flex-col overflow-hidden rounded-xl border bg-background shadow-sm"
            style={{ width }}
          >
            <SampleChat key={generation} scene={scene} />
          </div>
        </div>
        <p className="text-muted-foreground text-sm">{scene.note}</p>
      </div>
    </div>
  );
}
export function TranscriptGallery() {
  const [dark, setDark] = useState(false);
  const [selected, select] = useState<Scene>();
  useEffect(() => {
    function sync() {
      window.scrollTo(0, 0);
      select(scenes.find((s) => s.id === location.hash.slice(1)));
    }
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  return (
    <TooltipProvider>
      <main
        className={
          (dark ? "dark " : "") +
          "bg-background text-foreground min-h-screen w-full"
        }
      >
        <div className="mx-auto max-w-[1280px] px-5 py-8 lg:px-10">
          <header className="mb-7 flex items-start justify-between gap-4">
            <div>
              {selected && (
                <a
                  className="text-muted-foreground hover:text-foreground mb-3 inline-flex items-center gap-1.5 text-sm"
                  href="#overview"
                >
                  <ArrowLeftIcon className="size-4" />
                  All examples
                </a>
              )}
              <h1 className="text-2xl font-semibold tracking-tight">
                {selected?.name ?? "Transcript gallery"}
              </h1>
              <p className="text-muted-foreground mt-1 text-sm">
                {selected
                  ? "No agent connected. Dictation uses a scripted sample and leaves your microphone off."
                  : "Expand a row or open a sample chat. Dictation uses a scripted sample and leaves your microphone off."}
              </p>
            </div>
            <Button
              variant="outline"
              size="icon-sm"
              aria-label={dark ? "Light theme" : "Dark theme"}
              onClick={() => setDark((v) => !v)}
            >
              {dark ? <SunIcon /> : <MoonIcon />}
            </Button>
          </header>
          {selected ? (
            <Detail key={selected.id} scene={selected} />
          ) : (
            <>
              <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                {scenes
                  .filter((s) => !s.input)
                  .map((s) => (
                    <article
                      key={s.id}
                      data-example={s.id}
                      className="min-w-0 overflow-hidden rounded-xl border"
                    >
                      <a
                        href={"#" + s.id}
                        className="hover:bg-muted flex items-center gap-2.5 border-b bg-muted/30 px-5 py-3.5 text-sm font-medium"
                      >
                        <Logo scene={s} />
                        {s.name}
                        <ArrowUpRightIcon className="text-muted-foreground ml-auto size-4" />
                      </a>
                      <div className="p-5">
                        <Examples scene={s} />
                      </div>
                    </article>
                  ))}
              </div>
              <section className="mt-8 space-y-3">
                <h2 className="text-lg font-semibold tracking-tight">
                  Interactive examples
                </h2>
                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {scenes
                    .filter((s) => s.input)
                    .map((s) => (
                      <Prompt key={s.id} scene={s} />
                    ))}
                </div>
              </section>
            </>
          )}
        </div>
      </main>
    </TooltipProvider>
  );
}
function Prompt({ scene }: { scene: Scene }) {
  const [revision, reset] = useState(0);
  return (
    <article
      className="min-w-0 overflow-hidden rounded-xl border"
      data-example={scene.id}
    >
      <div className="flex items-center justify-between border-b bg-muted/30 px-5 py-2">
        <a
          href={"#" + scene.id}
          className="flex items-center gap-2.5 text-sm font-medium"
        >
          <Logo scene={scene} />
          {scene.name}
          <ArrowUpRightIcon className="text-muted-foreground size-4" />
        </a>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={"Reset " + scene.name}
          onClick={() => reset((v) => v + 1)}
        >
          <RotateCcwIcon />
        </Button>
      </div>
      <div className="flex h-[500px] flex-col">
        <SampleChat key={revision} scene={scene} />
      </div>
    </article>
  );
}
