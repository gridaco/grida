// GRIDA-SEC-004 — Only inline bytes become previews. Never dereference a
// path or URL from an agent. Scope every lookup to one retained conversation.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TranscriptActivity } from "../../../editor/lib/agent-chat/transcript-activity";
import type { TurnEvent } from "./acp-turn-events";

type History = { messages: TranscriptActivity.Record[] };
type Image = Extract<TranscriptActivity.Item, { kind: "image" }>;
const maxBytes = 6 * 1024 * 1024;
const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const codexSession = new RegExp(`^${uuid}$`);
const codexOutput = new RegExp(`^exec-${uuid}\\.png$`);
function dimensions(bytes: Buffer, mime: string) {
  const fits = (w: number, h: number) =>
    w > 0 && h > 0 && w <= 8192 && h <= 8192 && w * h <= 16777216;
  if (mime === "image/png")
    return (
      bytes.length >= 33 &&
      bytes.subarray(0, 16).toString("hex") ===
        "89504e470d0a1a0a0000000d49484452" &&
      fits(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
    );
  if (bytes[0] !== 255 || bytes[1] !== 216) return false;
  for (let i = 2; i + 9 < bytes.length && bytes[i] === 255; ) {
    if ([192, 193, 194].includes(bytes[i + 1]))
      return fits(bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5));
    if (bytes[i + 1] === 218) return false;
    i += 2 + bytes.readUInt16BE(i + 2);
  }
  return false;
}
const hash = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");

function digests(chats: History[]) {
  const found = new Map<string, string>();
  for (const c of chats)
    for (const m of c.messages)
      for (const { item } of m.timeline ?? [])
        if (item.kind === "image" && item.digest && item.mime)
          found.set(item.digest, item.mime);
  return found;
}
/** Both pending inputs and agent previews live beside the private catalog.
 * The caller must verify the content against the owning record. */
export function readPrivateImage(path: string, limit: number) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      info.size > limit
    )
      throw Error("Invalid image");
    const bytes = Buffer.alloc(info.size);
    if (readSync(fd, bytes) !== bytes.length) throw Error("Invalid image");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export namespace AcpTranscriptImages {
  /** Older chats retained the image but dropped its external path. Match
   * only those bytes in this session's fixed output directory. A partial
   * scan could miss a duplicate, so discard all matches on error or overflow. */
  export async function recoverCodexReferences(
    peer: string,
    retained: ReadonlySet<string>,
    home = homedir()
  ): Promise<Map<string, string>> {
    const uid = process.getuid?.();
    if (uid === undefined || !retained.size || !codexSession.test(peer))
      return new Map();
    const matches = new Map<string, string>();
    const seen = new Set<string>();
    try {
      const root = join(home, ".codex");
      const outputs = join(root, "generated_images");
      const directory = join(outputs, peer);
      for (const parent of [home, root, outputs, directory]) {
        const info = await lstat(parent);
        if (!info.isDirectory() || info.uid !== uid || info.mode & 0o022)
          return new Map();
      }
      if ((await realpath(directory)) !== directory) return new Map();
      let entries = 32;
      let budget = 32 * 1024 * 1024;
      for await (const entry of await opendir(directory)) {
        if (--entries < 0) return new Map();
        if (!entry.isFile() || !codexOutput.test(entry.name)) continue;
        const path = join(directory, entry.name);
        const file = await open(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        );
        try {
          const info = await file.stat();
          if (
            !info.isFile() ||
            info.uid !== uid ||
            info.nlink !== 1 ||
            info.mode & 0o022 ||
            info.size < 33 ||
            info.size > maxBytes
          )
            continue;
          budget -= info.size;
          if (budget < 0 || (await realpath(path)) !== path) return new Map();
          const current = await lstat(path);
          if (info.dev !== current.dev || info.ino !== current.ino)
            return new Map();
          const bytes = Buffer.alloc(info.size);
          if (
            (await file.read(bytes)).bytesRead !== info.size ||
            (await file.stat()).ctimeMs !== info.ctimeMs
          )
            return new Map();
          if (!dimensions(bytes, "image/png")) continue;
          const digest = hash(bytes);
          if (!retained.has(digest)) continue;
          if (seen.has(digest)) matches.delete(digest);
          else matches.set(digest, hash(path));
          seen.add(digest);
        } finally {
          await file.close();
        }
      }
    } catch {
      return new Map();
    }
    return matches;
  }

  export function read(file: string, chat: History, id: string) {
    const mime = digests([chat]).get(id);
    if (!mime || !/^[a-f0-9]{64}$/.test(id)) throw Error("Unknown image");
    const bytes = readPrivateImage(file + "." + id, maxBytes);
    if (hash(bytes) !== id || !dimensions(bytes, mime))
      throw Error("Invalid image");
    return bytes;
  }
  export function retain(
    file: string,
    chats: History[],
    { item, mime, data, pathDigest }: Extract<TurnEvent, { type: "picture" }>
  ): Image {
    if (
      (mime !== "image/png" && mime !== "image/jpeg") ||
      data.length > (maxBytes * 4) / 3 ||
      !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)
    )
      return item;
    const bytes = Buffer.from(data, "base64");
    if (!dimensions(bytes, mime)) return item;
    const digest = hash(bytes);
    const prior = digests(chats);
    if (!prior.has(digest) && prior.size >= 32) return item;
    const result: Image = {
      ...item,
      status: "ready",
      mime,
      digest,
      ...(pathDigest && { pathDigest }),
    };
    try {
      writeFileSync(file + "." + digest, bytes, { mode: 0o600, flag: "wx" });
    } catch {
      try {
        read(
          file,
          { messages: [{ text: "", timeline: [{ at: 0, item: result }] }] },
          digest
        );
      } catch {
        return item;
      }
    }
    return result;
  }
  export function release(
    file: string,
    removed: History,
    remaining: History[]
  ) {
    const keep = digests(remaining);
    for (const id of digests([removed]).keys()) {
      if (!keep.has(id) && /^[a-f0-9]{64}$/.test(id)) {
        try {
          unlinkSync(file + "." + id);
        } catch {
          /* A missing preview must not block deletion. */
        }
      }
    }
  }
}
