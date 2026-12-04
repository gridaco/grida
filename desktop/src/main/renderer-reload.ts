import {
  BrowserWindow,
  type Session,
  type WebContentsDidStartNavigationEventParams,
} from "electron";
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
  const pending = new Map<BrowserWindow, () => void>();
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

  function shellContents(window: BrowserWindow) {
    if (window.isDestroyed()) return;
    const contents = window.webContents;
    if (
      contents.isDestroyed() ||
      contents.getType() !== "window" ||
      contents.session !== policy.session
    )
      return;
    return contents;
  }

  function queue(window: BrowserWindow) {
    pending.get(window)?.();
    const contents = shellContents(window);
    if (!contents) return;
    let navigating = false;
    const startNavigation = ({
      isMainFrame,
      isSameDocument,
    }: WebContentsDidStartNavigationEventParams) => {
      if (isMainFrame && !isSameDocument) navigating = true;
    };
    const commitNavigation = () => {
      // A full navigation that started after publication loaded the new build.
      if (navigating) forget();
    };
    const forget = () => {
      pending.delete(window);
      contents.off("did-start-navigation", startNavigation);
      contents.off("did-navigate", commitNavigation);
      contents.off("destroyed", forget);
    };
    pending.set(window, forget);
    contents.on("did-start-navigation", startNavigation);
    contents.on("did-navigate", commitNavigation);
    contents.once("destroyed", forget);
  }

  function isRendererDocument(contents: BrowserWindow["webContents"]) {
    const frame = contents.mainFrame;
    if (frame.isDestroyed() || frame.detached) return false;
    const url = URL.parse(frame.url);
    return (
      !!url && isBundledRendererUrl(url) && isBundledRendererRoute(url.pathname)
    );
  }

  function reloadPending() {
    for (const [window, forget] of pending) {
      const contents = shellContents(window);
      if (!contents) {
        forget();
        continue;
      }
      if (
        contents.isLoadingMainFrame() ||
        !policy.admits(window) ||
        !isRendererDocument(contents) ||
        policy.shouldDefer(window)
      )
        continue;
      forget();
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
      if (!baseline)
        for (const window of BrowserWindow.getAllWindows()) queue(window);
    }
    reloadPending();
    timer = setTimeout(() => void poll(), pollIntervalMs).unref();
  }

  void poll(true);
  return () => {
    closed = true;
    clearTimeout(timer);
    for (const forget of pending.values()) forget();
  };
}
