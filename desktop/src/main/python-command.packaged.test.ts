import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

    it("reviews one shared package change and reuses the wheel across workspaces", async () => {
      expect.hasAssertions();
      // Use the same wheel as the native proxy regression without starting
      // its test registry. No package index or system Python is needed.
      const registry = fileURLToPath(
        new URL(
          "../../../crates/grida-agent/src/processes/network/package_registry.py",
          import.meta.url
        )
      );
      const wheel = "grida_proxy_wheel-1.0.0-py3-none-any.whl";
      const bytes = execFileSync(
        path.join(resourcesPath!, "managed-python", "grida-python"),
        [
          "-c",
          'import runpy, sys; sys.stdout.buffer.write(runpy.run_path(sys.argv[1])["python_wheel"]())',
          registry,
        ],
        { env: { HOME: os.homedir(), PATH: "/usr/bin:/bin" }, timeout: 15_000 }
      );
      await fs.writeFile(path.join(os.homedir(), wheel), bytes, { flag: "wx" });
      const install = `install "$HOME/${wheel}"`;
      const absent =
        'import importlib.util; assert importlib.util.find_spec("grida_proxy_wheel") is None';

      // Each call starts a new Chat host with an independent project.
      await changePackages(install, "decline");
      await checkImport(absent);
      await changePackages(install);
      await runPackagedCommand({
        resourcesPath: resourcesPath!,
        command: {
          cmd: "grida-python list",
          access: "read",
          yield_time_ms: 15_000,
        },
        verify: ({ content: [output] }) => {
          expect(output).toMatch(/grida-proxy-wheel\s+1\.0\.0/);
        },
      });
      await checkImport(`from pathlib import Path
import grida_proxy_wheel as package
assert package.value == 1
root = Path.home() / ".grida-python"
assert Path(package.__file__).is_relative_to(root)
try:
    (root / "unapproved.txt").touch()
except OSError as error:
    import errno
    assert error.errno in (errno.EACCES, errno.EPERM, errno.EROFS), error
else:
    raise AssertionError("Ordinary workspace commands can modify shared packages")`);
      await changePackages("uninstall grida-proxy-wheel");
      await checkImport(absent);
    }, 120_000);

    it.runIf(process.env.GRIDA_DESKTOP_TEST_PYPI === "1")(
      "loads a native wheel after separate PyPI index and artifact approvals",
      async () => {
        expect.hasAssertions();
        await changePackages("install numpy==2.5.5", "approve_once", [
          "pypi.org",
          "files.pythonhosted.org",
        ]);
        await checkImport(
          "import numpy as np; assert np.arange(6).mean() == 2.5"
        );
      },
      90_000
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

function changePackages(
  args: string,
  decision: "approve_once" | "decline" = "approve_once",
  destinations?: string[]
) {
  return runPackagedCommand({
    resourcesPath: resourcesPath!,
    command: {
      cmd: `grida-python ${args}`,
      access: "read_write",
      directory: "python-packages",
      yield_time_ms: 30_000,
    },
    packageApproval: { decision, destinations },
  });
}

function checkImport(script: string) {
  return runPackagedCommand({
    resourcesPath: resourcesPath!,
    command: {
      cmd: `grida-python -c '${script}'`,
      access: "read_write",
      yield_time_ms: 30_000,
    },
  });
}

async function verifyFilmProject(read: (file: string) => Promise<string>) {
  expect(JSON.parse(await read("inspection.json"))).toMatchObject({
    duration: 48,
    placements: [{ name: "shot-0.nothing" }, { name: "shot-1.nothing" }],
  });
  expect(JSON.parse(await read("check.json"))).toMatchObject({
    details: ["shot-0.nothing", "shot-1.nothing"],
  });
}
