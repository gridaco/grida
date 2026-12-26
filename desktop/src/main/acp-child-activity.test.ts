import { describe, expect, it } from "vitest";
import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import { ChildActivity } from "../../../editor/lib/agent-chat/child-activity";
import { AcpChildActivity } from "./acp-child-activity";

const root = "root-provider-id";
const first = "child-provider-id";
const nested = "nested-provider-id";

function fixture() {
  const activity = new AcpChildActivity();
  function send(sessionId: string, update: SessionUpdate) {
    const result = activity.route(root, { sessionId, update });
    if (result.child) {
      expect(result.handled).toBe(true);
      expect(ChildActivity.valid(result.child)).toBe(true);
      expect(JSON.stringify(result.child)).not.toMatch(
        /provider-id|private-data/
      );
    }
    return result;
  }
  function start(sessionId = first, parent = root) {
    return send(parent, {
      sessionUpdate: "subagent_update",
      sessionId,
      title: "Reviewer",
      cwd: "/private-data",
      state: { state: "running" },
    }).child!;
  }
  return { activity, send, start };
}

function text(value: string): SessionUpdate {
  return {
    sessionUpdate: "agent_message_chunk",
    messageId: "message-provider-id",
    content: { type: "text", text: value },
  };
}

describe("Per-connection child activity", () => {
  it("admits nested children through their parent and refuses unrelated, cyclic and cross-session updates", () => {
    const { send, start, activity } = fixture();
    expect(send(root, text("answer")).handled).toBe(false);
    expect(start(nested, first)).toBeUndefined();
    expect(activity.owner(nested)).toBeUndefined();
    const parent = start();
    const child = start(nested, first);
    expect(child).toMatchObject({
      parentId: parent.id,
      parentName: parent.name,
    });
    expect(activity.owner(nested)).toEqual({ id: child.id, name: child.name });
    expect(start(nested, root)).toBeUndefined();
    expect(start(first, nested)).toBeUndefined();
    expect(start(root, nested)).toBeUndefined();
    expect(activity.owner(root)).toBeUndefined();
    expect(send(nested, text("child")).child?.text).toBe("child");
    expect(send(first, text("parent")).child?.text).toBe("parent");
    activity.beginTurn();
    expect(send(first, text("second")).child).toMatchObject({
      id: parent.id,
      text: "second",
    });
    activity.route("other root", { sessionId: first, update: text("ignored") });
    expect(activity.owner(first)).toBeUndefined();
    start();
    activity.reset();
    expect(activity.owner(first)).toBeUndefined();
  });

  it("applies partial labels, waiting, clear, resumed work, and explicit terminal outcomes", () => {
    const { send, start } = fixture();
    const id = start().id;
    const update = {
      sessionUpdate: "subagent_update",
      sessionId: first,
    } as const;
    expect(
      send(root, { ...update, state: { state: "requires_action" } }).child
        ?.waiting
    ).toBe(true);
    expect(
      send(root, { ...update, title: null, description: "Read\n  files" }).child
    ).toMatchObject({ id, waiting: true, name: "Read files" });
    expect(
      send(root, { ...update, state: null, title: first, description: null })
        .child
    ).toEqual({
      id,
      status: "uncertain",
      name: "Subagent",
      text: "",
      tools: [],
    });
    for (const [stopReason, status] of [
      ["cancelled", "cancelled"],
      ["max_tokens", "failed"],
      ["error", "failed"],
      ["end_turn", "completed"],
      [null, "uncertain"],
    ] as const) {
      expect(
        send(root, { ...update, state: { state: "running" } }).child?.status
      ).toBe("running");
      expect(
        send(root, { ...update, state: { state: "idle", stopReason } }).child
          ?.status
      ).toBe(status);
    }
  });

  it("keeps a single assignment and answer, ordered tool summaries and no opaque tool data or reasoning", () => {
    const { send, start } = fixture();
    start();
    const message = {
      sessionUpdate: "session_message",
      messageId: "outgoing-provider-id",
      senderSessionId: root,
      recipientSessionId: first,
      content: [{ type: "text" as const, text: "Check the layout" }],
    } as const;
    expect(
      send(root, { ...message, content: [...message.content] }).child
        ?.assignment
    ).toBe("Check the layout");
    expect(
      send(first, {
        ...message,
        content: [...message.content],
        messageId: "incoming-provider-id",
      })
    ).toEqual({ handled: true });
    expect(
      send(first, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "private-data" },
      })
    ).toEqual({ handled: true });
    send(first, text("One"));
    const toolCallId = "tool-provider-id";
    const tool = send(first, {
      sessionUpdate: "tool_call",
      toolCallId,
      title: "private-data",
      kind: "read",
      rawInput: "private-data",
    }).child!;
    send(first, text(" two"));
    const done = send(first, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
      rawOutput: "private-data",
    }).child!;
    expect(tool.tools[0].status).toBe("running");
    expect(done.tools).toEqual([
      {
        id: tool.tools[0].id,
        title: "Read file",
        status: "completed",
        textOffset: 3,
      },
    ]);
    expect(done.text).toBe("One two");
    expect(
      send(root, {
        ...message,
        messageId: "result-provider-id",
        senderSessionId: first,
        recipientSessionId: root,
        content: [{ type: "text", text: "One two" }],
      })
    ).toEqual({ handled: true });
    expect(
      send(root, {
        ...message,
        messageId: "unsafe-provider-id",
        content: [{ type: "text", text: "Bearer private-data" }],
      })
    ).toEqual({ handled: true });
    for (const bad of [
      { ...done, sessionId: first },
      { ...done, id: first },
      { ...done, waiting: true, status: "completed" },
      { ...done, tools: [{ ...done.tools[0], rawInput: "unsafe" }] },
      { ...done, tools: [{ ...done.tools[0], textOffset: 99 }] },
      { ...done, tools: [...done.tools, ...done.tools] },
    ])
      expect(ChildActivity.valid(bad)).toBe(false);
  });

  it("joins chunked session messages even when sender information arrives late", () => {
    const { send, start } = fixture();
    start();
    const messageId = "shared-provider-id";
    const chunk = (value: string): SessionUpdate => ({
      sessionUpdate: "session_message_chunk",
      messageId,
      content: { type: "text", text: value },
    });
    expect(send(root, chunk("Check "))).toEqual({ handled: true });
    const assignment = {
      sessionUpdate: "session_message",
      messageId,
      senderSessionId: root,
      recipientSessionId: first,
    } as const;
    expect(send(root, assignment).child?.assignment).toBe("Check");
    expect(send(root, chunk("the layout")).child?.assignment).toBe(
      "Check the layout"
    );
    expect(
      send(root, { ...assignment, content: null }).child
    ).not.toHaveProperty("assignment");
    const reply = {
      ...assignment,
      senderSessionId: first,
      recipientSessionId: root,
    };
    send(first, reply);
    expect(send(first, chunk("Looks ")).child?.text).toBe("Looks ");
    expect(send(first, chunk("fine")).child?.text).toBe("Looks fine");
    expect(send(first, { ...reply, content: [] }).child?.text).toBe("");
    send(first, chunk("Looks fine"));
    expect(send(first, text("Looks fine")).child?.text).toBe("Looks fine");
    expect(
      send(root, {
        ...assignment,
        senderSessionId: "unknown",
        recipientSessionId: root,
      })
    ).toEqual({ handled: true });
  });

  it("bounds text and tools without losing final status", () => {
    const { send, start } = fixture();
    start();
    const { text: max, tools } = ChildActivity.limits;
    const body = send(first, text("a".repeat(max + 1))).child!;
    expect(body.truncated).toBe(true);
    expect(body.text).toHaveLength(max);
    expect(send(first, text("extra"))).toEqual({ handled: true });
    for (let i = 0; i <= tools; i++)
      send(first, {
        sessionUpdate: "tool_call",
        toolCallId: String(i),
        title: "private-data",
      });
    const end = send(root, {
      sessionUpdate: "subagent_update",
      sessionId: first,
      state: { state: "idle", stopReason: "end_turn" },
    }).child!;
    expect(end.status).toBe("completed");
    expect(end.tools).toHaveLength(tools);
  });

  it("isolates Claude's parent-tagged chunks and tool updates even when later progress omits the tag", () => {
    const { send, activity } = fixture();
    const launch = "launch-provider-id";
    const _meta = { claudeCode: { parentToolUseId: launch } };
    const child = send(root, {
      sessionUpdate: "tool_call",
      toolCallId: launch,
      title: "private-data",
      _meta: { claudeCode: { toolName: "Agent" } },
    }).child!;
    expect(send(root, { ...text("Only child"), _meta }).child).toMatchObject({
      id: child.id,
      text: "Only child",
    });
    const toolCallId = "command-provider-id";
    send(root, {
      sessionUpdate: "tool_call",
      toolCallId,
      title: "private-data",
      kind: "execute",
      _meta,
    });
    const progress = send(root, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "failed",
    }).child!;
    expect(progress.tools[0]).toMatchObject({
      title: "Run command",
      status: "failed",
    });
    expect(
      send(root, {
        sessionUpdate: "tool_call_update",
        toolCallId: launch,
        status: "completed",
      }).child?.status
    ).toBe("completed");
    expect(activity.owner(launch)).toBeUndefined();
    expect(send(root, text("main"))).toEqual({ handled: false });
  });
});
