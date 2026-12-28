// GRIDA-SEC-004 — navigation can proceed only after the current chat returns.
import { EventEmitter } from "node:events";
import { realpath } from "node:fs/promises";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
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
  confirmNativeChatWindowPresentation,
  focusNativeChat,
  nativeChatDraftWindowStatus,
  nativeChatWindowExtension,
  notifyChat,
  notifyNativeChat,
  openNativeChatWindow,
  readNativeChatWindowState,
  returnNativeChatToMainWindow,
  takeNativeNotificationFocus,
} from "./agent-notifications";
import { IPC_CHANNELS } from "../bridge/contract";
import { CHAT_WINDOW_FILM_ENTRY } from "../bridge/native-chat-window";
import { VideoChatHost, videoWorkspaceUrl } from "./video-chat-host";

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
  BrowserWindow: {
    getAllWindows: host.windows,
    fromWebContents: (sender: unknown) =>
      host
        .windows()
        .find(
          (window) =>
            (window as { webContents: unknown }).webContents === sender
        ),
  },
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
    allowReopen: true,
    focusGrida:
      vi.fn<
        (
          window: BrowserWindow,
          sessionId: string,
          current: () => boolean
        ) => void
      >(),
    chatPresentation: (sender: unknown, session: NativeChatSession) => {
      const window = host
        .windows()
        .find((w) => (w as BrowserWindow).webContents === sender) as
        | BrowserWindow
        | undefined;
      const url = window?.webContents.getURL();
      if (!url) return;
      const params = new URL(url).searchParams;
      if (params.has("chat-window"))
        return params.get("session") === session.id;
    },
    can_open: () => true,
    admits: vi.fn<() => boolean>(() => true),
    register: vi.fn<(window: unknown) => boolean>(() => true),
    focus_entry: vi.fn<() => void>(),
  };
}

function workspaceWindow() {
  const href = `grida-app://desktop/desktop/workspace?id=${workspaceId}`;
  const send = vi.fn<(channel: string, payload: unknown) => void>();
  const state = { url: href, loading: false, focused: false, destroyed: false };
  const frame = {
    get url() {
      return state.url;
    },
    isDestroyed: () => state.destroyed,
    detached: false,
    send,
  };
  const sender = Object.assign(new EventEmitter(), {
    getURL: () => state.url,
    isDestroyed: () => state.destroyed,
    isLoadingMainFrame: () => state.loading,
    mainFrame: frame,
    ipc: { handle: vi.fn<() => void>() },
  });
  const events = new EventEmitter();
  const close = vi.fn<() => void>(() => {
    let prevented = false;
    events.emit("close", {
      preventDefault: () => {
        prevented = true;
      },
    });
    if (prevented) return;
    state.destroyed = true;
    events.emit("closed");
  });
  const window = Object.assign(events, {
    isDestroyed: () => state.destroyed,
    isFocused: () => state.focused,
    isMinimized: () => false,
    focus: vi.fn<() => void>(),
    show: vi.fn<() => void>(),
    close,
    destroy: vi.fn<() => void>(() => close()),
    loadURL: vi
      .fn<(url: string) => Promise<void>>()
      .mockResolvedValue(undefined),
    webContents: sender,
  });
  const invoke = (requestedFrame = frame) =>
    ({
      sender,
      senderFrame: requestedFrame,
    }) as unknown as IpcMainInvokeEvent;
  const take = (requestedFrame = frame) =>
    takeNativeNotificationFocus(invoke(requestedFrame));
  return { href, send, state, frame, sender, window, take, invoke };
}

beforeEach(() => {
  vi.clearAllMocks();
  host.windows.mockReturnValue([]);
  host.click = undefined;
});

it("checks a live grant and focus again before exposing a reply", async () => {
  const authorized = Promise.withResolvers<boolean>();
  const readPreview = vi.fn<() => Promise<{ title: null; text: null }>>();
  let focused = false;
  const pending = notifyChat(
    {
      ...event,
      kind: "settled",
      status: "succeeded",
      session: { id: event.sessionId },
      readPreview,
    },
    {
      title: "Claude",
      background: () => !focused,
      current: () => true,
      authorized: () => authorized.promise,
      attend: () => {},
    }
  );
  focused = true;
  authorized.resolve(true);
  await pending;
  expect(readPreview).not.toHaveBeenCalled();
  expect(host.shown).not.toHaveBeenCalled();
});

