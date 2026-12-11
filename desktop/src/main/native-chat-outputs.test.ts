import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { NativeChatOutputs } from "./native-chat-outputs";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=",
  "base64"
);
const operationId = "ca22db2f6b6f4167a1c4465893de271a";
const unavailable = "native_chat_generated_image_unavailable";

it.skipIf(process.platform === "win32")(
  "publishes the exact checked video once after refusing a changed FX artifact",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-chat-output-")
    );
    const directory = path.join(root, "outputs");
    const store = new NativeChatOutputs(directory);
    try {
      const owner = await store.prepare("owner");
      // File custody checks the recorded type, size, and digest. Playback is
      // exercised separately with a complete MP4 in the renderer.
      const mp4 = Buffer.from("000000186674797069736f6d", "hex");
      const source = {
        path: path.join(root, "fx-video.mp4"),
        mediaType: "video/mp4",
        bytes: mp4.length,
        sha256: createHash("sha256").update(mp4).digest("hex"),
      };
      await fs.writeFile(
        source.path,
        Buffer.from("000000186674797069736f35", "hex")
      );
      await expect(
        store.publishFile(owner, operationId, source)
      ).rejects.toThrow(unavailable);
      await expect(store.find(owner, operationId)).resolves.toBeUndefined();

      const moved = path.join(root, "linked-video.mp4");
      await fs.unlink(source.path);
      await fs.writeFile(moved, mp4);
      await fs.symlink(moved, source.path);
      await expect(
        store.publishFile(owner, operationId, source)
      ).rejects.toMatchObject({ code: "ELOOP" });
      await expect(fs.readdir(store.directory("owner"))).resolves.toEqual([]);

      await fs.unlink(source.path);
      await fs.rename(moved, source.path);
      const first = await store.publishFile(owner, operationId, source);
      expect(first.path).toBe(
        path.join(store.directory("owner"), `${first.id}.mp4`)
      );
      const reopened = new NativeChatOutputs(directory);
      const sameScope = await reopened.prepare("owner");
      await expect(
        reopened.publishFile(sameScope, operationId, source)
      ).resolves.toEqual(first);
      await expect(fs.readdir(store.directory("owner"))).resolves.toEqual([
        path.basename(first.path),
      ]);
      await expect(reopened.read("owner", first)).resolves.toMatchObject({
        bytes: mp4,
      });
      await expect(reopened.read("another-chat", first)).rejects.toThrow(
        unavailable
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
);

it.skipIf(process.platform === "win32")(
  "keeps the chat output immutable and refuses a linked replacement",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-chat-output-")
    );
    const store = new NativeChatOutputs(path.join(root, "outputs"));
    try {
      const owner = await store.prepare("owner");
      const other = await store.prepare("other");
      const first = await store.publish(owner, operationId, "image/png", PNG);
      const second = await store.publish(other, operationId, "image/png", PNG);
      const changed = Buffer.from(PNG);
      changed[changed.length - 1] ^= 1;
      await expect(
        store.publish(owner, operationId, "image/png", changed)
      ).rejects.toThrow(unavailable);
      await expect(store.read("owner", first)).resolves.toMatchObject({
        bytes: PNG,
      });

      const linked = path.join(path.dirname(first.path), "linked.png");
      await fs.link(first.path, linked);
      await expect(store.read("owner", first)).rejects.toThrow(unavailable);
      await expect(fs.readFile(linked)).resolves.toEqual(PNG);
      await fs.unlink(linked);

      const outside = path.join(root, "outside.png");
      await fs.writeFile(outside, PNG, { mode: 0o600 });
      await fs.unlink(first.path);
      await fs.symlink(outside, first.path);
      await expect(store.read("owner", first)).rejects.toThrow(unavailable);
      await expect(fs.readFile(outside)).resolves.toEqual(PNG);
      await expect(store.read("other", second)).resolves.toMatchObject({
        bytes: PNG,
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
);

it.skipIf(process.platform === "win32")(
  "recovers a completed image whose staging link survived an interruption",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-chat-output-")
    );
    const directory = path.join(root, "outputs");
    const store = new NativeChatOutputs(directory);
    try {
      const owner = await store.prepare("owner");
      const image = await store.publish(owner, operationId, "image/png", PNG);
      const reopened = new NativeChatOutputs(directory);
      const scope = await reopened.prepare("owner");
      const stage = path.join(
        path.dirname(image.path),
        ".grida-export-d365c5fb-5833-48e9-a081-ae6d52c9b49c.tmp"
      );

      await fs.link(image.path, stage);
      await expect(reopened.read("owner", image)).resolves.toMatchObject({
        bytes: PNG,
      });
      await fs.link(image.path, stage);
      await expect(reopened.find(scope, operationId)).resolves.toEqual(image);
      await fs.link(image.path, stage);
      await expect(reopened.checkCapacity(scope)).resolves.toBeUndefined();
      await expect(fs.readdir(path.dirname(image.path))).resolves.toEqual([
        path.basename(image.path),
      ]);

      const abandoned = await fs.open(stage, "wx", 0o600);
      try {
        await abandoned.truncate(NativeChatOutputs.maxTotalBytes - PNG.length);
      } finally {
        await abandoned.close();
      }
      await expect(reopened.checkCapacity(scope)).rejects.toThrow(unavailable);
      expect((await fs.stat(stage)).size).toBe(
        NativeChatOutputs.maxTotalBytes - PNG.length
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
);

it("publishes an opaque named workflow file without treating it as an image", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "native-fx-file-"));
  try {
    const root = await fs.realpath(directory);
    const store = new NativeChatOutputs(path.join(root, "outputs"));
    const owner = await store.prepare("owner");
    const bytes = Buffer.from("{}");
    const source = {
      path: path.join(root, "manifest"),
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    await fs.writeFile(source.path, bytes);
    const published = await store.publishFile(owner, operationId, {
      ...source,
      mediaType: "application/octet-stream",
    });
    expect(published.path).toMatch(/\.bin$/);
    await expect(store.read("owner", published)).resolves.toMatchObject({
      bytes,
    });
    await expect(
      store.publishFile(owner, operationId, {
        ...source,
        mediaType: "image/png",
      })
    ).rejects.toThrow(unavailable);
    await expect(store.read("another", published)).rejects.toThrow(unavailable);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
