import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RecentStore } from "@grida/daemon/server";
import { afterEach, beforeEach, expect, it } from "vitest";
import { NativeWorkspaceCatalog } from "./native-workspace-catalog";
import { RecentTarget } from "./recent-target";
import { WorkspaceLifecycle } from "./workspace-lifecycle";

let scratch: string;
let root: string;
let recents: RecentStore;
let catalog: NativeWorkspaceCatalog;
let lifecycle: WorkspaceLifecycle;
const hasPrivateCatalog = typeof process.geteuid === "function";

async function openRecent() {
  const [observation] = await recents.observe();
  if (!observation) throw new Error("workspace_not_recent");
  const result = await RecentTarget.reopen(recents, observation, () => {});
  if (result.kind !== "available") throw new Error(result.kind);
  const workspace = await lifecycle.reopenRecent(result.target, observation);
  return { ...result, workspace };
}

beforeEach(async ({ skip }) => {
  skip(
    !hasPrivateCatalog,
    "Native workspace catalogs require POSIX file ownership"
  );
  scratch = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "workspace-open-"))
  );
  const browser = path.join(scratch, "profile", "browser");
  root = path.join(scratch, "project");
  const history = path.join(browser, "projects");
  recents = new RecentStore(history, { privateFile: true });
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
  if (hasPrivateCatalog) await fs.rm(scratch, { recursive: true, force: true });
});

it.each([undefined, "film"] as const)(
  "recovers a path-only recent once and reuses the same workspace (kind %s)",
  async (kind) => {
    if (kind === "film")
      await fs.writeFile(path.join(root, "composition.timeline"), "");
    await recents.touch(root);
    const [beforeOpen] = await recents.observe();
    const { target, workspace } = await openRecent();
    expect(workspace.root).toBe(root);
    expect(workspace.kind).toBe(kind);
    const stored = await catalog.find(workspace.id);
    expect(stored?.root).toBe(root);
    expect(stored?.kind).toBe(kind);
    expect((await lifecycle.reopen(root)).id).toBe(workspace.id);
    // The workspace can be admitted before an editor opens successfully.
    expect((await recents.observe())[0]?.opened_at).toBe(beforeOpen.opened_at);
    expect((await recents.observe())[0]?.workspace_identity).toBeUndefined();
    await RecentTarget.record(recents, target, {
      workspaceIdentity: RecentTarget.identityKey(target.identity),
      followTargetIdentity: true,
    });
    expect((await openRecent()).workspace.id).toBe(workspace.id);
    await catalog.forget(workspace.id);
    await expect(openRecent()).rejects.toThrow("workspace_not_registered");
  }
);

it("retries an unbound folder selection and honors a subsequent workspace forget", async () => {
  const selected = await RecentTarget.select(root);
  if (selected.kind !== "available") throw new Error(selected.kind);
  const { identity } = selected.target;
  await recents.touch(root, undefined, {
    targetIdentity: identity,
    workspaceSelection: "folder",
  });
  await expect(lifecycle.reopen(root)).rejects.toThrow(
    "workspace_not_registered"
  );

  const { workspace } = await openRecent();
  expect(workspace.root).toBe(root);
  await recents.touch(root, RecentTarget.identityKey(identity), {
    targetIdentity: identity,
  });
  await catalog.forget(workspace.id);
  await expect(openRecent()).rejects.toThrow("workspace_not_registered");
  expect(await catalog.find(workspace.id)).toBeNull();
});

it.each(["file", undefined] as const)(
  "requires registration when a target identity has no folder selection (source %s)",
  async (workspaceSelection) => {
    const selected = await RecentTarget.select(root);
    if (selected.kind !== "available") throw new Error(selected.kind);
    await recents.touch(root, undefined, {
      targetIdentity: selected.target.identity,
      workspaceSelection,
    });
    await expect(openRecent()).rejects.toThrow("workspace_not_registered");

    const workspace = await lifecycle.openSelected(root);
    expect((await openRecent()).workspace.id).toBe(workspace.id);
  }
);

it("requires a registered parent for a file and refuses unremembered or replaced recent directories", async () => {
  await expect(lifecycle.reopen(root)).rejects.toThrow(
    "workspace_not_registered"
  );
  await expect(openRecent()).rejects.toThrow("workspace_not_recent");
  const selected = await RecentTarget.select(root);
  if (selected.kind !== "available") throw new Error(selected.kind);
  const workspace = await lifecycle.openSelected(
    root,
    selected.target.identity
  );
  await RecentTarget.record(recents, selected.target, {
    workspaceIdentity: RecentTarget.identityKey(selected.target.identity),
    followTargetIdentity: true,
  });
  expect((await lifecycle.reopen(root)).id).toBe(workspace.id);
  await fs.rename(root, root + "-original");
  await fs.mkdir(root);
  await expect(openRecent()).rejects.toThrow("replaced");
});

it("keeps an existing native registration when a legacy recent points at a replaced directory", async () => {
  const workspace = await lifecycle.openSelected(root);
  await recents.touch(root);
  const original = root + "-original";
  await fs.rename(root, original);
  await fs.mkdir(root);
  await expect(openRecent()).rejects.toThrow("workspace_directory_changed");
  expect(await catalog.find(workspace.id)).toBeNull();
  await fs.rename(root, root + "-replacement");
  await fs.rename(original, root);
  await expect(lifecycle.reopen(root)).resolves.toMatchObject({
    id: workspace.id,
  });
});
