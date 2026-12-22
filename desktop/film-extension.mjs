// GRIDA-SEC-004 — select a fixed Film runtime before admitting the Videos renderer.
import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import filmExtension from "../extensions/desktop-film/extension.json" with { type: "json" };
import desktopPackage from "./package.json" with { type: "json" };

export { filmExtension };

const editorExports = [
  "client",
  "electron-main",
  "electron-preload",
  "viewer",
  "preview",
  "types",
  "timeline",
  "timeline.css",
  "media",
  "media.css",
];

export function supportsFilm(platform, arch) {
  return Object.hasOwn(filmExtension.platformPackages, `${platform}-${arch}`);
}

function executablePath(file, platform) {
  return platform === "win32" ? `${file}.exe` : file;
}

export function filmHostExecutable(platform) {
  return executablePath(filmExtension.hostExecutable, platform);
}

export function filmCliExecutable(platform) {
  return executablePath(filmExtension.cliExecutable, platform);
}

export function filmRuntimeFiles(records) {
  if (!Array.isArray(records))
    throw new Error("Invalid Nothing runtime closure");
  /** @type {Set<string>} */
  const files = new Set();
  for (const record of records) {
    const file = record?.path;
    if (
      typeof file !== "string" ||
      !/^native\/(?:lib\/)?[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(file) ||
      files.has(file)
    )
      throw new Error("Invalid Nothing runtime closure path");
    files.add(file);
  }
  return [...files];
}

export function supportsFilmGlibc(runtime, minimum) {
  const version = /^\d+\.\d+$/;
  if (
    typeof runtime !== "string" ||
    typeof minimum !== "string" ||
    !version.test(runtime) ||
    !version.test(minimum)
  )
    return false;
  const [major, minor] = runtime.split(".").map(Number);
  const [minimumMajor, minimumMinor] = minimum.split(".").map(Number);
  return (
    major > minimumMajor || (major === minimumMajor && minor >= minimumMinor)
  );
}

export function resolveFilmPackage(platform, arch) {
  if (!supportsFilm(platform, arch)) return;
  // Forge emits Main as CommonJS, where import.meta.url is unavailable.
  const require = createRequire(import.meta.url ?? __filename);
  const name = filmExtension.platformPackages[`${platform}-${arch}`];
  const packageName = filmExtension.package;
  const version = desktopPackage.devDependencies[packageName];
  const carrierPath = require.resolve(`${packageName}/package.json`);
  const carrier = require(carrierPath);
  if (
    carrier.name !== packageName ||
    carrier.version !== version ||
    carrier.optionalDependencies?.[name] !== version
  )
    throw new Error(
      "The installed Nothing selector differs from Desktop's runtime pin"
    );

  const manifestPath = createRequire(carrierPath).resolve(
    `${name}/package.json`
  );
  const manifest = require(manifestPath);
  if (manifest.name !== name || manifest.version !== version)
    throw new Error(
      "The installed Nothing platform package differs from Desktop's runtime pin"
    );
  return { directory: path.dirname(manifestPath), version };
}

async function executable(file) {
  if (!(await stat(file)).isFile())
    throw new Error(`Expected a file at ${file}`);
  await access(file, constants.X_OK);
  return file;
}

async function publishedFilmExecutable(file) {
  await executable(file);
  const { minimumGlibc, mpeg4Export } = JSON.parse(
    await readFile(
      path.join(path.dirname(file), filmExtension.runtimeManifest),
      "utf8"
    )
  );
  if (process.platform === "linux") {
    const installedGlibc =
      process.report.getReport().header.glibcVersionRuntime;
    if (!supportsFilmGlibc(installedGlibc, minimumGlibc))
      throw new Error(
        `The published Nothing runtime requires glibc ${minimumGlibc}`
      );
  }
  return { executable: file, exportAvailable: mpeg4Export === true };
}

function filmCheckoutOverride() {
  const checkout = process.env.GRIDA_NOTHING_CHECKOUT;
  if (!checkout && process.env.NOTHING_HOST_BIN !== undefined)
    throw new Error(
      "NOTHING_HOST_BIN requires GRIDA_NOTHING_CHECKOUT for local Desktop launches"
    );
  return checkout;
}

async function resolveFilmCheckout(checkout) {
  if (!supportsFilm(process.platform, process.arch))
    throw new Error(
      `The Nothing checkout override is unavailable on ${process.platform}-${process.arch}`
    );
  if (!path.isAbsolute(checkout))
    throw new Error(
      "GRIDA_NOTHING_CHECKOUT must be an absolute path to the Nothing runtime workspace"
    );

  const hostOverride = process.env.NOTHING_HOST_BIN;
  if (hostOverride !== undefined && !path.isAbsolute(hostOverride))
    throw new Error(
      "NOTHING_HOST_BIN must be an absolute path to the Nothing host executable"
    );

  const root = await realpath(checkout).catch((cause) => {
    throw new Error(`Nothing checkout is unavailable at ${checkout}.`, {
      cause,
    });
  });
  const hostPath =
    hostOverride ??
    path.join(
      root,
      executablePath(filmExtension.checkoutHostExecutable, process.platform)
    );
  const host = await executable(hostPath).catch((cause) => {
    const buildHelp =
      hostOverride === undefined
        ? "Run just host-native in that checkout."
        : "Set NOTHING_HOST_BIN to the executable printed by just host-bin.";
    throw new Error(
      `Nothing host executable is unavailable at ${hostPath}. ${buildHelp}`,
      {
        cause,
      }
    );
  });
  return { root, host };
}

/**
 * @param {string} mode
 * @returns {Promise<Record<string, string>>}
 */
export async function filmEditorAliases(mode) {
  if (mode !== "development") return {};
  const checkout = filmCheckoutOverride();
  if (!checkout) return {};

  const { root } = await resolveFilmCheckout(checkout);
  const sdk = path.join(root, "web", "editor-kit");
  const manifestPath = path.join(sdk, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const aliases = await Promise.all(
    editorExports.map(async (entry) => {
      const target = manifest.exports?.[`./${entry}`];
      if (typeof target !== "string" || !target.startsWith("./"))
        throw new Error(
          `The local Nothing editor SDK at ${sdk} does not export ./${entry}`
        );
      const file = path.resolve(sdk, target);
      if (!(await stat(file).catch(() => undefined))?.isFile())
        throw new Error(
          `The local Nothing editor SDK export ./${entry} is missing its file at ${file}`
        );
      return [`${filmExtension.sdkPackage}/${entry}`, file];
    })
  );
  return Object.fromEntries(aliases);
}

export async function resolveFilmHost({ isPackaged, resourcesPath }) {
  if (!supportsFilm(process.platform, process.arch)) return;
  try {
    if (isPackaged)
      return await publishedFilmExecutable(
        path.join(
          resourcesPath,
          filmExtension.resourceDirectory,
          filmHostExecutable(process.platform)
        )
      );

    const checkout = filmCheckoutOverride();
    if (checkout) {
      const { host } = await resolveFilmCheckout(checkout);
      return { executable: host, exportAvailable: true, checkout: true };
    }

    const installed = resolveFilmPackage(process.platform, process.arch);
    return await publishedFilmExecutable(
      path.join(installed.directory, filmHostExecutable(process.platform))
    );
  } catch (error) {
    console.warn("[grida] Film runtime is unavailable.", error);
  }
}
