import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import manifest from "./assets.json";

type Entry = { url: string; sha256?: string; size?: number };

const HOSTED =
  /^https:\/\/assets\.grida\.co\/www\/\d{4}-\d{2}\/[a-z0-9-]+\/[a-z0-9-]+\.([0-9a-f]{12})\.[a-z0-9]+$/;
const entries = Object.entries<Entry>(manifest);
const local = entries.filter(([, { url }]) => url.startsWith("/"));
const hosted = entries.filter(([, { url }]) => !url.startsWith("/"));

describe("SiteAssets", () => {
  it("has every file that the web app serves itself", () => {
    const missing = local.filter(
      ([, { url }]) => !existsSync(path.join(__dirname, "../public", url))
    );
    expect(missing).toEqual([]);
  });

  it("names each hosted file by its own hash", () => {
    const wrong = hosted.filter(
      ([, { url, sha256 = "", size = 0 }]) =>
        HOSTED.exec(url)?.[1] !== sha256.slice(0, 12) ||
        sha256.length !== 64 ||
        size <= 0
    );
    expect(wrong).toEqual([]);
  });
});
