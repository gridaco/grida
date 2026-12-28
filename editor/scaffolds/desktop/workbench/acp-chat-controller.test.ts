import { expect, it, vi } from "vitest";
import type { AcpBridge, AcpView } from "@/lib/agent-chat/acp-contract";
import { AcpChatController } from "./acp-chat-controller";

function setup() {
  const chat: AcpView = {
    workspace: "/project",
    agent: "codex",
    chatId: "first",
    chats: [],
    agents: [{ agent: "codex", available: true }],
    draft: "Initial",
    status: "idle",
    messages: [],
    permissions: [],
  };
  const read = Promise.withResolvers<AcpView>();
  let publish!: (view: AcpView) => void;
  const dispatch = vi.fn<AcpBridge["dispatch"]>(async () => {});
  const controller = new AcpChatController({
    read: () => read.promise,
    subscribe: (listener) => {
      publish = listener;
      return () => {};
    },
    dispatch,
  });
  const disconnect = controller.connect();
  return { controller, chat, dispatch, read, publish, disconnect };
}

it("sends a passive receipt only for this pane's current unread revision", async () => {
  const { controller, chat, publish, dispatch, disconnect } = setup();
  const readState = { unread: true, replyId: "reply", revision: 5 };
  publish({ ...chat, readState });
  await controller.acknowledgeReply("second", "reply", 5);
  await controller.acknowledgeReply("first", "reply", 3);
  await controller.acknowledgeReply("first", "older", 5);
  expect(dispatch).not.toHaveBeenCalled();
  dispatch.mockRejectedValueOnce(new Error("Frame gone"));
  await controller.acknowledgeReply("first", "reply", 5);
  expect(controller.read().pending).toBeUndefined();
  expect(controller.read().error).toBeUndefined();
  disconnect();
  await controller.acknowledgeReply("first", "reply", 5);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "acknowledge",
    chatId: "first",
    replyId: "reply",
    revision: 5,
  });
});

it("can start a voice submission but cannot dispatch an empty draft", async () => {
  const { controller, chat, dispatch, publish } = setup();
  publish({ ...chat, draft: "" });
  expect(AcpChatController.canSubmit(controller.read())).toBe(true);
  expect(AcpChatController.canSend(controller.read())).toBe(false);
  await controller.dispatch({ type: "send", chatId: chat.chatId, text: "" });
  expect(dispatch).not.toHaveBeenCalled();
});

it("coalesces passive discovery without blocking Send or surfacing a late window error", async () => {
  const { controller, chat, dispatch, publish, disconnect } = setup();
  publish(chat);
  const flight = Promise.withResolvers<void>();
  dispatch.mockReturnValueOnce(flight.promise);
  const checking = controller.dispatch({ type: "refresh" });
  await controller.dispatch({ type: "refresh" });
  expect(dispatch).toHaveBeenCalledOnce();
  expect(AcpChatController.canSend(controller.read())).toBe(true);
  await controller.dispatch({
    type: "send",
    chatId: chat.chatId,
    text: chat.draft,
  });
  publish({ ...chat, status: "running" });
  flight.reject(new Error("Chat is moving"));
  await checking;
  await controller.dispatch({ type: "refresh" });
  disconnect();
  await controller.dispatch({ type: "refresh" });
  expect(dispatch.mock.calls.map(([action]) => action.type)).toEqual([
    "refresh",
    "send",
  ]);
  expect(controller.read().error).toBeUndefined();
});

it("keeps a newer chat when the initial read resolves late and ignores detached updates", async () => {
  const { controller, chat, read, publish, disconnect } = setup();
  publish({ ...chat, chatId: "next" });
  read.resolve(chat);
  await read.promise;
  disconnect();
  publish(chat);
  expect(controller.read().view?.chatId).toBe("next");
});

