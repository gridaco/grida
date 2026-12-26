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

it("keeps a newer chat when the initial read resolves late and ignores detached updates", async () => {
  const { controller, chat, read, publish, disconnect } = setup();
  publish({ ...chat, chatId: "next" });
  read.resolve(chat);
  await read.promise;
  disconnect();
  publish(chat);
  expect(controller.read().view?.chatId).toBe("next");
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
  await controller.dispatch({ type: "stop" });
  expect(dispatch.mock.calls.map(([action]) => action.type)).toEqual([
    "draft",
    "stop",
  ]);
  publish({ ...chat, chatId: "next", draft: "Second" });
  expect(controller.read().view?.draft).toBe("Second");
});

it("requires a current draft and only clears it when the host reports acceptance", async () => {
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
  await controller.dispatch(input);
  await sending;
  expect(dispatch).toHaveBeenCalledTimes(1);
  publish({ ...chat, status: "connecting" });
  publish({ ...chat, error: "Sign in first." });
  expect(controller.read().view?.draft).toBe(chat.draft);
  await controller.dispatch(input);
  publish({ ...chat, status: "running", draft: "" });
  expect(controller.read().view?.draft).toBe("");
  publish({ ...chat, status: "uncertain" });
  await controller.dispatch(input);
  expect(dispatch).toHaveBeenCalledTimes(2);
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
  const answer = { type: "answer", id: "review", option: "deny" } as const;
  await controller.dispatch({ ...answer, id: "old" });
  await controller.dispatch({ ...answer, option: "other" });
  dispatch.mockRejectedValueOnce(new Error("Lost reply"));
  await controller.dispatch(answer);
  expect(controller.read().error).toContain("confirm");
  publish(chat);
  await controller.dispatch(answer);
  expect(dispatch.mock.calls).toEqual([[answer]]);
});

it("keeps oversized UTF-8 drafts editable and never sends or silently truncates them", async () => {
  const { controller, chat, dispatch, publish } = setup();
  publish(chat);
  const text = "⭐".repeat(22000);
  await controller.dispatch({ type: "draft", chatId: chat.chatId, text });
  await controller.dispatch({ type: "send", chatId: chat.chatId, text });
  expect(controller.read().view?.draft).toBe(text);
  expect(dispatch).not.toHaveBeenCalled();
  await controller.dispatch({
    type: "draft",
    chatId: chat.chatId,
    text: "Shorter",
  });
  expect(AcpChatController.canSend(controller.read())).toBe(true);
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
  await controller.dispatch({ type: "stop" });
  expect(dispatch.mock.calls.map(([a]) => a.type)).toEqual([
    "prepare",
    "draft",
    "stop",
  ]);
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
