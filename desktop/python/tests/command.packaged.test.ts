import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { desktopCommands } from "../../src/main/desktop-commands";
import { runPackagedCommand } from "../../src/main/packaged-command-fixture";

const resourcesPath = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES;
let bundledCommands: ReturnType<typeof desktopCommands>;
describe.runIf(!!resourcesPath && process.platform !== "win32")(
  "Managed Python in packaged Chat",
  () => {
    beforeAll(async () => {
      // Copy only the installed Python payload. Neither media program exists here.
      const resources = await fs.mkdtemp(
        path.join(os.homedir(), "python-only-")
      );
      await fs.cp(
        path.join(resourcesPath!, "managed-python"),
        path.join(resources, "managed-python"),
        { recursive: true }
      );
      bundledCommands = desktopCommands(resources);
      return () => fs.rm(resources, { force: true, recursive: true });
    });

    it("advertises Python and runs a script in an ordinary project without media commands", async () => {
      await runPackagedCommand({
        resourcesPath: resourcesPath!,
        bundledCommands,
        command: {
          cmd: 'grida-python -c \'import csv, os; assert "GRIDA_FX_PYTHON" not in os.environ; print(sum(map(int, next(csv.reader(["10,20"])))))\'',
          access: "read",
        },
        inspectInstructions: (text) => {
          expect(text).toMatch(/^- desktop-python: .*grida-python/m);
          expect(text).not.toMatch(/^- desktop-(fx|film):/m);
        },
        verify: ({ content: [output] }) => expect(output).toMatch(/^30\r?$/m),
      });
    }, 45000);

    it("reviews one shared package change and reuses the wheel across workspaces", async () => {
      expect.hasAssertions();
      const wheel = "standalone_wheel-1.0.0-py3-none-any.whl";
      execFileSync(
        path.join(resourcesPath!, "managed-python", "grida-python"),
        [
          "-c",
          'import runpy, sys; from pathlib import Path; runpy.run_path(sys.argv[1])["wheel"](Path.home(), "standalone_wheel")',
          fileURLToPath(new URL("test_runtime.py", import.meta.url)),
        ],
        { env: { HOME: os.homedir(), PATH: "/usr/bin:/bin" }, timeout: 15_000 }
      );
      const install = `install "$HOME/${wheel}"`;
      const absent =
        'import importlib.util; assert importlib.util.find_spec("standalone_wheel") is None';

      // Each call starts a new Chat host with an independent project.
      await changePackages(install, "decline");
      await checkImport(absent);
      await changePackages(install);
      await runPackagedCommand({
        resourcesPath: resourcesPath!,
        bundledCommands,
        command: {
          cmd: "grida-python list",
          access: "read",
          yield_time_ms: 15_000,
        },
        verify: ({ content: [output] }) => {
          expect(output).toMatch(/standalone-wheel\s+1\.0\.0\s+shared/);
          expect(output).not.toMatch(/^grida\s+/m);
        },
      });
      await checkImport(`from pathlib import Path
import standalone_wheel as package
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
      await checkImport(
        'import os, subprocess, sys; subprocess.run([sys.executable, "-I", "-B", "-c", "import standalone_wheel"], env={**os.environ, "HOME": "/nonexistent"}, check=True)'
      );
      await changePackages("uninstall standalone-wheel");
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
            bundledCommands,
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
                new URL("probe.py", import.meta.url),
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
    bundledCommands,
    command: {
      cmd: `grida-python ${args}`,
      access: "read_write",
      directory: "python-packages",
      yield_time_ms: 30_000,
    },
    approval: {
      decision,
      destinations,
      root: path.join(os.homedir(), ".grida-python"),
    },
  });
}

function checkImport(script: string) {
  return runPackagedCommand({
    resourcesPath: resourcesPath!,
    bundledCommands,
    command: {
      cmd: `grida-python -c '${script}'`,
      access: "read_write",
      yield_time_ms: 30_000,
    },
  });
}
