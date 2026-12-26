import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AcpView } from "../acp-contract";
import {
  ClientError,
  LoginRequired,
  type AcpClient,
  type AcpClientEvent,
} from "./acp-client";
import { AcpProcess } from "./acp-process";
import { AcpWorkspace } from "./acp-workspace";

vi.mock("./acp-process", () => ({
  AcpProcess: {
    discover: vi.fn<typeof AcpProcess.discover>(),
    launch: vi.fn<typeof AcpProcess.launch>(),
  },
}));

const signIn = "Sign in with codex login in a terminal, then reconnect.";
const review = {
  id: "review",
  title: "Edit README",
  options: [{ id: "yes", label: "Allow once", kind: "allow_once" }],
};
const answer = { type: "answer", id: review.id, option: "yes" } as const;

function agent() {
  let emit: (e: AcpClientEvent) => void;
  const models = (selected: string) =>
    emit({
      type: "models",
      models: {
        selected,
        options: [
          { id: "a", name: "Alpha" },
          { id: "b", name: "Beta" },
        ],
      },
    });
  const client = {
    start: vi.fn<AcpClient["start"]>(async (_cwd, resume) => {
      models(resume ? "b" : "a");
      return resume ?? "session";
    }),
    prompt: vi.fn<AcpClient["prompt"]>().mockResolvedValue("completed"),
    cancel: vi.fn<AcpClient["cancel"]>().mockResolvedValue(undefined),
    answer: vi.fn<AcpClient["answer"]>(),
    setModel: vi.fn<AcpClient["setModel"]>(async (id) => models(id)),
  };
  const close = vi.fn<() => Promise<boolean>>(async () => true);
  vi.mocked(AcpProcess.launch).mockImplementationOnce(
    (_install, _bundle, _workspace, receive) => {
      emit = receive;
      return { client: client as unknown as AcpClient, close };
    }
  );
  return {
    ...client,
    close,
    emit: (event: AcpClientEvent) => emit(event),
    pending() {
      const turn = Promise.withResolvers<"completed" | "cancelled">();
      client.prompt.mockReturnValueOnce(turn.promise);
      return turn;
    },
  };
}

function fixture() {
  vi.mocked(AcpProcess.discover)
    .mockReset()
    .mockImplementation((name) => ({
      agent: name,
      identity: name,
      cli: "fixture",
      adapter: "fixture",
    }));
  const launch = vi.mocked(AcpProcess.launch).mockReset();
  const dir = mkdtempSync(join(tmpdir(), "grida-acp-workspace-"));
  const host = {
    root: join(dir, "project"),
    bundle: join(dir, "app"),
    file: join(dir, "history.json"),
    check: vi.fn<() => Promise<void>>(async () => {}),
    publish: vi.fn<(view: AcpView) => void>(),
  };
  const owners: AcpWorkspace[] = [];
  function open(file = host.file) {
    const workspace = new AcpWorkspace({ ...host, file });
    owners.push(workspace);
    return workspace;
  }
  onTestFinished(async () => {
    await Promise.all(owners.map((w) => w.close()));
    rmSync(dir, { recursive: true, force: true });
  });
  return { host, launch, open, w: open() };
}

function draft(w: AcpWorkspace, text: string) {
  return w.dispatch({ type: "draft", chatId: w.view().chatId, text });
}

async function send(w: AcpWorkspace, text: string) {
  await draft(w, text);
  await w.dispatch({ type: "send", chatId: w.view().chatId, text });
  // Owner dispatch acknowledges admission separately from agent completion.
  await setImmediate();
}

