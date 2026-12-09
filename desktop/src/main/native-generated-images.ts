// GRIDA-SEC-004 — preview identities bind retained generation results to their chats.
import { randomUUID } from "node:crypto";
import {
  NATIVE_CHAT_GENERATED_IMAGE_MAX_BYTES,
  type NativeChatGeneratedImageReadResult,
} from "@grida/desktop-bridge";

type MimeType = NativeChatGeneratedImageReadResult["mimeType"];

export type NativeGeneratedImageReceipt = Readonly<{
  id: string;
  mimeType: MimeType;
  bytes: number;
  /** Present for a chat-owned output. Older receipts resolve through Recents. */
  sha256?: string;
}>;

type Preview = Readonly<{
  sessionId: string;
  key: string;
  receipt: NativeGeneratedImageReceipt;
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

/** Purpose-scoped preview grants for the retained outcomes published by a worker. */
export class NativeGeneratedImages {
  static readonly maxBytes = 20 * 1024 * 1024;
  private readonly previews = new Map<string, Preview>();
  private readonly identities = new Map<string, string>();

  project(
    sessionId: string,
    turnId: string,
    callId: string,
    tool: string,
    value: unknown
  ): { previewId: string } | undefined {
    if (
      (tool !== "generate_image" &&
        tool !== "generate_image_from_workspace_reference") ||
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
    const chatOutput = typeof path === "string" || source === "chat";
    if (
      status !== "retained" ||
      typeof id !== "string" ||
      !MEDIA_ID.test(id) ||
      !isImageMime(mimeType) ||
      typeof bytes !== "number" ||
      !Number.isSafeInteger(bytes) ||
      bytes < 12 ||
      bytes >
        (chatOutput
          ? NATIVE_CHAT_GENERATED_IMAGE_MAX_BYTES
          : NativeGeneratedImages.maxBytes) ||
      (path !== undefined && typeof path !== "string") ||
      (chatOutput &&
        (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)))
    )
      return;
    const digest = chatOutput ? (sha256 as string) : undefined;

    const key = JSON.stringify([sessionId, turnId, callId]);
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
      receipt: Object.freeze({
        id,
        mimeType,
        bytes,
        ...(digest && { sha256: digest }),
      }),
    });
    this.identities.set(key, previewId);
    return { previewId };
  }

  require(sessionId: string, previewId: string): NativeGeneratedImageReceipt {
    const preview = this.previews.get(previewId);
    if (!preview || preview.sessionId !== sessionId)
      throw new Error("native_chat_generated_image_unavailable");
    return preview.receipt;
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
