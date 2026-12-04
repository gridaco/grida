// GRIDA-SEC-004 — workspace admission captures the selected directory inode.
import type { Stats } from "node:fs";

// `birthTimeNs` keeps its persisted key and ns scale; number-precision Stats approximate it from birthtimeMs, so comparisons use the millisecond prefix to admit legacy bigint registrations.
export type WorkspaceDirectoryIdentity = Readonly<{
  device: string;
  inode: string;
  birthTimeNs: string;
}>;

export function directoryIdentity(stat: Stats): WorkspaceDirectoryIdentity {
  return {
    device: stat.dev.toString(),
    inode: stat.ino.toString(),
    birthTimeNs: Math.round(stat.birthtimeMs * 1e6).toString(),
  };
}

export function sameDirectoryIdentity(
  first: WorkspaceDirectoryIdentity,
  second: WorkspaceDirectoryIdentity
): boolean {
  return (
    first.device === second.device &&
    first.inode === second.inode &&
    first.birthTimeNs.slice(0, 13) === second.birthTimeNs.slice(0, 13)
  );
}
