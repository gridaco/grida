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
  "media.css",
];

export function supportsFilm(platform, arch) {
  return Object.hasOwn(filmExtension.platformPackages, `${platform}-${arch}`);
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
      "The installed N4 selector differs from Desktop's runtime pin"
    );

  const manifestPath = createRequire(carrierPath).resolve(
    `${name}/package.json`
  );
  const manifest = require(manifestPath);
  if (manifest.name !== name || manifest.version !== version)
    throw new Error(
      "The installed N4 platform package differs from Desktop's runtime pin"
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
  if (process.platform === "linux") {
    const { minimumGlibc } = JSON.parse(
      await readFile(path.join(path.dirname(file), "n4-runtime.json"), "utf8")
    );
    const installedGlibc =
      process.report.getReport().header.glibcVersionRuntime;
    if (!supportsFilmGlibc(installedGlibc, minimumGlibc))
      throw new Error(
        `The published N4 runtime requires glibc ${minimumGlibc}`
      );
  }
  return file;
}

async function resolveFilmCheckout(checkout) {
  if (!supportsFilm(process.platform, process.arch))
    throw new Error(
      `The N4 checkout override is unavailable on ${process.platform}-${process.arch}`
    );
  if (!path.isAbsolute(checkout))
    throw new Error("GRIDA_N4_CHECKOUT must be an absolute N4 checkout path");

  try {
    const root = await realpath(checkout);
    const host = await executable(
      path.join(root, filmExtension.checkoutHostExecutable)
    );
    return { root, host };
  } catch (cause) {
    throw new Error(
      `N4 checkout is unavailable at ${checkout}. Set GRIDA_N4_CHECKOUT to the n4 directory in your gridaco/nothing checkout and run just host-native there.`,
      { cause }
    );
  }
}

/**
 * @param {string} mode
 * @returns {Promise<Record<string, string>>}
 */
export async function filmEditorAliases(mode) {
  const checkout = process.env.GRIDA_N4_CHECKOUT;
  if (mode !== "development" || !checkout) return {};

  const { root } = await resolveFilmCheckout(checkout);
  const sdk = path.join(root, "web", "editor-kit");
  const manifestPath = path.join(sdk, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const aliases = await Promise.all(
    editorExports.map(async (entry) => {
      const target = manifest.exports?.[`./${entry}`];
      if (typeof target !== "string" || !target.startsWith("./"))
        throw new Error(
          `The local N4 SDK at ${sdk} does not export ./${entry}`
        );
      const file = path.resolve(sdk, target);
      if (!(await stat(file).catch(() => undefined))?.isFile())
        throw new Error(
          `The local N4 SDK export ./${entry} is missing its file at ${file}`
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
          filmExtension.hostExecutable
        )
      );

    const checkout = process.env.GRIDA_N4_CHECKOUT;
    if (checkout) return (await resolveFilmCheckout(checkout)).host;

    const installed = resolveFilmPackage(process.platform, process.arch);
    return await publishedFilmExecutable(
      path.join(installed.directory, filmExtension.hostExecutable)
    );
  } catch (error) {
    console.warn("[grida] Film runtime is unavailable.", error);
  }
}