it("reconnects to Main's current draft without inheriting a pending action", async () => {
  const { controller, chat, read, dispatch, publish, disconnect } = setup();
  publish(chat);
  await controller.dispatch({
    type: "draft",
    chatId: chat.chatId,
    text: "Old",
  });
  const receipt = Promise.withResolvers<void>();
  dispatch.mockReturnValueOnce(receipt.promise);
  const opening = controller.dispatch({ type: "open", id: "other" });
  disconnect();
  const detach = controller.connect();
  const current = { ...chat, draft: "Edited in another window" };
  read.resolve(current);
  await read.promise;
  receipt.reject(new Error("Window moved"));
  await opening;
  expect(controller.read().view).toEqual(current);
  expect(AcpChatController.canSend(controller.read())).toBe(true);
  detach();
});

it("restores a live subscription after the initial read failed and scopes lost receipts to the original chat", async () => {
  const { controller, chat, read, publish, dispatch } = setup();
  read.reject(new Error("Window was changing"));
  await expect.poll(() => controller.read().error).toContain("read");
  publish({ ...chat, status: "running" });
  expect(controller.read().error).toBeUndefined();
  const response = Promise.withResolvers<void>();
  dispatch.mockReturnValueOnce(response.promise);
  const stopping = controller.dispatch({ type: "stop", chatId: chat.chatId });
  publish({ ...chat, chatId: "next", status: "running" });
  response.reject(new Error("Receipt lost"));
  await stopping;
  expect(controller.read().error).toBeUndefined();
  expect(controller.read().pending).toBeUndefined();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "stop",
    chatId: chat.chatId,
  });
});

it("preserves typing over a delayed stream update, then restores the opened chat’s own draft", async () => {
  const { controller, chat, publish, dispatch } = setup();
  publish({ ...chat, status: "running" });
  await controller.dispatch({
    type: "draft",
    chatId: "first",
    text: "Follow-up",
  });
  publish({ ...chat, status: "running", draft: "" });
  expect(controller.read().view?.draft).toBe("Follow-up");
  await controller.dispatch({
    type: "send",
    chatId: "first",
    text: "Follow-up",
  });
  await controller.dispatch({ type: "open", id: "next" });
  await controller.dispatch({ type: "model", chatId: "first", id: "another" });
  await controller.dispatch({ type: "stop", chatId: chat.chatId });
  expect(dispatch.mock.calls.map(([action]) => action.type)).toEqual([
    "draft",
    "open",
    "stop",
  ]);
  publish({ ...chat, chatId: "next", draft: "Second" });
  expect(controller.read().view?.draft).toBe("Second");
});

