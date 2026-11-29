// GRIDA-SEC-004 — exact bounded reads from already admitted descriptors.
import type { FileHandle } from "node:fs/promises";

/**
 * Read exactly `expectedSize` bytes from an already validated descriptor.
 *
 * `FileHandle.read()` may legally return a short read. Retrying here keeps
 * every descriptor-pinned reader from open-coding the loop, while the one
 * spare byte exposes growth after the caller's validating `fstat`.
 */
export async function readExactFileBytes(
  handle: FileHandle,
  expectedSize: number,
  changed: () => Error
): Promise<Buffer> {
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) {
    throw new Error("invalid_exact_read_size");
  }
  const bytes = Buffer.alloc(expectedSize + 1);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await handle.read(
      bytes,
      offset,
      bytes.length - offset,
      offset
    );
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  if (offset !== expectedSize) throw changed();
  return bytes.subarray(0, expectedSize);
}
