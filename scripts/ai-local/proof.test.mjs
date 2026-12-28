// GRIDA-SEC-004 / GRIDA-SEC-006 — failed cleanup retains safe evidence and cannot pass.
// GRIDA-GG: provider — cleanup tests use no provider or gateway authority.
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { assertSdkImport, finishReport } from "./proof.mjs";

test("only reviewed SDK readers can import shared data", () => {
  const root = path.resolve("packages/grida-ai");
  const models = path.resolve(".cache/grida-models", "a".repeat(64));
  const prefix = "../../../../../.cache/grida-models/" + path.basename(models);
  const check = (file, specifier) =>
    assertSdkImport(root, path.join(root, file), specifier, models);
  const native = "../../../data/ai/native-inputs.json";
  for (const kind of ["media", "tripo", "rigging"])
    check(`src/${kind}-inputs.ts`, native);
  const seed = "src/catalogue/generated/seed.ts";
  for (const file of ["manifest", "models", "agents"])
    check(seed, `${prefix}/${file}.json`);
  for (const file of [
    "src/unrelated.ts",
    "src/catalogue/bundled-models.ts",
    "src/catalogue/generated/installed.ts",
    "dist/catalogue/bundled-models.d.mts",
    "dist/catalogue/bundled-models.cjs",
  ])
    assert.throws(
      () => check(file, `${prefix}/models.json`),
      /escapes the SDK package/
    );
  for (const specifier of [
    "@grida/ai-models",
    "@grida/ai-models/models.json",
    path.join(models, "models.json"),
    "@grida/ai-host",
    "node:fs",
  ])
    assert.throws(() => check(seed, specifier), /Forbidden SDK import/);
  check("src/catalogue/compat/catalog.ts", "../generated/installed");
  check("dist/catalogue/index.d.mts", "../facts.mjs");
  for (const [file, specifier] of [
    ["src/media-inputs.ts", "../../../data/ai/presets.json"],
    ["src/unrelated.ts", native],
    [seed, "../../../../../data/ai/native-inputs.json"],
    [seed, `${prefix}/labs.json`],
    [seed, `${prefix}/../${"b".repeat(64)}/models.json`],
    [
      "src/catalogue/generated/installed.ts",
      "../../../../../data/ai/presets.json",
    ],
    ["dist/media-inputs.d.cts", native],
  ])
    assert.throws(() => check(file, specifier), /escapes the SDK package/);
});

test("AI proof removes owned files before writing its successful report", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "grida-ai-report-"));
  const owned = path.join(root, "owned");
  const filename = path.join(root, "result.json");
  try {
    await mkdir(owned);
    await writeFile(path.join(owned, "fixture"), "synthetic");
    const report = { passed: true, phase: "complete" };
    await finishReport(owned, filename, report);
    assert.deepEqual(JSON.parse(await readFile(filename, "utf8")), {
      passed: true,
      phase: "complete",
      cleaned: true,
    });
    await assert.rejects(readFile(path.join(owned, "fixture")), {
      code: "ENOENT",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const originalFailure of [false, true]) {
  test(`cleanup failure writes a failed report and preserves ${originalFailure ? "the original error" : "a nonzero outcome"}`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "grida-ai-report-"));
    const owned = path.join(root, "owned");
    const filename = path.join(root, "result.json");
    try {
      await mkdir(owned);
      const report = {
        passed: !originalFailure,
        phase: originalFailure ? "public cjs consumer" : "complete",
      };
      const failure = originalFailure
        ? Object.assign(new Error("synthetic original failure"), {
            proofPhase: report.phase,
          })
        : undefined;
      t.mock.method(fs.promises, "rm", async () => {
        throw new Error("synthetic cleanup failure");
      });
      syncBuiltinESMExports();
      await assert.rejects(
        finishReport(owned, filename, report, failure),
        (error) => {
          if (failure) assert.equal(error, failure);
          else assert.equal(error.message, "AI proof cleanup failed");
          assert.equal(error.proofPhase, report.phase);
          return true;
        }
      );
      assert.deepEqual(JSON.parse(await readFile(filename, "utf8")), {
        passed: false,
        phase: report.phase,
        cleaned: false,
      });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true });
    }
  });
}
