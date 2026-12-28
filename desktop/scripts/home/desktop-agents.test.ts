// GRIDA-SEC-004 / GRIDA-SEC-005 — a renderer can leave without transferring the account's work.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Workspace } from "@grida/daemon";
import {
  app,
  type BrowserWindow,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AcpIndex, AcpView } from "../../src/acp-contract";
import type { AcpClient, AcpClientEvent } from "../../src/main/acp-client";
import { AcpProcess } from "../../src/main/acp-process";
import { BUNDLED_RENDERER_BASE_URL as base } from "../../src/main/bundled-renderer-origin";
import { startDesktopAgents } from "./desktop-agents";

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
type Host = Parameters<typeof startDesktopAgents>[0];
const ipc = vi.hoisted(() => ({
  notify:
    vi.fn<
      (notice: { title: string; body: string }, click: () => void) => void
    >(),
  focus: vi.fn<() => void>(),
  handlers: new Map<string, Handler>(),
  windows: new Map<WebContents, BrowserWindow>(),
  find: vi.fn<(id: string) => Promise<Workspace | undefined>>(),
  list: vi.fn<() => Promise<Workspace[]>>(),
}));
vi.mock("electron", () => ({
  Notification: class extends EventEmitter {
    static isSupported() {
      return true;
    }
    constructor(private readonly notice: { title: string; body: string }) {
      super();
    }
    show() {
      ipc.notify(this.notice, () => {
        this.emit("click");
      });
    }
  },
  app: { isPackaged: false, getAppPath: () => process.cwd(), focus: ipc.focus },
  ipcMain: {
    handle: (channel: string, handler: Handler) =>
      ipc.handlers.set(channel, handler),
    on: () => {},
  },
  BrowserWindow: {
    fromWebContents: (sender: WebContents) => ipc.windows.get(sender),
    getAllWindows: () => [...ipc.windows.values()],
  },
}));
vi.mock("../../src/window", () => ({}));
vi.mock("../../src/main/native-desktop-profile", () => ({
  NativeDesktopProfile: { ordinaryChatProtection: () => ({ workspace: [] }) },
}));
vi.mock("../../src/main/services-sidecar-client", () => ({
  servicesSidecarClient: { findWorkspace: ipc.find, listWorkspaces: ipc.list },
}));
vi.mock("../../src/main/workspace-file-worker", () => ({
  WorkspaceFileWorkers: class {
    close() {}
  },
}));
vi.mock("../../src/main/acp-extensions", () => ({
  AcpExtensions: { prepare: async () => undefined },
}));
vi.mock("../../src/main/acp-selection-host", () => ({
  AcpSelectionHost: class {
    reset() {}
  },
}));
vi.mock("../../src/main/acp-process", () => ({
  AcpProcess: {
    discover: vi.fn<typeof AcpProcess.discover>((agent) => ({
      agent,
      cli: "fixture",
      adapter: "fixture",
      identity: agent,
    })),
    launch: vi.fn<typeof AcpProcess.launch>(),
  },
}));

function peer() {
  const turn = Promise.withResolvers<"completed">();
  const prompt = vi.fn<AcpClient["prompt"]>(() => turn.promise);
  const answer = vi.fn<AcpClient["answer"]>();
  const close = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  let emit!: (event: AcpClientEvent) => void;
  vi.mocked(AcpProcess.launch).mockImplementationOnce((_a, _b, _c, receive) => {
    emit = receive;
    const client = { start: async () => "session", prompt, answer };
    return { client: client as unknown as AcpClient, close };
  });
  return {
    prompt,
    answer,
    close,
    emit: (event: AcpClientEvent) => emit(event),
    finish: () => turn.resolve("completed"),
  };
}

function browser(url: string) {
  let closed = false;
  const frame = () => ({ url, detached: false, isDestroyed: () => closed });
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame(),
    getURL: () => sender.mainFrame.url,
    isDestroyed: () => closed,
    send: vi.fn<(channel: string, value: AcpView) => void>(),
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: sender,
    isDestroyed: () => closed,
    isFocused: vi.fn<() => boolean>(() => true),
    isMinimized: () => false,
    show: vi.fn<() => void>(),
    focus: vi.fn<() => void>(),
  }) as unknown as BrowserWindow;
  ipc.windows.set(win.webContents, win);
  function endpoint() {
    const event = {
      sender,
      senderFrame: sender.mainFrame,
    } as unknown as IpcMainInvokeEvent;
    const invoke = async (channel: string, ...args: unknown[]) =>
      ipc.handlers.get("acp:" + channel)!(event, ...args);
    return {
      invoke,
      index: () => invoke("index") as Promise<AcpIndex>,
      read: () => invoke("read") as Promise<AcpView>,
    };
  }
  return {
    ...endpoint(),
    win,
    sent: sender.send,
    navigate(next: string) {
      sender.mainFrame.url = next;
      sender.emit("did-navigate-in-page", {}, next, true);
    },
    reload() {
      url = sender.mainFrame.url;
      sender.emit("did-start-navigation", {
        isMainFrame: true,
        isSameDocument: false,
        url,
      });
      sender.mainFrame.detached = true;
      sender.mainFrame = frame();
      return endpoint();
    },
    close() {
      closed = true;
      win.emit("closed");
      ipc.windows.delete(win.webContents);
    },
  };
}

