// GRIDA-SEC-004 — export only retained bytes to a destination chosen in Main.
import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, unlinkSync, type BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath, unlink } from "node:fs/promises";
import path from "node:path";

const STAGED_EXPORT =
  /^\.grida-export-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;

export class RetainedFileExport {
  static isStagedName(name: string): boolean {
    return STAGED_EXPORT.test(name);
  }

  static extension(fileName: string): string | null {
    const extension = path.extname(fileName).toLowerCase();
    return /^\.[a-z0-9]{1,8}$/.test(extension) ? extension : null;
  }

  /** Remove the second name left by an interrupted publication in a private directory. */
  static async finishInterruptedPublication(
    destination: string,
    published: BigIntStats,
    requireCurrent: () => void
  ): Promise<BigIntStats> {
    if (published.nlink !== 2n) return published;
    const directory = path.dirname(destination);
    const entries = await opendir(directory);
    for await (const entry of entries) {
      if (!entry.isFile() || !this.isStagedName(entry.name)) continue;
      const staged = path.join(directory, entry.name);
      const stage = lstatSync(staged, { bigint: true, throwIfNoEntry: false });
      if (!stage?.isFile() || !sameFile(published, stage)) continue;
      requireCurrent();
      const current = lstatSync(destination, { bigint: true });
      if (
        sameFile(published, current) &&
        current.birthtimeNs === published.birthtimeNs &&
        current.nlink === 2n
      ) {
        try {
          unlinkSync(staged);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      break;
    }
    requireCurrent();
    const current = lstatSync(destination, { bigint: true });
    if (
      !sameFile(published, current) ||
      current.birthtimeNs !== published.birthtimeNs
    )
      throw new Error("retained_file_destination_changed");
    return current;
  }

  static async publish(
    destination: string,
    extension: string,
    bytes: Uint8Array,
    requireCurrent: () => void
  ): Promise<void> {
    const name = path.basename(destination);
    if (
      !path.isAbsolute(destination) ||
      this.extension(name) !== extension ||
      /[<>:"/\\|?*]/.test(name)
    )
      throw new Error("retained_file_destination_invalid");

    const directory = await realpath(path.dirname(destination));
    const identity = await lstat(directory, { bigint: true });
    if (!identity.isDirectory())
      throw new Error("retained_file_destination_invalid");
    const staged = path.join(directory, `.grida-export-${randomUUID()}.tmp`);
    requireCurrent();
    const file = await open(staged, "wx", 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
      const [currentDirectory, currentFile, openedFile] = await Promise.all([
        lstat(directory, { bigint: true }),
        lstat(staged, { bigint: true }),
        file.stat({ bigint: true }),
      ]);
      if (
        !currentDirectory.isDirectory() ||
        !sameFile(identity, currentDirectory) ||
        !currentFile.isFile() ||
        !sameFile(openedFile, currentFile)
      )
        throw new Error("retained_file_destination_changed");

      // No renderer navigation can interleave with the final scope check.
      requireCurrent();
      linkSync(staged, path.join(directory, name));
    } finally {
      // Remove only the name we staged, even if a destination changed mid-save.
      try {
        const [currentFile, openedFile] = await Promise.all([
          lstat(staged, { bigint: true }),
          file.stat({ bigint: true }),
        ]);
        if (sameFile(openedFile, currentFile)) await unlink(staged);
      } catch {
        // The publication result is already known. Cleanup is best effort.
      } finally {
        await file.close().catch(() => undefined);
      }
    }
  }
}

function sameFile(first: BigIntStats, second: BigIntStats): boolean {
  return first.dev === second.dev && first.ino === second.ino;
}
