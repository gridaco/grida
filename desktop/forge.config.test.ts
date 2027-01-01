import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import os from "node:os";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedForgeConfig } from "@electron-forge/shared-types";
import config from "./forge.config";
import {
  interpreter as python,
  standardLibrary,
  minor,
} from "./python/layout.mjs";
import {
  buildNativeAgentArtifacts,
  nativeBuild,
  stageNativeAgent,
  verifyNativeAgent,
  verifyNativeAgentRuntime,
} from "./scripts/native-agent-package.mjs";
import { verifyRendererBundle } from "./scripts/verify-renderer-bundle.mjs";
import { verifyLocalAgents } from "./scripts/bundled-local-agents.mjs";
import { runtimePackageFilter } from "./scripts/runtime-packages.mjs";

// The installer guard below builds a synthetic foreign package offline.
// Real runtime staging and verification run on each packaging target.
vi.mock("./python/product/bundle.mjs", () => ({
  stageBundledPython: vi.fn<typeof stageBundledPython>(),
  verifyBundledPython: vi.fn<typeof verifyBundledPython>(),
}));
import {
  stageBundledPython,
  verifyBundledPython,
} from "./python/product/bundle.mjs";

const { fixtureBinary } = (await import(
  new URL("../scripts/cli-release/native-fixture.mjs", import.meta.url).href
)) as { fixtureBinary(platform: { os: string; cpu: string }): Buffer };

const ignore = config.packagerConfig?.ignore;
if (typeof ignore !== "function") {
  throw new Error("Desktop packaging must expose its file filter");
}

const manifest = JSON.parse(
  fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "package.json"),
    "utf8"
  )
) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

