import { EventEmitter } from "node:events";
import { realpath } from "node:fs/promises";
import type { IpcMainInvokeEvent } from "electron";
import { beforeEach, expect, it, vi } from "vitest";
import {
  NativeAgentChat,
  type NativeAgentChatLaunch,
  type NativeChatCompletionPreview,
  type NativeChatLifecycle,
  type NativeChatSession,
} from "./native-agent-chat";
import { NativeAgentProcess } from "./native-agent-process";
import {
  focusNativeChat,
  notifyNativeChat,
  openNativeChatWindow,
  takeNativeNotificationFocus,
} from "./agent-notifications";

const host = vi.hoisted(() => ({
  focus: vi.fn<() => void>(),
  windows: vi.fn<() => unknown[]>(),
  open: vi.fn<(options: unknown) => unknown>(),
  path: vi.fn<(options: unknown) => string>(),
  shown: vi.fn<(options: unknown) => void>(),
  click: undefined as (() => void) | undefined,
}));

vi.mock("electron", () => ({
  app: { focus: host.focus },
  BrowserWindow: { getAllWindows: host.windows },
  Notification: class {
    static isSupported() {
      return true;
    }
    constructor(private readonly options: unknown) {}
    on(event: string, listener: () => void) {
      if (event === "click") host.click = listener;
    }
    show() {
      host.shown(this.options);
    }
  },
}));
vi.mock("../window", () => ({
  open_workspace_window: host.open,
  workspaceWindowPath: host.path,
}));

const workspaceId = "eac20941e6a410aa";
const chatWindowUrl = `grida-app://desktop/desktop/workspace?chat-window=1&id=${workspaceId}`;
const event: NativeChatLifecycle = {
  kind: "settled",
  status: "succeeded",
  session: { id: "saved-chat" },
  sessionId: "saved-chat",
  turnId: "turn-1",
};

function navigation() {
  return {
    can_open: () => true,
    admits: vi.fn<() => boolean>(() => true),
    register: vi.fn<(window: unknown) => boolean>(() => true),
    focus_entry: vi.fn<() => void>(),
  };
}

function workspaceWindow() {
  const href = `grida-app://desktop/desktop/workspace?id=${workspaceId}`;
  const send = vi.fn<(channel: string, payload: unknown) => void>();
  const state = { url: href, loading: false, focused: false };
  const frame = {
    get url() {
      return state.url;
    },
    isDestroyed: () => false,
    detached: false,
    send,
  };
  const sender = Object.assign(new EventEmitter(), {
    getURL: () => state.url,
    isDestroyed: () => false,
    isLoadingMainFrame: () => state.loading,
    mainFrame: frame,
  });
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isFocused: () => state.focused,
    isMinimized: () => false,
    focus: vi.fn<() => void>(),
    loadURL: vi
      .fn<(url: string) => Promise<void>>()
      .mockResolvedValue(undefined),
    webContents: sender,
  });
  const take = (requestedFrame = frame) =>
    takeNativeNotificationFocus({
      sender,
      senderFrame: requestedFrame,
    } as unknown as IpcMainInvokeEvent);
  return { href, send, state, frame, sender, window, take };
}

beforeEach(() => {
  vi.clearAllMocks();
  host.windows.mockReturnValue([]);
  host.click = undefined;
});

