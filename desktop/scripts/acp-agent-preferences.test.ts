// GRIDA-SEC-004 / GRIDA-SEC-005 — only admitted top-level windows may use agent preferences.
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from "electron";
import { beforeEach, expect, it, vi } from "vitest";
import type { ChatAgent } from "../src/acp-contract";
import type { AcpWorkspace } from "../src/main/acp-workspace";
import { BUNDLED_RENDERER_BASE_URL as base } from "../src/main/bundled-renderer-origin";
import type { DesktopPreferences } from "../src/main/desktop-preferences";
import { registerAgentPreferences } from "./acp-agent-preferences";

type Host = Parameters<typeof registerAgentPreferences>[0];
type Role = ReturnType<Host["role"]>;
type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
const ipc = vi.hoisted(() => ({
  app: { isPackaged: false },
  handlers: new Map<string, Handler>(),
  roles: new Map<BrowserWindow, Role>(),
  discover: vi.fn<typeof AcpWorkspace.discover>(),
}));
vi.mock("electron", () => ({
  app: ipc.app,
  ipcMain: {
    handle: (channel: string, handler: Handler) =>
      ipc.handlers.set(channel, handler),
  },
  BrowserWindow: {
    getAllWindows: () => [...ipc.roles.keys()],
    fromWebContents: (sender: WebContents) =>
      [...ipc.roles.keys()].find((owner) => owner.webContents === sender),
  },
}));
vi.mock("../src/main/acp-workspace", () => ({
  AcpWorkspace: { discover: ipc.discover },
}));

const settings = base + "/desktop/settings#agents";
const onboarding = base + "/desktop/onboarding";
const workspace = base + "/desktop/workspace?id=0123456789abcdef";
const chatWindow =
  base +
  "/desktop/workspace?chat-window=1&launch=aee61adc-55c4-4a30-b607-94526d8279f3&id=0123456789abcdef";
const available = {
  agent: "claude",
  available: true,
  reason: undefined,
} as const;
const missing = {
  agent: "codex",
  available: false,
  reason: "Codex not found.",
} as const;

function endpoint(role: Role, url: string) {
  const frame = { url, detached: false, isDestroyed: () => false };
  const send = vi.fn<(channel: string) => void>();
  const sender = {
    mainFrame: frame,
    getURL: () => frame.url,
    isDestroyed: () => false,
    send,
  };
  const owner = {
    webContents: sender,
    isDestroyed: () => false,
  } as unknown as BrowserWindow;
  ipc.roles.set(owner, role);
  const event = { sender, senderFrame: frame };
  const invoke = async (verb: "get" | "set" | "open", ...args: unknown[]) =>
    ipc.handlers.get("acp:preferences:" + verb)!(
      event as unknown as IpcMainInvokeEvent,
      ...args
    );
  return { event, frame, owner, send, invoke };
}

function setup() {
  let saved: ChatAgent = "grida";
  const set = vi.fn<DesktopPreferences["setDefaultChatAgent"]>(
    async (agent, check) => {
      // The host rechecks the caller when its queued write reaches the store.
      await Promise.resolve();
      check();
      saved = agent;
    }
  );
  const open = vi.fn<Host["open"]>();
  registerAgentPreferences({
    preferences: {
      getDefaultChatAgent: () => saved,
      setDefaultChatAgent: set,
    } as unknown as DesktopPreferences,
    bundle: "adapters",
    directory: "directory",
    role: (owner) => ipc.roles.get(owner),
    open,
  });
  return { open, set, saved: () => saved };
}

beforeEach(() => {
  ipc.app.isPackaged = false;
  ipc.handlers.clear();
  ipc.roles.clear();
  ipc.discover.mockReset().mockReturnValue([missing, available]);
});

it("rejects a development adapter root in a packaged build", () => {
  ipc.app.isPackaged = true;
  expect(setup).toThrow("Unsupported local agent installation");
  expect(ipc.handlers.size).toBe(0);
});

it.each([
  ["main", settings],
  ["settings", settings],
  ["onboarding", onboarding],
] as const)(
  "saves from the %s window and notifies only live preference surfaces",
  async (role, url) => {
    const host = setup();
    const editor = endpoint(role, url);
    const home = endpoint("main", base + "/desktop/welcome");
    const popup = endpoint("popup", chatWindow);
    const signedOut = endpoint(undefined, workspace);
    const otherTab = endpoint("settings", base + "/desktop/settings#models");
    const write = editor.invoke("set", "claude");
    expect(home.send).not.toHaveBeenCalled();
    await write;
    expect(host.saved()).toBe("claude");
    expect(ipc.discover).toHaveBeenCalledWith("adapters", "directory");
    for (const window of [editor, home, popup])
      expect(window.send).toHaveBeenCalledExactlyOnceWith(
        "acp:preferences:changed"
      );
    for (const window of [signedOut, otherTab])
      expect(window.send).not.toHaveBeenCalled();
    await expect(home.invoke("get")).resolves.toEqual({
      agent: "claude",
      agents: [{ agent: "grida", available: true }, missing, available],
    });
    await expect(editor.invoke("open")).rejects.toThrow("Inactive chat");
    await editor.invoke("set", "grida");
    expect(host.saved()).toBe("grida");
  }
);

