// GRIDA-SEC-004 / GRIDA-SEC-007 — only verified Desktop programs and their
// bundled instructions enter a local agent's workspace. No Main shell tool.
import fs from "node:fs/promises";
import path from "node:path";
import film from "../../../extensions/desktop-film/extension.json";
import filmGuide from "../../../extensions/desktop-film/skills/desktop-film/SKILL.md?raw";
import fx from "../../../extensions/desktop-fx/extension.json";
import fxGuide from "../../../extensions/desktop-fx/skills/desktop-fx/SKILL.md?raw";
import python from "../../../extensions/desktop-python/extension.json";
import pythonGuide from "../../../extensions/desktop-python/skills/desktop-python/SKILL.md?raw";
import { resolveFilmHost } from "../../film-extension.mjs";
import { installer } from "../../python/layout.mjs";
import { desktopCommands } from "./desktop-commands";
import { AcpResources } from "./acp-resources";
import { NativeCommandRuntime } from "./native-command-runtime";
import type { NativeDesktopTools } from "./native-desktop-tools";

// Film supplies a workspace CLI separately from the Videos editor. The FX
// media-generation skill requires a provider grant absent from this profile.
const guides = [
  {
    source: fx,
    command: fx.command,
    guide: fxGuide,
    purpose: "local FX workflows",
  },
  {
    source: film,
    command: path.basename(film.cliExecutable),
    guide: filmGuide,
    purpose: "Nothing film projects",
  },
  {
    source: python,
    command: python.command,
    guide: pythonGuide,
    purpose: "isolated Python with bundled packages",
  },
];

type Programs = {
  bundle: string;
  workspace: string;
  bin: string;
};

const bindings = new WeakMap<AcpExtensions.Grant, Programs>();

function contains(root: string, file: string) {
  const rel = path.relative(
    root.normalize().toLowerCase(),
    file.normalize().toLowerCase()
  );
  return (
    rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)
  );
}

function standalone(
  command: NativeCommandRuntime.Command
): NativeCommandRuntime.Command {
  if (command.bundledSkill !== python.id) return command;
  // The shared Python store requires a separate native access review. Without
  // the binding or installer its launcher supports scripts and listing packaged modules.
  return {
    path: command.path,
    sha256: command.sha256,
    bundledSkill: python.id,
    files: command.files?.filter(
      (file) =>
        file.relativePath !== "package-store" && file.relativePath !== installer
    ),
  };
}

let source:
  | { directory: string; commands: Promise<NativeCommandRuntime.Command[]> }
  | undefined;

async function resolveCommands(resourcesPath: string) {
  const host = path.join(resourcesPath, film.resourceDirectory);
  const filmHost = (await fs.lstat(host).catch(() => undefined))?.isDirectory()
    ? await resolveFilmHost({ isPackaged: true, resourcesPath })
    : undefined;
  return (await desktopCommands(resourcesPath, filmHost)())
    .filter(
      (command) =>
        contains(resourcesPath, command.path) &&
        guides.some(
          ({ source, command: name }) =>
            path.basename(command.path) === name &&
            (source === film || source.id === command.bundledSkill)
        )
    )
    .map(standalone);
}

export namespace AcpExtensions {
  export type Grant = Readonly<{
    tools: readonly NativeDesktopTools.Tool[];
    instructions?: string;
    unavailable: readonly string[];
    close(): void;
  }>;

  /** Only a live Main grant for this exact launch may extend PATH. */
  export function programs(grant: Grant, bundle: string, workspace: string) {
    const programs = bindings.get(grant);
    if (
      !programs ||
      programs.bundle !== bundle ||
      programs.workspace !== workspace
    )
      throw new Error(
        "Extension grant expired or belongs to another workspace."
      );
    return programs;
  }

  export async function prepare(
    bundle: string,
    workspace: string,
    { videos = false }: { videos?: boolean } = {}
  ): Promise<Grant | undefined> {
    try {
      const installation = AcpResources.directory(bundle);
      const root = await fs.realpath(workspace);
      if (contains(root, installation) || contains(installation, root)) return;
      // The app and native Grida share the signed command inventory. Only
      // the development build stages a separate extension tree.
      const resourcesPath = AcpResources.installed(installation)
        ? installation
        : AcpResources.directory(path.join(installation, "extensions"));

      // Pin installed sources once per Main process. The projection itself
      // is checked afresh on every launch, including after a chat switch.
      if (source?.directory !== resourcesPath) {
        const pending = resolveCommands(resourcesPath);
        source = { directory: resourcesPath, commands: pending };
        // Retain verified command identities. A failed lookup should be
        // retried on the next launch and must not invalidate a newer lookup.
        void pending.then(
          (commands) => {
            if (!commands.length && source?.commands === pending)
              source = undefined;
          },
          () => {
            if (source?.commands === pending) source = undefined;
          }
        );
      }
      const commands = await source.commands;
      if (!commands.length) return;
      const { programs } = await NativeCommandRuntime.prepare(
        resourcesPath,
        root,
        [resourcesPath],
        commands
      );
      if (!programs || programs.bin.includes(path.delimiter)) return;
      const skills = new Map<string, string>();
      const inventory: string[] = [];
      const unavailable: string[] = [];
      for (const { source, command, guide, purpose } of guides) {
        if (
          !commands.some((c) => path.basename(c.path) === command) ||
          !source.skills.includes(source.id)
        ) {
          unavailable.push(command);
          continue;
        }
        const name = source.id + "/" + source.id;
        skills.set(name, guide);
        inventory.push(command + " for " + purpose + " (" + name + ")");
      }
      if (!skills.size) return;
      const scope =
        "Use your own shell and its usual approvals in this workspace. Only local project operations are available. Skip instructions requiring Desktop provider accounts, hosted media or a shared Python package store. " +
        (videos
          ? "This project is open in Grida Videos. Saved edits refresh in the editor."
          : "No Videos editor is connected to this folder.");
      const instructions =
        "Bundled Desktop commands on PATH include " +
        inventory.join(", ") +
        ". Read the matching guide with read_skill before use. " +
        scope;
      const grant: Grant = {
        instructions,
        unavailable,
        tools: [
          {
            revision: 1,
            definition: {
              name: "read_skill",
              description: "Read one bundled Desktop skill. " + instructions,
              annotations: { readOnlyHint: true },
              inputSchema: {
                type: "object",
                properties: {
                  name: { type: "string", enum: [...skills.keys()] },
                },
                required: ["name"],
                additionalProperties: false,
              },
            },
            invoke(args, { signal, expiresAtMs }) {
              const guide =
                args &&
                Object.keys(args).length === 1 &&
                Object.hasOwn(args, "name") &&
                typeof args.name === "string"
                  ? skills.get(args.name)
                  : undefined;
              if (
                !guide ||
                !bindings.has(grant) ||
                signal.aborted ||
                Date.now() >= expiresAtMs
              )
                return {
                  isError: true,
                  content: [
                    { type: "text", text: "Desktop skill unavailable." },
                  ],
                };
              return {
                content: [{ type: "text", text: scope + "\n\n" + guide }],
              };
            },
          },
        ],
        // Main retains and re-verifies its private program copies across
        // launches. The owner terminates the session process group on release.
        close() {
          bindings.delete(grant);
        },
      };
      bindings.set(
        grant,
        Object.freeze({
          bundle: installation,
          workspace: root,
          bin: programs.bin,
        })
      );
      return grant;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.warn("[grida] Could not verify local Desktop extensions.");
      return;
    }
  }
}
