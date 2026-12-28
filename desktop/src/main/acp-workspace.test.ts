import { TranscriptActivity } from "../../../editor/lib/agent-chat/transcript-activity";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  renameSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AcpVideoInput } from "../../renderer/acp-video-input";
import { VideoCommentChat } from "../../renderer/video-comment-chat";
import { FilmChatContext } from "../../../editor/lib/desktop/film-chat-context";
import type { AcpAction, AcpView } from "../acp-contract";
import {
  ClientError,
  LoginRequired,
  PromptRejected,
  RewindUnconfirmed,
  type AcpClient,
  type AcpClientEvent,
} from "./acp-client";
import { AcpProcess } from "./acp-process";
import { AcpTranscriptImages } from "./acp-transcript-images";
import type { AcpSelectionHost } from "./acp-selection-host";
import type { AcpExtensions } from "./acp-extensions";
import type { DesktopBrowserToolLease } from "./desktop-browser-tools";
import {
  AcpWorkspace,
  type AcpLifecycle,
  type HomeChat,
} from "./acp-workspace";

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

function agent(pendingQuota?: Promise<void>, supportsImages = true) {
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
    hasMcpTools: true,
    supportsImages,
    supportsSteering: true,
    steer: vi.fn<AcpClient["steer"]>().mockResolvedValue("injected"),
    pendingQuota,
    supportsQuota: true,
    refreshQuota: vi.fn<AcpClient["refreshQuota"]>(),
    preview: vi.fn<AcpClient["preview"]>().mockResolvedValue({
      models: {
        selected: "a",
        options: [
          { id: "a", name: "Alpha" },
          { id: "b", name: "Beta" },
        ],
      },
    }),
    canFork: true,
    fork: vi.fn<AcpClient["fork"]>().mockResolvedValue("branch"),
    rewind: vi.fn<AcpClient["rewind"]>().mockResolvedValue(undefined),
    start: vi.fn<AcpClient["start"]>(async (_cwd, resume) => {
      models(resume ? "b" : "a");
      return resume ?? "session";
    }),
    prompt: vi.fn<AcpClient["prompt"]>().mockResolvedValue("completed"),
    cancel: vi.fn<AcpClient["cancel"]>().mockResolvedValue(undefined),
    answer: vi.fn<AcpClient["answer"]>(),
    answerQuestion: vi.fn<AcpClient["answerQuestion"]>(),
    setChoice: vi.fn<AcpClient["setChoice"]>(async (key, id) => {
      if (key === "model") models(id);
    }),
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
      const turn =
        Promise.withResolvers<Awaited<ReturnType<AcpClient["prompt"]>>>();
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
    attached: () => true,
    grida: undefined,
    film: undefined,
    selection: undefined,
    browser: undefined,
    extensions: async () => undefined,
    followUp: () => "queue" as const,
    root: join(dir, "project"),
    bundle: join(dir, "app"),
    file: join(dir, "history.json"),
    check: vi.fn<() => Promise<void>>(async () => {}),
    publish: vi.fn<(view: AcpView) => void>(),
    onLifecycle: vi.fn<(event: AcpLifecycle, current: () => boolean) => void>(),
  };
  const owners: AcpWorkspace[] = [];
  const starting = vi.fn<() => boolean>(() => false);
  function open(file = host.file, startWithGrida = false, home?: HomeChat) {
    const workspace = new AcpWorkspace({
      ...host,
      file,
      grida: startWithGrida ? { starting } : undefined,
      home,
    });
    owners.push(workspace);
    return workspace;
  }
  onTestFinished(async () => {
    await Promise.all(owners.map((w) => w.close()));
    rmSync(dir, { recursive: true, force: true });
  });
  return { host, launch, open, starting, w: open() };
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

function displayed(w: AcpWorkspace) {
  const { chatId, readState } = w.view();
  if (!readState?.unread) throw new Error("Expected unread reply");
  const { replyId, revision } = readState;
  return { type: "acknowledge" as const, chatId, replyId, revision };
}

async function enqueue(
  w: AcpWorkspace,
  text: string,
  delivery: "queue" | "steer" = "queue"
) {
  const { chatId, turnId } = w.view();
  if (!turnId) throw new Error("Missing turn");
  await draft(w, text);
  await w.dispatch({ type: "enqueue", chatId, turnId, text, delivery });
}
function changeQueue(
  w: AcpWorkspace,
  change: Extract<AcpAction, { type: "queue" }>["change"]
) {
  const { chatId, queue } = w.view();
  if (!queue) throw new Error("Missing queue");
  return w.dispatch({
    type: "queue",
    chatId,
    revision: queue.revision,
    change,
  });
}

