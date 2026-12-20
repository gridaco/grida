import type { BrowserWindow, Session } from "electron";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { watchRendererReload } from "./renderer-reload";

const io = vi.hoisted(() => ({
  windows: vi.fn<() => BrowserWindow[]>(),
  read: vi.fn<() => Promise<string>>(),
}));
vi.mock("electron", () => ({ BrowserWindow: { getAllWindows: io.windows } }));
vi.mock("node:fs/promises", () => ({ readFile: io.read }));

const shell = "grida-app://desktop/desktop";
const session = {} as Session;
let stop: (() => void) | undefined;

function windowAt(href: string) {
  const state = {
    href,
    session,
    type: "window",
    admitted: true,
    destroyed: false,
    detached: false,
    loading: false,
    deferred: false,
  };
  const reload = vi.fn<() => void>();
  const contents = new (class extends EventEmitter {
    get session() {
      return state.session;
    }
    getType = () => state.type;
    isDestroyed = () => state.destroyed;
    isLoadingMainFrame = () => state.loading;
    reloadIgnoringCache = reload;
    mainFrame = {
      get url() {
        return state.href;
      },
      get detached() {
        return state.detached;
      },
      isDestroyed: () => state.destroyed,
    };
  })();
  const window = {
    isDestroyed: () => state.destroyed,
    webContents: contents,
  } as unknown as BrowserWindow;
  return { window, state, reload, contents };
}

async function start(...targets: ReturnType<typeof windowAt>[]) {
  const states = new Map(targets.map(({ window, state }) => [window, state]));
  io.windows.mockReturnValue(targets.map(({ window }) => window));
  stop = watchRendererReload("/fixture/renderer", {
    session,
    admits: (window) => states.get(window)?.admitted === true,
    shouldDefer: (window) => states.get(window)?.deferred === true,
  });
  await vi.advanceTimersByTimeAsync(0);
}

async function publish(generation: string) {
  io.read.mockResolvedValue(generation);
  await vi.advanceTimersByTimeAsync(300);
}

beforeEach(() => {
  io.read.mockReset();
  io.windows.mockReset();
  vi.useFakeTimers();
  io.read.mockResolvedValue("baseline");
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
});

it("reloads only the admitted primary shells once per published generation", async () => {
  const home = windowAt(`${shell}/welcome`);
  const video = windowAt(`${shell}/workspace?video=1&id=123456789abcdef0`);
  const chat = windowAt(`${shell}/workspace?chat-window=1&id=123456789abcdef0`);
  const webview = windowAt(`${shell}/workspace`);
  webview.state.type = "webview";
  const browserPopup = windowAt(`${shell}/workspace`);
  browserPopup.state.session = {} as Session;
  const unregistered = windowAt(`${shell}/workspace`);
  unregistered.state.admitted = false;
  const detached = windowAt(`${shell}/workspace`);
  detached.state.detached = true;
  const closed = windowAt(`${shell}/workspace`);
  closed.state.destroyed = true;
  const hosted = windowAt("https://grida.co/desktop/workspace");
  const wrongOrigin = windowAt("grida-app://other/desktop/workspace");
  const migration = windowAt("grida-app://desktop/renderer-migration");
  const excluded = [
    webview,
    browserPopup,
    unregistered,
    detached,
    closed,
    hosted,
    wrongOrigin,
    migration,
  ];
  await start(home, video, chat, ...excluded);

  expect(home.reload).not.toHaveBeenCalled();
  await publish("new-build\n");
  await vi.advanceTimersByTimeAsync(600);
  for (const target of [home, video, chat])
    expect(target.reload).toHaveBeenCalledOnce();
  for (const target of excluded) expect(target.reload).not.toHaveBeenCalled();
  expect(io.read).toHaveBeenCalledWith(
    "/fixture/renderer/.grida-renderer-build",
    "utf8"
  );
});

it("holds the latest build until the existing document is eligible again", async () => {
  const busy = windowAt(`${shell}/workspace?id=123456789abcdef0`);
  busy.state.deferred = true;
  const loading = windowAt(`${shell}/workspace?video=1`);
  loading.state.loading = true;
  const navigated = windowAt(`${shell}/workspace?id=ffffffffffffffff`);
  navigated.state.deferred = true;
  const revoked = windowAt(`${shell}/file?docId=work`);
  revoked.state.deferred = true;
  const transitioning = windowAt(`${shell}/welcome`);
  transitioning.state.loading = true;
  transitioning.state.admitted = false;
  await start(busy, loading, navigated, revoked, transitioning);

  await publish("second");
  await publish("third");
  for (const target of [busy, loading, navigated, revoked])
    expect(target.reload).not.toHaveBeenCalled();
  busy.state.deferred = false;
  busy.state.href = `${shell}/workspace?id=ffffffffffffffff`;
  busy.contents.emit("did-start-navigation", {
    isMainFrame: true,
    isSameDocument: true,
  });
  busy.contents.emit("did-navigate-in-page");
  loading.state.loading = false;
  navigated.contents.emit("did-start-navigation", {
    isMainFrame: true,
    isSameDocument: false,
  });
  navigated.state.href = `${shell}/welcome`;
  navigated.contents.emit("did-navigate");
  revoked.state.admitted = false;
  await vi.advanceTimersByTimeAsync(300);
  expect(busy.reload).toHaveBeenCalledOnce();
  expect(loading.reload).toHaveBeenCalledOnce();
  expect(transitioning.reload).not.toHaveBeenCalled();

  navigated.state.deferred = false;
  revoked.state.admitted = true;
  revoked.state.deferred = false;
  transitioning.state.admitted = true;
  transitioning.state.loading = false;
  transitioning.contents.emit("did-navigate");
  await vi.advanceTimersByTimeAsync(600);
  expect(navigated.reload).not.toHaveBeenCalled();
  expect(revoked.reload).toHaveBeenCalledOnce();
  expect(transitioning.reload).toHaveBeenCalledOnce();
});

it("keeps the current renderer after a missing or invalid marker and stops polling on cleanup", async () => {
  const home = windowAt(`${shell}/welcome`);
  await start(home);
  io.read.mockRejectedValueOnce(new Error("missing"));
  await vi.advanceTimersByTimeAsync(300);
  await publish(" \n");
  expect(home.reload).not.toHaveBeenCalled();

  stop?.();
  io.read.mockClear();
  await publish("new-build");
  expect(io.read).not.toHaveBeenCalled();
  expect(home.reload).not.toHaveBeenCalled();
});