it("shows one outgoing message immediately and reconciles the host’s receipt", async () => {
  const { controller, chat, publish, dispatch } = setup();
  publish(chat);
  const input = {
    type: "send",
    chatId: chat.chatId,
    text: chat.draft,
  } as const;
  await controller.dispatch({ ...input, text: "Earlier" });
  await controller.dispatch({ ...input, chatId: "other" });
  const sending = controller.dispatch(input);
  expect(controller.read().view).toMatchObject({
    status: "connecting",
    draft: "",
    messages: [],
    outgoing: [{ text: chat.draft, status: "sending" }],
  });
  publish(chat);
  expect(controller.read().view?.draft).toBe("");
  await controller.dispatch(input);
  await sending;
  expect(dispatch).toHaveBeenCalledTimes(1);
  publish({
    ...chat,
    status: "connecting",
    draft: "",
    outgoing: [{ id: "host", text: chat.draft, status: "sending" }],
  });
  expect(controller.read().view?.outgoing?.map((row) => row.id)).toEqual([
    "host",
  ]);
  expect(AcpChatController.locksDraft(controller.read())).toBe(false);
  publish({ ...chat, error: "Sign in first." });
  expect(controller.read().view?.draft).toBe(chat.draft);
  await controller.dispatch(input);
  publish({ ...chat, status: "running", draft: "" });
  expect(controller.read().view?.draft).toBe("");
  publish({ ...chat, status: "uncertain" });
  await controller.dispatch(input);
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it("shows a recovered prompt after the next draft was cleared and edits it in place", async () => {
  const { controller, chat, publish, dispatch } = setup();
  publish({ ...chat, status: "running", draft: "" });
  const input = { type: "draft", chatId: chat.chatId } as const;
  await controller.dispatch({ ...input, text: "next" });
  await controller.dispatch({ ...input, text: "" });
  publish({ ...chat, restoredDraftId: "original" });
  expect(controller.read().view?.draft).toBe(chat.draft);
  await controller.dispatch({ ...input, text: "corrected" });
  expect(dispatch).toHaveBeenLastCalledWith({
    ...input,
    text: "corrected",
    restoredDraftId: "original",
  });
});

it("rolls back a lost Send only before a host publication", async () => {
  const { controller, chat, publish, dispatch } = setup();
  publish(chat);
  const input = {
    type: "send",
    chatId: chat.chatId,
    text: chat.draft,
  } as const;
  dispatch.mockRejectedValueOnce(new Error("Bridge unavailable"));
  await controller.dispatch(input);
  expect(controller.read().view).toEqual(chat);
  expect(controller.read().error).toContain("confirm");
  publish({ ...chat, chatId: "other" });
  publish(chat);
  const receipt = Promise.withResolvers<void>();
  dispatch.mockReturnValueOnce(receipt.promise);
  const pending = controller.dispatch(input);
  publish({
    ...chat,
    status: "connecting",
    draft: "",
    outgoing: [{ id: "host", text: chat.draft, status: "sending" }],
  });
  expect(AcpChatController.canStopPending(controller.read().pending)).toBe(
    true
  );
  await controller.dispatch({
    type: "draft",
    chatId: chat.chatId,
    text: "Next",
  });
  publish({ ...chat, status: "running", draft: "" });
  receipt.reject(new Error("Lost receipt"));
  await pending;
  expect(controller.read().view?.draft).toBe("Next");
  expect(controller.read().error).toBeUndefined();
});

it("answers only a current permission with an offered option and never replays a lost reply", async () => {
  const { controller, chat, publish, dispatch } = setup();
  publish({
    ...chat,
    status: "running",
    permissions: [
      {
        id: "review",
        title: "Read file",
        options: [{ id: "deny", kind: "reject_once", label: "Deny" }],
      },
    ],
  });
  const answer = {
    type: "answer",
    chatId: chat.chatId,
    id: "review",
    option: "deny",
  } as const;
  await controller.dispatch({ ...answer, id: "old" });
  await controller.dispatch({ ...answer, option: "other" });
  await controller.dispatch({ ...answer, chatId: "old" });
  dispatch.mockRejectedValueOnce(new Error("Lost reply"));
  await controller.dispatch(answer);
  expect(controller.read().error).toContain("confirm");
  publish(chat);
  await controller.dispatch(answer);
  expect(dispatch.mock.calls).toEqual([[answer]]);
});

it.each(["connecting", "running", "stopping"] as const)(
  "can leave a %s chat without stopping or mutating that turn",
  async (status) => {
    const { chat, controller, publish, dispatch } = setup();
    const running = {
      id: "first",
      agent: chat.agent,
      title: "First",
      running: true,
    };
    const inactive = { id: "other", agent: chat.agent, title: "Second" };
    const unresolved = { ...inactive, id: "uncertain", uncertain: true };
    const chats = [running, inactive, unresolved];
    publish({ ...chat, chats, status });
    await controller.dispatch({ type: "stop", chatId: "other" });
    await controller.dispatch({ type: "archive", id: "first" });
    await controller.dispatch({ type: "open", id: "other" });
    publish({ ...chat, chats, chatId: "other" });
    await controller.dispatch({ type: "delete", id: "first" });
    await controller.dispatch({ type: "archive", id: "uncertain" });
    await controller.dispatch({ type: "open", id: "first" });
    publish({ ...chat, chats, status });
    await controller.dispatch({ type: "new", agent: "claude" });
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "open", id: "other" },
      { type: "open", id: "first" },
      { type: "new", agent: "claude" },
    ]);
  }
);

