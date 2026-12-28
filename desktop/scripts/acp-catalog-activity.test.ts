import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesktopChatCatalog } from "../src/main/native-desktop-chat-catalog";
import { observeGridaActivity } from "./acp-catalog-activity";

const id = "0123456789abcdef";

function fixture() {
  const release = vi.fn<() => void>();
  const observe = vi
    .fn<DesktopChatCatalog["live"]["observe"]>()
    .mockResolvedValue(release);
  const catalog = { live: { observe } } as unknown as DesktopChatCatalog;
  const changed = vi.fn<() => void>();
  return {
    observe,
    changed,
    release,
    start: () => observeGridaActivity(catalog, id, changed),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("refreshes the attached workspace after registration and coalesces activity into data-free signals", async () => {
  const { start, observe, changed, release } = fixture();
  const stop = start();
  expect(observe).toHaveBeenCalledWith(id, expect.any(Function));
  const invalidate = observe.mock.calls[0][1];
  await vi.advanceTimersByTimeAsync(100);
  expect(changed.mock.calls).toEqual([[]]);
  invalidate();
  invalidate();
  await vi.advanceTimersByTimeAsync(100);
  expect(changed.mock.calls).toEqual([[], []]);
  invalidate();
  stop();
  stop();
  invalidate();
  await vi.runAllTimersAsync();
  expect(changed).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledOnce();
});

it("releases late registrations without waking a replacement view", async () => {
  const { start, observe, changed, release } = fixture();
  const pending = Promise.withResolvers<() => void>();
  observe.mockReturnValueOnce(pending.promise);
  const stop = start();
  stop();
  pending.resolve(release);
  observe.mock.calls[0][1]();
  await vi.runAllTimersAsync();
  expect(release).toHaveBeenCalledOnce();
  expect(changed).not.toHaveBeenCalled();
});

it("recovers a starting catalog and cancels further retries on detach", async () => {
  const { start, observe, changed, release } = fixture();
  observe.mockRejectedValueOnce(new Error("Starting"));
  const stop = start();
  await vi.advanceTimersByTimeAsync(600);
  expect(observe).toHaveBeenCalledTimes(2);
  expect(changed).toHaveBeenCalledOnce();
  stop();
  expect(release).toHaveBeenCalledOnce();
  observe.mockRejectedValueOnce(new Error("Restarting"));
  const detach = start();
  await vi.advanceTimersByTimeAsync(1);
  detach();
  await vi.runAllTimersAsync();
  expect(observe).toHaveBeenCalledTimes(3);
  expect(changed).toHaveBeenCalledOnce();
});

it("leaves existing manual reads alone when live observation is unavailable", async () => {
  const { start, observe, changed } = fixture();
  observeGridaActivity(undefined, id, changed)();
  observe.mockResolvedValue(null);
  const stop = start();
  await vi.advanceTimersByTimeAsync(10000);
  stop();
  expect(observe).toHaveBeenCalledOnce();
  expect(changed).not.toHaveBeenCalled();
});
