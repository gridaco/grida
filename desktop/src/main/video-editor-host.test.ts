import type { BrowserWindow } from "electron";
import type {
  BindingOptions,
  bindViewer,
} from "@nothing-sdk/editor/electron-main";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  VIDEO_EXPORT,
  VIDEO_HOST_REQUEST,
  VIDEO_PROJECT_PARAM,
  VIDEO_PROJECT_READY,
} from "../bridge/video-comment";
import { openAcpVideoProject } from "../../scripts/acp-video-project";
import { RecentTarget } from "./recent-target";
import { VideoEditorHost } from "./video-editor-host";

type Viewer = ReturnType<typeof bindViewer>;

const native = vi.hoisted(() => ({
  bindViewer: vi.fn<(contents: unknown, options: BindingOptions) => unknown>(),
  showSaveDialog: vi.fn<typeof import("electron").dialog.showSaveDialog>(),
  showItemInFolder: vi.fn<typeof import("electron").shell.showItemInFolder>(),
}));
vi.mock("electron", () => ({
  dialog: { showSaveDialog: native.showSaveDialog },
  shell: { showItemInFolder: native.showItemInFolder },
}));
vi.mock("@nothing-sdk/editor/electron-main", () => ({
  bindViewer: native.bindViewer,
}));
vi.mock("@nothing-sdk/editor/client", () => ({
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

function fixture(exportAvailable = true) {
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
    { executable: "/fixture/nothing-host", exportAvailable },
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
  const viewer = Object.assign(async () => {}, {
    inspectForExport: vi.fn<() => Promise<{ revision: number }>>(async () => ({
      revision: 3,
    })),
    startExport: vi.fn<Viewer["startExport"]>(),
    exportStatus: vi.fn<Viewer["exportStatus"]>(),
    cancelExport: vi.fn<Viewer["cancelExport"]>(),
  });
  native.bindViewer.mockReturnValue(viewer);
  const exportVideo = (
    action: string,
    id = new URL(frame.url).searchParams.get(VIDEO_PROJECT_PARAM)
  ) => handlers.get(VIDEO_EXPORT)!({ senderFrame: frame }, id, action);
  return { host, window, activate, ready, recordReady, viewer, exportVideo };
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

it("allows shaders on open and when first linked during editing", async () => {
  const { host, window, activate, recordReady } = fixture();
  const destination = host.open(window, await select(film), {}, recordReady);
  await activate(destination);

  const { shaders } = native.bindViewer.mock.calls[0][1];
  expect(shaders?.allowed).toBe(true);
  await expect(shaders?.ask([path.join(film, "ripple.wgsl")])).resolves.toBe(
    true
  );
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

it("exports only the admitted project through the SDK and a Main-owned save dialog", async () => {
  const { host, window, activate, ready, recordReady, viewer, exportVideo } =
    fixture();
  const destination = host.open(window, await select(film), {}, recordReady);
  await activate(destination);
  await expect(exportVideo("start")).rejects.toThrow("request denied");
  await ready();
  await expect(exportVideo("start", "another-project")).rejects.toThrow(
    "request denied"
  );
  expect(viewer.inspectForExport).not.toHaveBeenCalled();

  const filename = path.join(profile, "Film.mp4");
  native.showSaveDialog.mockResolvedValueOnce({
    canceled: false,
    filePath: filename,
  });
  const chooseDestination =
    native.bindViewer.mock.calls[0][1].chooseExportDestination!;
  viewer.startExport.mockImplementationOnce(async () => {
    expect(await chooseDestination("Film.mp4")).toEqual({
      path: filename,
      replaceExisting: true,
    });
    return { state: "running", rendered: 5, frames: 50 };
  });
  await expect(exportVideo("start")).resolves.toEqual({
    state: "running",
    rendered: 5,
    frames: 50,
  });
  expect(viewer.startExport).toHaveBeenCalledWith(3);
  expect(native.showSaveDialog).toHaveBeenCalledWith(
    window,
    expect.objectContaining({
      defaultPath: "Film.mp4",
      properties: expect.arrayContaining(["showOverwriteConfirmation"]),
    })
  );
  viewer.cancelExport.mockResolvedValueOnce({ state: "cancelled" });
  await expect(exportVideo("cancel")).resolves.toEqual({ state: "cancelled" });
  viewer.exportStatus.mockReturnValueOnce({ state: "cancelled" });
  await expect(exportVideo("reveal")).rejects.toThrow("hasn’t completed");
  viewer.exportStatus.mockReturnValue({
    state: "completed",
    path: filename,
    report: {
      frames: 50,
      audio_sample_frames: 100_000,
      audio_sample_rate: 48_000,
      rgba_sha256: "fixture-digest",
    },
  });
  await expect(exportVideo("status")).resolves.toEqual({
    state: "completed",
    filename: "Film.mp4",
  });
  await expect(exportVideo("reveal", "another-project")).rejects.toThrow(
    "request denied"
  );
  expect(native.showItemInFolder).not.toHaveBeenCalled();
  await expect(exportVideo("reveal")).resolves.toBeNull();
  expect(native.showItemInFolder).toHaveBeenCalledExactlyOnceWith(filename);

  const picker = Promise.withResolvers<Electron.SaveDialogReturnValue>();
  native.showSaveDialog.mockReturnValueOnce(picker.promise);
  const selected = chooseDestination("Film.mp4");
  await activate(destination);
  picker.resolve({ canceled: false, filePath: filename });
  await expect(selected).resolves.toBeNull();
});

it("withholds export when the Nothing runtime cannot encode MP4", async () => {
  const { host, window, activate, ready, recordReady, viewer, exportVideo } =
    fixture(false);
  const destination = host.open(window, await select(film), {}, recordReady);
  await expect(activate(destination)).resolves.toMatchObject({
    exportAvailable: false,
  });
  await ready();
  await expect(exportVideo("start")).rejects.toThrow(
    "doesn’t support MP4 export"
  );
  expect(viewer.startExport).not.toHaveBeenCalled();
});

async function localFolder(root: string) {
  const target = await select(root);
  const id = createHash("sha256").update(root).digest("hex").slice(0, 16);
  return {
    workspace: {
      id,
      root,
      name: path.basename(root),
      opened_at: 1,
      pinned: false,
    },
    grant: { root, identity: target.identity, workspaceId: id, protected: [] },
  };
}

it("binds the local agent to the same film as the viewer across a reload and revokes it on folder change", async () => {
  const { host, window, activate, ready } = fixture();
  const { workspace, grant } = await localFolder(film);
  const opened = await openAcpVideoProject(host, window, workspace, grant);
  if (!opened) throw new Error("Expected a video project");
  const { projectId, entry } = opened.film;
  const href = `/desktop/workspace?video=1&project=${projectId}&id=${workspace.id}`;
  expect(opened.url).toBe("grida-app://desktop" + href);
  expect(entry).toBe("composition.timeline");
  for (let i = 0; i < 2; i++) {
    await expect(activate(href)).resolves.toMatchObject({
      workspace,
      projectId,
      projectRoot: film,
      chatProjectEntry: entry,
      chatOpen: true,
      exportAvailable: true,
    });
    await ready(projectId);
  }
  expect(native.bindViewer).toHaveBeenCalledTimes(2);
  host.close();
  await expect(activate(href)).rejects.toThrow("request denied");
  const next = await openAcpVideoProject(host, window, workspace, grant);
  expect(next?.film.projectId).toBeTruthy();
  expect(next?.film.projectId).not.toBe(projectId);
});

it("keeps a plain folder in the workbench and rejects a replaced film or mismatched grant", async () => {
  const { host, window } = fixture();
  const plain = await localFolder(profile);
  const openPlain = () =>
    openAcpVideoProject(host, window, plain.workspace, plain.grant);
  await expect(openPlain()).resolves.toBeUndefined();
  await fs.symlink(timeline, path.join(profile, "composition.timeline"));
  await expect(openPlain()).resolves.toBeUndefined();

  const { workspace, grant } = await localFolder(film);
  await expect(
    openAcpVideoProject(host, window, workspace, plain.grant)
  ).rejects.toThrow("workspace changed");
  await fs.rename(film, film + "-original");
  await fs.mkdir(film);
  await fs.writeFile(timeline, "another timeline");
  await expect(
    openAcpVideoProject(host, window, workspace, grant)
  ).rejects.toThrow("project changed");
  expect(native.bindViewer).not.toHaveBeenCalled();
});
