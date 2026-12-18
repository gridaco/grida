# Grida docs app

Edit authored pages in the repository-root [`docs/`](../../docs) tree.
`apps/docs/docs/` contains generated content, folder metadata, and the page
catalog. Regenerate it with `node scripts/postinstall.js` or
`pnpm content:setup`. Follow the [local build and validation guide](./README.md).

## Staging and rendering

- [`scripts/setup-docs.js`](./scripts/setup-docs.js) mirrors root docs, materializes
  pinned sources, and stages content for the selected renderer.
- [`stage-fumadocs.js`](./scripts/docs-site-gen/stage-fumadocs.js) resolves public
  routes, stages translations, and generates Fumadocs `meta.json` plus
  `docs/.catalog.json`.
- [`src/lib/source.ts`](./src/lib/source.ts) reads staged content through the
  Fumadocs loader. [`src/app/docs/`](./src/app/docs) owns the public Next.js routes.
- [`sidebars.js`](./sidebars.js) and source `_category_.json` files supply
  navigation metadata during migration. Make changes there when generated
  folder labels or ordering need to change.
- The [root docs instructions](../../docs/AGENTS.md) cover frontmatter,
  Markdown and MDX, and authoring rules.

## Docs from other repos

FX pages under `/docs/fx` and `/docs/wg/fx` are authored in their source repo.
This app builds those pages at the revisions in [`sources.lock.json`](./sources.lock.json).
Change the owning repo for page and asset edits. Use `pnpm sources:sync <id>`
to update the pin in this repo.

`fx-guide` tracks `@grida/fx` in `packages/grida-cli/package.json`.
When bumping that dependency, run `pnpm sources:sync fx-guide` and verify the
pins with `pnpm sources:verify`. [`scripts/sources/`](./scripts/sources)
implements the [docs source contract](../../docs/wg/platform/docs-sources.md).
