// GRIDA-SEC-004 — scope chat history and navigation to the current project window.
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { AcpAction, AcpView } from "../src/acp-contract";
import { AcpChatWindows } from "./acp-chat-windows";

const base = "grida-app://desktop/desktop/workspace?";
const id = "id=0123456789abcdef";
function endpoint(url: string) {
  let destroyed = false;
  const contents = Object.assign(new EventEmitter(), {
    getURL: () => contents.mainFrame.url,
    mainFrame: { url },
    isDestroyed: () => destroyed,
    send: vi.fn<(channel: string, payload: unknown) => void>(),
    setWindowOpenHandler:
      vi.fn<BrowserWindow["webContents"]["setWindowOpenHandler"]>(),
  });
  const stub = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => destroyed,
    loadURL: vi.fn<BrowserWindow["loadURL"]>(async () => {}),
    isMinimized: () => false,
    isFocused: vi.fn<() => boolean>(() => false),
    show: vi.fn<() => void>(),
    focus: vi.fn<() => void>(),
    destroy: vi.fn<() => void>(() => {
      destroyed = true;
      stub.emit("closed");
    }),
  });
  const event = () =>
    ({
      sender: contents,
      senderFrame: contents.mainFrame,
    }) as unknown as IpcMainInvokeEvent;
  return {
    window: stub as unknown as BrowserWindow,
    url,
    contents,
    stub,
    event,
  };
}

type Lookup = ConstructorParameters<typeof AcpChatWindows>[3];
function setup(
  search: Lookup = async () => [],
  options: Partial<ConstructorParameters<typeof AcpChatWindows>[1]> = {}
) {
  const main = endpoint(base + id);
  const popups: ReturnType<typeof endpoint>[] = [];
  let data: AcpView = {
    workspace: "Workspace",
    chatId: "active",
    draft: "Unsent",
    agent: "codex",
    agents: [],
    chats: [],
    messages: [{ id: "r", role: "assistant", text: "Reading", tools: [] }],
    status: "running",
    permissions: [],
  };
  const dispatch = vi.fn<(action: AcpAction) => Promise<void>>(
    async (action) => {
      if (action.type === "draft") data = { ...data, draft: action.text };
      if (action.type === "answer") data = { ...data, permissions: [] };
    }
  );
  const directory = {
    scope: { cwd: "/project", protectedPaths: [] as string[] },
    pickFiles: vi.fn<(owner: BrowserWindow) => Promise<string[]>>(
      async () => []
    ),
    check: vi.fn<() => Promise<void>>(async () => {}),
    copy: vi.fn<() => void>(),
  };
  const present = vi.fn<() => AcpView>(() => data);
  const windows = new AcpChatWindows(
    main,
    {
      present,
      view: () => data,
      dispatch,
      readImage: () => new Uint8Array([42]),
      ...options,
    },
    () => {
      const child = endpoint(
        base + "chat-window=1&launch=" + popups.length + "&" + id
      );
      popups.push(child);
      return child;
    },
    search,
    directory
  );
  const publish = (change: Partial<AcpView>) => {
    data = { ...data, ...change };
    windows.publish(data);
  };
  const detach = async () => {
    const opened = windows.popOut(main.event(), "active");
    const child = popups.at(-1)!;
    windows.read(child.event());
    await opened;
    return child;
  };
  return {
    main,
    popups,
    windows,
    dispatch,
    publish,
    detach,
    directory,
    present,
  };
}

it("checks the actual pop-out for focus and routes attention without moving a local chat into another window", async () => {
  const { windows, main, detach, dispatch } = setup();
  main.stub.isFocused.mockReturnValue(true);
  expect(windows.viewing("active")).toBe(true);
  expect(windows.viewing("elsewhere")).toBe(false);
  const child = await detach();
  expect(windows.viewing("active")).toBe(false);
  child.stub.isFocused.mockReturnValue(true);
  expect(windows.viewing("active")).toBe(true);
  windows.gridaActivity();
  expect(child.contents.send).toHaveBeenCalledWith("acp:index-changed");
  windows.attend({ agent: "claude", id: "elsewhere" }, () => true);
  expect(dispatch).toHaveBeenCalledWith({ type: "open", id: "elsewhere" });
  expect(child.stub.destroy).not.toHaveBeenCalled();
  windows.attend({ agent: "grida", id: "native" }, () => true);
  expect(child.stub.destroy).toHaveBeenCalledOnce();
  expect(main.contents.send).toHaveBeenCalledWith("acp:index-changed");
});

