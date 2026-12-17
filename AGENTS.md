# Hi robots, welcome to the Grida project.

Grida is a open source Design tool that aims to provide high-performance, configurable canvas-based editor.

**Mission**

- Build a high performance interactive graphics engine and its ecosystem

Currently, we have below features / modules.

- canvas
- forms
- database

## Project Structure

> **When entering an unfamiliar directory**, always check for `README.md` and `AGENTS.md` first. These files contain domain-specific context, conventions, and constraints that override general assumptions. The table below lists the known ones, but sub-directories and individual packages may have their own as well.

| directory              | README                                       | AGENTS                                       | notes                                               |
| ---------------------- | -------------------------------------------- | -------------------------------------------- | --------------------------------------------------- |
| [docs](./docs)         | -                                            | [`docs/AGENTS.md`](./docs/AGENTS.md)         | the docs directory                                  |
| [editor](./editor)     | -                                            | [`editor/AGENTS.md`](./editor/AGENTS.md)     | the editor directory                                |
| [packages](./packages) | -                                            | -                                            | shared packages                                     |
| [desktop](./desktop)   | [`desktop/README.md`](./desktop/README.md)   | -                                            | the electron desktop app                            |
| [supabase](./supabase) | [`supabase/README.md`](./supabase/README.md) | [`supabase/AGENTS.md`](./supabase/AGENTS.md) | the supabase project                                |
| [apps](./apps)         | -                                            | -                                            | independently deployed apps, including the Open API |
| [jobs](./jobs)         | [`jobs/README.md`](./jobs/README.md)         | -                                            | hosted jobs                                         |
| [test](./test)         | [`test/README.md`](./test/README.md)         | [`test/AGENTS.md`](./test/AGENTS.md)         | manual test cases & UX behavior specs               |

## Languages, Frameworks, Tools, Infrastructures

**Languages**