describe("workspace chat ownership", () => {
  it("keeps a new draft with its missing default agent and never launches another", async () => {
    const { open, launch } = fixture();
    const workspace = open(undefined, true);
    vi.mocked(AcpProcess.discover).mockReturnValue(undefined);
    const index = await workspace.handoff({ type: "draft", agent: "claude" });
    expect(index.grida).toBe(false);
    expect(workspace.present()).toMatchObject({
      agent: "claude",
      messages: [],
    });
    await draft(workspace, "Pending");
    expect(workspace.view().draft).toBe("Pending");
    expect(launch).not.toHaveBeenCalled();
  });

  it("opens a blank local chat from Grida without taking an old draft for that agent", async () => {
    const { open, launch } = fixture();
    const workspace = open(undefined, true);
    const old = await workspace.handoff({ type: "draft", agent: "claude" });
    await draft(workspace, "Still writing");
    await workspace.handoff({ type: "grida", chatId: old.chatId });
    const fresh = await workspace.handoff({ type: "draft", agent: "claude" });
    expect(fresh.chatId).not.toBe(old.chatId);
    expect(workspace.view()).toMatchObject({ agent: "claude", draft: "" });
    await workspace.handoff({ type: "grida", chatId: fresh.chatId });
    await workspace.handoff({ type: "open", id: old.chatId });
    expect(workspace.view().draft).toBe("Still writing");
    expect(launch).not.toHaveBeenCalled();
    await workspace.close();
  });

  it("keeps local drafts usable while Grida starts and exposes readiness on the next refresh", async () => {
    const { open, starting, launch } = fixture();
    starting.mockReturnValue(true);
    const workspace = open(undefined, true);
    expect(workspace.index().gridaStarting).toBe(true);
    const local = await workspace.handoff({ type: "draft", agent: "claude" });
    expect(local).not.toHaveProperty("gridaStarting");
    await draft(workspace, "Unsent");
    const back = await workspace.handoff({
      type: "grida",
      chatId: local.chatId,
    });
    expect(back.gridaStarting).toBe(true);
    starting.mockReturnValue(false);
    expect(workspace.index(true)).not.toHaveProperty("gridaStarting");
    expect(launch).not.toHaveBeenCalled();
    await workspace.handoff({ type: "open", id: local.chatId });
    expect(workspace.view().draft).toBe("Unsent");
  });

  it("lists installations without launching or disclosing a draft, persists a switch, and rejects stale writes", async () => {
    const { open, launch } = fixture();
    const w = open(undefined, true);
    const index = w.index(true);
    expect(index.grida).toBe(true);
    expect(index).not.toHaveProperty("messages");
    expect(index).not.toHaveProperty("draft");
    expect(() => w.present()).toThrow("The selected chat changed");
    await expect(w.dispatch({ type: "new", agent: "claude" })).rejects.toThrow(
      "Invalid chat"
    );
    expect(launch).not.toHaveBeenCalled();
    const selected = await w.handoff({ type: "draft", agent: "claude" });
    expect(selected.grida).toBe(false);
    await draft(w, "Only this conversation");
    await expect(w.handoff({ type: "grida", chatId: "wrong" })).rejects.toThrow(
      "The selected chat changed"
    );
    await w.handoff({ type: "grida", chatId: selected.chatId });
    await expect(draft(w, "stale")).rejects.toThrow("Invalid chat");
    await w.close();
    const restored = open(undefined, true);
    expect(restored.index().grida).toBe(true);
    const codex = await restored.handoff({ type: "draft", agent: "codex" });
    expect(codex.chatId).not.toBe(selected.chatId);
    expect(restored.view().draft).toBe("");
    await restored.handoff({ type: "grida", chatId: codex.chatId });
    await restored.handoff({ type: "open", id: selected.chatId });
    expect(restored.view()).toMatchObject({
      agent: "claude",
      draft: "Only this conversation",
    });
    expect(launch).not.toHaveBeenCalled();
    await restored.close();
    expect(open(undefined, true).index()).toMatchObject({
      grida: false,
      agent: "claude",
      chatId: selected.chatId,
    });
  });
  it("does not transfer an in-flight turn or route an old answer to another runtime", async () => {
    const { w } = fixture();
    const peer = agent();
    const pending = peer.pending();
    const target = { type: "grida" as const, chatId: w.view().chatId };
    await send(w, "Review");
    await w.handoff(target);
    expect(w.index().chats[0].running).toBe(true);
    expect(peer.close).not.toHaveBeenCalled();
    pending.resolve("completed");
    await setImmediate();
    expect(w.index().chats[0].unread).toBe(true);
    await expect(
      w.dispatch({ ...answer, chatId: w.view().chatId })
    ).rejects.toThrow("Invalid chat");
    expect(peer.answer).not.toHaveBeenCalled();
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it("streams two conversations independently and restores their own controls, drafts and history", async () => {
    const { w, host, launch, open } = fixture();
    const first = agent();
    const a = first.pending();
    const id = w.view().chatId;
    await send(w, "First");
    await draft(w, "unsent");
    first.emit({ type: "text", text: "A" });
    first.emit({ type: "permission", permission: review });
    await w.dispatch({ type: "new", agent: "claude" });
    const other = w.view().chatId;
    expect(other).not.toBe(id);
    const second = agent();
    second.start.mockResolvedValueOnce("second");
    const b = second.pending();
    await send(w, "Second");
    second.emit({ type: "text", text: "B" });
    second.emit({ type: "permission", permission: review });
    first.emit({ type: "text", text: "1" });
    expect(w.hasLiveWork).toBe(true);
    expect(w.index().chats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id, running: true, inputNeeded: true }),
        expect.objectContaining({
          id: other,
          running: true,
          inputNeeded: true,
        }),
      ])
    );
    expect(w.view().messages.at(-1)?.text).toBe("B");
    await expect(w.dispatch({ ...answer, chatId: id })).rejects.toThrow(
      "Approval expired"
    );
    await expect(w.dispatch({ type: "stop", chatId: id })).rejects.toThrow(
      "Inactive chat"
    );
    await expect(w.dispatch({ type: "archive", id })).rejects.toThrow(
      "Agent busy"
    );
    await expect(w.dispatch({ type: "delete", id })).rejects.toThrow(
      "Agent busy"
    );
    await w.dispatch({ type: "rename", id, title: "One" });
    expect(second.answer).not.toHaveBeenCalled();
    expect(second.cancel).not.toHaveBeenCalled();
    await w.dispatch({ type: "open", id });
    expect(w.view()).toMatchObject({
      draft: "unsent",
      status: "running",
      permissions: [review],
    });
    expect(w.view().messages.at(-1)?.text).toBe("A1");
    await w.dispatch({ ...answer, chatId: id });
    expect(first.answer).toHaveBeenCalledExactlyOnceWith(review.id, "yes");
    second.emit({ type: "text", text: "2" });
    b.resolve("completed");
    await setImmediate();
    expect(w.view().chats.find((c) => c.id === other)).toMatchObject({
      unread: true,
    });
    expect(w.view().messages.at(-1)?.text).toBe("A1");
    first.emit({ type: "text", text: "3" });
    a.resolve("completed");
    await setImmediate();
    expect(w.hasLiveWork).toBe(false);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(first.prompt).toHaveBeenCalledOnce();
    expect(second.prompt).toHaveBeenCalledOnce();
    expect(w.view().messages.at(-1)?.text).toBe("A13");
    await w.close();
    const restored = open(host.file);
    expect(restored.view().chats.find((c) => c.id === id)).toMatchObject({
      title: "One",
    });
    expect(restored.view().messages.at(-1)?.text).toBe("A13");
    await restored.dispatch({ type: "open", id: other });
    expect(restored.view().messages.at(-1)?.text).toBe("B2");
    await restored.dispatch(displayed(restored));
    expect(restored.view().chats.find((c) => c.id === other)?.unread).toBe(
      false
    );
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("reports each live wait and only the final reply for the original chat", async () => {
    const { w, host, open } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await w.dispatch({ type: "select", agent: "claude" });
    const chatId = w.view().chatId;
    await send(w, "Choose a clip");
    await w.dispatch({ type: "new", agent: "codex" });
    expect(w.hasChat(chatId, "claude")).toBe(true);
    expect(w.hasChat(chatId, "codex")).toBe(false);
    peer.emit({ type: "text", text: "Looking at files" });
    peer.emit({
      type: "tool",
      tool: { id: "t", title: "Private tool output", status: "completed" },
    });
    const question = {
      id: "q",
      questions: [{ question: "Which clip?" }, { question: "Which frame?" }],
    };
    for (let i = 0; i < 2; i++) {
      peer.emit({ type: "question", question });
      peer.emit({ type: "permission", permission: review });
    }
    expect(host.onLifecycle).toHaveBeenCalledTimes(2);
    expect(host.onLifecycle.mock.calls.every(([, current]) => current())).toBe(
      true
    );
    peer.emit({
      type: "questionClosed",
      id: question.id,
      answers: [["Private"]],
    });
    peer.emit({ type: "permissionClosed", id: review.id });
    expect(host.onLifecycle.mock.calls.some(([, current]) => current())).toBe(
      false
    );
    await w.dispatch({ type: "rename", id: chatId, title: "Selected clip" });
    peer.emit({ type: "text", text: "\n\nFinal **answer**" });
    turn.resolve("completed");
    await setImmediate();
    peer.emit({ type: "permission", permission: review });
    const [questionEvent, approval, settled] = host.onLifecycle.mock.calls.map(
      ([event]) => event
    );
    const owner = {
      sessionId: chatId,
      agent: "claude",
      turnId: questionEvent.turnId,
    };
    expect(questionEvent).toMatchObject({
      ...owner,
      kind: "question_asked",
      waitId: question.id,
      title: "Choose a clip",
      question: "Which clip?",
    });
    expect(approval).toEqual({
      ...owner,
      kind: "approval_required",
      waitId: review.id,
    });
    expect(settled).toMatchObject({
      ...owner,
      kind: "settled",
      status: "succeeded",
    });
    if (settled.kind !== "settled") throw Error("Missing settlement");
    expect(await settled.readPreview?.()).toEqual({
      title: "Selected clip",
      text: "Final **answer**",
    });
    await w.close();
    expect(w.hasChat(chatId, "claude")).toBe(false);
    const reopened = open();
    expect(reopened.hasChat(chatId, "claude")).toBe(true);
    await reopened.dispatch({ type: "archive", id: chatId });
    expect(reopened.hasChat(chatId, "claude")).toBe(false);
    await reopened.dispatch({ type: "delete", id: chatId });
    expect(reopened.hasChat(chatId, "claude")).toBe(false);
    expect(host.onLifecycle).toHaveBeenCalledTimes(3);
  });

  it("keeps a confirmed refusal reviewable without marking it uncertain or replaying it", async () => {
    const { w, host, open } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "Try");
    const failed = "The agent declined this request.";
    turn.resolve({ failed });
    await setImmediate();
    expect(host.onLifecycle.mock.calls[0][0]).toMatchObject({
      kind: "settled",
      status: "failed",
    });
    await w.close();
    const saved = open().view();
    expect(saved.status).toBe("idle");
    expect(saved.messages.at(-1)?.failure).toBe(failed);
    expect(peer.prompt).toHaveBeenCalledOnce();
  });

  it("keeps a finished reply if Stop loses the race, even if the observer fails", async () => {
    const { w, host } = fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      warn.mockRestore();
    });
    host.onLifecycle.mockImplementationOnce(async () => {
      throw Error("private error");
    });
    const peer = agent();
    const turn = peer.pending();
    await send(w, "Start");
    expect(w.view().integrationNotice).toContain("bundled commands");
    await enqueue(w, "Later");
    await w.dispatch({ type: "stop", chatId: w.view().chatId });
    turn.resolve("completed");
    await setImmediate();
    expect(host.onLifecycle.mock.calls[0][0]).toMatchObject({
      kind: "settled",
      status: "succeeded",
    });
    expect(w.view()).toMatchObject({
      status: "idle",
      queue: { held: true },
      readState: { unread: true },
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "[chat] Lifecycle observer failed",
      "settled"
    );
  });

  it("reports cancellation separately from lost Stop confirmation and ignores preflight and late events", async () => {
    const { w, host } = fixture();
    const peer = agent();
    const cancelled = peer.pending();
    const chatId = w.view().chatId;
    await w.dispatch({ type: "prepare", chatId });
    await setImmediate();
    peer.emit({ type: "permission", permission: review });
    await send(w, "First");
    cancelled.resolve("cancelled");
    await setImmediate();
    const next = agent();
    const stopped = next.pending();
    await send(w, "Second");
    await w.dispatch({ type: "stop", chatId });
    next.emit({ type: "permission", permission: review });
    stopped.reject(new Error("Connection lost while stopping"));
    await setImmediate();
    expect(w.view().status).toBe("uncertain");
    expect(host.onLifecycle.mock.calls.map(([event]) => event)).toMatchObject([
      { kind: "settled", status: "cancelled", sessionId: chatId },
      { kind: "settled", status: "uncertain", sessionId: chatId },
    ]);
  });

  it.each([
    [new LoginRequired(signIn), "failed"],
    [new Error("private path"), "uncertain"],
  ] as const)(
    "keeps %s out of unsuccessful notification previews",
    async (failure, status) => {
      const { w, host } = fixture();
      const peer = agent();
      const turn = peer.pending();
      await send(w, "private prompt");
      if (status === "uncertain")
        peer.emit({ type: "text", text: "Partial text" });
      turn.reject(failure);
      await setImmediate();
      expect(host.onLifecycle).toHaveBeenCalledOnce();
      const event = host.onLifecycle.mock.calls[0][0];
      expect(event).toMatchObject({
        kind: "settled",
        status,
        agent: "codex",
        sessionId: w.view().chatId,
      });
      expect(event).not.toHaveProperty("readPreview");
    }
  );

  it("keeps the accepted prompt and queue live across refresh, Home, and a detached completion", async () => {
    const { w, host, launch } = fixture();
    const peer = agent();
    const one = peer.pending();
    const two = peer.pending();
    await send(w, "Start");
    const id = w.view().chatId;
    await enqueue(w, "Continue");
    w.detachView();
    expect(w.hasLiveWork).toBe(true);
    expect(() => w.present()).toThrow("The selected chat changed");
    await expect(w.dispatch({ type: "stop", chatId: id })).rejects.toThrow(
      "Invalid chat"
    );
    peer.emit({ type: "text", text: "first reply" });
    peer.emit({ type: "permission", permission: review });
    w.attachView();
    expect(w.present()).toMatchObject({
      chatId: id,
      status: "running",
      permissions: [review],
    });
    expect(w.present().messages.at(-1)?.text).toBe("first reply");
    await w.dispatch({ ...answer, chatId: id });
    peer.emit({ type: "permissionClosed", id: review.id });
    w.detachView();
    one.resolve("completed");
    await setImmediate();
    expect(peer.prompt.mock.calls.map(([text]) => text)).toEqual([
      "Start",
      "Continue",
    ]);
    expect(w.hasLiveWork).toBe(true);
    w.openHome("grida");
    w.attachView();
    expect(w.index()).toMatchObject({
      grida: true,
      chats: [{ id, running: true }],
    });
    await w.handoff({ type: "open", id });
    expect(w.present().messages.map((m) => m.text)).toEqual([
      "Start",
      "first reply",
      "Continue",
      "",
    ]);
    w.detachView();
    peer.emit({ type: "text", text: "second reply" });
    two.resolve("completed");
    await setImmediate();
    expect(w.hasLiveWork).toBe(false);
    expect(w.index().chats[0].unread).toBe(true);
    expect(host.publish.mock.calls.at(-1)?.[0].status).toBe("idle");
    w.attachView();
    expect(w.present().chats[0].unread).toBe(true);
    expect(w.present().messages.at(-1)?.text).toBe("second reply");
    expect(launch).toHaveBeenCalledOnce();
    expect(peer.prompt).toHaveBeenCalledTimes(2);
    const events = host.onLifecycle.mock.calls.map(([e]) => e);
    expect(events.map((e) => e.kind)).toEqual([
      "approval_required",
      "settled",
      "settled",
    ]);
    expect(events[0].turnId).toBe(events[1].turnId);
    expect(events[1].turnId).not.toBe(events[2].turnId);
    // Tool activity preceding an approval is not the final reply.
    const previews = await Promise.all(
      events.flatMap((e) => (e.kind === "settled" ? [e.readPreview?.()] : []))
    );
    expect(previews).toEqual([
      { title: "Start", text: null },
      { title: "Start", text: "second reply" },
    ]);
  });

  it("rejects a late decision after a switch and returns to a running chat during startup", async () => {
    const { w, host } = fixture();
    const peer = agent();
    const turn = peer.pending();
    const opening = Promise.withResolvers<string>();
    peer.start.mockReturnValueOnce(opening.promise);
    const id = w.view().chatId;
    await send(w, "First");
    await w.dispatch({ type: "new", agent: "claude" });
    const other = w.view().chatId;
    expect(w.index().chats.find((row) => row.id === id)).toMatchObject({
      running: true,
    });
    opening.resolve("a");
    await setImmediate();
    peer.emit({ type: "permission", permission: review });
    await w.dispatch({ type: "open", id });
    const check = Promise.withResolvers<void>();
    host.check.mockReturnValueOnce(check.promise);
    const action = w.dispatch({ ...answer, chatId: id });
    await w.dispatch({ type: "open", id: other });
    await w.dispatch({ type: "open", id });
    check.resolve();
    await expect(action).rejects.toThrow("Approval expired");
    expect(peer.answer).not.toHaveBeenCalled();
    await w.dispatch({ type: "stop", chatId: id });
    expect(peer.cancel).toHaveBeenCalledOnce();
    turn.resolve("cancelled");
    await setImmediate();
    expect(w.view().messages.at(-1)?.stopped).toBe(true);
    expect(peer.prompt).toHaveBeenCalledOnce();
  });

  it("starts a new Home request once while a background prompt finishes", async () => {
    const { w, launch } = fixture();
    const first = agent();
    const turn = first.pending();
    const original = w.view().chatId;
    await send(w, "Already running");
    w.detachView();
    w.openHome({ agent: "claude", text: "From Home", choices: [] });
    const next = agent();
    w.attachView();
    w.present();
    w.present();
    await setImmediate();
    first.emit({ type: "text", text: "Background output" });
    turn.resolve("completed");
    await setImmediate();
    expect(next.prompt).toHaveBeenCalledExactlyOnceWith(
      "From Home",
      expect.any(String)
    );
    expect(w.view().messages.map((m) => m.text)).toEqual(["From Home", ""]);
    expect(w.view().chats.find((c) => c.id === original)).toMatchObject({
      unread: true,
    });
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("closes every session on workspace revocation and ignores subsequent events", async () => {
    const { w, host, open } = fixture();
    const first = agent(),
      second = agent();
    const a = first.pending(),
      b = second.pending();
    await send(w, "First");
    await w.dispatch({ type: "new", agent: "claude" });
    await send(w, "Second");
    await w.close();
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
    const saved = readFileSync(host.file, "utf8");
    first.emit({ type: "text", text: "late" });
    second.emit({ type: "text", text: "late" });
    a.resolve("completed");
    b.resolve("completed");
    await setImmediate();
    expect(readFileSync(host.file, "utf8")).toBe(saved);
    const restored = open();
    expect(restored.index().chats.every((c) => c.uncertain && !c.running)).toBe(
      true
    );
    expect(first.prompt).toHaveBeenCalledOnce();
    expect(second.prompt).toHaveBeenCalledOnce();
  });
});
describe("local follow-ups", () => {
  it("keeps a rejected draft, limits waiting work and never queues a fork command", async () => {
    const { w } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "start");
    await expect(enqueue(w, "/fork")).rejects.toThrow("Cannot queue");
    for (let i = 0; i < 20; i++) await enqueue(w, "waiting");
    await expect(enqueue(w, "over limit")).rejects.toThrow("Cannot queue");
    expect(w.view().draft).toBe("over limit");
    expect(w.view().queue?.items).toHaveLength(20);
    await w.dispatch({ type: "stop", chatId: w.view().chatId });
    turn.resolve("cancelled");
    await setImmediate();
    expect(peer.prompt).toHaveBeenCalledTimes(1);
  });

  it("queues a last-moment correction once after the observed turn has already ended", async () => {
    const { w } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "start");
    const { turnId, chatId } = w.view();
    await draft(w, "late");
    turn.resolve("completed");
    await setImmediate();
    await w.dispatch({
      type: "enqueue",
      delivery: "steer",
      chatId,
      turnId: turnId!,
      text: "late",
    });
    await setImmediate();
    expect(peer.steer).not.toHaveBeenCalled();
    expect(peer.prompt.mock.calls.slice(1).map(([text]) => text)).toEqual([
      "late",
    ]);
    expect(w.view().queueNotice).toContain("queued");
  });
  it("keeps duplicate prompts separate, reserves edits and preserves the ordinary draft across handoff", async () => {
    const { w } = fixture();
    const peer = agent();
    const turn = peer.pending();
    const next = peer.pending();
    await send(w, "start");
    await enqueue(w, "one");
    await enqueue(w, "one");
    await enqueue(w, "two");
    await draft(w, "later");
    const { items, revision } = w.view().queue!;
    expect(items[0].id).not.toBe(items[1].id);
    await changeQueue(w, { type: "move", id: items[2].id, position: 0 });
    await expect(
      w.dispatch({
        type: "queue",
        chatId: w.view().chatId,
        revision,
        change: { type: "remove", id: items[0].id },
      })
    ).rejects.toThrow("Queue changed");
    await changeQueue(w, { type: "remove", id: items[1].id });
    await changeQueue(w, { type: "edit", id: items[2].id });
    const edit = w.view().queue!;
    const request = {
      type: "queue",
      chatId: w.view().chatId,
      revision: edit.revision,
    } as const;
    const write = {
      type: "write",
      id: items[2].id,
      checkoutId: edit.editing!.checkoutId,
      text: "edited",
    } as const;
    await w.dispatch({ ...request, change: write });
    expect(w.view().canSteer).toBe(false);
    turn.resolve("completed");
    await setImmediate();
    expect(peer.prompt).toHaveBeenLastCalledWith("one", items[0].id);
    expect(w.view().queue?.editing?.text).toBe("edited");
    expect(w.view().queue?.revision).not.toBe(request.revision);
    await w.dispatch({ ...request, change: { ...write, type: "cancel" } });
    await changeQueue(w, { type: "edit", id: write.id });
    await expect(w.dispatch({ ...request, change: write })).rejects.toThrow(
      "Queue changed"
    );
    expect(w.view().queue?.editing?.text).toBe("two");
    next.resolve("completed");
    await setImmediate();
    expect(w.view().status).toBe("idle");
    await changeQueue(w, { type: "apply", id: items[2].id, text: "edited" });
    await setImmediate();
    expect(peer.prompt).toHaveBeenLastCalledWith("edited", items[2].id);
    expect(w.view().draft).toBe("later");
    expect(w.view().queue).toBeUndefined();
    expect(peer.prompt).toHaveBeenCalledTimes(3);
  });

  it("applies each queued choice at handoff, preserving the latest draft across edits and reordering", async () => {
    const { w } = fixture();
    const peer = agent();
    const first = peer.pending(),
      second = peer.pending(),
      third = peer.pending();
    await send(w, "start");
    const { chatId } = w.view();
    const live = { model: "a", effort: "high", speed: "normal", mode: "agent" };
    const picker = (selected: string, ...ids: string[]) => ({
      selected,
      options: ids.map((id) => ({ id, name: id })),
    });
    const report = () =>
      peer.emit({
        type: "models",
        models: picker(live.model, "a", "b"),
        effort: picker(live.effort, "high", "low"),
        speed: picker(live.speed, "normal", "fast"),
        mode: picker(live.mode, "agent", "read-only"),
      });
    report();
    peer.setChoice.mockImplementation(async (key, id) => {
      Object.assign(live, { [key]: id });
      report();
    });
    await enqueue(w, "original");
    await w.dispatch({ type: "model", chatId, id: "b" });
    await w.dispatch({ type: "effort", chatId, id: "low" });
    await w.dispatch({ type: "speed", chatId, id: "fast" });
    await w.dispatch({ type: "mode", agent: "codex", chatId, id: "read-only" });
    await enqueue(w, "later");
    const id = w.view().queue!.items[1].id;
    await w.dispatch({ type: "effort", chatId, id: "high" });
    await changeQueue(w, { type: "move", id, position: 0 });
    await changeQueue(w, { type: "edit", id });
    expect(w.view().effort?.selected).toBe("low");
    await changeQueue(w, { type: "apply", id, text: "edited" });
    expect(w.view().effort?.selected).toBe("high");
    await enqueue(w, "correction", "steer");
    expect(peer.steer).toHaveBeenCalledTimes(1);
    expect(peer.setChoice).not.toHaveBeenCalled();
    first.resolve("completed");
    await setImmediate();
    expect(peer.prompt).toHaveBeenLastCalledWith("edited", id);
    expect(peer.setChoice.mock.calls).toEqual([
      ["model", "b"],
      ["effort", "low"],
      ["speed", "fast"],
      ["mode", "read-only"],
    ]);
    expect(w.view().effort?.selected).toBe("high");
    second.resolve("completed");
    await setImmediate();
    expect(peer.prompt.mock.calls[2][0]).toBe("original");
    expect(live).toEqual({
      model: "a",
      effort: "high",
      speed: "normal",
      mode: "agent",
    });
    expect(w.view().models?.selected).toBe("b");
    third.resolve("completed");
    await setImmediate();
    await send(w, "next draft");
    expect(live).toEqual({
      model: "b",
      effort: "high",
      speed: "fast",
      mode: "read-only",
    });
    expect(peer.prompt.mock.calls[3][0]).toBe("next draft");
  });

  it.each([true, false])(
    "rechecks the new model's effort choices at handoff (explicit %s)",
    async (explicit) => {
      const { w } = fixture();
      const peer = agent();
      const first = peer.pending();
      await send(w, "start");
      const { chatId, models } = w.view();
      peer.emit({
        type: "models",
        models: models!,
        effort: {
          selected: "high",
          options: [
            { id: "high", name: "High" },
            { id: "low", name: "Low" },
          ],
        },
      });
      await w.dispatch({ type: "model", chatId, id: "b" });
      if (explicit) await w.dispatch({ type: "effort", chatId, id: "low" });
      await enqueue(w, "next");
      first.resolve("completed");
      await setImmediate();
      expect(peer.setChoice).toHaveBeenCalledExactlyOnceWith("model", "b");
      expect(w.view().queue?.held ?? false).toBe(explicit);
      expect(w.view().error?.includes("Low") ?? false).toBe(explicit);
      expect(peer.prompt).toHaveBeenCalledTimes(explicit ? 1 : 2);
    }
  );

  it("sends a new plan as its own turn even when Steer was requested", async () => {
    const { w } = fixture();
    const peer = agent();
    const first = peer.pending();
    await send(w, "start");
    const { chatId, models, turnId } = w.view();
    const report = (selected: string) =>
      peer.emit({
        type: "models",
        models: models!,
        plan: {
          selected,
          options: [
            { id: "default", name: "Default" },
            { id: "plan", name: "Plan" },
          ],
        },
      });
    report("default");
    peer.setChoice.mockImplementation(async (_, id) => report(id));
    await w.dispatch({ type: "plan", chatId, id: "plan" });
    expect(w.view().queueOnly).toBe(true);
    await enqueue(w, "plan a change", "steer");
    const row = w.view().queue!.items[0];
    expect(row.plan).toBe(true);
    await expect(
      changeQueue(w, { type: "steer", id: row.id, turnId: turnId! })
    ).rejects.toThrow("Cannot steer");
    expect(peer.steer).not.toHaveBeenCalled();
    expect(peer.setChoice).not.toHaveBeenCalled();
    first.resolve("completed");
    await setImmediate();
    expect(peer.setChoice).toHaveBeenCalledExactlyOnceWith("plan", "plan");
    expect(peer.prompt).toHaveBeenLastCalledWith("plan a change", row.id);
  });

  it("holds Stop across restart, retains an edit and resumes exactly once", async () => {
    const { w, open } = fixture();
    const first = agent();
    const turn = first.pending();
    await send(w, "start");
    await enqueue(w, "original");
    const id = w.view().queue!.items[0].id;
    await changeQueue(w, { type: "edit", id });
    await changeQueue(w, { type: "write", id, text: "unfinished" });
    await w.dispatch({ type: "stop", chatId: w.view().chatId });
    turn.resolve("cancelled");
    await setImmediate();
    expect(w.view().queue?.held).toBe(true);
    await w.close();
    const resumed = agent();
    const other = open();
    expect(other.view().queue?.editing).toMatchObject({
      id,
      text: "unfinished",
      checkoutId: expect.any(String),
    });
    await changeQueue(other, { type: "cancel", id });
    expect(resumed.prompt).not.toHaveBeenCalled();
    await changeQueue(other, { type: "resume" });
    await setImmediate();
    expect(resumed.setChoice).toHaveBeenCalledExactlyOnceWith("model", "a");
    expect(resumed.prompt).toHaveBeenCalledExactlyOnceWith("original", id);
    expect(other.view().queue).toBeUndefined();
  });

  it("keeps generated titles until renamed and retains tool positions after a text replacement", async () => {
    const { w, open } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "hello");
    const id = w.view().chatId;
    peer.emit({ type: "title", title: "First title" });
    expect(w.view().chats[0].title).toBe("First title");
    peer.emit({ type: "title", title: null });
    expect(w.view().chats[0].title).toBe("hello");
    await w.dispatch({ type: "rename", id, title: "My title" });
    peer.emit({ type: "title", title: "Automatic" });
    peer.emit({ type: "text", text: "First draft" });
    peer.emit({
      type: "tool",
      tool: { id: "read", title: "Read file", status: "completed" },
    });
    peer.emit({ type: "text", text: "Final answer" });
    peer.emit({ type: "text", text: "New", replace: { from: 0, to: 11 } });
    turn.resolve("completed");
    await setImmediate();
    await w.close();
    const saved = open().view();
    expect(saved.chats[0].title).toBe("My title");
    expect(saved.messages[1]).toMatchObject({
      text: "NewFinal answer",
      timeline: [{ at: 3 }],
      tools: [{ textOffset: 3 }],
    });
  });

  it("steers the exact observed turn and shows the correction between assistant chunks without another prompt", async () => {
    const { w, open } = fixture();
    const peer = agent();
    const turn = peer.pending();
    const receipt = Promise.withResolvers<"injected">();
    peer.steer.mockReturnValueOnce(receipt.promise);
    await send(w, "start");
    const turnId = w.view().turnId;
    peer.emit({ type: "text", text: "before" });
    const pending = enqueue(w, "correction", "steer");
    await setImmediate();
    expect(peer.steer).toHaveBeenCalledExactlyOnceWith("correction", turnId);
    const correctionId = w.view().queue!.steeringId!;
    peer.emit({ type: "text", text: "after" });
    expect(TranscriptActivity.project(w.view().messages[1])).toHaveLength(1);
    await pending;
    receipt.resolve("injected");
    await setImmediate();
    expect(w.view().queue).toBeUndefined();
    turn.resolve("completed");
    await setImmediate();
    expect(peer.prompt).toHaveBeenCalledTimes(1);
    await w.close();
    const restored = open();
    const reply = restored.view().messages.at(-1)!;
    expect(TranscriptActivity.project(reply)).toMatchObject([
      { message: { role: "assistant", text: "before" } },
      { message: { role: "user", text: "correction" } },
      { message: { role: "assistant", text: "after" } },
    ]);
    const resumed = agent();
    await send(restored, "next");
    expect(resumed.start.mock.calls[0][2]).toEqual([
      { id: turnId, text: "start" },
      { id: correctionId, text: "correction" },
    ]);
    const next = restored.view().messages[2].id;
    const points = [
      { before: correctionId, cursorId: "nested" },
      { before: next, cursorId: "next" },
    ];
    resumed.emit({ type: "rewindPoints", points });
    resumed.emit({ type: "forkPoints", points });
    expect(restored.view().reviseBefore).toEqual([next]);
    expect(restored.view().forkBefore).toEqual([next]);
  });

  it("holds an explicitly cancelled correction for manual resume even if the original prompt completed", async () => {
    const { w, open } = fixture();
    const peer = agent();
    const turn = peer.pending();
    const receipt = Promise.withResolvers<"cancelled">();
    peer.steer.mockReturnValueOnce(receipt.promise);
    await send(w, "start");
    const pending = enqueue(w, "correction", "steer");
    await setImmediate();
    const id = w.view().queue!.steeringId;
    turn.resolve("completed");
    receipt.resolve("cancelled");
    await pending;
    await setImmediate();
    expect(peer.prompt).toHaveBeenCalledTimes(1);
    expect(w.view().queueNotice).toMatch(/wasn’t sent/);
    await w.close();
    const restored = open();
    expect(restored.view().queue).toMatchObject({
      held: true,
      items: [{ id, text: "correction" }],
    });
    expect(restored.view().queue?.steeringId).toBeUndefined();
    expect(restored.view().messages[1].timeline).toEqual([]);
    const resumed = agent();
    await changeQueue(restored, { type: "resume" });
    await setImmediate();
    expect(resumed.start.mock.calls[0][2]).toHaveLength(1);
    expect(resumed.prompt).toHaveBeenCalledExactlyOnceWith("correction", id);
  });

  it("waits for the steer receipt before normal queue handoff and never double-sends", async () => {
    const { w } = fixture();
    const peer = agent();
    const turn = peer.pending();
    const receipt = Promise.withResolvers<"injected">();
    peer.steer.mockReturnValueOnce(receipt.promise);
    await send(w, "start");
    const turnId = w.view().turnId!;
    await enqueue(w, "correction");
    const { items } = w.view().queue!;
    await expect(
      changeQueue(w, { type: "steer", id: items[0].id, turnId: "other" })
    ).rejects.toThrow("Cannot steer this turn");
    await changeQueue(w, { type: "steer", id: items[0].id, turnId });
    await enqueue(w, "follow up");
    const followUp = w.view().queue!.items[1];
    turn.resolve("completed");
    await setImmediate();
    expect(peer.prompt).toHaveBeenCalledTimes(1);
    receipt.resolve("injected");
    await setImmediate();
    expect(peer.prompt).toHaveBeenCalledTimes(2);
    expect(peer.prompt).toHaveBeenLastCalledWith("follow up", followUp.id);
    expect(peer.steer).toHaveBeenCalledExactlyOnceWith("correction", turnId);
  });

  it("keeps one waiting row on an explicit idle receipt and queues rather than steering through a permission", async () => {
    const { w } = fixture();
    const peer = agent();
    const turn = peer.pending();
    peer.steer.mockResolvedValueOnce("promptRequired");
    await send(w, "start");
    await enqueue(w, "first", "steer");
    expect(w.view().queueNotice).toContain("queued");
    peer.emit({ type: "permission", permission: review });
    await enqueue(w, "second", "steer");
    expect(peer.steer).toHaveBeenCalledTimes(1);
    expect(w.view().queue?.items.map((row) => row.text)).toEqual([
      "first",
      "second",
    ]);
    turn.resolve("completed");
    await setImmediate();
    expect(peer.prompt.mock.calls.slice(1).map(([text]) => text)).toEqual([
      "first",
      "second",
    ]);
  });

  it("never retries a correction without an acknowledgement, even on abrupt reopen", async () => {
    const { w, open } = fixture();
    const peer = agent();
    const turn = peer.pending();
    const receipt = Promise.withResolvers<"injected">();
    peer.steer.mockReturnValueOnce(receipt.promise);
    await send(w, "start");
    await enqueue(w, "second");
    const steering = enqueue(w, "maybe", "steer");
    await setImmediate();
    const restored = open().view();
    expect(restored.queue).toMatchObject({
      held: true,
      items: [{ text: "second" }],
    });
    expect(restored.messages[1].timeline?.at(-1)?.item).toMatchObject({
      kind: "steering",
      text: "maybe",
      uncertain: true,
    });
    receipt.reject(new Error("lost receipt"));
    await steering;
    turn.resolve("completed");
    await setImmediate();
    expect(w.view().queue?.held).toBe(true);
    expect(w.view().messages[1].timeline?.at(-1)?.item).toMatchObject({
      kind: "steering",
      text: "maybe",
      uncertain: true,
    });
    expect(peer.prompt).toHaveBeenCalledTimes(1);
  });

  it("rejects stale chat and turn submissions and cannot substitute future editor context or permissions", async () => {
    const { w } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "start");
    const { chatId, turnId } = w.view();
    await draft(w, "pending");
    const action = {
      type: "enqueue",
      chatId,
      turnId: turnId!,
      delivery: "queue",
      text: "pending",
    } as const;
    await expect(w.dispatch({ ...action, chatId: "other" })).rejects.toThrow(
      "Inactive queue"
    );
    await expect(w.dispatch({ ...action, turnId: "other" })).rejects.toThrow(
      "Unconfirmed follow-up"
    );
    await expect(w.dispatch({ ...action, text: "different" })).rejects.toThrow(
      "Unconfirmed follow-up"
    );
    await w.dispatch(action);
    await expect(w.dispatch(action)).rejects.toThrow("Unconfirmed follow-up");
    peer.emit({
      type: "models",
      models: { selected: "b", options: [{ id: "b", name: "Beta" }] },
    });
    turn.resolve("completed");
    await setImmediate();
    expect(w.view().queue?.held).toBe(true);
    expect(peer.prompt).toHaveBeenCalledTimes(1);
    await w.dispatch({ type: "model", chatId, id: "b" });
    await changeQueue(w, { type: "resume" });
    await setImmediate();
    expect(w.view().queue?.held).toBe(true);
    expect(w.view().error).toContain("Alpha");
    expect(peer.prompt).toHaveBeenCalledTimes(1);
  });
});

