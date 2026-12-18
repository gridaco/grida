const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { stageFumadocs } = require("./stage-fumadocs");

function setup(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "grida-docs-fuma-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  stageFumadocs({
    root,
    editUrl: (file) =>
      file.startsWith("fx/")
        ? `https://github.com/gridaco/fx/edit/main/docs/${file}`
        : `https://github.com/gridaco/grida/edit/main/docs/${file}`,
  });
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  const catalog = JSON.parse(read(".catalog.json")).pages;
  return {
    root,
    read,
    find: (url) => catalog.find((page) => page.url === url),
  };
}

test("maps publication rules and old URL conventions into the page catalog", (t) => {
  const source =
    "---\nid: reference-id\ndescription: Grida reference\n---\n# The `example`";
  const { find, read, root } = setup(t, {
    "AGENTS.md": "---\nunlisted: true\n---\n# Authoring instructions",
    "01-tools/02-reference.md": source,
    "01-tools/03-example.md":
      "---\nslug: /example\nunlisted: true\n---\n# Example",
    "01-tools/index.md": "# Tools",
    "01-tools/_history/index.md": "# Internal archive",
    "draft.md": "---\ndraft: true\n---\n# Draft",
  });

  const reference = find("/docs/tools/reference-id");
  assert.equal(reference.title, "The example");
  assert.equal(
    reference.sourceHash,
    createHash("sha256").update(source).digest("hex")
  );
  assert.equal(find("/docs/example").unlisted, true);
  assert.equal(find("/docs/tools").title, "Tools");
  assert.equal(find("/docs/draft"), undefined);
  for (const prefix of ["/docs", "/docs/ja", "/docs/fr", "/docs/ko"]) {
    assert.equal(find(prefix + "/AGENTS"), undefined);
  }
  assert.equal(fs.existsSync(path.join(root, "AGENTS.md")), false);
  assert.equal(find("/docs/tools/_history"), undefined);
  assert.equal(fs.existsSync(path.join(root, "01-tools/_history")), false);
  assert.deepEqual(JSON.parse(read("01-tools/meta.json")).pages, [
    "02-reference",
    "index",
  ]);
});

test("resolves links and localized assets from the original authoring path", (t) => {
  const { find, read } = setup(t, {
    "index.md": "# Docs\n\n[CLI](cli/index.md)",
    "cli/index.md": "# CLI",
    "platform/index.md":
      "# Platform\n\n" +
      "[Plans](billing?year=2026#plans)\n" +
      "[Package](../packages/@grida/refig)\n" +
      '[Named]: billing#plans "Billing"\n' +
      "```md\n[Example](billing)\n```\n",
    "platform/billing.md": "# Billing",
    "platform/translations/meta.json": '{"translations":["ko"]}',
    "platform/translations/ko/index.md":
      "# 플랫폼\n\n[청구](billing.md)\n\n![그림](plan.png)",
    "platform/translations/ko/plan.png": "local asset",
    "packages/@grida/refig/index.mdx": "# Refig",
    "fx/README.md": "# FX\n\n[Getting Started](01-getting-started.md)",
    "fx/01-getting-started.md":
      "# Getting Started\n\n[Wrapped\n  label](02-workflow.md?example=1#inputs)",
    "fx/02-workflow.md": "# Workflow\n\n## Inputs",
  });

  assert.match(read("index.md"), /\]\(\/docs\/cli\)/);
  assert.match(read("fx/README.md"), /\]\(\/docs\/fx\/getting-started\)/);
  assert.match(
    read("fx/01-getting-started.md"),
    /\[Wrapped\n  label\]\(\/docs\/fx\/workflow\?example=1#inputs\)/
  );
  assert.match(read("platform/index.md"), /billing\?year=2026#plans\)/);
  assert.match(
    read("platform/index.md"),
    /\]\(\/docs\/packages\/@grida\/refig\)/
  );
  assert.match(
    read("platform/index.md"),
    /\[Named\]: \/docs\/platform\/billing#plans "Billing"/
  );
  assert.match(read("platform/index.md"), /```md\n\[Example\]\(billing\)\n```/);
  assert.match(
    read("platform/index.ko.md"),
    /\]\(\/docs\/ko\/platform\/billing\)/
  );
  assert.match(
    read("platform/index.ko.md"),
    /\]\(\.\/_translations\/ko\/plan\.png\)/
  );
  assert.equal(find("/docs/ko/platform").file, "platform/index.ko.md");
  assert.equal(find("/docs/ko/platform").translated, true);
  assert.equal(find("/docs/fr/platform").file, "platform/index.md");
  assert.equal(find("/docs/fr/platform").translated, false);
  assert.match(find("/docs/fx").editUrl, /gridaco\/fx/);
});

