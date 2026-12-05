import type { BrowserWindow } from "electron";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  VIDEO_HOST_REQUEST,
  VIDEO_PROJECT_PARAM,
  VIDEO_PROJECT_READY,
} from "../bridge/video-comment";
import { RecentTarget } from "./recent-target";
import { VideoEditorHost } from "./video-editor-host";

const native = vi.hoisted(() => ({
  bindViewer: vi.fn<() => () => Promise<void>>(() => async () => {}),
}));
vi.mock("@nothing-sdk/n4-editor/electron-main", () => ({
  bindViewer: native.bindViewer,
}));
vi.mock("@nothing-sdk/n4-editor/client", () => ({
  SceneRenderClient: undefined,
  findProjectCover: undefined,
}));

let profile: string;
let film: string;
let timeline: string;

beforeEach(async () => {
  profile = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "desktop-film-open-"))
  );
  film = path.join(profile, "Film");
  timeline = path.join(film, "composition.timeline");
  await fs.mkdir(film);
  await fs.writeFile(timeline, "fixture timeline");
  vi.clearAllMocks();
});

afterEach(async () => {
  await fs.rm(profile, { recursive: true, force: true });
});

async function select(filename: string) {
  const selected = await RecentTarget.select(filename);
  if (selected.kind !== "available") throw new Error(selected.kind);
  return selected.target;
}

function fixture() {
  const frame = {
    url: "grida-app://desktop/desktop/welcome?preset=video",
    isDestroyed: () => false,
    detached: false,
    send: vi.fn<(channel: string, ...args: unknown[]) => void>(),
  };
  type Handler = (
    event: { senderFrame: typeof frame },
    ...args: unknown[]
  ) => unknown;
  const handlers = new Map<string, Handler>();
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    send: vi.fn<(channel: string, ...args: unknown[]) => void>(),
    ipc: Object.assign(new EventEmitter(), {
      handle: (name: string, handler: Handler) => handlers.set(name, handler),
      removeHandler: (name: string) => handlers.delete(name),
    }),
    navigationHistory: { getAllEntries: () => [] },
  });
  const window = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => false,
  }) as unknown as BrowserWindow;
  const recordReady = vi.fn<() => Promise<void>>(async () => {});
  const host = new VideoEditorHost(
    "/fixture/n4-host",
    (candidate) => candidate === window,
    true,
    async () => undefined
  );
  const activate = async (destination: string) => {
    frame.url = "grida-app://desktop" + destination;
    contents.emit("did-start-navigation", { isMainFrame: true });
    return await handlers.get(VIDEO_HOST_REQUEST)!({ senderFrame: frame });
  };
  const ready = (
    id = new URL(frame.url).searchParams.get(VIDEO_PROJECT_PARAM)
  ) => handlers.get(VIDEO_PROJECT_READY)!({ senderFrame: frame }, id, "Film");
  return { host, window, activate, ready, recordReady };
}

it("resolves a selected timeline to its Film and describes a missing timeline", async () => {
  const { host } = fixture();
  const folder = await select(film);
  const file = await select(timeline);
  await expect(host.supports(folder)).resolves.toBe(true);
  await expect(host.supports(file)).resolves.toBe(true);
  await expect(host.prepare(file)).resolves.toEqual({
    kind: "available",
    target: folder,
  });

  await fs.unlink(timeline);
  await expect(host.supports(folder)).resolves.toBe(false);
  await expect(host.prepare(folder)).resolves.toEqual({
    kind: "invalid",
    name: "Film",
    reason: "missing-timeline",
  });
});

it("publishes readiness once from the admitted viewer with a stable Chat scope", async () => {
  const { host, window, activate, ready, recordReady } = fixture();
  const target = await select(film);
  const chatError = "Chat couldn’t open this project’s workspace.";
  const destination = host.open(
    window,
    target,
    { error: chatError },
    recordReady
  );
  expect(recordReady).not.toHaveBeenCalled();
  const scopeKey = createHash("sha256").update(film).digest("hex");
  await expect(activate(destination)).resolves.toMatchObject({
    error: chatError,
    projectRoot: film,
    chatScope: `video/${scopeKey}`,
  });
  expect(native.bindViewer).toHaveBeenCalledTimes(1);
  expect(recordReady).not.toHaveBeenCalled();
  expect(() => ready("another-project")).toThrow("request denied");

  await Promise.all([ready(), ready()]);
  expect(recordReady).toHaveBeenCalledTimes(1);
});

it("refuses to bind a viewer if the project is replaced before navigation", async () => {
  const { host, window, activate, recordReady } = fixture();
  const destination = host.open(window, await select(film), {}, recordReady);
  await fs.rename(film, film + "-original");
  await fs.mkdir(film);
  await fs.writeFile(timeline, "replacement");
  await expect(activate(destination)).rejects.toThrow("no longer available");
  expect(native.bindViewer).not.toHaveBeenCalled();
  expect(recordReady).not.toHaveBeenCalled();
});

it("can rebind a ready standalone scene after its file is replaced by a save", async () => {
  const scene = path.join(profile, "Scene.nothing");
  await fs.writeFile(scene, "original");
  const { host, window, activate, ready, recordReady } = fixture();
  const target = await select(scene);
  await expect(host.supports(target)).resolves.toBe(true);
  await expect(host.prepare(target)).resolves.toEqual({
    kind: "available",
    target,
  });
  const destination = host.open(window, target, {}, recordReady);
  await expect(activate(destination)).resolves.toMatchObject({
    projectRoot: profile,
    chatProjectEntry: "Scene.nothing",
  });
  await ready();

  const temporary = path.join(profile, ".staged.nothing");
  await fs.writeFile(temporary, "saved");
  await fs.rename(temporary, scene);
  await expect(activate(destination)).resolves.toMatchObject({
    projectRoot: profile,
  });
  expect(native.bindViewer).toHaveBeenCalledTimes(2);
});
