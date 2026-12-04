import {
  RecentStore,
  type WorkspaceDirectoryIdentity,
} from "@grida/daemon/server";
import type { Workspace } from "@grida/daemon";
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
import { WorkspaceLifecycle } from "./workspace-lifecycle";

// The host uses POSIX-private Recents even when the Film runtime is mocked.
const hasPrivateRecents = typeof process.geteuid === "function";

const native = vi.hoisted(() => ({
  picker: vi.fn<() => Promise<Electron.OpenDialogReturnValue>>(),
  bindViewer: vi.fn<() => () => Promise<void>>(() => async () => {}),
}));
vi.mock("electron", () => ({ dialog: { showOpenDialog: native.picker } }));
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
const recentId = (filename: string) =>
  createHash("sha256").update(filename).digest("hex");

beforeEach(async ({ skip }) => {
  skip(!hasPrivateRecents, "Film Recents require POSIX file ownership");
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
  if (hasPrivateRecents) await fs.rm(profile, { recursive: true, force: true });
});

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
  const workspace = async (root: string): Promise<Workspace> => ({
    root,
    id: "0123456789abcdef",
    name: "Film",
    opened_at: 0,
    pinned: false,
  });
  const openSelected = vi.fn<(root: string) => Promise<Workspace>>(workspace);
  const reopen =
    vi.fn<
      (
        root: string,
        recoveryIdentity?: WorkspaceDirectoryIdentity,
        expectedIdentity?: WorkspaceDirectoryIdentity
      ) => Promise<Workspace>
    >(workspace);
  const workspaces = new WorkspaceLifecycle({
    list: async () => [],
    openSelected,
    reopen,
  });
  const host = new VideoEditorHost(
    "/fixture/n4-host",
    profile,
    (candidate) => candidate === window,
    workspaces,
    true
  );
  const activate = async (destination: string) => {
    frame.url = "grida-app://desktop" + destination;
    const state = await handlers.get(VIDEO_HOST_REQUEST)!({
      senderFrame: frame,
    });
    return {
      state,
      ready: () =>
        handlers.get(VIDEO_PROJECT_READY)!(
          { senderFrame: frame },
          new URL(frame.url).searchParams.get(VIDEO_PROJECT_PARAM),
          "Film"
        ),
    };
  };
  return { host, window, activate, openSelected, reopen };
}

async function remember() {
  const recents = new RecentStore(path.join(profile, "n4-editor"), {
    privateFile: true,
  });
  const selected = await RecentTarget.select(film);
  if (selected.kind !== "available") throw new Error(selected.kind);
  await RecentTarget.record(recents, selected.target, {
    followTargetIdentity: true,
  });
}

it("removes a deleted Film recent without attempting any workspace or viewer open", async ({
  skip,
}) => {
  const home = await fs.stat(os.homedir(), { bigint: true });
  skip(home.dev !== (await fs.stat(profile, { bigint: true })).dev);
  await remember();
  const { host, window, openSelected, reopen } = fixture();
  expect(await host.listProjects(window)).toMatchObject([{ name: "Film" }]);
  await fs.rm(film, { recursive: true });
  await expect(
    host.selectProject(window, { recentId: recentId(film) }, () => {})
  ).resolves.toEqual({ kind: "missing", name: "Film", recentRemoved: true });
  expect(await host.listProjects(window)).toEqual([]);
  expect(openSelected).not.toHaveBeenCalled();
  expect(reopen).not.toHaveBeenCalled();
  expect(native.bindViewer).not.toHaveBeenCalled();
  const relaunched = fixture();
  expect(await relaunched.host.listProjects(relaunched.window)).toEqual([]);
});

it("keeps a Film recent with a missing timeline and blocks a replaced target", async () => {
  await remember();
  const { host, window, reopen } = fixture();
  const select = () =>
    host.selectProject(window, { recentId: recentId(film) }, () => {});
  await fs.unlink(timeline);
  await expect(select()).resolves.toEqual({
    kind: "invalid",
    name: "Film",
    reason: "missing-timeline",
  });
  await fs.rename(film, film + "-original");
  await fs.mkdir(film);
  await fs.writeFile(timeline, "replacement");
  await expect(select()).resolves.toEqual({ kind: "replaced", name: "Film" });
  expect(await host.listProjects(window)).toHaveLength(1);
  expect(reopen).not.toHaveBeenCalled();
  expect(native.bindViewer).not.toHaveBeenCalled();
});

