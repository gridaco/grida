// GRIDA-SEC-004 — admit only the selected extension's fixed CLI and native files.
import fs from "node:fs/promises";
import path from "node:path";
import {
  filmCliExecutable,
  filmExtension,
  filmHostExecutable,
  filmRuntimeFiles,
  type resolveFilmHost,
} from "../../film-extension.mjs";
import { boundedFile } from "./native-agent-files";
import { NativeCommandRuntime } from "./native-command-runtime";

export namespace FilmCommand {
  /** The checkout CLI is optional and follows the selected host build profile. */
  export async function resolve(
    runtime: Awaited<ReturnType<typeof resolveFilmHost>>
  ): Promise<NativeCommandRuntime.Command | undefined> {
    if (
      !runtime ||
      (process.platform !== "darwin" && process.platform !== "linux")
    )
      return undefined;
    try {
      const cli = filmCliExecutable(process.platform);
      const hostDirectory = path.dirname(runtime.executable);
      if ("checkout" in runtime && runtime.checkout) {
        const directory = await fs.realpath(hostDirectory);
        const commandPath = path.join(directory, path.basename(cli));
        return await NativeCommandRuntime.pinFile(commandPath, true).catch(
          (error) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          }
        );
      }

      const carrier = path.dirname(hostDirectory);
      const packagePath = path.join(
        await fs.realpath(path.dirname(carrier)),
        path.basename(carrier)
      );
      await requireDirectory(packagePath);
      const directory = path.join(packagePath, "native");
      await requireDirectory(directory);
      const commandPath = path.join(packagePath, cli);
      const inventoryPath = path.join(packagePath, "native-closure.json");
      const inventoryStat = await fs.lstat(inventoryPath);
      if (!inventoryStat.isFile() || (inventoryStat.mode & 0o022) !== 0)
        throw new Error("Nothing runtime inventory is invalid");
      const inventory = await boundedFile(inventoryPath, 64 * 1024, false);
      const files = filmRuntimeFiles(JSON.parse(inventory.toString("utf8")));
      if (!files.includes(cli)) return undefined;
      if (!files.includes("native/ffmpeg") || !files.includes("native/ffprobe"))
        throw new Error("Packaged Nothing CLI media tools are missing");
      const host = filmHostExecutable(process.platform);
      const companions = files
        .filter((file) => file !== cli && file !== host)
        .map((file) => file.slice("native/".length));
      if (companions.some((file) => file.startsWith("lib/")))
        await requireDirectory(path.join(directory, "lib"));
      const pinCompanion = async (relativePath: string) => {
        const executable =
          relativePath !== filmExtension.runtimeManifest &&
          !relativePath.startsWith("lib/");
        return {
          ...(await NativeCommandRuntime.pinFile(
            path.join(directory, relativePath),
            executable
          )),
          relativePath,
          executable,
        };
      };
      // Pin the installed bytes. Desktop's macOS signing can change the hashes
      // in the upstream package's inventory.
      return {
        ...(await NativeCommandRuntime.pinFile(commandPath, true)),
        files: await Promise.all([
          pinCompanion(filmExtension.runtimeManifest),
          ...companions.map(pinCompanion),
        ]),
      };
    } catch (error) {
      console.warn("[grida] Film command is unavailable.", error);
      return undefined;
    }
  }

  async function requireDirectory(directory: string) {
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || (info.mode & 0o022) !== 0)
      throw new Error("Nothing runtime directory is invalid");
  }
}