it("keeps the native model and latest session staged while a local pane returns", () => {
  const target = workspaceWindow();
  host.windows.mockReturnValue([target.window]);
  const focusGrida =
    vi.fn<NonNullable<Parameters<typeof focusNativeChat>[2]["focusGrida"]>>();
  const nav = { ...navigation(), focusGrida };
  const intent = { sessionId: "saved-chat", profileId: "1".repeat(64) };
  focusNativeChat(workspaceId, { sessionId: "older" }, nav);
  const older = focusGrida.mock.calls[0][2];
  expect(older()).toBe(true);
  focusNativeChat(workspaceId, intent, nav);
  expect(older()).toBe(false);
  const [window, id, current] = focusGrida.mock.calls[1];
  expect(window).toBe(target.window);
  expect(id).toBe(intent.sessionId);
  expect(current()).toBe(true);
  expect(target.take()).toEqual(intent);
  expect(current()).toBe(false);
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

function detachedWindow() {
  const detached = workspaceWindow();
  detached.state.url = "";
  detached.window.loadURL.mockImplementation(async (url) => {
    detached.state.url = url;
  });
  host.open.mockReturnValueOnce(detached.window);
  host.path.mockImplementation((options) => {
    const { session_id } = options as { session_id: string };
    return `/desktop/workspace?chat-window=1&id=${workspaceId}&session=${session_id}`;
  });
  return detached;
}

const handoffStateChannel = IPC_CHANNELS.NATIVE_CHAT_WINDOW_STATE_CHANGED;
const standalone = { poppedOut: false, canReturn: false };
const originDetached = { ...standalone, poppedOut: true };
const popupPaired = { ...standalone, canReturn: true };
const firstChat = { session: { id: "first-chat" }, profileId: "b".repeat(64) };
const secondChat = { session: { id: "second-chat" } };

it("pairs a Film pop-out to its admitted project and shares the comment channel only with the pair", async () => {
  const origin = workspaceWindow();
  const ordinary = workspaceWindow();
  const popup = detachedWindow();
  const entry = "selected.nothing";
  const target = `/desktop/workspace?chat-window=1&id=${workspaceId}#${CHAT_WINDOW_FILM_ENTRY}=${entry}`;
  const project = {
    projectId: "film-one",
    projectTitle: "Film",
    projectRoot: "/film",
    chatScope: "video/film-one",
    chatProjectEntry: entry,
  };
  origin.state.url = videoWorkspaceUrl(project.projectId, workspaceId);
  host.windows.mockReturnValue([origin.window, ordinary.window, popup.window]);
  host.path.mockReturnValue(target);

  await expect(
    openNativeChatWindow(workspaceId, firstChat, navigation(), origin.invoke())
  ).resolves.toBe(false);
  const film = new VideoChatHost(
    origin.window as unknown as BrowserWindow,
    () => true,
    async () => {}
  );
  const scope = {
    workspace: {
      id: workspaceId,
      name: "Film",
      root: "/film",
      opened_at: 0,
      pinned: false,
    },
  };
  film.activate(project, scope, true);
  await expect(
    openNativeChatWindow(
      workspaceId,
      firstChat,
      {
        ...navigation(),
        chatPresentation: (sender: unknown, session) =>
          sender === popup.sender && session === firstChat.session,
      },
      origin.invoke()
    )
  ).resolves.toBe(true);
  expect(host.path).toHaveBeenCalledWith(
    expect.objectContaining({ chat_film_entry: entry })
  );
  const state = readNativeChatWindowState(origin.invoke());
  expect(state).toMatchObject({
    ...originDetached,
    capturedInputChannel: expect.any(String),
  });
  expect(readNativeChatWindowState(popup.invoke())).toEqual({
    ...popupPaired,
    capturedInputChannel: state.capturedInputChannel,
  });
  expect(readNativeChatWindowState(ordinary.invoke())).toEqual(standalone);
  expect(nativeChatWindowExtension(popup.invoke(), workspaceId)).toBe(
    "desktop-film"
  );
  expect(
    nativeChatWindowExtension(ordinary.invoke(), workspaceId)
  ).toBeUndefined();
  expect(() =>
    nativeChatWindowExtension(popup.invoke(), "ffffffffffffffff")
  ).toThrow("native_chat_extension_scope_changed");
  ordinary.state.url = new URL(target, ordinary.href).href;
  expect(() =>
    nativeChatWindowExtension(ordinary.invoke(), workspaceId)
  ).toThrow("native_chat_extension_scope_changed");
  expect(readNativeChatWindowState(popup.invoke(origin.frame))).toEqual(
    standalone
  );

  const navigatingPopup = { isMainFrame: true, url: popup.state.url };
  popup.sender.emit("did-start-navigation", {
    ...navigatingPopup,
    isSameDocument: true,
  });
  expect(readNativeChatWindowState(origin.invoke())).toEqual(state);
  popup.sender.emit("did-start-navigation", {
    ...navigatingPopup,
    isSameDocument: false,
  });
  const reloaded = readNativeChatWindowState(origin.invoke());
  expect(reloaded.poppedOut).toBe(true);
  expect(reloaded.capturedInputChannel).not.toBe(state.capturedInputChannel);
  expect(origin.send).toHaveBeenLastCalledWith(handoffStateChannel, reloaded);
  const reloadedPopup = {
    ...popupPaired,
    capturedInputChannel: reloaded.capturedInputChannel,
  };
  expect(readNativeChatWindowState(popup.invoke())).toEqual(reloadedPopup);
  popup.sender.emit("did-finish-load");
  expect(popup.send).toHaveBeenLastCalledWith(
    handoffStateChannel,
    reloadedPopup
  );

  origin.state.url = videoWorkspaceUrl("film-two", workspaceId);
  film.activate({ ...project, projectId: "film-two" }, scope, true);
  origin.sender.emit("did-start-navigation", {
    isMainFrame: true,
    url: origin.state.url,
  });
  expect(readNativeChatWindowState(origin.invoke())).toEqual(standalone);
  expect(readNativeChatWindowState(popup.invoke())).toEqual(standalone);
  expect(() => nativeChatWindowExtension(popup.invoke(), workspaceId)).toThrow(
    "native_chat_extension_scope_changed"
  );
  popup.window.close();
});

it("binds Film instructions before a draft popup confirms its presentation", async () => {
  const origin = workspaceWindow();
  const popup = detachedWindow();
  const projectId = "film-draft";
  const entry = "selected.nothing";
  origin.state.url = videoWorkspaceUrl(projectId, workspaceId);
  host.windows.mockReturnValue([origin.window, popup.window]);
  host.path.mockReturnValue(
    `/desktop/workspace?chat-window=1&id=${workspaceId}#${CHAT_WINDOW_FILM_ENTRY}=${entry}`
  );
  const film = new VideoChatHost(
    origin.window as unknown as BrowserWindow,
    () => true,
    async () => {}
  );
  film.activate(
    {
      projectId,
      projectTitle: "Film",
      projectRoot: "/film",
      chatScope: "video/film-draft",
      chatProjectEntry: entry,
    },
    {
      workspace: {
        id: workspaceId,
        name: "Film",
        root: "/film",
        opened_at: 0,
        pinned: false,
      },
    },
    true
  );
  const opening = openNativeChatWindow(
    workspaceId,
    {
      draftId: "film-draft",
      checkpoint: { document: "revision", attachment: null },
    },
    navigation(),
    origin.invoke()
  );
  await vi.waitFor(() => expect(popup.state.url).toContain("chat-window=1"));
  expect(nativeChatWindowExtension(popup.invoke(), workspaceId)).toBe(
    "desktop-film"
  );
  film.reset();
  expect(() => nativeChatWindowExtension(popup.invoke(), workspaceId)).toThrow(
    "native_chat_extension_scope_changed"
  );
  nativeChatDraftWindowStatus(popup.invoke(), "ready");
  await expect(opening).resolves.toBe(false);
  expect(popup.state.destroyed).toBe(true);
});

it("keeps both ends of a draft handoff until the paired popup confirms them", async () => {
  const workspace = workspaceWindow();
  const popup = detachedWindow();
  const nav = navigation();
  host.windows.mockReturnValue([workspace.window, popup.window]);
  const draft = {
    draftId: "draft-id",
    checkpoint: { document: "revision", attachment: null },
  };
  const open = openNativeChatWindow(
    workspaceId,
    draft,
    nav,
    workspace.invoke()
  );
  await vi.waitFor(() => expect(popup.state.url).toContain("chat-window=1"));
  confirmNativeChatWindowPresentation(popup.invoke());
  expect(() =>
    nativeChatDraftWindowStatus(popup.invoke(workspace.frame), "ready")
  ).toThrow("native_chat_window_unavailable");
  expect(readNativeChatWindowState(workspace.invoke())).toEqual(standalone);
  nativeChatDraftWindowStatus(popup.invoke(), "ready");
  await expect(open).resolves.toBe(true);
  expect(readNativeChatWindowState(workspace.invoke())).toEqual(originDetached);
  await expect(
    openNativeChatWindow(workspaceId, firstChat, nav, workspace.invoke())
  ).resolves.toBe(false);
  expect(popup.window.destroy).not.toHaveBeenCalled();

  const other = workspaceWindow();
  host.open.mockReturnValueOnce(other.window);
  expect(
    focusNativeChat(workspaceId, { sessionId: firstChat.session.id }, nav)
  ).toBe(true);
  expect(nav.register).toHaveBeenLastCalledWith(other.window);
  expect(readNativeChatWindowState(workspace.invoke())).toEqual(originDetached);
  expect(readNativeChatWindowState(popup.invoke())).toEqual(popupPaired);

  const refused = vi.fn<() => void>();
  const returned = vi.fn<() => void>();
  returnNativeChatToMainWindow(popup.invoke(), refused);
  expect(popup.state.destroyed).toBe(false);
  expect(readNativeChatWindowState(popup.invoke())).toEqual({
    ...popupPaired,
    draftClosing: true,
  });
  nativeChatDraftWindowStatus(popup.invoke(), "refused");
  expect(readNativeChatWindowState(popup.invoke())).toEqual(popupPaired);
  expect(refused).not.toHaveBeenCalled();
  returnNativeChatToMainWindow(popup.invoke(), returned);
  expect(returned).not.toHaveBeenCalled();
  expect(readNativeChatWindowState(workspace.invoke())).toEqual(originDetached);
  nativeChatDraftWindowStatus(popup.invoke(), "returned");
  await vi.waitFor(() => expect(popup.state.destroyed).toBe(true));
  expect(refused).not.toHaveBeenCalled();
  expect(returned).toHaveBeenCalledOnce();
  expect(workspace.window.focus).toHaveBeenCalledOnce();
  expect(readNativeChatWindowState(workspace.invoke())).toMatchObject({
    ...standalone,
    draftReturned: { draftId: draft.draftId },
  });
});

it("keeps the source docked when the popup cannot restore the draft", async () => {
  const workspace = workspaceWindow();
  const popup = detachedWindow();
  host.windows.mockReturnValue([workspace.window, popup.window]);
  const open = openNativeChatWindow(
    workspaceId,
    {
      draftId: "unavailable-draft",
      checkpoint: { document: "revision", attachment: null },
    },
    navigation(),
    workspace.invoke()
  );
  await vi.waitFor(() => expect(popup.state.url).toContain("chat-window=1"));
  nativeChatDraftWindowStatus(popup.invoke(), "refused");
  await expect(open).resolves.toBe(false);
  expect(popup.window.show).not.toHaveBeenCalled();
  expect(readNativeChatWindowState(workspace.invoke())).toEqual(standalone);
});

it("collapses the source only after the popup presents the requested chat and restores it on Return", async () => {
  const workspace = workspaceWindow();
  const detached = detachedWindow();
  let presented: NativeChatSession | undefined;
  const nav = {
    ...navigation(),
    chatPresentation: (sender: unknown, session: NativeChatSession) =>
      sender === detached.sender && presented === session ? true : undefined,
  };
  host.windows.mockReturnValue([workspace.window, detached.window]);
  const load = Promise.withResolvers<void>();
  detached.window.loadURL.mockImplementationOnce(async (url) => {
    await load.promise;
    detached.state.url = url;
  });
  const open = openNativeChatWindow(
    workspaceId,
    firstChat,
    nav,
    workspace.invoke()
  );

  await vi.waitFor(() =>
    expect(detached.window.loadURL).toHaveBeenCalledOnce()
  );
  expect(readNativeChatWindowState(workspace.invoke())).toEqual(standalone);
  expect(workspace.send).not.toHaveBeenCalled();
  load.resolve();
  await vi.waitFor(() => expect(detached.state.url).toContain("chat-window=1"));
  expect(nav.register).toHaveBeenCalledExactlyOnceWith(detached.window);
  expect(host.open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      workspace_id: workspaceId,
      session_id: firstChat.session.id,
      profile_id: firstChat.profileId,
      chat_window: true,
    })
  );
  expect(readNativeChatWindowState(workspace.invoke())).toEqual(standalone);
  presented = secondChat.session;
  confirmNativeChatWindowPresentation(detached.invoke());
  expect(workspace.send).not.toHaveBeenCalled();
  presented = firstChat.session;
  confirmNativeChatWindowPresentation(detached.invoke(workspace.frame));
  expect(workspace.send).not.toHaveBeenCalled();
  confirmNativeChatWindowPresentation(detached.invoke());
  await expect(open).resolves.toBe(true);
  expect(workspace.send).toHaveBeenLastCalledWith(
    handoffStateChannel,
    originDetached
  );
  expect(detached.send).toHaveBeenLastCalledWith(
    handoffStateChannel,
    popupPaired
  );
  expect(readNativeChatWindowState(workspace.invoke())).toEqual(originDetached);
  expect(readNativeChatWindowState(detached.invoke())).toEqual(popupPaired);
  expect(() => returnNativeChatToMainWindow(workspace.invoke())).toThrow(
    "native_chat_window_origin_unavailable"
  );
  expect(() =>
    returnNativeChatToMainWindow(detached.invoke(workspace.frame))
  ).toThrow("native_chat_window_origin_unavailable");
  returnNativeChatToMainWindow(detached.invoke());
  expect(detached.window.close).toHaveBeenCalledOnce();
  expect(workspace.window.focus).toHaveBeenCalledOnce();
  expect(workspace.send).toHaveBeenLastCalledWith(
    handoffStateChannel,
    standalone
  );
  expect(readNativeChatWindowState(workspace.invoke())).toEqual(standalone);
});