it("removes a Film recent if its folder disappears during workspace reopen", async ({
  skip,
}) => {
  const home = await fs.stat(os.homedir(), { bigint: true });
  skip(home.dev !== (await fs.stat(profile, { bigint: true })).dev);
  await remember();
  const { host, window, reopen } = fixture();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  reopen.mockImplementationOnce(async () => {
    entered.resolve();
    await finish.promise;
    throw new Error("workspace_directory_changed");
  });
  const opening = host.selectProject(
    window,
    { recentId: recentId(film) },
    () => {}
  );
  await entered.promise;
  try {
    await fs.rename(film, film + "-moved");
  } finally {
    finish.resolve();
  }
  await expect(opening).resolves.toEqual({
    kind: "missing",
    name: "Film",
    recentRemoved: true,
  });
  expect(await host.listProjects(window)).toEqual([]);
  expect(native.bindViewer).not.toHaveBeenCalled();
});

it.each([
  { selection: "folder", allowRecovery: true },
  { selection: "timeline", allowRecovery: false },
])(
  "remembers whether the picker selected a $selection when Chat is initially unavailable",
  async ({ selection, allowRecovery }) => {
    const { host, window, activate, openSelected, reopen } = fixture();
    const unavailable = new Error("workspace_not_registered");
    openSelected.mockRejectedValueOnce(unavailable);
    if (!allowRecovery) reopen.mockRejectedValueOnce(unavailable);
    native.picker.mockResolvedValueOnce({
      canceled: false,
      filePaths: [selection === "folder" ? film : timeline],
    });
    const first = await host.selectProject(window, "open", () => {});
    if (first.kind !== "opened") throw new Error(first.kind);
    const opened = await activate(first.destination);
    expect(opened.state).toMatchObject({
      error: expect.any(String),
      projectRoot: film,
    });
    await opened.ready();

    reopen.mockImplementationOnce(async (root, recovery) => {
      if (!recovery) throw unavailable;
      return await openSelected(root);
    });
    const next = await host.selectProject(
      window,
      { recentId: recentId(film) },
      () => {}
    );
    if (next.kind !== "opened") throw new Error(next.kind);
    const reopened = await activate(next.destination);
    const unavailableState = { error: expect.any(String) };
    const identity = expect.any(Object);
    expect(reopened.state).toMatchObject(
      allowRecovery ? { workspace: { root: film } } : unavailableState
    );
    expect(reopen).toHaveBeenLastCalledWith(
      film,
      allowRecovery ? identity : undefined,
      identity
    );
  }
);

it("records a folder and timeline as one Film on readiness even when Chat was unavailable", async () => {
  const { host, window, activate, reopen } = fixture();
  reopen.mockRejectedValueOnce(new Error("workspace_not_registered"));
  native.picker.mockResolvedValueOnce({
    canceled: false,
    filePaths: [timeline],
  });
  const first = await host.selectProject(window, "open", () => {});
  if (first.kind !== "opened") throw new Error(first.kind);
  expect(await host.listProjects(window)).toEqual([]);
  const opened = await activate(first.destination);
  expect(opened.state).toMatchObject({ error: expect.any(String) });
  expect(await host.listProjects(window)).toEqual([]);
  await opened.ready();
  expect(await host.listProjects(window)).toMatchObject([
    { name: "Film", path: film },
  ]);

  native.picker.mockResolvedValueOnce({ canceled: false, filePaths: [film] });
  const again = await host.selectProject(window, "open", () => {});
  if (again.kind !== "opened") throw new Error(again.kind);
  await (await activate(again.destination)).ready();
  expect(await host.listProjects(window)).toMatchObject([
    { name: "Film", path: film },
  ]);
});

it("does not resurrect a Film after its legacy timeline shortcut was removed", async () => {
  const recents = new RecentStore(path.join(profile, "n4-editor"), {
    privateFile: true,
  });
  await recents.touch(timeline);
  const { host, window, activate } = fixture();
  const id = recentId(timeline);
  const result = await host.selectProject(window, { recentId: id }, () => {});
  if (result.kind !== "opened") throw new Error(result.kind);
  await expect(host.removeRecentProject(id, () => {})).resolves.toEqual({
    removed: true,
  });
  await (await activate(result.destination)).ready();
  expect(await host.listProjects(window)).toEqual([]);
});

it("reopens a standalone scene after a save replaces the file atomically", async () => {
  const scene = path.join(profile, "Scene.nothing");
  await fs.writeFile(scene, "original");
  const { host, window, activate } = fixture();
  native.picker.mockResolvedValueOnce({ canceled: false, filePaths: [scene] });
  const result = await host.selectProject(window, "open", () => {});
  if (result.kind !== "opened") throw new Error(result.kind);
  const opened = await activate(result.destination);
  expect(opened.state).toMatchObject({ projectRoot: profile });
  await opened.ready();
  const temporary = path.join(profile, ".staged.nothing");
  await fs.writeFile(temporary, "saved");
  await fs.rename(temporary, scene);
  await expect(
    host.selectProject(window, { recentId: recentId(scene) }, () => {})
  ).resolves.toMatchObject({ kind: "opened" });
});
