"use client";

import { useEffect, useRef } from "react";
import { WallStage } from "./wall-stage";
import { SiteAssets } from "@/www/assets";
import styles from "./wall-section.module.css";

export default function WallSection() {
  const root = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const film = useRef<HTMLVideoElement>(null);
  const works = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const instance = new WallStage({
      root: root.current!,
      stage: stage.current!,
      canvas: canvas.current!,
      film: film.current!,
      works: works.current!,
    });
    return () => instance.dispose();
  }, []);

  return (
    <section
      ref={root}
      className={styles.wall}
      data-testid="home-wall"
      aria-labelledby="home-wall-heading"
    >
      <h2 id="home-wall-heading" className="sr-only">
        On purpose.
      </h2>
      <div ref={stage} className={styles.stage}>
        <canvas
          ref={canvas}
          className={styles.canvas}
          role="img"
          aria-label="One film in the middle of a wall of others, nearly all of them playing: a rally car in snow, a whale leaping, a whale rising out of clouds at night, a woman on a night train, a table tennis match, a cafe after closing, a jazz band, moving paint, a coil of rings, glass, a planet crossing the sun, a ball on a roulette wheel, a newt drinking a sea and another asleep in its egg"
        />
        <video
          ref={works}
          className={styles.source}
          muted
          loop
          playsInline
          preload="none"
          aria-hidden
        >
          <source
            media="(max-width: 700px)"
            src={SiteAssets.url("home/works-small")}
          />
          <source src={SiteAssets.url("home/works")} />
        </video>
        <video
          ref={film}
          className={styles.source}
          muted
          loop
          playsInline
          preload="none"
          aria-hidden
        >
          <source
            media="(max-width: 700px)"
            src={SiteAssets.url("home/center-small")}
          />
          <source src={SiteAssets.url("home/center")} />
        </video>
      </div>
    </section>
  );
}