afterEach(() => vi.useRealTimers());
it("limits media to the active chat frame before and after transfer", async () => {
  const { main, windows, detach } = setup();
  expect(windows.readImage(main.event(), "active", "image")).toEqual(
    new Uint8Array([42])
  );
  expect(() => windows.readImage(main.event(), "other", "image")).toThrow(
    "Inactive chat"
  );
  const child = await detach();
  expect(() => windows.readImage(main.event(), "active", "image")).toThrow(
    "Inactive chat window"
  );
  expect(windows.readImage(child.event(), "active", "image")).toEqual(
    new Uint8Array([42])
  );
});

it("only presents the chat to an admitted main frame", () => {
  const { windows, main, present } = setup();
  expect(() => windows.read(endpoint(main.url).event())).toThrow(
    "Inactive chat window"
  );
  expect(present).not.toHaveBeenCalled();
  windows.read(main.event());
  expect(present).toHaveBeenCalledOnce();
});

it("copies the current directory only for the active chat, frame and workspace grant", async () => {
  const { windows, main, detach, directory, publish } = setup();
  await expect(
    windows.copyWorkingDirectory(main.event(), "active")
  ).resolves.toBeUndefined();
  await expect(
    windows.copyWorkingDirectory(main.event(), "old")
  ).rejects.toThrow("Inactive chat");
  const moving = windows.copyWorkingDirectory(main.event(), "active");
  const opened = detach();
  await expect(moving).rejects.toThrow("Inactive chat window");
  const popup = await opened;
  await expect(
    windows.copyWorkingDirectory(main.event(), "active")
  ).rejects.toThrow("Inactive chat window");
  await windows.copyWorkingDirectory(popup.event(), "active");
  directory.check.mockRejectedValueOnce(new Error("Reopen"));
  await expect(
    windows.copyWorkingDirectory(popup.event(), "active")
  ).rejects.toThrow("Reopen");
  const stale = windows.copyWorkingDirectory(popup.event(), "active");
  publish({ chatId: "new" });
  await expect(stale).rejects.toThrow("Inactive chat");
  expect(directory.copy).toHaveBeenCalledTimes(2);
});

