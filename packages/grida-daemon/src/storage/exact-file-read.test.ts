import { describe, expect, it } from "vitest";
import type { FileHandle } from "node:fs/promises";
import { readExactFileBytes } from "./exact-file-read";

function chunkedHandle(bytes: Buffer, chunks: readonly number[]): FileHandle {
  let reads = 0;
  return {
    async read(
      buffer: Buffer,
      offset: number,
      length: number,
      position: number
    ) {
      const chunk = chunks[reads++] ?? length;
      const amount = Math.min(length, chunk, bytes.length - position);
      bytes.copy(buffer, offset, position, position + amount);
      return { bytesRead: amount, buffer };
    },
  } as FileHandle;
}

const changed = () => new Error("changed");

describe("readExactFileBytes", () => {
  it("retries short reads until the validated size is filled", async () => {
    const source = Buffer.from("0123456789");
    await expect(
      readExactFileBytes(
        chunkedHandle(source, [2, 3, 4]),
        source.length,
        changed
      )
    ).resolves.toEqual(source);
  });

  it("rejects a truncated file", async () => {
    await expect(
      readExactFileBytes(chunkedHandle(Buffer.from("abc"), []), 4, changed)
    ).rejects.toThrow("changed");
  });

  it("rejects growth after the validating stat", async () => {
    await expect(
      readExactFileBytes(chunkedHandle(Buffer.from("abcde"), []), 4, changed)
    ).rejects.toThrow("changed");
  });
});