describe("AcpWorkspace", () => {
  it("loads preview bytes only for the current chat, retains across reopen and removes on deletion", async () => {
    const { w, host, open } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "Create an image");
    const chatId = w.view().chatId;
    const item = {
      kind: "image",
      source: "generated",
      status: "unavailable",
      id: "i",
    } as const;
    const data =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const pathDigest = "b".repeat(64);
    peer.emit({ type: "picture", item, data, mime: "image/png", pathDigest });
    peer.emit({ type: "activity", item });
    peer.emit({
      type: "picture",
      item: { ...item, id: "bad" },
      data: "not raster",
      mime: "image/png",
    });
    peer.emit({ type: "suggestions", suggestions: ["Open a preview"] });
    turn.resolve("completed");
    await setImmediate();
    const rows = w.view().messages[1].timeline!;
    expect(rows).toMatchObject([
      { item: { status: "ready" } },
      { item: { status: "unavailable" } },
    ]);
    const pic = rows[0].item;
    if (pic.kind !== "image" || !pic.digest) throw Error("Missing picture");
    const { digest } = pic;
    const file = host.file + "." + digest;
    expect(w.readImage(chatId, digest)).toEqual(Buffer.from(data, "base64"));
    expect(w.view().suggestions).toEqual(["Open a preview"]);
    expect(() => w.readImage("other", digest)).toThrow("Inactive chat");
    expect(() => w.readImage(chatId, "../x")).toThrow("Image unavailable");
    await w.close();
    expect(readFileSync(host.file, "utf8")).not.toMatch(/iVBOR|Open a preview/);
    const next = open();
    expect(next.readImage(chatId, digest)).toEqual(Buffer.from(data, "base64"));
    expect(
      TranscriptActivity.imageReferences(next.view().messages)[1]?.(pathDigest)
    ).toMatchObject({ digest, mime: "image/png" });
    expect(() => next.readImage(chatId, pathDigest)).toThrow(
      "Image unavailable"
    );
    writeFileSync(file, "wrong content");
    expect(() => next.readImage(chatId, digest)).toThrow("Image unavailable");
    await next.dispatch({ type: "delete", id: chatId });
    expect(existsSync(file)).toBe(false);
  });

  it("repairs missing external names on first presentation without reopening the agent or sharing the match", async () => {
    const { host, open } = fixture();
    const digest = "1".repeat(64);
    const pathDigest = "2".repeat(64);
    const legacy = {
      id: "saved",
      agent: "codex",
      peer: "session",
      draft: "",
      reviseBefore: [],
      messages: [
        {
          id: "reply",
          role: "assistant",
          tools: [],
          text: "Done",
          timeline: [
            {
              at: 0,
              item: {
                kind: "image",
                id: "image",
                source: "generated",
                status: "ready",
                mime: "image/png",
                digest,
              },
            },
          ],
        },
      ],
    };
    writeFileSync(
      host.file,
      JSON.stringify({
        version: 1,
        chats: [legacy, { ...legacy, id: "other", peer: "other" }],
      }),
      { mode: 0o600 }
    );
    const index = vi
      .spyOn(AcpTranscriptImages, "recoverCodexReferences")
      .mockResolvedValueOnce(new Map([[digest, pathDigest]]));
    onTestFinished(() => {
      index.mockRestore();
    });
    const current = open();
    expect(index).not.toHaveBeenCalled();
    current.present();
    await setImmediate();
    expect(index).toHaveBeenCalledExactlyOnceWith("session", new Set([digest]));
    await current.close();
    const restored = open();
    expect(
      TranscriptActivity.imageReferences(restored.view().messages)[0]?.(
        pathDigest
      )?.digest
    ).toBe(digest);
    await restored.dispatch({ type: "open", id: "other" });
    expect(
      TranscriptActivity.imageReferences(restored.view().messages)[0]?.(
        pathDigest
      )
    ).toBeUndefined();
  });

  it.each(["codex", "claude"] as const)(
    "opens a %s session only on Send when no chat window has been presented",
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
      expect(peer.prompt).toHaveBeenCalledExactlyOnceWith(
        "hello",
        expect.any(String)
      );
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
      await w.dispatch({ type: "refresh" });
      expect(w.view()).toMatchObject({
        status: "idle",
        draft: "try this",
        messages: [],
        error: signIn,
      });
      expect(peer.close).toHaveBeenCalledOnce();
    }
  );

  it("keeps a refused Claude draft when switching agents and waits for Send", async () => {
    const { w, launch } = fixture();
    const claude = agent();
    const codex = agent();
    await w.dispatch({ type: "select", agent: "claude" });
    claude.prompt.mockRejectedValueOnce(
      new LoginRequired("Sign-in unavailable")
    );
    await send(w, "read [notes](./notes.md)");
    expect(w.view()).toMatchObject({
      status: "idle",
      draft: "read [notes](./notes.md)",
      messages: [],
      error: "Sign-in unavailable",
    });
    await w.dispatch({ type: "select", agent: "codex" });
    expect(w.view()).toMatchObject({
      agent: "codex",
      draft: "read [notes](./notes.md)",
      messages: [],
    });
    expect(w.view().error).toBeUndefined();
    expect(launch).toHaveBeenCalledTimes(1);
    expect(codex.prompt).not.toHaveBeenCalled();
    await w.dispatch({
      type: "send",
      chatId: w.view().chatId,
      text: w.view().draft,
    });
    await setImmediate();
    expect(codex.prompt).toHaveBeenCalledExactlyOnceWith(
      "read [notes](./notes.md)",
      expect.any(String)
    );
    expect(codex.start.mock.calls[0]?.[1]).toBeUndefined();
  });

  it("excludes declined text from the next session replay without losing a newer draft", async () => {
    const { w, open } = fixture();
    const peer = agent();
    await send(w, "inserted");
    const first = w.view().messages[0];
    const pending = peer.pending();
    await send(w, "refused");
    await draft(w, "newer draft");
    pending.reject(new PromptRejected("Declined"));
    await setImmediate();
    await w.close();
    const restored = open();
    const owner = agent();
    await restored.dispatch({
      type: "prepare",
      chatId: restored.view().chatId,
    });
    await setImmediate();
    expect(restored.view()).toMatchObject({
      status: "idle",
      draft: "newer draft",
    });
    expect(owner.start.mock.calls[0][2]).toEqual([
      { id: first.id, text: "inserted" },
    ]);
    expect(owner.prompt).not.toHaveBeenCalled();
  });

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
    expect(peer.prompt).toHaveBeenCalledExactlyOnceWith(
      "original request",
      expect.any(String)
    );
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
    expect(host.onLifecycle).not.toHaveBeenCalled();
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
    const original = w.view().agent;
    const changeAgent = {
      type: "select",
      agent: original === "claude" ? "codex" : "claude",
    } as const;
    await expect(w.dispatch(changeAgent)).rejects.toThrow("Agent busy");
    await expect(w.dispatch(command)).rejects.toThrow("Unconfirmed draft");
    const id = w.view().outgoing?.[0]?.id;
    expect(id).toBeTruthy();
    expect(w.view()).toMatchObject({
      draft: "",
      messages: [],
      outgoing: [{ id, text: "once", status: "sending" }],
      chats: [{ title: "once", draftOnly: false }],
    });
    expect(w.view().turnId).toBeUndefined();
    expect(host.onLifecycle).not.toHaveBeenCalled();
    await draft(w, "other");
    checked.resolve();
    await setImmediate();
    expect(w.view().status).toBe("running");
    expect(w.view().outgoing).toBeUndefined();
    expect(w.view().messages[0]).toMatchObject({
      id,
      role: "user",
      text: "once",
    });
    expect(w.view().draft).toBe("other");
    await expect(w.dispatch(changeAgent)).rejects.toThrow("Agent busy");
    expect(w.view().agent).toBe(original);
    await expect(w.dispatch(command)).rejects.toThrow("Unconfirmed draft");
    await expect(
      w.dispatch({ type: "archive", id: command.chatId })
    ).rejects.toThrow("Agent busy");
    await draft(w, "next");
    turn.resolve("completed");
    await setImmediate();
    expect(peer.prompt).toHaveBeenCalledExactlyOnceWith(
      "once",
      expect.any(String)
    );
    await expect(w.dispatch(changeAgent)).rejects.toThrow("Start a new chat");
    expect(w.view()).toMatchObject({
      agent: original,
      status: "idle",
      draft: "next",
    });
  });

  it.each(["stop", "failure", "restart"])(
    "keeps both drafts without replay after %s during startup",
    async (reason) => {
      const { w, host, open } = fixture();
      const checked = Promise.withResolvers<void>();
      host.check.mockReturnValueOnce(checked.promise);
      const peer = agent();
      await send(w, "original");
      const { chatId, outgoing } = w.view();
      const id = outgoing![0].id;
      await draft(w, "newer");
      if (reason === "stop") await w.dispatch({ type: "stop", chatId });
      if (reason === "failure") {
        checked.reject(new Error("Could not connect"));
        await setImmediate();
      }
      await w.close();
      checked.resolve();
      await setImmediate();
      const reopened = open();
      expect(reopened.view()).toMatchObject({
        status: "idle",
        draft: "newer",
        messages: [],
        outgoing: [{ id, text: "original", status: "failed" }],
      });
      const edit = { type: "outgoing", change: "edit", chatId, id } as const;
      await expect(reopened.dispatch(edit)).rejects.toThrow(
        "Cannot change this message"
      );
      await draft(reopened, "");
      await reopened.dispatch(edit);
      expect(reopened.view().draft).toBe("original");
      expect(reopened.view().outgoing).toBeUndefined();
      expect(peer.prompt).not.toHaveBeenCalled();
    }
  );

  it("keeps a keystroke already in flight when Stop restores the previous message", async () => {
    const { w, host } = fixture();
    const checked = Promise.withResolvers<void>();
    host.check.mockReturnValueOnce(checked.promise);
    await send(w, "original");
    const { chatId } = w.view();
    await w.dispatch({ type: "stop", chatId });
    checked.resolve();
    expect(w.view().draft).toBe("original");
    await draft(w, "in flight");
    expect(w.view()).toMatchObject({
      draft: "in flight",
      outgoing: [{ text: "original", status: "failed" }],
    });
    const id = w.view().outgoing![0].id;
    await w.dispatch({ type: "outgoing", chatId, id, change: "dismiss" });
    expect(w.view().outgoing).toBeUndefined();
    expect(w.view().draft).toBe("in flight");
  });

  it("ignores a startup reply after Stop and keeps the draft", async () => {
    const { w } = fixture();
    const peer = agent();
    const ready = Promise.withResolvers<string>();
    peer.start.mockReturnValueOnce(ready.promise);
    await send(w, "request");
    await w.dispatch({ type: "stop", chatId: w.view().chatId });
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
    const { chatId, restoredDraftId } = w.view();
    await w.dispatch({
      type: "draft",
      chatId,
      restoredDraftId,
      text: "request edited",
    });
    expect(w.view().draft).toBe("request edited");
    expect(w.view().outgoing).toBeUndefined();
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
    await w.dispatch({ type: "model", chatId: w.view().chatId, id: "b" });
    expect(first.setChoice).toHaveBeenCalledExactlyOnceWith("model", "b");
    expect(w.view().models?.selected).toBe("b");
    await send(w, "follow-up");
    expect(first.start).toHaveBeenCalledOnce();
    expect(first.prompt.mock.calls).toEqual([
      ["first", w.view().messages[0].id],
      ["follow-up", w.view().messages[2].id],
    ]);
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
    expect(second.start).toHaveBeenCalledExactlyOnceWith(host.root, "session", [
      { id: w.view().messages[0].id, text: "first" },
      { id: w.view().messages[2].id, text: "follow-up" },
    ]);
    expect(second.prompt).toHaveBeenCalledExactlyOnceWith(
      "resume",
      expect.any(String)
    );
    expect(restored.view().models?.selected).toBe("b");
  });

  it("keeps live question answers scoped to the chat and out of saved history", async () => {
    const { w, host } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "edit");
    const question = { id: "q1", questions: [{ question: "Pick a clip" }] };
    const action = {
      type: "answerQuestion" as const,
      id: "q1",
      chatId: w.view().chatId,
      answers: [["private choice"]],
    };
    peer.emit({ type: "question", question });
    expect(w.view().questions).toEqual([question]);
    await expect(w.dispatch({ ...action, chatId: "other" })).rejects.toThrow(
      "Question expired"
    );
    await w.dispatch(action);
    expect(peer.answerQuestion).toHaveBeenCalledExactlyOnceWith(
      "q1",
      action.answers
    );
    peer.emit({
      type: "questionClosed",
      id: question.id,
      answers: action.answers,
    });
    expect(w.view().questions).toBeUndefined();
    await expect(w.dispatch(action)).rejects.toThrow("Question expired");
    turn.resolve("completed");
    await setImmediate();
    const history = readFileSync(host.file, "utf8");
    expect(history).not.toContain("private choice");
    expect(history).not.toContain("Pick a clip");
    expect(history).toContain("Answered");
  });

  it("expires a pending question if Stop overtakes the workspace check", async () => {
    const { w, host } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "edit");
    peer.emit({
      type: "question",
      question: { id: "q1", questions: [{ question: "Pick a clip" }] },
    });
    const check = Promise.withResolvers<void>();
    host.check.mockReturnValueOnce(check.promise);
    const decision = w.dispatch({
      type: "answerQuestion",
      chatId: w.view().chatId,
      id: "q1",
      answers: [["A"]],
    });
    await w.dispatch({ type: "stop", chatId: w.view().chatId });
    check.resolve();
    await expect(decision).rejects.toThrow("Question expired");
    expect(peer.answerQuestion).not.toHaveBeenCalled();
    turn.resolve("cancelled");
    await setImmediate();
    expect(w.view().questions).toBeUndefined();
  });

  it("routes an answer to the connected peer and clears the review on completion", async () => {
    const { w } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "edit");
    peer.emit({ type: "permission", permission: review });
    expect(w.view().permissions).toEqual([review]);
    await w.dispatch({ ...answer, chatId: w.view().chatId });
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
    const decision = w.dispatch({ ...answer, chatId: w.view().chatId });
    await w.dispatch({ type: "stop", chatId: w.view().chatId });
    check.resolve();
    await expect(decision).rejects.toThrow("Approval expired");
    expect(peer.answer).not.toHaveBeenCalled();
    expect(peer.cancel).toHaveBeenCalledOnce();
    turn.resolve("cancelled");
    await setImmediate();
    expect(w.view()).toMatchObject({ status: "idle", permissions: [] });
    await expect(
      w.dispatch({ ...answer, chatId: w.view().chatId })
    ).rejects.toThrow("Approval expired");
  });

  it("does not attach a retired peer's updates to the next prompt in the same chat", async () => {
    const { w } = fixture();
    const old = agent();
    const turn = old.pending();
    await send(w, "first");
    await w.dispatch({ type: "stop", chatId: w.view().chatId });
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
    peer.setChoice.mockReturnValueOnce(changed.promise);
    const switching = w.dispatch({
      type: "model",
      chatId: w.view().chatId,
      id: "b",
    });
    await setImmediate();
    await expect(
      w.dispatch({ type: "send", chatId: w.view().chatId, text: "next" })
    ).rejects.toThrow(/busy|model|draft/i);
    changed.resolve();
    await switching;
    expect(peer.prompt).toHaveBeenCalledExactlyOnceWith(
      "first",
      expect.any(String)
    );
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

describe("AcpWorkspace local chat list", () => {
  it("keeps existing drafts and named empty chats, reusing only an unused chat on New", async () => {
    const { w, open, launch } = fixture();
    const initial = w.view().chatId;
    await w.dispatch({ type: "new", agent: "claude" });
    expect(w.view()).toMatchObject({ chatId: initial, agent: "claude" });
    await draft(w, "unfinished");
    await w.dispatch({ type: "new", agent: "codex" });
    const named = w.view().chatId;
    await w.dispatch({ type: "rename", id: named, title: " Future project " });
    await w.dispatch({ type: "new", agent: "codex" });
    const unused = w.view().chatId;
    await w.dispatch({ type: "new", agent: "codex" });
    expect(w.view().chatId).toBe(unused);
    expect(w.view().chats).toHaveLength(3);
    await w.dispatch({ type: "open", id: initial });
    expect(w.view().draft).toBe("unfinished");
    await w.dispatch({ type: "new", agent: "claude" });
    expect(w.view()).toMatchObject({
      chatId: unused,
      agent: "claude",
      draft: "",
    });
    await w.close();
    const restored = open();
    expect(restored.view().chats).toEqual(w.view().chats);
    await restored.dispatch({ type: "open", id: initial });
    expect(restored.view().draft).toBe("unfinished");
    expect(launch).not.toHaveBeenCalled();
  });

  it("keeps a reused draft readable after a refused first turn and a change of agent", async () => {
    const { w, open } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "first");
    const { chatId, models } = w.view();
    peer.emit({
      type: "models",
      models: models!,
      mode: {
        selected: "agent",
        options: [
          { id: "agent", name: "Ask" },
          { id: "read-only", name: "Read only" },
        ],
      },
    });
    await w.dispatch({ type: "mode", agent: "codex", chatId, id: "read-only" });
    turn.reject(new PromptRejected("Declined"));
    await setImmediate();
    await w.dispatch({
      type: "draft",
      chatId,
      text: "",
      restoredDraftId: w.view().restoredDraftId,
    });
    await w.dispatch({ type: "new", agent: "claude" });
    await w.close();
    expect(open().view()).toMatchObject({ chatId, agent: "claude", draft: "" });
  });

  it("acknowledges only the displayed revision and preserves later replies and manual marks", async () => {
    const { w, open } = fixture();
    const peer = agent();
    const first = peer.pending();
    await send(w, "One");
    peer.emit({ type: "text", text: "First reply" });
    first.resolve("completed");
    await setImmediate();
    const old = displayed(w);
    expect(old.replyId).toBe(w.view().messages.at(-1)?.id);
    const second = peer.pending();
    await send(w, "Two");
    expect(displayed(w)).toEqual(old);
    peer.emit({ type: "text", text: "Second reply" });
    second.resolve("completed");
    await setImmediate();
    const latest = displayed(w);
    expect(latest.replyId).not.toBe(old.replyId);
    await w.dispatch(old);
    await w.dispatch({ ...latest, replyId: old.replyId });
    await w.dispatch({ ...latest, chatId: "elsewhere" });
    expect(displayed(w)).toEqual(latest);
    await w.dispatch({ type: "unread", id: old.chatId });
    const manual = displayed(w);
    expect(manual.revision).toBeGreaterThan(latest.revision);
    await w.dispatch(latest);
    expect(displayed(w)).toEqual(manual);
    await w.handoff({ type: "grida", chatId: old.chatId });
    await w.handoff({ type: "open", id: old.chatId });
    expect(w.present().readState?.unread).toBe(true);
    await w.close();
    const restored = open();
    expect(displayed(restored)).toEqual(manual);
    await restored.dispatch(manual);
    expect(restored.view().readState?.unread).toBe(false);
    expect(restored.view().chats[0].unread).toBe(false);
  });

  it("persists title, archive and unread locally without disconnecting or moving the selected chat", async () => {
    const { w, open } = fixture();
    const id = w.view().chatId;
    const peer = agent();
    await send(w, "First   question");
    const time = w.view().chats[0].updatedAtMs;
    await w.dispatch({
      type: "rename",
      id,
      title: "   " + "🎨".repeat(260) + "  ",
    });
    await w.dispatch({ type: "archive", id });
    await w.dispatch({ type: "unread", id });
    expect(w.view().chatId).toBe(id);
    expect(w.view().chats[0]).toMatchObject({
      title: "🎨".repeat(256),
      archived: true,
      unread: true,
      updatedAtMs: time,
    });
    expect(peer.close).not.toHaveBeenCalled();
    expect(peer.prompt).toHaveBeenCalledOnce();
    await w.close();
    const restored = open();
    expect(restored.view().chats).toEqual(w.view().chats);
    await restored.dispatch({ type: "open", id });
    await restored.dispatch(displayed(restored));
    expect(restored.view().chats[0]).toMatchObject({
      unread: false,
      archived: true,
    });
    await restored.dispatch({ type: "restore", id });
    await restored.dispatch({ type: "rename", id, title: "  " });
    expect(restored.view().chats[0]).toMatchObject({
      title: "First question",
      archived: false,
      updatedAtMs: time,
    });
  });

  it("keeps archived drafts readable but refuses a send until restored", async () => {
    const { w, launch } = fixture();
    const id = w.view().chatId;
    await w.dispatch({ type: "draft", chatId: id, text: "Hold" });
    await w.dispatch({ type: "archive", id });
    await expect(
      w.dispatch({ type: "send", chatId: id, text: "Hold" })
    ).rejects.toThrow("Unconfirmed draft");
    await expect(w.dispatch({ type: "prepare", chatId: id })).rejects.toThrow(
      "Inactive chat"
    );
    expect(w.view().draft).toBe("Hold");
    expect(launch).not.toHaveBeenCalled();
  });

  it("sorts by draft and turn activity independently of navigation or metadata, leaving legacy chats undated", async () => {
    const { host, open } = fixture();
    const file = host.file + ".legacy";
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        chats: [{ id: "legacy", agent: "codex", draft: "old", messages: [] }],
      }),
      { mode: 0o600 }
    );
    const w = open(file);
    await w.dispatch({ type: "rename", id: "legacy", title: "Older" });
    expect(w.view().chats[0].updatedAtMs).toBeUndefined();
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    onTestFinished(() => {
      clock.mockRestore();
    });
    await w.dispatch({ type: "new", agent: "codex" });
    const first = w.view().chatId;
    await draft(w, "draft");
    clock.mockReturnValue(2000);
    await w.dispatch({ type: "new", agent: "claude" });
    const second = w.view().chatId;
    const peer = agent();
    const turn = peer.pending();
    await send(w, "reply");
    expect(w.view().chats[0].updatedAtMs).toBe(2000);
    clock.mockReturnValue(3000);
    turn.resolve("completed");
    await setImmediate();
    clock.mockReturnValue(4000);
    await w.dispatch({ type: "unread", id: first });
    await w.dispatch({ type: "open", id: first });
    expect(w.view().chatId).toBe(first);
    await w.dispatch(displayed(w));
    expect(w.view().chats.map((c) => [c.id, c.updatedAtMs])).toEqual([
      [second, 3000],
      [first, 1000],
      ["legacy", undefined],
    ]);
    expect(w.view().chats[1].unread).toBe(false);
    await draft(w, "updated draft");
    expect(w.view().chats[0]).toMatchObject({ id: first, updatedAtMs: 4000 });
    await w.close();
    expect(open(file).view().chats).toEqual(w.view().chats);
  });

  it("deletes only the requested local record and keeps the current draft or selects an unarchived replacement", async () => {
    const { w, launch, open } = fixture();
    const old = w.view().chatId;
    await draft(w, "old");
    await w.dispatch({ type: "new", agent: "claude" });
    const keep = w.view().chatId;
    await draft(w, "keep this");
    await w.dispatch({ type: "archive", id: old });
    await w.dispatch({ type: "new", agent: "codex" });
    const active = w.view().chatId;
    const peer = agent();
    await send(w, "sent");
    await w.dispatch({ type: "rename", id: keep, title: "Updated" });
    await w.dispatch({ type: "delete", id: old });
    expect(w.view().chatId).toBe(active);
    expect(peer.close).not.toHaveBeenCalled();
    await w.dispatch({ type: "delete", id: active });
    expect(peer.close).toHaveBeenCalledOnce();
    expect(w.view()).toMatchObject({
      chatId: keep,
      draft: "keep this",
      chats: [{ id: keep, title: "Updated" }],
    });
    await w.close();
    const restored = open();
    expect(restored.view().chats).toEqual(w.view().chats);
    await restored.dispatch({ type: "delete", id: keep });
    expect(restored.view().chatId).not.toBe(keep);
    expect(restored.view()).toMatchObject({
      agent: "claude",
      draft: "",
      messages: [],
      chats: [{ title: "" }],
    });
    await expect(restored.dispatch({ type: "open", id: old })).rejects.toThrow(
      "Unknown chat"
    );
    expect(launch).toHaveBeenCalledOnce();
    expect(peer.prompt).toHaveBeenCalledOnce();
  });

  it("does not hide or discard unresolved work, even after a switch", async () => {
    const { w } = fixture();
    const peer = agent();
    const turn = peer.pending();
    const id = w.view().chatId;
    await send(w, "try");
    await expect(w.dispatch({ type: "delete", id })).rejects.toThrow(
      "Agent busy"
    );
    turn.reject(new Error("peer lost"));
    await setImmediate();
    expect(w.view().status).toBe("uncertain");
    await expect(w.dispatch({ type: "archive", id })).rejects.toThrow(
      "Keep this chat"
    );
    await w.dispatch({ type: "new", agent: "claude" });
    await expect(w.dispatch({ type: "delete", id })).rejects.toThrow(
      "Keep this chat"
    );
    await w.dispatch({ type: "open", id });
    expect(w.view().status).toBe("uncertain");
  });

  it("keeps the selected chat, title and draft if the changed list cannot be saved", async () => {
    const { host, open } = fixture();
    const w = open(join(host.file, "missing", "history.json"));
    await draft(w, "unsaved");
    const { chatId: id, chats } = w.view();
    await expect(
      w.dispatch({ type: "rename", id, title: "Another" })
    ).rejects.toThrow("Could not save");
    await expect(w.dispatch({ type: "delete", id })).rejects.toThrow(
      "Could not save"
    );
    await expect(w.dispatch({ type: "new", agent: "claude" })).rejects.toThrow(
      "Could not save"
    );
    expect(w.view()).toMatchObject({
      chatId: id,
      chats,
      draft: "unsaved",
      error: expect.stringMatching(/save/),
    });
  });
});

