import type { BrowserWindow } from "electron";
import { ProtectedRoots } from "@grida/daemon/server";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopProjects } from "./desktop-projects";
import type { DesktopRegistry } from "./desktop-registry";
import { ProjectHistory } from "./project-history";
import { RecentTarget } from "./recent-target";
import type { VideoEditorHost } from "./video-editor-host";

type Workspaces = ConstructorParameters<typeof DesktopProjects>[1];

const window = { webContents: { mainFrame: {} } } as BrowserWindow;
const check = () => {};
const workspace = (root: string) => ({
  id: "work",
  root,
  name: path.basename(root),
  opened_at: 0,
  pinned: false,
});
let scratch: string;
let profile: string;
let root: string;

beforeEach(async () => {
  scratch = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "desktop-projects-"))
  );
  profile = path.join(scratch, "profile");
  root = path.join(scratch, "Project");
  await fs.mkdir(root);
});

afterEach(async () => {
  await fs.rm(scratch, { recursive: true, force: true });
});

function fixture(protectedPaths: string[] = []) {
  const pick = vi.fn<ConstructorParameters<typeof DesktopProjects>[3]>(
    async () => root
  );
  const registry = {
    list: vi.fn<DesktopRegistry["list"]>(),
    install: vi.fn<DesktopRegistry["install"]>(),
  };
  const history = new ProjectHistory(profile, async () => []);
  const workspaces = {
    openSelected: vi.fn<Workspaces["openSelected"]>(async (root) =>
      workspace(root)
    ),
    reopen: vi.fn<Workspaces["reopen"]>(async (root) => workspace(root)),
  };
  let ready: (() => Promise<void>) | undefined;
  const film = {
    supports: vi.fn<VideoEditorHost["supports"]>(async (target) =>
      target.directory
        ? (
            await fs
              .stat(path.join(target.path, "composition.timeline"))
              .catch(() => null)
          )?.isFile() === true
        : [".timeline", ".nothing"].includes(path.extname(target.path))
    ),
    prepare: vi.fn<VideoEditorHost["prepare"]>(async (target) =>
      path.basename(target.path) === "composition.timeline"
        ? await RecentTarget.select(path.dirname(target.path))
        : { kind: "available", target }
    ),
    create: vi.fn<VideoEditorHost["create"]>(async () => undefined),
    open: vi.fn<VideoEditorHost["open"]>((_window, _target, _scope, record) => {
      ready = record;
      return "/desktop/workspace?video=1";
    }),
  };
  const projects = new DesktopProjects(
    history,
    workspaces,
    new ProtectedRoots(protectedPaths),
    pick,
    check,
    film,
    registry
  );
  return {
    projects,
    history,
    workspaces,
    film,
    pick,
    registry,
    ready: () => ready?.(),
  };
}

const gallery = {
  id: "sample",
  name: "Sample",
  bytes: 2468,
  description: "A short film",
  thumbnailUrl: `https://examples.grida.co/assets/${"b".repeat(64)}/thumbnail.webp`,
  previewUrl: `https://examples.grida.co/assets/${"c".repeat(64)}/preview.mp4`,
  videoUrl: `https://examples.grida.co/assets/${"d".repeat(64)}/film.mp4`,
  durationSeconds: 3.5,
  width: 1280,
  height: 720,
  fps: 24,
};
const example = { ...gallery, sha256: "a".repeat(64) };

it("lets a new Videos visit list examples while the aborted helper exits", async () => {
  const { projects, registry } = fixture();
  const previous = new AbortController();
  const old = Promise.withResolvers<(typeof example)[]>();
  const current = Promise.withResolvers<(typeof example)[]>();
  registry.list
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(current.promise);

  const first = projects.listExamples(window, previous.signal, check);
  previous.abort();
  const next = projects.listExamples(
    window,
    new AbortController().signal,
    check
  );
  expect(registry.list).toHaveBeenCalledTimes(2);
  old.reject(new Error("helper stopped"));
  await expect(first).rejects.toThrow("Video examples are unavailable.");

  // The previous helper's cleanup must not admit a second active request.
  await expect(
    projects.listExamples(window, new AbortController().signal, check)
  ).rejects.toThrow("Video examples are unavailable.");
  expect(registry.list).toHaveBeenCalledTimes(2);
  current.resolve([example]);
  await expect(next).resolves.toEqual([gallery]);
});

