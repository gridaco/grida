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
  root = createRoot(host);
  const jump = vi.fn<(key: string) => void>();
  const entries = Array.from({ length: count }, (_, i) => ({
    key: String(i),
    request: `Request ${i}`,
    answer: `Answer ${i}. ${"More text. ".repeat(40)}`,
  }));
  const render = (from = 0) =>
    flushSync(() =>
      root.render(
        <ConversationNavigator
          entries={entries.slice(from)}
          activeKey={entries.at(-1)!.key}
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

it("keeps a bounded track and reaches individual turns even after history is prepended", async () => {
  const { host, jump, render, rail } = await setup(10_000);
  render(2000);
  expect(rail.childElementCount).toBeLessThanOrEqual(24);
  expect(rail.getAttribute("aria-valuemax")).toBe("8000");
  await userEvent.hover(rail, { position: { x: 12, y: 4 } });
  await expect.poll(() => host.textContent).toContain("Request 2000");
  rail.dispatchEvent(new WheelEvent("wheel", { deltaY: 30, bubbles: true }));
  await expect.poll(() => host.textContent).toContain("Request 2001");
  render();
  expect(rail.getAttribute("aria-valuenow")).toBe("2002");
  rail.focus();
  await userEvent.keyboard("{ArrowUp}{Enter}");
  expect(jump.mock.calls).toEqual([["2000"]]);
  await userEvent.keyboard("{Home}{Escape}");
  expect(host.textContent).toBe("");
  await userEvent.keyboard("{End}{Enter}");
  expect(jump.mock.calls).toEqual([["2000"], ["9999"]]);
  host.style.height = "1200px";
  await expect.poll(() => rail.childElementCount).toBe(64);
  expect(rail.getAttribute("aria-valuenow")).toBe("10000");
});