describe("Local account usage", () => {
  const balance = {
    pools: [
      {
        poolId: "account",
        label: "Credits",
        meters: [{ meterId: "balance", remaining: 12.5, unit: "credits" }],
      },
    ],
  };

  it("publishes models before a slow quota preview, then shares the snapshot without writing history", async () => {
    const { w, host } = fixture();
    const ready = Promise.withResolvers<void>();
    const probe = agent(ready.promise);
    w.present();
    await setImmediate();
    expect(w.view()).toMatchObject({
      loadingModels: false,
      models: { selected: "a" },
    });
    expect(w.view().quota).toBeUndefined();
    expect(probe.close).not.toHaveBeenCalled();
    probe.emit({ type: "quota", quota: balance });
    ready.resolve();
    await setImmediate();
    expect(probe.close).toHaveBeenCalledOnce();
    expect(w.present().quota).toEqual(balance);
    expect(w.view().messages).toEqual([]);
    expect(existsSync(host.file)).toBe(false);
    expect(probe.start).not.toHaveBeenCalled();
    expect(probe.prompt).not.toHaveBeenCalled();
    await draft(w, "Keep writing");
    await w.close();
    expect(readFileSync(host.file, "utf8")).not.toContain("Credits");
  });

  it("ignores a preview that belongs to another agent while keeping the draft", async () => {
    const { w } = fixture();
    const pending = Promise.withResolvers<void>();
    const old = agent(pending.promise);
    w.present();
    await setImmediate();
    await draft(w, "Notes");
    agent();
    await w.dispatch({ type: "select", agent: "claude" });
    old.emit({ type: "quota", quota: balance });
    pending.resolve();
    await setImmediate();
    expect(w.view().quota).toBeUndefined();
    expect(w.view()).toMatchObject({
      agent: "claude",
      draft: "Notes",
      loadingModels: false,
    });
    expect(old.close).toHaveBeenCalledOnce();
  });

  it("does not let a preview delay sending or replace a live peer's quota", async () => {
    const { w } = fixture();
    const ready = Promise.withResolvers<void>();
    const probe = agent(ready.promise);
    w.present();
    await setImmediate();
    const live = agent();
    await send(w, "Now");
    expect(live.prompt).toHaveBeenCalledOnce();
    live.emit({ type: "quota", quota: balance });
    probe.emit({ type: "quota", quota: { pools: [] } });
    ready.resolve();
    await setImmediate();
    expect(w.view().quota).toEqual(balance);
    live.emit({ type: "usage", used: 25, size: 100 });
    live.emit({ type: "quota", quota: { pools: [] } });
    expect(w.view().quota).toBeUndefined();
    expect(w.view().usage).toEqual({ used: 25, size: 100 });
    live.emit({ type: "quota", quota: balance });
    agent();
    await w.dispatch({ type: "new", agent: "codex" });
    live.emit({ type: "quota", quota: balance });
    expect(w.view().quota).toBeUndefined();
  });

  it("expires only elapsed windows and refreshes independently of context and the popover", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const { w } = fixture();
      const peer = agent();
      await w.dispatch({ type: "prepare", chatId: w.view().chatId });
      await setImmediate();
      peer.emit({
        type: "quota",
        quota: {
          pools: [
            ...balance.pools,
            {
              poolId: "plan",
              meters: [
                {
                  meterId: "short",
                  usedPercent: 90,
                  resetsAt: Date.now() + 1000,
                },
              ],
            },
          ],
        },
      });
      expect(w.view().quota?.pools).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1000);
      expect(w.view().quota).toEqual(balance);
      expect(peer.refreshQuota).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(61_000);
      await w.dispatch({ type: "refresh", installationsOnly: true });
      expect(peer.refreshQuota).toHaveBeenCalledOnce();
      await w.dispatch({ type: "refresh" });
      expect(peer.refreshQuota).toHaveBeenCalledTimes(2);
      expect(peer.prompt).not.toHaveBeenCalled();
      await w.close();
      expect(w.view().quota).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a failed quota read on focus but leaves an empty preview alone until a session opens", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { w, launch } = fixture();
      agent();
      w.present();
      await setImmediate();
      expect(w.view().models?.selected).toBe("a");
      await w.dispatch({ type: "refresh" });
      expect(launch).toHaveBeenCalledOnce();
      vi.setSystemTime(Date.now() + 61_000);
      await w.dispatch({ type: "refresh", installationsOnly: true });
      expect(launch).toHaveBeenCalledOnce();
      const ready = Promise.withResolvers<void>();
      const retry = agent(ready.promise);
      await w.dispatch({ type: "refresh" });
      await setImmediate();
      expect(retry.preview).toHaveBeenCalledOnce();
      retry.emit({ type: "quota", quota: { pools: [] } });
      ready.resolve();
      await setImmediate();
      vi.setSystemTime(Date.now() + 61_000);
      await w.dispatch({ type: "refresh" });
      await setImmediate();
      expect(launch).toHaveBeenCalledTimes(2);
      expect(retry.start).not.toHaveBeenCalled();
      expect(w.view().quota).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears preview usage when an installation disappears", async () => {
    const { w } = fixture();
    const ready = Promise.withResolvers<void>();
    const probe = agent(ready.promise);
    w.present();
    await setImmediate();
    probe.emit({ type: "quota", quota: balance });
    ready.resolve();
    await setImmediate();
    expect(w.view().quota).toEqual(balance);
    vi.mocked(AcpProcess.discover).mockImplementation(() => undefined);
    await w.dispatch({ type: "refresh", installationsOnly: true });
    expect(w.view().quota).toBeUndefined();
  });
});

