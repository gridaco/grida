"use client";

import { useEffect, useRef } from "react";
import { PauseIcon, PlayIcon } from "lucide-react";
import { TomStage } from "./tom-stage";
import { TomStory } from "./tom-story";
import { SiteAssets } from "@/www/assets";
import styles from "./tom-section.module.css";

export default function TomSection() {
  const root = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const finale = useRef<HTMLVideoElement>(null);
  const stage = useRef<TomStage>(null);

  useEffect(() => {
    const instance = new TomStage({
      root: root.current!,
      canvas: canvas.current!,
      finale: finale.current!,
    });
    stage.current = instance;
    return () => instance.dispose();
  }, []);

  return (
    <section
      ref={root}
      className={styles.stage}
      data-testid="home-tom"
      data-step="sheet"
      aria-labelledby="home-tom-heading"
    >
      <canvas ref={canvas} className={styles.canvas} aria-hidden />
      <video
        ref={finale}
        className={styles.finale}
        muted
        playsInline
        preload="none"
        aria-label="A mouse lands on a wire, runs on over the rooftops into the night"
      >
        <source
          media="(max-width: 700px)"
          src={SiteAssets.url("home/run-small")}
        />
        <source src={SiteAssets.url("home/run")} />
      </video>
      <h2 id="home-tom-heading" className={styles.title}>
        Pose
        <br />
        to pose.
      </h2>
      <nav className={styles.steps} aria-label="How the shot was made">
        <button
          type="button"
          aria-label="Play or pause"
          onClick={() => stage.current?.toggle()}
        >
          <PlayIcon data-icon="play" />
          <PauseIcon data-icon="pause" />
        </button>
        {TomStory.PHASES.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            data-go={id}
            onClick={() => stage.current?.go(id)}
          >
            {label}
          </button>
        ))}
      </nav>
    </section>
  );
}
