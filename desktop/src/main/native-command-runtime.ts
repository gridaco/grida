// GRIDA-SEC-004 — project immutable command resources outside protected app data.
import { createHash, randomUUID } from "node:crypto";
import { constants, rmSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { boundedFile } from "./native-agent-files";
import {
  commandTemporaryRoot,
  pinExecutable,
  requirePrivateDirectory,
} from "./native-agent-hooks";

type Pin = Awaited<ReturnType<typeof pinExecutable>>;
type Copy =
  | (Pin & { executable: boolean })
  | {
      text: string;
      sha256: number[];
      executable: false;
    };
type Entry = { copy: Copy } | { link: string };
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/;
// A feature can impose tighter rules when admitting its own inventory.
const COMPONENT = /^(?!\.{1,2}$)[a-zA-Z0-9._+-]+$/;
const MAX_DATA_FILE = 128 * 1024 * 1024;

export namespace NativeCommandRuntime {
  export type BundledRuntime = Readonly<{
    directory: string;
    revision: string;
  }>;

  export type ReviewDirectory = Readonly<{
    id: string;
    name: string;
    path: string;
  }>;

  export type File = { relativePath: string } & (
    | (Pin & { executable: boolean })
    | { text: string; executable: false }
  );

  export type Command = Pin & {
    /** A Main-selected private store. Only separately reviewed commands may write. */
    reviewDirectory?: ReviewDirectory;
    bundledSkill?: string;
    /** Pinned files relative to the executable's own directory. */
    files?: readonly File[];
  };

  /** The workspace skill picker and launch profile share command admission. */
  export function bundledSkills(commands: readonly Command[] = []): string[] {
    const ids = new Set<string>();
    for (const command of commands) {
      if (command.bundledSkill) ids.add(command.bundledSkill);
    }
    return [...ids];
  }

  // Reuse pinned copies during this launch and own their cleanup exclusively.
  const ownerId = randomUUID();
  const projections = new Map<string, Promise<void>>();
  const cleanup = new Set<string>();
  let registeredCleanup = false;

  export async function pinFile(
    location: string,
    executable: boolean
  ): Promise<Pin> {
    if (executable) {
      const pin = await pinExecutable(location);
      if (pin.path !== location)
        throw new Error("native_command_runtime_path_invalid");
      return pin;
    }
    if (
      !path.isAbsolute(location) ||
      (await fs.realpath(location)) !== location
    )
      throw new Error("native_command_runtime_path_invalid");
    const stat = await fs.lstat(location);
    if (!stat.isFile() || (stat.mode & 0o022) !== 0)
      throw new Error("native_command_runtime_file_invalid");
    const data = await boundedFile(location, MAX_DATA_FILE, false);
    return {
      path: location,
      sha256: [...createHash("sha256").update(data).digest()],
    };
  }

  export async function prepare(
    resources: string,
    workspace: string,
    protectedPaths: readonly string[],
    commands: readonly Command[] = []
  ): Promise<{
    helper: Pin;
    bundledRuntime?: BundledRuntime;
    programs?: {
      bin: string;
      runtimePaths: readonly string[];
      bundledSkills: readonly string[];
    };
  }> {
    const helper = await pinExecutable(
      path.join(resources, "native-agent", "agent-kit-sandbox-helper")
    );
    const protectedRoots = await Promise.all(
      protectedPaths.map((root) => fs.realpath(root).catch(() => root))
    );
    const projectHelper = protectedRoots.some((root) =>
      contains(root, helper.path)
    );
    if (!projectHelper && !commands.length) return { helper };

    const helperName = path.basename(helper.path);
    const entries = new Map<string, Entry>();
    if (projectHelper)
      entries.set(helperName, { copy: { ...helper, executable: true } });
    for (const command of commands) {
      const name = path.basename(command.path);
      const bin = path.join("bin", name);
      if (!NAME.test(name) || entries.has(bin))
        throw new Error("native_command_runtime_inventory_invalid");
      const copy = {
        path: command.path,
        sha256: command.sha256,
        executable: true,
      };
      if (!command.files?.length) {
        entries.set(bin, { copy });
        continue;
      }
      const runtime = path.join("runtime", name);
      const program = path.join(runtime, name);
      entries.set(bin, { link: path.relative("bin", program) });
      entries.set(program, { copy });
      for (const file of command.files) {
        if (
          !file.relativePath
            .split("/")
            .every((component) => COMPONENT.test(component))
        )
          throw new Error("native_command_runtime_inventory_invalid");
        const destination = path.join(runtime, file.relativePath);
        if (entries.has(destination))
          throw new Error("native_command_runtime_inventory_invalid");
        // Main can pin a small configuration file alongside the command.
        const copy: Copy =
          "text" in file
            ? {
                text: file.text,
                executable: false,
                sha256: [...createHash("sha256").update(file.text).digest()],
              }
            : file;
        entries.set(destination, { copy });
      }
    }

    // An application restart gives the same content a new private location.
    const contents = [...entries.keys()].sort().map((name) => {
      const entry = entries.get(name)!;
      return "link" in entry
        ? [name, entry.link]
        : [name, entry.copy.executable, entry.copy.sha256];
    });
    const revision = createHash("sha256")
      .update(JSON.stringify(contents))
      .digest("hex");
    const directory = path.join(
      await commandTemporaryRoot(),
      `grida-command-runtime-${ownerId}-${revision}`
    );
    const canonicalWorkspace = await fs.realpath(workspace);
    if (
      contains(canonicalWorkspace, directory) ||
      contains(directory, canonicalWorkspace) ||
      protectedRoots.some(
        (root) => contains(root, directory) || contains(directory, root)
      )
    )
      throw new Error("native_command_runtime_scope_invalid");

    const inventory = directories(entries);
    const prepared = projections.get(directory);
    if (prepared) {
      await prepared;
      await verify(directory, inventory, entries);
    } else {
      const pending = project(directory, inventory, entries).catch((error) => {
        projections.delete(directory);
        throw error;
      });
      projections.set(directory, pending);
      await pending;
    }
    const bin = path.join(directory, "bin");
    return {
      helper: projectHelper
        ? { ...helper, path: path.join(directory, helperName) }
        : helper,
      bundledRuntime: { directory, revision },
      ...(commands.length
        ? {
            programs: {
              bin,
              runtimePaths: inventory.has("runtime")
                ? [bin, path.join(directory, "runtime")]
                : [bin],
              bundledSkills: bundledSkills(commands),
            },
          }
        : {}),
    };
  }

  function directories(entries: ReadonlyMap<string, Entry>) {
    const inventory = new Map<string, Set<string>>([[".", new Set()]]);
    for (const location of entries.keys()) {
      let child = location;
      for (let parent = path.dirname(child); ; parent = path.dirname(child)) {
        const expected = inventory.get(parent);
        if (expected) {
          expected.add(path.basename(child));
          break;
        }
        if (entries.has(parent))
          throw new Error("native_command_runtime_inventory_invalid");
        inventory.set(parent, new Set([path.basename(child)]));
        child = parent;
      }
    }
    return inventory;
  }

  // Bound file descriptors and finish in-flight writes before cleanup.
  async function forEachEntry(
    entries: ReadonlyMap<string, Entry>,
    visit: (name: string, entry: Entry) => Promise<void>
  ) {
    const files = [...entries];
    for (let start = 0; start < files.length; start += 8) {
      const results = await Promise.allSettled(
        files.slice(start, start + 8).map(([name, entry]) => visit(name, entry))
      );
      for (const result of results)
        if (result.status === "rejected") throw result.reason;
    }
  }

  async function project(
    directory: string,
    inventory: ReadonlyMap<string, Set<string>>,
    entries: ReadonlyMap<string, Entry>
  ) {
    const staging = await fs.mkdtemp(
      path.join(path.dirname(directory), ".grida-command-runtime-")
    );
    try {
      for (const name of inventory.keys()) {
        if (name === ".") continue;
        await fs.mkdir(path.join(staging, name), {
          mode: 0o700,
          recursive: true,
        });
      }
      await forEachEntry(entries, async (name, entry) => {
        const destination = path.join(staging, name);
        if ("link" in entry) {
          await fs.symlink(entry.link, destination);
        } else if ("text" in entry.copy) {
          await fs.writeFile(destination, entry.copy.text, {
            flag: "wx",
            mode: 0o400,
          });
        } else {
          if ((await fs.realpath(entry.copy.path)) !== entry.copy.path)
            throw new Error("native_command_runtime_path_invalid");
          await fs.copyFile(
            entry.copy.path,
            destination,
            constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE
          );
          await fs.chmod(destination, entry.copy.executable ? 0o500 : 0o400);
        }
      });
      await verify(staging, inventory, entries);
      await fs.rename(staging, directory);
      cleanup.add(directory);
      if (!registeredCleanup) {
        registeredCleanup = true;
        process.once("exit", () => {
          for (const location of cleanup) {
            try {
              rmSync(location, { recursive: true, force: true });
            } catch {
              // An abandoned projection has no owner in a subsequent launch.
            }
          }
        });
      }
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
  }

  async function verify(
    directory: string,
    inventory: ReadonlyMap<string, Set<string>>,
    entries: ReadonlyMap<string, Entry>
  ) {
    for (const [name, expected] of inventory) {
      const location = path.join(directory, name);
      await requirePrivateDirectory(location);
      const children = await fs.readdir(location);
      if (
        children.length !== expected.size ||
        children.some((child) => !expected.has(child))
      )
        throw new Error("native_command_runtime_inventory_invalid");
    }
    await forEachEntry(entries, async (name, entry) => {
      const location = path.join(directory, name);
      const stat = await fs.lstat(location);
      if ("link" in entry) {
        if (
          !stat.isSymbolicLink() ||
          (await fs.readlink(location)) !== entry.link
        )
          throw new Error("native_command_runtime_link_invalid");
        return;
      }
      const mode = entry.copy.executable ? 0o500 : 0o400;
      if (
        !stat.isFile() ||
        stat.uid !== process.geteuid?.() ||
        (stat.mode & 0o7777) !== mode ||
        stat.nlink !== 1
      )
        throw new Error("native_command_runtime_file_invalid");
      const actual = await pinFile(location, entry.copy.executable);
      if (
        actual.sha256.length !== entry.copy.sha256.length ||
        !actual.sha256.every((byte, index) => byte === entry.copy.sha256[index])
      )
        throw new Error("native_command_runtime_file_changed");
    });
  }

  function contains(parent: string, candidate: string) {
    const relative = path.relative(parent, candidate);
    return (
      relative === "" ||
      (relative !== ".." &&
        !relative.startsWith(".." + path.sep) &&
        !path.isAbsolute(relative))
    );
  }
}
