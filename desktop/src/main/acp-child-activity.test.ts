import { describe, expect, it } from "vitest";
import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2/unstable";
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

  it("admits new children in long chats without evicting parents or current work", () => {
    const { send, start, activity } = fixture();
    const parent = start();
    start(nested, first);
    const finish = (sessionId: string) =>
      send(root, {
        sessionUpdate: "subagent_update",
        sessionId,
        state: { state: "idle", stopReason: "end_turn" },
      });
    finish(first);
    for (let i = 2; i < ChildActivity.limits.children; i++) {
      start(String(i));
      finish(String(i));
    }
    expect(start("over-limit")).toBeUndefined();
    activity.beginTurn();
    const resumed = start("2");
    expect(start("new")).toMatchObject({ status: "running" });
    expect(activity.owner(first)?.id).toBe(parent.id);
    expect(activity.owner(nested)).toBeDefined();
    expect(activity.owner("2")?.id).toBe(resumed.id);
    expect(activity.owner("3")).toBeUndefined();
    expect(send("3", text("stale")).child).toBeUndefined();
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
    for (const [state, status] of [
      [{ state: "idle", stopReason: "cancelled" }, "cancelled"],
      [{ state: "idle", stopReason: "max_tokens" }, "failed"],
      [{ state: "idle", stopReason: "error" }, "failed"],
      [{ state: "idle", stopReason: "end_turn" }, "completed"],
      [{ state: "idle", stopReason: null }, "uncertain"],
    ] as const) {
      expect(
        send(root, { ...update, state: { state: "running" } }).child?.status
      ).toBe("running");
      expect(send(root, { ...update, state }).child?.status).toBe(status);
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
        messageId: "thought",
        content: { type: "text", text: "private-data" },
      })
    ).toEqual({ handled: true });
    send(first, text("One"));
    const toolCallId = "tool-provider-id";
    const tool = send(first, {
      sessionUpdate: "tool_call_update",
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

  it("replaces individual child messages and keeps later tools positioned when one clears", () => {
    const { send, start } = fixture();
    start();
    send(first, text("One"));
    const snapshot = {
      sessionUpdate: "agent_message",
      messageId: "second-provider-id",
    } as const;
    const replace = (value: string) =>
      send(first, {
        ...snapshot,
        content: [{ type: "text", text: value }],
      }).child;
    expect(replace("One")?.text).toBe("One\n\nOne");
    const prior = send(first, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tool",
    }).child!;
    expect(replace("Two!")?.tools[0].textOffset).toBe(9);
    expect(send(first, text("!")).child).toMatchObject({
      text: "One!\n\nTwo!",
      tools: [{ textOffset: 10 }],
    });
    expect(send(first, snapshot)).toEqual({ handled: true });
    expect(send(first, { ...snapshot, content: null }).child).toMatchObject({
      text: "One!",
      tools: [{ textOffset: 4 }],
    });
    expect(prior.tools[0].textOffset).toBe(8);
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
        sessionUpdate: "tool_call_update",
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
      sessionUpdate: "tool_call_update",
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
      sessionUpdate: "tool_call_update",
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
