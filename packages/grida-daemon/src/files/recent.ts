/**
 * GRIDA-SEC-004 — persistent recent-files list.
 *
 * Lives at `${userData}/recent.json` (the path is supplied by the host
 * adapter; the package never computes host-specific profile paths).
 * Stored as a most-recent-first array capped at `MAX_ENTRIES`. The public
 * list returns:
 *
 *   - `path`     — remembered absolute fs path. Open goes through separate
 *                  native or daemon admission.
 *   - `pinned`   — true → never evicted by the cap. Pin survives
 *                  across launches.
 *   - `opened_at` — last-opened wall-clock ms; used for ordering.
 *
 * Native observers can also read the stored reference identities and use
 * an observation to update or forget that exact version of a recent entry.
 *
 * Persistence model: read on startup (lazy — first call triggers
 * load), every mutation re-serializes the whole array to disk via
 * the same atomic write pattern as `io.ts`. Cheap because the file
 * is small (50 entries × small JSON objects).
 *
 * The owning store serializes reads and mutations through atomic
 * publication. Hosts sharing a data directory must share one store owner.
 */

import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { RecentEntry } from "../protocol/resources";
import { atomicWrite } from "../storage/atomic-write";
import type { WorkspaceDirectoryIdentity } from "../workspaces/directory-identity";

type WorkspaceSelection = "folder" | "file";

type StoredRecentEntry = Readonly<RecentEntry> & {
  /** Directory identity captured when this project was bound to a workspace. */
  readonly workspace_identity?: string;
  /** Whether the host selected a directory or the file it contains. */
  readonly workspace_selection?: WorkspaceSelection;
  readonly parent_identity?: WorkspaceDirectoryIdentity;
  readonly target_identity?: WorkspaceDirectoryIdentity;
};

type RecentReference = Readonly<{
  parentIdentity?: WorkspaceDirectoryIdentity;
  targetIdentity?: WorkspaceDirectoryIdentity;
  workspaceSelection?: WorkspaceSelection;
  clearWorkspaceIdentity?: true;
}>;

declare const observedEntry: unique symbol;
type RecentObservation = StoredRecentEntry & {
  readonly [observedEntry]: never;
};

const MAX_ENTRIES = 50;
const FILE_NAME = "recent.json";
const MAX_RECENT_FILE_BYTES = 2 * 1024 * 1024;
const IDENTITY_PART = /^-?\d{1,24}$/;

export class RecentStore {
  private entries: StoredRecentEntry[] = [];
  private readonly observations = new WeakMap<
    RecentObservation,
    StoredRecentEntry
  >();
  private loaded = false;
  private tail = Promise.resolve();
  private readonly file_path: string;

  constructor(
    userDataPath: string,
    private readonly options: {
      privateFile?: true;
      legacyDirectory?: string;
    } = {}
  ) {
    this.file_path = path.join(userDataPath, FILE_NAME);
  }

