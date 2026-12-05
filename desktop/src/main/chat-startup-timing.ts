import { appendFile } from "node:fs/promises";
import path from "node:path";

type Stage =
  | "workspace-readiness"
  | "workspace-current"
  | "workspace-lookup"
  | "workspace-owner"
  | "owner-prepare"
  | "provider-resolution"
  | "provider-prepare"
  | "hooks-profile"
  | "command-profile"
  | "login-shell"
  | "permission-profile"
  | "execution-spawn-initialize"
  | "catalog-spawn-initialize"
  | "catalog-admission"
  | "catalog-connect"
  | "catalog-transcript"
  | "saved-selection"
  | "session-attach"
  | "session-snapshot"
  | "session-transcript"
  | "renderer-dom-ready"
  | "renderer-first-contentful-paint"
  | "renderer-first-chat-message";

/** Private profiling output with fixed stage names and millisecond times. */
export namespace ChatStartupTiming {
  const target = process.env.GRIDA_CHAT_STARTUP_TIMING_FILE;
  const file = target && path.isAbsolute(target) ? target : undefined;
  let writing = Promise.resolve();

  export function enabled(): boolean {
    return file !== undefined;
  }

  /** Record at a monotonic wall-clock timestamp, such as performance.timeOrigin + performance.now(). */
  export function record(stage: Stage, atMs: number, elapsedMs: number): void {
    if (!file || !Number.isFinite(atMs) || !Number.isFinite(elapsedMs)) return;
    const line = JSON.stringify({ stage, at_ms: atMs, ms: elapsedMs });
    writing = writing
      .then(() => appendFile(file, line + "\n", { mode: 0o600 }))
      .catch(() => {});
  }

  export function flush(): Promise<void> {
    return writing;
  }

  export function start(stage: Stage): () => void {
    if (!file) return () => {};
    const started = performance.now();
    return () => {
      const ended = performance.now();
      record(stage, performance.timeOrigin + ended, ended - started);
    };
  }

  export function measure<T>(stage: Stage, run: () => Promise<T>): Promise<T> {
    if (!file) return run();
    const stop = start(stage);
    try {
      return run().finally(stop);
    } catch (error) {
      stop();
      throw error;
    }
  }
}