it("protects unsaved edits to queued messages when leaving a running chat", async () => {
  const { chat, controller, publish, dispatch } = setup();
  publish({
    ...chat,
    status: "running",
    queue: {
      revision: "a",
      held: false,
      items: [{ id: "q", text: "Later" }],
      editing: { id: "q", text: "⭐".repeat(22000) },
    },
  });
  expect(AcpChatController.canNavigate(controller.read())).toBe(false);
  await controller.dispatch({ type: "new", agent: "claude" });
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps oversized UTF-8 drafts editable and never sends or silently truncates them", async () => {
  const { controller, chat, dispatch, publish, disconnect, read } = setup();
  publish(chat);
  const text = "⭐".repeat(22000);
  await controller.dispatch({ type: "draft", chatId: chat.chatId, text });
  await controller.dispatch({ type: "send", chatId: chat.chatId, text });
  disconnect();
  const detach = controller.connect();
  read.resolve(chat);
  await read.promise;
  expect(controller.read().view?.draft).toBe(text);
  expect(dispatch).not.toHaveBeenCalled();
  await controller.dispatch({
    type: "draft",
    chatId: chat.chatId,
    text: "Shorter",
  });
  expect(AcpChatController.canSend(controller.read())).toBe(true);
  detach();
});

it("keeps typing local while loading controls and blocks Send until the picker is ready", async () => {
  const { chat, controller, publish, dispatch } = setup();
  publish(chat);
  await controller.dispatch({ type: "prepare", chatId: "wrong" });
  await controller.dispatch({ type: "prepare", chatId: chat.chatId });
  publish({ ...chat, preparing: true });
  await controller.dispatch({
    type: "draft",
    chatId: chat.chatId,
    text: "new draft",
  });
  expect(AcpChatController.canSend(controller.read())).toBe(false);
  await controller.dispatch({
    type: "send",
    chatId: chat.chatId,
    text: "new draft",
  });
  await controller.dispatch({ type: "stop", chatId: chat.chatId });
  expect(dispatch.mock.calls.map(([a]) => a.type)).toEqual([
    "prepare",
    "draft",
    "stop",
  ]);
});
it("limits new message settings to the selected chat's offered choices and editable draft", async () => {
  const { controller, chat, dispatch, publish, disconnect } = setup();
  const current = {
    ...chat,
    mode: {
      selected: "agent",
      options: [
        { id: "agent", name: "Auto" },
        { id: "workspace-write", name: "Ask" },
      ],
    },
  };
  const change = {
    type: "mode",
    agent: "codex",
    chatId: chat.chatId,
    id: "workspace-write",
  } as const;
  publish(current);
  await controller.dispatch({ ...change, agent: "claude" });
  await controller.dispatch({ ...change, id: "removed" });
  await controller.dispatch({ ...change, chatId: "other" });
  const queue = {
    revision: "r1",
    items: [{ id: "one", text: "First" }],
    held: true,
  };
  for (const status of [
    "connecting",
    "running",
    "stopping",
    "uncertain",
  ] as const) {
    publish({ ...current, status });
    await controller.dispatch(change);
  }
  publish({ ...current, queue: { ...queue, editing: queue.items[0] } });
  await controller.dispatch(change);
  publish({
    ...current,
    status: "running",
    turnId: "turn",
    queue: { ...queue, steeringId: "one" },
  });
  await controller.dispatch(change);
  publish({
    ...current,
    chats: [
      { id: chat.chatId, title: "Saved", agent: "codex", archived: true },
    ],
  });
  await controller.dispatch(change);
  await controller.dispatch({ type: "prepare", chatId: chat.chatId });
  expect(dispatch).not.toHaveBeenCalled();
  for (const status of ["idle", "running"] as const) {
    publish({
      ...current,
      status,
      turnId: status === "running" ? "turn" : undefined,
      queue,
    });
    await controller.dispatch(change);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(change);
    dispatch.mockClear();
  }
  disconnect();
});