  /**
   * Lazy-load on first access so a agent host that never gets a recent
   * call doesn't pay the disk hit. Corrupt files silently reset to
   * an empty list — a recent-files list is not load-bearing, and
   * forcing the user to manually edit JSON to fix it would be
   * hostile.
   */
  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    const raw = await this.read(this.file_path).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (raw !== null) {
      this.entries = parseEntries(raw) ?? [];
    } else if (this.options.legacyDirectory) {
      const legacyFile = path.join(this.options.legacyDirectory, FILE_NAME);
      const legacy = await this.read(legacyFile, true).catch(() => null);
      const entries = legacy === null ? null : parseEntries(legacy);
      if (entries) await this.persist(entries);
    }
    this.loaded = true;
  }

  private async read(filename: string, legacy = false): Promise<string> {
    if (!this.options.privateFile && !legacy)
      return fs.readFile(filename, "utf8");
    if (legacy && !(await fs.lstat(filename)).isFile())
      throw new Error("recent_file_unavailable");
    const file = await fs.open(
      filename,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const stat = await file.stat();
      const uid = process.geteuid?.();
      if (
        !stat.isFile() ||
        (uid !== undefined && stat.uid !== uid) ||
        (this.options.privateFile &&
          (uid === undefined ||
            stat.nlink !== 1 ||
            (stat.mode & 0o7777) !== 0o600)) ||
        stat.size > MAX_RECENT_FILE_BYTES
      ) {
        throw new Error("recent_file_unavailable");
      }
      const bytes = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await file.read(bytes);
      if (bytesRead !== stat.size) throw new Error("recent_file_unavailable");
      return bytes.toString("utf8", 0, bytesRead);
    } finally {
      await file.close();
    }
  }

  private async persist(entries: StoredRecentEntry[]): Promise<void> {
    await atomicWrite(this.file_path, JSON.stringify(entries));
    this.entries = entries;
  }

  private serialize<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      await this.ensureLoaded();
      return operation();
    });
    this.tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  /** Most-recent first. Pinned entries are NOT special-ordered here —
   * the client can group them visually if it wants. */
  list(): Promise<RecentEntry[]> {
    return this.serialize(() =>
      this.entries.map(({ path, pinned, opened_at }) => ({
        path,
        pinned,
        opened_at,
      }))
    );
  }

  /** Native-only observations bind conditional removal to the exact stored entry. */
  observe(): Promise<readonly RecentObservation[]> {
    return this.serialize(() =>
      this.entries.map((entry) => {
        const observation = Object.freeze({ ...entry }) as RecentObservation;
        this.observations.set(observation, entry);
        return observation;
      })
    );
  }

  /**
   * Move (or insert) `filePath` to position 0 with the current
   * timestamp. Preserves the `pinned` flag if the entry already
   * existed. Trims to `MAX_ENTRIES`, evicting un-pinned entries
   * first (pinned items are guaranteed to survive). A supplied reference
   * replaces both filesystem identities. An omitted reference keeps them.
   */
  async touch(
    filePath: string,
    workspaceIdentity?: string,
    reference?: RecentReference
  ): Promise<void> {
    await this.touchEntry(filePath, workspaceIdentity, reference);
  }

  /** Updates recency only if the observed entry is still current. */
  touchObserved(
    observation: RecentObservation,
    workspaceIdentity?: string,
    reference?: RecentReference
  ): Promise<boolean> {
    return this.touchEntry(
      observation.path,
      workspaceIdentity,
      reference,
      observation
    );
  }

  private async touchEntry(
    filePath: string,
    workspaceIdentity?: string,
    reference?: RecentReference,
    observation?: RecentObservation
  ): Promise<boolean> {
    const metadata = captureReference(reference);
    const clearWorkspaceIdentity = reference?.clearWorkspaceIdentity === true;
    return this.serialize(async () => {
      const previous = this.entries.find((entry) => entry.path === filePath);
      if (
        observation &&
        (!previous || this.observations.get(observation) !== previous)
      )
        return false;
      const workspace_identity =
        workspaceIdentity ??
        (clearWorkspaceIdentity ? undefined : previous?.workspace_identity);
      const workspace_selection =
        metadata.workspace_selection ?? previous?.workspace_selection;
      const parent_identity = reference
        ? metadata.parent_identity
        : previous?.parent_identity;
      const target_identity = reference
        ? metadata.target_identity
        : previous?.target_identity;
      await this.persist(
        this.trim([
          {
            path: filePath,
            pinned: previous?.pinned ?? false,
            opened_at: Date.now(),
            ...(workspace_identity !== undefined && { workspace_identity }),
            ...(workspace_selection && { workspace_selection }),
            ...(parent_identity && { parent_identity }),
            ...(target_identity && { target_identity }),
          },
          ...this.entries.filter((entry) => entry.path !== filePath),
        ])
      );
      return true;
    });
  }

  pin(filePath: string, pinned: boolean): Promise<void> {
    return this.serialize(() => {
      const index = this.entries.findIndex((entry) => entry.path === filePath);
      if (index < 0 || this.entries[index]!.pinned === pinned) return;
      const next = this.entries.slice();
      next[index] = { ...next[index]!, pinned };
      return this.persist(next);
    });
  }

  forget(filePath: string): Promise<void> {
    return this.serialize(() => {
      const next = this.entries.filter((entry) => entry.path !== filePath);
      if (next.length !== this.entries.length) return this.persist(next);
    });
  }

  /** Returns true only after the observed entry has been removed from disk. */
  forgetObserved(observation: RecentObservation): Promise<boolean> {
    return this.serialize(async () => {
      const entry = this.observations.get(observation);
      if (!entry || !this.entries.includes(entry)) return false;
      await this.persist(
        this.entries.filter((candidate) => candidate !== entry)
      );
      return true;
    });
  }

  /** Moves an unchanged alias to its resolved path in one committed mutation. */
  async relocateObserved(
    observation: RecentObservation,
    targetPath: string,
    workspaceIdentity?: string,
    reference?: RecentReference
  ): Promise<boolean> {
    const metadata = captureReference(reference);
    return this.serialize(async () => {
      const source = this.observations.get(observation);
      if (
        !source ||
        source.path === targetPath ||
        !this.entries.includes(source)
      )
        return false;

      const next = this.entries.filter((entry) => entry !== source);
      const destination = next.findIndex((entry) => entry.path === targetPath);
      if (destination === -1) {
        const workspace_selection =
          metadata.workspace_selection ?? source.workspace_selection;
        next.unshift({
          path: targetPath,
          pinned: source.pinned,
          opened_at: Date.now(),
          ...(workspaceIdentity !== undefined && {
            workspace_identity: workspaceIdentity,
          }),
          ...metadata,
          ...(workspace_selection && { workspace_selection }),
        });
      } else if (source.pinned && !next[destination]!.pinned) {
        next[destination] = { ...next[destination]!, pinned: true };
      }
      await this.persist(next);
      return true;
    });
  }

  /**
   * Cap to `MAX_ENTRIES`. Eviction policy: keep all pinned entries;
   * among un-pinned, keep the most-recently-opened. (Array is
   * already most-recent-first thanks to `touch` semantics.)
   */
  private trim(entries: StoredRecentEntry[]): StoredRecentEntry[] {
    if (entries.length <= MAX_ENTRIES) return entries;
    const pinned = entries.filter((entry) => entry.pinned);
    const unpinned = entries.filter((entry) => !entry.pinned);
    const room = Math.max(0, MAX_ENTRIES - pinned.length);
    const keptUnpinned = unpinned.slice(0, room);
    // Re-order: stable insertion order is "MRU within each group",
    // but visually we want one mixed list. We restore the original
    // most-recent-first by sorting on openedAt.
    return [...pinned, ...keptUnpinned].sort(
      (a, b) => b.opened_at - a.opened_at
    );
  }
}

