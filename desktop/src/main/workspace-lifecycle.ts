// GRIDA-SEC-004 — Main distinguishes an explicit project open from a raw renderer path.
import type { Workspace } from "@grida/daemon";
import type {
  RecentStore,
  WorkspaceDirectoryIdentity,
} from "@grida/daemon/server";
import { RecentTarget } from "./recent-target";

type Observation = Awaited<ReturnType<RecentStore["observe"]>>[number];

type Catalog = {
  list(): Promise<Workspace[]>;
  openSelected(
    root: string,
    identity?: WorkspaceDirectoryIdentity
  ): Promise<Workspace>;
  reopen(
    root: string,
    recoveryIdentity?: WorkspaceDirectoryIdentity,
    expectedIdentity?: WorkspaceDirectoryIdentity
  ): Promise<Workspace>;
};

export class WorkspaceLifecycle {
  constructor(private readonly catalog: Catalog) {}

  list(): Promise<Workspace[]> {
    return this.catalog.list();
  }

  openSelected(
    root: string,
    identity?: WorkspaceDirectoryIdentity
  ): Promise<Workspace> {
    return this.catalog.openSelected(root, identity);
  }

  reopen(root: string): Promise<Workspace> {
    return this.catalog.reopen(root);
  }

  // A recent from a folder selection can retry registration until it binds a
  // workspace. Older path-only folders predate the selection receipt.
  reopenRecent(target: RecentTarget.Target, observed: Observation) {
    if (!target.directory || observed.path !== target.path)
      throw new Error("workspace_not_recent");
    const identity = RecentTarget.identityKey(target.identity);
    if (
      (observed.workspace_identity !== undefined &&
        observed.workspace_identity !== identity) ||
      (observed.target_identity &&
        RecentTarget.identityKey(observed.target_identity) !== identity)
    )
      throw new Error("workspace_directory_changed");
    const legacy =
      observed.workspace_selection === undefined && !observed.target_identity;
    const canRecover =
      observed.workspace_identity === undefined &&
      (observed.workspace_selection === "folder" || legacy);
    return this.catalog.reopen(
      target.path,
      canRecover ? target.identity : undefined,
      target.identity
    );
  }
}
