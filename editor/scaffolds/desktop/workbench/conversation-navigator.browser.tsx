import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import "@/app/ui.css";
import { ConversationNavigator } from "./conversation-navigator";

let root: Root;
afterEach(() => {
  flushSync(() => root.unmount());
  document.body.replaceChildren();
});

async function setup(count: number) {
  const host = document.createElement("div");
  Object.assign(host.style, {
    position: "relative",
    width: "320px",
    height: "240px",
  });
  const draft = document.createElement("input");
  document.body.append(host, draft);
  // A previous test can leave the mouse over the newly mounted rail.
  await userEvent.hover(draft);
  root = createRoot(host);
  const jump = vi.fn<(key: string) => void>();
  const entries = Array.from({ length: count }, (_, i) => ({
    key: String(i),
    request: `Request ${i}`,
    answer: `Answer ${i}. ${"More text. ".repeat(40)}`,
  }));
  const render = (from = 0, activeKey = entries.at(-1)!.key) =>
    flushSync(() =>
      root.render(
        <ConversationNavigator
          entries={entries.slice(from)}
          activeKey={activeKey}
          onNavigate={jump}
        />
      )
    );
  render();
  const slider = () => host.querySelector<HTMLElement>('[role="slider"]');
  await expect.poll(slider).not.toBeNull();
  return { host, draft, jump, render, rail: slider()! };
}

it("previews a turn without disturbing the draft or intercepting clicks outside the rail", async () => {
  const { host, draft, jump, rail } = await setup(16);
  expect(rail.clientHeight).toBe(160);
  expect(rail.scrollHeight).toBe(rail.clientHeight);
  expect(getComputedStyle(rail).maskImage).toBe("none");
  draft.focus();
  const position = { x: 12, y: 5 };
  await userEvent.hover(rail, { position });
  await expect.poll(() => host.textContent).toContain("Request 0");
  expect(host.textContent).toContain("Answer 0");
  expect(jump).not.toHaveBeenCalled();
  const card = host.querySelector("p")!.parentElement!.getBoundingClientRect();
  expect(card.top).toBeGreaterThanOrEqual(host.getBoundingClientRect().top);
  expect(card.right).toBeLessThanOrEqual(host.getBoundingClientRect().right);
  expect(document.elementFromPoint(card.x + 10, card.y + 10)).toBe(host);
  await userEvent.click(rail, { position });
  expect(jump.mock.calls).toEqual([["0"]]);
  expect(document.activeElement).toBe(draft);
  await userEvent.hover(rail, { position: { x: 12, y: 155 } });
  await expect.poll(() => host.textContent).toContain("Request 15");
  const bottom = host
    .querySelector("p")!
    .parentElement!.getBoundingClientRect().bottom;
  expect(bottom).toBeLessThanOrEqual(host.getBoundingClientRect().bottom);
});

it("keeps the preview and click aligned when the pane resizes under a stationary pointer", async () => {
  const { host, rail, jump } = await setup(16);
  await userEvent.hover(rail, { position: { x: 12, y: 85 } });
  await expect.element(rail).toHaveAttribute("aria-valuenow", "9");
  const clientY = rail.getBoundingClientRect().top + 85;
  host.style.height = "320px";
  await expect.element(rail).toHaveAttribute("aria-valuenow", "5");
  expect(host.querySelector("p")?.textContent).toBe("Request 4");
  await userEvent.click(rail, {
    position: { x: 12, y: clientY - rail.getBoundingClientRect().top },
  });
  expect(jump.mock.calls).toEqual([["4"]]);
});

it("keeps the last mark in view if the pane shrinks while hovering at the end", async () => {
  const { host, rail } = await setup(120);
  await userEvent.hover(rail, { position: { x: 12, y: 45 } });
  const top = rail.scrollTop;
  const visible = rail.clientHeight;
  host.style.height = "230px";
  await expect.poll(() => rail.clientHeight).toBe(visible - 10);
  expect(rail.scrollTop).toBe(top + 10);
  expect(rail.scrollTop + rail.clientHeight).toBe(rail.scrollHeight);
  expect(host.querySelector("p")?.textContent).toBe("Request 103");
});

it("keeps keyboard previews when the pointer leaves the focused rail", async () => {
  const { draft, rail, jump } = await setup(120);
  await userEvent.hover(rail, { position: { x: 12, y: 45 } });
  rail.focus();
  await userEvent.keyboard("{Home}");
  await expect.element(rail).toHaveAttribute("aria-valuenow", "1");
  await userEvent.hover(draft);
  await userEvent.keyboard("{Enter}");
  expect(jump.mock.calls).toEqual([["0"]]);
});

