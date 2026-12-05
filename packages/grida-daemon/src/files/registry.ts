/**
 * GRIDA-SEC-004 / GRIDA-SEC-014 — daemon-side file path registry.
 *
 * The agent host owns the path↔docId mapping. The client never sees an
 * absolute path; it talks to the agent host by `docId` only. This is what
 * makes the bridge's file surface honest: a compromised client
 * cannot ask the agent host to read `/etc/passwd` because it has no way
 * to express that — it has only opaque UUIDs handed out by the
 * register step, which is itself driven from a host-owned file-open
 * capability.
 *
 * Same path opened twice → same docId. We use a normalized-path
 * reverse map for the admitted file identity so reopening a live document
 * focuses its window. An explicit selection of a replacement at the same
 * path gets a new id; a previously open buffer keeps its original grant.
 *
 * The registry is purely in-memory and per-launch — the client is
 * already responsible for its own document state, and any "user
 * recently opened these" persistence lives in `recent.ts`. The
 * registry having no persistence is intentional: a stale docId would
 * be worse than asking the user to reopen the file.
 *
 * No `dirty` field here — the client (the local editor) is the
 * authority on whether the document has unsaved changes. The agent host
 * just owns paths and atomic I/O.
 */

import crypto from "node:crypto";
import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import { ProtectedRoots } from "../protected-roots";
import type { FileRegistrationIdentity } from "../protocol/resources";
import {
  directoryIdentity,
  sameDirectoryIdentity,
  type WorkspaceDirectoryIdentity,
} from "../workspaces/directory-identity";

export type RegistryEntry = Readonly<{
  path: string;
  parent: WorkspaceDirectoryIdentity;
  /** Null is reserved for an explicitly admitted new target before its first write. */
  version: BigIntStats | null;
}>;

export class FileRegistry {
  private readonly protectedRoots: ProtectedRoots;
  private readonly byId = new Map<string, RegistryEntry>();
  private readonly byPath = new Map<string, Set<string>>();
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(
    protectedRoots: readonly string[] = [],
    private readonly options: Readonly<{ refuseHardlinks?: boolean }> = {}
  ) {
    this.protectedRoots = new ProtectedRoots(protectedRoots);
  }

  /** Register a Main selection, or admit an absent target for a host create. */
  registerPath(
    filePath: string,
    {
      requireExisting = false,
      expected,
    }: { requireExisting?: boolean; expected?: FileRegistrationIdentity } = {}
  ): string {
    const absolute = path.resolve(filePath);
    if (this.denied(absolute)) throw new Error("file-overlaps-protected-root");
    let selected = absolute;
    try {
      selected = fs.realpathSync.native(absolute);
    } catch (error) {
      if (!isMissing(error)) throw new FileRegistry.Error("file-unavailable");
    }
    const parentPath = this.canonicalParent(selected);
    const filename = path.join(parentPath, path.basename(selected));
    const parent = this.parentIdentity(parentPath);
    const version = this.observe({ path: filename, parent, version: null });
    if ((requireExisting || expected) && !version)
      throw new FileRegistry.Error("file-missing");
    if (
      expected &&
      (!version ||
        !sameDirectoryIdentity(directoryIdentity(version), expected.identity) ||
        !sameDirectoryIdentity(parent, expected.parentIdentity))
    )
      throw new FileRegistry.Error("file-changed");

    const ids = this.byPath.get(filename) ?? new Set<string>();
    for (const id of ids) {
      const previous = this.byId.get(id);
      if (
        previous &&
        sameDirectoryIdentity(previous.parent, parent) &&
        (version && previous.version
          ? FileRegistry.sameFile(version, previous.version)
          : version === previous.version)
      )
        return id;
    }

    // An atomic save can install a new inode before it advances the current
    // window's receipt. Wait for that owner to settle before admitting a change.
    if (this.pending.has(filename))
      throw new FileRegistry.Error("file-unavailable");

    const docId = crypto.randomUUID();
    this.byId.set(docId, { path: filename, parent, version });
    ids.add(docId);
    this.byPath.set(filename, ids);
    return docId;
  }

