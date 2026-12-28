// GRIDA-SEC-004 — packaged adapters, popup preload and command sources are
// read from Electron's resources directory. Never search a project or PATH.
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { supportsLocalAgents } from "./native-chat-launch.mjs";

export namespace AcpResources {
  export function installed(bundle: string) {
    return (
      !!process.resourcesPath &&
      bundle === process.resourcesPath &&
      path.isAbsolute(bundle)
    );
  }

  export function requirePackage(bundle: string) {
    if (
      !supportsLocalAgents(process.platform, process.arch) ||
      !installed(bundle)
    )
      throw new Error("Unsupported local agent installation");
  }

  /** Resolve every trusted component exactly. A link into the project or
   * another installation cannot supply an adapter or grant. */
  export function directory(location: string) {
    const stat = lstatSync(location);
    if (
      !stat.isDirectory() ||
      (stat.uid !== 0 && stat.uid !== process.getuid?.()) ||
      (stat.mode & 0o022) !== 0 ||
      realpathSync.native(location) !== location
    )
      throw new Error("Unsafe local agent directory");
    return location;
  }

  export function preload(bundle: string) {
    const file = path.join(directory(bundle), "chat-preload.js");
    const stat = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.uid !== 0 && stat.uid !== process.getuid?.()) ||
      (stat.mode & 0o6022) !== 0 ||
      realpathSync.native(file) !== file
    )
      throw new Error("Unsafe local chat preload");
    accessSync(file, constants.R_OK);
    return file;
  }
}
