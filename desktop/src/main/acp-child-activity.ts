import { randomUUID } from "node:crypto";
import {
  ContentBlock,
  SessionUpdate,
  type UpdateSessionNotification,
  type ToolKind,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { ChildActivity } from "../../../editor/lib/agent-chat/child-activity";
import { AcpReplyText, applyReplyText } from "./acp-reply-text";

const { limits } = ChildActivity;
type Routed = { handled: boolean; child?: ChildActivity };
const consumed = { handled: true };
const pass = { handled: false };
type Event<K extends SessionUpdate["sessionUpdate"]> = Extract<
  SessionUpdate,
  { sessionUpdate: K }
>;

const actions: Record<ToolKind, string> = {
  read: "Read file",
  edit: "Edit file",
  delete: "Delete file",
  move: "Move file",
  search: "Search",
  execute: "Run command",
  think: "Thinking",
  fetch: "Fetch",
  switch_mode: "Switch mode",
  other: "Tool",
};

function identifier(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length <= 512 &&
    !!id.trim() &&
    !/\p{Cc}/u.test(id)
  );
}

function label(text: string | null, limit: number, ...ids: string[]) {
  const line = text
    ?.slice(0, limit * 2)
    .replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ")
    .trim();
  if (
    !line ||
    ids.some((id) => line === id || (id.length >= 8 && line.includes(id)))
  )
    return;
  return ChildActivity.label(
    line.length <= limit ? line : line.slice(0, limit - 1).trimEnd() + "…",
    limit
  );
}

function outcome(
  state: Event<"subagent_update">["state"]
): ChildActivity["status"] {
  if (state?.state === "running" || state?.state === "requires_action")
    return "running";
  if (state?.state !== "idle") return "uncertain";
  switch (state.stopReason) {
    case "end_turn":
      return "completed";
    case "cancelled":
      return "cancelled";
    case "max_tokens":
    case "max_turn_requests":
    case "refusal":
    case "error":
      return "failed";
    default:
      return "uncertain";
  }
}

type Delivery = {
  sender?: string | null;
  recipient?: string | null;
  text: string;
};

function snapshot(content: ContentBlock[] | null) {
  // One extra character records an overrun without retaining the payload.
  const max = limits.text + 1;
  let text = "";
  for (const block of content ?? []) {
    if (ContentBlock.isText(block))
      text += block.text.slice(0, max - text.length);
    if (text.length >= max) break;
  }
  return text;
}

class Child {
  readonly id = randomUUID();
  title?: string;
  description?: string;
  assignment?: string;
  assignmentSource?: Delivery;
  handback = "";
  handbackSource?: Delivery;
  text = "";
  status: ChildActivity["status"] = "uncertain";
  private idle = false;
  dormant = false;
  waiting = false;
  truncated = false;
  private messages = new AcpReplyText(limits.text, 256);
  readonly tools = new Map<string, ChildActivity.Tool>();

  constructor(readonly parent: Child | undefined) {}

  get name() {
    return this.title || this.description || "Subagent";
  }

  beginTurn() {
    this.dormant = this.idle;
    this.assignment = undefined;
    this.messages = new AcpReplyText(limits.text, 256);
    this.assignmentSource = this.handbackSource = undefined;
    this.text = this.handback = "";
    this.tools.clear();
    this.status = "uncertain";
    this.waiting = this.truncated = false;
  }

  report(): Routed {
    // A child can send its answer directly to its parent, mirror an answer
    // already shown, or deliver only a handback. Keep that fallback separate
    // so a later stream does not shift earlier tool positions.
    const text =
      !this.handback || this.text.endsWith(this.handback)
        ? this.text
        : this.text
          ? this.text + "\n\n" + this.handback
          : this.handback;
    return {
      handled: true,
      child: {
        id: this.id,
        name: this.name,
        ...(this.parent && {
          parentId: this.parent.id,
          parentName: this.parent.name,
        }),
        ...(this.assignment && { assignment: this.assignment }),
        ...(this.waiting && { waiting: true }),
        ...((this.truncated || text.length > limits.text) && {
          truncated: true,
        }),
        status: this.status,
        text: text.slice(0, limits.text),
        tools: [...this.tools.values()],
      },
    };
  }

  patch(update: Event<"subagent_update">) {
    this.dormant = false;
    if (update.title !== undefined)
      this.title = label(update.title, limits.name, update.sessionId);
    if (update.description !== undefined)
      this.description = label(
        update.description,
        limits.name,
        update.sessionId
      );
    if (update.state !== undefined) {
      this.idle = update.state?.state === "idle";
      this.status = outcome(update.state);
      this.waiting = update.state?.state === "requires_action";
    }
    return this.report();
  }

