import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RecentStore } from "@grida/daemon/server";
import { afterEach, beforeEach, expect, it } from "vitest";
import { NativeWorkspaceCatalog } from "./native-workspace-catalog";
import { WorkspaceLifecycle } from "./workspace-lifecycle";

let scratch: string;
let root: string;
let history: string;
let catalog: NativeWorkspaceCatalog;
let lifecycle: WorkspaceLifecycle;
const recents = () => new RecentStore(history, { privateFile: true });

beforeEach(async () => {
  scratch = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "workspace-open-"))
  );
  const browser = path.join(scratch, "profile", "browser");
  root = path.join(scratch, "project");
  history = path.join(browser, "projects");
  for (const directory of [history, root])
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  catalog = new NativeWorkspaceCatalog({
    browserData: browser,
    projectsRoot: path.join(scratch, "default"),
    protectedPaths: [],
  });
  lifecycle = new WorkspaceLifecycle(catalog);
});
afterEach(async () => {
  await fs.rm(scratch, { recursive: true, force: true });
});

it.each([undefined, "film"] as const)(
  "recovers a path-only recent once and reuses the same workspace (kind %s)",
  async (kind) => {
    if (kind === "film")
      await fs.writeFile(path.join(root, "composition.timeline"), "");
    await recents().touch(root);
    const open = () => lifecycle.openRecent(root, recents());
    const workspace = await open();
    expect(workspace.root).toBe(root);
    expect(workspace.kind).toBe(kind);
    const stored = await catalog.find(workspace.id);
    expect(stored?.root).toBe(root);
    expect(stored?.kind).toBe(kind);
    expect((await lifecycle.reopen(root)).id).toBe(workspace.id);
    await recents().touch(root);
    expect((await open()).id).toBe(workspace.id);
    await catalog.forget(workspace.id);
    await expect(open()).rejects.toThrow("workspace_not_registered");
  }
);

it("requires a registered parent for a file and refuses unremembered or replaced recent directories", async () => {
  await expect(lifecycle.reopen(root)).rejects.toThrow(
    "workspace_not_registered"
  );
  await expect(lifecycle.openRecent(root, recents())).rejects.toThrow(
    "workspace_not_recent"
  );
  const workspace = await lifecycle.openSelected(root, recents());
  expect((await lifecycle.reopen(root)).id).toBe(workspace.id);
  await fs.rename(root, root + "-original");
  await fs.mkdir(root);
  await expect(lifecycle.openRecent(root, recents())).rejects.toThrow(
    "workspace_directory_changed"
  );
});

it("keeps an existing native registration when a legacy recent points at a replaced directory", async () => {
  const workspace = await lifecycle.openSelected(root);
  await recents().touch(root);
  const original = root + "-original";
  await fs.rename(root, original);
  await fs.mkdir(root);
  await expect(lifecycle.openRecent(root, recents())).rejects.toThrow(
    "workspace_not_registered"
  );
  expect(await catalog.find(workspace.id)).toBeNull();
  await fs.rename(root, root + "-replacement");
  await fs.rename(original, root);
  await expect(lifecycle.reopen(root)).resolves.toMatchObject({
    id: workspace.id,
  });
});
