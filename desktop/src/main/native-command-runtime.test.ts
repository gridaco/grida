import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FxExtension } from "./fx-extension";
import { pinExecutable } from "./native-agent-hooks";
import { NativeCommandRuntime } from "./native-command-runtime";

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "Packaged command resources",
  () => {
    it("projects only the pinned executable and required helper outside the denied install", async () => {
      const { root, install, resources, workspace } = await createFixture();
      try {
        const command = await FxExtension.command(resources);
        if (!command) throw new Error("missing FX command");
        const commands = [{ ...command, bundledSkill: command.extension }];
        const first = await NativeCommandRuntime.prepare(
          resources,
          workspace,
          [install],
          commands
        );
        const second = await NativeCommandRuntime.prepare(
          resources,
          workspace,
          [install],
          commands
        );
        expect(first).toEqual(second);
        const directory = first.programs!.bin;
        expect(first.bundledRuntime).toEqual({
          directory: path.dirname(directory),
          revision: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        expect(first.programs).toEqual({
          bin: directory,
          bundledSkills: ["desktop-fx"],
          runtimePaths: [directory],
        });
        expect(first.helper.path.startsWith(install + path.sep)).toBe(false);
        expect(directory.startsWith(install + path.sep)).toBe(false);
        expect(await fs.readdir(directory)).toEqual(["grida-fx"]);
        expect(
          (await fs.stat(path.join(directory, "grida-fx"))).mode & 0o777
        ).toBe(0o500);
        expect(await fs.readdir(path.dirname(directory))).toEqual([
          "agent-kit-sandbox-helper",
          "bin",
        ]);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it("exposes only command names and verifies every private runtime file", async () => {
      const { root, install, resources, workspace } = await createFixture();
      try {
        const fx = await FxExtension.command(resources);
        if (!fx) throw new Error("missing FX command");
        const source = path.join(resources, "film", "native");
        await fs.mkdir(path.join(source, "lib"), { recursive: true });
        await fs.writeFile(path.join(source, "nothing"), "Film engine", {
          mode: 0o755,
        });
        const files = await Promise.all(
          [
            "ffmpeg",
            "ffprobe",
            "lib/libcodec.dylib",
            "nothing-runtime.json",
          ].map(async (relativePath) => {
            const executable = relativePath.startsWith("ff");
            const location = path.join(source, relativePath);
            await fs.writeFile(location, relativePath, {
              mode: executable ? 0o755 : 0o644,
            });
            return {
              ...(await NativeCommandRuntime.pinFile(location, executable)),
              relativePath,
              executable,
            };
          })
        );
        const film = {
          ...(await pinExecutable(path.join(source, "nothing"))),
          files,
        };
        const commands = [{ ...fx, bundledSkill: fx.extension }, film];
        const { programs, bundledRuntime } = await NativeCommandRuntime.prepare(
          resources,
          workspace,
          [install],
          commands
        );
        const { bin, bundledSkills, runtimePaths } = programs!;
        expect(bundledSkills).toEqual(["desktop-fx"]);
        expect(await fs.readdir(bin)).toEqual(["grida-fx", "nothing"]);
        const executable = await fs.realpath(path.join(bin, "nothing"));
        const runtime = path.dirname(executable);
        expect(runtimePaths).toEqual([
          bin,
          path.join(path.dirname(bin), "runtime"),
        ]);
        const reordered = await NativeCommandRuntime.prepare(
          resources,
          workspace,
          [install],
          [...commands].reverse()
        );
        expect(reordered.bundledRuntime).toEqual(bundledRuntime);
        expect(executable.startsWith(runtimePaths[1]! + path.sep)).toBe(true);
        for (const file of files) {
          const copy = path.join(runtime, file.relativePath);
          expect(await fs.readFile(copy, "utf8")).toBe(file.relativePath);
          expect((await fs.stat(copy)).mode & 0o777).toBe(
            file.executable ? 0o500 : 0o400
          );
        }

        const probe = path.join(runtime, "ffprobe");
        await fs.chmod(probe, 0o700);
        await fs.writeFile(probe, "changed");
        await fs.chmod(probe, 0o500);
        await expect(
          NativeCommandRuntime.prepare(
            resources,
            workspace,
            [install],
            commands
          )
        ).rejects.toThrow("native_command_runtime_file_changed");
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it("pins projected configuration and detects changes on reuse", async () => {
      const { root, install, resources, workspace } = await createFixture();
      try {
        const command = await FxExtension.command(resources);
        if (!command) throw new Error("missing command");
        const project = (text: string) =>
          NativeCommandRuntime.prepare(
            resources,
            workspace,
            [install],
            [
              {
                ...command,
                files: [{ relativePath: "settings", text, executable: false }],
              },
            ]
          );
        const first = await project("one");
        const second = await project("two");
        expect(second.bundledRuntime?.revision).not.toBe(
          first.bundledRuntime?.revision
        );
        const executable = await fs.realpath(
          path.join(first.programs!.bin, path.basename(command.path))
        );
        const settings = path.join(path.dirname(executable), "settings");
        expect(await fs.readFile(settings, "utf8")).toBe("one");
        expect((await fs.stat(settings)).mode & 0o777).toBe(0o400);
        await fs.chmod(settings, 0o600);
        await fs.writeFile(settings, "two");
        await fs.chmod(settings, 0o400);
        await expect(project("one")).rejects.toThrow(
          "native_command_runtime_file_changed"
        );
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it("rejects a private file that would escape the runtime directory", async () => {
      const { root, install, resources, workspace } = await createFixture();
      try {
        const command = await FxExtension.command(resources);
        if (!command) throw new Error("missing FX command");
        const commands = [
          {
            ...command,
            files: [
              { ...command, executable: true, relativePath: "../ffmpeg" },
            ],
          },
        ];
        await expect(
          NativeCommandRuntime.prepare(
            resources,
            workspace,
            [install],
            commands
          )
        ).rejects.toThrow("native_command_runtime_inventory_invalid");
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it("keeps another Desktop process's projection available on exit", async () => {
      const { root, install, resources, workspace } = await createFixture();
      const previousExitListeners = new Set(process.listeners("exit"));
      try {
        const command = await FxExtension.command(resources);
        if (!command) throw new Error("missing FX command");
        // Reload the module so each simulated process owns its own cache and cleanup.
        vi.resetModules();
        const first = (await import("./native-command-runtime"))
          .NativeCommandRuntime;
        const exiting = await first.prepare(
          resources,
          workspace,
          [install],
          [command]
        );
        const exit = process
          .listeners("exit")
          .find((listener) => !previousExitListeners.has(listener));
        if (!exit) throw new Error("missing projection cleanup");

        vi.resetModules();
        const second = (await import("./native-command-runtime"))
          .NativeCommandRuntime;
        const surviving = await second.prepare(
          resources,
          workspace,
          [install],
          [command]
        );

        process.removeListener("exit", exit);
        exit(0);
        await expect(fs.stat(exiting.helper.path)).rejects.toMatchObject({
          code: "ENOENT",
        });
        await expect(
          second.prepare(resources, workspace, [install], [command])
        ).resolves.toEqual(surviving);
        expect(surviving.programs!.bin).not.toBe(exiting.programs!.bin);
        expect(surviving.bundledRuntime?.revision).toBe(
          exiting.bundledRuntime?.revision
        );
        expect(surviving.bundledRuntime?.directory).not.toBe(
          exiting.bundledRuntime?.directory
        );

        await fs.writeFile(command.path, "updated FX engine");
        const updated = await FxExtension.command(resources);
        if (!updated) throw new Error("missing updated FX command");
        const revised = await second.prepare(
          resources,
          workspace,
          [install],
          [updated]
        );
        expect(revised.bundledRuntime?.revision).not.toBe(
          surviving.bundledRuntime?.revision
        );
      } finally {
        for (const listener of process.listeners("exit")) {
          if (previousExitListeners.has(listener)) continue;
          process.removeListener("exit", listener);
          listener(0);
        }
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  }
);

async function createFixture() {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "grida-carrier-"))
  );
  const install = path.join(root, "app");
  const resources = path.join(install, "resources");
  const workspace = path.join(root, "workspace");
  const carrier = path.join(resources, "bundled-programs");
  const sourceBin = path.join(carrier, "bin");
  const sourceHelper = path.join(resources, "native-agent");
  await fs.mkdir(workspace);
  await fs.mkdir(sourceBin, { recursive: true });
  await fs.mkdir(sourceHelper);
  await fs.writeFile(
    path.join(sourceHelper, "agent-kit-sandbox-helper"),
    "sandbox helper",
    { mode: 0o755 }
  );
  await fs.writeFile(path.join(sourceBin, "grida-fx"), "FX engine", {
    mode: 0o755,
  });
  await fs.writeFile(path.join(carrier, "fx-version"), "0.9.0\n");
  await fs.writeFile(path.join(resources, "app.asar"), "application");
  return { root, install, resources, workspace };
}
