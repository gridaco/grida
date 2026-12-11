// GRIDA-SEC-004 / GRIDA-SEC-016 — pin app resources and bind FX to the admitted workspace.
import { spawn } from "node:child_process";
import type { FxHostSession } from "@grida/fx";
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

type FxProgram = { path: string; version: string };
export type FxMediaSdk = Pick<typeof import("@grida/fx"), "Fx" | "adapter">;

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

  /** Serve the saved operation through FX's own single-run loopback viewer. */
  static async viewOperation(
    program: string,
    cwd: string,
    session: Pick<FxHostSession, "connect" | "close">,
    id: string,
    signal: AbortSignal
  ) {
    const connection = await session.connect();
    let cleanup = () => session.close();
    try {
      signal.throwIfAborted();
      const child = spawn(program, ["inspect", id, "--standalone"], {
        cwd,
        env: connection.env,
        stdio: ["ignore", "pipe", "ignore", connection.socket],
        signal,
      });
      let closed: Promise<void> | undefined;
      const stopped = new Promise<void>((resolve) =>
        child.once("close", () => resolve())
      );
      const close = () =>
        (closed ??= (async () => {
          child.kill("SIGTERM");
          const force = setTimeout(() => {
            child.kill("SIGKILL");
            child.stdout?.destroy();
          }, 1_000);
          force.unref();
          void stopped.then(() => clearTimeout(force));
          try {
            await session.close();
          } finally {
            await stopped;
          }
        })());
      cleanup = close;
      const url = await new Promise<string>((resolve, reject) => {
        let output = "";
        const unavailable = () =>
          reject(new Error("fx_chat_viewer_unavailable"));
        const timer = setTimeout(unavailable, 15_000);
        child.once("error", unavailable);
        child.once("close", () => {
          clearTimeout(timer);
          unavailable();
          void close().catch(() => undefined);
        });
        child.stdout!.on("data", (chunk: Buffer) => {
          output += chunk.toString("utf8");
          if (output.length > 64 * 1024) return unavailable();
          const url =
            /^(http:\/\/127\.0\.0\.1:\d{1,5}\/r\/[0-9a-f]{64}\/)\r?$/m.exec(
              output
            )?.[1];
          if (url) {
            clearTimeout(timer);
            child.stdout!.removeAllListeners("data");
            resolve(url);
          }
        });
      });
      return { url, close, stopped };
    } catch (error) {
      await cleanup();
      throw error;
    } finally {
      connection.close();
    }
  }

  /** Load ESM next to its staged engine, outside app.asar. */
  static async sdk(program: FxProgram) {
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
    if (fx.version !== program.version)
      throw new Error("bundled_fx_sdk_version_invalid");
    if (
      typeof fx.HostedCalls !== "function" ||
      typeof fx.Fx !== "function" ||
      typeof fx.Fx.prototype.listen !== "function" ||
      typeof fx.adapter !== "function"
    )
      throw new Error("bundled_fx_sdk_invalid");
    return fx;
  }
}
