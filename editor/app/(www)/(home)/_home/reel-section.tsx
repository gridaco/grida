"use client";

import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { ArrowUpIcon, CheckIcon, PauseIcon, PlayIcon } from "lucide-react";
import { ReelStage } from "./reel-stage";
import { ReelStory } from "./reel-story";
import { SiteAssets } from "@/www/assets";
import styles from "./reel-section.module.css";

const assets = "/www/2026-12/video";

/** One card per film in the Media pane, by the shot that shows it best. */
const media = [9, 11, 13, 16, 2, 19];

/** A made-up track: swells into each act, with a beat on top. */
const WAVEFORM = Array.from({ length: 300 }, (_, x) => {
  const swell = 0.45 + 0.3 * Math.sin(x / 23) + 0.15 * Math.sin(x / 7);
  const beat = x % 6 === 0 ? 1 : 0.45 + 0.3 * Math.sin(x * 12.9898);
  const level = Math.max(0.06, Math.min(0.92, swell * beat)).toFixed(2);
  return `M${x + 0.5} -${level}V${level}`;
}).join("");

const along = (frame: number): CSSProperties => ({
  left: `${((frame / ReelStory.FRAMES) * 100).toFixed(3)}%`,
});

const extent = ({ from, to }: ReelStory.Shot): CSSProperties => ({
  ...along(from),
  width: `${(((to - from) / ReelStory.FRAMES) * 100).toFixed(3)}%`,
});

const thumb = (index: number) =>
  ({
    "--thumb": `${(index / (ReelStory.SHOTS.length - 1)) * 100}%`,
  }) as CSSProperties;

const block = (shot: ReelStory.Shot) => (
  <div key={shot.from} className={styles.clip} style={extent(shot)}>
    <span>{shot.film}</span>
  </div>
);

const films = (track: "V1" | "V2") =>
  ReelStory.SHOTS.map((shot, index) =>
    ReelStory.trackOf(shot.film) === track ? (
      <div
        key={shot.from}
        data-shot={index}
        className={styles.clip}
        style={{ ...extent(shot), ...thumb(index) }}
      >
        <span>{shot.film}</span>
        <i />
      </div>
    ) : null
  );

export default function ReelSection({ children }: { children: ReactNode }) {
  const root = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const time = useRef<HTMLSpanElement>(null);
  const plot = useRef<HTMLDivElement>(null);
  const reel = useRef<ReelStage>(null);

  useEffect(() => {
    const instance = new ReelStage({
      root: root.current!,
      stage: stage.current!,
      preview: preview.current!,
      video: video.current!,
      time: time.current!,
      plot: plot.current!,
      shots: ReelStory.SHOTS.map(
        (_, index) =>
          plot.current!.querySelector<HTMLElement>(`[data-shot="${index}"]`)!
      ),
    });
    reel.current = instance;
    return () => instance.dispose();
  }, []);

  return (
    <section
      ref={root}
      className={styles.reel}
      data-testid="home-reel"
      data-phase="film"
      aria-labelledby="home-heading"
    >
      <div ref={stage} className={styles.stage}>
        <div className={styles.camera}>
          <div className={styles.editor}>
            <div className={`${styles.media} ${styles.chrome}`} aria-hidden>
              <strong>Media</strong>
              {media.map((index) => (
                <div key={index}>
                  <i style={thumb(index)} />
                  <span>{ReelStory.SHOTS[index].film}</span>
                </div>
              ))}
            </div>
            <div className={styles.canvas}>
              <div ref={preview} className={styles.preview}>
                <video
                  ref={video}
                  muted
                  loop
                  playsInline
                  preload="auto"
                  poster={`${assets}/grida-reel-poster.jpg`}
                  aria-label="A reel of short films made with Grida: a rally car, a ping-pong match, a whale, a trip around the Sun and a mouse racing across New York"
                >
                  <source
                    media="(max-width: 700px)"
                    src={SiteAssets.url("home/reel-small")}
                  />
                  <source src={SiteAssets.url("home/reel")} />
                </video>
              </div>
            </div>
            <div className={`${styles.chat} ${styles.chrome}`} aria-hidden>
              <p>Hold the rally car a little longer.</p>
              <div>
                Passenger Side holds 12 more frames. The engine and everything
                after it moved too.
                <small>
                  <CheckIcon /> 3 tracks updated
                </small>
              </div>
              <p>Make the serve snappier.</p>
              <div>
                <small data-busy>Retiming Service</small>
              </div>
              <span>
                Ask for a change <ArrowUpIcon />
              </span>
            </div>
            <div className={`${styles.timeline} ${styles.chrome}`}>
              <div className={styles.transport}>
                <button
                  type="button"
                  aria-label="Play or pause the reel"
                  onClick={() => reel.current?.toggle()}
                >
                  <PlayIcon data-icon="play" />
                  <PauseIcon data-icon="pause" />
                </button>
                <span ref={time} aria-hidden>
                  00:00:000
                </span>
              </div>
              <div className={styles.names} aria-hidden>
                {["Titles", "V2", "V1", "Music", "Effects"].map((name) => (
                  <span key={name}>{name}</span>
                ))}
              </div>
              <div ref={plot} className={styles.plot} aria-hidden>
                <div className={styles.ruler}>
                  {[0, 10, 20, 30, 40, 50, 60].map((second) => (
                    <span key={second} style={along(second * ReelStory.FPS)}>
                      {Math.floor(second / 60)}:
                      {String(second % 60).padStart(2, "0")}
                    </span>
                  ))}
                </div>
                <div className={styles.lanes}>
                  <div>{ReelStory.TITLES.map(block)}</div>
                  <div className={styles.film}>{films("V2")}</div>
                  <div className={styles.film}>{films("V1")}</div>
                  <div className={styles.music}>
                    <svg viewBox="0 -1 300 2" preserveAspectRatio="none">
                      <path d={WAVEFORM} />
                    </svg>
                  </div>
                  <div>{ReelStory.EFFECTS.map(block)}</div>
                </div>
                <div className={styles.playhead} />
              </div>
            </div>
          </div>
        </div>

        <p className={styles.words}>
          <span>
            Grida is an agentic video editor, from first sketch to final cut.
          </span>
          <span>
            Tell the agent what to change, or reach in and move it yourself.
          </span>
        </p>
        <div className={styles.title}>{children}</div>
        <button
          type="button"
          className={styles.pause}
          aria-label="Play or pause"
          onClick={() => reel.current?.toggle()}
        >
          <PlayIcon data-icon="play" />
          <PauseIcon data-icon="pause" />
        </button>
      </div>
    </section>
  );
}
