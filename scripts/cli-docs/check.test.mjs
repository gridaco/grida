import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CliDocs } from "./check.mjs";

test("rendered landing links reach the canonical guide without a sidebar masking a stale Markdown href", () => {
  const sidebar = '<nav><a href="/docs/ja/cli/">CLI</a></nav>';
  assert.equal(
    CliDocs.landingLinks(
      sidebar +
        '<article><a href="https://grida.co/docs/cli">CLI</a></article>',
      "/docs/ja/"
    ),
    1
  );
  assert.equal(
    CliDocs.landingLinks(
      '<article><a href="/docs/cli/">CLI</a></article>',
      "/docs/"
    ),
    1
  );
  assert.throws(
    () =>
      CliDocs.landingLinks(
        sidebar + '<article><a href="/docs/ja/cli/index.md">CLI</a></article>',
        "/docs/ja/"
      ),
    /Wrong CLI guide route/
  );
  assert.throws(
    () =>
      CliDocs.landingLinks(sidebar + "<article>missing</article>", "/docs/ja/"),
    /Missing CLI guide link/
  );
});

test("literal guide parsing preserves quoted prompts, escaped quotes, false and continuation", () => {
  const { examples, files } = CliDocs.examples(
    '```sh\ngrida ai generate --prompt "a gentle light" \\\n --param generate_audio=false --out ./video\n```\n```text title="prompt.txt"\nkeep this whitespace  \n```'
  );
  assert.deepEqual(examples, [
    [
      "ai",
      "generate",
      "--prompt",
      "a gentle light",
      "--param",
      "generate_audio=false",
      "--out",
      "./video",
    ],
  ]);
  assert.deepEqual(files, [
    { name: "prompt.txt", body: "keep this whitespace  \n" },
  ]);
  assert.deepEqual(CliDocs.words("grida --prompt 'it'\\''s blue'"), [
    "--prompt",
    "it's blue",
  ]);
});

test("guide commands never acquire shell evaluation and cannot silently opt out", () => {
  assert.deepEqual(
    CliDocs.examples("```sh grida-setup\nnpm install -g grida\n```"),
    { examples: [], files: [] }
  );
  for (const setup of [
    "npm install -g grida@next",
    "npm install -g grida@latest",
    "npm install -g grida\ngrida removed-command",
    "npm install -g grida; id",
    "pnpm --filter grida... build\nnode packages/grida-cli/dist/bin.mjs --help",
  ])
    assert.throws(() =>
      CliDocs.examples(`\`\`\`sh grida-setup\n${setup}\n\`\`\``)
    );
  for (const text of [
    "grida $(id)",
    "grida `id`",
    "grida --prompt $KEY",
    "grida | curl",
    "grida > result",
    "curl example.com",
    "grida 'unfinished",
  ])
    assert.throws(() => CliDocs.words(text));
  assert.throws(() =>
    CliDocs.examples("```sh unchecked\ngrida removed-command\n```")
  );
  assert.throws(() =>
    CliDocs.examples("```sh grida-setup\ngrida removed-command\n```")
  );
});

test("the site check uses the build catalog and rejects stale inputs and missing prerendered routes", async (t) => {
  const project = await mkdtemp(path.join(tmpdir(), "grida-built-docs-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  async function write(relative, value) {
    const file = path.join(project, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, value);
  }
  const pages = [];
  const routes = {};
  const markdown = "# CLI guide\n";
  const sourceHash = createHash("sha256").update(markdown).digest("hex");
  for (const name of [
    "index",
    "account",
    "agent",
    "auth",
    "fx",
    "generate",
    "init",
    "models",
    "providers",
  ]) {
    const source = `cli/${name}.md`;
    const url = name === "index" ? "/docs/cli" : `/docs/cli/${name}`;
    pages.push({
      source,
      url,
      locale: "en",
      sourceHash,
      description: "CLI guide",
    });
    routes[url] = {};
    await write(`docs/${source}`, markdown);
    await write(
      `apps/docs/.next/server/app${url}.html`,
      `<link rel="canonical" href="https://grida.co${url}"><article>CLI guide</article>`
    );
  }
  const landing = '<article><a href="/docs/cli">CLI</a></article>';
  await write("apps/docs/.next/server/app/docs.html", landing);
  routes["/docs"] = {};
  for (const [locale, source] of [
    ["ko", "index.ko.md"],
    ["ja", "index.ja.mdx"],
  ]) {
    const url = `/docs/${locale}`;
    await write(`docs/${source}`, markdown);
    await write(`apps/docs/.next/server/app${url}.html`, landing);
    pages.push({ source, url, locale, sourceHash, translated: true });
    routes[url] = {};
  }
  const catalog = "apps/docs/docs/.catalog.json";
  await write(catalog, JSON.stringify({ pages }));
  const manifest = "apps/docs/.next/prerender-manifest.json";
  await write(manifest, JSON.stringify({ routes }));

  const result = await CliDocs.checkSite(project);
  assert.equal(result.active.size, 9);
  assert.equal(result.links, 3);

  const withFallback = pages.map((page) =>
    page.locale === "ko"
      ? { ...page, source: "index.md", translated: false }
      : page
  );
  await write(catalog, JSON.stringify({ pages: withFallback }));
  await assert.rejects(
    () => CliDocs.checkSite(project),
    /Missing authored localized landing page: index\.ko\.md/
  );
  await write(catalog, JSON.stringify({ pages }));

  delete routes["/docs/ko"];
  await write(manifest, JSON.stringify({ routes }));
  await assert.rejects(
    () => CliDocs.checkSite(project),
    /Missing built documentation page: \/docs\/ko/
  );

  await write("docs/cli/index.md", "# Changed guide\n");
  await assert.rejects(
    () => CliDocs.checkSite(project),
    /Stale docs build input: cli\/index.md/
  );
});