describe("local model picker", () => {
  it("previews once per presented chat, with no session or history write, and validates live settings before a change", async () => {
    const { w, host, launch } = fixture();
    const probe = agent();
    expect(w.present()).toMatchObject({
      status: "idle",
      loadingModels: true,
      preparing: false,
    });
    const { chatId } = w.present();
    await setImmediate();
    expect(probe.preview).toHaveBeenCalledExactlyOnceWith(host.root, undefined);
    expect(probe.start).not.toHaveBeenCalled();
    expect(probe.prompt).not.toHaveBeenCalled();
    expect(probe.close).toHaveBeenCalledOnce();
    expect(w.present()).toMatchObject({
      loadingModels: false,
      models: { selected: "a" },
      messages: [],
    });
    expect(existsSync(host.file)).toBe(false);
    expect(launch).toHaveBeenCalledOnce();
    const live = agent();
    await draft(w, "pending");
    await w.dispatch({ type: "model", id: "b", chatId });
    expect(live.start).toHaveBeenCalledOnce();
    expect(live.setChoice).toHaveBeenCalledExactlyOnceWith("model", "b");
    expect(live.prompt).not.toHaveBeenCalled();
    expect(w.view()).toMatchObject({
      models: { selected: "b" },
      draft: "pending",
    });
    await send(w, "pending");
    expect(live.prompt).toHaveBeenCalledOnce();
    expect(launch).toHaveBeenCalledTimes(2);
    expect(live.start).toHaveBeenCalledOnce();
  });

  it("notices a missing or upgraded installation and only replaces the affected preview", async () => {
    const { w, launch, host } = fixture();
    const scan = { type: "refresh", installationsOnly: true } as const;
    const discover = vi.mocked(AcpProcess.discover);
    const installed = discover.getMockImplementation()!;
    const first = agent();
    w.present();
    await setImmediate();
    await draft(w, "keep me");
    host.publish.mockClear();
    await w.dispatch({ type: "refresh" });
    expect(host.publish).not.toHaveBeenCalled();
    discover.mockImplementation((agent, ...rest) =>
      agent === "claude" ? undefined : installed(agent, ...rest)
    );
    await w.dispatch(scan);
    expect(w.view().agents[1].available).toBe(false);
    expect(w.view().models?.selected).toBe("a");
    expect(launch).toHaveBeenCalledOnce();
    discover.mockImplementation(() => undefined);
    await w.dispatch(scan);
    expect(w.view().models).toBeUndefined();
    expect(w.view().agents[0]).toMatchObject({
      available: false,
      reason: "Codex not found.",
    });
    discover.mockImplementation(installed);
    const returned = agent();
    await w.dispatch(scan);
    await setImmediate();
    expect(returned.preview).toHaveBeenCalledOnce();
    const upgraded = agent();
    discover.mockImplementation((agent, ...rest) => ({
      ...installed(agent, ...rest)!,
      identity: agent + "-next",
    }));
    await w.dispatch({ type: "refresh" });
    await setImmediate();
    expect(upgraded.preview).toHaveBeenCalledOnce();
    expect(w.view()).toMatchObject({
      draft: "keep me",
      agent: "codex",
      messages: [],
      models: { selected: "a" },
    });
    for (const peer of [first, returned, upgraded]) {
      expect(peer.start).not.toHaveBeenCalled();
      expect(peer.prompt).not.toHaveBeenCalled();
    }
  });

  it("keeps the connected session usable when its CLI disappears", async () => {
    const { w, launch } = fixture();
    const peer = agent();
    await send(w, "hello");
    vi.mocked(AcpProcess.discover).mockReturnValue(undefined);
    await w.dispatch({ type: "refresh" });
    expect(
      w.view().agents.find((a) => a.agent === w.view().agent)?.available
    ).toBe(true);
    await send(w, "next");
    expect(launch).toHaveBeenCalledOnce();
    expect(peer.prompt).toHaveBeenCalledTimes(2);
    expect(peer.close).not.toHaveBeenCalled();
    await w.dispatch({ type: "new", agent: "codex" });
    expect(w.view().agents.every((a) => !a.available)).toBe(true);
  });

  it("rejects obsolete preview choices when the live session no longer advertises them", async () => {
    const { w } = fixture();
    const preview = agent();
    preview.preview.mockResolvedValueOnce({
      models: {
        selected: "a",
        options: [
          { id: "a", name: "A" },
          { id: "gone", name: "Removed" },
        ],
      },
    });
    const { chatId } = w.present();
    await setImmediate();
    const live = agent();
    await w.dispatch({ type: "model", chatId, id: "gone" });
    expect(live.setChoice).not.toHaveBeenCalled();
    expect(live.prompt).not.toHaveBeenCalled();
    expect(w.view()).toMatchObject({
      models: { selected: "a" },
      error: "That choice is no longer available.",
    });
  });

  it("lets typing, switching agents and Send overtake background probes and ignores late replies", async () => {
    const { w, launch } = fixture();
    const pending =
      Promise.withResolvers<Awaited<ReturnType<AcpClient["preview"]>>>();
    const first = agent();
    first.preview.mockReturnValueOnce(pending.promise);
    const { chatId } = w.present();
    await setImmediate();
    await draft(w, "keep this");
    const second = agent();
    second.preview.mockReturnValueOnce(pending.promise);
    await w.dispatch({ type: "select", agent: "claude" });
    await setImmediate();
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.preview).toHaveBeenCalledOnce();
    expect(w.view()).toMatchObject({
      chatId,
      agent: "claude",
      status: "idle",
      loadingModels: true,
      draft: "keep this",
    });
    const live = agent();
    await send(w, "keep this");
    expect(second.close).toHaveBeenCalledOnce();
    expect(live.prompt).toHaveBeenCalledExactlyOnceWith(
      "keep this",
      expect.any(String)
    );
    pending.resolve({ models: { selected: "old", options: [] } });
    await setImmediate();
    expect(w.present()).toMatchObject({
      agent: "claude",
      loadingModels: false,
      models: { selected: "a" },
    });
    expect(launch.mock.calls.map((call) => call[4].kind)).toEqual([
      "preview",
      "preview",
      "session",
    ]);
    expect(launch.mock.calls.map(([i]) => i.agent)).toEqual([
      "codex",
      "claude",
      "claude",
    ]);
  });

  it("does not open sessions or retry failed discovery on window handoff, and retries after refresh", async () => {
    const { w, launch } = fixture();
    const first = agent();
    first.preview.mockRejectedValueOnce(new Error("private error"));
    w.present();
    await setImmediate();
    expect(w.present().error).toBeUndefined();
    expect(w.present().loadingModels).toBe(false);
    expect(launch).toHaveBeenCalledOnce();
    expect(first.close).toHaveBeenCalledOnce();
    await w.dispatch({ type: "refresh", installationsOnly: true });
    expect(launch).toHaveBeenCalledOnce();
    const next = agent();
    await w.dispatch({ type: "refresh" });
    await setImmediate();
    expect(next.preview).toHaveBeenCalledOnce();
    expect(w.present().models?.selected).toBe("a");
  });

  it("previews a saved session by ID, skips archived conversations and cancels on close", async () => {
    const { w, open, host } = fixture();
    agent();
    await send(w, "a real turn");
    const id = w.view().chatId;
    await w.dispatch({ type: "archive", id });
    await w.close();
    const restored = open();
    const pending =
      Promise.withResolvers<Awaited<ReturnType<AcpClient["preview"]>>>();
    const probe = agent();
    probe.preview.mockReturnValueOnce(pending.promise);
    expect(restored.present().loadingModels).toBe(false);
    await restored.dispatch({ type: "restore", id });
    await setImmediate();
    expect(probe.preview).toHaveBeenCalledExactlyOnceWith(host.root, "session");
    expect(probe.start).not.toHaveBeenCalled();
    await restored.close();
    expect(probe.close).toHaveBeenCalledOnce();
    pending.resolve({ models: { selected: "stale", options: [] } });
    await setImmediate();
    expect(restored.view().models).toBeUndefined();
  });

  it("does not preview an unverified workspace or an uncertain turn", async () => {
    const { w, open, host, launch } = fixture();
    host.check.mockRejectedValueOnce(new Error("Root changed"));
    w.present();
    await setImmediate();
    expect(launch).not.toHaveBeenCalled();
    const peer = agent();
    peer.prompt.mockRejectedValueOnce(new Error("Lost delivery"));
    await send(w, "inspect");
    await w.close();
    const restored = open();
    expect(restored.present()).toMatchObject({
      status: "uncertain",
      loadingModels: false,
    });
    await setImmediate();
    expect(launch).toHaveBeenCalledOnce();
  });

  it("opens with no prompt, configures the session and reuses it for the first Send", async () => {
    const { w, host, launch } = fixture();
    const peer = agent();
    const chatId = w.view().chatId;
    await draft(w, "not sent");
    await w.dispatch({ type: "prepare", chatId });
    await setImmediate();
    expect(peer.start).toHaveBeenCalledExactlyOnceWith(
      host.root,
      undefined,
      []
    );
    expect(peer.prompt).not.toHaveBeenCalled();
    expect(w.view()).toMatchObject({
      status: "idle",
      preparing: false,
      draft: "not sent",
      messages: [],
      models: { selected: "a" },
    });
    expect(
      JSON.parse(readFileSync(host.file, "utf8")).chats[0].peer
    ).toBeUndefined();
    await w.dispatch({ type: "prepare", chatId });
    await w.dispatch({ type: "model", id: "b", chatId });
    const choices = (selected: string, ids: string[]) => ({
      selected,
      options: ids.map((id) => ({ id, name: id })),
    });
    const publish = (effort: string, speed: string) =>
      peer.emit({
        type: "models",
        models: choices("b", ["a", "b"]),
        effort: choices(effort, ["low", "max"]),
        speed: choices(speed, ["on", "off"]),
      });
    publish("low", "off");
    peer.setChoice.mockImplementationOnce(async (_key, id) =>
      publish(id, "off")
    );
    peer.setChoice.mockImplementationOnce(async (_key, id) =>
      publish("max", id)
    );
    await w.dispatch({ type: "effort", id: "max", chatId });
    await w.dispatch({ type: "speed", id: "on", chatId });
    expect(w.view()).toMatchObject({
      effort: { selected: "max" },
      speed: { selected: "on" },
      models: { selected: "b" },
    });
    await w.dispatch({ type: "send", chatId, text: "not sent" });
    await setImmediate();
    expect(launch).toHaveBeenCalledOnce();
    expect(peer.start).toHaveBeenCalledOnce();
    expect(peer.prompt).toHaveBeenCalledExactlyOnceWith(
      "not sent",
      expect.any(String)
    );
    expect(JSON.parse(readFileSync(host.file, "utf8")).chats[0].peer).toBe(
      "session"
    );
  });
  it("keeps drafts editable while reading choices, supports Stop and drops retired responses", async () => {
    const { w } = fixture();
    const peer = agent();
    const pending = Promise.withResolvers<string>();
    peer.start.mockReturnValueOnce(pending.promise);
    const chatId = w.view().chatId;
    await w.dispatch({ type: "prepare", chatId });
    await setImmediate();
    expect(w.view().preparing).toBe(true);
    await draft(w, "keep typing");
    await expect(
      w.dispatch({ type: "send", chatId, text: "keep typing" })
    ).rejects.toThrow("Unconfirmed draft");
    await w.dispatch({ type: "stop", chatId: w.view().chatId });
    pending.resolve("retired");
    peer.emit({ type: "models", models: { selected: "stale", options: [] } });
    await setImmediate();
    expect(w.view()).toMatchObject({
      preparing: false,
      draft: "keep typing",
      messages: [],
      status: "idle",
    });
    expect(w.view().models).toBeUndefined();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(peer.prompt).not.toHaveBeenCalled();
  });
  it("starts a fresh connection after switching agents and rejects stale settings", async () => {
    const { w, launch } = fixture();
    const { chatId } = w.view();
    const peer = agent();
    await expect(
      w.dispatch({ type: "prepare", chatId: "different" })
    ).rejects.toThrow("Inactive chat");
    expect(launch).not.toHaveBeenCalled();
    await w.dispatch({ type: "prepare", chatId });
    await setImmediate();
    await expect(
      w.dispatch({ type: "model", chatId: "old", id: "b" })
    ).rejects.toThrow("Connect first");
    await expect(
      w.dispatch({ type: "effort", chatId, id: "b" })
    ).rejects.toThrow("Unavailable choice");
    await expect(
      w.dispatch({ type: "speed", chatId, id: "on" })
    ).rejects.toThrow("Unavailable choice");
    await expect(
      w.dispatch({ type: "model", chatId, id: "bogus" })
    ).rejects.toThrow("Unavailable choice");
    expect(peer.setChoice).not.toHaveBeenCalled();
    await w.dispatch({ type: "select", agent: "claude" });
    expect(peer.close).toHaveBeenCalledOnce();
    expect(w.view().models).toBeUndefined();
    const claude = agent();
    await w.dispatch({ type: "prepare", chatId });
    await setImmediate();
    expect(launch.mock.calls.at(-1)?.[0].agent).toBe("claude");
    expect(claude.start).toHaveBeenCalledOnce();
    expect(claude.prompt).not.toHaveBeenCalled();
  });
  it("keeps the last reported selection and draft if a session rejects a change", async () => {
    const { w } = fixture();
    const peer = agent();
    const { chatId } = w.view();
    await draft(w, "note");
    await w.dispatch({ type: "prepare", chatId });
    await setImmediate();
    peer.setChoice.mockRejectedValueOnce(new ClientError("Rejected"));
    await w.dispatch({ type: "model", chatId, id: "b" });
    expect(w.view()).toMatchObject({
      models: { selected: "a" },
      draft: "note",
      error: "Rejected",
    });
    await w.dispatch({ type: "model", chatId, id: "b" });
    expect(w.view().error).toBeUndefined();
    expect(w.view().models?.selected).toBe("b");
  });
});

