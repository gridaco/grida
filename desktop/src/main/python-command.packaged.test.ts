import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { supportsFilm } from "../../film-extension.mjs";
import { versions } from "../../scripts/python.lock.json";
import {
  hostHasAppleSiliconMetal,
  runPackagedCommand,
} from "./packaged-command-fixture";

const resourcesPath = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES;
const film = supportsFilm(process.platform, process.arch);
const fixtures = new URL("../../scripts/fixtures/python/", import.meta.url);

describe.runIf(!!resourcesPath && process.platform !== "win32")(
  "Managed Python in packaged Chat",
  () => {
    it("resizes images through local FX and generates an editable cut without host Python", async () => {
      await runPackagedCommand({
        resourcesPath: resourcesPath!,
        command: {
          access: "read_write",
          yield_time_ms: 30_000,
          cmd: [
            "set -e",
            'export PATH="$PWD/.venv/bin:$PATH" VIRTUAL_ENV="$PWD/.venv"',
            'export PYTHONHOME="$PWD/.venv" PYTHONPATH="$PWD/.venv"',
            "export GRIDA_FX_BIN=/missing GRIDA_FX_PYTHON=/missing",
            "command -v grida-python",
            "grida-python make_video.py original",
            "sed 's/Rose/Hand edit/' original/shot-0.nothing > edited.nothing",
            "mv edited.nothing original/shot-0.nothing",
            "printf 'Dawn,#ff0000ff\\nCitrus,#00ff0080\\n' > products.csv",
            "grida-python make_video.py revision",
            'test "$(command -v python3)" = "$PWD/.venv/bin/python3"',
            ...(film
              ? [
                  "nothing inspect revision > inspection.json",
                  "nothing check revision > check.json",
                ]
              : []),
          ].join("\n"),
        },
        prepare: async (cwd) => {
          await fs.cp(fixtures, cwd, { recursive: true });
          const bin = path.join(cwd, ".venv", "bin");
          await fs.mkdir(bin, { recursive: true });
          for (const name of ["python", "python3"]) {
            await fs.writeFile(path.join(bin, name), "#!/bin/sh\nexit 53\n", {
              mode: 0o700,
            });
          }
          await fs.writeFile(
            path.join(cwd, ".venv", "sitecustomize.py"),
            "raise SystemExit(54)\n"
          );
        },
        verify: async ({ content: [transcript], structured }, cwd) => {
          expect(structured).toMatchObject({
            backend: process.platform === "darwin" ? "seatbelt" : "bubblewrap",
            completion: { kind: "exited", code: 0 },
          });
          expect(transcript).toMatch(
            /^\/.*\/grida-command-runtime-[^/]+\/bin\/grida-python\r?$/m
          );
          expect(
            transcript
              .split("\n")
              .filter((line) => line.startsWith('{"python"'))
              .map((line) => JSON.parse(line))
          ).toEqual([versions, versions]);
          const read = (file: string) =>
            fs.readFile(path.join(cwd, file), "utf8");
          expect(await read("original/shot-0.nothing")).toContain("Hand edit");
          expect(await read("revision/shot-0.nothing")).toContain(
            ">Dawn</text>"
          );
          expect(await read("revision/shot-1.nothing")).toContain(
            ">Citrus</text>"
          );
          expect(await read("revision/composition.timeline")).toContain(
            "[0,24) V1 shot-0.nothing\n[24,48) V1 shot-1.nothing"
          );
          if (film) await verifyFilmProject(read);
        },
      });
    }, 60_000);

    it.runIf(film && process.platform === "darwin")(
      "renders the generated shots on Apple Silicon with only bundled commands on PATH",
      async ({ skip }) => {
        await runPackagedCommand({
          resourcesPath: resourcesPath!,
          command: {
            access: "read_write",
            yield_time_ms: 30_000,
            cmd: [
              "launcher=$(command -v grida-python)",
              'export PATH="${launcher%/*}"',
              "grida-python make_video.py cut",
              "nothing render cut --frames 0,24 --out frames",
              "grida-python check_frames.py",
            ].join(" && "),
          },
          prepare: async (cwd, scratch) => {
            skip(
              !hostHasAppleSiliconMetal(scratch),
              "Host does not expose native Apple Silicon Metal"
            );
            await fs.cp(fixtures, cwd, { recursive: true });
          },
          verify: ({ structured }) => {
            expect(structured).toMatchObject({
              backend: "seatbelt",
              completion: { kind: "exited", code: 0 },
            });
          },
        });
      },
      60_000
    );

    it.each(["plan", "act"] as const)(
      "confines writes and raw networking in %s and retains only running work",
      async (mode) => {
        const server = createServer((socket) => socket.end());
        server.listen(0, "127.0.0.1");
        try {
          await once(server, "listening");
          const address = server.address();
          if (!address || typeof address === "string")
            throw new Error("Missing fixture port");
          await runPackagedCommand({
            resourcesPath: resourcesPath!,
            mode,
            retainUntilStop: mode === "act",
            command: {
              cmd: `grida-python probe.py ${mode} ${address.port}`,
              ...(mode === "act"
                ? { access: "read_write", yield_time_ms: 250 }
                : { access: "read" }),
            },
            prepare: (cwd) =>
              fs.copyFile(
                new URL("probe.py", fixtures),
                path.join(cwd, "probe.py")
              ),
            verify: async (_result, cwd) => {
              if (mode === "act") {
                await vi.waitFor(
                  () => fs.access(path.join(cwd, "running.txt")),
                  { timeout: 10_000 }
                );
              }
              expect(await fs.readdir(cwd)).not.toContain("unapproved.txt");
            },
          });
        } finally {
          server.close();
        }
      },
      45_000
    );
  }
);

async function verifyFilmProject(read: (file: string) => Promise<string>) {
  expect(JSON.parse(await read("inspection.json"))).toMatchObject({
    duration: 48,
    placements: [{ name: "shot-0.nothing" }, { name: "shot-1.nothing" }],
  });
  expect(JSON.parse(await read("check.json"))).toMatchObject({
    details: ["shot-0.nothing", "shot-1.nothing"],
  });
}
