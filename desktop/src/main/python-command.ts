// GRIDA-SEC-004 — admit a closed Python tree to the private command runtime.
import fs from "node:fs/promises";
import path from "node:path";
import { versions } from "../../scripts/python.lock.json";
import { boundedFile } from "./native-agent-files";
import { NativeCommandRuntime } from "./native-command-runtime";

const minor = versions.python.split(".").slice(0, 2).join(".");
const interpreter = "bin/python" + minor;
const installer = "bin/uv";
const packages = "lib/python" + minor + "/site-packages/";
const required = [
  interpreter,
  installer,
  packages + "sitecustomize.py",
  packages + "grida_packages.py",
  "lib/python" + minor.replace(".", "") + ".zip",
  packages + "grida/fx/__init__.py",
  packages + "nothing/__init__.py",
  packages + "PIL/Image.py",
];

// Only the two pinned executables and bundled libraries are projected. A project
// cannot add search roots, executables, startup hooks or symlinks here.
function inventory(bytes: Buffer) {
  const data = JSON.parse(bytes.toString("utf8"));
  if (
    data?.platform !== process.platform ||
    data.arch !== process.arch ||
    data.version !== versions.python ||
    !Array.isArray(data.files) ||
    data.files.length > 4096
  )
    throw new Error("Invalid Desktop Python inventory");
  const files = new Map<string, string>();
  for (const item of data.files) {
    const name = item?.path;
    if (
      typeof name !== "string" ||
      (name !== interpreter &&
        name !== installer &&
        (!/^lib(?:\/(?:[a-zA-Z0-9_][a-zA-Z0-9._+-]*|\.dylibs))+$/.test(name) ||
          name.endsWith(".pth"))) ||
      files.has(name) ||
      typeof item.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(item.sha256)
    )
      throw new Error("Invalid Desktop Python file");
    files.set(name, item.sha256);
  }
  if (!required.every((name) => files.has(name)))
    throw new Error("Incomplete Desktop Python runtime");
  return [...files];
}

export namespace PythonCommand {
  export async function resolve(
    resources: string,
    fxVersion: string
  ): Promise<NativeCommandRuntime.Command | undefined> {
    // A local FX development checkout can be newer than the packaged SDK.
    if (fxVersion !== versions.grida) return undefined;
    const root = path.join(await fs.realpath(resources), "managed-python");
    try {
      const dir = await fs.lstat(root);
      if (!dir.isDirectory() || (dir.mode & 0o022) !== 0)
        throw new Error("Invalid Desktop Python directory");
      const manifest = path.join(root, "inventory.json");
      const stat = await fs.lstat(manifest);
      if (!stat.isFile() || (stat.mode & 0o022) !== 0)
        throw new Error("Invalid Desktop Python manifest");
      const entries = inventory(
        await boundedFile(manifest, 1024 * 1024, false)
      );
      const launcher = await NativeCommandRuntime.pinFile(
        path.join(root, "grida-python"),
        true
      );
      const files = [];
      for (let i = 0; i < entries.length; i += 8) {
        // Bound concurrent reads even when the inventory contains many modules.
        const batch = await Promise.all(
          entries.slice(i, i + 8).map(async ([relativePath, digest]) => {
            const executable =
              relativePath === interpreter || relativePath === installer;
            const pin = await NativeCommandRuntime.pinFile(
              path.join(root, relativePath),
              executable
            );
            // Like Film, pin the final bytes of Mach-O files. Signing changes
            // these after staging and the package verifier checks the signatures.
            const signedCode =
              process.platform === "darwin" &&
              (executable || /\.(so|dylib)$/.test(relativePath));
            if (
              !signedCode &&
              Buffer.from(pin.sha256).toString("hex") !== digest
            )
              throw new Error("Desktop Python file changed");
            return { ...pin, executable, relativePath };
          })
        );
        files.push(...batch);
      }
      return { ...launcher, files };
    } catch (error) {
      // A broken optional command must not prevent the user opening Chat.
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        (await fs.lstat(root).catch(() => undefined))
      )
        console.warn(
          "[grida] Managed Python unavailable. Repair or reinstall Desktop.",
          error
        );
      return undefined;
    }
  }
}