it("keeps the displayed ZIP pin when an aborted listing returns late", async () => {
  const { projects, registry } = fixture();
  const previous = new AbortController();
  const old = Promise.withResolvers<(typeof example)[]>();
  registry.list
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce([example]);
  const first = projects.listExamples(window, previous.signal, check);
  previous.abort();
  const { signal } = new AbortController();
  await expect(projects.listExamples(window, signal, check)).resolves.toEqual([
    gallery,
  ]);

  old.resolve([{ ...example, sha256: "b".repeat(64) }]);
  await expect(first).rejects.toThrow("Video examples are unavailable.");
  registry.install.mockResolvedValueOnce({ kind: "cancelled" });
  await projects.select(window, { example: example.id, signal }, check, "film");
  expect(registry.install.mock.calls[0][0]).toEqual(example);
});

it.each([null, "composition.timeline", "film/composition.timeline"])(
  "opens the installed example at %s with the displayed release and records only when ready",
  async (entrypoint) => {
    const { projects, registry, workspaces, film, pick, ready } = fixture();
    const destination = path.join(scratch, "Example");
    const project = path.dirname(
      path.join(destination, entrypoint ?? "composition.timeline")
    );
    const { signal } = new AbortController();
    pick.mockResolvedValue(destination);
    registry.list.mockResolvedValue([example]);
    registry.install.mockImplementation(async () => {
      await fs.mkdir(project, { recursive: true });
      await fs.writeFile(path.join(project, "composition.timeline"), "");
      return { kind: "installed", entrypoint };
    });
    await expect(
      projects.listExamples(window, signal, check)
    ).resolves.toStrictEqual([gallery]);
    await expect(
      projects.select(window, { example: example.id, signal }, check, "film")
    ).resolves.toEqual({
      kind: "opened",
      destination: { kind: "film", href: "/desktop/workspace?video=1" },
    });
    expect(registry.install).toHaveBeenCalledExactlyOnceWith(
      example,
      destination,
      expect.objectContaining({
        device: expect.any(String),
        inode: expect.any(String),
      }),
      signal
    );
    expect(film.create).not.toHaveBeenCalled();
    expect(workspaces.openSelected).toHaveBeenCalledExactlyOnceWith(
      project,
      expect.any(Object)
    );
    expect(workspaces.reopen).not.toHaveBeenCalled();
    expect(await projects.list()).toEqual([]);
    await ready();
    expect(await projects.list()).toMatchObject([
      { path: project, kind: "film" },
    ]);
  }
);

it("requires a selection listed for this frame and a permitted native destination", async () => {
  const { projects, registry, pick } = fixture([profile]);
  const { signal } = new AbortController();
  registry.list.mockResolvedValue([example]);
  const select = (owner = window, id = example.id) =>
    projects.select(owner, { example: id, signal }, check, "film");
  expect((await select()).kind).toBe("unavailable");
  await projects.listExamples(window, signal, check);
  expect(
    (await select({ webContents: { mainFrame: {} } } as BrowserWindow)).kind
  ).toBe("unavailable");
  expect((await select(window, "unlisted")).kind).toBe("unavailable");
  expect(pick).not.toHaveBeenCalled();
  pick.mockResolvedValueOnce(undefined);
  expect(await select()).toEqual({ kind: "cancelled" });
  await fs.mkdir(profile);
  const alias = path.join(scratch, "shortcut");
  await fs.symlink(profile, alias, "junction");
  pick.mockResolvedValueOnce(path.join(alias, "denied"));
  expect((await select()).kind).toBe("unavailable");
  expect(registry.install).not.toHaveBeenCalled();
});

it("never opens a failed, redirected, or cancelled example or runs the blank initializer", async () => {
  const { projects, registry, pick, film, workspaces } = fixture();
  const controller = new AbortController();
  const { signal } = controller;
  registry.list.mockResolvedValue([example]);
  await projects.listExamples(window, signal, check);
  const select = () =>
    projects.select(
      window,
      { example: example.id, signal },
      () => signal.throwIfAborted(),
      "film"
    );
  registry.install.mockResolvedValueOnce({ kind: "destination-exists" });
  expect(await select()).toEqual({
    kind: "invalid",
    reason: "destination-exists",
  });
  registry.install.mockRejectedValueOnce(new Error("private failure"));
  expect(await select()).toEqual({
    kind: "unavailable",
    reason: "example-unavailable",
  });
  registry.install.mockResolvedValueOnce({
    kind: "installed",
    entrypoint: "../Project/composition.timeline",
  });
  expect((await select()).kind).toBe("unavailable");
  registry.install.mockImplementationOnce(async () => {
    controller.abort();
    return { kind: "installed", entrypoint: null };
  });
  expect(await select()).toEqual({ kind: "cancelled" });
  expect(pick).toHaveBeenCalledWith(window, { example: example.id });
  expect(film.create).not.toHaveBeenCalled();
  expect(film.open).not.toHaveBeenCalled();
  expect(workspaces.openSelected).not.toHaveBeenCalled();
  expect(await projects.list()).toEqual([]);
});

