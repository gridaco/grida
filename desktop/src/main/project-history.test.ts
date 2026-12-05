import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectHistory } from "./project-history";

type ListWorkspaces = ConstructorParameters<typeof ProjectHistory>[1];

let userData: string;

beforeEach(async () => {
  userData = await fs.mkdtemp(path.join(os.tmpdir(), "grida-project-history-"));
});

afterEach(async () => {
  await fs.rm(userData, { recursive: true, force: true });
});

it("seeds workspace recents once with their order and pins, including offline locations", async () => {
  const workspace = path.join(userData, "workspace");
  const offline = path.join(userData, "offline");
  const listWorkspaces = vi.fn<ListWorkspaces>(async () => [
    { root: workspace, opened_at: 4, pinned: false },
    { root: offline, opened_at: 2, pinned: true },
  ]);
  const open = () => new ProjectHistory(userData, listWorkspaces);
  const history = open();

  const [first, second] = await Promise.all([history.list(), history.list()]);
  expect(first).toEqual(second);
  expect(first).toMatchObject([
    { path: workspace, kind: "workspace", opened_at: 4, pinned: false },
    { path: offline, kind: "workspace", opened_at: 2, pinned: true },
  ]);
  for (const entry of first)
    await expect(history.remove(entry.id)).resolves.toEqual({ removed: true });
  await expect(open().list()).resolves.toEqual([]);
  expect(listWorkspaces).toHaveBeenCalledTimes(1);
});

it("does not restore a removed project when its pending open finishes", async () => {
  const root = path.join(userData, "project");
  const history = new ProjectHistory(userData, async () => []);
  await history.record(root, "film");
  const [recent] = await history.list();
  await history.remove(recent!.id);
  await history.record(root, "film", recent);
  expect(await history.list()).toEqual([]);
});

it("can retry migration after the workspace source is temporarily unavailable", async () => {
  const root = path.join(userData, "available-later");
  const load = vi.fn<ListWorkspaces>();
  load
    .mockRejectedValueOnce(new Error("workspace unavailable"))
    .mockResolvedValue([{ root, opened_at: 1, pinned: false }]);
  const history = new ProjectHistory(userData, load);
  await expect(history.list()).rejects.toThrow("workspace unavailable");
  await expect(history.list()).resolves.toMatchObject([{ path: root }]);
  expect(load).toHaveBeenCalledTimes(2);
});
