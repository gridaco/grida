import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { AcpTranscriptImages } from "./acp-transcript-images";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);
const hash = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
const digest = hash(png);
const peer = "01234567-89ab-7def-8123-456789abcdef";
const name = () => `exec-${randomUUID()}.png`;

async function fixture() {
  const home = await mkdtemp(join(await realpath(tmpdir()), "grida-images-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, ".codex", "generated_images", peer);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, name());
  const recover = (id = peer, retained = digest) =>
    AcpTranscriptImages.recoverCodexReferences(id, new Set([retained]), home);
  return { home, directory, path, recover };
}

describe.runIf(process.platform !== "win32")(
  "AcpTranscriptImages.recoverCodexReferences",
  () => {
    it("matches only retained bytes in the exact session and returns fingerprints", async () => {
      const { path, recover } = await fixture();
      await writeFile(path, png, { mode: 0o644 });
      expect(await recover()).toEqual(new Map([[digest, hash(path)]]));
      expect(await recover(peer, hash("different image"))).toEqual(new Map());
      expect(await recover(`../${peer}`)).toEqual(new Map());
      expect(await recover(peer.toUpperCase())).toEqual(new Map());
      expect(await recover(randomUUID())).toEqual(new Map());
    });

    it("rejects ambiguous names, even when the same image occurs three times", async () => {
      const { directory, recover } = await fixture();
      for (let i = 0; i < 3; i++)
        await writeFile(join(directory, name()), png, { mode: 0o600 });
      expect(await recover()).toEqual(new Map());
    });

    it("ignores unrelated names and rejects linked files and linked parents", async () => {
      const { home, directory, path, recover } = await fixture();
      const source = join(directory, "unrelated.png");
      await writeFile(source, png, { mode: 0o600 });
      expect(await recover()).toEqual(new Map());
      await symlink(source, path);
      await link(source, join(directory, name()));
      expect(await recover()).toEqual(new Map());
      await writeFile(join(directory, name()), png, { mode: 0o600 });
      const original = join(home, ".codex");
      const moved = join(home, "other");
      await rename(original, moved);
      await symlink(moved, original);
      expect(await recover()).toEqual(new Map());
    });

    it("refuses writable-by-others files and drops partial scans over budget", async () => {
      const { directory, path, recover } = await fixture();
      await writeFile(path, png);
      await chmod(path, 0o666);
      expect(await recover()).toEqual(new Map());
      await chmod(path, 0o600);
      for (let i = 0; i < 32; i++)
        await writeFile(join(directory, String(i)), "");
      expect(await recover()).toEqual(new Map());
    });

    it("requires a bounded PNG even for a matching digest", async () => {
      const { path, recover } = await fixture();
      const invalid = Buffer.alloc(100);
      await writeFile(path, invalid, { mode: 0o600 });
      expect(await recover(peer, hash(invalid))).toEqual(new Map());
      await writeFile(path, png);
      await truncate(path, 6 * 1024 * 1024 + 1);
      const padded = createHash("sha256")
        .update(png)
        .update(Buffer.alloc(6 * 1024 * 1024 + 1 - png.length))
        .digest("hex");
      expect(await recover(peer, padded)).toEqual(new Map());
    });
  }
);
