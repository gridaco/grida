// GRIDA-SEC-004 — durable generated files are owned by one native chat.
import { createHash } from "node:crypto";
import { constants, lstatSync, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { RetainedImageOperation } from "@grida/ai-host/media-transport";
import {
  NATIVE_CHAT_GENERATED_IMAGE_MAX_BYTES,
  NATIVE_CHAT_GENERATED_VIDEO_MAX_BYTES,
} from "@grida/desktop-bridge";
import { requirePrivateDirectory } from "./native-agent-hooks";
import { RetainedFileExport } from "./retained-file-export";

const SESSION_ID = /^[A-Za-z0-9_.:@/-]{1,256}$/;
const ARTIFACT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EXTENSIONS = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "application/octet-stream": ".bin",
} as const;

type MediaType = keyof typeof EXTENSIONS;
type Receipt = Readonly<{
  id: string;
  mediaType: MediaType;
  bytes: number;
  sha256: string;
  path: string;
}>;
type Directory = Readonly<{ path: string; stat: BigIntStats }>;
type Scope = Readonly<{ root: Directory; directory: Directory }>;

/** Atomic publication and exact reads of generated media for native chats. */
export class NativeChatOutputs {
  static readonly maxVideoBytes = NATIVE_CHAT_GENERATED_VIDEO_MAX_BYTES;
  static readonly maxBytes = Math.max(
    NATIVE_CHAT_GENERATED_IMAGE_MAX_BYTES,
    NativeChatOutputs.maxVideoBytes
  );
  static readonly maxItems = 512;
  static readonly maxTotalBytes = 4 * 1024 * 1024 * 1024;
  private readonly publishing = new Map<string, Promise<void>>();

  constructor(readonly root: string) {
    if (!path.isAbsolute(root) || path.normalize(root) !== root)
      throw unavailable();
  }

  directory(sessionId: string): string {
    if (!SESSION_ID.test(sessionId)) throw unavailable();
    return path.join(this.root, digest(sessionId));
  }

  async prepareRoot(): Promise<void> {
    await createDirectory(this.root);
    await requirePrivateDirectory(this.root);
  }

  async prepare(sessionId: string): Promise<Scope> {
    const directory = this.directory(sessionId);
    await this.prepareRoot();
    await createDirectory(directory);
    return await this.existing(sessionId);
  }

  /** Reconcile a previously published operation before making a provider call. */
  async find(scope: Scope, operationId: string): Promise<Receipt | undefined> {
    if (scope.root.path !== this.root) throw unavailable();
    const existing = await this.findPublished(scope, artifactId(operationId));
    if (existing) await this.syncScope(scope);
    return existing;
  }

  async checkCapacity(
    scope: Scope,
    incoming = NativeChatOutputs.maxBytes
  ): Promise<void> {
    if (
      scope.root.path !== this.root ||
      !Number.isSafeInteger(incoming) ||
      incoming < 1 ||
      incoming > NativeChatOutputs.maxBytes
    )
      throw unavailable();
    verifyScope(scope);
    const entries = await fs.opendir(scope.directory.path);
    let count = 0;
    let bytes = 0;
    for await (const entry of entries) {
      const extension = path.extname(entry.name);
      const staged = RetainedFileExport.isStagedName(entry.name);
      if (
        !staged &&
        (!isOutputExtension(extension) ||
          !ARTIFACT_ID.test(path.basename(entry.name, extension)))
      )
        continue;
      const file = path.join(scope.directory.path, entry.name);
      const found = await fs.lstat(file, { bigint: true }).catch((error) => {
        if (!staged || !hasCode(error, "ENOENT")) throw error;
      });
      // A linked stage is the same inode as its published result. Count an
      // unlinked stage without assuming the writer is safe to retire.
      if (!found || (staged && !found.isFile())) continue;
      if (staged && found.nlink > 1n) continue;
      const stat = staged ? found : await this.outputStat(scope, file, found);
      count += 1;
      bytes += Number(stat.size);
      if (
        count >= NativeChatOutputs.maxItems ||
        bytes + incoming > NativeChatOutputs.maxTotalBytes
      )
        throw unavailable();
    }
    verifyScope(scope);
  }

  private async syncScope(scope: Scope): Promise<void> {
    for (const { path: directory, stat } of [
      scope.directory,
      scope.root,
      { path: path.dirname(scope.root.path), stat: undefined },
    ]) {
      const file = await fs.open(
        directory,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
      );
      try {
        if (
          stat &&
          !isCurrentDirectory(stat, await file.stat({ bigint: true }))
        )
          throw unavailable();
        await file.sync();
      } finally {
        await file.close();
      }
    }
    verifyScope(scope);
  }

