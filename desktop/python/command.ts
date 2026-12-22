// GRIDA-SEC-004 — admit a closed Python tree to the private command runtime.
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  installer,
  interpreter,
  isNativeCode,
  validateInventory,
} from "./layout.mjs";
import { boundedFile } from "../src/main/native-agent-files";
import { NativeCommandRuntime } from "../src/main/native-command-runtime";
import definition from "../../extensions/desktop-python/extension.json";

export namespace PythonCommand {
  export async function resolve(
    resources: string
  ): Promise<NativeCommandRuntime.Command | undefined> {
    const root = path.join(await fs.realpath(resources), "managed-python");
    try {
      const dir = await fs.lstat(root);
      if (!dir.isDirectory() || (dir.mode & 0o022) !== 0)
        throw new Error("Invalid Desktop Python directory");
      const manifest = path.join(root, "inventory.json");
      const stat = await fs.lstat(manifest);
      if (!stat.isFile() || (stat.mode & 0o022) !== 0)
        throw new Error("Invalid Desktop Python manifest");
      const bytes = await boundedFile(manifest, 1024 * 1024, false);
      const entries = [
        ...validateInventory(
          JSON.parse(bytes.toString("utf8")),
          process.platform,
          process.arch
        ),
      ];
      const launcher = await NativeCommandRuntime.pinFile(
        path.join(root, definition.command),
        true
      );
      const files: NativeCommandRuntime.File[] = [];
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
            // Pin the final bytes of Mach-O files. Signing changes
            // these after staging and the package verifier checks the signatures.
            const signedCode =
              process.platform === "darwin" && isNativeCode(relativePath);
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
      // Bind the same OS-user path for access reviews and imports, even when
      // a script changes HOME. The interpreter can run without a user store.
      const home = await fs.realpath(os.homedir()).catch(() => undefined);
      const reviewDirectory = home
        ? {
            id: "python-packages",
            name: "Grida Python packages",
            path: path.join(home, ".grida-python"),
          }
        : undefined;
      if (reviewDirectory)
        files.push({
          relativePath: "package-store",
          text: reviewDirectory.path,
          executable: false,
        });
      return {
        ...launcher,
        files,
        reviewDirectory,
        bundledSkill: definition.id,
      };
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
