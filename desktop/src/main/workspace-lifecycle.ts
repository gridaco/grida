// GRIDA-SEC-004 — Main distinguishes an explicit project open from a raw renderer path.
import fs from "node:fs/promises";
import type { Workspace } from "@grida/daemon";
import {
  directoryIdentity,
  type RecentStore,
  type WorkspaceDirectoryIdentity,
} from "@grida/daemon/server";

type Catalog = {
  list(): Promise<Workspace[]>;
  openSelected(
    root: string,
    identity?: WorkspaceDirectoryIdentity
  ): Promise<Workspace>;
  reopen(
    root: string,
    recoveryIdentity?: WorkspaceDirectoryIdentity
  ): Promise<Workspace>;
};

async function readDirectoryIdentity(root: string) {
  const stat = await fs.lstat(root, { bigint: true });
  if (!stat.isDirectory() || (await fs.realpath(root)) !== root)
    throw new Error("workspace_directory_changed");
  return directoryIdentity(stat);
}

function identityKey(identity: WorkspaceDirectoryIdentity): string {
  return [identity.device, identity.inode, identity.birthTimeNs].join("/");
}

export class WorkspaceLifecycle {
  constructor(private readonly catalog: Catalog) {}

  list(): Promise<Workspace[]> {
    return this.catalog.list();
  }

  // A picker or OS open supplies the directory. A project index may retain
  // its identity so future opens can detect a replacement at the same path.
  async openSelected(root: string, recents?: RecentStore): Promise<Workspace> {
    if (!recents) return this.catalog.openSelected(root);
    const identity = await readDirectoryIdentity(root);
    const workspace = await this.catalog.openSelected(root, identity);
    return this.remember(root, identity, workspace, recents);
  }

  reopen(root: string): Promise<Workspace> {
    return this.catalog.reopen(root);
  }

  // Only an explicit open of a Main-owned recent directory can import a
  // path-only record. A previously bound record requires current membership.
  async openRecent(root: string, recents: RecentStore): Promise<Workspace> {
    const recent = (await recents.list()).find((entry) => entry.path === root);
    if (!recent) throw new Error("workspace_not_recent");
    const identity = await readDirectoryIdentity(root);
    if (
      recent.workspace_identity !== undefined &&
      recent.workspace_identity !== identityKey(identity)
    )
      throw new Error("workspace_directory_changed");
    const workspace = await this.catalog.reopen(
      root,
      recent.workspace_identity === undefined ? identity : undefined
    );
    return this.remember(root, identity, workspace, recents);
  }

  private async remember(
    root: string,
    identity: WorkspaceDirectoryIdentity,
    workspace: Workspace,
    recents: RecentStore
  ) {
    if (
      workspace.root !== root ||
      identityKey(await readDirectoryIdentity(root)) !== identityKey(identity)
    )
      throw new Error("workspace_directory_changed");
    await recents.touch(root, identityKey(identity));
    return workspace;
  }
}
