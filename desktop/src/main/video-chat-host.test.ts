import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { VIDEO_HOST_REQUEST, VIDEO_HOST_STATE } from "../bridge/video-comment";
import { VideoChatHost, videoWorkspaceUrl } from "./video-chat-host";

const id = "123456789abcdef0";
const project = "/fixture/film";
const projectState = {
  projectId: "project-one",
  projectTitle: "Film",
  projectRoot: "/projects/Film",
  chatScope: "video/film",
  chatProjectEntry: "composition.timeline",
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
function fixture() {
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
  const nativeWindow = window as unknown as BrowserWindow;
  const host = new VideoChatHost(
    nativeWindow,
    () => admitted,
    async () => {}
  );
  const registration = receiver.mock.calls[0];
  expect(registration[0]).toEqual(VIDEO_HOST_REQUEST);
  const activate = async () => {
    const scope = { workspace: filmWorkspace };
    host.activate(projectState, scope, true);
    frame.url = route(scope.workspace?.id);
    return scope;
  };
  return {
    host,
    window,
    frame,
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

  const scope = { workspace: filmWorkspace };
  f.host.activate(projectState, scope, true);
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

it("retains the workspace when native Chat is unavailable", async () => {
  const f = fixture();
  f.host.activate(projectState, { workspace: filmWorkspace }, false);
  f.frame.url = route(id);
  expect(await f.read()).toMatchObject({
    workspace: filmWorkspace,
    chatOpen: false,
  });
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