it("replaces a popup on retarget and reuses it for the chat it already presents", async () => {
  const presented = new Map<unknown, NativeChatSession>();
  const chatPresentation = (sender: unknown, session: NativeChatSession) =>
    presented.get(sender) === session ? true : undefined;
  const nav = { ...navigation(), chatPresentation };
  const first = workspaceWindow();
  const second = workspaceWindow();
  const detached = detachedWindow();
  const replacement = detachedWindow();
  host.windows.mockReturnValue([
    first.window,
    second.window,
    detached.window,
    replacement.window,
  ]);
  const opening = openNativeChatWindow(
    workspaceId,
    firstChat,
    nav,
    first.invoke()
  );
  await vi.waitFor(() =>
    expect(detached.window.loadURL).toHaveBeenCalledOnce()
  );
  presented.set(detached.sender, firstChat.session);
  confirmNativeChatWindowPresentation(detached.invoke());
  await expect(opening).resolves.toBe(true);
  const retarget = openNativeChatWindow(
    workspaceId,
    secondChat,
    nav,
    second.invoke()
  );
  await vi.waitFor(() =>
    expect(replacement.window.loadURL).toHaveBeenCalledExactlyOnceWith(
      `${chatWindowUrl}&session=second-chat`
    )
  );
  expect(detached.window.destroy).not.toHaveBeenCalled();
  expect(replacement.window.show).not.toHaveBeenCalled();
  expect(readNativeChatWindowState(first.invoke())).toEqual(originDetached);
  expect(readNativeChatWindowState(second.invoke())).toEqual(standalone);
  presented.set(replacement.sender, secondChat.session);
  confirmNativeChatWindowPresentation(replacement.invoke());
  await expect(retarget).resolves.toBe(true);
  expect(detached.window.destroy).toHaveBeenCalledOnce();
  expect(first.send).toHaveBeenLastCalledWith(handoffStateChannel, standalone);
  expect(second.send).toHaveBeenLastCalledWith(
    handoffStateChannel,
    originDetached
  );
  expect(readNativeChatWindowState(replacement.invoke())).toEqual(popupPaired);
  await expect(
    openNativeChatWindow(workspaceId, secondChat, nav, second.invoke())
  ).resolves.toBe(true);
  expect(host.open).toHaveBeenCalledTimes(2);
  expect(replacement.window.loadURL).toHaveBeenCalledOnce();
  replacement.window.close();
  expect(second.send).toHaveBeenLastCalledWith(handoffStateChannel, standalone);
  expect(second.window.loadURL).not.toHaveBeenCalled();
});