describe("local chat branches and transcript", () => {
  async function source() {
    const f = fixture();
    const peer = agent();
    await send(f.w, "first");
    await send(f.w, "second");
    const { chatId, messages } = f.w.view();
    const messageId = messages[2].id;
    peer.emit({
      type: "forkPoints",
      points: [{ before: messageId, cursorId: "opaque" }],
    });
    peer.emit({
      type: "rewindPoints",
      points: [{ before: messageId, cursorId: "revise-second" }],
    });
    const edit = {
      type: "revise",
      chatId,
      messageId,
      text: "replacement",
    } as const;
    return { ...f, peer, chatId, messages, messageId, edit };
  }

  it("restores a full fork separately from its original and consumes only the slash command", async () => {
    const { w, peer, chatId, messages, open, host } = await source();
    await draft(w, "/fork");
    await expect(
      w.dispatch({ type: "send", chatId, text: "/fork" })
    ).rejects.toThrow("Use Fork chat");
    await w.dispatch({ type: "fork", chatId, command: true });
    expect(peer.fork).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(peer.prompt).toHaveBeenCalledTimes(2);
    const branchId = w.view().chatId;
    expect(branchId).not.toBe(chatId);
    expect(w.view()).toMatchObject({
      parentChatId: chatId,
      draft: "",
      messages,
      permissions: [],
    });
    expect(peer.close).toHaveBeenCalledOnce();
    await w.close();
    const restored = open();
    const child = agent();
    await send(restored, "follow up");
    expect(child.start).toHaveBeenCalledExactlyOnceWith(
      host.root,
      "branch",
      expect.any(Array)
    );
    expect(child.prompt).toHaveBeenCalledOnce();
    await restored.dispatch({ type: "open", id: chatId });
    expect(restored.view()).toMatchObject({ draft: "", messages });
    await restored.dispatch({ type: "delete", id: chatId });
    expect(restored.view()).toMatchObject({ chatId: branchId });
    expect(restored.view().messages).toHaveLength(6);
  });

  it("forks after a reply without copying or sending the source draft", async () => {
    const { w, peer, chatId, messages } = await source();
    await draft(w, "my original draft");
    await w.dispatch({ type: "fork", chatId, messageId: messages[1].id });
    expect(peer.fork).toHaveBeenCalledExactlyOnceWith("opaque");
    expect(w.view()).toMatchObject({
      draft: "",
      messages: messages.slice(0, 2),
      parentChatId: chatId,
    });
    expect(peer.prompt).toHaveBeenCalledTimes(2);
    await w.dispatch({ type: "open", id: chatId });
    expect(w.view()).toMatchObject({ draft: "my original draft", messages });
  });

  it("never substitutes a new session for a missing first-message cursor", async () => {
    const { w, peer, chatId, messages, edit, launch } = await source();
    const first = { ...edit, messageId: messages[0].id };
    await expect(w.dispatch(first)).rejects.toThrow("Cannot edit");
    expect(peer.rewind).not.toHaveBeenCalled();
    peer.emit({
      type: "rewindPoints",
      points: [{ before: first.messageId, cursorId: "first" }],
    });
    await w.dispatch(first);
    await setImmediate();
    expect(peer.rewind).toHaveBeenCalledExactlyOnceWith("first");
    expect(peer.fork).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledOnce();
    expect(w.view().chatId).toBe(chatId);
    expect(w.view().messages.map((m) => m.text)).toEqual(["replacement", ""]);
  });

  it("replaces an earlier turn and its suffix on the same peer, retaining the prefix and composer draft", async () => {
    const { w, peer, chatId, messages, host, edit, open } = await source();
    await send(w, "third");
    const stale = displayed(w);
    const previous = host.onLifecycle.mock.calls.at(-1)![1];
    await draft(w, "draft");
    const response = peer.pending();
    await w.dispatch(edit);
    expect(previous()).toBe(false);
    expect(peer.rewind).toHaveBeenCalledExactlyOnceWith("revise-second");
    expect(peer.start).toHaveBeenCalledOnce();
    expect(peer.fork).not.toHaveBeenCalled();
    expect(peer.prompt).toHaveBeenCalledTimes(4);
    expect(peer.prompt).toHaveBeenLastCalledWith(
      "replacement",
      w.view().turnId
    );
    expect(w.view()).toMatchObject({
      chatId,
      draft: "draft",
      status: "running",
      readState: { unread: false, replyId: null },
    });
    expect(w.view().messages.slice(0, 2)).toEqual(messages.slice(0, 2));
    expect(w.view().messages[2].id).not.toBe(edit.messageId);
    peer.emit({ type: "text", text: "updated" });
    response.resolve("completed");
    await setImmediate();
    await w.dispatch(stale);
    expect(w.view().readState?.unread).toBe(true);
    expect(w.view().chats).toHaveLength(1);
    expect(w.view().messages.map((m) => m.text)).toEqual([
      "first",
      "",
      "replacement",
      "updated",
    ]);
    await expect(w.dispatch(edit)).rejects.toThrow("Cannot edit");
    await w.close();
    expect(open().view()).toMatchObject({
      chatId,
      draft: "draft",
      messages: w.view().messages,
    });
  });

  it("leaves the original active if a window reload beats branch confirmation", async () => {
    const { w, peer, chatId, messages, launch } = await source();
    const result = Promise.withResolvers<string>();
    peer.fork.mockReturnValueOnce(result.promise);
    const pending = w.dispatch({
      type: "fork",
      chatId,
      messageId: messages[1].id,
    });
    await setImmediate();
    expect(peer.fork).toHaveBeenCalledOnce();
    w.detachView();
    w.attachView();
    result.resolve("unconfirmed");
    await pending;
    expect(w.present()).toMatchObject({ chatId, status: "idle", messages });
    expect(w.index().chats).toHaveLength(1);
    expect(peer.prompt).toHaveBeenCalledTimes(2);
    expect(launch).toHaveBeenCalledOnce();
  });

  it("never substitutes a full fork for a lost point after reopening", async () => {
    const { w, open, chatId, messageId, messages } = await source();
    await w.close();
    const restored = open();
    const resumed = agent();
    expect(restored.view().forkBefore).toEqual([messageId]);
    await restored.dispatch({
      type: "fork",
      chatId,
      messageId: messages[1].id,
    });
    expect(resumed.fork).not.toHaveBeenCalled();
    expect(resumed.prompt).not.toHaveBeenCalled();
    expect(restored.view()).toMatchObject({
      chatId,
      status: "idle",
      forkBefore: [],
      error: expect.stringMatching(/point/),
    });
  });

  it("rechecks cached edit points on resume and never treats a fork cursor as editable", async () => {
    const { w, open, edit, messages, messageId } = await source();
    await w.close();
    const restored = open();
    const resumed = agent();
    resumed.start.mockImplementationOnce(async () => {
      resumed.emit({
        type: "forkPoints",
        points: [{ before: messageId, cursorId: "new-fork" }],
      });
      return "session";
    });
    expect(restored.view().reviseBefore).toEqual([messageId]);
    await restored.dispatch(edit);
    expect(resumed.rewind).not.toHaveBeenCalled();
    expect(resumed.fork).not.toHaveBeenCalled();
    expect(resumed.prompt).not.toHaveBeenCalled();
    expect(restored.view()).toMatchObject({
      messages,
      reviseBefore: [],
      status: "idle",
      error: expect.stringMatching(/no longer/),
    });
  });

  it.each(["present", "prepare", "send", "restore", "reinstall"])(
    "learns fresh edit points on %s for a chat saved without them",
    async (action) => {
      const { w, open, edit, messageId, host } = await source();
      await w.close();
      const saved = JSON.parse(readFileSync(host.file, "utf8"));
      delete saved.chats[0].reviseBefore;
      if (action === "restore") saved.chats[0].archived = true;
      if (action === "reinstall")
        vi.mocked(AcpProcess.discover).mockReturnValueOnce(undefined);
      writeFileSync(host.file, JSON.stringify(saved));
      const restored = open();
      const resumed = agent();
      resumed.start.mockImplementationOnce(async () => {
        resumed.emit({
          type: "rewindPoints",
          points: [{ before: messageId, cursorId: "live-only" }],
        });
        return "session";
      });
      expect(restored.view().reviseBefore).toBeUndefined();
      if (action === "present") restored.present();
      else if (action === "prepare")
        await restored.dispatch({ type: "prepare", chatId: edit.chatId });
      else if (action === "restore" || action === "reinstall") {
        restored.present();
        await setImmediate();
        if (action === "restore")
          await restored.dispatch({ type: "restore", id: edit.chatId });
        else await restored.dispatch({ type: "refresh" });
      } else await send(restored, "another turn");
      await setImmediate();
      expect(resumed.start).toHaveBeenCalledOnce();
      expect(restored.view().reviseBefore).toEqual([messageId]);
      await restored.dispatch(edit);
      expect(resumed.rewind).toHaveBeenCalledExactlyOnceWith("live-only");
      expect(resumed.prompt).toHaveBeenLastCalledWith(
        edit.text,
        expect.any(String)
      );
      expect(resumed.fork).not.toHaveBeenCalled();
    }
  );

  it("retries discovery after an interrupted replay without accepting partial cursor hints", async () => {
    const { w, open, host, messageId, chatId } = await source();
    await w.close();
    const saved = JSON.parse(readFileSync(host.file, "utf8"));
    delete saved.chats[0].reviseBefore;
    writeFileSync(host.file, JSON.stringify(saved));
    const restored = open();
    const failed = agent();
    failed.start.mockImplementationOnce(async () => {
      failed.emit({ type: "forkPoints", points: [] });
      failed.emit({ type: "rewindPoints", points: [] });
      throw new LoginRequired(signIn);
    });
    restored.present();
    await setImmediate();
    expect(restored.view().error).toBe(signIn);
    expect(restored.view().reviseBefore).toBeUndefined();
    expect(restored.view().forkBefore).toEqual([messageId]);
    await restored.close();
    const retry = open();
    const paused = agent();
    const start = Promise.withResolvers<string>();
    paused.start.mockReturnValueOnce(start.promise);
    retry.present();
    await setImmediate();
    expect(retry.view().preparing).toBe(true);
    retry.openHome("grida");
    start.resolve("session");
    await setImmediate();
    const resumed = agent();
    await retry.handoff({ type: "open", id: chatId });
    retry.present();
    await setImmediate();
    expect(resumed.start).toHaveBeenCalledOnce();
    expect(resumed.prompt).not.toHaveBeenCalled();
    expect(retry.view().reviseBefore).toEqual([]);
    expect(retry.view().forkBefore).toEqual([]);
  });

  it("keeps a refused replacement out of provider replay after a confirmed cut", async () => {
    const { w, open, peer, messages, edit } = await source();
    await draft(w, "a different draft");
    peer.prompt.mockRejectedValueOnce(new LoginRequired(signIn));
    await w.dispatch(edit);
    await setImmediate();
    expect(w.view().error).toBe(signIn);
    await w.close();
    const restored = open();
    expect(restored.view()).toMatchObject({
      draft: "a different draft",
      messages: messages.slice(0, 2),
      status: "idle",
      outgoing: [{ status: "failed", text: edit.text }],
    });
    const resumed = agent();
    await restored.dispatch({ type: "prepare", chatId: edit.chatId });
    await setImmediate();
    expect(resumed.start.mock.calls[0].slice(1)).toEqual([
      "session",
      [{ id: messages[0].id, text: "first" }],
    ]);
    expect(resumed.prompt).not.toHaveBeenCalled();
  });

  it("can retry a refused edit, and the original session owns the replacement through a reload", async () => {
    const { w, peer, chatId, messages, edit } = await source();
    peer.rewind.mockRejectedValueOnce(new ClientError("This point is busy."));
    await w.dispatch(edit);
    expect(w.view()).toMatchObject({
      messages,
      status: "idle",
      error: "This point is busy.",
    });
    expect(peer.prompt).toHaveBeenCalledTimes(2);
    const cut = Promise.withResolvers<void>();
    peer.rewind.mockReturnValueOnce(cut.promise);
    const pending = w.dispatch(edit);
    await setImmediate();
    await expect(w.dispatch(edit)).rejects.toThrow("Agent busy");
    await expect(w.dispatch({ type: "stop", chatId })).rejects.toThrow(
      "Wait for the edit"
    );
    w.detachView();
    w.attachView();
    expect(w.present().messages).toEqual(messages);
    cut.resolve();
    await pending;
    expect(peer.prompt).toHaveBeenCalledTimes(3);
    expect(w.view().chatId).toBe(chatId);
    expect(w.view().messages[2].text).toBe(edit.text);
    expect(peer.fork).not.toHaveBeenCalled();
  });

  it("retains both texts without retrying a cut whose outcome was lost, including on restart", async () => {
    const { w, peer, open, chatId, messages, edit, host } = await source();
    await draft(w, "unsent");
    const cut = Promise.withResolvers<void>();
    peer.rewind.mockReturnValueOnce(cut.promise);
    const pending = w.dispatch(edit);
    await setImmediate();
    const interrupted = host.file + ".interrupted";
    copyFileSync(host.file, interrupted);
    cut.reject(new RewindUnconfirmed("Connection lost."));
    await pending;
    for (const owner of [w, open(interrupted), open()]) {
      expect(owner.view()).toMatchObject({
        chatId,
        status: "uncertain",
        draft: "unsent",
        messages,
        outgoing: [{ text: edit.text, status: "failed" }],
        error: expect.stringMatching(/replacement wasn’t sent/),
      });
      await expect(owner.dispatch(edit)).rejects.toThrow("Cannot edit");
    }
    expect(peer.prompt).toHaveBeenCalledTimes(2);
    expect(peer.rewind).toHaveBeenCalledOnce();
  });

  it("holds a disconnected edit before the request rejects and ignores the late refusal", async () => {
    const { w, peer, edit, messages, open } = await source();
    const cut = Promise.withResolvers<void>();
    peer.rewind.mockReturnValueOnce(cut.promise);
    const pending = w.dispatch(edit);
    await setImmediate();
    peer.emit({ type: "disconnected", message: "Timed out." });
    expect(w.view().status).toBe("uncertain");
    cut.reject(new ClientError("Timed out."));
    await pending;
    expect(w.hasLiveWork).toBe(false);
    expect(peer.prompt).toHaveBeenCalledTimes(2);
    expect(peer.close).toHaveBeenCalledOnce();
    await w.close();
    expect(open().view()).toMatchObject({
      status: "uncertain",
      messages,
      outgoing: [{ text: edit.text, status: "failed" }],
    });
  });

  it("keeps a confirmed cut and the unsent replacement when storage fails between steps", async () => {
    const { w, peer, host, messages, edit } = await source();
    await draft(w, "unsent");
    peer.rewind.mockImplementationOnce(async () => {
      renameSync(host.file, host.file + ".backup");
      mkdirSync(host.file);
    });
    await w.dispatch(edit);
    expect(peer.prompt).toHaveBeenCalledTimes(2);
    expect(w.view()).toMatchObject({
      draft: "unsent",
      messages: messages.slice(0, 2),
      status: "idle",
      error: expect.stringMatching(/save/),
      outgoing: [{ text: edit.text, status: "failed" }],
    });
  });

  it("refuses stale, malformed and duplicate branches and leaves an interrupted source intact", async () => {
    const { w, peer, chatId, messages, messageId, edit } = await source();
    await expect(w.dispatch({ type: "fork", chatId: "wrong" })).rejects.toThrow(
      "Cannot fork this chat"
    );
    await expect(
      w.dispatch({ type: "fork", chatId, messageId })
    ).rejects.toThrow("Invalid branch point");
    await expect(
      w.dispatch({ type: "fork", chatId, messageId: "wrong" })
    ).rejects.toThrow("Invalid branch point");
    await expect(
      w.dispatch({
        ...edit,
        messageId: messages[1].id,
      })
    ).rejects.toThrow("Cannot edit");
    await expect(
      w.dispatch({ ...edit, text: "x".repeat(65537) })
    ).rejects.toThrow("Cannot edit");
    await expect(
      w.dispatch({ type: "fork", chatId, command: true })
    ).rejects.toThrow("Cannot fork this chat");
    const wait = Promise.withResolvers<string>();
    peer.fork.mockReturnValueOnce(wait.promise);
    const pending = w.dispatch({
      type: "fork",
      chatId,
      messageId: messages[1].id,
    });
    await setImmediate();
    await expect(w.dispatch({ type: "fork", chatId })).rejects.toThrow(
      "Agent busy"
    );
    await w.dispatch({ type: "stop", chatId: w.view().chatId });
    wait.resolve("new-session");
    await pending;
    expect(w.view()).toMatchObject({ chatId, status: "idle", messages });
    expect(w.view().chats).toHaveLength(1);
  });

  it("checks storage before asking the agent to discard any history", async () => {
    const { w, peer, chatId, host, edit } = await source();
    await draft(w, "keep me");
    renameSync(host.file, host.file + ".backup");
    mkdirSync(host.file);
    await w.dispatch(edit);
    expect(peer.rewind).not.toHaveBeenCalled();
    expect(w.view()).toMatchObject({
      chatId,
      draft: "keep me",
      status: "idle",
      error: expect.stringMatching(/save/),
    });
    expect(peer.prompt).toHaveBeenCalledTimes(2);
    expect(peer.close).not.toHaveBeenCalled();
  });

  it("keeps recorded times and tool positions across restart and records a stop without altering the reply", async () => {
    const { w, open } = fixture();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "request");
    peer.emit({ type: "text", text: "Before" });
    peer.emit({
      type: "tool",
      tool: { id: "a", title: "Read", status: "pending" },
    });
    peer.emit({ type: "text", text: "After" });
    peer.emit({
      type: "tool",
      tool: { id: "a", title: "Read", status: "completed" },
    });
    turn.resolve("cancelled");
    await setImmediate();
    const [user, response] = w.view().messages;
    expect(user.createdAtMs).toEqual(expect.any(Number));
    expect(response).toMatchObject({
      text: "BeforeAfter",
      stopped: true,
      createdAtMs: user.createdAtMs,
      tools: [{ textOffset: 6, status: "completed" }],
    });
    expect(response.completedAtMs).toBeGreaterThanOrEqual(user.createdAtMs!);
    await w.close();
    expect(open().view().messages).toEqual([user, response]);
  });

  it("drops command and usage data with the session without persisting them or agent cursor IDs", async () => {
    const { w, peer, host, chatId } = await source();
    peer.emit({
      type: "commands",
      commands: [{ name: "compact", description: "Summarize" }],
    });
    peer.emit({ type: "usage", used: 0, size: 100 });
    expect(w.view()).toMatchObject({
      commands: [{ name: "compact" }],
      usage: { used: 0, size: 100 },
    });
    await w.dispatch({ type: "model", id: "b", chatId });
    expect(w.view().usage).toBeUndefined();
    await w.dispatch({ type: "new", agent: "claude" });
    expect(w.view().commands).toBeUndefined();
    expect(readFileSync(host.file, "utf8")).not.toMatch(/opaque|compact|usage/);
  });
});

it("allows only a collaboration choice offered by the current agent and clears it on switch", async () => {
  const { w } = fixture();
  const peer = agent();
  const chatId = w.view().chatId;
  await w.dispatch({ type: "prepare", chatId });
  await setImmediate();
  const activate = { type: "plan", id: "plan", chatId } as const;
  await expect(w.dispatch(activate)).rejects.toThrow("Unavailable choice");
  const report = (selected: string) =>
    peer.emit({
      type: "models",
      models: w.view().models!,
      plan: {
        selected,
        options: ["plan", "default"].map((id) => ({ id, name: id })),
      },
    });
  report("default");
  peer.setChoice.mockImplementationOnce(async (_key, id) => report(id));
  await w.dispatch(activate);
  expect(peer.setChoice).toHaveBeenCalledExactlyOnceWith("plan", "plan");
  expect(w.view().plan?.selected).toBe("plan");
  await w.dispatch({ type: "select", agent: "claude" });
  expect(w.view().plan).toBeUndefined();
  expect(peer.prompt).not.toHaveBeenCalled();
});