it("notifies for replies and manual compaction in another chat of the focused workspace", async () => {
  const key = "co.grida/session/lifecycle";
  const sessionId = event.sessionId;
  const target = workspaceWindow();
  target.state.focused = true;
  const otherChat = { id: "different-chat" };
  let visibleSession = otherChat;
  const nav = {
    ...navigation(),
    chatPresentation: (_sender: unknown, session: NativeChatSession) =>
      session === visibleSession ? true : undefined,
  };
  host.windows.mockReturnValue([target.window]);
  const request = vi.fn<NativeAgentProcess["request"]>(
    async (method, params) => {
      switch (method) {
        case "session/new":
          return { sessionId };
        case "_co.grida/session/catalog-entry":
          return {
            sessionId,
            title: "Background chat",
            revision: 1,
            archived: false,
          };
        case "_co.grida/session/turn-summary": {
          const { turnId } = params as { turnId: string };
          return {
            turnId,
            status: "succeeded",
            text: turnId === "reply" ? "The reply is ready." : "",
          };
        }
        default:
          throw new Error(`Unexpected request ${method}`);
      }
    }
  );
  let onUpdate: ((params: unknown) => void) | undefined;
  const start = vi
    .spyOn(NativeAgentProcess, "start")
    .mockImplementationOnce(async (launch) => {
      onUpdate = launch.onSessionUpdate;
      return {
        request,
        close: async () => {},
      } as unknown as NativeAgentProcess;
    });
  const deliveries: Promise<void>[] = [];
  const onLifecycle = vi.fn<NonNullable<NativeAgentChatLaunch["onLifecycle"]>>(
    (fact, current) => {
      deliveries.push(notifyNativeChat(workspaceId, fact, nav, current));
    }
  );
  const cwd = await realpath(process.cwd());
  let chat: NativeAgentChat | undefined;
  try {
    chat = await NativeAgentChat.start({
      cwd,
      resourcesPath: cwd,
      stateDirectory: cwd,
      endpoint: "http://127.0.0.1:1/v1",
      provider: "openai-compatible",
      model: "fixture",
      onLifecycle,
    });
    const session = await chat.create();
    request.mockClear();
    const signal = (kind: string, turnId: string, status: string) =>
      onUpdate!({
        sessionId,
        _meta: { [key]: { kind, turnId, status } },
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "" },
        },
      });
    for (const status of ["succeeded", "failed", "uncertain", "cancelled"]) {
      const turnId = `maintenance-${status}`;
      signal("automatic_compaction_settled", turnId, status);
      signal("automatic_compaction_settled", turnId, status);
      expect(onLifecycle.mock.lastCall?.[0]).toEqual({
        kind: "automatic_compaction_settled",
        sessionId,
        turnId,
        status,
      });
    }
    signal("automatic_compaction_settled", "bad-status", "unknown");
    signal("future_kind", "unknown-event", "succeeded");
    await Promise.all(deliveries);
    expect(onLifecycle).toHaveBeenCalledTimes(4);
    expect(request).not.toHaveBeenCalled();
    expect(host.shown).not.toHaveBeenCalled();

    visibleSession = session;
    signal("settled", "while-visible", "succeeded");
    await deliveries.at(-1);
    expect(request).not.toHaveBeenCalled();
    expect(host.shown).not.toHaveBeenCalled();

    visibleSession = otherChat;
    for (const turnId of ["reply", "manual-compact"]) {
      signal("settled", turnId, "succeeded");
      await deliveries.at(-1);
      expect(host.shown).toHaveBeenLastCalledWith({
        title: "Background chat",
        body: turnId === "reply" ? "The reply is ready." : "Turn completed",
      });
    }
    expect(host.shown).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "_co.grida/session/catalog-entry",
      "_co.grida/session/turn-summary",
      "_co.grida/session/catalog-entry",
      "_co.grida/session/turn-summary",
    ]);
    host.click!();
    expect(target.take()).toEqual({ sessionId });
  } finally {
    start.mockRestore();
    await chat?.close();
  }
});

it("keeps the saved model connection when reopening a workspace from a notification", () => {
  const nav = navigation();
  const profileId = "b".repeat(64);
  notifyNativeChat(workspaceId, event, nav, () => true, profileId);
  host.click!();
  expect(host.open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      workspace_id: workspaceId,
      session_id: event.sessionId,
      profile_id: profileId,
    })
  );
});

it("focuses an existing workspace and delivers the restored chat without a notification", () => {
  const nav = navigation();
  const target = workspaceWindow();
  host.windows.mockReturnValue([target.window]);
  expect(focusNativeChat(workspaceId, { sessionId: "restored" }, nav)).toBe(
    true
  );
  expect(target.window.focus).toHaveBeenCalledOnce();
  expect(target.send).toHaveBeenCalledOnce();
  expect(target.take()).toEqual({ sessionId: "restored" });
  expect(host.open).not.toHaveBeenCalled();
  expect(host.shown).not.toHaveBeenCalled();
});