it("serializes a drag, applies its last position and blocks sends in between", async () => {
  const { chat, controller, publish, dispatch } = setup();
  const options = ["low", "high", "max"].map((id) => ({ id, name: id }));
  const move = (id: string) =>
    controller.dispatch({ type: "effort", chatId: chat.chatId, id });
  const reply = (selected: string) =>
    publish({ ...chat, effort: { selected, options } });
  reply("low");
  const gate = Promise.withResolvers<void>();
  dispatch.mockReturnValueOnce(gate.promise);
  await move("invalid");
  const change = move("high");
  await move("max");
  await move("low");
  await controller.dispatch({
    type: "send",
    chatId: chat.chatId,
    text: chat.draft,
  });
  expect(dispatch).toHaveBeenCalledTimes(1);
  reply("high");
  gate.resolve();
  await change;
  expect(dispatch.mock.calls.map(([a]) => a)).toEqual([
    { type: "effort", chatId: "first", id: "high" },
    { type: "effort", chatId: "first", id: "low" },
  ]);
});

it("lets Stop interrupt a settings write without applying a stale drag after it", async () => {
  const { chat, controller, publish, dispatch } = setup();
  publish({
    ...chat,
    status: "running",
    turnId: "turn",
    effort: {
      selected: "low",
      options: ["low", "high", "max"].map((id) => ({ id, name: id })),
    },
  });
  const gate = Promise.withResolvers<void>();
  dispatch.mockReturnValueOnce(gate.promise);
  const change = { type: "effort", chatId: chat.chatId, id: "high" } as const;
  const pending = controller.dispatch(change);
  await controller.dispatch({ ...change, id: "max" });
  const stop = { type: "stop", chatId: chat.chatId } as const;
  await controller.dispatch(stop);
  gate.resolve();
  await pending;
  expect(dispatch.mock.calls).toEqual([[change], [stop]]);
});

it("only offers verified turn boundaries and keeps the source draft isolated when a fork opens", async () => {
  const { chat, controller, publish, dispatch } = setup();
  const view: AcpView = {
    ...chat,
    canFork: true,
    forkBefore: ["third"],
    reviseBefore: ["first"],
    messages: ["first", "a", "second", "b", "third", "c"].map((id, index) => ({
      id,
      text: id,
      role: index % 2 ? "assistant" : "user",
      tools: [],
    })),
  };
  publish(view);
  expect([...AcpChatController.historyActions(view)]).toEqual([
    ["first", "edit"],
    ["b", "fork"],
    ["c", "fork"],
  ]);
  await controller.dispatch({
    type: "draft",
    chatId: view.chatId,
    text: "unsent",
  });
  const fork = {
    type: "fork",
    chatId: view.chatId,
    messageId: "b",
  } as const;
  await controller.dispatch({ ...fork, messageId: "third" });
  await controller.dispatch({
    ...fork,
    type: "revise",
    messageId: "third",
    text: "edit",
  });
  await controller.dispatch({ ...fork, chatId: "another" });
  await controller.dispatch({
    ...fork,
    type: "revise",
    messageId: "c",
    text: "cannot edit assistant",
  });
  expect(dispatch).toHaveBeenCalledOnce();
  const receipt = Promise.withResolvers<void>();
  dispatch.mockReturnValueOnce(receipt.promise);
  const pending = controller.dispatch(fork);
  expect(AcpChatController.locksDraft(controller.read())).toBe(true);
  await controller.dispatch(fork);
  expect(dispatch).toHaveBeenCalledTimes(2);
  publish({ ...view, chatId: "child", draft: "" });
  receipt.resolve();
  await pending;
  expect(controller.read().view?.draft).toBe("");
  publish({ ...view, draft: "unsent" });
  expect(controller.read().view?.draft).toBe("unsent");
});

