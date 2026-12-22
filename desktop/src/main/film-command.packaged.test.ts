import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { FilmCommand } from "./film-command";
import { resolveFilmHost, supportsFilm } from "../../film-extension.mjs";
import {
  type CommandOutcome,
  runPackagedCommand,
  hostHasAppleSiliconMetal,
} from "./packaged-command-fixture";

const resourcesPath = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES;

// Keep the render case. Film Chat needs to render frames under Default
// access. Inspect and validate passed in the affected release, so exercise
// the GPU through the packaged command and check the resulting pixels.
// https://github.com/gridaco/grida/issues/1232
it
  .runIf(
    !!resourcesPath &&
      process.platform !== "win32" &&
      supportsFilm(process.platform, process.arch)
  )
  .for([
    {
      name: "inspects and validates a Film project",
      command: {
        cmd: "command -v nothing && nothing inspect . && nothing check .",
        access: "read",
      },
      verify: verifyInspection,
    },
    {
      name: "renders a Film frame through Seatbelt",
      command: {
        cmd: "nothing render . --frames 1 --out frames",
        access: "read_write",
      },
      requiresMetal: true,
      verify: verifyRender,
    },
  ])(
  "$name with the packaged Nothing CLI in Default Chat",
  { timeout: 45_000 },
  async ({ command, requiresMetal, verify }, { skip }) => {
    skip(
      requiresMetal === true &&
        (process.platform !== "darwin" || process.arch !== "arm64"),
      "Metal rendering requires macOS on Apple Silicon"
    );
    expect.hasAssertions();
    await runPackagedCommand({
      resourcesPath: resourcesPath!,
      bundledCommands: async () => {
        const host = await resolveFilmHost({
          isPackaged: true,
          resourcesPath: resourcesPath!,
        });
        const film = await FilmCommand.resolve(host);
        if (!film) throw new Error("The packaged Film CLI was not admitted.");
        return [film];
      },
      command,
      prepare: async (cwd, scratch) => {
        if (requiresMetal) {
          skip(
            !hostHasAppleSiliconMetal(scratch),
            "Host does not expose native Apple Silicon Metal"
          );
        }
        await fs.writeFile(
          path.join(cwd, "composition.timeline"),
          "#timeline 0.9\ncomposition fps 24/1 size 160x90\n[0,48) V1 scene.nothing\n"
        );
        await fs.writeFile(
          path.join(cwd, "scene.nothing"),
          '<scene background="#FF0000FF"/>'
        );
      },
      verify,
    });
  }
);

function verifyInspection({ content: [transcript] }: CommandOutcome) {
  expect(transcript).toMatch(
    /^\/.*\/grida-command-runtime-[^/]+\/bin\/nothing\r?$/m
  );
  expect(transcript).toMatch(/^\s+"duration": 48,?\r?$/m);
  const validation = transcript.match(/^\{.*"detail_files".*\}\r?$/m);
  expect(JSON.parse(validation?.[0] ?? "null")).toMatchObject({
    detail_files: { "scene.nothing": "scene.nothing" },
    missingFamilies: [],
  });
}

function verifyRender({ structured }: CommandOutcome, cwd: string) {
  expect(structured).toMatchObject({
    backend: "seatbelt",
    completion: { kind: "exited", code: 0 },
  });
  const frame = path.join(cwd, "frames", "000-f0001.png");
  expect(readFrame(frame)).toEqual({
    width: 160,
    height: 90,
    rgba: [1, 0, 0, 1],
  });
}

function readFrame(frame: string): unknown {
  const script = `
    ObjC.import("AppKit");
    function run([file]) {
      const image = $.NSBitmapImageRep.imageRepWithContentsOfFile(file);
      const width = Number(image.pixelsWide);
      const height = Number(image.pixelsHigh);
      const pixel = image.colorAtXY(Math.floor(width / 2), Math.floor(height / 2));
      return JSON.stringify({
        width, height,
        rgba: [pixel.redComponent, pixel.greenComponent, pixel.blueComponent, pixel.alphaComponent],
      });
    }
  `;
  return JSON.parse(
    execFileSync(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", script, frame],
      {
        encoding: "utf8",
        timeout: 10_000,
      }
    )
  );
}