it("opens a separate workspace chat and reuses it while loading and after it is ready", () => {
  const chatPresentation = vi.fn<() => boolean | undefined>(() => undefined);
  const nav = { ...navigation(), chatPresentation };
  const workspace = workspaceWindow();
  const detached = workspaceWindow();
  detached.state.url = "";
  detached.state.loading = true;
  host.windows.mockReturnValue([workspace.window]);
  host.open.mockReturnValueOnce(detached.window);
  const profileId = "b".repeat(64);
  const first = { session: { id: "first-chat" }, profileId };
  const second = { session: { id: "second-chat" }, profileId };
  const firstPath = `/desktop/workspace?chat-window=1&id=${workspaceId}&session=first-chat`;
  const secondPath = `/desktop/workspace?chat-window=1&id=${workspaceId}&session=second-chat`;
  host.path.mockReturnValueOnce(secondPath).mockReturnValueOnce(firstPath);

  expect(openNativeChatWindow(workspaceId, first, nav)).toBe(true);
  expect(host.open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      workspace_id: workspaceId,
      session_id: first.session.id,
      profile_id: profileId,
      chat_window: true,
    })
  );
  expect(nav.register).toHaveBeenCalledExactlyOnceWith(detached.window);
  expect(workspace.window.focus).not.toHaveBeenCalled();

  expect(openNativeChatWindow(workspaceId, second, nav)).toBe(true);
  expect(host.path).toHaveBeenLastCalledWith({
    workspace_id: workspaceId,
    session_id: second.session.id,
    profile_id: profileId,
    chat_window: true,
  });
  expect(detached.window.loadURL).toHaveBeenLastCalledWith(
    `grida-app://desktop${secondPath}`
  );
  expect(detached.send).not.toHaveBeenCalled();

  detached.state.url = chatWindowUrl;
  detached.state.loading = false;
  host.windows.mockReturnValue([detached.window]);
  expect(
    focusNativeChat(
      workspaceId,
      { sessionId: "stale" },
      nav,
      () => true,
      () => true
    )
  ).toBe(true);
  expect(openNativeChatWindow(workspaceId, first, nav)).toBe(true);
  expect(detached.window.focus).toHaveBeenCalledTimes(3);
  expect(detached.window.loadURL).toHaveBeenLastCalledWith(
    `grida-app://desktop${firstPath}`
  );
  expect(detached.take()).toBeNull();
  expect(detached.window.loadURL).toHaveBeenCalledTimes(2);
  expect(host.open).toHaveBeenCalledOnce();

  chatPresentation.mockReturnValueOnce(true);
  expect(openNativeChatWindow(workspaceId, first, nav)).toBe(true);
  expect(detached.window.focus).toHaveBeenCalledTimes(4);
  expect(chatPresentation).toHaveBeenLastCalledWith(
    detached.sender,
    first.session
  );
  expect(detached.window.loadURL).toHaveBeenCalledTimes(2);

  detached.window.emit("closed");
  const reopened = workspaceWindow();
  host.open.mockReturnValueOnce(reopened.window);
  expect(openNativeChatWindow(workspaceId, second, nav)).toBe(true);
  expect(nav.register).toHaveBeenLastCalledWith(reopened.window);
  reopened.window.emit("closed");
});

it("restores the Workbench when a detached chat is open in the same workspace", () => {
  const nav = navigation();
  const detached = workspaceWindow();
  detached.state.url = chatWindowUrl;
  const workspace = workspaceWindow();
  host.windows.mockReturnValue([detached.window, workspace.window]);

  expect(focusNativeChat(workspaceId, { sessionId: "restored" }, nav)).toBe(
    true
  );
  expect(detached.window.focus).not.toHaveBeenCalled();
  expect(workspace.take()).toEqual({ sessionId: "restored" });
});

