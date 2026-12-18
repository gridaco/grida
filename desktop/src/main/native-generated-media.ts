// GRIDA-SEC-004 — preview identities bind retained generation results to their chats.
import { randomUUID } from "node:crypto";
import {
  NATIVE_CHAT_GENERATED_IMAGE_MAX_BYTES,
  NATIVE_CHAT_GENERATED_VIDEO_MAX_BYTES,
  type NativeChatGeneratedImageReadResult,
} from "@grida/desktop-bridge";

type MimeType = NativeChatGeneratedImageReadResult["mimeType"];

export type NativeGeneratedImageReceipt = Readonly<{
  id: string;
  mimeType: MimeType;
  bytes: number;
  sha256: string;
}>;

export type NativeGeneratedVideoReceipt = Readonly<{
  id: string;
  mimeType: "video/mp4";
  bytes: number;
  sha256: string;
}>;

type Receipt = NativeGeneratedImageReceipt | NativeGeneratedVideoReceipt;

type Preview = Readonly<{
  sessionId: string;
  key: string;
  receipt: Receipt;
}>;

const MEDIA_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_PREVIEWS = 2048;

function isImageMime(value: unknown): value is MimeType {
  return (
    value === "image/png" ||
    value === "image/jpeg" ||
    value === "image/webp" ||
    value === "image/gif"
  );
}

function chatOutputReceipt(
  id: unknown,
  mimeType: unknown,
  bytes: unknown,
  sha256: unknown
): Receipt | undefined {
  if (
    typeof id !== "string" ||
    !MEDIA_ID.test(id) ||
    !(mimeType === "video/mp4" || isImageMime(mimeType)) ||
    typeof bytes !== "number" ||
    !Number.isSafeInteger(bytes) ||
    bytes < 12 ||
    bytes >
      (mimeType === "video/mp4"
        ? NATIVE_CHAT_GENERATED_VIDEO_MAX_BYTES
        : NATIVE_CHAT_GENERATED_IMAGE_MAX_BYTES) ||
    typeof sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(sha256)
  )
    return;
  return { id, mimeType, bytes, sha256 };
}

/** Purpose-scoped preview grants for the retained outcomes published by a worker. */
export class NativeGeneratedMedia {
  private readonly previews = new Map<string, Preview>();
  private readonly identities = new Map<string, string>();

  project(
    sessionId: string,
    turnId: string,
    callId: string,
    tool: string,
    value: unknown,
    referenceCommand = false
  ): { previewId: string } | undefined {
    const video = tool === "generate_video";
    const fxReference = tool === "exec_command" && referenceCommand;
    if (
      (!video && !fxReference) ||
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    )
      return;
    const {
      status,
      id,
      media_type: mimeType,
      bytes,
      path,
      sha256,
      source,
    } = value as Record<string, unknown>;
    if (
      status !== "retained" ||
      video !== (mimeType === "video/mp4") ||
      (path !== undefined && typeof path !== "string") ||
      (path === undefined && source !== "chat")
    )
      return;
    const receipt = chatOutputReceipt(id, mimeType, bytes, sha256);
    if (!receipt) return;
    return this.register(
      sessionId,
      JSON.stringify([sessionId, turnId, callId]),
      receipt
    );
  }

  projectFile(
    sessionId: string,
    turnId: string,
    callId: string,
    operation: string,
    file: { id: string; mediaType: string; bytes: number; sha256: string }
  ) {
    const receipt = chatOutputReceipt(
      file.id,
      file.mediaType,
      file.bytes,
      file.sha256
    );
    if (!receipt) return;
    return this.register(
      sessionId,
      JSON.stringify([sessionId, turnId, callId, operation, file.id]),
      receipt
    );
  }

  private register(sessionId: string, key: string, receipt: Receipt) {
    const { id, mimeType, bytes, sha256: digest } = receipt;
    const priorId = this.identities.get(key);
    if (priorId) {
      const prior = this.previews.get(priorId)!.receipt;
      if (
        prior.id === id &&
        prior.mimeType === mimeType &&
        prior.bytes === bytes &&
        prior.sha256 === digest
      )
        return { previewId: priorId };
      this.remove(priorId);
    }
    if (this.previews.size >= MAX_PREVIEWS)
      this.remove(this.previews.keys().next().value!);
    const previewId = randomUUID();
    this.previews.set(previewId, {
      sessionId,
      key,
      receipt: Object.freeze(receipt),
    });
    this.identities.set(key, previewId);
    return { previewId };
  }

  requireImage(
    sessionId: string,
    previewId: string
  ): NativeGeneratedImageReceipt {
    const receipt = this.require(sessionId, previewId);
    if (receipt?.mimeType === "video/mp4" || !receipt)
      throw new Error("native_chat_generated_image_unavailable");
    return receipt;
  }

  requireVideo(
    sessionId: string,
    previewId: string
  ): NativeGeneratedVideoReceipt {
    const receipt = this.require(sessionId, previewId);
    if (receipt?.mimeType !== "video/mp4")
      throw new Error("native_chat_generated_video_unavailable");
    return receipt;
  }

  private require(sessionId: string, previewId: string): Receipt | undefined {
    const preview = this.previews.get(previewId);
    if (preview?.sessionId === sessionId) return preview.receipt;
  }

  forget(sessionId: string): void {
    for (const [previewId, preview] of this.previews) {
      if (preview.sessionId === sessionId) this.remove(previewId);
    }
  }

  clear(): void {
    this.previews.clear();
    this.identities.clear();
  }

  private remove(previewId: string): void {
    this.identities.delete(this.previews.get(previewId)!.key);
    this.previews.delete(previewId);
  }
}