it("uses only advertised revision points and blocks Stop until a revision settles", async () => {
  const { chat, controller, publish, dispatch } = setup();
  const view: AcpView = {
    ...chat,
    reviseBefore: ["first"],
    messages: [
      { id: "first", role: "user", text: "hi", tools: [] },
      { id: "second", role: "assistant", text: "hello", tools: [] },
    ],
  };
  const action = {
    type: "revise",
    chatId: view.chatId,
    messageId: "first",
    text: "Revision",
  } as const;
  publish({ ...view, reviseBefore: [] });
  await controller.dispatch(action);
  publish({
    ...view,
    messages: [
      { ...view.messages[0], selectionLabel: "SVG logo" },
      view.messages[1],
    ],
  });
  await controller.dispatch(action);
  publish(view);
  await controller.dispatch({ ...action, chatId: "another" });
  await controller.dispatch({ ...action, text: "/fork" });
  await controller.dispatch({ ...action, text: " " });
  const receipt = Promise.withResolvers<void>();
  dispatch.mockReturnValueOnce(receipt.promise);
  const pending = controller.dispatch(action);
  publish({ ...view, status: "connecting" });
  expect(AcpChatController.locksDraft(controller.read())).toBe(true);
  await controller.dispatch({ type: "stop", chatId: view.chatId });
  receipt.resolve();
  await pending;
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(action);
});

it("refuses a slash fork when it no longer belongs to this chat", async () => {
  const { chat, controller, publish, dispatch } = setup();
  const view: AcpView = {
    ...chat,
    canFork: true,
    messages: [
      { id: "first", role: "user", text: "hi", tools: [] },
      { id: "second", role: "assistant", text: "hello", tools: [] },
    ],
  };
  const command = { type: "fork", chatId: view.chatId, command: true } as const;
  publish(view);
  await controller.dispatch(command);
  publish({ ...view, canFork: false, draft: "/fork" });
  await controller.dispatch(command);
  publish({ ...view, status: "running", draft: "/fork" });
  await controller.dispatch(command);
  expect(dispatch).not.toHaveBeenCalled();
  publish({ ...view, draft: "/fork" });
  await controller.dispatch(command);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(command);
});

it("keeps a newer action locked when an interrupted fork settles late", async () => {
  const { chat, controller, publish, dispatch } = setup();
  const view: AcpView = {
    ...chat,
    canFork: true,
    messages: [
      { id: "first", role: "user", text: "hi", tools: [] },
      { id: "second", role: "assistant", text: "hello", tools: [] },
    ],
  };
  publish(view);
  const receipt = Promise.withResolvers<void>();
  dispatch.mockReturnValueOnce(receipt.promise);
  const branch = controller.dispatch({ type: "fork", chatId: view.chatId });
  publish({ ...view, status: "connecting" });
  await controller.dispatch({ type: "stop", chatId: chat.chatId });
  publish(view);
  const next = Promise.withResolvers<void>();
  dispatch.mockReturnValueOnce(next.promise);
  const opening = controller.dispatch({ type: "new", agent: "codex" });
  receipt.reject(new Error("Stopped"));
  await branch;
  expect(controller.read().pending).toBe("new");
  expect(controller.read().error).toBeUndefined();
  next.resolve();
  await opening;
});

it("only accepts live questions in the connected window and active chat", async () => {
  const { chat, publish, controller, disconnect, dispatch } = setup();
  const active = {
    ...chat,
    status: "running" as const,
    questions: [{ id: "q", questions: [{ question: "When?" }] }],
  };
  const action = {
    type: "answerQuestion" as const,
    chatId: chat.chatId,
    id: "q",
    answers: [["Dawn"]],
  };
  publish(active);
  await controller.dispatch({ ...action, id: "old" });
  await controller.dispatch({ ...action, chatId: "old" });
  expect(dispatch).not.toHaveBeenCalled();
  expect(await controller.dispatch(action)).toBe(true);
  publish({ ...active, status: "stopping" });
  await controller.dispatch(action);
  publish(active);
  disconnect();
  await controller.dispatch(action);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(action);
});

