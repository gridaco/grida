"use server";

import { createHash } from "node:crypto";
import { DesktopLibrary } from "@grida/desktop-bridge";
import {
  isSupportedImageType,
  LIBRARY_ATTACHMENT_SOURCE_LIMITS,
} from "@/lib/agent-chat/image-attachment";
import { LibraryStorage } from "@/lib/library/storage";
import { createLibraryClient } from "@/lib/supabase/server";

const READ_TIMEOUT_MS = 8000;
const MAX_IMAGE_SIDE = 16_384;
const MAX_IMAGE_PIXELS = 64 * 1024 * 1024;

type Source = {
  path: string;
  mimetype: string;
  bytes: number;
  width: number;
  height: number;
  sha256: string | null;
};

type SourceRead = DesktopLibrary.OpenReference | { kind: "signed_out" };

/** Materialize one catalog selection through the Library's public asset owner. */
export async function readLibraryAttachment(
  id: string
): Promise<{ mime: string; bytes: ArrayBuffer } | null> {
  const input = DesktopLibrary.parseRequest({ kind: "attachment", id });
  if (input?.kind !== "attachment") return null;
  const result = await readSource(input.id);
  return result.kind === "ok"
    ? { mime: result.mime, bytes: result.bytes }
    : null;
}

/** Resolve authenticated catalog bytes for on-demand inspection. SVG stays text. */
export async function openLibraryReference(
  input: DesktopLibrary.OpenReferenceRequest,
  signal: AbortSignal
): Promise<SourceRead> {
  const request = DesktopLibrary.parseRequest(input);
  if (request?.kind !== "open_reference") return { kind: "unavailable" };
  return readSource(request.id, { ...request, signal });
}

/** Derive a small PNG from the addressed first-party raster on demand. */
export async function readLibraryPreview(
  input: DesktopLibrary.PreviewRequest,
  signal: AbortSignal
): Promise<SourceRead> {
  const request = DesktopLibrary.parseRequest(input);
  if (request?.kind !== "preview") return { kind: "unavailable" };
  const result = await readSource(request.id, { ...request, signal });
  if (result.kind !== "ok") return result;
  try {
    signal.throwIfAborted();
    const { createLibraryPreview } =
      await import("@/lib/library/preview.server");
    const bytes = await createLibraryPreview(result.mime, result.bytes);
    signal.throwIfAborted();
    return bytes
      ? { kind: "ok", mime: "image/png", bytes }
      : { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}

async function readSource(
  id: string,
  request?: {
    kind: "open_reference" | "preview";
    sha256?: string;
    signal: AbortSignal;
  }
): Promise<SourceRead> {
  try {
    const client = await createLibraryClient();
    const { data: auth, error: authError } = await client.auth.getUser();
    if (authError || !auth.user) return { kind: "signed_out" };
    const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
    const signal = request
      ? AbortSignal.any([request.signal, timeout])
      : timeout;
    const { data: object, error } = await client
      .from("object")
      .select("path,mimetype,bytes,width,height,sha256")
      .eq("id", id)
      .abortSignal(signal)
      .single();
    if (error || !object) return { kind: "unavailable" };
    if (request?.sha256 && object.sha256 && request.sha256 !== object.sha256)
      return { kind: "changed" };

    const svg =
      request?.kind === "open_reference" && object.mimetype === "image/svg+xml";
    if (!svg && !isSupportedImageType(object.mimetype))
      return { kind: "unsupported" };
    const maxBytes = svg
      ? DesktopLibrary.maxOpenSvgBytes
      : request
        ? DesktopLibrary.maxOpenImageBytes
        : LIBRARY_ATTACHMENT_SOURCE_LIMITS.bytes;
    if (
      !Number.isSafeInteger(object.bytes) ||
      object.bytes <= 0 ||
      object.bytes > maxBytes
    )
      return { kind: "unavailable" };
    if (!svg && !validDimensions(object, !!request))
      return { kind: "unavailable" };

    const url = libraryObjectUrl(object, request === undefined);
    if (!url) return { kind: "unavailable" };
    const response = await fetch(url, {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    });
    const mime = response.headers.get("content-type")?.split(";", 1)[0].trim();
    const length = response.headers.get("content-length");
    if (
      !response.ok ||
      response.redirected ||
      mime !== object.mimetype ||
      (length !== null && Number(length) !== object.bytes)
    ) {
      void response.body?.cancel().catch(() => undefined);
      return { kind: "unavailable" };
    }

    const bytes = await readBody(response.body, object.bytes, signal);
    if (!bytes) return { kind: "unavailable" };
    if (object.sha256 || request?.sha256) {
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (object.sha256 && digest !== object.sha256)
        return { kind: "unavailable" };
      if (request?.sha256 && digest !== request.sha256)
        return { kind: "changed" };
    }
    if (svg) new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { kind: "ok", mime, bytes: bytes.buffer };
  } catch {
    return { kind: "unavailable" };
  }
}

function validDimensions({ width, height }: Source, inspect: boolean): boolean {
  return (
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width > 0 &&
    height > 0 &&
    (!inspect || Math.max(width, height) <= MAX_IMAGE_SIDE) &&
    width * height <=
      (inspect ? MAX_IMAGE_PIXELS : LIBRARY_ATTACHMENT_SOURCE_LIMITS.pixels)
  );
}

function libraryObjectUrl(source: Source, legacy: boolean): URL | null {
  const { path } = source;
  if (path.length > 2048 || /[\\%\p{Cc}]/u.test(path)) return null;
  const segments = path.split("/");
  if (segments.some((part) => !part || part === "." || part === ".."))
    return null;
  // The legacy Desktop operation keeps its original Supabase object identity.
  const href = legacy
    ? LibraryStorage.supabaseUrl(path)
    : LibraryStorage.url(source);
  return LibraryStorage.isPublicAssetUrl(href) ? new URL(href) : null;
}

async function readBody(
  body: ReadableStream<Uint8Array> | null,
  size: number,
  signal: AbortSignal
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!body) return null;
  const reader = body.getReader();
  const bytes = new Uint8Array(size);
  let offset = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        complete = true;
        return offset === size ? bytes : null;
      }
      if (value.length > size - offset) return null;
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
