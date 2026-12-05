import type { WebContents, WebFrameMain } from "electron";
import { isBundledRendererUrl } from "./bundled-renderer-origin";
import { ChatStartupTiming } from "./chat-startup-timing";

type Sample = {
  timeOrigin: number;
  firstChatMessage: number | null;
  firstContentfulPaint: number | null;
};

/** Chat layout timestamps without collecting the URL or any message content. */
export namespace ChatRendererStartup {
  const measure = String.raw`new Promise((resolve) => {
    let frame = 0;
    const observer = new MutationObserver(schedule);
    const layoutRetry = setInterval(schedule, 100);
    const timeout = setTimeout(() => finish(null), 20_000);
    const selector = '[role="log"] :is(.is-user, .is-assistant)';

    function finish(firstChatMessage) {
      observer.disconnect();
      document.removeEventListener("scroll", schedule, true);
      cancelAnimationFrame(frame);
      clearInterval(layoutRetry);
      clearTimeout(timeout);
      resolve({
        timeOrigin: performance.timeOrigin,
        firstChatMessage,
        firstContentfulPaint:
          performance.getEntriesByName("first-contentful-paint", "paint")[0]
            ?.startTime ?? null
      });
    }

    function schedule() {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        for (const message of document.querySelectorAll(selector)) {
          if (message.checkVisibility({ visibilityProperty: true })) {
            const { top, bottom, width, height } = message.getBoundingClientRect();
            if (width > 0 && height > 0 && bottom > 0 && top < innerHeight) {
              return finish(performance.now());
            }
          }
        }
      });
    }

    observer.observe(document.documentElement, { subtree: true, childList: true });
    document.addEventListener("scroll", schedule, { capture: true, passive: true });
    schedule();
  })`;

  async function probe(frame: WebFrameMain): Promise<Sample> {
    const result = await frame.executeJavaScript(measure);
    if (!result || typeof result !== "object")
      throw new Error("Invalid Chat renderer timing");
    const sample = result as Sample;
    if (
      !Number.isFinite(sample.timeOrigin) ||
      ![sample.firstChatMessage, sample.firstContentfulPaint].every(
        (value) => value === null || (Number.isFinite(value) && value >= 0)
      )
    )
      throw new Error("Invalid Chat renderer timing");
    return sample;
  }

  export function observe(
    contents: WebContents,
    admitted: () => boolean
  ): void {
    let visit: { href: string; startedAt: number } | undefined;
    let inWorkspace = false;
    const workspace = (href: string) => {
      const url = URL.parse(href);
      return url &&
        isBundledRendererUrl(url) &&
        url.pathname === "/desktop/workspace"
        ? url
        : null;
    };
    const begin = (href: string) => ({
      href,
      startedAt: performance.timeOrigin + performance.now(),
    });
    contents.on("did-start-navigation", (event) => {
      if (!event.isMainFrame || event.isSameDocument) return;
      const url = workspace(event.url);
      inWorkspace = url !== null;
      visit = url ? begin(url.href) : undefined;
    });
    contents.on("dom-ready", () => collect(true));
    contents.on("did-navigate-in-page", (_event, href, isMainFrame) => {
      if (!isMainFrame) return;
      const url = workspace(href);
      if (!url) visit = undefined;
      else if (!inWorkspace) {
        visit = begin(url.href);
        collect(false);
      }
      inWorkspace = url !== null;
    });

    function collect(newDocument: boolean) {
      const current = visit;
      const frame = contents.mainFrame;
      if (!current || !frame || frame.url !== current.href || !admitted())
        return;
      if (newDocument) {
        const now = performance.timeOrigin + performance.now();
        ChatStartupTiming.record(
          "renderer-dom-ready",
          now,
          now - current.startedAt
        );
      }
      void probe(frame)
        .then(({ timeOrigin, firstChatMessage, firstContentfulPaint }) => {
          if (
            visit !== current ||
            contents.isDestroyed() ||
            frame !== contents.mainFrame ||
            !admitted()
          )
            return;
          if (newDocument && firstContentfulPaint !== null)
            ChatStartupTiming.record(
              "renderer-first-contentful-paint",
              timeOrigin + firstContentfulPaint,
              firstContentfulPaint
            );
          if (firstChatMessage !== null) {
            const at = timeOrigin + firstChatMessage;
            ChatStartupTiming.record(
              "renderer-first-chat-message",
              at,
              at - (newDocument ? timeOrigin : current.startedAt)
            );
          }
        })
        .catch(() => {
          // This profiling visit may have closed or navigated away.
        });
    }
  }
}
