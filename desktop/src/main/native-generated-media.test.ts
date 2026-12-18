import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { NativeGeneratedMedia } from "./native-generated-media";

const id = randomUUID();
const receipt = { status: "retained", id, media_type: "image/png", bytes: 80 };

it("issues an opaque, chat-scoped preview per exact retained generation call", () => {
  const images = new NativeGeneratedMedia();
  const location = ["chat", "turn", "call", "generate_image"] as const;
  const projected = images.project(...location, receipt)!;
  expect(projected.previewId).not.toBe(id);
  expect(images.project(...location, receipt)).toEqual(projected);
  const preview = images.requireImage("chat", projected.previewId);
  expect(preview).toEqual({
    id,
    mimeType: receipt.media_type,
    bytes: receipt.bytes,
  });
  expect(() => images.requireImage("other-chat", projected.previewId)).toThrow(
    "unavailable"
  );
  expect(() => images.requireImage("chat", id)).toThrow("unavailable");
  expect(
    images.project(
      "chat",
      "other-turn",
      "call",
      "generate_image_from_workspace_reference",
      receipt
    )
  ).not.toEqual(projected);
  images.forget("chat");
  expect(() => images.requireImage("chat", projected.previewId)).toThrow(
    "unavailable"
  );
});

it("ignores failed generations, other tools, non-raster data and oversized receipts", () => {
  const images = new NativeGeneratedMedia();
  const location = ["chat", "turn", "call", "generate_image"] as const;
  expect(
    images.project("chat", "turn", "call", "view_image", receipt)
  ).toBeUndefined();
  expect(
    images.project(...location, { ...receipt, status: "uncertain" })
  ).toBeUndefined();
  expect(
    images.project(...location, { ...receipt, id: "path.png" })
  ).toBeUndefined();
  expect(
    images.project(...location, { ...receipt, media_type: "image/svg+xml" })
  ).toBeUndefined();
  expect(
    images.project(...location, {
      ...receipt,
      bytes: NativeGeneratedMedia.maxLegacyImageBytes + 1,
    })
  ).toBeUndefined();
});

it("requires the digest on a chat-owned receipt and keeps it in the preview capability", () => {
  const images = new NativeGeneratedMedia();
  const location = ["chat", "turn", "call", "generate_image"] as const;
  const legacy = images.project(...location, receipt)!;
  const path = `/chat-outputs/${id}.png`;
  expect(images.project(...location, { ...receipt, path })).toBeUndefined();
  const sha256 = "b".repeat(64);
  const owned = images.project(...location, { ...receipt, path, sha256 })!;
  expect(owned).not.toEqual(legacy);
  expect(images.requireImage("chat", owned.previewId)).toEqual({
    id,
    mimeType: receipt.media_type,
    bytes: receipt.bytes,
    sha256,
  });
  const bytes = NativeGeneratedMedia.maxLegacyImageBytes + 1;
  const large = images.project(...location, {
    ...receipt,
    source: "chat",
    bytes,
    sha256,
  })!;
  expect(images.requireImage("chat", large.previewId)).toMatchObject({
    bytes,
    sha256,
  });
});

it("issues a chat-owned preview for a trusted FX reference activity only", () => {
  const media = new NativeGeneratedMedia();
  const location = ["chat", "turn", "call", "exec_command"] as const;
  const sha256 = "a".repeat(64);
  const chatReceipt = { ...receipt, source: "chat", sha256 };
  expect(media.project(...location, chatReceipt)).toBeUndefined();
  expect(media.project(...location, receipt, true)).toBeUndefined();
  const projected = media.project(...location, chatReceipt, true)!;
  expect(media.requireImage("chat", projected.previewId)).toMatchObject({
    id,
    sha256,
  });
  expect(() => media.requireImage("another-chat", projected.previewId)).toThrow(
    "unavailable"
  );
});

it("issues video preview grants only for verified video owned by the chat", () => {
  const media = new NativeGeneratedMedia();
  const location = ["chat", "turn", "call", "generate_video"] as const;
  const video = { ...receipt, media_type: "video/mp4" };
  const owned = { ...video, source: "chat", sha256: "a".repeat(64) };
  expect(media.project(...location, video)).toBeUndefined();
  expect(
    media.project(...location, { ...owned, media_type: "image/gif" })
  ).toBeUndefined();
  const projected = media.project(...location, owned)!;
  expect(media.requireVideo("chat", projected.previewId)).toEqual({
    id,
    mimeType: video.media_type,
    bytes: video.bytes,
    sha256: owned.sha256,
  });
  expect(() => media.requireVideo("another-chat", projected.previewId)).toThrow(
    "unavailable"
  );
  expect(() => media.requireImage("chat", projected.previewId)).toThrow(
    "unavailable"
  );
});
