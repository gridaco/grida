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