it("uses the same editor selection for a picked location and a remembered ID", async () => {
  const { projects, workspaces } = fixture();
  await fs.writeFile(path.join(root, ".canvas.json"), "{}");
  const opened = await projects.open(window, { path: root }, check);
  expect(opened).toMatchObject({
    kind: "opened",
    destination: { kind: "canvas" },
  });
  const [recent] = await projects.list();
  expect(recent).toMatchObject({ path: root, kind: "canvas" });
  expect(await projects.open(window, { recentId: recent.id }, check)).toEqual(
    opened
  );
  expect(workspaces.openSelected).toHaveBeenCalledTimes(1);
  expect(workspaces.reopen).toHaveBeenCalledWith(root);
});

it("remembers a trusted workspace selection without presenting an editor and re-detects its kind on reopen", async () => {
  const { projects, film, workspaces } = fixture();
  const timeline = path.join(root, "composition.timeline");
  await fs.writeFile(timeline, "");
  await projects.rememberWorkspace(workspace(root));
  const [recent] = await projects.list();
  expect(recent).toMatchObject({ path: root, kind: "film" });
  expect(film.open).not.toHaveBeenCalled();
  await fs.unlink(timeline);
  await expect(
    projects.open(window, { recentId: recent.id }, check)
  ).resolves.toMatchObject({
    kind: "opened",
    destination: { kind: "workspace" },
  });
  expect(workspaces.reopen).toHaveBeenCalledWith(root);
  expect((await projects.list())[0].kind).toBe("workspace");
});

it("reopens a project replaced before the open without registering a workspace", async () => {
  const { projects, history, workspaces, film, ready } = fixture();
  await fs.writeFile(path.join(root, "composition.timeline"), "");
  await history.record(root, "film");
  const [recent] = await projects.list();
  await fs.rename(root, root + "-old");
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, "composition.timeline"), "");
  const recording = vi.spyOn(history, "record");
  workspaces.reopen.mockRejectedValueOnce(
    new Error("workspace_not_registered")
  );
  await expect(
    projects.open(window, { recentId: recent.id }, check)
  ).resolves.toMatchObject({
    kind: "opened",
    destination: { kind: "film" },
  });
  expect(film.open).toHaveBeenCalledWith(
    window,
    expect.objectContaining({ path: root }),
    expect.objectContaining({ error: expect.any(String) }),
    expect.any(Function)
  );
  expect(workspaces.openSelected).not.toHaveBeenCalled();
  expect(recording).not.toHaveBeenCalled();
  await ready();
  expect(recording).toHaveBeenCalledExactlyOnceWith(root, "film", recent);
});

it("opens a selected timeline in its editor without registering the containing folder", async () => {
  const timeline = path.join(root, "composition.timeline");
  await fs.writeFile(timeline, "");
  const { projects, workspaces, film, ready } = fixture();
  await expect(
    projects.open(window, { path: timeline }, check)
  ).resolves.toMatchObject({
    kind: "opened",
    destination: { kind: "film" },
  });
  expect(workspaces.openSelected).not.toHaveBeenCalled();
  expect(workspaces.reopen).toHaveBeenCalledWith(root);
  expect(film.open).toHaveBeenCalledWith(
    window,
    expect.objectContaining({ path: root }),
    { workspace: workspace(root) },
    expect.any(Function)
  );
  expect(await projects.list()).toEqual([]);
  await ready();
  expect(await projects.list()).toMatchObject([{ path: root, kind: "film" }]);
});

it("rejects a replacement during the open before presenting it or recording history", async () => {
  await fs.writeFile(path.join(root, "composition.timeline"), "");
  const { projects, workspaces, film } = fixture();
  workspaces.openSelected.mockImplementationOnce(async () => {
    await fs.rename(root, `${root}-old`);
    await fs.mkdir(root);
    return workspace(root);
  });
  await expect(projects.open(window, { path: root }, check)).resolves.toEqual({
    kind: "replaced",
    name: "Project",
  });
  expect(film.open).not.toHaveBeenCalled();
  expect(await projects.list()).toEqual([]);
});

it("checks protected roots before probing or starting the editor", async () => {
  const { projects, workspaces, film } = fixture([root]);
  await expect(
    projects.open(window, { path: root }, check)
  ).resolves.toMatchObject({ kind: "unavailable" });
  expect(film.supports).not.toHaveBeenCalled();
  expect(workspaces.openSelected).not.toHaveBeenCalled();
});