  getEntry(docId: string): RegistryEntry | undefined {
    const entry = this.byId.get(docId);
    if (!entry) return undefined;
    try {
      if (this.denied(entry.path)) return undefined;
    } catch {
      return undefined;
    }
    return entry;
  }

  /** Revalidate path authority and its parent before inspecting the selected name. */
  observe(entry: RegistryEntry): BigIntStats | null {
    try {
      const parent = path.dirname(entry.path);
      if (this.denied(entry.path))
        throw new FileRegistry.Error("file-unavailable");
      if (
        this.canonicalParent(entry.path) !== parent ||
        !sameDirectoryIdentity(this.parentIdentity(parent), entry.parent)
      )
        throw new FileRegistry.Error("file-changed");
      const current = fs.lstatSync(entry.path, { bigint: true });
      if (!current.isFile()) throw new FileRegistry.Error("file-invalid");
      return current;
    } catch (error) {
      if (isMissing(error)) return null;
      if (error instanceof FileRegistry.Error) throw error;
      throw new FileRegistry.Error("file-unavailable");
    }
  }

  /** Keep read and write receipts for the same name in operation order. */
  async serialize<T>(filename: string, run: () => Promise<T>): Promise<T> {
    const result = (this.pending.get(filename) ?? Promise.resolve()).then(run);
    const settled = result.then(
      () => undefined,
      () => undefined
    );
    this.pending.set(filename, settled);
    try {
      return await result;
    } finally {
      if (this.pending.get(filename) === settled) this.pending.delete(filename);
    }
  }

  remember(docId: string, entry: RegistryEntry, version: BigIntStats): boolean {
    if (this.getEntry(docId) !== entry) return false;
    this.byId.set(docId, { ...entry, version });
    return true;
  }

  removeEntry(docId: string): void {
    const entry = this.byId.get(docId);
    if (!entry) return;
    this.byId.delete(docId);
    const ids = this.byPath.get(entry.path);
    if (ids?.delete(docId) && ids.size === 0) this.byPath.delete(entry.path);
  }

  private canonicalParent(filename: string): string {
    try {
      return fs.realpathSync.native(path.dirname(filename));
    } catch {
      throw new FileRegistry.Error("file-unavailable");
    }
  }

  private parentIdentity(parent: string): WorkspaceDirectoryIdentity {
    try {
      const stat = fs.lstatSync(parent, { bigint: true });
      if (!stat.isDirectory()) throw new FileRegistry.Error("file-unavailable");
      return directoryIdentity(stat);
    } catch {
      throw new FileRegistry.Error("file-unavailable");
    }
  }

  private denied(filePath: string): boolean {
    if (this.protectedRoots.overlaps(filePath)) return true;
    if (!this.options.refuseHardlinks) return false;
    try {
      const current = fs.statSync(filePath);
      return current.isFile() && current.nlink > 1;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }
}

export namespace FileRegistry {
  const messages = {
    "file-missing":
      "The selected document is no longer at its original location.",
    "file-invalid": "The selected item is not a regular file.",
    "file-changed": "The document changed on disk. Your edits are still open.",
    "file-unavailable": "The selected document is unavailable.",
    "save-unverified":
      "The save could not be verified. Your edits are still open.",
  };

  export class Error extends globalThis.Error {
    constructor(readonly code: keyof typeof messages) {
      super(messages[code]);
    }
  }

  export function sameFile(a: BigIntStats, b: BigIntStats): boolean {
    return (
      a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs
    );
  }

  export function sameVersion(a: BigIntStats, b: BigIntStats): boolean {
    return (
      sameFile(a, b) &&
      a.size === b.size &&
      a.mtimeNs === b.mtimeNs &&
      a.ctimeNs === b.ctimeNs
    );
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}