describe("AcpWorkspace", () => {
  it.each(["codex", "claude"] as const)(
    "starts %s directly on Send and never on selection or typing",
    async (name) => {
      const { w, launch } = fixture();
      const peer = agent();
      await w.dispatch({ type: "select", agent: name });
      await draft(w, "hello");
      expect(launch).not.toHaveBeenCalled();
      await w.dispatch({
        type: "send",
        chatId: w.view().chatId,
        text: "hello",
      });
      await setImmediate();
      expect(launch).toHaveBeenCalledTimes(1);
      expect(launch.mock.calls[0][0]).toMatchObject({
        agent: name,
        identity: name,
      });
      expect(peer.prompt).toHaveBeenCalledExactlyOnceWith("hello");
    }
  );

  it("keeps a draft across restart if the selected CLI is unavailable", async () => {
    const { w, launch, open } = fixture();
    vi.mocked(AcpProcess.discover).mockReturnValueOnce(undefined);
    await w.dispatch({ type: "refresh" });
    await send(w, "unsent");
    expect(launch).not.toHaveBeenCalled();
    await w.close();
    expect(open().view()).toMatchObject({
      status: "idle",
      messages: [],
      draft: "unsent",
    });
  });

  it.each(["start", "prompt"] as const)(
    "returns a draft after a sign-in refusal at %s",
    async (stage) => {
      const { w } = fixture();
      const peer = agent();
      peer[stage].mockRejectedValueOnce(new LoginRequired(signIn));
      await send(w, "try this");
      expect(w.view()).toMatchObject({
        status: "idle",
        draft: "try this",
        messages: [],
        error: signIn,
      });
      expect(peer.close).toHaveBeenCalledOnce();
    }
  );

  it("keeps both the refused prompt and a newer draft typed while awaiting sign-in", async () => {
    const { w, open } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "original request");
    await draft(w, "newer draft");
    turn.reject(new LoginRequired(signIn));
    await setImmediate();
    const expected = {
      status: "idle",
      draft: "newer draft",
      messages: [
        { role: "user", text: "original request" },
        { role: "assistant", text: signIn },
      ],
    };
    expect(w.view()).toMatchObject(expected);
    await w.close();
    expect(open().view()).toMatchObject(expected);
    expect(peer.prompt).toHaveBeenCalledExactlyOnceWith("original request");
  });

  it("keeps raw process errors out of the chat and never treats their text as an auth rejection", async () => {
    const { w } = fixture();
    const peer = agent();
    peer.prompt.mockRejectedValueOnce(new Error(signIn + " private path"));
    await send(w, "keep");
    expect(w.view()).toMatchObject({
      status: "uncertain",
      error: "Could not connect to the agent.",
    });
    expect(w.view().messages[0].text).toBe("keep");
  });

  it("refuses to dispatch when the handoff cannot be saved", async () => {
    const { open, host } = fixture();
    const w = open(join(host.file, "missing", "history.json"));
    const peer = agent();
    await send(w, "keep this");
    expect(peer.prompt).not.toHaveBeenCalled();
    expect(w.view()).toMatchObject({
      status: "idle",
      messages: [],
      draft: "keep this",
    });
    expect(w.view().error).toMatch(/save/);
  });

  it("revalidates the workspace before launching the peer", async () => {
    const { w, host, launch } = fixture();
    host.check.mockRejectedValueOnce(new ClientError("Workspace changed"));
    await send(w, "stay here");
    expect(launch).not.toHaveBeenCalled();
    expect(w.view()).toMatchObject({
      status: "idle",
      draft: "stay here",
      messages: [],
      error: "Workspace changed",
    });
  });

  it("requires a confirmed draft and accepts only one pending Send", async () => {
    const { w, host } = fixture();
    const peer = agent();
    const turn = peer.pending();
    const checked = Promise.withResolvers<void>();
    host.check.mockReturnValueOnce(checked.promise);
    const command = {
      type: "send",
      chatId: w.view().chatId,
      text: "once",
    } as const;
    await expect(w.dispatch(command)).rejects.toThrow("Unconfirmed draft");
    await send(w, "once");
    expect(w.view().status).toBe("connecting");
    await expect(w.dispatch(command)).rejects.toThrow("Unconfirmed draft");
    await expect(draft(w, "other")).rejects.toThrow("Already sending");
    checked.resolve();
    await setImmediate();
    expect(w.view().status).toBe("running");
    await expect(w.dispatch(command)).rejects.toThrow("Unconfirmed draft");
    await expect(w.dispatch({ type: "new", agent: "claude" })).rejects.toThrow(
      "Agent busy"
    );
    await draft(w, "next");
    turn.resolve("completed");
    await setImmediate();
    expect(peer.prompt).toHaveBeenCalledExactlyOnceWith("once");
    expect(w.view()).toMatchObject({ status: "idle", draft: "next" });
  });

  it("ignores a startup reply after Stop and keeps the draft", async () => {
    const { w } = fixture();
    const peer = agent();
    const ready = Promise.withResolvers<string>();
    peer.start.mockReturnValueOnce(ready.promise);
    await send(w, "request");
    await w.dispatch({ type: "stop" });
    ready.resolve("late-session");
    peer.emit({ type: "permission", permission: review });
    await setImmediate();
    expect(peer.prompt).not.toHaveBeenCalled();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(w.view()).toMatchObject({
      status: "idle",
      draft: "request",
      messages: [],
      permissions: [],
    });
  });

  it("reuses a live chat for a follow-up and preserves its transcript and reported model on resume", async () => {
    const { w, host, launch, open } = fixture();
    const first = agent();
    const turn = first.pending();
    await send(w, "first");
    first.emit({ type: "text", text: "reply" });
    first.emit({
      type: "tool",
      tool: { id: "t", title: "Read", status: "pending" },
    });
    first.emit({
      type: "tool",
      tool: { id: "t", title: "Read", status: "completed" },
    });
    turn.resolve("completed");
    await setImmediate();
    expect(w.view().models?.selected).toBe("a");
    await w.dispatch({ type: "model", id: "b" });
    expect(first.setModel).toHaveBeenCalledExactlyOnceWith("b");
    expect(w.view().models?.selected).toBe("b");
    await send(w, "follow-up");
    expect(first.start).toHaveBeenCalledOnce();
    expect(first.prompt.mock.calls).toEqual([["first"], ["follow-up"]]);
    expect(w.view().messages[1]).toMatchObject({
      text: "reply",
      tools: [{ id: "t", status: "completed" }],
    });
    await w.close();
    const restored = open();
    expect(restored.view().messages).toEqual(w.view().messages);
    expect(launch).toHaveBeenCalledOnce();
    const second = agent();
    await send(restored, "resume");
    expect(second.start).toHaveBeenCalledExactlyOnceWith(host.root, "session");
    expect(second.prompt).toHaveBeenCalledExactlyOnceWith("resume");
    expect(restored.view().models?.selected).toBe("b");
  });

  it("routes an answer to the connected peer and clears the review on completion", async () => {
    const { w } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "edit");
    peer.emit({ type: "permission", permission: review });
    expect(w.view().permissions).toEqual([review]);
    await w.dispatch(answer);
    expect(peer.answer).toHaveBeenCalledExactlyOnceWith(review.id, "yes");
    peer.emit({ type: "permissionClosed", id: review.id });
    expect(w.view().permissions).toEqual([]);
    turn.resolve("completed");
    await setImmediate();
    expect(w.view().status).toBe("idle");
  });

  it("binds approvals to the active turn even when Stop arrives during a workspace recheck", async () => {
    const { w, host } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "edit");
    peer.emit({ type: "permission", permission: review });
    const check = Promise.withResolvers<void>();
    host.check.mockReturnValueOnce(check.promise);
    const decision = w.dispatch(answer);
    await w.dispatch({ type: "stop" });
    check.resolve();
    await expect(decision).rejects.toThrow("Approval expired");
    expect(peer.answer).not.toHaveBeenCalled();
    expect(peer.cancel).toHaveBeenCalledOnce();
    turn.resolve("cancelled");
    await setImmediate();
    expect(w.view()).toMatchObject({ status: "idle", permissions: [] });
    await expect(w.dispatch(answer)).rejects.toThrow("Approval expired");
  });

  it("does not attach a retired peer's updates to the next prompt in the same chat", async () => {
    const { w } = fixture();
    const old = agent();
    const turn = old.pending();
    await send(w, "first");
    await w.dispatch({ type: "stop" });
    turn.resolve("cancelled");
    await setImmediate();
    const current = agent();
    const next = current.pending();
    await send(w, "second");
    old.emit({ type: "text", text: "late" });
    old.emit({ type: "permission", permission: review });
    old.emit({ type: "disconnected", message: "late exit" });
    current.emit({ type: "text", text: "current" });
    expect(current.close).not.toHaveBeenCalled();
    expect(w.view().permissions).toEqual([]);
    expect(w.view().messages.at(-1)?.text).toBe("current");
    next.resolve("completed");
    await setImmediate();
  });

  it("does not replay unfinished work after crash or let late events update a closed workspace", async () => {
    const { w, host, open, launch } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "edit");
    const snapshot = host.file + ".crash";
    copyFileSync(host.file, snapshot);
    const restored = open(snapshot);
    expect(restored.view()).toMatchObject({
      status: "uncertain",
      messages: [{ role: "user", text: "edit" }, { role: "assistant" }],
    });
    await draft(restored, "retry");
    await expect(
      restored.dispatch({
        type: "send",
        chatId: restored.view().chatId,
        text: "retry",
      })
    ).rejects.toThrow("Unconfirmed draft");
    expect(launch).toHaveBeenCalledOnce();
    expect(peer.prompt).toHaveBeenCalledOnce();
    await w.close();
    const saved = readFileSync(host.file, "utf8");
    host.publish.mockClear();
    peer.emit({ type: "text", text: "late" });
    turn.resolve("completed");
    await setImmediate();
    expect(host.publish).not.toHaveBeenCalled();
    expect(readFileSync(host.file, "utf8")).toBe(saved);
  });

  it.each(["lost connection", signIn])(
    "retains evidence when the peer reports %s after a tool ran",
    async (reason) => {
      const { w, open } = fixture();
      const peer = agent();
      const turn = peer.pending();
      await send(w, "edit");
      peer.emit({
        type: "tool",
        tool: { id: "t", title: "Edit", status: "completed" },
      });
      peer.emit({ type: "text", text: "partial" });
      turn.reject(
        reason === signIn ? new LoginRequired(reason) : new Error(reason)
      );
      await setImmediate();
      expect(w.view().status).toBe("uncertain");
      expect(w.view().messages.at(-1)).toMatchObject({
        text: "partial",
        tools: [{ id: "t" }],
      });
      await w.close();
      expect(open().view().status).toBe("uncertain");
    }
  );

  it("keeps agent selection and drafts scoped to their own chats", async () => {
    const { w, launch } = fixture();
    const original = w.view().chatId;
    await draft(w, "plan");
    await w.dispatch({ type: "select", agent: "claude" });
    expect(w.view().draft).toBe("plan");
    const previous = agent();
    await send(w, "plan");
    expect(launch.mock.calls[0][0].agent).toBe("claude");
    await expect(
      w.dispatch({ type: "select", agent: "codex" })
    ).rejects.toThrow("Start a new chat");
    await w.dispatch({ type: "new", agent: "codex" });
    await draft(w, "keep");
    const next = w.view().chatId;
    previous.emit({ type: "permission", permission: review });
    expect(w.view()).toMatchObject({
      agent: "codex",
      messages: [],
      permissions: [],
    });
    await w.dispatch({ type: "open", id: original });
    expect(w.view()).toMatchObject({
      agent: "claude",
      draft: "",
      chatId: original,
    });
    await expect(
      w.dispatch({ type: "draft", chatId: next, text: "wrong chat" })
    ).rejects.toThrow("Invalid draft");
    await w.dispatch({ type: "open", id: next });
    expect(w.view().draft).toBe("keep");
  });

  it("does not dispatch while the model change is still pending", async () => {
    const { w } = fixture();
    const peer = agent();
    await send(w, "first");
    await draft(w, "next");
    const changed = Promise.withResolvers<void>();
    peer.setModel.mockReturnValueOnce(changed.promise);
    const switching = w.dispatch({ type: "model", id: "b" });
    await setImmediate();
    await expect(
      w.dispatch({ type: "send", chatId: w.view().chatId, text: "next" })
    ).rejects.toThrow(/busy|model|draft/i);
    changed.resolve();
    await switching;
    expect(peer.prompt).toHaveBeenCalledExactlyOnceWith("first");
    expect(w.view().draft).toBe("next");
  });

  it("keeps a new draft and prior transcript if the saved peer session can no longer load", async () => {
    const { w, open } = fixture();
    const original = agent();
    await send(w, "first");
    expect(original.prompt).toHaveBeenCalledOnce();
    await w.close();
    const restored = open();
    const peer = agent();
    peer.start.mockRejectedValueOnce(new ClientError("Missing session"));
    await send(restored, "more");
    expect(peer.prompt).not.toHaveBeenCalled();
    expect(restored.view()).toMatchObject({
      status: "idle",
      messages: w.view().messages,
      draft: "more",
      error: "Missing session",
    });
  });

  it("blocks the next launch when cleanup cannot be verified", async () => {
    const { w, launch } = fixture();
    const peer = agent();
    peer.close.mockResolvedValue(false);
    await send(w, "first");
    await w.dispatch({ type: "new", agent: "claude" });
    await send(w, "second");
    expect(launch).toHaveBeenCalledOnce();
    expect(w.view()).toMatchObject({
      status: "idle",
      draft: "second",
      messages: [],
    });
    expect(w.view().error).toMatch(/previous agent/);
  });
});
