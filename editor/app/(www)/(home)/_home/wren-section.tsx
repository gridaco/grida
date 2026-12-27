"use client";

import { useEffect, useRef } from "react";
import { MousePointer2Icon, PauseIcon, PlayIcon } from "lucide-react";
import type { WrenRig } from "./wren-rig";
import { WrenStage } from "./wren-stage";
import styles from "./wren-section.module.css";

/** The shape keys on her sleeve. */
const KEYS: { id: keyof WrenRig.Keys; label: string }[] = [
  { id: "elbowIn", label: "Elbow in" },
  { id: "elbowOut", label: "Elbow out" },
  { id: "cuffTurn", label: "Cuff turn" },
  { id: "near", label: "Reach" },
];

export default function WrenSection() {
  const root = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const handle = useRef<HTMLButtonElement>(null);
  const stage = useRef<WrenStage>(null);

  useEffect(() => {
    const slider = (id: string) =>
      root.current!.querySelector<HTMLElement>(`[data-key="${id}"]`)!;
    const instance = new WrenStage({
      root: root.current!,
      canvas: canvas.current!,
      handle: handle.current!,
      sliders: {
        elbowIn: slider("elbowIn"),
        elbowOut: slider("elbowOut"),
        cuffTurn: slider("cuffTurn"),
        near: slider("near"),
      },
    });
    stage.current = instance;
    return () => instance.dispose();
  }, []);

  return (
    <section
      ref={root}
      className={styles.wren}
      data-testid="home-wren"
      aria-labelledby="home-wren-heading"
    >
      <canvas
        ref={canvas}
        className={styles.canvas}
        role="img"
        aria-label="A cartoon girl with a green ponytail. Pulling her hand bends her arm and shows the skeleton underneath; letting go gets a reluctant wave"
      />
      <h2 id="home-wren-heading">
        Drag
        <br />
        to pose.
      </h2>
      <div className={styles.keys} aria-hidden>
        {KEYS.map(({ id, label }) => (
          <div key={id} data-key={id}>
            <span>{label}</span>
            <i />
          </div>
        ))}
      </div>
      <button
        ref={handle}
        type="button"
        className={styles.handle}
        aria-pressed={false}
        aria-label="Her hand. Press Enter to take it, the arrow keys to move it, and Enter again to let go"
      >
        <MousePointer2Icon aria-hidden />
      </button>
      <button
        type="button"
        className={styles.pause}
        aria-label="Play or pause"
        onClick={() => stage.current?.toggle()}
      >
        <PlayIcon data-icon="play" />
        <PauseIcon data-icon="pause" />
      </button>
    </section>
  );
}
