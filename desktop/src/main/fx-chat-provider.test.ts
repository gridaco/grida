import type { setTimeout as waitFor } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { FxChatProvider, OPENROUTER_VIDEOS } from "./fx-chat-provider";

const { wait } = vi.hoisted(() => ({ wait: vi.fn<typeof waitFor<void>>() }));
vi.mock("node:timers/promises", async (original) => ({
  ...(await original<typeof import("node:timers/promises")>()),
  setTimeout: wait,
}));
vi.mock("electron", () => ({ app: {} }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  wait.mockReset();
});

it("keeps collecting the original video through a temporary error and more than 80 seconds of generation", async () => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  wait.mockImplementation(async (ms, _, options) => {
    vi.advanceTimersByTime(ms ?? 1);
    options?.signal?.throwIfAborted();
  });
  const started = Date.now();
  const url = OPENROUTER_VIDEOS + "/saved-job";
  const get = vi.fn<Parameters<typeof FxChatProvider.collectVideo>[1]>(
    async (target) => {
      if (target === url + "/content?index=0")
        return new Response(new Uint8Array([1, 2]), {
          headers: { "content-type": "video/mp4" },
        });
      expect(target).toBe(url);
      if (Date.now() === started) return new Response(null, { status: 503 });
      return Response.json({
        id: "saved-job",
        status: Date.now() - started < 95_000 ? "in_progress" : "completed",
        usage: { cost: 0.25 },
      });
    }
  );
  expect(
    await FxChatProvider.collectVideo(
      "saved-job",
      get,
      new AbortController().signal
    )
  ).toMatchObject({
    outcome: "answered",
    costUsd: 0.25,
    files: { video: { kind: "video/mp4" } },
  });
  expect(
    get.mock.calls.filter(([target]) => target.endsWith("/content?index=0"))
  ).toHaveLength(1);
});
