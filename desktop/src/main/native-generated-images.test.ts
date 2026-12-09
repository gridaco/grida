import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { NativeGeneratedImages } from "./native-generated-images";

const id = randomUUID();
const receipt = { status: "retained", id, media_type: "image/png", bytes: 80 };

it("issues an opaque, chat-scoped preview per exact retained generation call", () => {
  const images = new NativeGeneratedImages();
  const location = ["chat", "turn", "call", "generate_image"] as const;
  const projected = images.project(...location, receipt)!;
  expect(projected.previewId).not.toBe(id);
  expect(images.project(...location, receipt)).toEqual(projected);
  const preview = images.require("chat", projected.previewId);
  expect(preview).toEqual({
    id,
    mimeType: receipt.media_type,
    bytes: receipt.bytes,
  });
  expect(() => images.require("other-chat", projected.previewId)).toThrow(
    "unavailable"
  );
  expect(() => images.require("chat", id)).toThrow("unavailable");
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
  expect(() => images.require("chat", projected.previewId)).toThrow(
    "unavailable"
  );
});

it("ignores failed generations, other tools, non-raster data and oversized receipts", () => {
  const images = new NativeGeneratedImages();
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
      bytes: NativeGeneratedImages.maxBytes + 1,
    })
  ).toBeUndefined();
});

it("requires the digest on a chat-owned receipt and keeps it in the preview capability", () => {
  const images = new NativeGeneratedImages();
  const location = ["chat", "turn", "call", "generate_image"] as const;
  const legacy = images.project(...location, receipt)!;
  const path = `/chat-outputs/${id}.png`;
  expect(images.project(...location, { ...receipt, path })).toBeUndefined();
  const sha256 = "b".repeat(64);
  const owned = images.project(...location, { ...receipt, path, sha256 })!;
  expect(owned).not.toEqual(legacy);
  expect(images.require("chat", owned.previewId)).toEqual({
    id,
    mimeType: receipt.media_type,
    bytes: receipt.bytes,
    sha256,
  });
  const bytes = NativeGeneratedImages.maxBytes + 1;
  const large = images.project(...location, {
    ...receipt,
    source: "chat",
    bytes,
    sha256,
  })!;
  expect(images.require("chat", large.previewId)).toMatchObject({
    bytes,
    sha256,
  });
});
