import type { BrowserWindow } from "electron";

export type FixtureChat = { id: string; marker: string };

// The same destination-row predicate drives fresh opens and mounted switches.
const visibleFixtureMessage = String.raw`(pane, marker) => {
  if (!pane) return false;
  for (const row of pane.querySelectorAll('[role="log"] .is-assistant')) {
    if (!row.textContent.includes(marker) ||
        !row.checkVisibility({ visibilityProperty: true })) continue;
    const rect = row.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 ||
        rect.bottom <= 0 || rect.top >= innerHeight) continue;
    for (let ancestor = row.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor);
      if (/^(auto|scroll|hidden|clip)$/.test(style.overflowY)) {
        const clip = ancestor.getBoundingClientRect();
        if (rect.bottom <= clip.top || rect.top >= clip.bottom) break;
      }
      if (ancestor === pane) return true;
    }
  }
  return false;
}`;

export function measureFirstChatMessage(
  window: BrowserWindow,
  surface: "native-chat-window" | "workspace-workbench",
  marker: string
): Promise<{
  timeOrigin: number;
  firstChatMessage: number;
  firstContentfulPaint: number | null;
}> {
  return window.webContents.executeJavaScript(
    `(${String.raw`
    async (surface, marker, visibleMessage) => {
      const selector = '[data-testid="' + CSS.escape(surface) + '"]';
      const deadline = performance.now() + 20_000;
      while (performance.now() < deadline) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        if (visibleMessage(document.querySelector(selector), marker)) {
          return {
            timeOrigin: performance.timeOrigin,
            firstChatMessage: performance.now(),
            firstContentfulPaint:
              performance.getEntriesByName("first-contentful-paint", "paint")[0]
                ?.startTime ?? null,
          };
        }
      }
      throw new Error("The destination message was never observed");
    }
  `})(${JSON.stringify(surface)},${JSON.stringify(marker)},${visibleFixtureMessage})`
  );
}

/** Invoke the real drawer item and observe only the destination transcript. */
export async function measureChatSwitch(
  window: BrowserWindow,
  source: FixtureChat,
  target: FixtureChat
): Promise<{
  startedAt: number;
  firstChatMessage: number;
  drawerDismissed: number;
  drawerClosing?: number;
  drawerAnimationStart?: number;
  drawerAnimationEnd?: number;
  composerEditable?: number;
}> {
  return window.webContents.executeJavaScript(
    `(${String.raw`
    async (source, target, visibleMessage) => {
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      const pane = document.querySelector('[data-testid="workspace-workbench"]');
      if (!pane) throw new Error("The docked Workbench did not mount");
      if (!visibleMessage(pane, source.marker) || visibleMessage(pane, target.marker))
        throw new Error("The source and destination transcripts are not isolated");
      const open = pane.querySelector('[aria-label="Open chat list"]');
      if (!open || open.disabled) throw new Error("The chat list is unavailable");
      open.click();
      const selector = '[cmdk-item][data-value="' + CSS.escape(target.id) + '"]';
      const prepareDeadline = performance.now() + 5_000;
      let item;
      let drawer;
      while (performance.now() < prepareDeadline) {
        item = document.querySelector(selector);
        drawer = item?.closest('[role="dialog"][data-state="open"]');
        if (drawer && item.getAttribute("aria-disabled") !== "true" &&
            !drawer.getAnimations().some((animation) => animation.playState === "running"))
          break;
        await frame();
      }
      if (!drawer || !item || item.getAttribute("aria-disabled") === "true")
        throw new Error("The chat list did not expose the destination item");
      if (visibleMessage(pane, target.marker))
        throw new Error("The destination transcript was already visible");
      const editable = () => pane.querySelector('[data-composer-editor][contenteditable="true"]')?.checkVisibility();
      let drawerClosing;
      let drawerAnimationStart;
      let drawerAnimationEnd;
      let composerEditable = editable() ? 0 : undefined;
      const started = performance.now();
      const stateChanges = new MutationObserver(() => {
        if (drawer.getAttribute("data-state") === "closed")
          drawerClosing ??= performance.now() - started;
      });
      stateChanges.observe(drawer, { attributes: true, attributeFilter: ["data-state"] });
      const animationStart = (event) => {
        if (event.target === drawer && drawer.getAttribute("data-state") === "closed")
          drawerAnimationStart = performance.now() - started;
      };
      const animationEnd = (event) => {
        if (event.target === drawer && drawer.getAttribute("data-state") === "closed")
          drawerAnimationEnd = performance.now() - started;
      };
      drawer.addEventListener("animationstart", animationStart);
      drawer.addEventListener("animationend", animationEnd);
      item.click();
      try {
        let firstChatMessage;
        let drawerDismissed;
        while (performance.now() - started < 5_000) {
          await frame();
          if (visibleMessage(pane, target.marker) && !visibleMessage(pane, source.marker))
            firstChatMessage ??= performance.now() - started;
          if (composerEditable === undefined && editable())
            composerEditable = performance.now() - started;
          if (!drawer.isConnected) drawerDismissed ??= performance.now() - started;
          if (firstChatMessage !== undefined && drawerDismissed !== undefined)
            return {
              startedAt: performance.timeOrigin + started,
              firstChatMessage, drawerDismissed, drawerClosing, drawerAnimationStart, drawerAnimationEnd, composerEditable,
            };
        }
        throw new Error("The destination message or drawer exit was never observed");
      } finally {
        stateChanges.disconnect();
        drawer.removeEventListener("animationstart", animationStart);
        drawer.removeEventListener("animationend", animationEnd);
      }
    }
  `})(${JSON.stringify(source)},${JSON.stringify(target)},${visibleFixtureMessage})`
  );
}
