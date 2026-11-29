import { afterEach, expect, it, vi } from "vitest";
import type { DesktopBridge } from "@grida/desktop-bridge";
import { IPC_CHANNELS } from "./bridge/contract";

const ipc = vi.hoisted(() => ({
  expose: vi.fn<(name: string, bridge: DesktopBridge) => void>(),
  invoke: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: ipc.expose },
  ipcRenderer: {
    on: vi.fn<() => void>(),
    removeListener: vi.fn<() => void>(),
    invoke: ipc.invoke,
  },
}));
afterEach(() => vi.unstubAllGlobals());

it("scopes catalog actions and workspace cleanup to the current route", async () => {
  const location = new URL("grida-app://desktop/desktop/welcome");
  const history = {
    pushState(_data: unknown, _unused: string, path: string) {
      location.href = new URL(path, location).href;
    },
    replaceState: vi.fn<() => void>(),
  };
  vi.stubGlobal("location", location);
  vi.stubGlobal("window", {
    location,
    history,
    addEventListener: vi.fn<() => void>(),
  });
  ipc.invoke.mockResolvedValue(true);
  await import("./preload");
  const bridge = ipc.expose.mock.calls[0][1];
  const chat = bridge.nativeChat!;
  const browser = bridge.browser!;
  const automation = bridge.workspaces.automation!;
  const canRead = chat.canSetReadState!;
  const observe = chat.observeCatalog!;
  const setRead = chat.setReadState!;
  expect(canRead()).toBe(false);
  expect(await observe(vi.fn<() => void>())).toBeNull();

  const id = "0123456789abcdef";
  history.pushState(null, "", `/desktop/workspace?id=${id}`);
  expect(canRead()).toBe(true);
  const stop = await observe(vi.fn<() => void>());
  expect(ipc.invoke).toHaveBeenCalledWith(
    IPC_CHANNELS.CHAT_CATALOG_OBSERVE,
    expect.any(String),
    { workspaceId: id }
  );
  await setRead("chat", { kind: "markUnread" });
  expect(ipc.invoke).toHaveBeenCalledWith(
    IPC_CHANNELS.CHAT_CATALOG_READ,
    "chat",
    { kind: "markUnread" }
  );
  stop!();

  const page = { attachmentId: "attachment", pageId: "page" };
  const inactive = { ...page, active: false };
  await browser.setActive(inactive);
  await browser.utilities!.stopFind(page);
  expect(await automation.retire!(1)).toBe(true);
  expect(ipc.invoke).toHaveBeenCalledWith(
    IPC_CHANNELS.BROWSER_SET_ACTIVE,
    inactive
  );
  expect(ipc.invoke).toHaveBeenCalledWith(IPC_CHANNELS.BROWSER_STOP_FIND, page);
  expect(ipc.invoke).toHaveBeenCalledWith(
    IPC_CHANNELS.WORKSPACE_RETIRE_VIEW,
    1
  );

  history.pushState(null, "", "/desktop/welcome");
  ipc.invoke.mockClear();
  await browser.setActive(inactive);
  await browser.utilities!.stopFind(page);
  expect(await automation.retire!(1)).toBe(false);
  expect(ipc.invoke).not.toHaveBeenCalled();

  history.pushState(null, "", `/desktop/file?id=${id}`);
  expect(canRead()).toBe(false);
  expect(await observe(vi.fn<() => void>())).toBeNull();
  ipc.invoke.mockClear();
  await expect(setRead("chat", { kind: "markUnread" })).rejects.toThrow(
    "chat_catalog_unavailable"
  );
  expect(ipc.invoke).not.toHaveBeenCalled();
});

it("forwards speed-independent turn options in their original IPC slots, including a one-message search", async () => {
  vi.resetModules();
  ipc.expose.mockClear();
  ipc.invoke.mockClear();
  const location = new URL(
    "grida-app://desktop/desktop/workspace?id=0123456789abcdef"
  );
  vi.stubGlobal("location", location);
  vi.stubGlobal("window", {
    location,
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
  });
  ipc.invoke.mockResolvedValue({});
  await import("./preload");
  const chat = ipc.expose.mock.calls[0][1].nativeChat!;
  const send = chat.submitInRegime!;
  await send("submit", "chat", "input", "Hi", "act");
  expect(ipc.invoke).toHaveBeenLastCalledWith(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT,
    "chat",
    "input",
    "Hi",
    "act"
  );
  await send(
    "enqueue",
    "chat",
    "queued",
    "Search",
    "act",
    "high",
    undefined,
    2,
    undefined,
    undefined,
    true
  );
  expect(ipc.invoke).toHaveBeenLastCalledWith(
    IPC_CHANNELS.NATIVE_CHAT_ENQUEUE,
    "chat",
    "queued",
    "Search",
    "act",
    "high",
    undefined,
    2,
    undefined,
    undefined,
    true
  );
  await send(
    "submit",
    "chat",
    "input",
    "Hi",
    "act",
    undefined,
    "svg",
    3,
    "observation",
    "tools",
    undefined
  );
  expect(ipc.invoke).toHaveBeenLastCalledWith(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT,
    "chat",
    "input",
    "Hi",
    "act",
    undefined,
    "svg",
    3,
    "observation",
    "tools"
  );
  const library = chat.submitWithLibrarySelection!;
  await library("chat", "input", "Choose", "act", "high", 4);
  expect(ipc.invoke).toHaveBeenLastCalledWith(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT_LIBRARY_SELECTION,
    "chat",
    "input",
    "Choose",
    "act",
    "high",
    4
  );
  await library(
    "chat",
    "input",
    "Search",
    "act",
    undefined,
    4,
    undefined,
    true
  );
  expect(ipc.invoke).toHaveBeenLastCalledWith(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT_LIBRARY_SELECTION,
    "chat",
    "input",
    "Search",
    "act",
    undefined,
    4,
    undefined,
    true
  );
});