it("routes a completion to the detached window showing its chat", async () => {
  const detached = workspaceWindow();
  detached.state.url = chatWindowUrl;
  detached.state.focused = true;
  const workspace = workspaceWindow();
  const nav = {
    ...navigation(),
    chatPresentation: (sender: unknown) =>
      sender === detached.sender ? true : undefined,
  };
  host.windows.mockReturnValue([workspace.window, detached.window]);

  await notifyNativeChat(workspaceId, event, nav, () => true);
  expect(host.shown).not.toHaveBeenCalled();

  detached.state.focused = false;
  workspace.state.focused = true;
  await notifyNativeChat(workspaceId, event, nav, () => true);
  host.click!();
  expect(workspace.window.focus).not.toHaveBeenCalled();
  expect(detached.take()).toEqual({ sessionId: event.sessionId });
});

it("shows the actual question on a background side tab and routes only to its owning frame", () => {
  const owner = workspaceWindow();
  const other = workspaceWindow();
  owner.state.focused = true;
  host.windows.mockReturnValue([other.window, owner.window]);
  let presented: boolean | undefined = true;
  const session = { id: "side/session" };
  const question: NativeChatLifecycle = {
    kind: "question_asked",
    sessionId: session.id,
    turnId: "turn",
    session,
    side: true,
    waitId: "w",
    title: "Poster",
    question: "Which paper size?",
  };
  const nav = {
    ...navigation(),
    chatPresentation: (sender: unknown, source: unknown) =>
      sender === owner.sender && source === session ? presented : undefined,
  };
  notifyNativeChat(workspaceId, question, nav, () => true);
  expect(host.shown).not.toHaveBeenCalled();
  presented = false;
  notifyNativeChat(workspaceId, question, nav, () => true);
  expect(host.shown).toHaveBeenCalledExactlyOnceWith({
    title: "Poster",
    body: "Which paper size?",
  });
  host.click!();
  expect(owner.take()).toEqual({ sessionId: session.id, side: true });
  expect(other.take()).toBeNull();
  presented = undefined;
  host.click!();
  expect(owner.take()).toBeNull();
  expect(host.open).not.toHaveBeenCalled();
});

it("opens the exact saved chat on notification click and withdraws a retired click", () => {
  const nav = navigation();
  const opened = {};
  host.open.mockReturnValue(opened);
  let current = true;
  notifyNativeChat(workspaceId, event, nav, () => current);
  expect(host.shown).toHaveBeenCalledExactlyOnceWith({
    title: "Grida Agent",
    body: "Turn completed",
  });
  const click = host.click!;
  click();
  expect(host.open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      workspace_id: workspaceId,
      session_id: event.sessionId,
    })
  );
  expect(nav.register).toHaveBeenCalledExactlyOnceWith(opened);
  current = false;
  click();
  expect(host.open).toHaveBeenCalledTimes(1);
});

it("shows the chat title and a single-line response excerpt, even if one read is unavailable", async () => {
  const nav = navigation();
  const readPreview = vi.fn<() => Promise<NativeChatCompletionPreview>>();
  readPreview
    .mockResolvedValueOnce({ title: "Poster", text: "Ready.\n\n  Print it." })
    .mockResolvedValueOnce({ title: null, text: "Still ready." })
    .mockResolvedValueOnce({ title: "Poster", text: "  \n" })
    .mockRejectedValueOnce(new Error("worker unavailable"));
  for (const expected of [
    { title: "Poster", body: "Ready. Print it." },
    { title: "Grida Agent", body: "Still ready." },
    { title: "Poster", body: "Turn completed" },
    { title: "Grida Agent", body: "Turn completed" },
  ]) {
    await notifyNativeChat(
      workspaceId,
      { ...event, readPreview },
      nav,
      () => true
    );
    expect(host.shown).toHaveBeenLastCalledWith(expected);
  }
  expect(host.shown).toHaveBeenCalledTimes(4);
});

