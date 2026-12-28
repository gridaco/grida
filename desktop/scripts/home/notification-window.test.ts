// GRIDA-SEC-004 — a stale notification must never open a different project.
import type { BrowserWindow } from "electron";
import {
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BUNDLED_RENDERER_BASE_URL as base } from "../../src/main/bundled-renderer-origin";
import type { DesktopProjects } from "../../src/main/desktop-projects";
import {
  videoProjectScope,
  videoWorkspaceUrl,
} from "../../src/main/video-chat-host";
import { reopenChatWindow } from "./notification-window";

const id = "123456789abcdef0";
const create = vi.hoisted(() => vi.fn<() => BrowserWindow>());
vi.mock("electron", () => ({ app: {} }));
vi.mock("../../src/window", () => ({
  open_workspace_window: create,
  workspaceWindowPath: ({ workspace_id }: { workspace_id: string }) =>
    `/desktop/workspace?id=${workspace_id}`,
}));

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "grida-notify-")));
  create.mockReset();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function fixture() {
  let location = "";
  const loadURL = vi.fn<BrowserWindow["loadURL"]>(async (url) => {
    location = url;
  });
  const destroy = vi.fn<() => void>();
  const window = {
    webContents: { getURL: () => location },
    isDestroyed: () => false,
    loadURL,
    destroy,
  } as unknown as BrowserWindow;
  create.mockReturnValue(window);
  const current = vi.fn<() => boolean>(() => true);
  const navigation = {
    can_open: () => true,
    register: vi.fn<(window: BrowserWindow) => boolean>(() => true),
    admits: (candidate: BrowserWindow) => candidate === window,
  };
  const open = vi.fn<DesktopProjects["open"]>().mockResolvedValue({
    kind: "opened",
    destination: {
      kind: "film",
      href: videoWorkspaceUrl("fresh", id).slice(base.length),
    },
  });
  const reopen = (film?: Parameters<typeof reopenChatWindow>[1]) =>
    reopenChatWindow(id, film, current, navigation, { open });
  return { window, current, navigation, loadURL, destroy, open, reopen };
}

it("admits the hidden workspace before loading and keeps chat details out of the URL", async () => {
  const f = fixture();
  expect(await f.reopen()).toBe(f.window);
  expect(create).toHaveBeenCalledWith({
    app: {},
    base_url: base,
    workspace_id: id,
    defer_navigation: true,
  });
  expect(f.navigation.register).toHaveBeenCalledBefore(f.loadURL);
  expect(f.loadURL).toHaveBeenCalledExactlyOnceWith(
    `${base}/desktop/workspace?id=${id}`
  );
  expect(f.destroy).not.toHaveBeenCalled();
});

it("ignores stale clicks and discards a newly refused window before navigation", async () => {
  const f = fixture();
  f.current.mockReturnValueOnce(false);
  expect(await f.reopen()).toBeUndefined();
  expect(create).not.toHaveBeenCalled();
  f.navigation.register.mockReturnValue(false);
  expect(await f.reopen()).toBeUndefined();
  expect(f.loadURL).not.toHaveBeenCalled();
  expect(f.destroy).toHaveBeenCalledOnce();
});

it("does not present the loaded window after the account changes", async () => {
  const f = fixture();
  f.loadURL.mockImplementationOnce(async () => {
    f.current.mockReturnValue(false);
  });
  expect(await f.reopen()).toBeUndefined();
  expect(f.destroy).toHaveBeenCalledOnce();
});

it.each(["composition.timeline", "Film.nothing"])(
  "opens %s with a fresh video grant in its own window",
  async (entry) => {
    const f = fixture();
    const file = path.join(root, entry);
    await writeFile(file, "film");
    const scope = videoProjectScope(
      entry === "composition.timeline" ? root : file
    );
    expect(await f.reopen({ root, entry, scope })).toBe(f.window);
    expect(f.open).toHaveBeenCalledExactlyOnceWith(
      f.window,
      { path: file },
      expect.any(Function),
      "film"
    );
    expect(f.loadURL).toHaveBeenCalledExactlyOnceWith(
      videoWorkspaceUrl("fresh", id)
    );
  }
);

it.each(["scope", "link", "replaced", "workspace", "withdrawn"])(
  "refuses a film with a stale %s instead of opening a regular workspace",
  async (reason) => {
    const f = fixture();
    const entry = "Film.nothing";
    const file = path.join(root, entry);
    const scope = videoProjectScope(reason === "scope" ? root : file);
    if (reason === "link") {
      await writeFile(file + ".new", "other");
      await symlink(file + ".new", file);
    } else await writeFile(file, "film");
    f.open.mockImplementationOnce(async () => {
      if (reason === "replaced") {
        await rename(file, file + ".old");
        await writeFile(file, "other");
      }
      if (reason === "withdrawn") f.current.mockReturnValue(false);
      const workspace = reason === "workspace" ? "123456789abcdef1" : id;
      return {
        kind: "opened",
        destination: {
          kind: "film",
          href: videoWorkspaceUrl("fresh", workspace),
        },
      };
    });
    expect(await f.reopen({ root, entry, scope })).toBeUndefined();
    expect(f.open).toHaveBeenCalledTimes(
      reason === "scope" || reason === "link" ? 0 : 1
    );
    expect(f.loadURL).not.toHaveBeenCalled();
    expect(f.destroy).toHaveBeenCalledOnce();
  }
);
