import { describe, expect, it, vi } from "vitest";
import type { NativeChatActivity } from "@grida/desktop-bridge";
import { ResponseCards } from "./response-cards";
import type { turn_activity } from "./turn-activity";

const url = "http://localhost:3000/";

describe("ResponseCards.forReply", () => {
  it.each([
    [url, url],
    [`\`${url}\``, url],
    [`[Open preview](${url})`, url],
    [`http://localhost:3000 and ${url}`, url],
    [
      "The preview is at https://app.localhost:8443/demo.",
      "https://app.localhost:8443/demo",
    ],
    ["http://[::1]:9999/", "http://[::1]:9999/"],
    ["http://127.0.0.1:9999/", "http://127.0.0.1:9999/"],
    ["http://0.0.0.0:9999/", "http://0.0.0.0:9999/"],
  ])("offers a web preview for %s", (text, target) => {
    expect(ResponseCards.forReply({ text })).toEqual([
      {
        kind: "web-preview",
        url: target,
      },
    ]);
  });

  it.each([
    "localhost:3000",
    "http://localhost/",
    "https://localhost:443/",
    "https://example.com:8443/",
    `${url} ${url}demo`,
    `[${url}](${url})`,
    "[http://localhost:3000](http://localhost:3000)",
    `${url}?name=(wide)`,
    "http://name:password@localhost:3000/",
  ])("skips %s", (text) => {
    expect(ResponseCards.forReply({ text })).toEqual([]);
  });

  it("caches results and misses for each immutable reply", () => {
    const parse = vi.spyOn(URL, "parse");
    try {
      const reply = { text: url };
      const miss = { text: "https://example.com:8443/" };
      const cards = ResponseCards.forReply(reply);
      const empty = ResponseCards.forReply(miss);
      expect(parse).toHaveBeenCalledTimes(2);

      expect(ResponseCards.forReply(reply)).toBe(cards);
      expect(ResponseCards.forReply(miss)).toBe(empty);
      expect(parse).toHaveBeenCalledTimes(2);

      const revised = { ...reply, text: `${url}updated` };
      expect(ResponseCards.forReply(revised)).toEqual([
        {
          kind: "web-preview",
          url: `${url}updated`,
        },
      ]);
      expect(parse).toHaveBeenCalledTimes(3);
    } finally {
      parse.mockRestore();
    }
  });
});

it("projects only verified creation receipts from the completed turn, deduplicated by destination", () => {
  const result = {
    cwd: "/film",
    ownerId: "local",
    threadId: "colour",
    created: true,
    status: "accepted",
  };
  const call = (
    output: Record<string, unknown>,
    overrides?: Partial<NativeChatActivity>
  ): NativeChatActivity => ({
    callId: "call",
    title: "create_thread",
    kind: "other",
    outcome: "succeeded",
    input: { title: "Colour pass" },
    output: { text: "", truncated: false, structured: output },
    ...overrides,
  });
  const turn: Extract<turn_activity.Block, { kind: "turn" }> = {
    kind: "turn",
    turnId: "turn",
    requests: [],
    finished: true,
    outcome: "succeeded",
    durationMs: 0,
    work: [
      {
        kind: "activity",
        key: "calls",
        calls: [
          call(result),
          call(result, { callId: "retry" }),
          call(
            {
              ...result,
              cwd: "/other",
              ownerId: "another",
              status: "unconfirmed",
            },
            { outcome: "uncertain" }
          ),
          call(
            { ...result, threadId: "rejected-message", status: "failed" },
            { outcome: "failed" }
          ),
          call({ ...result, threadId: "invalid", ownerId: "" }),
          call({ ...result, threadId: "missing", status: "missing" }),
          call({ ...result, threadId: "prepared", status: "prepared" }),
          call({ ...result, threadId: "flag", created: "true" }),
          call({ ...result, threadId: "in-progress" }, { outcome: "running" }),
          call({ ...result, threadId: "external" }, { source: "external" }),
          ...[
            "send_message_to_thread",
            "read_thread",
            "wait_threads",
            "unarchive_thread",
            "fork_thread",
          ].map((title) => call({ ...result, threadId: title }, { title })),
        ],
      },
    ],
    answers: [
      {
        messageId: "reply",
        role: "assistant",
        text: "[Mention](grida://threads/mentioned)",
      },
    ],
  };
  expect(ResponseCards.createdChats(turn)).toEqual([
    {
      reference: { workspace: "/film", owner: "local", session: "colour" },
      title: "Colour pass",
    },
    {
      reference: { workspace: "/other", owner: "another", session: "colour" },
      title: "Colour pass",
    },
    {
      reference: {
        workspace: "/film",
        owner: "local",
        session: "rejected-message",
      },
      title: "Colour pass",
    },
  ]);
  for (const outcome of [null, "failed", "cancelled", "uncertain"] as const)
    expect(ResponseCards.createdChats({ ...turn, outcome })).toEqual([]);
  expect(ResponseCards.createdChats({ ...turn, work: [] })).toEqual([]);
  expect(ResponseCards.createdChats({ ...turn, answers: [] })).toEqual([]);
});
