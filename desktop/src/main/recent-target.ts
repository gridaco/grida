// GRIDA-SEC-004 — A remembered path is a reference. Only its owner grants access.
import {
  directoryIdentity,
  type RecentStore,
  type WorkspaceDirectoryIdentity,
} from "@grida/daemon/server";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LocalOpenFailure } from "../bridge/local-open";

type Observation = Awaited<ReturnType<RecentStore["observe"]>>[number];

export namespace RecentTarget {
  export type Target = Readonly<{
    path: string;
    directory: boolean;
    identity: WorkspaceDirectoryIdentity;
    parentIdentity?: WorkspaceDirectoryIdentity;
  }>;

  export type Result = { kind: "available"; target: Target } | LocalOpenFailure;

  export function name(filename: string): string {
    return path
      .basename(filename)
      .replace(/\p{Cc}/gu, "")
      .slice(0, 256);
  }

  function same(
    left: WorkspaceDirectoryIdentity | undefined,
    right: WorkspaceDirectoryIdentity | undefined
  ): boolean {
    return (
      !!left &&
      !!right &&
      left.device === right.device &&
      left.inode === right.inode &&
      left.birthTimeNs === right.birthTimeNs
    );
  }

  async function parentIdentity(filename: string) {
    const parent = path.dirname(filename);
    const stat = await fs.lstat(parent, { bigint: true });
    if (stat.isDirectory() && (await fs.realpath(parent)) === parent)
      return directoryIdentity(stat);
  }

  /** Read the current object at a canonical location without following a new alias. */
  export async function read(filename: string): Promise<Result> {
    const label = name(filename);
    try {
      const stat = await fs.lstat(filename, { bigint: true });
      if ((await fs.realpath(filename)) !== filename || stat.isSymbolicLink())
        return { kind: "replaced", name: label };
      if (!stat.isDirectory() && !stat.isFile())
        return { kind: "invalid", name: label };
      return {
        kind: "available",
        target: {
          path: filename,
          directory: stat.isDirectory(),
          identity: directoryIdentity(stat),
          parentIdentity: await parentIdentity(filename).catch(() => undefined),
        },
      };
    } catch (error) {
      return {
        kind: missing(error) ? "missing" : "unavailable",
        name: label,
      };
    }
  }

  function missing(error: unknown): boolean {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  }

  export async function select(filename: string): Promise<Result> {
    try {
      return await read(await fs.realpath(filename));
    } catch (error) {
      return {
        kind: missing(error) ? "missing" : "unavailable",
        name: name(filename),
      };
    }
  }

  // ENOENT alone says nothing about an absent mount or a replaced ancestor.
  // Only prune under the observed parent on the home volume. The macOS
  // File Provider and iCloud roots can expose an incomplete local namespace.
  async function confirmedMissing(entry: Observation): Promise<boolean> {
    if (!entry.parent_identity || process.platform === "win32") return false;
    try {
      const home = await fs.realpath(os.homedir());
      const homeStat = await fs.stat(home, { bigint: true });
      if (entry.parent_identity.device !== String(homeStat.dev)) return false;
      if (process.platform === "darwin") {
        const relative = path.relative(home, entry.path);
        for (const provider of ["CloudStorage", "Mobile Documents"]) {
          const folder = path.join("Library", provider);
          if (relative === folder || relative.startsWith(folder + path.sep))
            return false;
        }
      }
      if (!same(await parentIdentity(entry.path), entry.parent_identity))
        return false;
      try {
        await fs.lstat(entry.path);
        return false;
      } catch (error) {
        return (
          missing(error) &&
          same(await parentIdentity(entry.path), entry.parent_identity)
        );
      }
    } catch {
      return false;
    }
  }

  export async function reopen(
    recents: RecentStore,
    entry: Observation,
    requireCurrent: () => void
  ): Promise<Result> {
    const result = await read(entry.path);
    requireCurrent();
    if (result.kind === "available") {
      if (
        entry.parent_identity &&
        !same(entry.parent_identity, result.target.parentIdentity)
      )
        return { kind: "replaced", name: name(entry.path) };
      return result;
    }
    if (result.kind !== "missing") return result;

    if (!entry.parent_identity) {
      const parent = await parentIdentity(entry.path).catch(() => undefined);
      requireCurrent();
      return parent ? result : { kind: "unavailable", name: result.name };
    }
    const confirmed = await confirmedMissing(entry);
    requireCurrent();
    if (!confirmed) return { kind: "unavailable", name: result.name };
    if (entry.pinned) return result;
    try {
      return { ...result, recentRemoved: await recents.forgetObserved(entry) };
    } catch (error) {
      console.warn("[grida] Couldn't remove the missing recent item.", error);
      return result;
    }
  }

  /** OS handoff is a fresh selection when the target is present. A missing
   * handoff can reconcile an existing recent without minting file authority. */
  export async function openPath(
    recents: RecentStore,
    filename: string,
    requireCurrent: () => void
  ): Promise<Result> {
    const result = await select(filename);
    requireCurrent();
    if (result.kind !== "missing") return result;
    const absolute = path.resolve(filename);
    const entry = (await recents.observe()).find(
      ({ path }) => path === absolute
    );
    return entry ? await reopen(recents, entry, requireCurrent) : result;
  }

  function matches(
    target: Target,
    current: Target,
    requireTargetIdentity: boolean
  ): boolean {
    return (
      current.path === target.path &&
      current.directory === target.directory &&
      (requireTargetIdentity
        ? same(target.identity, current.identity)
        : same(target.parentIdentity, current.parentIdentity)) &&
      (!target.parentIdentity ||
        same(target.parentIdentity, current.parentIdentity))
    );
  }

  export async function recheck(
    target: Target,
    requireTargetIdentity = true
  ): Promise<Result> {
    const result = await read(target.path);
    if (
      result.kind === "available" &&
      !matches(target, result.target, requireTargetIdentity)
    )
      return { kind: "replaced", name: name(target.path) };
    return result;
  }

  export async function verify(
    target: Target,
    requireTargetIdentity = true
  ): Promise<boolean> {
    return (await recheck(target, requireTargetIdentity)).kind === "available";
  }

  export async function record(
    recents: RecentStore,
    target: Target
  ): Promise<boolean> {
    if (!(await verify(target))) return false;
    await recents.touch(target.path, {
      parentIdentity: target.parentIdentity,
    });
    return true;
  }
}
