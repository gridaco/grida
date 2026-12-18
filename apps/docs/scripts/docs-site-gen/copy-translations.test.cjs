const assert = require("node:assert/strict");
const {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const copyTranslations = require("./copy-translations");
const { clearGeneratedDocsTranslations } = copyTranslations;

function fixture(t, files) {
  const root = mkdtempSync(path.join(tmpdir(), "grida-docs-locales-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return {
    root,
    exists: (file) => existsSync(path.join(root, file)),
    read: (file) => readFileSync(path.join(root, file), "utf8"),
  };
}

test("retiring a source translation removes generated current docs while retaining owned locale content", () => {
  const root = mkdtempSync(path.join(tmpdir(), "grida-docs-locales-"));
  const files = [
    "i18n/ko/docusaurus-plugin-content-docs/current/cli/index.md",
    "i18n/ko/docusaurus-plugin-content-docs/version-1/intro.md",
    "i18n/ko/docusaurus-theme-classic/navbar.json",
    "i18n/ko/docusaurus-plugin-content-blog/options.json",
    "i18n/ko/code.json",
  ];
  try {
    for (const file of files) {
      const target = path.join(root, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, "synthetic locale content");
    }
    clearGeneratedDocsTranslations(root);
    assert.equal(existsSync(path.join(root, files[0])), false);
    for (const file of files.slice(1))
      assert.equal(existsSync(path.join(root, file)), true);
    clearGeneratedDocsTranslations(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("projects colocated translations to the legacy Docusaurus locale tree", (t) => {
  const { root, read, exists } = fixture(t, {
    "docs/index.md": "# Home",
    "docs/index.fr.md": "# Accueil",
    "docs/nested/guide.mdx": "# Guide",
    "docs/nested/guide.ja.mdx": "# ガイド",
    "docs/nested/guide.es.mdx": "# Example with an unsupported suffix",
    "docs/nested/translations/meta.json": '{"translations":["ko"]}',
    "docs/nested/translations/ko/guide.mdx": "# 안내서",
  });

  copyTranslations(root);

  assert.equal(
    read("i18n/fr/docusaurus-plugin-content-docs/current/index.md"),
    "# Accueil"
  );
  assert.equal(
    read("i18n/ja/docusaurus-plugin-content-docs/current/nested/guide.mdx"),
    "# ガイド"
  );
  assert.equal(
    read("i18n/ko/docusaurus-plugin-content-docs/current/nested/guide.mdx"),
    "# 안내서"
  );
  assert.equal(read("docs/index.md"), "# Home");
  assert.equal(read("docs/nested/guide.mdx"), "# Guide");
  assert.equal(exists("docs/index.fr.md"), false);
  assert.equal(exists("docs/nested/guide.ja.mdx"), false);
  assert.equal(exists("docs/nested/translations"), false);
  assert.equal(exists("docs/nested/guide.es.mdx"), true);
});

test("rejects a colocated translation without a matching English file", (t) => {
  const { root, exists } = fixture(t, { "docs/orphan.fr.mdx": "# Orphan" });

  assert.throws(() => copyTranslations(root), /Missing English doc/);
  assert.equal(exists("docs/orphan.fr.mdx"), true);
  assert.equal(exists("i18n"), false);
});

test("rejects mixed-layout duplicates before replacing staged files", (t) => {
  const generated = "i18n/ko/docusaurus-plugin-content-docs/current/index.md";
  const { root, read } = fixture(t, {
    "docs/index.md": "# Home",
    "docs/index.ko.md": "# Native",
    "docs/translations/meta.json": '{"translations":["ko"]}',
    "docs/translations/ko/index.md": "# Legacy",
    [generated]: "# Previous build",
  });

  assert.throws(() => copyTranslations(root), /Duplicate ko translation/);
  assert.equal(read("docs/index.ko.md"), "# Native");
  assert.equal(read("docs/translations/ko/index.md"), "# Legacy");
  assert.equal(read(generated), "# Previous build");
});