it("scrolls the rail one mark per request and preserves the preview across prepends", async () => {
  const { host, jump, render, rail } = await setup(10_000);
  render(2000);
  const marks = () => rail.querySelectorAll("span").length;
  expect(marks()).toBe(Math.floor(rail.clientHeight / 10));
  expect(marks()).toBeLessThanOrEqual(24);
  expect(rail.scrollHeight).toBe(80_000);
  expect(getComputedStyle(rail).scrollbarWidth).toBe("none");
  expect(getComputedStyle(rail).overscrollBehaviorY).toBe("contain");
  expect(rail.clientWidth).toBe(rail.offsetWidth);
  expect(rail.scrollTop).toBe(80_000 - rail.clientHeight);
  expect(rail.getAttribute("aria-valuemax")).toBe("8000");
  const position = { x: 12, y: 45 };
  const request = () => host.querySelector("p")?.textContent;
  await userEvent.hover(rail, { position: { ...position } });
  await expect.poll(request).toBe("Request " + (10_000 - marks() + 4));
  rail.scrollTop = 30_000;
  await expect.poll(request).toBe("Request 5004");
  rail.scrollBy(0, -10);
  await expect.poll(request).toBe("Request 5003");
  expect(jump).not.toHaveBeenCalled();
  render();
  expect(rail.getAttribute("aria-valuenow")).toBe("5004");
  expect(rail.scrollTop).toBe(49_990);
  await userEvent.click(rail, { position });
  expect(jump.mock.calls).toEqual([["5003"]]);
  host.style.height = "1200px";
  await expect.poll(marks).toBe(64);
  expect(rail.clientHeight).toBe(640);
  expect(rail.scrollHeight).toBe(100_000);
  expect(rail.querySelectorAll("*").length).toBeLessThanOrEqual(65);
});

it("follows the current request and reveals keyboard previews without navigating", async () => {
  const { host, jump, render, rail } = await setup(10_000);
  render(0, "508");
  expect(rail.scrollTop).toBeLessThan(5080);
  expect(rail.scrollTop + rail.clientHeight).toBeGreaterThan(5090);
  rail.focus();
  await userEvent.keyboard("{Home}");
  expect(rail.scrollTop).toBe(0);
  expect(rail.getAttribute("aria-valuenow")).toBe("1");
  await userEvent.keyboard("{PageDown}{ArrowUp}");
  expect(rail.getAttribute("aria-valuenow")).toBe(
    String(rail.clientHeight / 10)
  );
  expect(rail.scrollTop).toBeGreaterThan(0);
  await userEvent.keyboard("{Escape}");
  expect(host.textContent).toBe("");
  expect(rail.getAttribute("aria-valuenow")).toBe("509");
  expect(rail.scrollTop + rail.clientHeight).toBeGreaterThan(5090);
  expect(jump).not.toHaveBeenCalled();
  await userEvent.keyboard("{End}{Enter}");
  expect(jump.mock.calls).toEqual([["9999"]]);
});

it("fades only edges with more scrollable marks and fits a short pane", async () => {
  const { host, rail } = await setup(120);
  const mask = () => getComputedStyle(rail).maskImage;
  const fade = (edge: "t" | "b") =>
    getComputedStyle(rail).getPropertyValue("--scroll-fade-" + edge);
  expect(mask()).toContain("linear-gradient");
  await expect.poll(() => fade("t") !== fade("b")).toBe(true);
  const bottom = mask();
  const clearBottom = fade("b");
  rail.scrollTop = 400;
  await expect.poll(() => fade("b")).not.toBe(clearBottom);
  const middle = mask();
  expect(middle).not.toBe(bottom);
  const fadedTop = fade("t");
  rail.scrollTop = 0;
  await expect.poll(() => fade("t")).not.toBe(fadedTop);
  expect(fade("b")).not.toBe(clearBottom);
  expect(mask()).not.toBe(middle);
  expect(mask()).not.toBe(bottom);
  host.style.height = "97px";
  await expect.poll(() => rail.clientHeight).toBe(80);
  expect(rail.querySelectorAll("span").length).toBe(8);
  expect(host.scrollHeight).toBe(host.clientHeight);
});
