import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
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

afterEach(() => vi.unstubAllEnvs());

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
  "the staged Film runtime starts on its native target",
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

test("an explicit N4 host requires a source checkout during development", async () => {
  vi.stubEnv("GRIDA_N4_CHECKOUT", undefined);
  vi.stubEnv("N4_HOST_BIN", "/n4-host");
  await expect(filmEditorAliases("development")).rejects.toThrow(
    /N4_HOST_BIN requires GRIDA_N4_CHECKOUT/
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
        process.platform === "win32" ? "n4-host.exe" : "n4-host"
      );
      await mkdir(path.dirname(host), { recursive: true });
      await writeFile(host, "", { mode: 0o700 });
      vi.stubEnv("GRIDA_N4_CHECKOUT", checkout);
      vi.stubEnv("N4_HOST_BIN", host);
      await expect(
        resolveFilmHost({ isPackaged: false, resourcesPath: checkout })
      ).resolves.toEqual({ executable: host, exportAvailable: true });
      vi.stubEnv("N4_HOST_BIN", "relative");
      await expect(filmEditorAliases("development")).rejects.toThrow(
        /N4_HOST_BIN must be an absolute path/
      );
    } finally {
      await rm(checkout, { recursive: true, force: true });
    }
  }
);

test("the production SDK build ignores the source checkout override", async () => {
  vi.stubEnv("GRIDA_N4_CHECKOUT", "relative-checkout");
  vi.stubEnv("N4_HOST_BIN", "relative-host");
  await expect(filmEditorAliases("production")).resolves.toEqual({});
  await expect(filmEditorAliases("development")).rejects.toThrow(/N4 checkout/);
});

test.skipIf(!supportsFilm(process.platform, process.arch))(
  "the installed Film host ignores the source checkout override",
  async () => {
    const resourcesPath = await mkdtemp(path.join(tmpdir(), "grida-film-"));
    try {
      const host = path.join(
        resourcesPath,
        filmExtension.resourceDirectory,
        process.platform === "win32" ? "native/n4-host.exe" : "native/n4-host"
      );
      await mkdir(path.dirname(host), { recursive: true });
      await writeFile(host, "", { mode: 0o700 });
      for (const mpeg4Export of [false, true]) {
        await writeFile(
          path.join(path.dirname(host), "n4-runtime.json"),
          JSON.stringify({ minimumGlibc: "2.35", mpeg4Export })
        );
        vi.stubEnv("GRIDA_N4_CHECKOUT", "relative-checkout");
        vi.stubEnv("N4_HOST_BIN", "relative-host");
        await expect(
          resolveFilmHost({ isPackaged: true, resourcesPath })
        ).resolves.toEqual({ executable: host, exportAvailable: mpeg4Export });
      }
    } finally {
      await rm(resourcesPath, { recursive: true, force: true });
    }
  }
);
