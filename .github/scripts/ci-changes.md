# Rust and CLI CI selection

[`ci-changes.mjs`](ci-changes.mjs) selects expensive jobs from their inputs.
The dedicated workflows start on every PR so their final checks can report a
successful intentional skip. General package CI keeps its existing JavaScript
build, typecheck, lint and test coverage, but excludes the `grida` package from
all three Turbo task invocations. Its uncached tasks run Cargo; dedicated Rust
CI now owns that work.

## Input inventory

| Group         | Work and inputs                                                                                                                                                                                                                                                                                           |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rust`        | Three-platform formatting, Clippy, workspace tests and build. Consumes `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `.cargo/**`, `crates/**`, the Models pin in `packages/grida-ai/package.json`, presets, native inputs and frozen IDs under `data/ai/`, shared auth fixtures and the checker PNG. |
| `conformance` | Linux/macOS Rust and TypeScript contracts, keyring interoperability, ordered native operation parity, installed npm behavior. Adds the four shared SDK packages (`ai`, `auth`, `account`, `home`), `data/ai/**`, `.oxfmtrc.jsonc`, root Turbo configuration, CLI contract helpers and packaging inputs.   |
| `native`      | All eight target builds, ABI/license checks, exact bundled candidate and installed platform matrix. Consumes Cargo inputs, the Models pin, `packages/grida-cli/**`, release helpers, `scripts/cli-contracts/installed.mjs`, npm helpers, `LICENSE`, `.gitattributes` and `.nvmrc`.                        |
| `docs`        | Builds the Next.js docs app, the Rust parser and a host candidate; checks installed help, links and example inputs offline. Consumes Cargo, packaging, `docs/**`, `apps/docs/**`, CLI docs helpers and `fixtures/images/checker.png`. The existing `editor/next.config.ts` routing trigger is retained.   |
| `tooling`     | Tests independent package publication and native release guards. Consumes packaging inputs, npm/publisher helpers, Changesets configuration and JavaScript installation configuration.                                                                                                                    |

Auth fixtures include `packages/grida-auth/fixtures/account-v1/custody.json`
and `providers-v1/*.toml`, consumed directly by Rust tests. The checker PNG is
read by the Rust conformance driver and documentation examples. Shared AI
inputs under `data/ai/` feed the native readers directly. Rust and the SDK
read the same pinned `@grida/ai-models` package. Standalone Rust checks, CLI
builds and license verification use a [filtered pnpm install](../actions/setup-rust-models/action.yml).
The conformance driver checks the ordered operation contracts against the SDK.
The native agent also embeds standalone skills from `skills/` and package
inputs from `extensions/`, including the Browser tool schema. It also embeds
the Workbench catalog from `desktop/src/main/desktop-workbench-tools.json`.
Changes to these inputs select the same verification as Rust source changes.

The separate Local OAuth proof retains its cross-product auth/editor paths.
The Machine API boundary workflow intentionally remains unconditional.

## Representative changes

| Change                                                       | Before                                                                                             | After                                                                                                                                                                            |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ordinary editor UI or `apps/api` source                      | Dedicated matrices skipped, but general package build/typecheck/test invoked uncached Cargo tasks. | General JavaScript checks run without those Cargo tasks; dedicated Rust/CLI work skips.                                                                                          |
| App package manifest without a lockfile change               | General package CI invoked Cargo; an editor manifest also selected Local OAuth proof.              | General package CI excludes Cargo. Existing editor dependency/auth coverage remains.                                                                                             |
| App dependency bump with `pnpm-lock.yaml`                    | Selected broad Rust/CLI verification, including native delivery.                                   | Conservatively runs conformance, docs and publication tooling; skips the standalone Rust matrix and full native delivery matrix. These conformance/docs jobs still compile Rust. |
| Root `turbo.json`                                            | Selected Rust and native delivery through broad workflow filters.                                  | Runs conformance and Local OAuth proof, which use Turbo to build SDK consumers; native delivery skips.                                                                           |
| Shared SDK or AI data                                        | Broad Rust/CLI matrices.                                                                           | Shared contract checks run. Changes to the embedded Models release, preset policy, frozen IDs or input schemas also select native delivery.                                      |
| Cargo source/configuration, CLI launcher or native packaging | Full native verification for most inputs; `.cargo/**` had gaps.                                    | Relevant Rust/CLI jobs run, including the complete native delivery matrix.                                                                                                       |
| CLI guides, docs build tooling or checker/auth fixtures      | Coverage depended on separate, incomplete workflow path lists.                                     | Their owning contract/docs/Rust checks run, including newly covered consumed fixtures.                                                                                           |

## Conservative boundaries

The selector deliberately does not implement a second pnpm dependency resolver.
Any root `package.json`, lockfile, workspace configuration or `.npmrc` change
selects the JavaScript-consuming conformance, docs and publication jobs. An
app-only lockfile update can therefore still compile the host CLI. A Models
release change also updates the exact version in `packages/grida-ai/package.json`.
Any edit to that manifest selects the Rust and native delivery matrices.

The complete Cargo tree remains one unit, including crate tests and docs. The
complete documentation tree remains one unit within the `docs` group because
Docusaurus builds it and CLI guide links can depend on other pages. Documentation
inputs, including external source pins, select only `docs`; runtime conformance
does not consume the documentation build. The CLI documentation workflow owns
installed guide proof on PRs, main pushes and releases. `just cli-contracts`
runs both suites locally. Any CI workflow or selector change
selects all groups. Unclassified root configuration, fixtures and tooling also
select all groups; known unrelated product trees do not. When adding a consumed
input or SDK dependency, update the classifier, this inventory and its tests.

## Comparisons, releases and required checks

PR selection uses the cumulative three-dot diff between the event's base and
head commits. Push selection uses `before..after`. Checkout fetches full history;
Git emits NUL-separated names with rename detection disabled, so both the old
and new paths of a rename are considered and deletions remain visible. Missing
commits, malformed event data, unsupported events and failed comparisons select
all groups. An unavailable comparison is never treated as an empty change.

Manual runs select all groups. Reusable calls default their explicit full-run
input to true, preserving release verification even though a reusable workflow
inherits its caller's event name. The native delivery workflow remains complete
whenever selected, and the release workflow keeps its existing gates.

The stable checks intended for branch protection are **Rust verification**,
**CLI package verification**, and **CLI documentation verification**. Their
`always()` summaries require successful change selection and successful results
from every selected job. Only an explicitly unselected job may be skipped;
failures, cancellations and unexpected skips cannot produce a successful gate.
Configure branch protection to require these summaries rather than individual
conditionally skipped matrix jobs.

Run the selection and gate regression tests with:

```sh
node --test .github/scripts/ci-changes.test.mjs
```