  message(update: Event<"agent_message" | "agent_message_chunk">) {
    const { messageId } = update;
    if (!identifier(messageId) || update.content === undefined) return consumed;
    const chunk = update.sessionUpdate === "agent_message_chunk";
    const text = chunk
      ? ContentBlock.isText(update.content)
        ? update.content.text
        : ""
      : snapshot(update.content);
    const event = this.messages.write(messageId, text, chunk);
    if (!event) {
      if (!text || this.truncated) return consumed;
      this.truncated = true;
      return this.report();
    }
    // Earlier reports own their tool positions. Copy only when a patch
    // can move them, never for a normal streamed append.
    if (event.replace) {
      for (const [key, tool] of this.tools) this.tools.set(key, { ...tool });
    }
    const reply = {
      text: this.text,
      tools: event.replace ? [...this.tools.values()] : undefined,
    };
    if (!applyReplyText(reply, event, limits.text)) this.truncated = true;
    this.text = reply.text;
    return this.report();
  }

  tool(update: Event<"tool_call_update">) {
    if (!identifier(update.toolCallId)) return consumed;
    const previous = this.tools.get(update.toolCallId);
    if (!previous && this.tools.size >= limits.tools) {
      if (this.truncated) return consumed;
      this.truncated = true;
      return this.report();
    }
    // Neither the supplied title nor a tool's opaque arguments are a safe
    // summary. A child can use its own tools with unrelated schemas.
    const status = update.status;
    this.tools.set(update.toolCallId, {
      id: previous?.id ?? randomUUID(),
      textOffset: previous?.textOffset ?? this.text.length,
      title:
        update.kind === undefined
          ? (previous?.title ?? "Tool")
          : update.kind && Object.hasOwn(actions, update.kind)
            ? actions[update.kind]
            : "Tool",
      status:
        status === undefined
          ? (previous?.status ?? "running")
          : status === "completed" || status === "failed"
            ? status
            : status === "pending" ||
                status === "in_progress" ||
                status === "paused"
              ? "running"
              : "uncertain",
    });
    return this.report();
  }
}

/** Bound to a single live ACP connection. A child is admitted only by its
 * immediate parent. Child output never enters parent text, tools or cursors. */
export class AcpChildActivity {
  private root?: string;
  private readonly sessions = new Map<string, Child>();
  private readonly deliveries = new Map<string, Delivery>();
  // Claude can also multiplex traffic by tool ID on the root session.
  // These display-only groups cannot authorize requests on another session.
  private readonly delegations = new Map<string, Child>();
  private readonly delegatedCalls = new Map<string, Child>();

  reset() {
    this.sessions.clear();
    this.root = undefined;
    this.beginTurn();
  }

  beginTurn() {
    this.deliveries.clear();
    this.delegations.clear();
    this.delegatedCalls.clear();
    for (const child of this.sessions.values()) child.beginTurn();
  }

  owner(sessionId: string) {
    const child = this.sessions.get(sessionId);
    if (child) return { id: child.id, name: child.name };
  }

  // Long chats can outlive the display budget. Reuse a slot only after its
  // agent reported idle in an earlier turn and no child still depends on it.
  // A retired ID requires a fresh announcement to receive traffic again.
  private reserveChild() {
    if (this.sessions.size + this.delegations.size < limits.children)
      return true;
    const parents = new Set(
      Array.from(this.sessions.values(), (child) => child.parent)
    );
    for (const [id, child] of this.sessions) {
      if (child.dormant && !parents.has(child)) {
        this.sessions.delete(id);
        return true;
      }
    }
    return false;
  }