describe("Desktop package file filter", () => {
  it("excludes development native resources from the application archive", () => {
    expect(ignore("/.acp-dev/home/chat-preload.js")).toBe(true);
    expect(ignore("/.acp-dev/home/adapters/claude.mjs")).toBe(true);
    expect(ignore("/.native-resources")).toBe(true);
    expect(ignore("/.native-resources/native-agent/grida-agent")).toBe(true);
    expect(
      ignore("/.native-resources/native-agent/grida-desktop-registry")
    ).toBe(true);
    expect(
      ignore("/.native-resources/native-agent/agent-kit-sandbox-helper")
    ).toBe(true);
  });
  it("excludes every linked workspace package before creating the archive", () => {
    const linked = Object.entries({
      ...manifest.dependencies,
      ...manifest.devDependencies,
    }).filter(([, specifier]) => specifier.startsWith("link:../packages/"));

    expect(linked.map(([name]) => name)).toContain("@grida/ai");
    for (const [name] of linked) {
      expect(ignore(`/node_modules/${name}`)).toBe(true);
      expect(ignore(`/node_modules/${name}/dist/index.js`)).toBe(true);
    }
  });

  it("ships the bundles and runtime dependencies", () => {
    for (const file of [
      "/node_modules/@hono/node-server/index.js",
      "/node_modules/hono/index.js",
      "/.vite/build/main.js",
      "/package.json",
    ]) {
      expect(ignore(file)).toBe(false);
    }
    for (const file of [
      "/node_modules/.pnpm",
      "/node_modules/@grida",
      "/node_modules/vite",
    ]) {
      expect(ignore(file)).toBe(true);
    }
  });

  it("walks production and installed optional dependencies without following a development link", () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "grida-runtime-packages-")
    );
    const desktop = path.join(root, "desktop");
    const modules = path.join(desktop, "node_modules");
    const writeManifest = (directory: string, manifest: object) => {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(
        path.join(directory, "package.json"),
        JSON.stringify(manifest)
      );
    };
    try {
      const runtime = path.join(modules, "@vendor/runtime");
      writeManifest(runtime, {
        dependencies: { dependency: "1", absent: "1" },
        optionalDependencies: { absent: "1", "@vendor/prebuild": "1" },
      });
      writeManifest(path.join(modules, "dependency"), {});
      writeManifest(path.join(runtime, "node_modules/@vendor/prebuild"), {});
      const linked = path.join(root, "workspace-package");
      writeManifest(linked, { dependencies: { "pnpm-only-transitive": "1" } });
      fs.symlinkSync(linked, path.join(modules, "dev-consumer"), "junction");

      expect(config.packagerConfig?.prune).toBe(false);
      const include = runtimePackageFilter(desktop, { "@vendor/runtime": "1" });
      for (const file of [
        "/node_modules",
        "/node_modules/@vendor",
        "/node_modules/@vendor/runtime/package.json",
        "/node_modules/@vendor/runtime/node_modules/@vendor/prebuild/index.node",
        "/node_modules/dependency/index.js",
      ]) {
        expect(include(file)).toBe(true);
      }
      expect(include("/node_modules/dev-consumer")).toBe(false);
      expect(
        include("/node_modules/@vendor/runtime/node_modules/dev-tool")
      ).toBe(false);

      const parentModules = path.join(root, "node_modules");
      fs.mkdirSync(parentModules);
      fs.renameSync(
        path.join(modules, "dependency"),
        path.join(parentModules, "dependency")
      );
      writeManifest(path.join(parentModules, "absent"), {});
      expect(() =>
        runtimePackageFilter(desktop, { "@vendor/runtime": "1" })
      ).toThrow("dependency (needed by @vendor/runtime)");
      // A different spelling of the same root must still stop the walk there.
      expect(() =>
        runtimePackageFilter(`${desktop}${path.sep}.`, {
          "@vendor/runtime": "1",
        })
      ).toThrow("dependency (needed by @vendor/runtime)");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Desktop native agent package", () => {
  it("requires explicit artifacts before building for a different platform", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "grida-native-target-"));
    try {
      const foreign = process.platform === "linux" ? "darwin" : "linux";
      expect(() => buildNativeAgentArtifacts(root, foreign, "x64")).toThrow(
        "Cross-target packages require GRIDA_DESKTOP_NATIVE_ARTIFACTS"
      );
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function stage(osName: string, cpu: string, helper = true) {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "grida-native-package-")
    );
    const resources = path.join(root, "resources");
    const artifacts = path.join(root, "artifacts");
    const target = path.join(artifacts, `${osName}-${cpu}`);
    fs.mkdirSync(resources);
    fs.mkdirSync(target, { recursive: true });
    const bytes = fixtureBinary({ os: osName, cpu });
    for (const name of ["grida-agent", "grida-desktop-registry"])
      fs.writeFileSync(
        path.join(target, osName === "win32" ? name + ".exe" : name),
        bytes
      );
    if (helper && osName !== "win32") {
      fs.writeFileSync(path.join(target, "agent-kit-sandbox-helper"), bytes);
    }
    return {
      resources,
      artifacts,
      target,
      close: () => fs.rmSync(root, { recursive: true, force: true }),
    };
  }

  it("stages examples without chat in Windows development only", () => {
    const options = { development: true };
    const fixture = stage("win32", "x64");
    try {
      fs.unlinkSync(path.join(fixture.target, "grida-agent.exe"));
      expect(nativeBuild("win32", "x64", options)).toEqual({
        selection: [
          "-p",
          "grida-desktop-registry",
          "--bin",
          "grida-desktop-registry",
        ],
        names: ["grida-desktop-registry.exe"],
      });
      stageNativeAgent(
        fixture.resources,
        fixture.artifacts,
        "win32",
        "x64",
        options
      );
      expect(
        fs.readdirSync(path.join(fixture.resources, "native-agent"))
      ).toEqual(["grida-desktop-registry.exe"]);
      expect(() =>
        verifyNativeAgent(fixture.resources, "win32", "x64")
      ).toThrow("resource contents do not match");
    } finally {
      fixture.close();
    }
  });

  // Four ASAR builds and verifier subprocesses can exceed 5s on Intel macOS CI.
  it("allows installers only after staging and verifying this package", async () => {
    const platform =
      process.platform === "linux" && process.arch === "arm64"
        ? "darwin"
        : "linux";
    const arch = platform === "linux" ? "arm64" : "x64";
    const fixture = stage(platform, arch);
    const { prePackage, packageAfterCopy, postPackage, preMake } =
      config.hooks ?? {};
    if (
      typeof prePackage !== "function" ||
      typeof packageAfterCopy !== "function" ||
      typeof postPackage !== "function" ||
      typeof preMake !== "function"
    ) {
      throw new Error("Desktop packaging hooks are required");
    }
    const forge = config as ResolvedForgeConfig;
    const root = path.dirname(fixture.resources);
    const outputPath = path.join(root, `Grida-${platform}-${arch}`);
    const resources = path.join(outputPath, "resources");
    const app = path.join(root, "app");
    const build = path.join(app, ".vite", "build");
    const renderer = path.join(app, ".vite", "renderer", "desktop");
    const { createPackage } = createRequire(import.meta.url)(
      "@electron/asar"
    ) as {
      createPackage(source: string, target: string): Promise<fs.WriteStream>;
    };
    // The ASAR writer returns its ended stream before the writes finish.
    const pack = async () =>
      finished(await createPackage(app, path.join(resources, "app.asar")));
    try {
      // The installer guard uses a foreign target, whose optional npm
      // package is intentionally absent from the host's normal install.
      const packages = path.join(root, "node_modules");
      const fx = "@grida/fx";
      const version = manifest.devDependencies?.[fx];
      const fxTarget = `${fx}-${platform}-${arch}${platform === "linux" ? "-gnu" : ""}`;
      const engine = path.join(packages, fxTarget);
      fs.mkdirSync(path.join(packages, fx), { recursive: true });
      fs.mkdirSync(path.join(engine, "bin"), { recursive: true });
      fs.writeFileSync(
        path.join(packages, fx, "package.json"),
        JSON.stringify({
          name: fx,
          version,
          optionalDependencies: { [fxTarget]: version },
        })
      );
      fs.writeFileSync(
        path.join(engine, "package.json"),
        JSON.stringify({ name: fxTarget, version })
      );
      fs.writeFileSync(path.join(engine, "LICENSE"), "fixture license");
      fs.writeFileSync(
        path.join(engine, "bin", "grida-fx"),
        fixtureBinary({ os: platform, cpu: arch })
      );
      vi.stubEnv("NODE_PATH", packages);
      vi.stubEnv("GRIDA_DESKTOP_NATIVE_ARTIFACTS", undefined);
      await expect(prePackage(forge, platform, arch)).rejects.toThrow(
        "Desktop packaging requires an absolute native artifact root"
      );
      await expect(preMake(forge)).rejects.toThrow(
        "Desktop installers require a fresh verified package"
      );
      vi.stubEnv("GRIDA_DESKTOP_NATIVE_ARTIFACTS", fixture.artifacts);
      await prePackage(forge, platform, arch);
      fs.mkdirSync(resources, { recursive: true });
      fs.mkdirSync(build, { recursive: true });
      const writeRendererFile = (name: string, content = "fixture") => {
        const target = path.join(renderer, name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      };
      writeRendererFile(
        "index.html",
        '<head><script type="module" src="/assets/index.js"></script><link rel="stylesheet" href="/assets/index.css"></head>'
      );
      writeRendererFile(
        ".vite/manifest.json",
        JSON.stringify({
          "index.html": {
            file: "assets/index.js",
            css: ["assets/index.css"],
            dynamicImports: ["lazy.ts"],
          },
          "lazy.ts": { file: "assets/lazy.js" },
        })
      );
      writeRendererFile(
        ".vite/workbench-assets.json",
        JSON.stringify(["onboarding/welcome.webp"])
      );
      writeRendererFile(
        "assets/index.js",
        'const artwork = "/assets/brand/wordmark.svg";'
      );
      writeRendererFile("assets/index.css", "body {}");
      writeRendererFile("assets/lazy.js", "void 0;");
      writeRendererFile("assets/brand/wordmark.svg");
      writeRendererFile("assets/grida_canvas_wasm.wasm");
      writeRendererFile("assets/pdf.worker.min.mjs");
      writeRendererFile("onboarding/welcome.webp");
      writeRendererFile(
        "templates/slides/index.json",
        JSON.stringify(["deck.canvas.zip"])
      );
      writeRendererFile("templates/slides/deck.canvas.zip");
      const updatePage = fs.readFileSync(
        new URL("./src/main/desktop-update-page.html", import.meta.url),
        "utf8"
      );
      const bundledPage = `const page = ${JSON.stringify(updatePage)};`;
      fs.writeFileSync(
        path.join(build, "main.js"),
        `${bundledPage}\nrequire("missing-runtime-fixture");`
      );
      await pack();
      await packageAfterCopy(
        forge,
        path.join(resources, "app"),
        "",
        platform,
        arch
      );
      await expect(preMake(forge)).rejects.toThrow(
        "Desktop installers require a fresh verified package"
      );
      expect(stageBundledPython).toHaveBeenCalledWith(
        resources,
        platform,
        arch
      );
      const packaged = { platform, arch, outputPaths: [outputPath] };
      vi.mocked(verifyBundledPython).mockRejectedValueOnce(
        new Error("invalid Python payload")
      );
      await expect(postPackage(forge, packaged)).rejects.toThrow(
        "invalid Python payload"
      );
      await expect(preMake(forge)).rejects.toThrow(
        "Desktop installers require a fresh verified package"
      );
      await expect(postPackage(forge, packaged)).rejects.toThrow(
        /verify-packaged-bundle/
      );
      await expect(preMake(forge)).rejects.toThrow(
        "Desktop installers require a fresh verified package"
      );
      fs.writeFileSync(path.join(build, "main.js"), "void 0;");
      await pack();
      await expect(postPackage(forge, packaged)).rejects.toThrow(
        /verify-packaged-bundle/
      );
      fs.writeFileSync(path.join(build, "main.js"), bundledPage);
      for (const asset of [
        "assets/index.css",
        "assets/lazy.js",
        "assets/brand/wordmark.svg",
        "assets/grida_canvas_wasm.wasm",
        "onboarding/welcome.webp",
        "templates/slides/deck.canvas.zip",
      ]) {
        const filepath = path.join(renderer, asset);
        fs.renameSync(filepath, `${filepath}.missing`);
        expect(() => verifyRendererBundle(renderer)).toThrow(
          `Missing packaged renderer asset: ${asset}`
        );
        fs.renameSync(`${filepath}.missing`, filepath);
      }
      const manifestPath = ".vite/manifest.json";
      const originalManifest = fs.readFileSync(
        path.join(renderer, manifestPath),
        "utf8"
      );
      const rendererManifest = JSON.parse(originalManifest);
      for (const unservableChunk of [
        "assets/__vite-browser-external-fixture.js",
        "assets/fixture.txt",
      ]) {
        rendererManifest["lazy.ts"].file = unservableChunk;
        writeRendererFile(unservableChunk, "void 0;");
        writeRendererFile(manifestPath, JSON.stringify(rendererManifest));
        expect(() => verifyRendererBundle(renderer)).toThrow(
          `Renderer manifest path cannot be served: ${unservableChunk}`
        );
        fs.unlinkSync(path.join(renderer, unservableChunk));
      }
      writeRendererFile(manifestPath, originalManifest);
      for (const schema of ["model-facts", "agents"]) {
        writeRendererFile(
          "assets/lazy.js",
          `const raw = {"$schema":"https://grida.co/schemas/ai-${schema}-v2.json"};`
        );
        expect(() => verifyRendererBundle(renderer)).toThrow(
          "Models V2 data in renderer chunk"
        );
      }
      writeRendererFile("assets/lazy.js", "void 0;");
      const lazyChunk = path.join(renderer, "assets/lazy.js");
      fs.renameSync(lazyChunk, `${lazyChunk}.missing`);
      await pack();
      await expect(postPackage(forge, packaged)).rejects.toThrow(
        /verify-packaged-bundle/
      );
      fs.renameSync(`${lazyChunk}.missing`, lazyChunk);
      await pack();
      await postPackage(forge, packaged);
      await expect(preMake(forge)).resolves.toBeUndefined();
      await expect(preMake(forge)).rejects.toThrow(
        "Desktop installers require a fresh verified package"
      );
    } finally {
      vi.unstubAllEnvs();
      fixture.close();
    }
  }, 20_000);

  it("statically verifies foreign packages without executing their binary", async () => {
    const platform = process.platform === "linux" ? "darwin" : "linux";
    const arch = "x64";
    const fixture = stage(platform, arch);
    try {
      stageNativeAgent(fixture.resources, fixture.artifacts, platform, arch);
      await expect(
        verifyNativeAgentRuntime(fixture.resources, platform, arch)
      ).resolves.toBe(false);
      fs.unlinkSync(
        path.join(fixture.resources, "native-agent", "agent-kit-sandbox-helper")
      );
      await expect(
        verifyNativeAgentRuntime(fixture.resources, platform, arch)
      ).rejects.toThrow(
        "Native agent resource contents do not match the target"
      );
    } finally {
      fixture.close();
    }
  });

  it.each([
    ["darwin", "arm64"],
    ["linux", "x64"],
    ["win32", "x64"],
  ])(
    "stages the required %s %s executables outside the app archive",
    (platform, arch) => {
      const fixture = stage(platform, arch);
      try {
        stageNativeAgent(fixture.resources, fixture.artifacts, platform, arch);
        const directory = path.join(fixture.resources, "native-agent");
        const suffix = platform === "win32" ? ".exe" : "";
        const registry = "grida-desktop-registry" + suffix;
        expect(verifyNativeAgent(fixture.resources, platform, arch)).toBe(
          path.join(directory, "grida-agent" + suffix)
        );
        expect(fs.readFileSync(path.join(directory, registry))).toEqual(
          fs.readFileSync(path.join(fixture.target, registry))
        );
        expect(() =>
          stageNativeAgent(fixture.resources, fixture.artifacts, platform, arch)
        ).toThrow("already exists");
        fs.writeFileSync(
          path.join(fixture.resources, "native-agent", "unexpected"),
          ""
        );
        expect(() =>
          verifyNativeAgent(fixture.resources, platform, arch)
        ).toThrow("resource contents do not match");
        fs.unlinkSync(path.join(directory, "unexpected"));
        fs.unlinkSync(path.join(directory, registry));
        expect(() =>
          verifyNativeAgent(fixture.resources, platform, arch)
        ).toThrow("resource contents do not match");
      } finally {
        fixture.close();
      }
    }
  );

  it("leaves no published directory when the helper is missing or has the wrong architecture", () => {
    const fixture = stage("darwin", "arm64", false);
    try {
      const install = () =>
        stageNativeAgent(
          fixture.resources,
          fixture.artifacts,
          "darwin",
          "arm64"
        );
      expect(install).toThrow("ENOENT");
      expect(fs.readdirSync(fixture.resources)).toEqual([]);
      fs.writeFileSync(
        path.join(fixture.target, "agent-kit-sandbox-helper"),
        fixtureBinary({ os: "darwin", cpu: "x64" })
      );
      expect(install).toThrow("architecture does not match");
      expect(fs.readdirSync(fixture.resources)).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it.skipIf(process.platform === "win32")(
    "refuses aliased artifacts and non-executable packaged files",
    () => {
      const fixture = stage("linux", "arm64");
      try {
        const helper = path.join(fixture.target, "agent-kit-sandbox-helper");
        fs.renameSync(helper, `${helper}.real`);
        fs.symlinkSync(`${helper}.real`, helper);
        const install = () =>
          stageNativeAgent(
            fixture.resources,
            fixture.artifacts,
            "linux",
            "arm64"
          );
        expect(install).toThrow("regular file");
        fs.unlinkSync(helper);
        fs.renameSync(`${helper}.real`, helper);
        install();
        fs.chmodSync(
          path.join(fixture.resources, "native-agent", "grida-agent"),
          0o644
        );
        expect(() =>
          verifyNativeAgent(fixture.resources, "linux", "arm64")
        ).toThrow("permissions");
      } finally {
        fixture.close();
      }
    }
  );
});

it.skipIf(process.platform === "win32")(
  "requires the staged adapters and popup preload only on Apple silicon",
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "grida-local-agents-"));
    try {
      expect(verifyLocalAgents(root, "darwin", "x64")).toBe(false);
      expect(() => verifyLocalAgents(root, "darwin", "arm64")).toThrow(
        "ENOENT"
      );
      const directory = path.join(root, "adapters");
      fs.mkdirSync(directory);
      for (const name of ["claude", "codex"])
        fs.writeFileSync(path.join(directory, name + ".mjs"), "export {};");
      fs.writeFileSync(
        path.join(directory, "NOTICES.txt"),
        "@agentclientprotocol/claude-agent-acp@1\n@agentclientprotocol/codex-acp@1"
      );
      fs.writeFileSync(path.join(root, "chat-preload.js"), "void 0;");
      expect(() => verifyLocalAgents(root, "linux", "arm64")).toThrow(
        "Unexpected local agent resources"
      );
      expect(verifyLocalAgents(root, "darwin", "arm64")).toBe(true);
      fs.chmodSync(path.join(directory, "codex.mjs"), 0o666);
      expect(() => verifyLocalAgents(root, "darwin", "arm64")).toThrow(
        "Invalid local agent resource"
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
);

it("rejects packaging a development Home launch", async () => {
  vi.stubEnv("GRIDA_DESKTOP_LOCAL_AGENTS", "1");
  vi.resetModules();
  try {
    const { default: home } = await import("./forge.config");
    const prePackage = home.hooks?.prePackage;
    if (typeof prePackage !== "function")
      throw new Error("Missing Desktop packaging guard");
    await expect(
      prePackage(home as ResolvedForgeConfig, "darwin", "arm64")
    ).rejects.toThrow("GRIDA_DESKTOP_LOCAL_AGENTS");
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});

it("keeps native wheel loading scoped to the bundled interpreter", async () => {
  vi.stubEnv("APPLE_SIGNING_IDENTITY", "fixture");
  vi.resetModules();
  try {
    const { default: signed } = await import("./forge.config");
    const signing = signed.packagerConfig?.osxSign;
    if (
      !signing ||
      signing === true ||
      typeof signing.ignore !== "function" ||
      !signing.optionsForFile
    )
      throw new Error("Missing macOS signing policy");
    const contents = path.resolve("Grida.app", "Contents");
    const registry = path.join(
      contents,
      "Resources",
      "native-agent",
      "grida-desktop-registry"
    );
    expect(signing.ignore(registry)).toBe(false);
    expect(signing.optionsForFile(registry)).toMatchObject({
      hardenedRuntime: true,
    });
    const root = path.join(contents, "Resources", "managed-python");
    const interpreter = path.join(root, python);
    expect(signing.ignore(interpreter)).toBe(false);
    expect(signing.optionsForFile(interpreter)).toEqual({
      hardenedRuntime: true,
      entitlements: ["com.apple.security.cs.disable-library-validation"],
    });
    for (const file of ["bin/uv", "lib/native.so", "lib/shared.dylib"]) {
      const target = path.join(root, file);
      expect(signing.ignore(target)).toBe(false);
      expect(signing.optionsForFile(target)).toEqual({
        hardenedRuntime: true,
        entitlements: [],
      });
    }
    for (const data of [
      standardLibrary,
      "grida-python",
      "lib/python" + minor,
      "lib/uv",
    ]) {
      expect(signing.ignore(path.join(root, data))).toBe(true);
    }
    expect(
      signing.optionsForFile(path.join(contents, "MacOS", "Grida"))
    ).toMatchObject({
      hardenedRuntime: true,
      entitlements: path.join(__dirname, "build", "entitlements.mac.plist"),
    });
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});
