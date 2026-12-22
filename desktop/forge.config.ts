import type { ForgeConfig } from "@electron-forge/shared-types";
import {
  MakerSquirrel,
  type MakerSquirrelConfig,
} from "@electron-forge/maker-squirrel";
import { MakerZIP } from "@electron-forge/maker-zip";
import { MakerDMG } from "@electron-forge/maker-dmg";
import { MakerDeb } from "@electron-forge/maker-deb";
import { MakerRpm } from "@electron-forge/maker-rpm";
import { VitePlugin } from "@electron-forge/plugin-vite";
import { FusesPlugin } from "@electron-forge/plugin-fuses";
import { FuseV1Options, FuseVersion } from "@electron/fuses";
import * as dotenv from "dotenv";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { filmExtension, supportsFilm } from "./film-extension.mjs";
import {
  stageBundledPython,
  verifyBundledPython,
} from "./scripts/bundled-python.mjs";
import pythonLock from "./scripts/python.lock.json";
import { stageBundledFilm } from "./scripts/bundled-film.mjs";
import { runtimePackageFilter } from "./scripts/runtime-packages.mjs";

// cli flags
const IS_INSIDERS = process.argv.includes("--insiders");
if (IS_INSIDERS) {
  console.log("=== INSIDERS BUILD ===");
  process.env.INSIDERS = "1";
}

// .env
dotenv.config();

// variable build config
const productName = IS_INSIDERS ? "Grida Insiders" : "Grida";
const appBundleId = IS_INSIDERS ? "co.grida.insiders" : "co.grida.desktop";
const icon = IS_INSIDERS ? "./images/insiders/icon" : "./images/icon";
const { version: desktopVersion, dependencies } = JSON.parse(
  fs.readFileSync(path.join(__dirname, "package.json"), "utf8")
) as { version: string; dependencies: Record<string, string> };
// GRIDA-SEC-005 — deep-link scheme, per channel so a dev build and an installed
// Grida never fight over one OS handler. Insiders targets the localhost editor
// (like dev) and so registers `grida-dev` to match the editor's dev redirect
// target; production owns `grida`. Must agree with `DEEP_LINK_SCHEME` in
// `src/env.ts` and the editor's `DESKTOP_AUTH_REDIRECT`.
const deepLinkScheme = IS_INSIDERS ? "grida-dev" : "grida";

const signingIdentity = process.env.APPLE_SIGNING_IDENTITY;
const entitlementsPath = path.join(
  __dirname,
  "build",
  "entitlements.mac.plist"
);

const pythonDirectory =
  path.join(path.sep, "Resources", "managed-python") + path.sep;
const pythonMinor = pythonLock.versions.python.split(".").slice(0, 2).join(".");
// Only CPython needs to load native wheels signed outside Grida's team.
// Do not give it the Electron app's JIT or device entitlements.
const pythonTools = new Map<string, string[]>([
  [
    path.join("bin", "python" + pythonMinor),
    ["com.apple.security.cs.disable-library-validation"],
  ],
  [path.join("bin", "uv"), []],
]);

function pythonEntitlements(file: string) {
  const relative = file.slice(
    file.lastIndexOf(pythonDirectory) + pythonDirectory.length
  );
  return (
    pythonTools.get(relative) ??
    (/\.(dylib|so)$/.test(relative) ? [] : undefined)
  );
}

function verifyPythonSigning(resources: string) {
  for (const [tool, keys] of pythonTools) {
    const file = path.join(resources, "managed-python", tool);
    const plist = execFileSync("/usr/bin/codesign", [
      "--display",
      "--entitlements",
      "-",
      "--xml",
      file,
    ]);
    const entitlements = execFileSync(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", "-"],
      {
        input: plist,
        encoding: "utf8",
      }
    );
    assert.deepEqual(
      JSON.parse(entitlements),
      Object.fromEntries(keys.map((key) => [key, true])),
      "Unexpected signed entitlements for " + tool
    );
  }
}

const osxSign = signingIdentity
  ? {
      identity: signingIdentity,
      // osx-sign also detects binary data such as Python's standard library ZIP.
      ignore: (file: string) =>
        (file.includes(pythonDirectory) &&
          pythonEntitlements(file) === undefined) ||
        file.includes(
          path.join(
            "Resources",
            filmExtension.resourceDirectory,
            "third-party"
          ) + path.sep
        ),
      optionsForFile: (file: string) =>
        file.includes(pythonDirectory)
          ? {
              hardenedRuntime: true,
              entitlements: pythonEntitlements(file) ?? [],
            }
          : {
              hardenedRuntime: true,
              entitlements: entitlementsPath,
              "entitlements-inherit": entitlementsPath,
              "gatekeeper-assess": false,
            },
    }
  : undefined;

