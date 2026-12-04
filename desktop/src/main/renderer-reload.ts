import { BrowserWindow, type Session } from "electron";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  isBundledRendererRoute,
  isBundledRendererUrl,
} from "./bundled-renderer-origin";

const markerName = ".grida-renderer-build";
const pollIntervalMs = 300;

type ReloadPolicy = {
  session: Session;
  admits(window: BrowserWindow): boolean;
  shouldDefer(window: BrowserWindow): boolean;
};

export function watchRendererReload(
  directory: string,
  policy: ReloadPolicy
): () => void {
  const marker = path.join(directory, markerName);
  const pending = new Map<BrowserWindow, string>();
  let timer: NodeJS.Timeout | undefined;
  let generation: string | undefined;
  let closed = false;

  async function readGeneration() {
    try {
      const value = (await readFile(marker, "utf8")).trim();
      if (value && value.length <= 128) return value;
    } catch {
      // The first build or an interrupted publication may leave no marker.
    }
  }

  function admittedUrl(window: BrowserWindow) {
    if (window.isDestroyed() || !policy.admits(window)) return;
    const contents = window.webContents;
    if (
      contents.isDestroyed() ||
      contents.getType() !== "window" ||
      contents.session !== policy.session
    )
      return;
    const frame = contents.mainFrame;
    if (frame.isDestroyed() || frame.detached) return;
    const href = frame.url;
    const url = URL.parse(href);
    if (
      url &&
      isBundledRendererUrl(url) &&
      isBundledRendererRoute(url.pathname)
    )
      return href;
  }

  function reloadPending() {
    for (const [window, href] of pending) {
      if (admittedUrl(window) !== href) {
        pending.delete(window);
        continue;
      }
      const contents = window.webContents;
      if (contents.isLoadingMainFrame() || policy.shouldDefer(window)) continue;
      pending.delete(window);
      try {
        contents.reloadIgnoringCache();
      } catch {
        if (!contents.isDestroyed())
          console.warn("[grida] Desktop renderer reload could not start");
      }
    }
  }

  async function poll(baseline = false) {
    const next = await readGeneration();
    if (closed) return;
    if (next && next !== generation) {
      generation = next;
      if (!baseline) {
        for (const window of BrowserWindow.getAllWindows()) {
          const href = admittedUrl(window);
          if (href) pending.set(window, href);
        }
      }
    }
    reloadPending();
    timer = setTimeout(() => void poll(), pollIntervalMs).unref();
  }

  void poll(true);
  return () => {
    closed = true;
    clearTimeout(timer);
    pending.clear();
  };
}
