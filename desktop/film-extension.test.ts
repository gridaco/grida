import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  filmEditorAliases,
  filmExtension,
  resolveFilmHost,
  supportsFilm,
} from "./film-extension.mjs";

afterEach(() => vi.unstubAllEnvs());

test("the production SDK build ignores the source checkout override", async () => {
  vi.stubEnv("GRIDA_N4_CHECKOUT", "relative-checkout");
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
        filmExtension.hostExecutable
      );
      await mkdir(path.dirname(host), { recursive: true });
      await writeFile(host, "", { mode: 0o700 });
      vi.stubEnv("GRIDA_N4_CHECKOUT", "relative-checkout");
      await expect(
        resolveFilmHost({ isPackaged: true, resourcesPath })
      ).resolves.toBe(host);
    } finally {
      await rm(resourcesPath, { recursive: true, force: true });
    }
  }
);