it("targets the observed active turn and keeps a newer draft across late receipts", async () => {
  const { controller, chat, dispatch, publish } = setup();
  const running = {
    ...chat,
    status: "running" as const,
    turnId: "a",
    followUp: "steer" as const,
  };
  publish(running);
  const enqueue = {
    type: "enqueue" as const,
    chatId: chat.chatId,
    turnId: "a",
    text: chat.draft,
    delivery: "steer" as const,
  };
  await controller.dispatch({ ...enqueue, turnId: "stale" });
  await controller.dispatch({ ...enqueue, text: "stale" });
  await controller.dispatch({ ...enqueue, chatId: "another" });
  expect(dispatch).not.toHaveBeenCalled();
  const flight = Promise.withResolvers<void>();
  dispatch.mockReturnValueOnce(flight.promise);
  const pending = controller.dispatch(enqueue);
  await controller.dispatch(enqueue);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(enqueue);
  publish({
    ...running,
    draft: "",
    queue: {
      revision: "r1",
      items: [{ id: "queued", text: chat.draft }],
      steeringId: "queued",
      held: false,
    },
  });
  expect(AcpChatController.locksDraft(controller.read())).toBe(false);
  expect(AcpChatController.canEnqueue(controller.read())).toBe(true);
  expect(AcpChatController.delivery(controller.read().view!)).toBe("queue");
  await controller.dispatch({
    type: "draft",
    chatId: chat.chatId,
    text: "More recent",
  });
  await controller.dispatch({ type: "stop", chatId: chat.chatId });
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "stop",
    chatId: chat.chatId,
  });
  publish({ ...chat, draft: "" });
  flight.resolve();
  await pending;
  expect(controller.read().view?.draft).toBe("More recent");
  expect(controller.read().error).toBeUndefined();
});

it("edits on checkout publication and returns the message while the next turn connects", async () => {
  const { controller, chat, dispatch, publish } = setup();
  const item = { id: "row", text: "First" };
  const queue = { revision: "r1", items: [item], held: false };
  const action = {
    type: "queue" as const,
    chatId: chat.chatId,
    revision: "r1",
  };
  publish({ ...chat, queue, status: "running" });
  const receipt = Promise.withResolvers<void>();
  dispatch.mockReturnValueOnce(receipt.promise);
  const opening = controller.dispatch({
    ...action,
    change: { type: "edit", id: item.id },
  });
  const target = { id: item.id, checkoutId: "first-checkout" };
  const editing = { ...target, text: item.text };
  publish({ ...chat, queue: { ...queue, editing } });
  expect(AcpChatController.locksDraft(controller.read())).toBe(false);
  const handoff = {
    ...chat,
    status: "connecting" as const,
    queue: { ...queue, revision: "r2", editing },
  };
  publish(handoff);
  const text = "Revised";
  const write = {
    ...action,
    change: { ...target, type: "write" as const, text },
  };
  await controller.dispatch(write);
  expect(dispatch).toHaveBeenLastCalledWith(write);
  publish(handoff);
  expect(controller.read().view?.queue?.editing).toEqual({ ...target, text });
  expect(AcpChatController.canApplyQueueEdit(controller.read())).toBe(true);
  const apply = {
    ...action,
    change: { ...target, type: "apply" as const, text },
  };
  await controller.dispatch(apply);
  expect(dispatch).toHaveBeenLastCalledWith(apply);
  receipt.reject(new Error("Late checkout receipt"));
  await opening;
  expect(controller.read().error).toBeUndefined();
  expect(controller.read().view?.draft).toBe(chat.draft);
  // A checkout of the same row is a new edit, even after missing an update.
  publish({
    ...chat,
    queue: { ...queue, editing: { ...editing, checkoutId: "second-checkout" } },
  });
  await controller.dispatch(write);
  await controller.dispatch(apply);
  await controller.dispatch({
    ...action,
    change: { ...target, type: "cancel" },
  });
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(controller.read().view?.queue?.editing?.text).toBe(item.text);
});