it("leaves the docked chat in place if the popup closes before presenting the chat", async () => {
  const workspace = workspaceWindow();
  const detached = detachedWindow();
  const nav = { ...navigation(), chatPresentation: () => undefined };
  host.windows.mockReturnValue([workspace.window, detached.window]);
  const opening = openNativeChatWindow(
    workspaceId,
    firstChat,
    nav,
    workspace.invoke()
  );
  await vi.waitFor(() =>
    expect(detached.window.loadURL).toHaveBeenCalledOnce()
  );
  detached.window.close();
  await expect(opening).resolves.toBe(false);
  expect(readNativeChatWindowState(workspace.invoke())).toEqual(standalone);
  expect(workspace.send).not.toHaveBeenCalled();
});

it("keeps the original popup when its replacement never presents", async () => {
  const workspace = workspaceWindow();
  const detached = detachedWindow();
  const replacement = detachedWindow();
  const chatPresentation = (sender: unknown, session: NativeChatSession) =>
    sender === detached.sender && session === firstChat.session;
  const nav = { ...navigation(), chatPresentation };
  host.windows.mockReturnValue([
    workspace.window,
    detached.window,
    replacement.window,
  ]);
  await expect(
    openNativeChatWindow(workspaceId, firstChat, nav, workspace.invoke())
  ).resolves.toBe(true);
  vi.useFakeTimers();
  try {
    const opening = openNativeChatWindow(
      workspaceId,
      secondChat,
      nav,
      workspace.invoke()
    );
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(opening).resolves.toBe(false);
    expect(replacement.window.loadURL).toHaveBeenCalledOnce();
    expect(replacement.window.destroy).toHaveBeenCalledOnce();
    expect(detached.window.destroy).not.toHaveBeenCalled();
    expect(readNativeChatWindowState(workspace.invoke())).toEqual(
      originDetached
    );
    expect(readNativeChatWindowState(detached.invoke())).toEqual(popupPaired);
  } finally {
    vi.useRealTimers();
    detached.window.close();
  }
});

