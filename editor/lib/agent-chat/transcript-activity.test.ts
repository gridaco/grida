import { expect, it } from "vitest";
import { TranscriptActivity as Activity } from "./transcript-activity";

it("preserves order through revisions, grouping and JSON replay", () => {
  const tools: Activity.Tool[] = ["a", "b", "c"].map((id) => ({
    id,
    title: "Read",
    status: "completed",
  }));
  const reply: Activity.Record & {
    id: string;
    role: "assistant";
    tools: Activity.Tool[];
  } = { id: "reply", role: "assistant", text: "First", tools };
  Activity.apply(reply, { kind: "tool", id: "a" });
  Activity.apply(reply, { kind: "tool", id: "b" });
  Activity.apply(reply, {
    kind: "plan",
    id: "p",
    proposal: "Review",
    tasks: [],
  });
  reply.text += "Next";
  Activity.apply(reply, { kind: "tool", id: "c" });
  reply.text += "Done";
  Activity.apply(reply, {
    kind: "plan",
    id: "p",
    proposal: "Revised",
    tasks: [],
  });
  const replay = JSON.parse(JSON.stringify(reply));
  // Saved thought markers must not split a tool group or the final answer.
  replay.timeline.splice(1, 0, { at: 5, item: { kind: "thinking", id: "t1" } });
  replay.timeline.push({ at: 10, item: { kind: "thinking", id: "t2" } });
  expect(Activity.valid(replay)).toBe(true);
  expect(Activity.project(replay)).toMatchObject([
    {
      kind: "message",
      message: { messageId: "reply:0", text: "First", phase: "progress" },
    },
    { kind: "tools", tools: [{ id: "a" }, { id: "b" }] },
    { kind: "activity", item: { proposal: "Revised" } },
    { kind: "message", message: { messageId: "reply:5", text: "Next" } },
    { kind: "tools", tools: [{ id: "c" }] },
    { kind: "message", message: { messageId: "reply", text: "Done" } },
  ]);
  expect(
    Activity.project({
      ...reply,
      timeline: undefined,
      tools: [{ ...tools[0], textOffset: 5 }],
    })
  ).toMatchObject([
    { message: { text: "First" } },
    { kind: "tools" },
    { message: { text: "NextDone" } },
  ]);
});

it("rejects invalid positions, duplicate rows and opaque tool or image data", () => {
  const step = { item: { kind: "thinking", id: "a" } as const, at: 1 };
  for (const timeline of [
    [step, step],
    [{ ...step, at: -1 }],
    [{ ...step, at: 3 }],
    [step, { at: 0, item: { kind: "thinking", id: "b" } }],
    [{ at: 0, item: { ...step.item, rawOutput: "unknown" } }],
    [
      {
        at: 0,
        item: {
          kind: "image",
          id: "i",
          status: "ready",
          source: "attached",
          digest: "../a",
        },
      },
    ],
  ]) {
    expect(Activity.valid({ text: "ok", timeline } as Activity.Record)).toBe(
      false
    );
  }
});

it("keeps earlier links bound to the original result when a name is reused", () => {
  const pathDigest = "c".repeat(64);
  const result = (digest: string): Activity.Record => ({
    text: "",
    timeline: [
      {
        at: 0,
        item: {
          kind: "image",
          id: digest,
          source: "generated",
          status: "ready",
          digest,
          pathDigest,
          mime: "image/png",
        },
      },
    ],
  });
  const first = "a".repeat(64);
  const second = "b".repeat(64);
  const text = { text: "See the preview" };
  const lookup = Activity.imageReferences([
    text,
    result(first),
    text,
    result(second),
    text,
  ]);
  expect(lookup.map((read) => read?.(pathDigest)?.digest)).toEqual([
    undefined,
    first,
    first,
    second,
    second,
  ]);
  expect(lookup[4]?.(first)).toBeUndefined();
});

it("only matches exact local destinations and decodes URL escapes once", () => {
  const path = "/Users/test/Outside folder/100%20.png";
  expect(Activity.imageReference(path, "path")).toBe(path);
  expect(
    Activity.imageReference("file://localhost" + encodeURI(path), "url")
  ).toBe(path);
  for (const value of [
    "file://other/cover.png",
    "//other/cover.png",
    "../cover.png",
    "/x/%2e%2e/cover.png",
    "/x/%5ccover.png",
    "/x/cover.png?v=2",
    "/x/cover.svg",
    "https://example.com/cover.png",
  ])
    expect(Activity.imageReference(value, "url")).toBeUndefined();
});
