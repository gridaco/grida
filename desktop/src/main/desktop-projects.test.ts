import type { BrowserWindow } from "electron";
import { ProtectedRoots } from "@grida/daemon/server";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopProjects } from "./desktop-projects";
import { ProjectHistory } from "./project-history";
import { RecentTarget } from "./recent-target";
import type { VideoEditorHost } from "./video-editor-host";

type Workspaces = ConstructorParameters<typeof DesktopProjects>[1];

const window = {} as BrowserWindow;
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
    async () => root,
    check,
    film
  );
  return { projects, history, workspaces, film, ready: () => ready?.() };
}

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