it("keeps a popup usable without Return after its exact source leaves the workspace", async () => {
  const nav = navigation();
  const workspace = workspaceWindow();
  const detached = detachedWindow();
  host.windows.mockReturnValue([workspace.window, detached.window]);
  await expect(
    openNativeChatWindow("ffffffffffffffff", firstChat, nav, workspace.invoke())
  ).resolves.toBe(false);
  await expect(
    openNativeChatWindow(workspaceId, firstChat, nav, workspace.invoke())
  ).resolves.toBe(true);
  workspace.state.url =
    "grida-app://desktop/desktop/workspace?id=ffffffffffffffff";
  workspace.sender.emit("did-navigate-in-page", {}, workspace.state.url, true);
  expect(detached.send).toHaveBeenLastCalledWith(
    handoffStateChannel,
    standalone
  );
  expect(readNativeChatWindowState(detached.invoke())).toEqual(standalone);
  expect(() => returnNativeChatToMainWindow(detached.invoke())).toThrow(
    "native_chat_window_origin_unavailable"
  );
  expect(detached.window.close).not.toHaveBeenCalled();
  expect(workspace.window.focus).not.toHaveBeenCalled();
  detached.window.close();
});

it.each(["source selection changes", "replacement fails to load"])(
  "preserves the original popup and handoff when the %s",
  async (failure) => {
    const nav = navigation();
    const first = workspaceWindow();
    const second = workspaceWindow();
    const detached = detachedWindow();
    const replacement = detachedWindow();
    host.windows.mockReturnValue([
      first.window,
      second.window,
      detached.window,
      replacement.window,
    ]);
    await expect(
      openNativeChatWindow(workspaceId, firstChat, nav, first.invoke())
    ).resolves.toBe(true);

    let active = true;
    const loading = Promise.withResolvers<void>();
    replacement.window.loadURL.mockImplementationOnce(async (url) => {
      await loading.promise;
      replacement.state.url = url;
    });
    const opening = openNativeChatWindow(
      workspaceId,
      secondChat,
      nav,
      second.invoke(),
      () => active
    );
    await vi.waitFor(() =>
      expect(replacement.window.loadURL).toHaveBeenCalledOnce()
    );
    expect(replacement.window.show).not.toHaveBeenCalled();
    expect(detached.window.loadURL).toHaveBeenCalledOnce();
    expect(readNativeChatWindowState(detached.invoke())).toEqual(popupPaired);

    if (failure === "replacement fails to load") {
      loading.reject(new Error("load failed"));
    } else {
      active = false;
      loading.resolve();
    }
    await expect(opening).resolves.toBe(false);
    expect(replacement.window.destroy).toHaveBeenCalledOnce();
    expect(replacement.window.show).not.toHaveBeenCalled();
    expect(detached.window.destroy).not.toHaveBeenCalled();
    expect(detached.state.url).toBe(`${chatWindowUrl}&session=first-chat`);
    expect(first.send).toHaveBeenLastCalledWith(
      handoffStateChannel,
      originDetached
    );
    expect(second.send).not.toHaveBeenCalled();
    expect(readNativeChatWindowState(detached.invoke())).toEqual(popupPaired);
    returnNativeChatToMainWindow(detached.invoke());
    expect(first.window.focus).toHaveBeenCalledOnce();
    expect(second.window.focus).not.toHaveBeenCalled();
  }
);