function parseEntries(raw: string): StoredRecentEntry[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed))
      return parsed.map(parseStoredEntry).filter((entry) => entry !== null);
  } catch {
    // An invalid snapshot has no usable list.
  }
  return null;
}

function captureReference(
  reference: RecentReference | undefined
): Pick<
  StoredRecentEntry,
  "parent_identity" | "target_identity" | "workspace_selection"
> {
  const parent_identity = parseIdentity(reference?.parentIdentity);
  const target_identity = parseIdentity(reference?.targetIdentity);
  const workspace_selection = reference?.workspaceSelection;
  if (
    (reference?.parentIdentity !== undefined && !parent_identity) ||
    (reference?.targetIdentity !== undefined && !target_identity)
  )
    throw new Error("recent_reference_identity_invalid");
  if (
    workspace_selection !== undefined &&
    !isWorkspaceSelection(workspace_selection)
  )
    throw new Error("recent_workspace_selection_invalid");
  return {
    ...(parent_identity && { parent_identity }),
    ...(target_identity && { target_identity }),
    ...(workspace_selection && { workspace_selection }),
  };
}

function parseStoredEntry(value: unknown): StoredRecentEntry | null {
  if (!value || typeof value !== "object") return null;
  const {
    path,
    pinned,
    opened_at,
    workspace_identity,
    workspace_selection,
    parent_identity,
    target_identity,
  } = value as Record<string, unknown>;
  if (
    typeof path !== "string" ||
    typeof pinned !== "boolean" ||
    typeof opened_at !== "number" ||
    (workspace_identity !== undefined &&
      typeof workspace_identity !== "string") ||
    (workspace_selection !== undefined &&
      !isWorkspaceSelection(workspace_selection))
  )
    return null;
  const parent = parseIdentity(parent_identity);
  const target = parseIdentity(target_identity);
  if (
    (parent_identity !== undefined && !parent) ||
    (target_identity !== undefined && !target)
  )
    return null;
  return {
    path,
    pinned,
    opened_at,
    ...(workspace_identity !== undefined && { workspace_identity }),
    ...(workspace_selection && { workspace_selection }),
    ...(parent && { parent_identity: parent }),
    ...(target && { target_identity: target }),
  };
}

function isWorkspaceSelection(value: unknown): value is WorkspaceSelection {
  return value === "folder" || value === "file";
}

function parseIdentity(value: unknown): WorkspaceDirectoryIdentity | undefined {
  if (!value || typeof value !== "object") return;
  const { device, inode, birthTimeNs } = value as Record<string, unknown>;
  if (
    typeof device !== "string" ||
    !IDENTITY_PART.test(device) ||
    typeof inode !== "string" ||
    !IDENTITY_PART.test(inode) ||
    typeof birthTimeNs !== "string" ||
    !IDENTITY_PART.test(birthTimeNs)
  )
    return;
  return Object.freeze({ device, inode, birthTimeNs });
}
