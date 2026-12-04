import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { VIDEO_HOST_REQUEST, VIDEO_HOST_STATE } from "../bridge/video-comment";
import {
  VideoChatHost,
  videoWorkspaceUrl,
  type VideoWorkspaceCatalog,
} from "./video-chat-host";

const id = "123456789abcdef0";
const project = "/fixture/film";
const projectState = {
  projectId: "project-one",
  projectTitle: "Film",
  chatScope: "video/film",
};
const route = (workspaceId?: string) =>
  videoWorkspaceUrl(projectState.projectId, workspaceId);
const filmWorkspace = {
  id,
  root: project,
  name: "Film",
  opened_at: 0,
  pinned: false,
};
const defaultWorkspace = {
  ...filmWorkspace,
  id: "1111222233334444",
  root: "/fixture/grida-projects",
  name: "Grida Projects",
  is_default: true as const,
};
const unrelatedWorkspace = {
  ...filmWorkspace,
  id: "5555666677778888",
  root: "/fixture/other-film",
};

function fixture(workspaces = [defaultWorkspace, filmWorkspace]) {
  type Frame = { url: string };
  type Handler = (event: { senderFrame: Frame }, ...args: unknown[]) => unknown;
  const receiver = vi.fn<(channel: string, handler: Handler) => void>();
  const frame = {
    url: route(),
    isDestroyed: () => false,
    detached: false,
    send: vi.fn<(channel: string, payload: unknown) => void>(),
  };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    ipc: { handle: receiver },
  });
  let destroyed = false;
  let admitted = true;
  const window = Object.assign(new EventEmitter(), {
    webContents: sender,
    isDestroyed: () => destroyed,
    loadURL: vi.fn<BrowserWindow["loadURL"]>(),
  });
  const catalog = {
    list: vi.fn<VideoWorkspaceCatalog["list"]>().mockResolvedValue(workspaces),
  };
  const nativeWindow = window as unknown as BrowserWindow;
  const host = new VideoChatHost(
    nativeWindow,
    () => admitted,
    catalog,
    async () => {}
  );
  const registration = receiver.mock.calls[0];
  expect(registration[0]).toEqual(VIDEO_HOST_REQUEST);
  const prepare = () => host.prepareWorkspace(project);
  const activate = async () => {
    const scope = await prepare();
    host.activate(projectState, scope);
    frame.url = route(scope.workspace?.id);
    return scope;
  };
  return {
    host,
    catalog,
    window,
    frame,
    prepare,
    activate,
    read: (...args: unknown[]) =>
      registration[1]({ senderFrame: frame }, ...args),
    from: (senderFrame: Frame) => registration[1]({ senderFrame }),
    revoke: () => {
      admitted = false;
    },
    close: () => {
      destroyed = true;
      window.emit("closed");
    },
  };
}

it("publishes the exact registered workspace only to the scoped primary frame", async () => {
  const f = fixture();
  await expect(f.read()).rejects.toThrow("denied");
  await expect(f.from({ url: f.frame.url })).rejects.toThrow("denied");
  await expect(f.read("read")).rejects.toThrow("denied");

  const scope = await f.prepare();
  expect(scope.workspace).toBe(filmWorkspace);
  f.host.activate(projectState, scope);
  expect(f.frame.send).not.toHaveBeenCalled();
  await expect(f.read()).rejects.toThrow("denied");
  f.frame.url = route(id);
  const state = {
    workspace: filmWorkspace,
    chatOpen: true,
    ...projectState,
  };
  expect(await f.read()).toEqual(state);
  f.host.setProjectTitle("Updated film");
  expect(f.frame.send).toHaveBeenCalledExactlyOnceWith(VIDEO_HOST_STATE, {
    ...state,
    projectTitle: "Updated film",
  });
  expect(f.window.loadURL).not.toHaveBeenCalled();
});

it("selects Home's default workspace for an unregistered film", async () => {
  const f = fixture([unrelatedWorkspace, defaultWorkspace]);
  await expect(f.activate()).resolves.toEqual({ workspace: defaultWorkspace });
  expect(await f.read()).toMatchObject({
    workspace: defaultWorkspace,
    chatOpen: true,
  });
  expect(f.catalog.list).toHaveBeenCalledOnce();
});

it("keeps the film available on the unscoped video route if Chat cannot resolve", async () => {
  const f = fixture([unrelatedWorkspace]);
  await f.activate();
  expect(await f.read()).toEqual({
    chatOpen: true,
    ...projectState,
    error: "Couldn't open Chat.",
  });
  expect(f.frame.url).toBe(route());
  expect(f.window.loadURL).not.toHaveBeenCalled();
});

it("rejects Video bridge requests when account admission or the bound route changes", async () => {
  const f = fixture();
  await f.activate();
  f.frame.url = `${route(id)}&session=unrelated`;
  await expect(f.read()).rejects.toThrow("denied");
  f.frame.url = videoWorkspaceUrl("different-project", id);
  await expect(f.read()).rejects.toThrow("denied");
  f.frame.url = route(id);
  f.revoke();
  await expect(f.read()).rejects.toThrow("denied");
  f.close();
  await expect(f.read()).rejects.toThrow("denied");
});

it("starts the film when the catalog stalls and ignores late results", async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    const catalog =
      Promise.withResolvers<Awaited<ReturnType<typeof f.catalog.list>>>();
    f.catalog.list.mockReturnValueOnce(catalog.promise);
    const opening = f.activate();
    await vi.advanceTimersByTimeAsync(1500);
    await expect(opening).resolves.toEqual({ error: "Couldn't open Chat." });
    const ready = await f.read();
    expect(ready).toMatchObject({
      projectId: "project-one",
      error: "Couldn't open Chat.",
    });
    expect(ready).not.toHaveProperty("workspace");

    catalog.resolve([filmWorkspace]);
    await vi.advanceTimersByTimeAsync(0);
    expect(await f.read()).toEqual(ready);
    expect(f.frame.send).not.toHaveBeenCalled();
    expect(f.window.loadURL).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
