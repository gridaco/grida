"use client";

import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import { cn } from "@app/ui/lib/utils";
import { PlaybackSpeed } from "@/components/playback-speed";
import styles from "./video-player.module.css";

export type VideoPlayerProps = {
  src: string;
  label: string;
  poster?: string;
  crossOrigin?: "anonymous";
  active?: boolean;
  autoPlay?: boolean;
  className?: string;
  onError?: () => void;
};

/** The caller owns the URL and its lifetime. A new source starts a fresh player. */
export function VideoPlayer(props: VideoPlayerProps) {
  return <Player key={props.src} {...props} />;
}

function clock(seconds: number) {
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return (hours ? hours + ":" + pad(minutes) : minutes) + ":" + pad(whole % 60);
}

function Control({
  label,
  children,
  onClick,
  disabled,
  className,
}: {
  label: string;
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={cn(styles.action, className)}
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function Player({
  src,
  label,
  poster,
  crossOrigin,
  active = true,
  autoPlay,
  className,
  onError,
}: VideoPlayerProps) {
  const root = useRef<HTMLSpanElement>(null);
  const media = useRef<HTMLVideoElement>(null);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined
  );
  const lastVolume = useRef(1);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [volume, setVolume] = useState(1);
  const [rate, setRate] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [pictureInPicture, setPictureInPicture] = useState(false);
  const [idle, setIdle] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    const player = root.current!;
    const video = media.current!;
    const changed = () => setFullscreen(document.fullscreenElement === player);
    player.addEventListener("fullscreenchange", changed);
    return () => {
      clearTimeout(idleTimer.current);
      player.removeEventListener("fullscreenchange", changed);
      video.pause();
    };
  }, []);
  useEffect(() => {
    if (!active) media.current?.pause();
  }, [active]);

  function wake() {
    setIdle(false);
    clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => setIdle(true), 2200);
  }

  function toggle() {
    const video = media.current!;
    if (!active || video.error) return;
    if (!video.paused) return video.pause();
    setError(undefined);
    void video.play().catch((cause) => {
      if (cause?.name !== "AbortError") setError("Couldn’t play this video.");
    });
  }

  function seek(value: number) {
    if (!duration) return;
    media.current!.currentTime = Math.max(0, Math.min(duration, value));
    setTime(media.current!.currentTime);
  }

  function changeVolume(value: number) {
    const video = media.current!;
    video.volume = Math.max(0, Math.min(1, value));
    video.muted = video.volume === 0;
  }

  function mute() {
    changeVolume(volume ? 0 : lastVolume.current);
  }

  async function expand() {
    try {
      if (document.fullscreenElement === root.current)
        await document.exitFullscreen();
      else await root.current!.requestFullscreen();
    } catch {
      setError("Fullscreen unavailable.");
    }
  }

  async function detach() {
    try {
      if (document.pictureInPictureElement === media.current)
        await document.exitPictureInPicture();
      else await media.current!.requestPictureInPicture();
    } catch {
      setError("Picture-in-picture unavailable.");
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const el = event.target as HTMLElement;
    if (
      el.matches("input,select") ||
      (el.closest("button") && event.key === " ")
    )
      return;
    switch (event.key.toLowerCase()) {
      case " ":
      case "k":
        toggle();
        break;
      case "m":
        mute();
        break;
      case "f":
        void expand();
        break;
      case "arrowleft":
        seek(time - 5);
        break;
      case "arrowright":
        seek(time + 5);
        break;
      case "arrowup":
        changeVolume(volume + 0.1);
        break;
      case "arrowdown":
        changeVolume(volume - 0.1);
        break;
      case "home":
        seek(0);
        break;
      case "end":
        seek(duration);
        break;
      default:
        return;
    }
    wake();
    event.preventDefault();
    event.stopPropagation();
  }

  const ended = duration > 0 && time >= duration;
  const Volume = volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;
  return (
    <span
      ref={root}
      role="group"
      aria-label={label}
      tabIndex={0}
      className={cn(
        styles.player,
        "relative isolate block w-full overflow-hidden rounded-lg bg-black text-white",
        className
      )}
      data-media-player="video"
      data-idle={idle || undefined}
      data-playing={playing || undefined}
      onFocus={wake}
      onKeyDown={onKeyDown}
      onPointerEnter={wake}
      onPointerMove={wake}
      onPointerDown={wake}
      onPointerUp={wake}
      onPointerLeave={() => {
        clearTimeout(idleTimer.current);
        setIdle(true);
      }}
    >
      <video
        ref={media}
        aria-label={label}
        crossOrigin={crossOrigin}
        src={src}
        poster={poster}
        playsInline
        preload="metadata"
        autoPlay={autoPlay && active}
        className={styles.frame}
        onClick={toggle}
        onDurationChange={({ currentTarget: v }) =>
          setDuration(Number.isFinite(v.duration) ? v.duration : 0)
        }
        onLoadedMetadata={({ currentTarget: v }) => {
          setPictureInPicture(
            !!document.pictureInPictureEnabled && !!v.requestPictureInPicture
          );
          wake();
        }}
        onTimeUpdate={({ currentTarget: v }) => setTime(v.currentTime)}
        onRateChange={({ currentTarget: v }) => setRate(v.playbackRate)}
        onVolumeChange={({ currentTarget: v }) => {
          if (v.volume) lastVolume.current = v.volume;
          setVolume(v.muted ? 0 : v.volume);
        }}
        onPlay={({ currentTarget: v }) => {
          if (!active) return v.pause();
          setPlaying(true);
          wake();
        }}
        onPause={() => setPlaying(false)}
        onError={() => {
          setPlaying(false);
          setError("Video unavailable");
          onError?.();
        }}
      />
      {error && (
        <span
          role="status"
          className="absolute inset-x-0 top-1/3 text-center text-xs text-white"
        >
          {error}
        </span>
      )}
      <span className={styles.controls}>
        <input
          type="range"
          aria-label="Seek"
          className={styles.track}
          min={0}
          max={duration || 1}
          step="any"
          value={time}
          disabled={!duration}
          aria-valuetext={clock(time) + " of " + clock(duration)}
          style={{
            backgroundSize:
              (duration ? (100 * time) / duration : 0) + "% 3px, 100% 3px",
          }}
          onChange={(e) => seek(e.currentTarget.valueAsNumber)}
        />
        <span className="flex items-center gap-0.5">
          <Control
            label={playing ? "Pause" : ended ? "Replay" : "Play"}
            onClick={toggle}
            disabled={!active}
          >
            {playing ? (
              <Pause fill="currentColor" />
            ) : ended ? (
              <RotateCcw />
            ) : (
              <Play fill="currentColor" />
            )}
          </Control>
          <span className={styles.time}>
            {clock(time)}
            <span className="opacity-70"> / {clock(duration)}</span>
          </span>
          <span className="flex-1" />
          <Control label={volume ? "Mute" : "Unmute"} onClick={mute}>
            <Volume />
          </Control>
          <input
            type="range"
            aria-label="Volume"
            min={0}
            max={1}
            step={0.01}
            className={cn(styles.track, styles.volume)}
            value={volume}
            style={{ backgroundSize: volume * 100 + "% 3px, 100% 3px" }}
            onChange={(e) => changeVolume(e.currentTarget.valueAsNumber)}
          />
          <PlaybackSpeed
            value={rate}
            className={cn(styles.action, styles.rate)}
            onChange={(speed) => {
              media.current!.playbackRate = speed;
            }}
          />
          {pictureInPicture && (
            <Control
              className={styles.pip}
              label="Picture in picture"
              onClick={detach}
            >
              <PictureInPicture2 />
            </Control>
          )}
          <Control
            label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
            onClick={expand}
          >
            {fullscreen ? <Minimize /> : <Maximize />}
          </Control>
        </span>
      </span>
    </span>
  );
}
