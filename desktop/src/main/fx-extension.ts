// GRIDA-SEC-004 / GRIDA-SEC-016 — pin app resources and bind FX to the admitted workspace.
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { App } from "electron";
import { ProtectedRoots } from "@grida/daemon/server";
import definition from "../../../extensions/desktop-fx/extension.json";
import type { DesktopBrowserTools } from "./desktop-browser-tools";
import type { DesktopProfile } from "./desktop-profile";
import { FxViewer } from "./fx-viewer";
import { FxWorkspaceFiles } from "./fx-workspace-files";
import { pinExecutable } from "./native-agent-hooks";
import { NativeDesktopProfile } from "./native-desktop-profile";
import type { servicesSidecarClient } from "./services-sidecar-client";

type WorkspaceFiles = Pick<
  typeof servicesSidecarClient,
  "findWorkspace" | "readWorkspaceDirectory" | "readWorkspaceFile"
>;

export class FxExtension {
  readonly viewer: FxViewer;

  constructor(
    profile: Pick<DesktopProfile, "nativeChat" | "resourcesPath">,
    desktopApp: () => App,
    private readonly workspace: WorkspaceFiles
  ) {
    let command: ReturnType<typeof FxExtension.command> | undefined;
    let protectedRoots: ProtectedRoots | undefined;
    this.viewer = new FxViewer(
      async (workspaceId) => {
        const registered = await this.workspace.findWorkspace(workspaceId);
        if (registered?.id !== workspaceId) return undefined;
        protectedRoots ??=
          profile.nativeChat === "preview"
            ? NativeDesktopProfile.protectedRoots(desktopApp())
            : new ProtectedRoots(
                NativeDesktopProfile.ordinaryChatProtection(desktopApp())
                  .workspace
              );
        return protectedRoots.overlaps(registered.root)
          ? undefined
          : FxViewer.projectDirectory(registered.root);
      },
      async (args, signal) => {
        command ??= FxExtension.command(profile.resourcesPath).catch(() => {
          command = undefined;
          return undefined;
        });
        const program = await command;
        return program && !signal.aborted
          ? FxViewer.run(program.path, args, signal)
          : null;
      }
    );
  }

  files(browser: Pick<DesktopBrowserTools, "activateFxViewerFile">) {
    return new FxWorkspaceFiles(browser, {
      list: this.workspace.readWorkspaceDirectory,
      bytes: async (workspaceId, relativePath, signal) => {
        const result = await this.workspace.readWorkspaceFile(
          workspaceId,
          relativePath,
          "bytes",
          signal
        );
        if (!("base64" in result))
          throw new Error("workspace_file_unavailable");
        return result;
      },
    });
  }

  /** The installed artifact is authoritative for host-owned FX invocations. */
  static async command(resources: string) {
    if (
      !Object.hasOwn(
        definition.platformPackages,
        `${process.platform}-${process.arch}`
      )
    )
      return undefined;
    const carrier = path.join(
      await fs.realpath(resources),
      definition.resourceDirectory
    );
    try {
      for (const directory of [carrier, path.join(carrier, "bin")]) {
        const stat = await fs.lstat(directory);
        if (!stat.isDirectory() || (stat.mode & 0o022) !== 0)
          throw new Error("bundled_program_directory_invalid");
      }
      const executable = path.join(carrier, "bin", definition.command);
      const pin = await pinExecutable(executable);
      if (pin.path !== executable)
        throw new Error("bundled_program_path_invalid");
      const versionPath = path.join(carrier, definition.versionFile);
      const stat = await fs.lstat(versionPath);
      if (!stat.isFile() || stat.size > 64 || (stat.mode & 0o022) !== 0)
        throw new Error("bundled_program_version_invalid");
      const version = (await fs.readFile(versionPath, "utf8")).trim();
      if (!/^\d+\.\d+\.\d+$/.test(version))
        throw new Error("bundled_program_version_invalid");
      return { ...pin, version, extension: definition.id };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  /** Load the published ESM next to its staged engine, outside app.asar. */
  static async hostedSdk(program: { path: string; version: string }) {
    const sdk = path.join(
      path.dirname(path.dirname(program.path)),
      definition.sdkDirectory
    );
    for (const directory of [sdk, path.join(sdk, "dist")]) {
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory() || (stat.mode & 0o022) !== 0)
        throw new Error("bundled_fx_sdk_directory_invalid");
    }
    const entry = path.join(sdk, "dist", "index.js");
    for (const file of [path.join(sdk, "package.json"), entry]) {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || (stat.mode & 0o022) !== 0)
        throw new Error("bundled_fx_sdk_file_invalid");
    }
    const url = pathToFileURL(entry).href;
    const fx: typeof import("@grida/fx") = await import(/* @vite-ignore */ url);
    if (fx.version !== program.version || typeof fx.HostedCalls !== "function")
      throw new Error("bundled_fx_sdk_version_invalid");
    return fx.HostedCalls;
  }
}