it.each([
  ["main", base + "/desktop"],
  ["main", base + "/desktop/welcome"],
] as const)(
  "limits %s at %s to reading and the fixed settings action",
  async (role, url) => {
    const host = setup();
    const chat = endpoint(role, url);
    await expect(chat.invoke("get")).resolves.toMatchObject({ agent: "grida" });
    await expect(chat.invoke("set", "claude")).rejects.toThrow(
      "Inactive settings"
    );
    expect(host.set).not.toHaveBeenCalled();
    await chat.invoke("open", "https://example.com/");
    expect(host.open).toHaveBeenCalledExactlyOnceWith();
  }
);

it.each([
  ["main", workspace],
  [
    "main",
    base +
      "/desktop/workspace?video=1&project=aee61adc-55c4-4a30-b607-94526d8279f3&id=0123456789abcdef",
  ],
  ["main", chatWindow + "#draft=one"],
  ["popup", chatWindow],
] as const)(
  "saves the default from %s at %s and keeps the settings shortcut",
  async (role, url) => {
    const host = setup();
    const chat = endpoint(role, url);
    const agents = endpoint("settings", settings);
    await chat.invoke("set", "claude");
    expect(host.saved()).toBe("claude");
    expect(agents.send).toHaveBeenCalledExactlyOnceWith(
      "acp:preferences:changed"
    );
    await chat.invoke("open");
    expect(host.open).toHaveBeenCalledOnce();
    await expect(chat.invoke("set", "codex")).rejects.toThrow(
      "Agent unavailable"
    );
    expect(host.saved()).toBe("claude");
    expect(agents.send).toHaveBeenCalledOnce();
  }
);

it("rejects unrelated pages, roles, origins, detached frames and subframes", async () => {
  const host = setup();
  const subframe = endpoint("main", settings);
  subframe.event.senderFrame = { ...subframe.frame };
  const detached = endpoint("main", settings);
  detached.frame.detached = true;
  const stale = endpoint("main", settings);
  stale.event.sender.getURL = () => workspace;
  for (const target of [
    subframe,
    detached,
    stale,
    endpoint("settings", "https://desktop/desktop/settings#agents"),
    endpoint("main", base + "/desktop/settings#models"),
    endpoint("main", base + "/desktop/settings?tab=other#agents"),
    endpoint("popup", settings),
    endpoint("popup", workspace),
    endpoint("onboarding", workspace),
    endpoint("main", workspace + "&id=abcdef1234567890"),
    endpoint("main", base + "/desktop/workspace"),
    endpoint("main", onboarding),
    endpoint("onboarding", settings),
    endpoint(undefined, settings),
  ]) {
    await expect(target.invoke("get")).rejects.toThrow("Inactive window");
    await expect(target.invoke("set", "claude")).rejects.toThrow(
      "Inactive settings"
    );
    await expect(target.invoke("open")).rejects.toThrow("Inactive chat");
  }
  expect(ipc.discover).not.toHaveBeenCalled();
  expect(host.open).not.toHaveBeenCalled();
  expect(host.set).not.toHaveBeenCalled();
});

it("rechecks page and role before committing a queued choice", async () => {
  const host = setup();
  const editor = endpoint("main", settings);
  const leaving = editor.invoke("set", "claude");
  editor.frame.url = base + "/desktop/settings#voice";
  await expect(leaving).rejects.toThrow("Inactive settings");
  const welcome = endpoint("onboarding", onboarding);
  const signingOut = welcome.invoke("set", "claude");
  ipc.roles.set(welcome.owner, undefined);
  await expect(signingOut).rejects.toThrow("Inactive settings");
  const chat = endpoint("main", workspace);
  const switchProject = chat.invoke("set", "claude");
  chat.frame.url = workspace.replace("0123456789abcdef", "fedcba9876543210");
  await expect(switchProject).rejects.toThrow("Inactive settings");
  const popup = endpoint("popup", chatWindow);
  const roleChange = popup.invoke("set", "claude");
  ipc.roles.set(popup.owner, "main");
  await expect(roleChange).rejects.toThrow("Inactive settings");
  expect(host.saved()).toBe("grida");
  expect(welcome.send).not.toHaveBeenCalled();
  expect(editor.send).not.toHaveBeenCalled();
});

it("never broadcasts a rejected or failed write", async () => {
  const host = setup();
  const editor = endpoint("settings", settings);
  for (const id of ["codex", "other", { agent: "claude" }])
    await expect(editor.invoke("set", id)).rejects.toThrow("Agent unavailable");
  const pending = editor.invoke("set", "claude");
  ipc.discover.mockReturnValueOnce([missing]);
  await expect(pending).rejects.toThrow("Agent unavailable");
  host.set.mockRejectedValueOnce(new Error("Write failed"));
  await expect(editor.invoke("set", "claude")).rejects.toThrow("Write failed");
  expect(host.saved()).toBe("grida");
  expect(editor.send).not.toHaveBeenCalled();
});
