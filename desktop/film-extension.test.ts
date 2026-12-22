import {
  chmod,
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import libnothing from "libnothing/package.json" with { type: "json" };
import { resolveRuntime } from "libnothing/runtime";
import { afterEach, expect, test, vi } from "vitest";
import desktopPackage from "./package.json" with { type: "json" };
import {
  filmEditorAliases,
  filmExtension,
  resolveFilmHost,
  supportsFilm,
  supportsFilmGlibc,
} from "./film-extension.mjs";
import {
  stageBundledFilm,
  verifyBundledFilm,
} from "./scripts/bundled-film.mjs";
import { FilmCommand } from "./src/main/film-command";

afterEach(() => vi.unstubAllEnvs());

test("Desktop pins the Nothing editor and runtime to the same release", () => {
  expect(desktopPackage.devDependencies).toMatchObject({
    [filmExtension.sdkPackage]: libnothing.version,
    [filmExtension.package]: libnothing.version,
  });
});

test.each([
  ["2.9", "2.35", false],
  ["2.34", "2.35", false],
  ["2.35", "2.35", true],
  ["2.36", "2.35", true],
  ["3.0", "2.35", true],
  [undefined, "2.35", false],
  ["2.36", undefined, false],
])(
  "checks Film's glibc floor with runtime %s and minimum %s",
  (runtime, minimum, expected) => {
    expect(supportsFilmGlibc(runtime, minimum)).toBe(expected);
  }
);

test.skipIf(!supportsFilm(process.platform, process.arch))(
  "source launches use the host selected by libnothing by default",
  async () => {
    vi.stubEnv("GRIDA_NOTHING_CHECKOUT", undefined);
    vi.stubEnv("NOTHING_HOST_BIN", undefined);
    const installed = resolveRuntime();
    const runtime = await resolveFilmHost({
      isPackaged: false,
      resourcesPath: "",
    });
    expect(runtime?.executable).toBe(installed.executable);
    expect((await FilmCommand.resolve(runtime))?.path).toBe(
      process.platform === "win32"
        ? undefined
        : path.join(installed.directory, "nothing")
    );
  }
);

test.skipIf(!supportsFilm(process.platform, process.arch))(
  "the staged Film runtime starts on its native target",
  // Staging and cleanup surround two native probes with 5s deadlines each.
  { timeout: 20_000 },
  async () => {
    const resourcesPath = await mkdtemp(path.join(tmpdir(), "grida-film-"));
    try {
      stageBundledFilm(resourcesPath, process.platform, process.arch);
      expect(
        verifyBundledFilm(resourcesPath, process.platform, process.arch)
      ).toBe(true);
    } finally {
      await rm(resourcesPath, { recursive: true, force: true });
    }
  }
);

test.skipIf(
  !supportsFilm(process.platform, process.arch) || process.platform === "win32"
)("Film Chat receives only the audited CLI and its media runtime", async () => {
  const resources = await realpath(
    await mkdtemp(path.join(tmpdir(), "grida-film-"))
  );
  try {
    const packagePath = path.join(resources, filmExtension.resourceDirectory);
    const directory = path.join(packagePath, "native");
    const declared = [
      "nothing-host",
      "nothing",
      "ffmpeg",
      "ffprobe",
      "lib/libsample.so",
    ];
    await mkdir(path.join(directory, "lib"), { recursive: true });
    for (const file of declared)
      await writeFile(path.join(directory, file), file, { mode: 0o700 });
    await writeFile(
      path.join(directory, "nothing-runtime.json"),
      JSON.stringify({ minimumGlibc: "2.35", mpeg4Export: false })
    );
    const closure = path.join(packagePath, "native-closure.json");
    const writeClosure = (files: string[]) =>
      writeFile(
        closure,
        JSON.stringify(files.map((file) => ({ path: `native/${file}` })))
      );
    const runtime = await resolveFilmHost({
      isPackaged: true,
      resourcesPath: resources,
    });
    await writeClosure(declared.filter((file) => file !== "nothing"));
    expect(await FilmCommand.resolve(runtime)).toBeUndefined();

    await writeClosure(declared);
    const command = await FilmCommand.resolve(runtime);
    expect(command?.path).toBe(path.join(directory, "nothing"));
    expect(command?.bundledSkill).toBeUndefined();
    expect(
      command?.files?.map((file) => [file.relativePath, file.executable])
    ).toEqual([
      ["nothing-runtime.json", false],
      ["ffmpeg", true],
      ["ffprobe", true],
      ["lib/libsample.so", false],
    ]);

    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await chmod(closure, 0o666);
      expect(await FilmCommand.resolve(runtime)).toBeUndefined();
      await chmod(closure, 0o644);
      await writeClosure([...declared, "lib/../../outside"]);
      expect(await FilmCommand.resolve(runtime)).toBeUndefined();
      await writeClosure(declared);
      await rm(path.join(directory, "ffprobe"));
      await symlink(
        path.join(directory, "ffmpeg"),
        path.join(directory, "ffprobe")
      );
      expect(await FilmCommand.resolve(runtime)).toBeUndefined();
      expect(warning).toHaveBeenCalledTimes(3);
    } finally {
      warning.mockRestore();
    }
  } finally {
    await rm(resources, { recursive: true, force: true });
  }
});