describe("Local permission modes", () => {
  const models = { selected: "a", options: [{ id: "a", name: "Alpha" }] };
  const profile = { name: "Project", description: "Limited to project tools" };
  const option = (id: string) => ({
    id,
    ...(id.startsWith("permission-profile:") ? profile : { name: id }),
  });

  it.each([
    ["codex", "agent", "agent-full-access"],
    ["codex", "agent", "permission-profile:project"],
    ["claude", "auto", "bypassPermissions"],
  ] as const)(
    "requires explicit confirmation for %s %s → %s and keeps the draft",
    async (name, initial, id) => {
      const { w } = fixture();
      const peer = agent();
      await w.dispatch({ type: "select", agent: name });
      const { chatId } = w.view();
      await draft(w, "Still writing");
      await w.dispatch({ type: "prepare", chatId });
      await setImmediate();
      const report = (selected: string) =>
        peer.emit({
          type: "models",
          models,
          mode: { selected, options: [option(initial), option(id)] },
        });
      report(initial);
      peer.setChoice.mockImplementationOnce(async (_key, value) =>
        report(value)
      );
      const change = { type: "mode", agent: name, id, chatId } as const;
      await expect(w.dispatch(change)).rejects.toThrow(/Confirm/);
      await expect(w.dispatch({ ...change, confirmed: false })).rejects.toThrow(
        /Confirm/
      );
      await expect(
        w.dispatch({
          ...change,
          confirmed: true,
          agent: name === "codex" ? "claude" : "codex",
        })
      ).rejects.toThrow(/Inactive agent/);
      await expect(
        w.dispatch({ ...change, confirmed: true, chatId: "other" })
      ).rejects.toThrow("Connect first");
      expect(peer.setChoice).not.toHaveBeenCalled();
      await w.dispatch({
        ...change,
        confirmed: true,
        ...(id.startsWith("permission-profile:") && { profile }),
      });
      expect(peer.setChoice).toHaveBeenCalledExactlyOnceWith("mode", id);
      expect(w.view()).toMatchObject({
        agent: name,
        mode: { selected: id },
        draft: "Still writing",
      });
      expect(peer.prompt).not.toHaveBeenCalled();
      await w.dispatch({
        type: "select",
        agent: name === "codex" ? "claude" : "codex",
      });
      expect(w.view().mode).toBeUndefined();
    }
  );

  it("keeps Claude's previous access only while it remains a safe alternative to Plan", async () => {
    const { w } = fixture();
    const peer = agent();
    await w.dispatch({ type: "select", agent: "claude" });
    await w.dispatch({ type: "prepare", chatId: w.view().chatId });
    await setImmediate();
    const report = (
      selected: string,
      options = ["default", "auto", "acceptEdits", "plan", "bypassPermissions"]
    ) =>
      peer.emit({
        type: "models",
        models,
        mode: { selected, options: options.map(option) },
      });
    report("auto");
    report("plan");
    report("plan");
    expect(w.view().beforePlan).toBe("auto");
    report("plan", ["default", "plan"]);
    expect(w.view().beforePlan).toBeUndefined();
    report("bypassPermissions");
    report("plan");
    expect(w.view().beforePlan).toBeUndefined();
    report("acceptEdits");
    report("plan");
    expect(w.view().beforePlan).toBe("acceptEdits");
    await w.dispatch({ type: "select", agent: "codex" });
    expect(w.view().beforePlan).toBeUndefined();
  });

  it("invalidates permission profile confirmation if the live description differs from the preview", async () => {
    const { w } = fixture();
    const probe = agent();
    const peer = agent();
    const id = "permission-profile:project";
    const settings = (description: string) => ({
      models,
      mode: {
        selected: "agent",
        options: [option("agent"), { id, ...profile, description }],
      },
    });
    probe.preview.mockResolvedValueOnce(settings(profile.description));
    const { chatId } = w.present();
    await setImmediate();
    expect(w.view().mode?.options[1]).toEqual({ id, ...profile });
    const change = {
      type: "mode",
      agent: "codex",
      id,
      chatId,
      confirmed: true,
    } as const;
    await expect(w.dispatch(change)).rejects.toThrow(
      "Permission profile changed"
    );
    await expect(
      w.dispatch({ ...change, profile: { ...profile, name: "Previous" } })
    ).rejects.toThrow("Permission profile changed");
    expect(peer.start).not.toHaveBeenCalled();
    peer.start.mockImplementationOnce(async () => {
      peer.emit({ type: "models", ...settings("Changed access") });
      return "session";
    });
    await w.dispatch({
      type: "mode",
      agent: "codex",
      id,
      chatId,
      confirmed: true,
      profile,
    });
    expect(w.view()).toMatchObject({
      ...settings("Changed access"),
      error: expect.stringMatching(/permission option changed/),
    });
    expect(peer.setChoice).not.toHaveBeenCalled();
    expect(peer.prompt).not.toHaveBeenCalled();
  });

  it("requires fresh consent before a queued elevated mode can change a reconnected session", async () => {
    const { w, open } = fixture();
    const first = agent();
    const running = first.pending();
    await send(w, "start");
    const id = "agent-full-access";
    const choices = (selected: string) => ({
      type: "models" as const,
      models,
      mode: { selected, options: [option("agent"), option(id)] },
    });
    first.emit(choices("agent"));
    const full = {
      type: "mode",
      chatId: w.view().chatId,
      agent: "codex",
      id,
    } as const;
    await expect(w.dispatch(full)).rejects.toThrow("Confirm");
    await w.dispatch({ ...full, confirmed: true });
    await enqueue(w, "requires confirmation");
    expect(first.setChoice).not.toHaveBeenCalled();
    await w.dispatch({ type: "stop", chatId: full.chatId });
    running.resolve("cancelled");
    await setImmediate();
    await w.close();
    const resumed = agent();
    resumed.start.mockImplementationOnce(async () => {
      resumed.emit(choices("agent"));
      return "session";
    });
    const other = open();
    await changeQueue(other, { type: "resume" });
    await setImmediate();
    expect(other.view().error).toMatch(/Confirm .* again/);
    expect(other.view().mode?.selected).toBe("agent");
    expect(other.view().queue?.held).toBe(true);
    expect(resumed.prompt).not.toHaveBeenCalled();
    expect(resumed.setChoice).not.toHaveBeenCalled();
    resumed.setChoice.mockImplementationOnce(async (_, selected) =>
      resumed.emit(choices(selected))
    );
    await other.dispatch({ ...full, confirmed: true });
    await changeQueue(other, { type: "resume" });
    await setImmediate();
    expect(resumed.setChoice).toHaveBeenCalledExactlyOnceWith("mode", id);
    expect(resumed.prompt).toHaveBeenCalledTimes(1);
    expect(other.view().queue).toBeUndefined();
  });

  it("keeps permission changes out of running turns and blocks Send until a requested change resolves", async () => {
    const { w } = fixture();
    const peer = agent();
    const { chatId } = w.view();
    await w.dispatch({ type: "prepare", chatId });
    await setImmediate();
    const change = {
      type: "mode",
      agent: "codex",
      chatId,
      id: "workspace-write",
    } as const;
    await expect(w.dispatch(change)).rejects.toThrow("Unavailable choice");
    const report = (selected: string) =>
      peer.emit({
        type: "models",
        models,
        mode: { selected, options: [option("agent"), option(change.id)] },
      });
    report("agent");
    const gate = Promise.withResolvers<void>();
    peer.setChoice.mockImplementationOnce(async (_key, id) => {
      await gate.promise;
      report(id);
    });
    const changing = w.dispatch(change);
    await draft(w, "Only once");
    await expect(
      w.dispatch({ type: "send", chatId, text: "Only once" })
    ).rejects.toThrow("Unconfirmed draft");
    expect(w.view().mode?.selected).toBe("agent");
    gate.resolve();
    await changing;
    const pending = peer.pending();
    await send(w, "Only once");
    await w.dispatch({ ...change, id: "agent" });
    expect(peer.setChoice).toHaveBeenCalledExactlyOnceWith("mode", change.id);
    expect(w.view().mode?.selected).toBe("agent");
    pending.resolve("completed");
    await setImmediate();
    peer.setChoice.mockImplementationOnce(async (_key, id) => report(id));
    await send(w, "next");
    expect(peer.setChoice).toHaveBeenLastCalledWith("mode", "agent");
    expect(peer.prompt).toHaveBeenCalledTimes(2);
  });
});

describe("Workspace-owned desktop tools", () => {
  it("revokes the previous browser view and runs an accepted queued message without borrowing another chat's tools", async () => {
    const { host } = fixture();
    const peer = agent();
    const first = peer.pending(),
      second = peer.pending();
    const lease = {
      ready: () => true,
      close: vi.fn<() => void>(),
      invoke: vi.fn<DesktopBrowserToolLease["invoke"]>(),
    };
    const browser = vi.fn<() => DesktopBrowserToolLease>(() => lease);
    const w = new AcpWorkspace({ ...host, browser });
    onTestFinished(async () => {
      await w.close();
    });
    const id = w.view().chatId;
    await send(w, "Start");
    await enqueue(w, "Continue");
    const tools = peer.start.mock.calls[0][3]!;
    const show = () =>
      tools.call(
        "workbench_show",
        { target: { kind: "url", url: "https://example.org/" } },
        new AbortController().signal
      );
    const pending = show();
    await setImmediate();
    expect(w.view().permissions).toHaveLength(1);
    await w.dispatch({ type: "new", agent: "claude" });
    expect((await pending).isError).toBe(true);
    expect(lease.close).toHaveBeenCalledOnce();
    expect(w.view().chats.find((c) => c.id === id)?.inputNeeded).toBeFalsy();
    first.resolve("completed");
    await setImmediate();
    expect(peer.prompt.mock.calls.map(([text]) => text)).toEqual([
      "Start",
      "Continue",
    ]);
    expect(browser).toHaveBeenCalledOnce();
    expect((await show()).isError).toBe(true);
    expect(lease.invoke).not.toHaveBeenCalled();
    await w.dispatch({ type: "open", id });
    expect(w.view()).toMatchObject({ status: "running", permissions: [] });
    second.resolve("completed");
    await setImmediate();
  });
  it("shares active approvals between chat presentations and cancels them on Stop", async () => {
    const { host } = fixture();
    const peer = agent();
    const turn = peer.pending();
    const invoke = vi.fn<DesktopBrowserToolLease["invoke"]>(async () => ({
      disposition: "dispatched_verified",
      data: { title: "test" },
    }));
    const lease = { ready: () => true, invoke, close: vi.fn<() => void>() };
    const workspace = new AcpWorkspace({ ...host, browser: () => lease });
    onTestFinished(async () => {
      await workspace.close();
    });
    // Even an elevated peer does not decide Grida's own browser approvals.
    await workspace.dispatch({
      type: "prepare",
      chatId: workspace.view().chatId,
    });
    await setImmediate();
    peer.emit({
      type: "models",
      models: workspace.view().models!,
      mode: {
        selected: "agent-full-access",
        options: [{ id: "agent-full-access", name: "Full access" }],
      },
    });
    await send(workspace, "open the sample");
    const tools = peer.start.mock.calls[0][3]!;
    const show = () =>
      tools.call(
        "workbench_show",
        { target: { kind: "url", url: "https://example.org/?query=private" } },
        new AbortController().signal
      );
    const pending = show();
    await setImmediate();
    const first = workspace.view().permissions[0];
    expect(first.title).toBe("Open https://example.org in Grida?");
    expect(invoke).not.toHaveBeenCalled();
    await expect(
      workspace.dispatch({
        type: "answer",
        chatId: workspace.view().chatId,
        id: first.id,
        option: "always",
      })
    ).rejects.toThrow("Invalid choice");
    await workspace.dispatch({
      type: "answer",
      chatId: workspace.view().chatId,
      id: first.id,
      option: "allow",
    });
    expect((await pending).isError).toBe(false);
    expect(invoke).toHaveBeenCalledOnce();
    expect(peer.answer).not.toHaveBeenCalled();
    const next = show();
    await setImmediate();
    const second = workspace.view().permissions[0];
    expect(second.id).not.toEqual(first.id);
    await workspace.dispatch({ type: "stop", chatId: workspace.view().chatId });
    expect(workspace.view().permissions).toHaveLength(0);
    expect((await next).isError).toBe(true);
    await expect(
      workspace.dispatch({
        type: "answer",
        chatId: workspace.view().chatId,
        id: second.id,
        option: "allow",
      })
    ).rejects.toThrow("Approval expired");
    expect(invoke).toHaveBeenCalledOnce();
    turn.resolve("cancelled");
    await setImmediate();
    expect(lease.close).toHaveBeenCalledOnce();
    expect(host.onLifecycle.mock.calls.map(([event]) => event)).toMatchObject([
      { kind: "approval_required", waitId: first.id },
      { kind: "approval_required", waitId: second.id },
      { kind: "settled", status: "cancelled" },
    ]);
  });

  it("does not launch a process with a late command grant after stop", async () => {
    const { host, launch } = fixture();
    const grant = Promise.withResolvers<AcpExtensions.Grant>();
    const close = vi.fn<() => void>();
    const workspace = new AcpWorkspace({
      ...host,
      extensions: () => grant.promise,
    });
    onTestFinished(async () => {
      await workspace.close();
    });
    await send(workspace, "use a skill");
    await workspace.dispatch({ type: "stop", chatId: workspace.view().chatId });
    grant.resolve({ tools: [], unavailable: [], close });
    await setImmediate();
    expect(launch).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(workspace.view()).toMatchObject({
      draft: "use a skill",
      status: "idle",
    });
  });

  it.each([
    ["claude", "plan"],
    ["codex", "read-only"],
  ] as const)(
    "withdraws a pending Grida review if %s restricts the turn to %s",
    async (agentName, mode) => {
      const { host } = fixture();
      const peer = agent();
      const turn = peer.pending();
      const invoke = vi.fn<DesktopBrowserToolLease["invoke"]>();
      const workspace = new AcpWorkspace({
        ...host,
        browser: () => ({
          ready: () => true,
          invoke,
          close: vi.fn<() => void>(),
        }),
      });
      onTestFinished(async () => {
        await workspace.close();
      });
      await workspace.dispatch({ type: "select", agent: agentName });
      await send(workspace, "Open the page");
      const tools = peer.start.mock.calls[0][3]!;
      const show = () =>
        tools.call(
          "workbench_show",
          { target: { kind: "url", url: "https://example.org/" } },
          new AbortController().signal
        );
      const pending = show();
      await setImmediate();
      const request = workspace.view().permissions[0];
      expect(request).toBeDefined();
      const models = workspace.view().models!;
      peer.emit({
        type: "models",
        models,
        mode: { selected: mode, options: [{ id: mode, name: mode }] },
      });
      expect(workspace.view().permissions).toEqual([]);
      expect((await pending).isError).toBe(true);
      await expect(
        workspace.dispatch({
          type: "answer",
          chatId: workspace.view().chatId,
          id: request.id,
          option: "allow",
        })
      ).rejects.toThrow("Approval expired");
      peer.emit({ type: "models", models });
      expect((await show()).isError).toBe(true);
      expect(invoke).not.toHaveBeenCalled();
      expect(workspace.view().permissions).toEqual([]);
      turn.resolve("completed");
      await setImmediate();
    }
  );

  it("honors Claude Plan for selected editor context and mutating workspace tools", async () => {
    const { host } = fixture();
    const peer = agent();
    const pending = peer.pending();
    const selection = {
      label: "Rectangle",
      capture: vi.fn<AcpSelectionHost["capture"]>(),
      reset: vi.fn<() => void>(),
    };
    const invoke = vi.fn<DesktopBrowserToolLease["invoke"]>();
    const workspace = new AcpWorkspace({
      ...host,
      selection: selection as unknown as AcpSelectionHost,
      browser: () => ({
        ready: () => true,
        invoke,
        close: vi.fn<() => void>(),
      }),
    });
    onTestFinished(async () => {
      await workspace.close();
    });
    await workspace.dispatch({ type: "select", agent: "claude" });
    await workspace.dispatch({
      type: "prepare",
      chatId: workspace.view().chatId,
    });
    await setImmediate();
    peer.emit({
      type: "models",
      models: workspace.view().models!,
      mode: { selected: "plan", options: [{ id: "plan", name: "Plan" }] },
    });
    expect(workspace.view().selectionLabel).toBeUndefined();
    await send(workspace, "Plan a change");
    expect(selection.capture).not.toHaveBeenCalled();
    const tools = peer.start.mock.calls[0][3]!;
    const result = await tools.call(
      "workbench_show",
      { target: { kind: "url", url: "https://example.org/" } },
      new AbortController().signal
    );
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringMatching(/Plan mode/) }],
    });
    expect(workspace.view().permissions).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
    pending.resolve("completed");
    await setImmediate();
  });

  it("retains the draft and avoids a prompt when the attached selection disappears", async () => {
    const { host, launch } = fixture();
    const selection = {
      label: "Rectangle",
      capture: vi.fn<AcpSelectionHost["capture"]>(async () => undefined),
      reset: vi.fn<() => void>(),
    };
    const workspace = new AcpWorkspace({
      ...host,
      selection: selection as unknown as AcpSelectionHost,
    });
    onTestFinished(async () => {
      await workspace.close();
    });
    await send(workspace, "update this");
    expect(launch).not.toHaveBeenCalled();
    expect(workspace.view()).toMatchObject({
      status: "idle",
      draft: "update this",
      messages: [],
      error: expect.stringContaining("selection changed"),
    });
  });
});

describe("Project chat tab groups", () => {
  it("does not overwrite a background completion while waiting for a tab handoff", async () => {
    const { host } = fixture();
    const prepare = vi
      .fn<AcpSelectionHost["workbench"]["prepare"]>()
      .mockResolvedValue(true);
    const selection = {
      workbench: {
        bind: vi.fn<AcpSelectionHost["workbench"]["bind"]>(),
        prepare,
        ready: async () => true,
        activate: async () => true,
      },
      reset: vi.fn<() => void>(),
    } as unknown as AcpSelectionHost;
    const peer = agent();
    const turn = peer.pending();
    const w = new AcpWorkspace({ ...host, selection });
    onTestFinished(async () => {
      await w.close();
    });
    const id = w.view().chatId;
    await send(w, "Start");
    await w.dispatch({ type: "new", agent: "claude" });
    const gate = Promise.withResolvers<boolean>();
    prepare.mockReturnValueOnce(gate.promise);
    const opening = w.dispatch({ type: "open", id });
    peer.emit({ type: "text", text: "Completed while waiting" });
    turn.resolve("completed");
    await setImmediate();
    gate.resolve(true);
    await opening;
    expect(w.view()).toMatchObject({ chatId: id, status: "idle" });
    expect(w.view().messages[1].text).toBe("Completed while waiting");
    expect(w.index().chats.find((c) => c.id === id)).toMatchObject({
      unread: true,
    });
    expect(
      JSON.parse(readFileSync(host.file, "utf8")).chats[0].outstanding
    ).toBe(false);
  });
  it("honors a browser veto and switches tabs only after saving the chat", async () => {
    const { host } = fixture();
    const workbench = {
      bind: vi.fn<AcpSelectionHost["workbench"]["bind"]>(),
      prepare: vi
        .fn<AcpSelectionHost["workbench"]["prepare"]>()
        .mockResolvedValue(true),
      activate: vi
        .fn<AcpSelectionHost["workbench"]["activate"]>()
        .mockResolvedValue(true),
      cancel: vi.fn<AcpSelectionHost["workbench"]["cancel"]>(),
      forget: vi.fn<AcpSelectionHost["workbench"]["forget"]>(),
      open: vi
        .fn<AcpSelectionHost["workbench"]["open"]>()
        .mockResolvedValue(true),
    };
    const selection = {
      workbench,
      reset: vi.fn<() => void>(),
    } as unknown as AcpSelectionHost;
    const w = new AcpWorkspace({ ...host, selection });
    const first = w.view().chatId;
    await draft(w, "unsent");
    const action = { type: "new", agent: "claude" } as const;
    workbench.prepare.mockResolvedValueOnce(false);
    await expect(w.dispatch(action)).rejects.toThrow("Kept the current chat");
    expect(w.view()).toMatchObject({ chatId: first, draft: "unsent" });
    expect(workbench.cancel).toHaveBeenCalledOnce();
    expect(workbench.activate).not.toHaveBeenCalled();
    await w.dispatch(action);
    const second = w.view().chatId;
    expect(second).not.toEqual(first);
    expect(workbench.prepare).toHaveBeenLastCalledWith(first, second);
    expect(workbench.activate).toHaveBeenLastCalledWith(second);
    await expect(
      w.dispatch({ type: "openFile", chatId: first, path: "/foo.svg" })
    ).rejects.toThrow("Inactive chat");
    await w.dispatch({ type: "openFile", chatId: second, path: "/foo.svg" });
    expect(workbench.open).toHaveBeenCalledExactlyOnceWith(second, "/foo.svg");
    await w.dispatch({ type: "delete", id: second });
    expect(workbench.activate).toHaveBeenLastCalledWith(first);
    expect(workbench.forget).toHaveBeenCalledExactlyOnceWith(second);
    await w.close();
  });
});