function setup() {
  ipc.notify.mockClear();
  ipc.focus.mockClear();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  ipc.handlers.clear();
  ipc.windows.clear();
  vi.mocked(AcpProcess.launch).mockReset();
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "grida-home-agents-")));
  const root = join(temp, "project");
  mkdirSync(root);
  const id = createHash("sha256").update(root).digest("hex").slice(0, 16);
  const workspace = { id, root, name: "Project", opened_at: 1, pinned: false };
  ipc.find.mockReset().mockResolvedValue(workspace);
  ipc.list.mockReset().mockResolvedValue([workspace]);
  const account = { subject: "alice" };
  const host = startDesktopAgents({
    profile: {
      userData: join(temp, "profile"),
      userHome: temp,
      resourcesPath: temp,
    } as Host["profile"],
    preferences: {} as Host["preferences"],
    navigation: {
      can_open: () => true,
      register: () => false,
      admits: (win) => ipc.windows.has(win.webContents),
    },
    projects: undefined,
    catalog: undefined,
    archives: undefined,
    openAgentSettings: () => {},
    subject: () => account.subject,
    onboarding: () => false,
    followUp: () => "queue",
    browserTools: () => undefined,
  });
  onTestFinished(async () => {
    await host.close();
    vi.useRealTimers();
    rmSync(temp, { recursive: true, force: true });
  });
  const url = base + "/desktop/workspace?id=" + id;
  async function open(text: string) {
    const tab = browser(base + "/desktop/welcome");
    await tab.invoke("home:start", id, "codex", text, undefined);
    tab.navigate(url);
    const { chatId } = await tab.index();
    await tab.read();
    return { tab, chatId };
  }
  async function send(text = "First request") {
    const agent = peer();
    const opened = await open(text);
    await vi.waitFor(() => expect(agent.prompt).toHaveBeenCalledOnce());
    return { ...agent, ...opened };
  }
  return { host, account, root, id, url, open, send, workspace };
}