test("stages colocated translations on their English page routes", (t) => {
  const korean = "# 한국어\n\n[청구](billing.md)";
  const { find, read } = setup(t, {
    "index.md": "# Docs",
    "index.ja.md": "# ドキュメント",
    "platform/01-guide.mdx":
      "---\nslug: guide\ntags: [platform]\nunlisted: true\n---\n# Guide",
    "platform/01-guide.ko.mdx": korean,
    "platform/billing.md": "# Billing",
  });

  assert.equal(find("/docs/ja").source, "index.ja.md");
  assert.equal(find("/docs/index.ja"), undefined);
  assert.equal(find("/docs/platform/guide.ko"), undefined);

  const translated = find("/docs/ko/platform/guide");
  assert.equal(translated.translated, true);
  assert.equal(translated.unlisted, true);
  assert.deepEqual(translated.tags, ["platform"]);
  assert.equal(translated.file, "platform/01-guide.ko.mdx");
  assert.equal(translated.source, "platform/01-guide.ko.mdx");
  assert.equal(
    translated.editUrl,
    "https://github.com/gridaco/grida/edit/main/docs/platform/01-guide.ko.mdx"
  );
  assert.equal(
    translated.sourceHash,
    createHash("sha256").update(korean).digest("hex")
  );
  assert.match(read(translated.file), /\]\(\/docs\/ko\/platform\/billing\)/);
  assert.equal(find("/docs/fr/platform/guide").translated, false);
  assert.equal(find("/docs/fr/platform/guide").source, "platform/01-guide.mdx");
});

test("removes orphan and draft dot-locale files from the generated content", (t) => {
  const { find, root } = setup(t, {
    "guide.md": "# Guide",
    "guide.fr.md": "---\ndraft: true\n---\n# Brouillon",
    "draft.md": "---\ndraft: true\n---\n# Draft",
    "draft.ko.md": "# 초안",
    "orphan.ko.md": "# Orphan",
  });

  assert.equal(find("/docs/fr/guide").translated, false);
  assert.equal(find("/docs/ko/draft"), undefined);
  assert.equal(find("/docs/ko/orphan"), undefined);
  assert.equal(fs.existsSync(path.join(root, "guide.fr.md")), false);
  assert.equal(fs.existsSync(path.join(root, "draft.ko.md")), false);
  assert.equal(fs.existsSync(path.join(root, "orphan.ko.md")), false);
});

test("rejects competing colocated and legacy translations", (t) => {
  assert.throws(
    () =>
      setup(t, {
        "platform/index.md": "# Platform",
        "platform/index.ko.md": "# Colocated",
        "platform/translations/meta.json": '{"translations":["ko"]}',
        "platform/translations/ko/index.md": "# Legacy",
      }),
    /Duplicate docs translation: platform\/index\.ko\.md and platform\/translations\/ko\/index\.md/
  );
});

test("generates category and tag routes without indexing unlisted articles", (t) => {
  const { find, read } = setup(t, {
    "editor/desktop/_category_.json":
      '{"label":"Desktop","link":{"type":"generated-index","title":"Grida Desktop"}}',
    "editor/desktop/browser.md": "---\ntags: [desktop, tool]\n---\n# Browser",
    "editor/desktop/old.md": "---\ntags: [desktop]\nunlisted: true\n---\n# Old",
    "tags.yml":
      "desktop:\n  label: Desktop\n  permalink: /desktop-app\n" +
      "tool:\n  label: Tool\n  permalink: /tool\n",
  });

  assert.deepEqual(find("/docs/editor/desktop/browser").tags, [
    "desktop",
    "tool",
  ]);
  assert.equal(find("/docs/category/desktop").title, "Grida Desktop");
  assert.equal(find("/docs/tags/desktop-app").title, "Desktop");
  assert.match(
    read("tags/index.md"),
    /## D \[#D\]\n\n- \[Desktop\]\(\/docs\/tags\/desktop-app\)/
  );
  assert.match(
    read("tags/index.md"),
    /## T \[#T\]\n\n- \[Tool\]\(\/docs\/tags\/tool\)/
  );
  assert.match(
    read("tags/desktop-app.md"),
    /\[Browser\]\(\/docs\/editor\/desktop\/browser\)/
  );
  assert.doesNotMatch(read("tags/desktop-app.md"), /\[Old\]/);
  assert.equal(
    JSON.parse(read("editor/desktop/meta.json")).pagesIndex,
    "[Grida Desktop](/docs/category/desktop)"
  );
});