const osxNotarize =
  process.env.APPLE_API_KEY &&
  process.env.APPLE_API_KEY_ID &&
  process.env.APPLE_API_ISSUER
    ? {
        appleApiKey: process.env.APPLE_API_KEY,
        appleApiKeyId: process.env.APPLE_API_KEY_ID,
        appleApiIssuer: process.env.APPLE_API_ISSUER,
      }
    : undefined;

// ───────────────────────────────────────────────────────────────────────────
// GRIDA-DESKTOP-BUILD-GUARD — ship the runtime-external dependencies.
//
// The Vite plugin bundles main/preload/sidecar and, by default, sets
// `packagerConfig.ignore` to drop everything except `.vite` — so NO
// node_modules ships, and anything the bundles leave `external` crashes the app
// on launch with "Cannot find module" (0.0.3: @grida/desktop-bridge; 0.0.4:
// node-pty). This is a known forge bug
// (electron/forge#3738, #3917, #4045).
//
// The manifest's dependencies are the Vite externals. Select their
// production closure at copy time. Electron Packager's default pruner also
// walks linked dev dependencies, whose pnpm transitive dependencies can
// resolve outside Desktop's hoisted node_modules layout.
//
// scripts/verify-packaged-bundle.mjs independently uses the emitted bundles
// to check the resulting archive for missing or extra dependencies.
let includeRuntimePackage: ReturnType<typeof runtimePackageFilter> | undefined;
function packageIgnore(file: string): boolean {
  if (!file) return false; // app root
  if (file === "/package.json") return false;
  if (/^\/\.vite\/native-resources(?:\/|$)/.test(file)) return true;
  if (file.startsWith("/.vite")) return false;
  if (file === "/node_modules" || file.startsWith("/node_modules/")) {
    includeRuntimePackage ??= runtimePackageFilter(__dirname, dependencies);
    return !includeRuntimePackage(file);
  }
  return true; // src, tsconfig, configs — Vite already bundled what's needed
}

function nativeArtifactRoot(): string {
  const artifacts = process.env.GRIDA_DESKTOP_NATIVE_ARTIFACTS;
  if (!artifacts || !path.isAbsolute(artifacts)) {
    throw new Error(
      "Desktop packaging requires an absolute native artifact root"
    );
  }
  return artifacts;
}

let packageVerified = false;

async function buildDesktopRenderer(mode: "development" | "production") {
  const configFile = path.join(__dirname, "vite.renderer.config.ts");
  if (
    mode === "development" &&
    process.env.GRIDA_DESKTOP_RENDERER_HOT === "1"
  ) {
    const { watchDesktopRenderer } =
      await import("./scripts/watch-desktop-renderer.mjs");
    await watchDesktopRenderer(
      configFile,
      path.join(__dirname, ".vite", "renderer")
    );
    return;
  }
  const { build } = await import("vite");
  await build({
    configFile,
    logLevel: "warn",
    mode,
  });
}