// The local agent host requires a private POSIX profile directory.
describe.skipIf(process.platform === "win32")(
  "Desktop local chat lifetime",
  () => {
    it("launches packaged project chats using only Electron's resource root", async () => {
      const resourcesPath = realpathSync(
        mkdtempSync(join(tmpdir(), "grida-installed-"))
      );
      vi.stubGlobal("process", {
        ...process,
        platform: "darwin",
        arch: "arm64",
        resourcesPath,
      });
      Object.assign(app, { isPackaged: true });
      onTestFinished(() => {
        Object.assign(app, { isPackaged: false });
        vi.unstubAllGlobals();
        rmSync(resourcesPath, { recursive: true, force: true });
      });
      const { send, root } = setup();
      const first = await send();
      expect(vi.mocked(AcpProcess.launch).mock.calls[0].slice(1, 3)).toEqual([
        resourcesPath,
        root,
      ]);
      first.finish();
    });

    it("stays silent in view and stages background clicks for the exact local or native owner", async () => {
      const { host, send } = setup();
      const first = await send();
      first.emit({ type: "text", text: "Visible response" });
      first.finish();
      await vi.waitFor(async () =>
        expect((await first.tab.read()).status).toBe("idle")
      );
      expect(ipc.notify).not.toHaveBeenCalled();
      first.tab.close();
      const second = await send("Another request");
      host.focusGrida(second.tab.win, "native-chat", () => true);
      expect((await second.tab.index()).focus).toMatchObject({
        agent: "grida",
        id: "native-chat",
        detached: false,
      });
      await second.tab.invoke("handoff", {
        type: "grida",
        chatId: second.chatId,
      });
      expect((await second.tab.index()).focus).toBeUndefined();
      const reply = [
        '::browser-complete{title="Checked the timeline"}',
        "Applied **Turn** to the timeline.",
        "",
        "| Clip | Frames |",
        "| --- | --- |",
        "| Turn | 276 |",
      ].join("\n");
      second.emit({ type: "text", text: reply });
      second.finish();
      await vi.waitFor(() => expect(ipc.notify).toHaveBeenCalledOnce());
      const [notice, click] = ipc.notify.mock.calls[0];
      expect(notice).toEqual({
        title: "Another request",
        body: "Applied Turn to the timeline.",
      });
      expect(ipc.focus).not.toHaveBeenCalled();
      click();
      await vi.waitFor(async () =>
        expect((await second.tab.index()).focus).toMatchObject({
          agent: "codex",
          id: second.chatId,
          detached: false,
        })
      );
      await second.tab.invoke("handoff", { type: "open", id: second.chatId });
      expect((await second.tab.index()).focus).toBeUndefined();
      expect((await second.tab.read()).messages.at(-1)?.text).toBe(reply);
      expect(second.prompt).toHaveBeenCalledOnce();
    });

    it("invalidates notification clicks across sign-out even for a return to the same account", async () => {
      const { host, send } = setup();
      const first = await send();
      first.tab.close();
      first.emit({ type: "text", text: "While away" });
      first.finish();
      await vi.waitFor(() => expect(ipc.notify).toHaveBeenCalledOnce());
      const click = ipc.notify.mock.calls[0][1];
      await host.clear();
      ipc.find.mockClear();
      click();
      expect(ipc.find).not.toHaveBeenCalled();
      expect(ipc.focus).not.toHaveBeenCalled();
    });
    it("streams to the replacement frame, including work missed while closed, without replay", async () => {
      const { send, open, url } = setup();
      const first = await send();
      first.emit({ type: "text", text: "Before" });
      const fresh = first.tab.reload();
      await expect(first.tab.index()).rejects.toThrow("Inactive workspace");
      expect((await fresh.index()).chatId).toBe(first.chatId);
      await expect(first.tab.read()).rejects.toThrow("Inactive workspace");
      expect((await fresh.read()).messages.at(-1)?.text).toBe("Before");
      first.tab.sent.mockClear();
      first.emit({ type: "text", text: " reload" });
      await vi.advanceTimersByTimeAsync(50);
      expect(first.tab.sent).toHaveBeenLastCalledWith(
        "acp:view",
        expect.objectContaining({ chatId: first.chatId, status: "running" })
      );
      await expect(browser(url).index()).rejects.toThrow("already open");

      first.tab.close();
      first.tab.sent.mockClear();
      first.emit({ type: "text", text: " and close" });
      await vi.advanceTimersByTimeAsync(185_000);
      expect(first.close).not.toHaveBeenCalled();
      expect(first.tab.sent).not.toHaveBeenCalled();
      const reopened = await open("");
      expect(reopened.chatId).toBe(first.chatId);
      expect((await reopened.tab.read()).messages.at(-1)?.text).toBe(
        "Before reload and close"
      );
      first.emit({ type: "text", text: "!" });
      first.finish();
      await vi.advanceTimersByTimeAsync(60_001);
      const final = await reopened.tab.read();
      expect(final.status).toBe("idle");
      expect(final.messages.map((m) => m.text)).toEqual([
        "First request",
        "Before reload and close!",
      ]);
      expect(first.prompt).toHaveBeenCalledOnce();
      expect(first.close).not.toHaveBeenCalled();
      reopened.tab.close();
      await vi.advanceTimersByTimeAsync(60_001);
      expect(first.close).toHaveBeenCalledOnce();
    });

    it("preserves a live permission request but rejects a departing frame's pending answer", async () => {
      const { send, workspace } = setup();
      const first = await send();
      first.emit({
        type: "permission",
        permission: {
          id: "review",
          title: "Edit README",
          options: [{ id: "once", label: "Allow once", kind: "allow_once" }],
        },
      });
      const action = {
        type: "answer",
        chatId: first.chatId,
        id: "review",
        option: "once",
      };
      const check = Promise.withResolvers<Workspace[]>();
      ipc.list.mockReturnValueOnce(check.promise);
      const late = first.tab.invoke("dispatch", action);
      const next = first.tab.reload();
      check.resolve([workspace]);
      await expect(late).rejects.toThrow("Approval expired");
      await vi.advanceTimersByTimeAsync(125_000);
      expect(first.answer).not.toHaveBeenCalled();
      expect((await next.index()).chats[0]).toMatchObject({
        running: true,
        inputNeeded: true,
      });
      expect((await next.read()).permissions[0]?.id).toBe("review");
      await next.invoke("dispatch", action);
      expect(first.answer).toHaveBeenCalledExactlyOnceWith("review", "once");
    });

    it("starts a fresh Home prompt without overwriting the background chat", async () => {
      const { send } = setup();
      const first = await send();
      first.tab.close();
      const next = await send("Second request");
      expect(next.chatId).not.toBe(first.chatId);
      expect((await next.tab.index()).chats).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: first.chatId, running: true }),
          expect.objectContaining({ id: next.chatId, running: true }),
        ])
      );
      expect(first.close).not.toHaveBeenCalled();
      expect(first.prompt).toHaveBeenCalledOnce();
    });

    it("does not reapply an old Grida session link on reload after switching to a local chat", async () => {
      const { send, url } = setup();
      const first = await send();
      first.tab.close();
      const link = browser(url + "&session=original");
      expect((await link.index()).grida).toBe(true);
      await link.invoke("handoff", { type: "open", id: first.chatId });
      const reloaded = link.reload();
      await expect(reloaded.index()).resolves.toMatchObject({
        grida: false,
        chatId: first.chatId,
      });
      await expect(reloaded.read()).resolves.toMatchObject({
        status: "running",
        chatId: first.chatId,
      });
      expect(first.prompt).toHaveBeenCalledOnce();
    });

    it("rejects a pending project lookup after the requesting frame leaves", async () => {
      const { workspace, url } = setup();
      const lookup = Promise.withResolvers<Workspace>();
      ipc.find.mockReturnValueOnce(lookup.promise);
      const old = browser(url);
      const request = old.index();
      const current = old.reload();
      lookup.resolve(workspace);
      await expect(request).rejects.toThrow("Inactive workspace");
      expect((await current.index()).chats).toHaveLength(1);
      expect(AcpProcess.launch).not.toHaveBeenCalled();
    });

    it.each(["account", "directory"])(
      "keeps a different %s out of the original session",
      async (change) => {
        const { account, url, root, send } = setup();
        const first = await send();
        first.tab.close();
        if (change === "account") account.subject = "bob";
        else {
          renameSync(root, root + "-old");
          mkdirSync(root);
        }
        const index = await browser(url).index();
        expect(index.chatId).not.toBe(first.chatId);
        expect(index.chats.some((c) => c.id === first.chatId)).toBe(false);
        expect(index.grida).toBe(true);
      }
    );

    it.each(["completed", "interrupted"])(
      "waits for a %s Home preview to shut down exactly once",
      async (state) => {
        const { host, id } = setup();
        const tab = browser(base + "/desktop/welcome");
        const options = Promise.withResolvers<void>();
        const preview = vi.fn<() => Promise<void>>(() => options.promise);
        const drain = Promise.withResolvers<boolean>();
        const close = vi.fn<() => Promise<boolean>>(() => drain.promise);
        vi.mocked(AcpProcess.launch).mockReturnValueOnce({
          client: { preview } as unknown as AcpClient,
          close,
        });
        const request = tab.invoke("home:preview", id, "codex");
        await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce());
        if (state === "completed") {
          options.resolve();
          await request;
        }
        tab.close();
        const finished = vi.fn<() => void>();
        const shutdown = host.close().then(finished);
        options.resolve();
        const outcome = await request.then(
          () => "completed",
          (error: Error) => error.message
        );
        await vi.advanceTimersByTimeAsync(0);
        const premature = finished.mock.calls.length;
        drain.resolve(true);
        await shutdown;
        expect(outcome).toBe(
          state === "completed" ? state : "Inactive workspace"
        );
        expect(premature).toBe(0);
        expect(close).toHaveBeenCalledOnce();
      }
    );

    it("revokes the frame immediately and waits for shutdown before reusing the history", async () => {
      const { host, send, url } = setup();
      const first = await send();
      const drain = Promise.withResolvers<boolean>();
      first.close.mockReturnValueOnce(drain.promise);
      const clearing = host.clear();
      await expect(first.tab.read()).rejects.toThrow("Inactive workspace");
      const replacement = browser(url);
      const reopening = replacement.index();
      await vi.waitFor(() => expect(first.close).toHaveBeenCalledOnce());
      drain.resolve(true);
      await clearing;
      expect((await reopening).chatId).toBe(first.chatId);
      expect((await replacement.read()).status).toBe("uncertain");
      expect(first.prompt).toHaveBeenCalledOnce();
      await host.close();
      await expect(replacement.index()).rejects.toThrow("Inactive workspace");
    });

    it("blocks reattachment while a forgotten workspace is still being removed", async () => {
      const { host, send, url, id } = setup();
      const first = await send();
      first.tab.close();
      const removal = Promise.withResolvers<void>();
      const forgetting = host.forget(id, removal.promise);
      await expect(browser(url).index()).rejects.toThrow("Inactive workspace");
      expect(first.close).toHaveBeenCalledOnce();
      removal.resolve();
      await forgetting;
      ipc.find.mockResolvedValue(undefined);
      await expect(browser(url).index()).rejects.toThrow("Inactive workspace");
    });
  }
);
