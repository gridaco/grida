import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  versions,
  interpreter,
  standardLibrary,
  sitePackages,
} from "../layout.mjs";
import { desktopCommands } from "../../src/main/desktop-commands";
import { NativeCommandProfiles } from "../../src/main/native-agent-command-profile";
import { PythonCommand } from "../command";

const moduleName = sitePackages + "nothing/__init__.py";
const library = sitePackages + "PIL/.dylibs/libjpeg.dylib";
const bodies = {
  [interpreter]: `#!/bin/sh
printf '%s\\n' "$GRIDA_FX_BIN" "$GRIDA_FX_PYTHON" "$@" "\${PYTHONHOME:-clean}" "\${PYTHONPATH:-clean}"
`,
  [standardLibrary]: "stdlib",
  [sitePackages + "grida/fx/__init__.py"]: "# FX SDK",
  [sitePackages + "PIL/Image.py"]: "# Pillow",
  [moduleName]: "# Python module",
  [sitePackages + "grida-" + versions.grida + ".dist-info/METADATA"]:
    "Name: grida",
  "bin/uv": "#!/bin/sh\nexit 0\n",
  [sitePackages + "sitecustomize.py"]: "# managed site",
  [sitePackages + "grida_packages.py"]: "# package commands",
  [library]: "library",
};
const manifest = {
  version: versions.python,
  platform: process.platform,
  arch: process.arch,
  files: Object.entries(bodies).map(([file, bytes]) => ({
    path: file,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  })),
};