const config: ForgeConfig = {
  packagerConfig: {
    extraResource: [
      // .grida file preview icon for macOS
      "mac/dotgrida.icns",
    ],
    name: productName,
    // @electron/packager couples CFBundleDisplayName to `executableName`
    // (mac.ts updatePlist), so a fixed "desktop" here makes macOS attribute
    // the app — Dock, Notification Center banners, the notification
    // permission prompt — as "desktop" instead of the product name. On
    // macOS, omit it so executable + display name follow `name`; nothing
    // references Contents/MacOS/<binary> by literal path (the sidecar
    // respawns via process.execPath), and Squirrel.Mac replaces the whole
    // bundle on update. Windows/Linux keep "desktop": the exe name is
    // load-bearing for Squirrel shortcuts/updates and package paths.
    executableName: process.platform === "darwin" ? undefined : "desktop",
    prune: false,
    ignore: packageIgnore,
    // node-pty ships native binaries that must be unpacked. Its
    // native `pty.node` addon and `spawn-helper` executable cannot load/run
    // from inside an asar. @parcel/watcher is the same: its
    // per-platform prebuild package (`@parcel/watcher-<platform>-<arch>`)
    // carries the `.node` addon, which must load from the real filesystem.
    asar: {
      unpack: "**/node_modules/{node-pty,@parcel/watcher,@parcel/watcher-*}/**",
    },
    // Set the execute bit on the macOS spawn-helper before archiving.
    // The installed app can be mounted read-only.
    beforeAsar: [
      (buildPath, _version, _platform, _arch, done) => {
        const prebuilds = path.join(
          buildPath,
          "node_modules",
          "node-pty",
          "prebuilds"
        );
        if (fs.existsSync(prebuilds)) {
          for (const dir of fs.readdirSync(prebuilds)) {
            const helper = path.join(prebuilds, dir, "spawn-helper");
            if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
          }
        }
        done();
      },
    ],
    appBundleId: appBundleId,
    icon: icon,
    osxSign,
    osxNotarize,
    win32metadata: {
      CompanyName: "Grida Inc.",
    },
    protocols: [
      {
        name: "Grida",
        schemes: [deepLinkScheme],
      },
    ],
    extendInfo: "./Info.plist",
    appCategoryType: "public.app-category.developer-tools",
  },
  // Native dependencies and their @electron/rebuild policy:
  //
  // - node-pty ships N-API prebuilt binaries for darwin/win32 (its loader
  //   falls back to prebuilds/<platform>-<arch>), so rebuilding there is pure
  //   waste — and would force every dev machine to carry a C++ toolchain.
  //   Linux has no upstream prebuild, so it is the one platform where it must
  //   compile from source (GitHub's ubuntu runners ship the toolchain).
  //   node-abi is overridden in pnpm-workspace.yaml so the rebuild recognizes
  //   current Electron versions.
  // - @parcel/watcher ships N-API prebuilds for EVERY platform as
  //   separate `@parcel/watcher-<os>-<arch>` packages, so it must never be
  //   compiled from source. Rebuilding it is not just waste — it fails on the
  //   windows runner (no configured VS C++ build tools), and the N-API prebuild
  //   loads under Electron without an ABI-specific rebuild. Always ignore it;
  //   the shipped per-platform prebuild package provides the addon.
  rebuildConfig: {
    ignoreModules: [
      "@parcel/watcher",
      ...(process.platform === "linux" ? [] : ["node-pty"]),
    ],
  },
  hooks: {
    prePackage: async () => {
      packageVerified = false;
      nativeArtifactRoot();
      includeRuntimePackage = undefined;
    },
    packageAfterCopy: async (
      _forgeConfig,
      appPath,
      _version,
      platform,
      arch
    ) => {
      const artifacts = nativeArtifactRoot();
      const script = path.join(
        __dirname,
        "scripts",
        "native-agent-package.mjs"
      );
      execFileSync(
        process.execPath,
        [script, path.dirname(appPath), artifacts, platform, arch],
        {
          stdio: "inherit",
        }
      );
      execFileSync(
        process.execPath,
        [
          path.join(__dirname, "scripts", "bundled-programs.mjs"),
          path.dirname(appPath),
          platform,
          arch,
        ],
        { stdio: "inherit" }
      );
      stageBundledFilm(path.dirname(appPath), platform, arch);
      await stageBundledPython(path.dirname(appPath), platform, arch);
    },
    // GRIDA-DESKTOP-BUILD-GUARD — after packaging, verify every externalized
    // require (and its full transitive closure) actually resolves in the
    // packaged app. A missing dependency fails the build HERE instead of
    // crashing on a user's machine with "Cannot find module". Runs on
    // package / make / publish, locally and in CI.
    postPackage: async (_forgeConfig, { outputPaths }) => {
      if (!outputPaths.length) throw new Error("No Desktop package to verify");
      const script = path.join(
        __dirname,
        "scripts",
        "verify-packaged-bundle.mjs"
      );
      for (const outputPath of outputPaths) {
        const target = /-(darwin|linux|win32)-(arm64|x64)$/.exec(
          path.basename(outputPath)
        );
        if (!target) throw new Error("Unsupported native agent package target");
        const resources =
          target[1] === "darwin"
            ? path.join(
                outputPath,
                productName + ".app",
                "Contents",
                "Resources"
              )
            : path.join(outputPath, "resources");
        await verifyBundledPython(resources, target[1], target[2]);
        if (osxSign && target[1] === "darwin") verifyPythonSigning(resources);
        execFileSync(
          process.execPath,
          [script, outputPath, "--native-agent", target[1], target[2]],
          { stdio: "inherit" }
        );
      }
      packageVerified = true;
    },
    preMake: async () => {
      if (!packageVerified)
        throw new Error("Desktop installers require a fresh verified package");
      packageVerified = false;
    },
  },
  makers: [
    new MakerSquirrel((arch) => {
      return {
        setupExe: `${productName}.Setup.${desktopVersion}.${arch}.exe`,
        name: appBundleId + `.${arch}`,
        title: productName,
        iconUrl: "https://grida.co/favicon.ico",
        loadingGif: "./images/loadingGif.gif",
        setupIcon: "./images/icon.ico",
      } satisfies MakerSquirrelConfig;
    }),
    new MakerZIP({}, ["darwin"]),
    new MakerDMG(() => {
      return {
        overwrite: true,
        icon: icon + ".icns",
        title: productName,
        background: "./images/dmg-background.png",
      };
    }, ["darwin"]),
    new MakerRpm((arch) => ({
      options: {
        productName: productName,
        name: productName,
        // RPM uses a tilde to order the release candidate before the final build.
        version: desktopVersion.replace("-", "~"),
        icon: "./images/icon.png",
        mimeType: [
          // grida:// (prod) / grida-dev:// (insiders) deep linking
          `x-scheme-handler/${deepLinkScheme}`,
        ],
        // GRIDA-SEC-004 — native retained-service filesystem/PID/network
        // namespaces and inherited seccomp use the system bubblewrap binary.
        requires: [
          "bubblewrap",
          ...(supportsFilm("linux", arch) ? ["vulkan-loader"] : []),
        ],
      },
    })),
    new MakerDeb((arch) => ({
      options: {
        productName: productName,
        name: productName,
        icon: "./images/icon.png",
        mimeType: [
          // grida:// (prod) / grida-dev:// (insiders) deep linking
          `x-scheme-handler/${deepLinkScheme}`,
        ],
        // GRIDA-SEC-004 — see MakerRpm comment above.
        depends: [
          "bubblewrap",
          ...(supportsFilm("linux", arch) ? ["libvulkan1"] : []),
        ],
      },
    })),
  ],
  plugins: [
    new VitePlugin({
      // `build` can specify multiple entry builds, which can be Main process, Preload scripts, Worker process, etc.
      // If you are familiar with Vite configuration, it will look really familiar.
      build: [
        {
          entry: "src/main.ts",
          config: "vite.main.config.ts",
          target: "main",
        },
        {
          entry: "src/preload.ts",
          config: "vite.preload.config.ts",
          target: "preload",
        },
        {
          // GRIDA-SEC-016 — isolated click intents, never the application bridge.
          entry: "src/browser-guest-preload.ts",
          config: "vite.preload.config.ts",
          target: "preload",
        },
        {
          // GRIDA-SEC-004 — build the local deletion confirmation and its styles.
          entry:
            "../editor/scaffolds/desktop/shared/chat-deletion-renderer.tsx",
          config: "vite.chat-deletion-dialog.config.ts",
          target: "preload",
        },
        {
          // Services sidecar. Runs in Electron-as-Node and starts the
          // retained media and host services. Forge emits
          // `.vite/build/services-sidecar.js`
          // next to `main.js`. GRIDA-SEC-004.
          entry: "src/services-sidecar.ts",
          config: "vite.services-sidecar.config.ts",
          target: "main",
        },
      ],
      renderer: [],
    }),
    {
      name: "bundled-desktop-renderer",
      __isElectronForgePlugin: true,
      init() {},
      getHooks: () => ({
        // Run after Forge Vite clears .vite. Both launches serve the compiled
        // renderer through the same grida-app protocol in Main.
        preStart: () => buildDesktopRenderer("development"),
        prePackage: () => buildDesktopRenderer("production"),
      }),
    },
    // Fuses are used to enable/disable various Electron functionality
    // at package time, before code signing the application
    new FusesPlugin({
      version: FuseVersion.V1,
      // GRIDA-SEC-004 — must be `true` so the supervisor can
      // `child_process.spawn(process.execPath, ..., { env: {
      // ELECTRON_RUN_AS_NODE: '1' } })` to boot the services sidecar
      // inside native process confinement. Residual risk: a local attacker who
      // already controls the binary can pass the same env var to
      // run arbitrary JS — but they already own the binary, so this
      // is not a new vector.
      [FuseV1Options.RunAsNode]: true,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};

export default config;
