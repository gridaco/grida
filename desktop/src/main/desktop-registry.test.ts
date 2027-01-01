// GRIDA-SEC-004 — exercise the helper protocol with real private pipes.
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DesktopRegistry } from "./desktop-registry";

describe.skipIf(process.platform === "win32")(
  "Desktop registry process",
  () => {
    let root: string;
    let binary: string;
    let registry: DesktopRegistry;
    const example = {
      id: "sample",
      name: "Sample",
      bytes: 2468,
      sha256: "a".repeat(64),
    };
    const assets = "https://examples.grida.co/assets/" + "b".repeat(64);
    const gallery = {
      ...example,
      description: "A short film",
      tags: ["title-sequence", "night"],
      thumbnailUrl: assets + "/thumbnail.webp",
      previewUrl: assets + "/preview.mp4",
      videoUrl: assets + "/film.mp4",
      durationSeconds: 4.25,
      fps: 29.97,
      width: 1920,
      height: 1080,
    };

    beforeEach(async () => {
      root = await mkdtemp(path.join(os.tmpdir(), "registry-pipes-"));
      await mkdir(path.join(root, "native-agent"), { mode: 0o700 });
      binary = path.join(root, "native-agent", "grida-desktop-registry");
      registry = new DesktopRegistry(root);
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    async function helper(script: string) {
      await writeFile(
        binary,
        `#!${process.execPath}
      const input = require("node:readline").createInterface({ input: process.stdin });
      input.on("line", line => {
        const request = JSON.parse(line);
        ${script}
      });
    `,
        { mode: 0o700 }
      );
    }

    it("sends only the selected release and the approved destination over stdin", async () => {
      await helper(`
      const fs = require("node:fs");
      fs.appendFileSync("requests", JSON.stringify({request, args: process.argv.slice(2), home: process.env.HOME}) + "\\n");
      console.log(JSON.stringify(request.action === "list"
        ? { examples: [${JSON.stringify({ ...gallery, projectUrl: assets + "/project.zip", source: "private" })}] }
        : { entrypoint: "nested/index" }));
      process.exit(0);
    `);
      const { signal } = new AbortController();
      const [selected] = await registry.list(signal);
      expect(selected).toStrictEqual(gallery);
      const destination = path.join(root, "New project");
      const parent = { device: "123", inode: "456" };
      await expect(
        registry.install(selected, destination, parent, signal)
      ).resolves.toEqual({
        kind: "installed",
        entrypoint: "nested/index",
      });
      const data = await readFile(
        path.join(root, "native-agent", "requests"),
        "utf8"
      );
      expect(
        data
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      ).toEqual([
        { args: [], request: { action: "list" } },
        {
          args: [],
          request: {
            action: "install",
            id: example.id,
            sha256: example.sha256,
            destination,
            parent,
          },
        },
      ]);
    });

    it("drops invalid gallery fields independently without normalizing untrusted media URLs", async () => {
      const rows = [
        {
          ...example,
          description: "x".repeat(513),
          tags: [null, " ", "a\nb", "x".repeat(65)],
          thumbnailUrl: gallery.videoUrl,
          previewUrl: gallery.thumbnailUrl,
          videoUrl: gallery.previewUrl,
          durationSeconds: -1,
          width: 1.5,
          height: Number.MAX_SAFE_INTEGER + 1,
          fps: "24",
        },
        {
          ...example,
          id: "alternate",
          tags: "night",
          description: "a\nb",
          thumbnailUrl: gallery.thumbnailUrl.replace(
            "https://",
            "https://other@"
          ),
          previewUrl: gallery.previewUrl + "?extra",
          videoUrl: gallery.videoUrl.replace("/assets/", "/other/../assets/"),
          width: 0,
          fps: 0,
        },
        {
          ...example,
          id: "untrusted",
          description: "  ",
          thumbnailUrl: gallery.thumbnailUrl.replace(
            "b".repeat(64),
            "B".repeat(64)
          ),
          previewUrl: gallery.previewUrl.replace(
            "examples.grida.co",
            "examples.grida.co.invalid"
          ),
          videoUrl: gallery.videoUrl.replace("https:", "http:"),
          durationSeconds: 0,
        },
        {
          ...example,
          id: "partial",
          tags: [
            " night ",
            "night",
            null,
            "a",
            "b",
            "c",
            "d",
            "e",
            "f",
            "g",
            "h",
          ],
          thumbnailUrl: gallery.thumbnailUrl,
          previewUrl: gallery.previewUrl + "#fragment",
          videoUrl: gallery.videoUrl.replace(".co/", ".co:443/"),
        },
      ];
      await helper(`
        console.log(JSON.stringify({examples: ${JSON.stringify(rows)}}));
        process.exit(0);
      `);
      await expect(
        registry.list(new AbortController().signal)
      ).resolves.toStrictEqual([
        example,
        { ...example, id: "alternate" },
        { ...example, id: "untrusted" },
        {
          ...example,
          id: "partial",
          tags: ["night", "a", "b", "c", "d", "e", "f", "g"],
          thumbnailUrl: gallery.thumbnailUrl,
        },
      ]);
    });

    it.each([undefined, 0, 1.25, Number.MAX_SAFE_INTEGER + 1, "123"])(
      "requires a positive safe integer for project ZIP bytes, received %s",
      async (bytes) => {
        await helper(`
          console.log(JSON.stringify({examples: [${JSON.stringify({ ...example, bytes })}]}));
          process.exit(0);
        `);
        await expect(
          registry.list(new AbortController().signal)
        ).rejects.toThrow("Example registry unavailable");
      }
    );

    it("closes the input pipe to cancel an in-flight operation", async () => {
      await helper(`
      require("node:fs").writeFileSync("started", "");
      input.on("close", () => {
        require("node:fs").writeFileSync("cancelled", "done");
        process.exit(0);
      });
    `);
      const controller = new AbortController();
      const pending = registry.list(controller.signal);
      await expect
        .poll(async () =>
          readFile(path.join(root, "native-agent", "started"), "utf8").catch(
            () => null
          )
        )
        .toBe("");
      controller.abort();
      await expect(pending).rejects.toThrow("Example registry unavailable");
      expect(
        await readFile(path.join(root, "native-agent", "cancelled"), "utf8")
      ).toEqual("done");
    });

    it("refuses an executable alias or an invalid catalog response", async () => {
      const { signal } = new AbortController();
      await symlink(process.execPath, binary);
      await expect(registry.list(signal)).rejects.toThrow(
        "Example registry unavailable"
      );
      await rm(binary);
      await helper(`
      console.log(JSON.stringify({examples:[{id:"../path", name:"Bad", bytes: 1, sha256:"a".repeat(64)}]}));
      process.exit(0);
    `);
      await expect(registry.list(signal)).rejects.toThrow(
        "Example registry unavailable"
      );
    });
  }
);
