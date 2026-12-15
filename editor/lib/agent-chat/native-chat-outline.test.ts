import { describe, expect, it, vi } from "vitest";
import { NativeChatOutline } from "./native-chat-outline";
type Reader = Parameters<NativeChatOutline["load"]>[0];

function page(...numbers: number[]) {
  return {
    view: 1,
    older: null,
    entries: numbers.map((n) => ({
      messageId: "q" + n,
      turnId: "t" + n,
      prompt: "Prompt " + n,
      anchor: "anchor" + n,
    })),
  };
}

describe("NativeChatOutline", () => {
  it("keeps steers, work and question replies under their opening request", () => {
    const outline = new NativeChatOutline();
    const entries = outline.entries([
      { messageId: "q", role: "user", text: "Opening", turnId: "a" },
      {
        messageId: "progress",
        role: "assistant",
        phase: "progress",
        text: "Internal progress",
        turnId: "a",
      },
      { messageId: "steer", role: "user", text: "Clarification", turnId: "a" },
      {
        messageId: "answer",
        role: "assistant",
        text: "Finished",
        turnId: "a",
        phase: "answer",
      },
      {
        messageId: "reply",
        role: "user",
        text: "Yes",
        questionReply: { waitId: "w", question: "OK?" },
      },
      {
        messageId: "seed",
        role: "user",
        text: "",
        attachments: [{ name: "Photo.jpg" }],
      },
      { messageId: "inherited", role: "assistant", text: "Image received" },
    ]);
    expect(entries).toMatchObject([
      { key: "q", request: "Opening", answer: "Finished" },
      { key: "seed", request: "Photo.jpg", answer: "Image received" },
    ]);
  });

  it("crosses empty pages, deduplicates the live tail and refreshes only the overlapping page", async () => {
    const outline = new NativeChatOutline();
    const read = vi.fn<Reader>();
    read
      .mockResolvedValueOnce({ ...page(3, 4), older: "b" })
      .mockResolvedValueOnce({ ...page(), older: "a" })
      .mockResolvedValueOnce(page(1, 2))
      .mockResolvedValueOnce({ ...page(4, 5), older: "b" });
    await outline.load(
      read,
      () => true,
      () => {}
    );
    const live = [
      { messageId: "q5", role: "user" as const, text: "Newest", turnId: "t5" },
    ];
    const initial = outline.entries(live);
    expect(initial.map((m) => m.key)).toEqual(["q1", "q2", "q3", "q4", "q5"]);
    expect(
      outline.entries([
        ...live,
        {
          messageId: "progress",
          role: "assistant",
          text: "Streaming",
          phase: "progress",
          turnId: "t5",
        },
      ])
    ).toBe(initial);
    await outline.load(
      read,
      () => true,
      () => {}
    );
    expect(read).toHaveBeenCalledTimes(4);
    expect(outline.entries(live).map((m) => m.anchor)).toEqual([
      "anchor1",
      "anchor2",
      "anchor3",
      "anchor4",
      "anchor5",
    ]);
  });

  it("discards an old response and terminates repeated cursors", async () => {
    const outline = new NativeChatOutline();
    const changed = vi.fn<() => void>();
    const read = vi.fn<Reader>(async () => ({ ...page(1), older: "a" }));
    let current = true;
    const loading = outline.load(read, () => current, changed);
    current = false;
    await loading;
    expect(changed).not.toHaveBeenCalled();
    await outline.load(read, () => true, changed);
    expect(read).toHaveBeenCalledTimes(3);
    expect(outline.entries([])).toHaveLength(1);
  });

  it("orders already loaded older turns before a partially enumerated outline", async () => {
    const outline = new NativeChatOutline();
    await outline.load(
      async (before) => (before ? undefined : { ...page(3, 4), older: "a" }),
      () => true,
      () => {}
    );
    const entries = outline.entries(
      [1, 4, 5].map((n) => ({
        messageId: "q" + n,
        role: "user",
        text: String(n),
      }))
    );
    expect(entries.map((m) => m.key)).toEqual(["q1", "q3", "q4", "q5"]);
  });
});
