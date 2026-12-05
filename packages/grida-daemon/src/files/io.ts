/**
 * GRIDA-SEC-004 — atomic file I/O behind the agent host's `/files/*` routes.
 *
 * Reads return a modification time and record the opened file version.
 * A save checks that version before publishing and only advances it
 * once the file installed by its own atomic write is verified.
 *
 * Writes are atomic — we write to a sibling temp file in the same
 * directory, then `rename` into place. `rename` is atomic on POSIX
 * within the same filesystem, so a reader never sees a half-written
 * file. We do NOT fsync — power-loss durability is sacrificed for
 * write throughput; acceptable for user `.svg`/`.grida` content where
 * the user can re-save. The temp file is mode 0o600 so an orphaned
 * tmp left by a process kill isn't world-readable. Critically, we DO
 * NOT truncate-in-place with `fs.writeFile` on the real path: a crash
 * between the truncate and the final write would leave the user's
 * document permanently empty.
 *
 * UTF-8 is the only supported encoding for V1. Both `.svg` and
 * `.grida` (FlatBuffers-in-JSON wrapper) are text formats. If we ever
 * support a true binary `.grida` archive, this module gets a sibling
 * `readBytes` / `writeBytes` — don't try to overload `content: string`.
 *
 * `watch` is not implemented — the external-watcher SSE wants chokidar
 * and is its own slice of work. The route returns 501 with a clear
 * marker.
 */

import { constants, lstatSync, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import { atomicWrite } from "../storage/atomic-write";
import path from "node:path";
import { FileRegistry, type RegistryEntry } from "./registry";
import { SvgDocumentRead } from "./svg-document";

export namespace filesIo {
  export class DocIdNotFoundError extends Error {
    constructor(public readonly docId: string) {
      super(`docId not registered: ${docId}`);
      this.name = "DocIdNotFoundError";
    }
  }

  export type ReadResult = {
    content: string;
    mtime: number;
    /**
     * Basename — the last segment of the registered path, e.g.
     * `"logo.svg"`. Exposed so the client's title bar can show the
     * honest file name instead of an opaque docId. Display-only — the
     * client still cannot ask for a path; it just learns the name of
     * the one it's already authorized to read.
     */
    filename: string;
    /**
     * Home-tilde-shortened absolute path, e.g.
     * `"~/Documents/Designs/logo.svg"`. The home-prefix strip is
     * deliberate: it gives the user an unambiguous "this is the real
     * file on disk" tooltip without leaking their OS username into
     * logs or error reports the client might emit. On Windows the
     * tilde rewrite doesn't apply and the full path comes through.
     */
    display_path: string;
  };
  export type WriteResult = { mtime: number };

  export async function readFile(
    registry: FileRegistry,
    docId: string
  ): Promise<ReadResult> {
    return registry.serialize(getEntry(registry, docId).path, async () => {
      const entry = getEntry(registry, docId);
      const current = registry.observe(entry);
      if (!current) throw new FileRegistry.Error("file-missing");
      if (!entry.version || !FileRegistry.sameFile(entry.version, current))
        throw new FileRegistry.Error("file-changed");
      const { content, version } = await readText(entry.path, current);
      const observed = registry.observe(entry);
      if (
        !observed ||
        !FileRegistry.sameVersion(version, observed) ||
        !registry.remember(docId, entry, observed)
      )
        throw new FileRegistry.Error("file-changed");
      return {
        content,
        mtime: modificationTime(observed),
        filename: path.basename(entry.path),
        display_path: toDisplayPath(entry.path),
      };
    });
  }

  export async function writeFile(
    registry: FileRegistry,
    docId: string,
    content: string
  ): Promise<WriteResult> {
    return registry.serialize(getEntry(registry, docId).path, async () => {
      const entry = getEntry(registry, docId);
      const check = () => {
        if (getEntry(registry, docId) !== entry)
          throw new FileRegistry.Error("file-changed");
        const current = registry.observe(entry);
        if (entry.version && !current)
          throw new FileRegistry.Error("file-missing");
        if (
          entry.version && current
            ? !FileRegistry.sameVersion(entry.version, current)
            : entry.version !== current
        )
          throw new FileRegistry.Error("file-changed");
      };
      check();

      let staged: BigIntStats | undefined;
      await atomicWrite(entry.path, content, {
        ensure_dir: false,
        before_commit(temporaryPath) {
          staged = lstatSync(temporaryPath, { bigint: true });
          if (!staged.isFile())
            throw new FileRegistry.Error("file-unavailable");
          check();
        },
      });

      let committed: BigIntStats | null;
      try {
        committed = registry.observe(entry);
      } catch {
        throw new FileRegistry.Error("save-unverified");
      }
      // Renaming may change ctime. The installed entry must still be the
      // staged file with the same contents version.
      if (
        !staged ||
        !committed ||
        !FileRegistry.sameFile(staged, committed) ||
        staged.size !== committed.size ||
        staged.mtimeNs !== committed.mtimeNs ||
        !registry.remember(docId, entry, committed)
      )
        throw new FileRegistry.Error("save-unverified");
      return { mtime: modificationTime(committed) };
    });
  }

  function getEntry(registry: FileRegistry, id: string): RegistryEntry {
    const entry = registry.getEntry(id);
    if (!entry) throw new DocIdNotFoundError(id);
    return entry;
  }
}

async function readText(filename: string, expected: BigIntStats) {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(
      filename,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK
    );
  } catch (error) {
    throw new FileRegistry.Error(
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "file-missing"
        : "file-unavailable"
    );
  }
  try {
    const version = await handle.stat({ bigint: true });
    if (!version.isFile() || !FileRegistry.sameVersion(version, expected))
      throw new FileRegistry.Error("file-changed");
    const content = SvgDocumentRead.isPath(filename)
      ? (await SvgDocumentRead.readHandle(handle, filename)).bytes.toString(
          "utf8"
        )
      : await handle.readFile("utf8");
    if (!FileRegistry.sameVersion(version, await handle.stat({ bigint: true })))
      throw new FileRegistry.Error("file-changed");
    return { content, version };
  } finally {
    await handle.close();
  }
}

function modificationTime(stat: BigIntStats): number {
  return (
    Number(stat.mtimeNs / 1_000_000n) + Number(stat.mtimeNs % 1_000_000n) / 1e6
  );
}

/**
 * Project an absolute fs path into a friendly display form.
 *
 * On POSIX, strips the user's home prefix and replaces it with `~/`
 * (matching the convention most local tools use).
 * On Windows, returns the path unchanged — Windows users don't expect
 * `~` to mean their profile dir in chrome.
 *
 * Pure string manipulation — no fs calls, no normalization. The
 * registry has already canonicalized via `realpath` at register time,
 * so the input here is already absolute.
 */
function toDisplayPath(absPath: string): string {
  const home = os.homedir();
  if (!home) return absPath;
  if (absPath === home) return "~";
  // `home + path.sep` so we don't accidentally rewrite `/Users/alice2/...`
  // when the home is `/Users/alice` (prefix match must end on a separator).
  const prefix = home + path.sep;
  if (absPath.startsWith(prefix)) {
    return "~" + path.sep + absPath.slice(prefix.length);
  }
  return absPath;
}