it("returns only validated project files and parents the dialog to the current chat", async () => {
  const { windows, main, directory, detach, dispatch } = setup();
  const folder = mkdtempSync(join(realpathSync(tmpdir()), "grida-acp-files-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const cwd = join(folder, "project");
  const protectedDirectory = join(cwd, "private");
  directory.scope = { cwd, protectedPaths: [protectedDirectory] };
  mkdirSync(join(cwd, "assets"), { recursive: true });
  mkdirSync(protectedDirectory);
  const names = ["assets/room 1.png", "notes.md"];
  const paths = names.map((name) => join(cwd, name));
  const outside = join(folder, "outside.md");
  const link = join(cwd, "alias.md");
  const secret = join(protectedDirectory, "hidden.md");
  for (const path of [...paths, outside, secret])
    writeFileSync(path, "contents");
  symlinkSync(outside, link);
  directory.pickFiles.mockResolvedValueOnce(paths);
  await expect(windows.pickFiles(main.event(), "active")).resolves.toEqual(
    names
  );
  expect(directory.pickFiles).toHaveBeenLastCalledWith(main.window);
  const popup = await detach();
  await expect(windows.pickFiles(main.event(), "active")).rejects.toThrow(
    "Inactive chat window"
  );
  await expect(windows.pickFiles(popup.event(), "active")).resolves.toEqual([]);
  expect(directory.pickFiles).toHaveBeenLastCalledWith(popup.window);
  directory.pickFiles.mockResolvedValueOnce(paths);
  await expect(windows.pickFiles(popup.event(), "active")).resolves.toEqual(
    names
  );
  for (const path of [
    outside,
    link,
    secret,
    join(cwd, "assets"),
    join(cwd, "missing.md"),
  ]) {
    directory.pickFiles.mockResolvedValueOnce([paths[0], path]);
    await expect(windows.pickFiles(popup.event(), "active")).rejects.toThrow(
      /Choose files in this project|native_chat_file_reference_(unavailable|protected)/
    );
  }
  directory.pickFiles.mockResolvedValueOnce(Array(9).fill(paths[0]));
  await expect(windows.pickFiles(popup.event(), "active")).rejects.toThrow(
    "Too many files"
  );
  expect(dispatch).not.toHaveBeenCalled();
});

it("rejects a second picker and discards results after owner, agent or project changes", async () => {
  const { windows, main, directory, detach, publish } = setup();
  await expect(
    windows.pickFiles(endpoint(main.url).event(), "active")
  ).rejects.toThrow("Inactive chat window");
  await expect(windows.pickFiles(main.event(), "previous")).rejects.toThrow(
    "Inactive chat"
  );
  expect(directory.pickFiles).not.toHaveBeenCalled();
  const gate = Promise.withResolvers<string[]>();
  directory.pickFiles.mockReturnValueOnce(gate.promise);
  const pending = windows.pickFiles(main.event(), "active");
  await expect(windows.pickFiles(main.event(), "active")).rejects.toThrow(
    "already open"
  );
  const popup = await detach();
  windows.returnToMain(popup.event());
  gate.resolve([]);
  await expect(pending).rejects.toThrow("Inactive file picker");
  const switchAgent = windows.pickFiles(main.event(), "active");
  publish({ agent: "claude" });
  publish({ agent: "codex" });
  await expect(switchAgent).rejects.toThrow("Inactive file picker");
  directory.pickFiles.mockImplementationOnce(async () => {
    directory.check.mockRejectedValueOnce(new Error("Reopen"));
    return ["/project/file.txt"];
  });
  await expect(windows.pickFiles(main.event(), "active")).rejects.toThrow(
    "Reopen"
  );
  const changed = windows.pickFiles(main.event(), "active");
  publish({ chatId: "new" });
  await expect(changed).rejects.toThrow("Inactive chat");
});

it("moves a running chat only after the peer subscribes and returns the last draft without a second send", async () => {
  const { main, popups, windows, dispatch, publish } = setup();
  const opening = windows.popOut(main.event(), "active");
  const child = popups[0];
  expect(windows.windowState(main.event()).poppedOut).toBe(false);
  expect(child.stub.show).not.toHaveBeenCalled();
  expect(() =>
    windows.dispatch(main.event(), { type: "stop", chatId: "active" })
  ).toThrow("Chat is moving");
  expect(() =>
    windows.dispatch(child.event(), { type: "stop", chatId: "active" })
  ).toThrow("Chat is moving");
  publish({
    permissions: [
      {
        id: "ask",
        title: "Read?",
        options: [{ id: "yes", label: "Once", kind: "allow_once" }],
      },
    ],
  });
  expect(windows.read(child.event())).toMatchObject({
    status: "running",
    draft: "Unsent",
    permissions: [{ id: "ask" }],
  });
  await opening;
  expect(windows.windowState(main.event()).poppedOut).toBe(true);
  expect(main.contents.send).toHaveBeenLastCalledWith("acp:window-state", {
    poppedOut: true,
    canReturn: false,
  });
  expect(child.stub.focus).toHaveBeenCalledOnce();
  expect(dispatch).not.toHaveBeenCalled();
  expect(() =>
    windows.dispatch(main.event(), { type: "stop", chatId: "active" })
  ).toThrow("Inactive chat window");
  expect(() => windows.read(main.event())).toThrow("Inactive chat window");
  await windows.dispatch(child.event(), {
    type: "answer",
    chatId: "active",
    id: "ask",
    option: "yes",
  });
  publish({
    messages: [
      { id: "r", role: "assistant", text: "Read the file", tools: [] },
    ],
  });
  expect(child.contents.send).toHaveBeenLastCalledWith(
    "acp:view",
    expect.objectContaining({
      permissions: [],
      messages: [expect.objectContaining({ text: "Read the file" })],
    })
  );
  expect(main.contents.send).toHaveBeenLastCalledWith("acp:window-state", {
    poppedOut: true,
    canReturn: false,
  });
  await windows.dispatch(child.event(), {
    type: "draft",
    chatId: "active",
    text: "Keep this",
  });
  windows.returnToMain(child.event());
  expect(child.stub.destroy).toHaveBeenCalledOnce();
  expect(main.contents.send).toHaveBeenCalledWith("acp:window-state", {
    poppedOut: false,
    canReturn: false,
  });
  expect(windows.read(main.event()).draft).toBe("Keep this");
  expect(main.stub.focus).toHaveBeenCalledOnce();
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it("rejects subframes, other windows, obsolete chats, and a stale peer even with a matching URL", async () => {
  const { main, windows, popups, detach, dispatch } = setup();
  await expect(windows.popOut(main.event(), "previous")).rejects.toThrow(
    "Inactive chat"
  );
  const subframe = {
    ...main.event(),
    senderFrame: { url: main.url },
  } as IpcMainInvokeEvent;
  await expect(windows.popOut(subframe, "active")).rejects.toThrow(
    "Inactive chat window"
  );
  expect(popups).toHaveLength(0);
  const child = await detach();
  expect(() => windows.read(endpoint(child.url).event())).toThrow(
    "Inactive chat window"
  );
  expect(() => windows.windowState(child.event())).toThrow(
    "Inactive chat window"
  );
  expect(() => windows.returnToMain(main.event())).toThrow(
    "Inactive chat window"
  );
  await expect(windows.popOut(child.event(), "active")).rejects.toThrow(
    "Inactive chat window"
  );
  await windows.popOut(main.event(), "active");
  expect(popups).toHaveLength(1);
  expect(child.stub.focus).toHaveBeenCalledTimes(2);
  child.stub.destroy();
  const next = await detach();
  expect(() =>
    windows.dispatch(child.event(), { type: "stop", chatId: "active" })
  ).toThrow("Inactive chat window");
  next.contents.mainFrame.url += "&foreign=1";
  expect(() =>
    windows.dispatch(next.event(), { type: "stop", chatId: "active" })
  ).toThrow("Inactive chat window");
  expect(dispatch).not.toHaveBeenCalled();
  windows.dispose();
});

it.each(["closed", "crash", "route"])(
  "returns the current selection on %s and ignores stale lifecycle callbacks",
  async (reason) => {
    const { windows, main, detach, publish } = setup();
    const child = await detach();
    publish({ chatId: "chosen", draft: "Latest", status: "idle" });
    if (reason === "closed") child.stub.destroy();
    else if (reason === "crash") child.contents.emit("render-process-gone");
    else
      child.contents.emit(
        "did-navigate-in-page",
        {},
        child.url + "#other",
        true
      );
    expect(windows.read(main.event())).toMatchObject({
      chatId: "chosen",
      draft: "Latest",
    });
    expect(windows.windowState(main.event()).poppedOut).toBe(false);
    expect(child.stub.destroy).toHaveBeenCalledOnce();
    publish({ chatId: "active" });
    const next = await detach();
    child.contents.emit("render-process-gone");
    expect(windows.windowState(main.event()).poppedOut).toBe(true);
    expect(next.stub.destroy).not.toHaveBeenCalled();
    windows.dispose();
  }
);

it("revokes both windows immediately at workspace replacement without focusing the obsolete workspace", async () => {
  const { windows, main, detach, publish } = setup();
  const child = await detach();
  main.contents.mainFrame.url = base + "id=2222222222222222";
  expect(() => windows.read(child.event())).toThrow("Inactive chat window");
  publish({ draft: "Private" });
  expect(child.contents.send).not.toHaveBeenCalled();
  windows.dispose();
  expect(child.stub.destroy).toHaveBeenCalledOnce();
  expect(main.stub.focus).not.toHaveBeenCalled();
  main.contents.mainFrame.url = main.url;
  expect(() => windows.read(main.event())).toThrow("Inactive chat window");
  expect(() => windows.read(child.event())).toThrow("Inactive chat window");
});

it.each(["timeout", "failed", "disposed"])(
  "keeps the draft with the workspace when chat startup is %s",
  async (reason) => {
    vi.useFakeTimers();
    const { windows, main, popups } = setup();
    const opening = windows.popOut(main.event(), "active");
    const child = popups[0];
    if (reason === "timeout") vi.advanceTimersByTime(16_000);
    else if (reason === "failed")
      child.contents.emit("did-fail-load", {}, -2, "failed", child.url, true);
    else windows.dispose();
    await expect(opening).rejects.toThrow("Could not open the chat window.");
    expect(child.stub.destroy).toHaveBeenCalledOnce();
    expect(() => windows.read(child.event())).toThrow("Inactive chat window");
    if (reason === "disposed") return;
    expect(windows.read(main.event()).draft).toBe("Unsent");
  }
);

it("allows only the presenting chat to search for workspace names and discards late results on return", async () => {
  const lookup = vi.fn<Lookup>(async () => [
    { path: "src/index.ts", kind: "file" as const },
  ]);
  const { windows, main, detach } = setup(lookup);
  await expect(
    windows.searchPaths(main.event(), "active", "index")
  ).resolves.toEqual([{ path: "src/index.ts", kind: "file" }]);
  const child = await detach();
  await expect(
    windows.searchPaths(main.event(), "active", "index")
  ).rejects.toThrow("Inactive chat window");
  await expect(
    windows.searchPaths(child.event(), "different", "index")
  ).rejects.toThrow("Inactive chat");
  for (const query of ["", "\0", "x".repeat(4097)])
    await expect(
      windows.searchPaths(child.event(), "active", query)
    ).rejects.toThrow("Invalid search");
  expect(lookup).toHaveBeenCalledOnce();
  const deferred = Promise.withResolvers<{ path: string; kind: "file" }[]>();
  lookup.mockImplementationOnce(() => deferred.promise);
  const request = windows.searchPaths(child.event(), "active", "src");
  windows.returnToMain(child.event());
  expect(lookup.mock.calls.at(-1)?.[1].aborted).toBe(true);
  deferred.resolve([{ path: "src/index.ts", kind: "file" }]);
  await expect(request).rejects.toThrow(/aborted/i);
});

it("supersedes earlier queries and checks the chat again before returning a path", async () => {
  const first = Promise.withResolvers<{ path: string; kind: "file" }[]>();
  const lookup = vi.fn<Lookup>(async () => [
    { path: "README", kind: "file" as const },
  ]);
  lookup.mockImplementationOnce(() => first.promise);
  const { windows, main, publish } = setup(lookup);
  const request = windows.searchPaths(main.event(), "active", "r");
  await expect(
    windows.searchPaths(main.event(), "active", "read")
  ).resolves.toEqual([{ path: "README", kind: "file" }]);
  first.resolve([]);
  await expect(request).rejects.toThrow(/aborted/i);
  const pending = windows.searchPaths(main.event(), "active", "file");
  publish({ chatId: "new" });
  await expect(pending).rejects.toThrow("Inactive chat");
});

it("moves the active Videos comment destination with the detached chat", async () => {
  const { publish, main, detach, windows } = setup();
  publish({ film: { projectId: "project", channel: "comments" } });
  const child = await detach();
  const state = {
    poppedOut: true,
    canReturn: false,
    capturedInputChannel: "comments",
  };
  expect(main.contents.send).toHaveBeenLastCalledWith(
    "acp:window-state",
    state
  );
  // The reloaded project missed the event. It must get the same channel.
  expect(windows.windowState(main.event())).toEqual(state);
  expect(windows.read(child.event()).film?.channel).toBe("comments");
  expect(() => windows.read(main.event())).toThrow("Inactive chat window");
});

it("limits composer access to the current detached chat and live project", async () => {
  const { main, windows, detach } = setup();
  const child = await detach();
  expect(windows.ownsChatWindow(main.window)).toBe(false);
  expect(windows.ownsChatWindow(child.window)).toBe(true);
  child.contents.mainFrame.url = main.url;
  expect(windows.ownsChatWindow(child.window)).toBe(false);
  child.contents.mainFrame.url = child.url;
  main.contents.mainFrame.url = base + "id=2222222222222222";
  expect(windows.ownsChatWindow(child.window)).toBe(false);
  main.contents.mainFrame.url = main.url;
  windows.returnToMain(child.event());
  expect(windows.ownsChatWindow(child.window)).toBe(false);
});

it("keeps the popup through a workspace reload and catches it up only after readmission", async () => {
  const { main, windows, detach, publish, dispatch } = setup();
  const popup = await detach();
  const previous = main.event();
  windows.suspend();
  main.contents.mainFrame = { url: main.url };
  expect(windows.ownsChatWindow(popup.window)).toBe(false);
  expect(() => windows.read(popup.event())).toThrow("Inactive chat window");
  publish({
    messages: [
      { id: "r", role: "assistant", text: "While reloading", tools: [] },
    ],
  });
  expect(popup.contents.send).not.toHaveBeenCalled();
  windows.resume();
  expect(windows.ownsChatWindow(popup.window)).toBe(true);
  expect(() => windows.windowState(previous)).toThrow("Inactive chat window");
  expect(windows.windowState(main.event()).poppedOut).toBe(true);
  expect(popup.contents.send).toHaveBeenCalledExactlyOnceWith(
    "acp:view",
    expect.objectContaining({
      messages: [expect.objectContaining({ text: "While reloading" })],
    })
  );
  expect(dispatch).not.toHaveBeenCalled();
});

it("exposes only a history invalidation for a background local chat", async () => {
  const { windows, main, publish, popups } = setup(undefined, {
    gridaSelected: true,
    index: () => ({
      agent: "codex",
      chatId: "active",
      agents: [],
      chats: [],
      grida: true,
    }),
  });
  await windows.index(main.event());
  expect(() => windows.read(main.event())).toThrow("Inactive chat");
  expect(() => windows.readImage(main.event(), "active", "image")).toThrow(
    "Inactive chat"
  );
  await expect(windows.popOut(main.event(), "active")).rejects.toThrow(
    "Inactive chat"
  );
  expect(popups).toHaveLength(0);
  publish({ draft: "hidden" });
  expect(main.contents.send).not.toHaveBeenCalled();
  publish({
    chats: [{ id: "active", agent: "codex", title: "Local", running: true }],
  });
  publish({
    messages: [{ id: "r", role: "assistant", text: "private", tools: [] }],
  });
  expect(main.contents.send).toHaveBeenCalledExactlyOnceWith(
    "acp:index-changed"
  );
  publish({
    chats: [{ id: "active", agent: "codex", title: "Local", unread: true }],
  });
  expect(main.contents.send.mock.calls).toEqual([
    ["acp:index-changed"],
    ["acp:index-changed"],
  ]);
});
it("checks the workspace frame again after the project check and serializes handoffs", async () => {
  const gate = Promise.withResolvers<void>();
  const { windows, main } = setup(undefined, {
    handoff: async (_target, admit) => {
      await gate.promise;
      admit?.();
      throw Error("Stale commit");
    },
  });
  const target = { type: "draft", agent: "claude" } as const;
  const move = windows.handoff(main.event(), target);
  await expect(windows.handoff(main.event(), target)).rejects.toThrow(
    "Chat unavailable"
  );
  await expect(windows.popOut(main.event(), "active")).rejects.toThrow(
    "Inactive chat"
  );
  main.contents.mainFrame = { url: main.url };
  gate.resolve();
  await expect(move).rejects.toThrow("Inactive chat window");
  expect(windows.read(main.event()).draft).toBe("Unsent");
});

it("does not expose an index to a replaced project or a frame lost during admission", async () => {
  const index = vi.fn<
    NonNullable<ConstructorParameters<typeof AcpChatWindows>[1]["index"]>
  >(() => ({
    agent: "codex",
    chatId: "active",
    agents: [],
    chats: [],
    grida: true,
  }));
  const { windows, main, directory } = setup(undefined, { index });
  await expect(windows.index(main.event())).resolves.toMatchObject({
    grida: true,
  });
  directory.check.mockRejectedValueOnce(Error("replaced"));
  await expect(windows.index(main.event())).rejects.toThrow("replaced");
  const pending = windows.index(main.event());
  main.contents.mainFrame = { url: main.url };
  await expect(pending).rejects.toThrow("Inactive chat window");
  expect(index).toHaveBeenCalledExactlyOnceWith(true);
});
