import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { SiteAssets } from "./site-assets.mjs";

let root, bucket, uploads, assets, local;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "grida-assets-"));
  bucket = new Map();
  uploads = 0;
  local = path.join(root, "public/www/reel.mp4");
  await mkdir(path.dirname(local), { recursive: true });
  await writeFile(local, "first cut");
  await writeFile(
    path.join(root, "assets.json"),
    JSON.stringify({ "home/reel": { url: "/www/reel.mp4" } })
  );
  assets = new SiteAssets({
    origin: "https://assets.test",
    manifest: path.join(root, "assets.json"),
    served: path.join(root, "public"),
    kept: path.join(root, "kept"),
    now: () => new Date("2026-12-27T00:00:00Z"),
    put: async (key, file) => {
      uploads++;
      bucket.set(`https://assets.test/${key}`, await readFile(file));
    },
    fetch: async (url) =>
      bucket.has(url)
        ? new Response(bucket.get(url))
        : new Response(null, { status: 404 }),
  });
});
afterEach(() => rm(root, { recursive: true }));

test("hosts a file by month, name and hash, and takes it out of the web app", async () => {
  assert.deepEqual(await assets.local(), [["home/reel", local]]);
  const { url, sha256, size } = await assets.push("home/reel", local);
  assert.equal(
    url,
    `https://assets.test/www/2026-12/home/reel.${sha256.slice(0, 12)}.mp4`
  );
  assert.equal(size, 9);
  assert.equal(existsSync(local), false);
  assert.equal(
    existsSync(path.join(root, "kept", new URL(url).pathname)),
    true
  );
  assert.deepEqual(await assets.local(), []);
  assert.deepEqual(await assets.check(), { hosted: 1, problems: [] });
});

test("a new cut gets a new address and the old one stays", async () => {
  const first = await assets.push("home/reel", local);
  const cut = path.join(root, "cut.mp4");
  await writeFile(cut, "second cut");
  const second = await assets.push("home/reel", cut);
  assert.notEqual(second.url, first.url);
  assert.ok(bucket.has(first.url));
  assert.ok(existsSync(cut), "a file outside the web app is left alone");
  assets.now = () => new Date("2027-03-01T00:00:00Z");
  assert.deepEqual(await assets.push("home/reel", cut), second);
  assert.equal(uploads, 2);
});

test("records nothing when visitors would not get the file", async () => {
  const before = await readFile(assets.manifest, "utf8");
  assets.put = async () => {};
  await assert.rejects(assets.push("home/reel", local), /answers 404/);
  assert.equal(await readFile(assets.manifest, "utf8"), before);
  assert.ok(existsSync(local));
});

test("tries again when the file could not be taken out of the web app", async () => {
  const before = JSON.parse(await readFile(assets.manifest, "utf8"));
  await writeFile(assets.kept, "in the way");
  await assert.rejects(assets.push("home/reel", local));
  assert.deepEqual(await assets.read(), before);
  assert.deepEqual(await assets.local(), [["home/reel", local]]);
  await rm(assets.kept);
  await assets.push("home/reel", local);
  assert.equal(existsSync(local), false);
  assert.equal(uploads, 1);
});

test("hosts a local file whose hash is already written down", async () => {
  const { sha256, size } = await assets.push("home/reel", local);
  await writeFile(local, "first cut");
  await writeFile(
    assets.manifest,
    JSON.stringify({ "home/reel": { url: "/www/reel.mp4", sha256, size } })
  );
  const { url } = await assets.push("home/reel", local);
  assert.ok(url.startsWith("https://assets.test/"));
});

test("check finds hosted files that are missing or changed", async () => {
  const { url } = await assets.push("home/reel", local);
  bucket.set(url, Buffer.from("other cut"));
  assert.match((await assets.check()).problems[0][1], /other bytes/);
  bucket.delete(url);
  assert.match((await assets.check()).problems[0][1], /404/);
});

test("refuses names and files that do not belong", async () => {
  await assert.rejects(assets.push("reel", local), /home\/reel/);
  await assert.rejects(assets.push("../a/reel", local), /home\/reel/);
  const script = path.join(root, "a.html");
  await writeFile(script, "<script>");
  await assert.rejects(assets.push("home/page", script), /not allowed/);
});
