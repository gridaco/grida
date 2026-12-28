import { describe, it, expect } from "vitest";
import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { AcpTurnEvents, type TurnEvent } from "./acp-turn-events";
import { AcpToolReport } from "./acp-tool-report";
import { TranscriptActivity as Activity } from "../../../editor/lib/agent-chat/transcript-activity";

function harness() {
  const turn = new AcpTurnEvents();
  const events: TurnEvent[] = [];
  const reply: Activity.Record = { text: "" };
  function receive(update: SessionUpdate) {
    return turn.consume(update, "/studio", (event) => {
      events.push(event);
      if (event.type === "activity") Activity.apply(reply, event.item);
    });
  }
  return { events, reply, receive, turn };
}

describe("display facts for a single live turn", () => {
  it("links terminal output to its own tool and checks the whole stream only after exit", () => {
    const { turn, receive, events } = harness();
    const terminalId = "terminal";
    const toolCallId = "tool";
    const snapshot = { sessionUpdate: "terminal_update", terminalId } as const;
    const data = (value: string) => Buffer.from(value).toString("base64");
    const chunk = (value: string) =>
      receive({
        sessionUpdate: "terminal_output_chunk",
        terminalId,
        data: data(value),
      });
    const exitStatus = { exitCode: 0 };
    expect(
      turn.terminal({ toolCallId, content: [{ type: "terminal", terminalId }] })
    ).toBeUndefined();
    chunk("safe");
    expect(turn.terminal({ toolCallId })).toBeUndefined();
    receive({
      ...snapshot,
      output: { data: data("complete\r\n") },
      exitStatus,
    });
    expect(turn.terminal({ toolCallId: "other" })).toBeUndefined();
    expect(turn.terminal({ toolCallId })).toEqual({
      output: "complete\n",
      exitCode: 0,
    });
    turn.reset();
    expect(turn.terminal({ toolCallId })).toBeUndefined();
    chunk("pass");
    chunk("word");
    receive({ ...snapshot, exitStatus });
    const update = {
      sessionUpdate: "tool_call_update" as const,
      kind: "execute",
      toolCallId,
      rawInput: { command: "check" },
    };
    const terminal = turn.terminal({
      toolCallId,
      content: [{ type: "terminal", terminalId }],
    });
    expect(terminal).toEqual({ exitCode: 0, output: undefined });
    expect(AcpToolReport.read("/studio", update, undefined, terminal)).toEqual({
      kind: "command",
      command: "check",
      exitCode: 0,
    });
    expect(events).toEqual([]);
  });
  it("revises and removes plans at a stable boundary without exposing source IDs", () => {
    const { receive, reply } = harness();
    const planId = "provider-secret";
    const entry = {
      content: "Check frames",
      priority: "high",
      status: "in_progress",
    } as const;
    receive({
      sessionUpdate: "plan_update",
      plan: { type: "items", planId, entries: [entry] },
    });
    reply.text += "Checking…";
    receive({
      sessionUpdate: "notice",
      title: "Space low",
      description: "Keep an eye on storage",
      severity: "warning",
    });
    receive({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId,
        entries: [{ ...entry, status: "completed" }],
      },
    });
    expect(reply.timeline).toMatchObject([
      { at: 0, item: { kind: "plan", tasks: [{ status: "completed" }] } },
      { at: 9, item: { warning: true } },
    ]);
    receive({ sessionUpdate: "plan_removed", planId });
    expect(reply.timeline).toHaveLength(1);
    receive({
      sessionUpdate: "plan_update",
      plan: {
        type: "markdown",
        content: "Proposed change",
        path: "/private/plan",
        planId,
      },
    });
    expect(reply.timeline?.at(-1)?.item).toMatchObject({
      proposal: "Proposed change",
    });
    expect(JSON.stringify(reply)).not.toMatch(/provider-secret|private/);
    expect(Activity.valid(reply)).toBe(true);
  });
  it("retains neither private reasoning nor compaction content", () => {
    const { receive, reply, events } = harness();
    const secret = { type: "text", text: "private text" } as const;
    for (let i = 0; i < 9; i++)
      receive({
        sessionUpdate: "agent_thought_chunk",
        messageId: "thought",
        content: secret,
      });
    expect(events).toEqual([]);
    const compactionId = "private compact";
    receive({
      sessionUpdate: "compaction_update",
      compactionId,
      status: "in_progress",
    });
    receive({
      sessionUpdate: "compaction_update",
      compactionId,
      status: "completed",
      summary: [secret],
    });
    expect(reply.timeline).toMatchObject([
      { item: { kind: "compaction", status: "completed" } },
    ]);
    expect(JSON.stringify(events)).not.toContain("private");
  });
  it("adds per-call counts, ignores bad reports and starts each turn at zero", () => {
    const { turn, events, receive } = harness();
    const usage = {
      totalTokens: 12,
      inputTokens: 10,
      outputTokens: 2,
      cachedReadTokens: 5,
    };
    receive({ sessionUpdate: "token_usage", usage });
    receive({ sessionUpdate: "token_usage", usage });
    receive({ sessionUpdate: "token_usage", usage: { totalTokens: -3 } });
    expect(events.at(-1)).toEqual({
      type: "tokens",
      usage: { total: 24, input: 20, output: 4, cached: 10 },
    });
    turn.reset();
    receive({ sessionUpdate: "token_usage", usage: { totalTokens: 3 } });
    expect(events.at(-1)).toEqual({ type: "tokens", usage: { total: 3 } });
  });
  it("extracts images without consuming text in a complete message", () => {
    const { receive, events } = harness();
    const image = {
      type: "image",
      mimeType: "image/png",
      data: "test",
    } as const;
    expect(
      receive({
        sessionUpdate: "agent_message",
        messageId: "message",
        content: [{ type: "text", text: "Preview" }, image],
      })
    ).toBe(false);
    expect(
      receive({
        sessionUpdate: "agent_message_chunk",
        messageId: "message",
        content: image,
      })
    ).toBe(true);
    expect(events).toMatchObject([
      { type: "picture", item: { source: "attached" }, data: "test" },
      { type: "picture", item: { source: "attached" }, data: "test" },
    ]);
  });
  it("keeps generated images separate from messages and ignores private or remote file references", () => {
    const { events, receive } = harness();
    const toolCallId = "private id";
    expect(
      receive({
        sessionUpdate: "tool_call_update",
        toolCallId,
        title: "Image generation",
        status: "in_progress",
      })
    ).toBe(true);
    receive({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
      content: [
        {
          type: "content",
          content: { type: "image", mimeType: "image/png", data: "test" },
        },
      ],
      rawOutput: {
        savedPath: "/studio/frames/result.png",
        result: "private payload",
      },
    });
    expect(events).toMatchObject([
      { type: "activity", item: { status: "running" } },
      { type: "picture", item: { path: "frames/result.png" }, data: "test" },
    ]);
    expect("item" in events[0] && events[0].item.id).toEqual(
      "item" in events[1] && events[1].item.id
    );
    for (const savedPath of [
      "https://private.example/image.png",
      "file:///private.png",
      "../private.png",
      "/private/s.png",
      "/studio/.private/a.png",
    ]) {
      receive({
        sessionUpdate: "tool_call_update",
        toolCallId: savedPath,
        title: "Image generation",
        status: "completed",
        rawOutput: { savedPath },
      });
      expect(events.at(-1)).toMatchObject({
        type: "activity",
        item: { status: "unavailable" },
      });
    }
    expect(JSON.stringify(events)).not.toContain("private");
  });
  it("associates external names only with the inline image without persisting the path", () => {
    const { events, receive } = harness();
    const path = "/Users/test/Outside folder/test.png";
    const uri = "file://" + encodeURI(path);
    for (const savedPath of [path, undefined]) {
      receive({
        sessionUpdate: "tool_call_update",
        toolCallId: savedPath ? "generated" : "viewed",
        title: "Image generation",
        status: "completed",
        content: [
          {
            type: "content",
            content: {
              type: "image",
              data: "test",
              mimeType: "image/png",
              uri,
            },
          },
        ],
        rawOutput: { savedPath },
      });
      expect(events.at(-1)).toMatchObject({
        type: "picture",
        pathDigest:
          "6ba6ce5234be193841bde193616d9807602acec746e18d0a2961a47097f7587f",
      });
    }
    expect(JSON.stringify(events)).not.toContain("Outside");
  });
  it("keeps an image failure terminal across metadata patches and honors withdrawn paths", () => {
    const { events, receive } = harness();
    const update = {
      sessionUpdate: "tool_call_update",
      toolCallId: "image",
    } as const;
    receive({
      ...update,
      title: "Image generation",
      status: "failed",
      rawOutput: { savedPath: "/studio/result.png" },
    });
    receive({ ...update, _meta: { extra: true } });
    expect(events.at(-1)).toMatchObject({
      type: "activity",
      item: { status: "failed", path: "result.png" },
    });
    receive({ ...update, rawOutput: null });
    expect(events.at(-1)).toMatchObject({
      type: "activity",
      item: { status: "failed" },
    });
    expect(events.at(-1)).not.toHaveProperty("item.path");
  });
});