it.each(["focused", "retired"] as const)(
  "suppresses a completion that becomes %s while its preview is being read",
  async (reason) => {
    const target = workspaceWindow();
    host.windows.mockReturnValue([target.window]);
    const pending = Promise.withResolvers<NativeChatCompletionPreview>();
    const readPreview = vi.fn<() => Promise<NativeChatCompletionPreview>>(
      () => pending.promise
    );
    let presented = true;
    const nav = {
      ...navigation(),
      chatPresentation: () => presented,
    };
    let current = true;
    const notify = () =>
      notifyNativeChat(
        workspaceId,
        { ...event, readPreview },
        nav,
        () => current
      );

    target.state.focused = true;
    await notify();
    expect(readPreview).not.toHaveBeenCalled();
    presented = false;
    const showing = notify();
    expect(readPreview).toHaveBeenCalledOnce();
    if (reason === "focused") presented = true;
    else current = false;
    pending.resolve({ title: "Poster", text: "Print it." });
    await showing;
    expect(host.shown).not.toHaveBeenCalled();
  }
);

it("suppresses watched work and user cancellation, and only wakes the pane when clicked", () => {
  const nav = { ...navigation(), chatPresentation: () => true };
  const target = workspaceWindow();
  const { send } = target;
  target.state.focused = true;
  host.windows.mockReturnValue([target.window]);
  notifyNativeChat(workspaceId, event, nav, () => true);
  target.state.focused = false;
  notifyNativeChat(
    workspaceId,
    { ...event, kind: "settled", status: "cancelled" },
    nav,
    () => true
  );
  expect(host.shown).not.toHaveBeenCalled();
  notifyNativeChat(
    workspaceId,
    {
      kind: "approval_required",
      sessionId: event.sessionId,
      turnId: event.turnId,
      waitId: "wait-1",
    },
    nav,
    () => true
  );
  expect(host.shown).toHaveBeenCalledExactlyOnceWith({
    title: "Grida Agent",
    body: "Waiting for your approval",
  });
  host.click!();
  expect(send).toHaveBeenCalledExactlyOnceWith("grida:agent:focus-session");
  expect(host.open).not.toHaveBeenCalled();
  const profileId = "d".repeat(64);
  notifyNativeChat(workspaceId, event, nav, () => true, profileId);
  host.click!();
  expect(send).toHaveBeenLastCalledWith("grida:agent:focus-session");
});

it("retains only the latest click through a same-workspace load and serves it once to the exact top frame", () => {
  const nav = navigation();
  const target = workspaceWindow();
  const profileId = "c".repeat(64);
  target.state.loading = true;
  host.windows.mockReturnValue([target.window]);
  notifyNativeChat(workspaceId, event, nav, () => true);
  host.click!();
  notifyNativeChat(
    workspaceId,
    { ...event, sessionId: "last-chat" },
    nav,
    () => true,
    profileId
  );
  host.click!();
  expect(target.take()).toBeNull();
  expect(target.send).not.toHaveBeenCalled();
  target.sender.emit("did-start-navigation", {
    isMainFrame: true,
    isSameDocument: false,
    url: target.href,
  });
  target.sender.emit("did-navigate", {}, target.href);
  target.state.loading = false;
  target.sender.emit("did-finish-load");
  expect(target.send).not.toHaveBeenCalled();
  expect(target.take({ ...target.frame })).toBeNull();
  expect(target.take()).toEqual({ sessionId: "last-chat", profileId });
  expect(target.take()).toBeNull();
});

it("withdraws pending focus after cross-workspace navigation, renderer loss or owner invalidation", () => {
  const nav = navigation();
  const target = workspaceWindow();
  host.windows.mockReturnValue([target.window]);
  let current = true;
  const stage = () => {
    notifyNativeChat(workspaceId, event, nav, () => current);
    host.click!();
  };
  stage();
  target.sender.emit("did-start-navigation", {
    isMainFrame: true,
    isSameDocument: true,
    url: target.href.replace(workspaceId, "other-workspace"),
  });
  expect(target.take()).toBeNull();
  stage();
  target.state.url = target.href.replace(workspaceId, "other-workspace");
  expect(target.take()).toBeNull();
  target.state.url = target.href;
  expect(target.take()).toBeNull();
  stage();
  target.sender.emit("render-process-gone");
  expect(target.take()).toBeNull();
  stage();
  current = false;
  expect(target.take()).toBeNull();
  current = true;
  stage();
  nav.admits.mockReturnValue(false);
  expect(target.take()).toBeNull();
  nav.admits.mockReturnValue(true);
  expect(target.take()).toBeNull();
});