describe("Videos comments in local chats", () => {
  function setup(followUp: "steer" | "queue" = "queue") {
    const { host, open, w: ordinary } = fixture();
    const film = { projectId: "film", entry: "composition.timeline" };
    Object.assign(host, { film, followUp: () => followUp });
    const w = open();
    const { chatId, agent } = w.view();
    const comment: Extract<AcpAction, { type: "capturedInput" }> = {
      type: "capturedInput",
      chatId,
      agent,
      projectId: film.projectId,
      requestId: "1747752e-c9dd-49a0-acc2-119cd381ecd3",
      text: "Move the sun",
      frame: Uint8Array.from([255, 216, 123, 45, 255, 217]),
      messageContext: FilmChatContext.comment({
        label: "Picture region · Frame 23",
        context: '{"frame":23}',
      })!,
    };
    return { host, w, ordinary, comment, open };
  }

  it("sends the selected frame once, preserving the composer and only retaining a digest of its image", async () => {
    const { w, comment, host, open } = setup();
    const peer = agent();
    const turn = peer.pending();
    await draft(w, "unsent draft");
    await w.dispatch(comment);
    await setImmediate();
    expect(w.view().status).toBe("running");
    await w.dispatch(comment);
    await expect(
      w.dispatch({ ...comment, text: "Something else" })
    ).rejects.toThrow("changed");
    const frame = Buffer.from(comment.frame!).toString("base64");
    expect(peer.prompt).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("composition.timeline"),
      comment.requestId,
      frame
    );
    expect(peer.prompt.mock.calls[0][0]).toContain(
      comment.messageContext.modelText + "\n\n" + comment.text
    );
    const first = w.view().messages[0];
    expect(first).toMatchObject({
      id: comment.requestId,
      text: comment.text,
      messageContext: comment.messageContext,
      frameDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(readFileSync(host.file, "utf8")).not.toContain(frame);
    turn.resolve("completed");
    await setImmediate();
    await w.close();
    const restored = open();
    expect(restored.view().draft).toBe("unsent draft");
    expect(restored.view().messages[0]).toEqual(first);
    await restored.dispatch(comment);
    expect(peer.prompt).toHaveBeenCalledOnce();
  });

  it("takes a second frame during startup, preserving the original capture across checkout and delivery", async () => {
    const { w, comment, host } = setup();
    const peer = agent();
    const turn = peer.pending();
    await draft(w, "unsent");
    const connecting = Promise.withResolvers<string>();
    peer.start.mockReturnValueOnce(connecting.promise);
    await w.dispatch(comment);
    await setImmediate();
    expect(peer.start).toHaveBeenCalledOnce();
    await draft(w, "unsent newer draft");
    const second = {
      ...comment,
      requestId: crypto.randomUUID(),
      text: "right",
      frame: Uint8Array.of(255, 216, 88, 255, 217),
    };
    const frame = Buffer.from(second.frame).toString("base64");
    await w.dispatch(second);
    expect(w.view().queue?.items.map((item) => item.id)).toEqual([
      comment.requestId,
      second.requestId,
    ]);
    connecting.resolve("session");
    await setImmediate();
    await w.dispatch(second);
    await expect(
      w.dispatch({ ...second, frame: comment.frame })
    ).rejects.toThrow("changed");
    expect(w.view().queue?.items).toEqual([
      {
        id: second.requestId,
        text: "right",
        commentLabel: "Picture region · Frame 23",
      },
    ]);
    expect(readFileSync(host.file, "utf8")).not.toContain(frame);
    second.frame.fill(0);
    await changeQueue(w, { type: "edit", id: second.requestId });
    await changeQueue(w, { type: "apply", id: second.requestId, text: "" });
    turn.resolve("completed");
    await setImmediate();
    expect(peer.prompt).toHaveBeenCalledTimes(2);
    expect(peer.prompt).toHaveBeenLastCalledWith(
      second.messageContext.modelText,
      second.requestId,
      frame
    );
    expect(w.view().draft).toBe("unsent newer draft");
    expect(w.view().messages[2]).toMatchObject({
      id: second.requestId,
      messageContext: second.messageContext,
      text: "",
    });
    expect(
      readdirSync(join(host.file, "..")).some((name) =>
        name.includes(".pending-")
      )
    ).toBe(false);
  });

  it("steers the observed turn once, then queues a concurrent comment and verifies both on replay", async () => {
    const { w: chat, comment, host, open } = setup("steer");
    const peer = agent();
    const turn = peer.pending();
    const receipt = Promise.withResolvers<"injected">();
    peer.steer.mockReturnValueOnce(receipt.promise);
    // Cross the real Videos → chat boundary. Only IPC and the agent are fake.
    const video = new VideoCommentChat();
    const unbind = video.bind(
      new AcpVideoInput(
        {
          read: () => ({ view: chat.view() }),
          subscribe(listener) {
            host.publish.mockImplementation(listener);
            return () => host.publish.mockReset();
          },
        },
        { dispatch: (action) => chat.dispatch(action) }
      )
    );
    onTestFinished(unbind);
    await send(chat, "start");
    const turnId = video.readTurnId();
    expect(turnId).toBe(chat.view().turnId);
    const correction = { ...comment, turnId };
    const note = {
      text: comment.text,
      label: "Picture region · Frame 23",
      context: '{"frame":23}',
    };
    const image = new File([new Uint8Array(comment.frame!)], "capture.jpg", {
      type: "image/jpeg",
    });
    const signal = new AbortController().signal;
    await video.submit(
      { ...note, image },
      comment.requestId,
      signal,
      video.readTarget()!,
      turnId
    );
    const later = { requestId: crypto.randomUUID(), text: "then left" };
    await video.submit(
      { ...note, text: later.text },
      later.requestId,
      signal,
      video.readTarget()!,
      turnId
    );
    expect(chat.view().queue?.items).toHaveLength(2);
    const prompt = comment.messageContext.modelText + "\n\n" + comment.text;
    expect(peer.steer).toHaveBeenCalledExactlyOnceWith(
      prompt,
      turnId,
      Buffer.from(comment.frame!).toString("base64")
    );
    receipt.resolve("injected");
    turn.resolve("completed");
    await setImmediate();
    await chat.dispatch(correction);
    expect(peer.prompt).toHaveBeenCalledTimes(2);
    expect(peer.prompt).toHaveBeenLastCalledWith(
      expect.stringContaining("then left"),
      later.requestId
    );
    await chat.close();
    const other = open();
    const resumed = agent();
    await send(other, "continue");
    expect(resumed.start.mock.calls[0][2]?.[1]).toEqual({
      id: comment.requestId,
      text: prompt,
      frameDigest: expect.any(String),
    });
  });

  it("holds queued frames on restart and refuses to send missing or substituted bytes", async () => {
    const { w, comment, host, open } = setup();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "start");
    await w.dispatch(comment);
    await w.dispatch({ type: "stop", chatId: w.view().chatId });
    turn.resolve("cancelled");
    await setImmediate();
    await w.close();
    const other = open();
    expect(other.view().queue?.held).toBe(true);
    const folder = join(host.file, "..");
    const name = readdirSync(folder).find((name) =>
      name.includes(".pending-")
    )!;
    writeFileSync(join(folder, name), Uint8Array.of(255, 216, 23, 255, 217));
    const resumed = agent();
    await changeQueue(other, { type: "resume" });
    await setImmediate();
    expect(resumed.prompt).not.toHaveBeenCalled();
    expect(other.view().error).toContain("frame");
    expect(other.view().queue?.held).toBe(true);
    await changeQueue(other, { type: "remove", id: comment.requestId });
    expect(existsSync(join(folder, name))).toBe(false);
  });

  it("rolls back a failed capture save and distinguishes a refused prompt from an accepted retry", async () => {
    const { w, comment, host } = setup();
    const peer = agent();
    const turn = peer.pending();
    await send(w, "start");
    renameSync(host.file, host.file + ".backup");
    mkdirSync(host.file);
    await expect(w.dispatch(comment)).rejects.toThrow("save local history");
    expect(w.view().queue).toBeUndefined();
    expect(
      readdirSync(join(host.file, "..")).some((name) =>
        name.includes(".pending-")
      )
    ).toBe(false);
    renameSync(host.file, host.file + ".unavailable");
    renameSync(host.file + ".backup", host.file);
    await w.dispatch(comment);
    peer.prompt.mockRejectedValueOnce(new PromptRejected("Declined"));
    turn.resolve("completed");
    await setImmediate();
    await expect(w.dispatch(comment)).rejects.toThrow("declined");
    expect(peer.prompt).toHaveBeenCalledTimes(2);
  });

  it("rejects a changed project, chat, agent, image or context before connecting", async () => {
    const { w, ordinary, comment } = setup();
    await expect(
      ordinary.dispatch({ ...comment, chatId: ordinary.view().chatId })
    ).rejects.toThrow("Invalid video comment");
    for (const change of [
      { projectId: "other" },
      { chatId: "other" },
      {
        agent:
          comment.agent === "codex" ? ("claude" as const) : ("codex" as const),
      },
      { requestId: "invalid" },
      { frame: new Uint8Array([0, 1, 2, 3]) },
      { frame: new Uint8Array(FilmChatContext.maxFrameBytes + 1) },
      { messageContext: { ...comment.messageContext, displayParts: [] } },
    ])
      await expect(w.dispatch({ ...comment, ...change })).rejects.toThrow(
        /Invalid video comment|no longer selected/
      );
    expect(w.view().messages).toEqual([]);
    expect(AcpProcess.launch).not.toHaveBeenCalled();
  });

  it("keeps a failed image submission retryable and accepts a clip with no frame", async () => {
    const { w, comment } = setup();
    const peer = agent(undefined, false);
    await draft(w, "draft");
    await w.dispatch(comment);
    await setImmediate();
    expect(w.view().error).toContain("captured video frame");
    expect(w.view().chats[0]).toMatchObject({
      draftOnly: false,
      title: comment.text,
    });
    await expect(
      w.dispatch({
        type: "select",
        agent: comment.agent === "codex" ? "claude" : "codex",
      })
    ).rejects.toThrow("Start a new chat");
    expect(w.view().queue?.held).toBe(true);
    await changeQueue(w, { type: "remove", id: comment.requestId });
    expect(peer.prompt).not.toHaveBeenCalled();
    expect(w.view()).toMatchObject({ draft: "draft", messages: [] });
    const next = agent();
    await w.dispatch({ ...comment, frame: undefined, text: "" });
    await setImmediate();
    expect(w.view().chats[0].title).toBe("Picture region · Frame 23");
    expect(w.view().messages[0].text).toBe("");
    await send(w, "Continue");
    expect(
      [...peer.prompt.mock.calls, ...next.prompt.mock.calls].map(
        ([text]) => text
      )
    ).toEqual([
      expect.stringContaining(comment.messageContext.modelText),
      "Continue",
    ]);
  });
});

describe("Home to workspace", () => {
  it.each([
    ["codex", "agent", "agent-full-access"],
    ["claude", "auto", "bypassPermissions"],
  ] as const)(
    "applies reviewed %s access to the intended chat before its first prompt",
    async (name, initial, id) => {
      const { open } = fixture();
      const peer = agent();
      const selected = {
        id,
        name: "Full access",
        description: "Outside the project",
      };
      const chat = open(undefined, true, {
        agent: name,
        text: "My new task",
        choices: [{ type: "mode", selected }],
      });
      const { chatId } = chat.index();
      await expect(chat.handoff({ type: "grida", chatId })).rejects.toThrow(
        /before switching chats/
      );
      await expect(chat.dispatch({ type: "new", agent: name })).rejects.toThrow(
        "Opening chat"
      );
      await expect(draft(chat, "Unrelated chat")).rejects.toThrow(
        "Opening chat"
      );
      const report = (value: string) =>
        peer.emit({
          type: "models",
          models: { selected: "a", options: [{ id: "a", name: "Alpha" }] },
          mode: {
            selected: value,
            options: [{ id: initial, name: "Auto" }, selected],
          },
        });
      peer.start.mockImplementationOnce(async () => {
        report(initial);
        return "session";
      });
      const ready = Promise.withResolvers<void>();
      peer.setChoice.mockImplementationOnce(async (_key, value) => {
        await ready.promise;
        report(value);
      });
      chat.present();
      await vi.waitFor(() =>
        expect(peer.setChoice).toHaveBeenCalledExactlyOnceWith("mode", id)
      );
      expect(peer.prompt).not.toHaveBeenCalled();
      ready.resolve();
      await vi.waitFor(() => expect(peer.prompt).toHaveBeenCalledTimes(1));
      expect(chat.present()).toMatchObject({
        chatId,
        agent: name,
        mode: { selected: id },
      });
      expect(chat.view().messages[0]).toMatchObject({
        role: "user",
        text: "My new task",
      });
      expect(peer.setChoice).toHaveBeenCalledTimes(1);
      expect(peer.prompt).toHaveBeenCalledTimes(1);
    }
  );

  it.each(["", "Start here"])(
    "rechecks earlier Home choices after applying the final one for %j",
    async (text) => {
      const { open } = fixture();
      const peer = agent();
      const model = { id: "b", name: "Beta" };
      const mode = { id: "read-only", name: "Read only" };
      const chat = open(undefined, true, {
        agent: "codex",
        text,
        choices: [
          { type: "model", selected: model },
          { type: "mode", selected: mode },
        ],
      });
      const report = (selected: string, access: string) =>
        peer.emit({
          type: "models",
          models: { selected, options: [{ id: "a", name: "Alpha" }, model] },
          mode: {
            selected: access,
            options: [{ id: "agent", name: "Ask" }, mode],
          },
        });
      peer.start.mockImplementationOnce(async () => {
        report("a", "agent");
        return "session";
      });
      peer.setChoice.mockImplementation(async (type, id) => {
        if (type === "model") report(id, "agent");
        else report("a", id);
      });
      chat.present();
      await setImmediate();
      expect(chat.view()).toMatchObject({
        status: "idle",
        error: expect.stringContaining("changed these settings"),
        draft: text,
        messages: [],
      });
      expect(peer.prompt).not.toHaveBeenCalled();
    }
  );

  it("keeps the Home draft unsent when the agent changes the reviewed scope", async () => {
    const { open } = fixture();
    const peer = agent();
    const selected = {
      id: "agent-full-access",
      name: "Full access",
      description: "Original scope",
    };
    const chat = open(undefined, true, {
      agent: "codex",
      text: "Review me",
      choices: [{ type: "mode", selected }],
    });
    peer.start.mockImplementationOnce(async () => {
      peer.emit({
        type: "models",
        models: { selected: "a", options: [{ id: "a", name: "Alpha" }] },
        mode: {
          selected: "agent",
          options: [
            { id: "agent", name: "Auto" },
            { ...selected, description: "Changed scope" },
          ],
        },
      });
      return "session";
    });
    chat.present();
    await vi.waitFor(() =>
      expect(chat.view().error).toContain("permission option changed")
    );
    expect(chat.view().draft).toBe("Review me");
    expect(peer.setChoice).not.toHaveBeenCalled();
    expect(peer.prompt).not.toHaveBeenCalled();
  });

  it.each(["claude", "codex"] as const)(
    "applies %s settings, preserves other drafts, and sends only on first presentation",
    async (name) => {
      const { w, open } = fixture();
      await draft(w, "Keep my earlier notes");
      await w.close();
      const client = agent();
      const desktop = open(undefined, true, {
        agent: name,
        text: "New task",
        choices: [{ type: "model", selected: { id: "b", name: "Beta" } }],
      });
      expect(desktop.index().grida).toBe(false);
      expect(desktop.view().draft).toBe("New task");
      expect(client.start).not.toHaveBeenCalled();
      desktop.present();
      desktop.present();
      await vi.waitFor(() => expect(desktop.view().status).toBe("idle"));
      expect(client.prompt).toHaveBeenCalledTimes(1);
      expect(client.setChoice).toHaveBeenCalledWith("model", "b");
      expect(client.setChoice.mock.invocationCallOrder[0]).toBeLessThan(
        client.prompt.mock.invocationCallOrder[0]
      );
      expect(desktop.view().messages[0]).toMatchObject({
        role: "user",
        text: "New task",
        model: "Beta",
      });
      await desktop.close();
      const reload = open(undefined, true);
      agent();
      expect(reload.present().messages).toHaveLength(2);
      await setImmediate();
      expect(client.prompt).toHaveBeenCalledTimes(1);
      await reload.dispatch({ type: "open", id: w.view().chatId });
      expect(reload.view().draft).toBe("Keep my earlier notes");
      await reload.close();
      const native = open(undefined, true, "grida");
      expect(native.index().grida).toBe(true);
      expect(client.prompt).toHaveBeenCalledTimes(1);
    }
  );

  it("keeps the prompt as a draft when a live option disagrees with Home", async () => {
    const { open } = fixture();
    const client = agent();
    const chat = open(undefined, true, {
      agent: "claude",
      text: "Review this",
      choices: [
        { type: "model", selected: { id: "retired", name: "Old model" } },
      ],
    });
    chat.present();
    await vi.waitFor(() =>
      expect(chat.view().error).toContain("no longer offers Old model")
    );
    expect(client.prompt).not.toHaveBeenCalled();
    await chat.close();
    const restored = open(undefined, true);
    agent();
    expect(restored.present().draft).toBe("Review this");
    expect(restored.view().messages).toHaveLength(0);
  });
});