describe.skipIf(process.platform === "win32")(
  "Managed Python admission",
  () => {
    let scratch: string;
    let resources: string;
    let root: string;
    let workspace: string;
    beforeEach(async () => {
      scratch = await fs.mkdtemp(
        path.join(await fs.realpath(os.tmpdir()), "python fixture ")
      );
      resources = path.join(scratch, "Grida.app", "Resources");
      root = path.join(resources, "managed-python");
      workspace = path.join(scratch, "workspace");
      await fs.mkdir(workspace);
      for (const [name, body] of Object.entries(bodies)) {
        const file = path.join(root, name);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, body, {
          mode: name === interpreter || name === "bin/uv" ? 0o755 : 0o644,
        });
      }
      const launcher = execFileSync("python3", [
        "-I",
        "python/distribution/build.py",
        "launcher",
        "--setup",
        "python/product/fx.sh",
      ]);
      await fs.writeFile(path.join(root, "grida-python"), launcher, {
        mode: 0o755,
      });
      await fs.writeFile(
        path.join(root, "inventory.json"),
        JSON.stringify(manifest)
      );
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await fs.rm(scratch, { recursive: true, force: true });
    });

    it("keeps shell Python, pip and FX defaults intact outside the explicit launcher", async () => {
      const helper = path.join(
        resources,
        "native-agent",
        "agent-kit-sandbox-helper"
      );
      const fx = path.join(resources, "bundled-programs");
      await fs.mkdir(path.dirname(helper));
      await fs.mkdir(path.join(fx, "bin"), { recursive: true });
      await fs.writeFile(helper, "sandbox", { mode: 0o755 });
      await fs.writeFile(path.join(fx, "bin", "grida-fx"), "engine", {
        mode: 0o755,
      });
      await fs.writeFile(path.join(fx, "fx-version"), versions.grida);
      const shell = {
        PATH: "/usr/bin:/bin",
        PYTHONHOME: "other",
        PYTHONPATH: "other",
      };
      const login = path.join(scratch, "login-shell");
      await fs.writeFile(
        login,
        "#!/bin/sh\nexec /usr/bin/env -i -0 PATH=/usr/bin:/bin PYTHONHOME=other PYTHONPATH=other\n",
        { mode: 0o700 }
      );
      vi.stubEnv("SHELL", login);
      // A supplied hooks profile avoids depending on a system bubblewrap install
      // in this launcher unit test. Packaged tests run with the native helper.
      const profile = await NativeCommandProfiles.launch(
        resources,
        workspace,
        {
          hooks: [],
          command: {
            helper: { path: helper, sha256: [] },
            hooksOnly: true,
            temporaryParent: scratch,
            runtimePaths: ["/usr/bin"],
          },
        },
        [resources],
        await desktopCommands(resources)()
      );
      expect(profile?.bundledSkills).toEqual(["desktop-fx", "desktop-python"]);
      expect(profile?.reviewDirectories).toMatchObject([
        { id: "python-packages" },
      ]);
      const bin = profile!.environment.PATH.split(path.delimiter)[0]!;
      expect(await fs.readdir(bin)).toEqual(["grida-fx", "grida-python"]);
      const { PATH, PYTHONHOME, PYTHONPATH } = profile!.environment;
      expect({ PATH, PYTHONHOME, PYTHONPATH }).toEqual({
        ...shell,
        PATH: bin + ":" + shell.PATH,
      });
      const projected = path.join(path.dirname(bin), "runtime", "grida-python");
      expect(await fs.readFile(path.join(projected, moduleName), "utf8")).toBe(
        bodies[moduleName]
      );
      const run = () =>
        execFileSync("grida-python", ["two words.py", "arg"], {
          cwd: workspace,
          env: profile!.environment,
          encoding: "utf8",
        })
          .trimEnd()
          .split("\n");
      expect(run()).toEqual([
        path.join(bin, "grida-fx"),
        path.join(projected, interpreter),
        "-I",
        "-B",
        "two words.py",
        "arg",
        "clean",
        "clean",
      ]);
      expect(await fs.readdir(workspace)).toEqual([]);
    });

    it.each(["absent", "incompatible"] as const)(
      "keeps Python available when FX is %s",
      async (state) => {
        if (state === "incompatible") {
          const carrier = path.join(resources, "bundled-programs");
          await fs.mkdir(path.join(carrier, "bin"), { recursive: true });
          await fs.writeFile(path.join(carrier, "bin", "grida-fx"), "engine", {
            mode: 0o700,
          });
          await fs.writeFile(path.join(carrier, "fx-version"), "0.0.1");
        }
        const load = desktopCommands(resources);
        const commands = await load();
        expect(await load()).toBe(commands);
        const python = commands.find(
          (command) => command.bundledSkill === "desktop-python"
        )!;
        expect(python.reviewDirectory?.id).toBe("python-packages");
        const files = python.files!.map((file) => file.relativePath);
        expect(files).toContain(interpreter);
        expect(files).toContain(moduleName);
        expect(files).toContain("bin/uv");
        expect(files).not.toContain(sitePackages + "grida/fx/__init__.py");
        expect(files).not.toContain(
          sitePackages + "grida-" + versions.grida + ".dist-info/METADATA"
        );
        expect(commands.some((c) => c.bundledSkill === "desktop-fx")).toBe(
          state === "incompatible"
        );
      }
    );

    it("admits a standalone distribution with no product SDKs", async () => {
      const files = manifest.files.filter(
        ({ path }) =>
          !path.startsWith(sitePackages) ||
          path.endsWith("sitecustomize.py") ||
          path.endsWith("grida_packages.py")
      );
      await fs.writeFile(
        path.join(root, "inventory.json"),
        JSON.stringify({ ...manifest, files })
      );
      expect(await PythonCommand.resolve(resources)).toMatchObject({
        bundledSkill: "desktop-python",
      });
    });

    it("omits damaged resources without failing unrelated chat commands", async () => {
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      await fs.writeFile(path.join(root, moduleName), "changed");
      expect(await PythonCommand.resolve(resources)).toBeUndefined();
      expect(warning).toHaveBeenCalled();
      await fs.writeFile(path.join(root, moduleName), bodies[moduleName]);
      const relocated = path.join(scratch, "Moved");
      await fs.rename(resources, relocated);
      expect(await PythonCommand.resolve(relocated)).toMatchObject({
        path: path.join(relocated, "managed-python", "grida-python"),
      });
      const actual = path.join(relocated, "managed-python", interpreter);
      await fs.rename(actual, actual + ".real");
      await fs.symlink(actual + ".real", actual);
      expect(await PythonCommand.resolve(relocated)).toBeUndefined();
    });

    it.each([
      { arch: "other" },
      { version: "3.12.0" },
      { files: manifest.files.slice(1) },
      { files: manifest.files.filter((item) => item.path !== "bin/uv") },
      {
        files: manifest.files.filter(
          (item) => item.path !== sitePackages + "grida_packages.py"
        ),
      },
      ...[
        "lib/../outside",
        "bin/pip",
        "/absolute",
        "lib/startup.pth",
        moduleName,
      ].map((name) => ({
        files: [...manifest.files, { path: name, sha256: "0".repeat(64) }],
      })),
    ])("rejects a malformed or incompatible inventory %#", async (change) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await fs.writeFile(
        path.join(root, "inventory.json"),
        JSON.stringify({ ...manifest, ...change })
      );
      expect(await PythonCommand.resolve(resources)).toBeUndefined();
    });
  }
);