it("keeps Chat visible in its source when opening fails and restores it if the popup renderer dies", async () => {
  const nav = navigation();
  const workspace = workspaceWindow();
  let detached = detachedWindow();
  host.windows.mockReturnValue([workspace.window, detached.window]);
  detached.window.loadURL.mockRejectedValueOnce(new Error("load failed"));
  await expect(
    openNativeChatWindow(workspaceId, firstChat, nav, workspace.invoke())
  ).resolves.toBe(false);
  expect(workspace.send).not.toHaveBeenCalled();

  detached = detachedWindow();
  host.windows.mockReturnValue([workspace.window, detached.window]);
  await expect(
    openNativeChatWindow(workspaceId, firstChat, nav, workspace.invoke())
  ).resolves.toBe(true);
  detached.sender.emit("render-process-gone");
  expect(workspace.send).toHaveBeenLastCalledWith(
    handoffStateChannel,
    standalone
  );
  detached.window.close();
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

it("restores an ordinary Workbench chat when the same workspace is open in Videos", () => {
  const nav = navigation();
  const video = workspaceWindow();
  video.state.url = `grida-app://desktop/desktop/workspace?video=1&id=${workspaceId}`;
  const workspace = workspaceWindow();
  host.windows.mockReturnValue([video.window, workspace.window]);

  expect(focusNativeChat(workspaceId, { sessionId: "restored" }, nav)).toBe(
    true
  );
  expect(video.window.focus).not.toHaveBeenCalled();
  expect(workspace.window.focus).toHaveBeenCalledOnce();
  expect(workspace.take()).toEqual({ sessionId: "restored" });
});

it.each(["docked", "popped out"])(
  "notifies for a hidden side tab and focuses its owner with the main chat %s",
  async (chat) => {
    const owner = workspaceWindow();
    const other = workspaceWindow();
    const poppedOut = chat === "popped out";
    const popup = poppedOut ? detachedWindow() : workspaceWindow();
    owner.state.focused = true;
    host.windows.mockReturnValue([
      other.window,
      owner.window,
      ...(poppedOut ? [popup.window] : []),
    ]);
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
      chatPresentation: (sender: unknown, source: unknown) => {
        if (sender === popup.sender && source === firstChat.session)
          return true;
        if (sender === owner.sender && source === session) return presented;
      },
    };
    const opened = poppedOut
      ? await openNativeChatWindow(workspaceId, firstChat, nav, owner.invoke())
      : false;
    const expectedOrigin = poppedOut ? originDetached : standalone;
    expect(opened).toBe(poppedOut);
    expect(readNativeChatWindowState(owner.invoke())).toEqual(expectedOrigin);

    await notifyNativeChat(workspaceId, question, nav, () => true);
    expect(host.shown).not.toHaveBeenCalled();
    presented = false;
    await notifyNativeChat(workspaceId, question, nav, () => true);
    expect(host.shown).toHaveBeenCalledExactlyOnceWith({
      title: "Poster",
      body: "Which paper size?",
    });
    host.click!();
    expect(owner.take()).toEqual({ sessionId: session.id, side: true });
    expect(other.take()).toBeNull();
    expect(readNativeChatWindowState(owner.invoke())).toEqual(expectedOrigin);
    expect(readNativeChatWindowState(popup.invoke())).toEqual(
      poppedOut ? popupPaired : standalone
    );
    popup.window.close();
    presented = undefined;
    host.click!();
    expect(owner.take()).toBeNull();
    expect(host.open).toHaveBeenCalledTimes(poppedOut ? 1 : 0);
  }
);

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
    .mockResolvedValueOnce({
      title: "Poster",
      text: '::browser-complete{title="Checked the poster"}\n**Ready.**\n\n  Print it.',
    })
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