it("keeps a held video target after clearing its caption and retries a failed edit", async () => {
  const { controller, chat, dispatch, publish } = setup();
  const item = {
    id: "row",
    text: "Look here",
    commentLabel: "Clip · Frame 24",
  };
  const target = { id: item.id, checkoutId: "edit" };
  const queue = {
    revision: "r",
    held: true,
    items: [item],
    editing: { ...target, text: "" },
  };
  publish({ ...chat, status: "uncertain", queue });
  const apply = {
    type: "queue" as const,
    chatId: chat.chatId,
    revision: queue.revision,
    change: { ...target, type: "apply" as const, text: "" },
  };
  dispatch.mockRejectedValueOnce(new Error("busy"));
  await controller.dispatch(apply);
  expect(controller.read().error).toBeDefined();
  expect(AcpChatController.canApplyQueueEdit(controller.read())).toBe(true);
  await controller.dispatch(apply);
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(controller.read().error).toBeUndefined();
});

it("refuses a stale queue revision, unavailable steering and unsafe transfers", async () => {
  const { controller, chat, dispatch, publish } = setup();
  const queue = {
    revision: "r1",
    items: [{ id: "one", text: "First" }],
    held: false,
  };
  const running = { ...chat, status: "running" as const, turnId: "now", queue };
  publish(running);
  const action = {
    type: "queue" as const,
    chatId: chat.chatId,
    revision: "r1",
  };
  const steer = { type: "steer" as const, id: "one", turnId: "now" };
  await controller.dispatch({ ...action, change: steer });
  publish({
    ...running,
    canSteer: true,
    queue: { ...queue, items: [{ ...queue.items[0], plan: true }] },
  });
  await controller.dispatch({ ...action, change: steer });
  publish({ ...running, canSteer: true });
  await controller.dispatch({
    ...action,
    change: { ...steer, turnId: "stale" },
  });
  await controller.dispatch({ ...action, revision: "stale", change: steer });
  await controller.dispatch({
    ...action,
    change: { type: "move", id: "one", position: 1 },
  });
  publish({
    ...running,
    canSteer: true,
    queue: { ...queue, editing: queue.items[0] },
  });
  await controller.dispatch({ ...action, change: steer });
  await controller.dispatch({
    ...action,
    change: { type: "remove", id: "one" },
  });
  expect(dispatch).not.toHaveBeenCalled();
  publish({ ...running, canSteer: true });
  await controller.dispatch({ ...action, change: steer });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    ...action,
    change: steer,
  });
});

it("keeps typed queue edits isolated across stream updates, cancellation and chat changes", async () => {
  const { controller, chat, dispatch, publish } = setup();
  const item = { id: "item", text: "Queued" };
  const queue = { revision: "r1", items: [item], held: false, editing: item };
  const view = { ...chat, queue };
  publish(view);
  const write = {
    type: "queue" as const,
    chatId: chat.chatId,
    revision: "r1",
    change: { id: "item", type: "write" as const, text: "Revised" },
  };
  await controller.dispatch(write);
  publish({ ...view, queue: { ...queue, revision: "r2" } });
  expect(controller.read().view?.queue?.editing?.text).toBe("Revised");
  expect(controller.read().view?.draft).toBe(chat.draft);
  await controller.dispatch(write);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(write);
  publish({ ...view, queue: { ...queue, editing: undefined } });
  expect(controller.read().view?.queue?.editing).toBeUndefined();
  publish(view);
  expect(controller.read().view?.queue?.editing?.text).toBe("Queued");
  await controller.dispatch(write);
  publish({ ...view, chatId: "other" });
  expect(controller.read().view?.queue?.editing?.text).toBe("Queued");
});

it("prevents sending, forking or resubmitting unsafe text over a held queue", async () => {
  const { controller, chat, dispatch, publish } = setup();
  const queue = {
    revision: "r1",
    items: [{ id: "a", text: "First" }],
    held: true,
  };
  publish({ ...chat, queue });
  await controller.dispatch({
    type: "send",
    chatId: chat.chatId,
    text: chat.draft,
  });
  expect(AcpChatController.canSend(controller.read())).toBe(false);
  for (const text of ["/plan more", "/fork", " "]) {
    publish({ ...chat, queue: { ...queue, editing: { id: "a", text } } });
    await controller.dispatch({
      type: "queue",
      chatId: chat.chatId,
      revision: "r1",
      change: { type: "apply", id: "a", text },
    });
  }
  expect(dispatch).not.toHaveBeenCalled();
});