- Node.js 24 LTS - main runtime for most apps
- TypeScript 5 - main language for most apps
- Python 3.12 - partially used for tasks / jobs that are independent (hosted out-of-tree, e.g. [gridaco/library](https://github.com/gridaco/library))
- Deno - partially used for tasks / jobs, that shares the codebase, e.g. `/jobs`
- Rust - application crates live in the root Cargo workspace (`crates/`), including the native CLI and its auth/AI libraries. The graphics engine lives in [gridaco/nothing](https://github.com/gridaco/nothing) and is consumed as the published `@grida/canvas-wasm` artifact.

**Database**

Grida heavily relies on Supabase (PostgreSQL).

- Supabase

**Web**

- React.js 19
- Next.js 16

**UI**

- Tailwind CSS 4
- Shadcn UI
- Lucide / Radix Icons

**Graphics Backend**

- DOM - plain dom as canvas - for website builder canvas. (binded with react)
- Skia - the graphics backend - for 2D graphics, via the prebuilt `@grida/canvas-wasm` artifact (engine source: [gridaco/nothing](https://github.com/gridaco/nothing))

**Desktop**

- electron with electron-forge
- vite

**Tooling**

- Turborepo - monorepo build orchestration
- oxfmt (oxc) - code formatter (JS/TS)
- oxlint (oxc) - linter (JS/TS), replaces ESLint
- just - command runner (see `justfile` at repo root)
- lefthook - git hooks (`lefthook.yml`)

## Documentation

Documentation files are located in the `./docs` directory.

This directory contains the docs as-is, the deployment of the docs are handled by [apps/docs](./apps/docs). A docusaurus project that syncs the docs content to its directory. When writing docs, the root `./docs` directory is the source of truth.

See [`docs/AGENTS.md`](./docs/AGENTS.md) for the docs contribution scope (we only actively maintain `docs/wg/**` and `docs/reference/**`).
When linking docs to editor pages, prefer **universal routing** (`https://grida.co/_/<path>`). See `docs/wg/platform/universal-docs-routing.md`.

## The Rust engine — moved to `gridaco/nothing`

The Rust render engine (formerly `/crates/*`, `/format`, engine WG docs) lives in the sibling
repo [gridaco/nothing](https://github.com/gridaco/nothing). This repo consumes it only as the
**published** `@grida/canvas-wasm` artifact, pinned in `editor/package.json` and installed from
the npm registry. Do not add engine code here.

## `/editor`

Importance: **Very high**

The editor is a monorepo nextjs project that contains the codebase for the editor.

grida.co and \[tenant\].grida.site domains are connected.

- `/editor`
  - `/app` the nextjs app directory, no shared root layout, each has its own root layout.
    - `(api)/(public)/v1` retains legacy integrations/payment routes. [`apps/api`](./apps/api/README.md) owns Grida's shared Open API host; its first product module is Forms at `/v1/forms`.
    - `(api)/private` contains the private, editor only api routes.
    - `(auth)` contains the auth specific flow routes. do not modify.
    - `(insiders)` contains the insiders, local-only routes. e.g. Grida does not allow email signups, the insiders locally can.
    - `(library)` contains the Grida Library (open assets) specific pages.
    - `(preview)` contains the embed-purpose slave preview pages, maily used by the playground.
    - `(site)` similar to `(www)`, but contains pages that are not seo-purpose.
    - `(tenant)` contains the tenant-site rendered pages.
    - `(tools)` contains the standalone tools and editor pages, like playground, etc.
    - `(workbench)` contains the workbench, the main editor page.
    - `(workspace)` similar to `(workbench)`, but contains the dashboard, not the actual editor.
    - `(www)` contains the landing page, seo-purpose static pages. when to add new webpages, this is the root directory.
    - `sitemap.ts` contains the sitemap.xml generator. this contains the sitemap for the public pages, usually under `(www)` directory.
  - `/www` contains the landing page specific components.
  - `/components` contains the generally reusable components.
  - the shadcn ui primitives + ai-elements live in the `@app/ui` package (`packages/ui`), imported as `@app/ui/components/*` and `@app/ui/ai-elements/*` (promoted out of `/editor/components`).
  - `/scaffolds` contains the feature-specific larger components / pages / editors.
  - `/lib` contains the core, strictly designed modules with non-opinionated, reusable, and stable modules. - all of them must be worthy to be promoted to `<root>/packages` directory.
  - `/grida-*` aims to isolate the modules to a domain-specific scope. once reasonably well-defined, they will be promoted to `<root>/packages` directory.

## `/desktop`

Importance: **Low**

Desktop is an Electron app that bundles its renderer from the shared Desktop scaffolds.
The editor server supplies sign-in, hosted Account, and Desktop APIs.

## `/supabase`

Importance: **Very high**

We use supabase for database, auth, and storage.

- /supabase
  - ~~/functions~~ - we are not using supabase edge functions.
  - /migrations - applied migration sqls.
  - /schemas - human friendly organized schema sqls.

- To run supabase locally, follow the instructions in the [supabase docs](https://supabase.com/docs/guides/local-development).
- To suggest a new feature, use `supabase migration new <feature-name>`.
- To apply migrations, use `supabase migration up`.

In any cases, bots will never have access to the main (production) database.

## `/jobs`

Importance: **Low**

Jobs are hosted on railway.com

## `/packages/*`

Importance: **High**

monorepo node packages

**`/packages/grida-canvas-*`**

Packages that powers the canvas. (some are published to npm, some are not)

Since our project is in a rapid development, some large modules still lives under the `/editor` directory. Which will progressively move to `/packages` directory, once things are sorted out and fully defined with the good models.

For each individual package, refer to the README of its own.

## Agent-system contract work

For any agent feature work, including its host/client integration, load the
[agent-system skill](.agents/skills/agent-system/SKILL.md) before choosing
implementation files. Start with the canonical
[architecture rings and placement rules](docs/wg/ai/agent/index.md#architecture-rings),
then the [native package mapping and checked dependency budgets](crates/grida-agent/docs/rust-core.md#dependency-budgets).
Classify the behavior's owner (including application behavior outside the
rings), execution surface, retained-state owner, and affected contracts.
The ring definitions live only in that WG section; the native binding owns
the executable package budgets. Skills and local instructions link to them.

For current behavior and required evidence, read the
[feature catalog](docs/agent/features.md) and the
[coverage model and regression obligations](crates/grida-agent/docs/rust-core-pressure-test.md#coverage-model).

- Trace the affected entrypoint, adjacent tests, and relevant fix history before
  changing behavior. Classify findings as an invariant, a replaceable implementation
  choice, or an unresolved requirement.
- Canonical feature descriptions keep current facts, intended user outcomes,
  and consequential caveats together. Describe scenarios through user actions
  and observable results. Keep test mechanics in their supporting evidence.
- Implementation plans name the applicable feature rows and product scenarios,
  the required evidence, and remaining unknowns.
- Keep the plan's user-guide inventory current. Each feature slice identifies
  the guide or reference to create or update and the evidence needed to verify it.
- Update the active plan's milestone checklists and derived overall progress
  after each implementation task. Mark completion only with the required evidence.
- Keep delivery identifiers and progress history in the working plan. Shipped
  code, comments, tests, and maintained documentation use enduring domain names
  and omit private study references. Final consolidation produces verified
  user-facing guides and current reference contracts.
- A discovered failure updates its owning behavior contract and supporting
  regression obligation. Reuse an existing case when it describes the failure.
- Report source inspection, automated tests, native execution, and visual or
  interaction checks according to what was actually verified.

## Testing & Development

We use turborepo (except few isolated packages).

### Authenticated local feature development

For feature development and UI verification that needs authentication, use
local Supabase with insiders auth unless authentication itself is the subject
under test. Do not use a hosted Supabase project as the default development
backend.

This requires both local Supabase values in `editor/.env.local` and
`NEXT_PUBLIC_GRIDA_USE_INSIDERS_AUTH=1`. The default seeded account is
`insider@grida.co` / `password`. Follow
[`CONTRIBUTING.md`](./CONTRIBUTING.md#authenticated-local-development) for the
complete setup.

**Manual test cases** for UX behaviors that are impractical to automate live in [`test/`](./test). When fixing a UX bug or implementing interaction-heavy features, check for relevant TCs there and add new ones when appropriate (see [`test/AGENTS.md`](./test/AGENTS.md)).

To run test, build, and dev, use below commands.

```sh
# format the entire repo (JS/TS via oxfmt) — run this regularly, especially before committing
just fmt

# run tests
pnpm turbo test

# run tests for packages
pnpm turbo test --filter='./packages/*'

# build packages (required for typecheck for its dependants)
pnpm turbo build --filter='./packages/*'

# build packages in watch mode
pnpm dev:packages

# run lint (oxlint)
pnpm lint

# run build (all, not recommended)
pnpm turbo build

# run dev
pnpm turbo dev

# run typecheck (always run)
pnpm turbo typecheck # fallback when build fails due to network issues (nextjs package might fail due to font fetching issues)
```

> **Important for agents:** Formatting and linting run automatically on commit via lefthook pre-commit hooks (`oxfmt`, `oxlint`). You can also run `just fmt` manually. `oxfmt` is enforced in CI — PRs will fail format checks if code is not formatted. Application Rust uses the pinned `rust-toolchain.toml`: run `cargo fmt --all --check`, `cargo clippy --workspace --all-targets --all-features --locked -- -D warnings` and `cargo test --workspace --all-features --locked`. Engine tooling stays with its own repo.

For the native CLI, `just cli-contracts` builds current TypeScript SDK consumers
and the Rust executable, then checks public command/provider contracts, shared
custody and installed npm behavior. It uses reviewed fixtures without rebuilding
the retired TypeScript CLI. Native keyring checks require the explicit platform
setup in [`scripts/cli-contracts/README.md`](scripts/cli-contracts/README.md).

Note: `typecheck` still rely on packages build artifacts, so it will fail if the build fails.
To handle this, you can build the `/packages/*`, then run typecheck.

### Running `pnpm typecheck` from a clean checkout

`pnpm typecheck` depends on compiled packages and the editor's Next.js env
file. After cloning the repo or installing dependencies, run the following
steps before executing `pnpm typecheck`:

```sh
pnpm install

# build shared packages (@grida/canvas-wasm now installs from the npm registry)
pnpm build:packages

# finally, run the repository-wide typecheck
pnpm typecheck

# run test (only packages and editor)
pnpm turbo test --filter='./packages/*' --filter=editor
```

## Pull requests

Use squash merges (`gh pr merge --squash`) for pull requests targeting `main`.
See the [main branch ruleset](.github/rulesets/main-branch-protection.json).

## Worktree

This project supports git worktrees. When working in a fresh worktree, run the following setup:

```sh
# Install node dependencies (no submodules remain in this repo)
pnpm install
```
