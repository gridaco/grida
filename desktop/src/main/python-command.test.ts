import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { versions } from "../../scripts/python.lock.json";
import { NativeCommandProfiles } from "./native-agent-command-profile";
import { PythonCommand } from "./python-command";

const interpreter = "bin/python3.15";
const moduleName = "lib/python3.15/site-packages/nothing/__init__.py";
const library = "lib/python3.15/site-packages/PIL/.dylibs/libjpeg.dylib";
const bodies = {
  [interpreter]: `#!/bin/sh
printf '%s\\n' "$GRIDA_FX_BIN" "$GRIDA_FX_PYTHON" "$@" "\${PYTHONHOME:-clean}" "\${PYTHONPATH:-clean}"
`,
  "lib/python315.zip": "stdlib",
  "lib/python3.15/site-packages/grida/fx/__init__.py": "# FX SDK",
  "lib/python3.15/site-packages/PIL/Image.py": "# Pillow",
  [moduleName]: "# Python module",
  "bin/uv": "#!/bin/sh\nexit 0\n",
  "lib/python3.15/site-packages/sitecustomize.py": "# managed site",
  "lib/python3.15/site-packages/grida_packages.py": "# package commands",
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
      await fs.copyFile(
        new URL("../../scripts/grida-python", import.meta.url),
        path.join(root, "grida-python")
      );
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
        [resources]
      );
      expect(profile?.managedPython).toBe(true);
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

    it("omits incompatible or damaged resources without failing unrelated chat commands", async () => {
      expect(await PythonCommand.resolve(resources, "0.0.1")).toBeUndefined();
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      await fs.writeFile(path.join(root, moduleName), "changed");
      expect(
        await PythonCommand.resolve(resources, versions.grida)
      ).toBeUndefined();
      expect(warning).toHaveBeenCalled();
      await fs.writeFile(path.join(root, moduleName), bodies[moduleName]);
      const relocated = path.join(scratch, "Moved");
      await fs.rename(resources, relocated);
      expect(
        await PythonCommand.resolve(relocated, versions.grida)
      ).toMatchObject({
        path: path.join(relocated, "managed-python", "grida-python"),
      });
      const actual = path.join(relocated, "managed-python", interpreter);
      await fs.rename(actual, actual + ".real");
      await fs.symlink(actual + ".real", actual);
      expect(
        await PythonCommand.resolve(relocated, versions.grida)
      ).toBeUndefined();
    });

    it.each([
      { arch: "other" },
      { version: "3.12.0" },
      { files: manifest.files.slice(1) },
      { files: manifest.files.filter((item) => item.path !== "bin/uv") },
      { files: manifest.files.filter((item) => item.path !== moduleName) },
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
      expect(
        await PythonCommand.resolve(resources, versions.grida)
      ).toBeUndefined();
    });
  }
);
