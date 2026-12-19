import { randomUUID } from "node:crypto";
import { NATIVE_CHAT_GENERATED_IMAGE_MAX_BYTES } from "@grida/desktop-bridge";
import { expect, it } from "vitest";
import { NativeGeneratedMedia } from "./native-generated-media";

const id = randomUUID();
const receipt = {
  status: "retained",
  id,
  media_type: "image/png",
  bytes: 80,
  sha256: "a".repeat(64),
  source: "chat",
};
const location = ["chat", "turn", "call", "exec_command"] as const;

it("reopens FX reference images with chat-scoped preview grants", () => {
  const images = new NativeGeneratedMedia();
  const projected = images.project(...location, receipt, true)!;
  expect(projected.previewId).not.toBe(id);
  expect(images.project(...location, receipt, true)).toEqual(projected);
  const preview = images.requireImage("chat", projected.previewId);
  expect(preview).toEqual({
    id,
    mimeType: receipt.media_type,
    bytes: receipt.bytes,
    sha256: receipt.sha256,
  });
  expect(() => images.requireImage("other-chat", projected.previewId)).toThrow(
    "unavailable"
  );
  expect(() => images.requireImage("chat", id)).toThrow("unavailable");
  expect(
    images.project("chat", "other-turn", "call", "exec_command", receipt, true)
  ).not.toEqual(projected);
  images.forget("chat");
  expect(() => images.requireImage("chat", projected.previewId)).toThrow(
    "unavailable"
  );
});

it("ignores untrusted commands, failed images and invalid receipts", () => {
  const images = new NativeGeneratedMedia();
  expect(images.project(...location, receipt)).toBeUndefined();
  expect(
    images.project("chat", "turn", "call", "view_image", receipt)
  ).toBeUndefined();
  expect(
    images.project(...location, { ...receipt, status: "uncertain" }, true)
  ).toBeUndefined();
  expect(
    images.project(...location, { ...receipt, id: "path.png" }, true)
  ).toBeUndefined();
  expect(
    images.project(
      ...location,
      { ...receipt, media_type: "image/svg+xml" },
      true
    )
  ).toBeUndefined();
  expect(
    images.project(
      ...location,
      { ...receipt, bytes: NATIVE_CHAT_GENERATED_IMAGE_MAX_BYTES + 1 },
      true
    )
  ).toBeUndefined();
  expect(
    images.project(...location, { ...receipt, sha256: undefined }, true)
  ).toBeUndefined();
  expect(
    images.project(...location, { ...receipt, source: "recents" }, true)
  ).toBeUndefined();
});

it("publishes a new preview token when the retained digest changes", () => {
  const images = new NativeGeneratedMedia();
  const first = images.project(...location, receipt, true)!;
  const path = `/chat-outputs/${id}.png`;
  const sha256 = "b".repeat(64);
  const owned = images.project(
    ...location,
    { ...receipt, source: undefined, path, sha256 },
    true
  )!;
  expect(owned).not.toEqual(first);
  expect(() => images.requireImage("chat", first.previewId)).toThrow(
    "unavailable"
  );
  expect(images.requireImage("chat", owned.previewId)).toEqual({
    id,
    mimeType: receipt.media_type,
    bytes: receipt.bytes,
    sha256,
  });
});

it("issues video preview grants only for verified video owned by the chat", () => {
  const media = new NativeGeneratedMedia();
  const location = ["chat", "turn", "call", "generate_video"] as const;
  const video = { ...receipt, media_type: "video/mp4" };
  expect(
    media.project(...location, { ...video, sha256: undefined })
  ).toBeUndefined();
  expect(
    media.project(...location, { ...video, media_type: "image/gif" })
  ).toBeUndefined();
  const projected = media.project(...location, video)!;
  expect(media.requireVideo("chat", projected.previewId)).toEqual({
    id,
    mimeType: video.media_type,
    bytes: video.bytes,
    sha256: video.sha256,
  });
  expect(() => media.requireVideo("another-chat", projected.previewId)).toThrow(
    "unavailable"
  );
  expect(() => media.requireImage("chat", projected.previewId)).toThrow(
    "unavailable"
  );
});
