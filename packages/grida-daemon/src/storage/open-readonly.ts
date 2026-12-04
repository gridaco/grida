// GRIDA-SEC-004 — descriptor pinning with a scriptc-native compatibility lane.
import { constants } from "node:fs";
import { default as fs } from "node:fs/promises";

/**
 * Open a validated read-only descriptor; by default do not follow a final symlink.
 *
 * Node uses the numeric `O_NOFOLLOW` flags. scriptc's current `fs.open`
 * lowering accepts only string flags, so native builds use `"r"` there; the
 * containment and post-open `fstat` checks still run, but native output does
 * not yet retain final-component symlink hardening. `process.versions.v8` is
 * present in Node and absent in scriptc's embedded compatibility surface.
 */
export function openReadonly(
  filename: string,
  options: { nofollow?: boolean; nonblocking?: boolean } = {}
): Promise<fs.FileHandle> {
  const nofollow = options.nofollow ?? true;
  const numeric =
    constants.O_RDONLY |
    (nofollow ? (constants.O_NOFOLLOW ?? 0) : 0) |
    (options.nonblocking ? constants.O_NONBLOCK : 0);
  const flags = process.versions.v8 === undefined ? "r" : numeric;
  return fs.open(filename, flags as string);
}