  async publish(
    scope: Scope,
    operationId: string,
    mediaType: string,
    bytes: Uint8Array,
    signal?: AbortSignal
  ): Promise<Receipt> {
    if (
      scope.root.path !== this.root ||
      !isMediaType(mediaType) ||
      !isMedia(mediaType, bytes)
    )
      throw unavailable();
    const id = artifactId(operationId);
    const extension = EXTENSIONS[mediaType];
    const destination = path.join(scope.directory.path, `${id}${extension}`);
    const expected = {
      id,
      mediaType,
      bytes: bytes.byteLength,
      sha256: digest(bytes),
      path: destination,
    };
    const key = scope.directory.path;
    const publication = (this.publishing.get(key) ?? Promise.resolve()).then(
      async () => {
        const requireCurrent = () => {
          signal?.throwIfAborted();
          verifyScope(scope);
        };
        requireCurrent();
        const existing = await this.findPublished(scope, id);
        if (existing) {
          requireCurrent();
          if (
            existing.path !== destination ||
            existing.sha256 !== expected.sha256
          )
            throw unavailable();
          await this.syncScope(scope);
          return existing;
        }
        await this.checkCapacity(scope, expected.bytes);
        await RetainedFileExport.publish(
          destination,
          extension,
          bytes,
          requireCurrent
        );
        await this.syncScope(scope);
        return expected;
      }
    );
    const finished = publication.then(
      () => undefined,
      () => undefined
    );
    this.publishing.set(key, finished);
    try {
      return await publication;
    } finally {
      if (this.publishing.get(key) === finished) this.publishing.delete(key);
    }
  }

  /** Copy the exact file described by an FX artifact resolved in this host. */
  async publishFile(
    scope: Scope,
    operationId: string,
    source: { path: string; mediaType: string; bytes: number; sha256: string },
    signal?: AbortSignal
  ): Promise<Receipt> {
    if (
      scope.root.path !== this.root ||
      !path.isAbsolute(source.path) ||
      path.normalize(source.path) !== source.path ||
      !validMediaReceipt(source)
    )
      throw unavailable();
    verifyScope(scope);
    const bytes = await readStableFile(
      source.path,
      (stat) => {
        if (
          !stat.isFile() ||
          stat.uid !== BigInt(process.geteuid?.() ?? -1) ||
          stat.size !== BigInt(source.bytes)
        )
          throw unavailable();
        return stat;
      },
      signal
    );
    if (digest(bytes) !== source.sha256) throw unavailable();
    return await this.publish(
      scope,
      operationId,
      source.mediaType,
      bytes,
      signal
    );
  }

  async read(
    sessionId: string,
    expected: { id: string; mediaType: string; bytes: number; sha256: string }
  ): Promise<{ bytes: Buffer; path: string; fileName: string }> {
    const { id } = expected;
    if (!ARTIFACT_ID.test(id) || !validMediaReceipt(expected))
      throw unavailable();
    try {
      const scope = await this.existing(sessionId);
      const fileName = `${id}${EXTENSIONS[expected.mediaType]}`;
      const source = path.join(scope.directory.path, fileName);
      const bytes = await this.readFile(scope, source, expected.bytes);
      if (
        !isMedia(expected.mediaType, bytes) ||
        digest(bytes) !== expected.sha256
      )
        throw unavailable();
      return { bytes, path: source, fileName };
    } catch {
      throw unavailable();
    }
  }

  async existing(sessionId: string): Promise<Scope> {
    const directory = this.directory(sessionId);
    const root = await pinDirectory(this.root);
    const owner = await pinDirectory(directory);
    const scope = { root, directory: owner };
    verifyScope(scope);
    return scope;
  }

  private async findPublished(
    scope: Scope,
    id: string
  ): Promise<Receipt | undefined> {
    let result: Receipt | undefined;
    for (const [mediaType, extension] of Object.entries(EXTENSIONS) as [
      MediaType,
      string,
    ][]) {
      const source = path.join(scope.directory.path, `${id}${extension}`);
      let bytes: Buffer;
      try {
        bytes = await this.readFile(scope, source);
      } catch (error) {
        if (hasCode(error, "ENOENT")) continue;
        throw error;
      }
      if (result || !isMedia(mediaType, bytes)) throw unavailable();
      result = {
        id,
        mediaType,
        bytes: bytes.length,
        sha256: digest(bytes),
        path: source,
      };
    }
    verifyScope(scope);
    return result;
  }

  private async readFile(
    scope: Scope,
    source: string,
    expected?: number
  ): Promise<Buffer> {
    verifyScope(scope);
    const bytes = await readStableFile(source, async (found) => {
      const stat = await this.outputStat(scope, source, found);
      if (expected !== undefined && stat.size !== BigInt(expected))
        throw unavailable();
      return stat;
    });
    verifyScope(scope);
    return bytes;
  }

