import { RecentStore } from "@grida/daemon/server";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RecentTarget } from "./recent-target";

let scratch: string;
let root: string;
let filename: string;
let storeDirectory: string;
let recents: RecentStore;

beforeEach(async () => {
  scratch = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "desktop-recent-target-"))
  );
  root = path.join(scratch, "projects");
  filename = path.join(root, "Frame.svg");
  storeDirectory = path.join(scratch, "history");
  await fs.mkdir(root);
  await fs.writeFile(filename, "<svg/>");
  recents = new RecentStore(storeDirectory);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(scratch, { recursive: true, force: true });
});

async function select() {
  const outcome = await RecentTarget.select(filename);
  if (outcome.kind !== "available") throw new Error(outcome.kind);
  return outcome.target;
}

async function record() {
  await expect(
    RecentTarget.record(recents, await select(), { followTargetIdentity: true })
  ).resolves.toBe(true);
  return (await recents.observe())[0];
}

it.skipIf(process.platform === "win32")(
  "removes a confirmed missing target and persists the removal",
  async ({ skip }) => {
    const home = await fs.stat(os.homedir(), { bigint: true });
    const parent = await fs.stat(root, { bigint: true });
    skip(
      home.dev !== parent.dev,
      "The temporary directory is on another volume"
    );
    const observation = await record();
    await fs.unlink(filename);
    await expect(
      RecentTarget.reopen(recents, observation, () => {})
    ).resolves.toEqual({
      kind: "missing",
      name: "Frame.svg",
      recentRemoved: true,
    });
    await expect(new RecentStore(storeDirectory).list()).resolves.toEqual([]);
  }
);

it("keeps an absent ancestor or a missing path without a prior parent identity", async () => {
  const observed = await record();
  await fs.rename(root, path.join(scratch, "disconnected"));
  await expect(
    RecentTarget.reopen(recents, observed, () => {})
  ).resolves.toEqual({ kind: "unavailable", name: "Frame.svg" });
  await recents.touch(filename, undefined, {});
  const [legacy] = await recents.observe();
  await expect(RecentTarget.reopen(recents, legacy, () => {})).resolves.toEqual(
    { kind: "unavailable", name: "Frame.svg" }
  );
  await expect(recents.list()).resolves.toHaveLength(1);
});

it("reports a missing legacy target without removing its shortcut", async () => {
  await recents.touch(filename);
  const [legacy] = await recents.observe();
  await fs.unlink(filename);
  await expect(RecentTarget.reopen(recents, legacy, () => {})).resolves.toEqual(
    {
      kind: "missing",
      name: "Frame.svg",
    }
  );
  await expect(recents.list()).resolves.toHaveLength(1);
});

it("retains permission failures and rejects a different file at the same path", async () => {
  const observed = await record();
  const access = vi
    .spyOn(fs, "lstat")
    .mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: "EACCES" })
    );
  await expect(
    RecentTarget.reopen(recents, observed, () => {})
  ).resolves.toEqual({ kind: "unavailable", name: "Frame.svg" });
  access.mockRestore();
  await fs.rename(filename, path.join(root, "old.svg"));
  await fs.writeFile(filename, "<svg/>");
  await expect(
    RecentTarget.reopen(recents, observed, () => {})
  ).resolves.toEqual({ kind: "replaced", name: "Frame.svg" });
  await expect(recents.list()).resolves.toHaveLength(1);
});

it.skipIf(process.platform === "win32")(
  "keeps a guarded recent when it was pinned or reopened during stale cleanup",
  async ({ skip }) => {
    const home = await fs.stat(os.homedir(), { bigint: true });
    skip(home.dev !== (await fs.stat(root, { bigint: true })).dev);
    const observation = await record();
    await recents.pin(filename, true);
    const [pinned] = await recents.observe();
    await fs.unlink(filename);
    await expect(
      RecentTarget.reopen(recents, observation, () => {})
    ).resolves.toMatchObject({ kind: "missing", recentRemoved: false });
    await expect(
      RecentTarget.reopen(recents, pinned, () => {})
    ).resolves.toEqual({ kind: "missing", name: "Frame.svg" });
    await expect(recents.list()).resolves.toMatchObject([{ pinned: true }]);
  }
);

it("records a standalone selection only while its initial target remains current", async () => {
  const original = await select();
  await expect(recents.list()).resolves.toEqual([]);
  await fs.rename(filename, path.join(root, "old.svg"));
  await fs.writeFile(filename, "<svg/>");
  await expect(RecentTarget.record(recents, original)).resolves.toBe(false);
  await expect(recents.list()).resolves.toEqual([]);
  await expect(RecentTarget.record(recents, await select())).resolves.toBe(
    true
  );
  const [stored] = await recents.observe();
  expect(stored.path).toBe(filename);
  expect(stored.parent_identity).toBeDefined();
  expect(stored.target_identity).toBeUndefined();
});
