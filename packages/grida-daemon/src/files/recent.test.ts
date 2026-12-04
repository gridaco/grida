import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecentStore } from "./recent";

describe("RecentStore", () => {
  let root: string;
  let file: string;
  const prior = [
    { path: "/original.svg", pinned: false, opened_at: 2 },
    { path: "/retired.svg", pinned: false, opened_at: 1 },
  ];

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "grida-recent-"));
    file = path.join(root, "recent.json");
    await fs.writeFile(file, JSON.stringify(prior), { mode: 0o600 });
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("serializes initial reads and overlapping changes to the retained list", async () => {
    const store = new RecentStore(root);
    const original = store.list();
    const pin = store.pin("/original.svg", true);
    const open = store.touch("/new.svg");
    const forget = store.forget("/retired.svg");
    const updated = store.list();
    await expect(original).resolves.toEqual(prior);
    await Promise.all([pin, open, forget]);
    const committed = [
      { path: "/new.svg", pinned: false, opened_at: expect.any(Number) },
      { ...prior[0], pinned: true },
    ];
    await expect(updated).resolves.toEqual(committed);
    await expect(new RecentStore(root).list()).resolves.toEqual(committed);
  });

  it("preserves the last saved list after a failed write and allows retry", async () => {
    const store = new RecentStore(root);
    await expect(store.list()).resolves.toEqual(prior);
    const retained = path.join(root, "prior.json");
    await fs.rename(file, retained);
    await fs.mkdir(file);
    await expect(store.pin("/original.svg", true)).rejects.toMatchObject({
      syscall: "rename",
    });
    await expect(store.list()).resolves.toEqual(prior);
    await fs.rmdir(file);
    await fs.rename(retained, file);
    await store.pin("/original.svg", true);
    await expect(new RecentStore(root).list()).resolves.toEqual([
      { ...prior[0], pinned: true },
      prior[1],
    ]);
  });

  it("imports a legacy snapshot once and leaves the legacy file untouched", async () => {
    const directory = path.join(root, "browser");
    const current = path.join(directory, "recent.json");
    const original = await fs.readFile(file, "utf8");
    const open = () => new RecentStore(directory, { legacyDirectory: root });
    const store = open();

    await expect(store.list()).resolves.toEqual(prior);
    await expect(fs.readFile(current, "utf8")).resolves.toBe(original);
    await store.forget(prior[0]!.path);
    await store.forget(prior[1]!.path);
    await expect(fs.readFile(current, "utf8")).resolves.toBe("[]");
    await expect(fs.readFile(file, "utf8")).resolves.toBe(original);
    await expect(open().list()).resolves.toEqual([]);
  });

  it.skipIf(!process.geteuid)(
    "ignores a legacy file that does not satisfy private storage checks",
    async () => {
      const directory = path.join(root, "browser");
      const current = path.join(directory, "recent.json");
      const open = () =>
        new RecentStore(directory, {
          privateFile: true,
          legacyDirectory: root,
        });
      await fs.chmod(file, 0o644);
      await expect(open().list()).resolves.toEqual([]);
      await expect(fs.stat(current)).rejects.toMatchObject({ code: "ENOENT" });

      await fs.chmod(file, 0o600);
      await expect(open().list()).resolves.toEqual(prior);
      await expect(fs.readFile(current, "utf8")).resolves.toBe(
        JSON.stringify(prior)
      );
      await expect(open().list()).resolves.toEqual(prior);
    }
  );

  it("forgets only the unchanged entry observed from the same store", async () => {
    const store = new RecentStore(root);
    const [original, retired] = await store.observe();
    expect(original).toEqual(prior[0]);
    await expect(new RecentStore(root).forgetObserved(retired!)).resolves.toBe(
      false
    );
    await expect(store.forgetObserved({ ...retired! })).resolves.toBe(false);

    const pin = store.pin(original!.path, true);
    await expect(store.forgetObserved(original!)).resolves.toBe(false);
    await pin;
    await expect(store.forgetObserved(retired!)).resolves.toBe(true);
    await expect(store.forgetObserved(retired!)).resolves.toBe(false);
    await expect(new RecentStore(root).list()).resolves.toEqual([
      { ...prior[0], pinned: true },
    ]);
  });

  it("preserves a fresh touch even when it publishes the same timestamp", async () => {
    const store = new RecentStore(root);
    const [original] = await store.observe();
    const clock = vi.spyOn(Date, "now").mockReturnValue(original!.opened_at);
    try {
      const touch = store.touch(original!.path);
      await expect(store.forgetObserved(original!)).resolves.toBe(false);
      await touch;
      await expect(store.list()).resolves.toEqual(prior);
    } finally {
      clock.mockRestore();
    }
  });

  it("updates recency from a current observation without reviving a removed entry", async () => {
    const store = new RecentStore(root);
    const [original] = await store.observe();
    const parent = { device: "1", inode: "4", birthTimeNs: "23" };
    await expect(
      store.touchObserved(original!, undefined, { parentIdentity: parent })
    ).resolves.toBe(true);
    await expect(store.touchObserved(original!)).resolves.toBe(false);
    const [current] = await store.observe();
    expect(current?.parent_identity).toEqual(parent);

    const forget = store.forgetObserved(current!);
    await expect(store.touchObserved(current!)).resolves.toBe(false);
    await expect(forget).resolves.toBe(true);
    await expect(new RecentStore(root).list()).resolves.toEqual([prior[1]]);
  });

  it("keeps the observation current if conditional removal could not persist", async () => {
    const store = new RecentStore(root);
    const [original] = await store.observe();
    const retained = path.join(root, "prior.json");
    await fs.rename(file, retained);
    await fs.mkdir(file);
    await expect(store.forgetObserved(original!)).rejects.toMatchObject({
      syscall: "rename",
    });
    await expect(store.list()).resolves.toEqual(prior);

    await fs.rmdir(file);
    await fs.rename(retained, file);
    await expect(store.forgetObserved(original!)).resolves.toBe(true);
    await expect(new RecentStore(root).list()).resolves.toEqual([prior[1]]);
  });

  it("does not migrate a removed or republished alias", async () => {
    const store = new RecentStore(root);
    const [alias] = await store.observe();
    const forget = store.forgetObserved(alias!);
    const reopen = store.touch(alias!.path);
    await expect(
      store.relocateObserved(alias!, "/canonical.svg")
    ).resolves.toBe(false);
    await expect(forget).resolves.toBe(true);
    await reopen;
    await expect(new RecentStore(root).list()).resolves.toMatchObject(
      prior.map(({ path, pinned }) => ({ path, pinned }))
    );
  });

  it("preserves the canonical entry's recency and metadata while merging the alias pin", async () => {
    const store = new RecentStore(root);
    const aliasPath = prior[0]!.path;
    const canonicalPath = prior[1]!.path;
    const canonicalParent = { device: "1", inode: "4", birthTimeNs: "23" };
    await store.pin(aliasPath, true);
    await store.touch(canonicalPath, "1/5/56", {
      parentIdentity: canonicalParent,
    });
    const [canonical, alias] = await store.observe();

    await expect(
      store.relocateObserved(alias!, canonicalPath, "2/6/12", {})
    ).resolves.toBe(true);
    await expect(new RecentStore(root).observe()).resolves.toEqual([
      { ...canonical, pinned: true },
    ]);
  });

  it("records a new canonical path with the alias pin and fresh destination identities", async () => {
    const store = new RecentStore(root);
    const aliasPath = prior[0]!.path;
    const aliasParent = { device: "1", inode: "4", birthTimeNs: "23" };
    const canonicalTarget = { device: "2", inode: "6", birthTimeNs: "12" };
    await store.pin(aliasPath, true);
    await store.touch(aliasPath, "1/5/56", {
      parentIdentity: aliasParent,
      workspaceSelection: "file",
    });
    const [alias] = await store.observe();

    await expect(
      store.relocateObserved(alias!, "/canonical.svg", "2/6/12", {
        targetIdentity: canonicalTarget,
      })
    ).resolves.toBe(true);
    await expect(new RecentStore(root).observe()).resolves.toEqual([
      {
        path: "/canonical.svg",
        pinned: true,
        opened_at: expect.any(Number),
        workspace_identity: "2/6/12",
        workspace_selection: "file",
        target_identity: canonicalTarget,
      },
      prior[1],
    ]);
  });

  it("persists native reference metadata without returning it in the public list", async () => {
    const store = new RecentStore(root);
    const filename = prior[0]!.path;
    const parent = { device: "1", inode: "4", birthTimeNs: "23" };
    const target = { device: "1", inode: "5", birthTimeNs: "56" };
    await store.touch(filename, "1/5/56", {
      parentIdentity: parent,
      targetIdentity: target,
      workspaceSelection: "folder",
    });
    await store.touch(filename);
    const reopened = new RecentStore(root);
    const expected = {
      path: filename,
      pinned: false,
      opened_at: expect.any(Number),
    };
    await expect(reopened.observe()).resolves.toEqual([
      {
        ...expected,
        workspace_identity: "1/5/56",
        workspace_selection: "folder",
        parent_identity: parent,
        target_identity: target,
      },
      prior[1],
    ]);
    await expect(reopened.list()).resolves.toEqual([expected, prior[1]]);

    await reopened.touch(filename, undefined, { parentIdentity: parent });
    await expect(reopened.observe()).resolves.toEqual([
      {
        ...expected,
        workspace_identity: "1/5/56",
        workspace_selection: "folder",
        parent_identity: parent,
      },
      prior[1],
    ]);
    await reopened.touch(filename, undefined, {});
    await expect(new RecentStore(root).observe()).resolves.toEqual([
      {
        ...expected,
        workspace_identity: "1/5/56",
        workspace_selection: "folder",
      },
      prior[1],
    ]);

    await reopened.touch(filename, undefined, { clearWorkspaceIdentity: true });
    await expect(new RecentStore(root).observe()).resolves.toEqual([
      { ...expected, workspace_selection: "folder" },
      prior[1],
    ]);
  });

  it("does not treat a malformed native receipt as a path-only entry", async () => {
    await fs.writeFile(
      file,
      JSON.stringify([
        { ...prior[0], workspace_identity: 42 },
        { ...prior[0], target_identity: { device: "1", inode: "4" } },
        { ...prior[0], workspace_selection: "unknown" },
        prior[1],
      ])
    );
    await expect(new RecentStore(root).observe()).resolves.toEqual([prior[1]]);
  });

  it.skipIf(!process.geteuid)(
    "refuses linked files in a private profile",
    async () => {
      const retained = path.join(root, "prior.json");
      await fs.rename(file, retained);
      const open = () => new RecentStore(root, { privateFile: true });
      await fs.symlink(retained, file);
      await expect(open().list()).rejects.toMatchObject({ code: "ELOOP" });
      await fs.unlink(file);
      await fs.link(retained, file);
      await expect(open().touch("/new.svg")).rejects.toThrow(
        "recent_file_unavailable"
      );
      expect(JSON.parse(await fs.readFile(retained, "utf8"))).toEqual(prior);
      await fs.unlink(file);
      await fs.rename(retained, file);
      await expect(open().list()).resolves.toEqual(prior);
    }
  );
});