  private async outputStat(
    scope: Scope,
    source: string,
    found: BigIntStats
  ): Promise<BigIntStats> {
    if (
      !found.isFile() ||
      found.uid !== BigInt(process.geteuid?.() ?? -1) ||
      (found.mode & 0o7777n) !== 0o600n ||
      found.size < 1n ||
      found.size > BigInt(NativeChatOutputs.maxBytes)
    )
      throw unavailable();
    if (found.nlink === 1n) return found;
    const recovered = await RetainedFileExport.finishInterruptedPublication(
      source,
      found,
      () => verifyScope(scope)
    );
    if (
      recovered.nlink !== 1n ||
      recovered.mode !== found.mode ||
      recovered.uid !== found.uid ||
      recovered.size !== found.size
    )
      throw unavailable();
    return recovered;
  }
}

function artifactId(operationId: string): string {
  if (!RetainedImageOperation.isId(operationId)) throw unavailable();
  const hex = digest(`grida-chat-image-v1\0${operationId}`);
  const variant = (Number.parseInt(hex[16]!, 16) & 3) | 8;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant.toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function digest(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isMediaType(value: string): value is MediaType {
  return Object.hasOwn(EXTENSIONS, value);
}

function isOutputExtension(value: string): boolean {
  return Object.values<string>(EXTENSIONS).includes(value);
}

function mediaLimit(mediaType: MediaType): number {
  return mediaType === "video/mp4"
    ? NativeChatOutputs.maxVideoBytes
    : NATIVE_CHAT_GENERATED_IMAGE_MAX_BYTES;
}

function validMediaReceipt(receipt: {
  mediaType: string;
  bytes: number;
  sha256: string;
}): receipt is { mediaType: MediaType; bytes: number; sha256: string } {
  return (
    isMediaType(receipt.mediaType) &&
    Number.isSafeInteger(receipt.bytes) &&
    receipt.bytes >=
      (receipt.mediaType === "application/octet-stream" ? 1 : 12) &&
    receipt.bytes <= mediaLimit(receipt.mediaType) &&
    /^[a-f0-9]{64}$/.test(receipt.sha256)
  );
}

function isMedia(mediaType: MediaType, bytes: Uint8Array): boolean {
  if (mediaType === "application/octet-stream")
    return (
      bytes.byteLength >= 1 && bytes.byteLength <= NativeChatOutputs.maxBytes
    );
  if (bytes.byteLength < 12 || bytes.byteLength > mediaLimit(mediaType))
    return false;
  const prefix = Buffer.from(bytes.buffer, bytes.byteOffset, 12);
  switch (mediaType) {
    case "image/png":
      return prefix.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
    case "image/jpeg":
      return prefix.subarray(0, 3).toString("hex") === "ffd8ff";
    case "image/webp":
      return (
        prefix.toString("ascii", 0, 4) === "RIFF" &&
        prefix.toString("ascii", 8, 12) === "WEBP"
      );
    case "image/gif":
      return ["GIF87a", "GIF89a"].includes(prefix.toString("ascii", 0, 6));
    case "video/mp4":
      return prefix.toString("ascii", 4, 8) === "ftyp";
  }
}

async function readStableFile(
  source: string,
  validate: (found: BigIntStats) => BigIntStats | Promise<BigIntStats>,
  signal?: AbortSignal
): Promise<Buffer> {
  signal?.throwIfAborted();
  const file = await fs.open(
    source,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const stat = await validate(await file.stat({ bigint: true }));
    const bytes = Buffer.alloc(Number(stat.size));
    for (let offset = 0; offset < bytes.length; ) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(
        bytes,
        offset,
        bytes.length - offset,
        offset
      );
      if (!bytesRead) throw unavailable();
      offset += bytesRead;
    }
    const current = lstatSync(source, { bigint: true });
    if (
      stat.dev !== current.dev ||
      stat.ino !== current.ino ||
      stat.ctimeNs !== current.ctimeNs ||
      stat.size !== current.size
    )
      throw unavailable();
    return bytes;
  } finally {
    await file.close();
  }
}

async function createDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
    if (!hasCode(error, "EEXIST")) throw error;
  });
}

async function pinDirectory(directory: string): Promise<Directory> {
  const stat = await fs.lstat(directory, { bigint: true });
  await requirePrivateDirectory(directory);
  return { path: directory, stat };
}

function verifyScope(scope: Scope): void {
  for (const { path, stat } of [scope.root, scope.directory]) {
    if (!isCurrentDirectory(stat, lstatSync(path, { bigint: true })))
      throw unavailable();
  }
}

function isCurrentDirectory(
  expected: BigIntStats,
  current: BigIntStats
): boolean {
  return (
    current.isDirectory() &&
    current.uid === BigInt(process.geteuid?.() ?? -1) &&
    (current.mode & 0o7777n) === 0o700n &&
    expected.dev === current.dev &&
    expected.ino === current.ino &&
    expected.birthtimeNs === current.birthtimeNs
  );
}

function hasCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error && (error as NodeJS.ErrnoException).code === code
  );
}

function unavailable(): Error {
  return new Error("native_chat_generated_image_unavailable");
}
