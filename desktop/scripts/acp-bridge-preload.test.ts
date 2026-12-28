// GRIDA-SEC-004 — scope chat history and navigation to the current project window.
import type { NativeChatWindowState } from "@grida/desktop-bridge";
import { afterEach, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "../src/bridge/contract";
import {
  exposeAgentPreferences,
  exposeChat,
  exposeNativeNavigation,
} from "./acp-bridge-preload";
import type { AcpBridge, AgentPreferencesBridge } from "../src/acp-contract";

type Wire = (
  channel: string,
  listener: (event: unknown, value: unknown) => void
) => void;
const { expose, invoke, on, removeListener } = vi.hoisted(() => ({
  expose: vi.fn<(key: string, bridge: AcpBridge) => void>(),
  invoke: vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>(),
  on: vi.fn<Wire>(),
  removeListener: vi.fn<Wire>(),
}));
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: expose },
  ipcRenderer: { invoke, on, removeListener },
}));
const base = "grida-app://desktop/desktop/workspace?";
const id = "id=0123456789abcde0";
const windowUrl =
  base + "chat-window=1&launch=aee61adc-55c4-4a30-b607-94526d8279f3&" + id;
function route(href: string, mainFrame = true) {
  vi.stubGlobal("location", { href });
  vi.stubGlobal("process", { ...process, isMainFrame: mainFrame });
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("exposes preference changes in Settings, onboarding and project chats", async () => {
  for (const href of [
    "https://desktop/desktop/settings#agents",
    "grida-app://desktop/desktop/file",
    "grida-app://desktop/desktop/auth/sign-in",
  ]) {
    route(href);
    exposeAgentPreferences();
  }
  route(base + id, false);
  exposeAgentPreferences();
  expect(expose).not.toHaveBeenCalled();
  for (const href of [
    base + id,
    windowUrl,
    "grida-app://desktop/desktop/settings#agents",
    "grida-app://desktop/desktop/onboarding",
  ]) {
    route(href);
    exposeAgentPreferences();
    expect(expose.mock.calls.at(-1)?.[0]).toBe("gridaAgentPreferences");
    const api = expose.mock.calls.at(
      -1
    )?.[1] as unknown as AgentPreferencesBridge;
    await api.set!("claude");
    expect(invoke).toHaveBeenLastCalledWith("acp:preferences:set", "claude");
  }
});

it("allows a choice only while the Home document is showing a workspace", async () => {
  const home = "grida-app://desktop/desktop/welcome";
  route(home);
  exposeAgentPreferences();
  const api = expose.mock.calls[0][1] as unknown as AgentPreferencesBridge;
  await expect(api.set!("claude")).rejects.toThrow("Inactive settings");
  route(base + id);
  await api.set!("claude");
  route(home);
  await expect(api.set!("codex")).rejects.toThrow("Inactive settings");
  expect(invoke).toHaveBeenCalledExactlyOnceWith(
    "acp:preferences:set",
    "claude"
  );
});

it("exposes only chat controls to the exact dedicated main frame", () => {
  for (const href of [
    base + id,
    windowUrl + "#extra",
    windowUrl + "&" + id,
    base + "chat-window=1&" + id,
    windowUrl.replace("desktop/", "other/"),
  ]) {
    route(href);
    expect(exposeChat("chat")).toBe(false);
  }
  route(windowUrl, false);
  expect(exposeChat("chat")).toBe(false);
  route(windowUrl);
  expect(exposeChat("workspace")).toBe(false);
  expect(expose).not.toHaveBeenCalled();
  expect(exposeChat("chat")).toBe(true);
  expect(expose).toHaveBeenCalledExactlyOnceWith(
    "gridaAcpDev",
    expect.any(Object)
  );
  const bridge: AcpBridge = expose.mock.calls[0][1];
  expect(Object.keys(bridge).sort()).toEqual([
    "copyWorkingDirectory",
    "dispatch",
    "pickFiles",
    "read",
    "readImage",
    "searchPaths",
    "subscribe",
    "window",
  ]);
  expect(bridge.window).toEqual({
    role: "chat",
    navigation: expect.any(Object),
    returnToMainWindow: expect.any(Function),
    voice: expect.any(Object),
  });
  if (bridge.window?.role === "chat") void bridge.window.returnToMainWindow();
  expect(invoke).toHaveBeenCalledExactlyOnceWith("acp:return");
  void bridge.readImage?.("current", "digest");
  expect(invoke).toHaveBeenLastCalledWith(
    "acp:read-image",
    "current",
    "digest"
  );
  void bridge.pickFiles?.("current");
  expect(invoke).toHaveBeenLastCalledWith("acp:pick-files", "current");
  void bridge.copyWorkingDirectory?.("current");
  expect(invoke).toHaveBeenLastCalledWith("acp:copy-directory", "current");
  void bridge.searchPaths?.("current", "index");
  expect(invoke).toHaveBeenLastCalledWith(
    "acp:search-paths",
    "current",
    "index"
  );
});

it("keeps placement and pop-out controls on the workspace and strips IPC events", () => {
  route(base + id);
  expect(exposeChat("workspace")).toBe(true);
  const bridge: AcpBridge = expose.mock.calls[0][1];
  const controls = bridge.window;
  if (controls?.role !== "workspace")
    throw new Error("Missing workspace controls");
  const observe = vi.fn<(value: NativeChatWindowState) => void>();
  const off = controls.onWindowStateChange(observe);
  const listener = on.mock.calls[0][1];
  const state = { poppedOut: true, canReturn: false };
  listener({ sender: "private" }, state);
  expect(observe).toHaveBeenCalledExactlyOnceWith(state);
  off();
  expect(removeListener).toHaveBeenCalledWith("acp:window-state", listener);
  void controls.popOut("current");
  expect(invoke).toHaveBeenCalledExactlyOnceWith("acp:pop-out", "current");
  expect(controls).not.toHaveProperty("returnToMainWindow");
  void controls.index?.();
  expect(invoke).toHaveBeenLastCalledWith("acp:index");
  const target = { type: "draft", agent: "claude" } as const;
  void controls.handoff?.(target);
  expect(invoke).toHaveBeenLastCalledWith("acp:handoff", target);
  void bridge.pickFiles?.("current");
  expect(invoke).toHaveBeenLastCalledWith("acp:pick-files", "current");
});

it.each(["workspace", "chat"] as const)(
  "signals a history refresh without projecting another chat's state into the %s",
  (role) => {
    route(role === "chat" ? windowUrl : base + id);
    expect(exposeChat(role)).toBe(true);
    const placement = expose.mock.calls[0][1].window;
    const history =
      placement?.role === "workspace" ? placement : placement?.navigation;
    const changed = vi.fn<() => void>();
    const stop = history?.onIndexChange?.(changed);
    expect(on).toHaveBeenCalledExactlyOnceWith(
      "acp:index-changed",
      expect.any(Function)
    );
    const listener = on.mock.calls[0][1];
    listener({ sender: "private" }, { messages: ["private"] });
    expect(changed).toHaveBeenCalledExactlyOnceWith();
    stop?.();
    expect(removeListener).toHaveBeenCalledExactlyOnceWith(
      "acp:index-changed",
      listener
    );
  }
);

it("exposes the Videos chat only on an exact main-frame project URL", () => {
  const film =
    base + "video=1&project=aee61adc-55c4-4a30-b607-94526d8279f3&" + id;
  for (const href of [
    film + "&" + id,
    film + "#wrong",
    film.replace("video=1", "video=0"),
    film.replace("aee61adc", "wrong"),
    base + "video=1&" + id,
  ]) {
    route(href);
    expect(exposeChat("workspace")).toBe(false);
  }
  route(film, false);
  expect(exposeChat("workspace")).toBe(false);
  route(film);
  expect(exposeChat("chat")).toBe(false);
  expect(exposeChat("workspace")).toBe(true);
  const placement = expose.mock.calls[0][1].window;
  if (placement?.role !== "workspace")
    throw new Error("Missing workspace controls");
  const observe = vi.fn<(value: NativeChatWindowState) => void>();
  placement.onWindowStateChange(observe);
  const listener = on.mock.calls[0][1];
  const state = {
    poppedOut: true,
    canReturn: false,
    capturedInputChannel: "channel",
  };
  listener({ sender: "private" }, state);
  expect(observe).toHaveBeenCalledExactlyOnceWith(state);
});

it("offers only the composer side of Voice to the detached chat", async () => {
  route(windowUrl);
  expect(exposeChat("chat")).toBe(true);
  const { window } = expose.mock.calls[0][1];
  if (window?.role !== "chat" || !window.voice)
    throw new Error("Missing Voice");
  const { voice } = window;
  expect(Object.keys(voice).sort()).toEqual([
    "cancel",
    "getSettings",
    "openSettings",
    "subscribe",
    "transcribe",
  ]);
  const listener = vi.fn<() => void>();
  const unsubscribe = voice.subscribe(listener);
  const [channel, receive] = on.mock.calls[0];
  expect(channel).toBe(IPC_CHANNELS.VOICE_SETTINGS_CHANGED);
  receive({ sender: "private" }, { useApiKey: false });
  expect(listener).toHaveBeenCalledExactlyOnceWith({ useApiKey: false });
  unsubscribe();
  expect(removeListener).toHaveBeenCalledWith(channel, receive);
  await voice.getSettings();
  await voice.openSettings();
  await voice.cancel("recording");
  expect(invoke.mock.calls).toEqual([
    [IPC_CHANNELS.VOICE_SETTINGS_GET],
    [IPC_CHANNELS.WINDOW_OPEN_SETTINGS, "voice"],
    [IPC_CHANNELS.VOICE_CANCEL, "recording"],
  ]);
});

it("exposes only history and navigation to a native pop-out and strips the workspace choose event", () => {
  for (const href of [
    base + id,
    windowUrl + "&" + id,
    windowUrl.replace("desktop/", "other/"),
  ]) {
    route(href);
    expect(exposeNativeNavigation()).toBe(false);
  }
  route(windowUrl, false);
  expect(exposeNativeNavigation()).toBe(false);
  route(windowUrl + "&session=chat#chat-profile=plan");
  expect(exposeNativeNavigation()).toBe(true);
  expect(expose).toHaveBeenCalledExactlyOnceWith("gridaChatNavigation", {
    index: expect.any(Function),
    onIndexChange: expect.any(Function),
    listGrida: expect.any(Function),
    choose: expect.any(Function),
  });
  route(base + id);
  exposeChat("workspace");
  const controls = expose.mock.calls[1][1].window;
  if (controls?.role !== "workspace") throw Error("Missing workspace");
  const chosen = vi.fn<(value: unknown) => void>();
  const off = controls.onChoose?.(chosen);
  const [name, listener] = on.mock.calls[0];
  expect(name).toBe("acp:choose");
  const target = { agent: "codex", id: null };
  listener({ private: true }, target);
  expect(chosen).toHaveBeenCalledExactlyOnceWith(target);
  off?.();
  expect(removeListener).toHaveBeenCalledWith(name, listener);
});
