# [grida.co/docs](https://grida.co/docs)

The docs app uses Next.js and Fumadocs. The repository-root [`docs/`](../../docs)
tree holds authored content and translations. The build stages those files and
fetches FX docs at the commits in [`sources.lock.json`](./sources.lock.json).
Read the [authoring and source guide](./CONTRIBUTING.md) before editing content.

## Run locally

Use the Node.js version in [`.nvmrc`](../../.nvmrc) and the workspace pnpm version.
From the repository root, install the docs app and its dependencies.

```sh
pnpm --filter 'docs...' install --frozen-lockfile
cd apps/docs
node scripts/dev.mjs --hostname 127.0.0.1
```

Open [http://127.0.0.1:3001/docs](http://127.0.0.1:3001/docs). The dev script
restages when the root docs change. For a strict production build, run these
commands from `apps/docs`.

```sh
node scripts/postinstall.js
node node_modules/next/dist/bin/next build
node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3001
```

The direct Node commands use the installed dependencies after a filtered
install. pnpm 11 may start a workspace install when invoking package scripts
against a partial installation. In a fully installed workspace, use
`pnpm --filter docs dev` and `pnpm --filter docs build`.

To build with a local FX clone that contains both pinned commits, export
`DOCS_SOURCES_LOCAL` before running the build or dev command.

```sh
export DOCS_SOURCES_LOCAL='gridaco/fx=/absolute/path/to/fx'
```

## Validate a candidate

Build the legacy site from the same source revision and pins with
`pnpm --filter docs build:legacy`. Compare its `apps/docs/build` output with
the Next.js build using the [parity checker](./scripts/parity/README.md).
Generate the legacy output first or keep a separate copy. Either renderer's
setup recreates the staged content tree, and the CLI checks use the candidate
catalog in that tree. Run the [CLI site and native release checks](../../scripts/cli-docs/README.md)
with the candidate staged.

## Shadow deployment and search

Deploy the Next.js candidate to a separate origin with `apps/docs` as the
Vercel project root. Set `GRIDA_DOCS_NEXT_ORIGIN` to that origin in an editor
preview build. Use the origin without a path. The editor preserves `/docs`
when forwarding to the candidate. An editor build without this variable
uses the legacy docs origin from `NEXT_PUBLIC_DOCS_URL`.

The Next.js app owns `/docs`, including locale paths `/docs/ja`, `/docs/fr`,
and `/docs/ko`. Compiled assets, including local images imported from docs,
use `/docs/_assets`. The search API uses `/docs/api/search`. Exercise those
paths through the editor preview along with [the public dependencies](./DEPENDENCY.md).

`DOCS_SEARCH_PROVIDER=algolia` selects the current Algolia index.
`DOCS_SEARCH_PROVIDER=local` searches the generated page titles, descriptions,
keywords, and tags. Vercel production deployments default to Algolia for full-text
search and use the catalog when Algolia is unavailable or returns no usable hits.
Previews and local runs default to catalog search. Exercise search through the
mounted editor preview before switching the public origin.