test.skipIf(!supportsFilm(process.platform, process.arch))(
  "a runtime checkout supplies the debug host and every editor import",
  async () => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "grida-film-"))
    );
    try {
      const workspace = path.join(root, "runtime");
      const sdk = path.join(workspace, "web", "editor-kit");
      const host = path.join(
        workspace,
        "target",
        "debug",
        process.platform === "win32" ? "nothing-host.exe" : "nothing-host"
      );
      await mkdir(path.dirname(host), { recursive: true });
      await writeFile(host, "", { mode: 0o700 });
      await mkdir(sdk, { recursive: true });
      const exports: Record<string, string> = {};
      const expected: Record<string, string> = {};
      for (const entry of [
        "client",
        "electron-main",
        "electron-preload",
        "media",
        "media.css",
        "preview",
        "timeline",
        "timeline.css",
        "types",
        "viewer",
      ]) {
        const file = entry.endsWith(".css") ? entry : `${entry}.ts`;
        await writeFile(path.join(sdk, file), "");
        exports[`./${entry}`] = `./${file}`;
        expected[`@nothing-sdk/editor/${entry}`] = path.join(sdk, file);
      }
      await writeFile(
        path.join(sdk, "package.json"),
        JSON.stringify({ exports })
      );
      vi.stubEnv("GRIDA_NOTHING_CHECKOUT", workspace);
      vi.stubEnv("NOTHING_HOST_BIN", undefined);
      await expect(filmEditorAliases("development")).resolves.toEqual(expected);
      await expect(
        resolveFilmHost({ isPackaged: false, resourcesPath: root })
      ).resolves.toEqual({
        executable: host,
        exportAvailable: true,
        checkout: true,
      });
      await rm(path.join(sdk, "media.ts"));
      await expect(filmEditorAliases("development")).rejects.toThrow(
        /export .\/media is missing/
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

test("an explicit Nothing host requires a source checkout during development", async () => {
  vi.stubEnv("GRIDA_NOTHING_CHECKOUT", undefined);
  vi.stubEnv("NOTHING_HOST_BIN", "/nothing-host");
  await expect(filmEditorAliases("development")).rejects.toThrow(
    /NOTHING_HOST_BIN requires GRIDA_NOTHING_CHECKOUT/
  );
});

test.skipIf(!supportsFilm(process.platform, process.arch))(
  "the local Film host accepts an explicit executable without a debug build",
  async () => {
    const checkout = await mkdtemp(path.join(tmpdir(), "grida-film-"));
    try {
      const host = path.join(
        checkout,
        "custom-profile",
        process.platform === "win32" ? "nothing-host.exe" : "nothing-host"
      );
      await mkdir(path.dirname(host), { recursive: true });
      await writeFile(host, "", { mode: 0o700 });
      vi.stubEnv("GRIDA_NOTHING_CHECKOUT", checkout);
      vi.stubEnv("NOTHING_HOST_BIN", host);
      const runtime = await resolveFilmHost({
        isPackaged: false,
        resourcesPath: checkout,
      });
      expect(runtime).toEqual({
        executable: host,
        exportAvailable: true,
        checkout: true,
      });
      const cli = path.join(path.dirname(host), "nothing");
      expect(await FilmCommand.resolve(runtime)).toBeUndefined();
      await writeFile(cli, "", { mode: 0o700 });
      expect((await FilmCommand.resolve(runtime))?.path).toBe(
        process.platform === "win32" ? undefined : await realpath(cli)
      );
      vi.stubEnv("NOTHING_HOST_BIN", "relative");
      await expect(filmEditorAliases("development")).rejects.toThrow(
        /NOTHING_HOST_BIN must be an absolute path/
      );
    } finally {
      await rm(checkout, { recursive: true, force: true });
    }
  }
);

test("the production SDK build ignores the source checkout override", async () => {
  vi.stubEnv("GRIDA_NOTHING_CHECKOUT", "relative-checkout");
  vi.stubEnv("NOTHING_HOST_BIN", "relative-host");
  await expect(filmEditorAliases("production")).resolves.toEqual({});
  await expect(filmEditorAliases("development")).rejects.toThrow(
    /Nothing (runtime workspace|checkout override is unavailable)/
  );
});

test.skipIf(!supportsFilm(process.platform, process.arch))(
  "the installed Film host ignores the source checkout override",
  async () => {
    const resourcesPath = await mkdtemp(path.join(tmpdir(), "grida-film-"));
    try {
      const host = path.join(
        resourcesPath,
        filmExtension.resourceDirectory,
        process.platform === "win32"
          ? "native/nothing-host.exe"
          : "native/nothing-host"
      );
      await mkdir(path.dirname(host), { recursive: true });
      await writeFile(host, "", { mode: 0o700 });
      for (const mpeg4Export of [false, true]) {
        await writeFile(
          path.join(path.dirname(host), "nothing-runtime.json"),
          JSON.stringify({ minimumGlibc: "2.35", mpeg4Export })
        );
        vi.stubEnv("GRIDA_NOTHING_CHECKOUT", "relative-checkout");
        vi.stubEnv("NOTHING_HOST_BIN", "relative-host");
        await expect(
          resolveFilmHost({ isPackaged: true, resourcesPath })
        ).resolves.toEqual({ executable: host, exportAvailable: mpeg4Export });
      }
    } finally {
      await rm(resourcesPath, { recursive: true, force: true });
    }
  }
);