  route(
    root: string,
    { sessionId, update }: UpdateSessionNotification
  ): Routed {
    if (this.root !== root) {
      this.reset();
      this.root = root;
    }
    const session = this.sessions.get(sessionId);
    if (sessionId !== root && !session) return pass;
    if (SessionUpdate.isCustom(update)) return consumed;
    if (session) session.dormant = false;
    if (update.sessionUpdate === "subagent_update") {
      const id = update.sessionId;
      if (!identifier(id) || id === root) return consumed;
      let child = this.sessions.get(id);
      if (!child) {
        if (!this.reserveChild()) return consumed;
        child = new Child(session);
        this.sessions.set(id, child);
      }
      if (child.parent !== session) return consumed;
      return child.patch(update);
    }

    if (
      update.sessionUpdate === "session_message" ||
      update.sessionUpdate === "session_message_chunk"
    ) {
      return this.message(sessionId, update);
    }

    if (session) return this.content(session, update);

    const meta =
      update._meta &&
      typeof update._meta === "object" &&
      "claudeCode" in update._meta
        ? update._meta.claudeCode
        : undefined;
    const claudeCode = meta && typeof meta === "object" ? meta : undefined;
    const launch =
      claudeCode && "parentToolUseId" in claudeCode
        ? claudeCode.parentToolUseId
        : undefined;
    if (launch != null && !identifier(launch)) return consumed;
    const group =
      typeof launch === "string" ? this.delegation(launch) : undefined;
    if (launch != null && !group) return consumed;
    if (update.sessionUpdate === "tool_call_update") {
      // When the adapter keeps a launch as a tool, its terminal update is
      // also the only completion signal for the multiplexed child.
      const name =
        claudeCode && "toolName" in claudeCode
          ? claudeCode.toolName
          : undefined;
      const id = update.toolCallId;
      if (this.delegations.has(id) || name === "Task" || name === "Agent") {
        const child = this.delegation(id, group);
        if (!child) return consumed;
        if (update.status === "completed" || update.status === "failed")
          child.status = update.status;
        if (update.status === "cancelled") child.status = "cancelled";
        return child.report();
      }
      // Some progress updates omit the parent tag supplied at tool start.
      const caller = group ?? this.delegatedCalls.get(id);
      if (caller) {
        const routed = caller.tool(update);
        if (caller.tools.has(id)) this.delegatedCalls.set(id, caller);
        return routed;
      }
    }
    return group ? this.content(group, update) : pass;
  }

  private delegation(id: string, parent?: Child) {
    if (!identifier(id)) return;
    const existing = this.delegations.get(id);
    if (existing) return existing;
    if (!this.reserveChild()) return;
    const child = new Child(parent ?? this.delegatedCalls.get(id));
    child.status = "running";
    this.delegations.set(id, child);
    return child;
  }

  private content(child: Child, update: SessionUpdate) {
    if (SessionUpdate.isCustom(update)) return consumed;
    switch (update.sessionUpdate) {
      case "agent_message":
      case "agent_message_chunk":
        return child.message(update);
      case "tool_call_update":
        return child.tool(update);
      default:
        return consumed;
    }
  }

  // Session message IDs are local to their enclosing session. A participant
  // can be specified after the content itself, including after several chunks.
  private message(
    sessionId: string,
    update: Event<"session_message" | "session_message_chunk">
  ): Routed {
    if (!identifier(update.messageId)) return consumed;
    const key = JSON.stringify([sessionId, update.messageId]);
    let delivery = this.deliveries.get(key);
    if (!delivery) {
      if (this.deliveries.size >= 4 * limits.children) return consumed;
      delivery = { text: "" };
      this.deliveries.set(key, delivery);
    }
    const max = limits.text + 1;
    if (update.sessionUpdate === "session_message_chunk") {
      if (!ContentBlock.isText(update.content) || delivery.text.length >= max)
        return consumed;
      delivery.text += update.content.text.slice(0, max - delivery.text.length);
    } else {
      const { senderSessionId, recipientSessionId, content } = update;
      if (senderSessionId !== undefined)
        delivery.sender = identifier(senderSessionId) ? senderSessionId : null;
      if (recipientSessionId !== undefined)
        delivery.recipient = identifier(recipientSessionId)
          ? recipientSessionId
          : null;
      if (content !== undefined) delivery.text = snapshot(content);
    }

    const { sender: from, recipient: to, text } = delivery;
    if (!from || !to || from === to || (sessionId !== from && sessionId !== to))
      return consumed;
    const sender = this.sessions.get(from);
    const recipient = this.sessions.get(to);
    if ((from !== this.root && !sender) || (to !== this.root && !recipient))
      return consumed;

    if (recipient && recipient.parent === sender) {
      recipient.dormant = false;
      const assignment = label(text, limits.assignment, from, to);
      if (
        assignment === recipient.assignment ||
        (!assignment && recipient.assignmentSource !== delivery)
      )
        return consumed;
      recipient.assignmentSource = delivery;
      recipient.assignment = assignment;
      return recipient.report();
    }
    if (sender && sender.parent === recipient && sender.handback !== text) {
      sender.dormant = false;
      if (!text && sender.handbackSource !== delivery) return consumed;
      sender.handbackSource = delivery;
      const wasVisible = !sender.text.endsWith(sender.handback);
      sender.handback = text;
      if (wasVisible || !sender.text.endsWith(text)) return sender.report();
    }
    return consumed;
  }
}
