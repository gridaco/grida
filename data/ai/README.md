# AI client configuration

Grida tracks the [Models major version](./models.version) published by
[`gridaco/models`](https://github.com/gridaco/models). TypeScript and Rust
build from the same verified release. The standalone CLI and TUI keep those
embedded facts. Desktop checks for newer V2 releases at startup and hourly
for foreground chat and BYOK image and video. Offline, Desktop uses its latest
verified snapshot or the bundled release. GG offerings, prices and operation
contracts come from [GG discovery](https://gateway.grida.ai/v1/models).

Grida owns the product choices and executable contracts alongside the release.

| Source | Responsibility |
| --- | --- |
| `presets.json` | Defaults, tiers, explicit chat exclusions, media request settings, feature subsets and Library storage pins. |
| `chatgpt-subscription.json` | Preferred subscription default and historical saved identities. |
| [`codex-compatibility.json`](./codex-compatibility.json) | Legacy discovery mapping for Desktop 0.16.0. Current clients [read the Codex release from Models V2](../../packages/grida-ai-host/docs/chatgpt-subscription-provider.md#update-the-discovery-version). |
| `native-inputs.json` | Input schemas implemented by the native/BYOK client adapters. GG operation schemas remain GG-owned. |
| `schemas/presets.schema.json` | Validates product policy during generation. |
| `schemas/chatgpt-subscription.schema.json` | Validates the subscription default and retired IDs during generation. |

## Adding a model

For an existing interface, publish the facts in Models or enable the operation
in GG. No Grida membership edit is needed. The next fresh build picks up
the new stable V2 release. Live chat and BYOK image and video eligibility come from the
current snapshot and installed adapters. Subscription and project connections
also check their account offers. Use `excluded_text_ids` only to withhold an
otherwise eligible model from OpenAI project, OpenRouter and Vercel chat.

## Why some IDs remain

- `tiers` and `preferences` choose recommendations and ordering.
  `desktop_chat.image` and `desktop_chat.video` set the Desktop chat defaults
  and can name newer models than the installed SDK.
- `image` and `video` hold common request settings and model-specific
  overrides for installed operations. Price and capability facts stay in Models.
- `features` preserves finite SDK contracts. Music keeps its existing SDK
  defaults while GG discovers current music operations. Speech and sound
  effects use specific ElevenLabs inputs. The fal 3D endpoints, Tripo
  generation and rigging variants each have dedicated request handling.
  Removal and upscale tools have separate feature-specific inputs.
- [Installed V1 identities](./compat/installed-v1.json)
  freeze the previous SDK keys, legacy ordering flags and staged image
  reasons for the schema-1 endpoint and native operation inventory.
  Do not append new releases here. The generator resolves these IDs against
  the selected public facts and fails if a historical ID disappears. Review
  compatibility before accepting a release that removes one.

## Installing the catalogue

Run `pnpm install` from the repository root with Python 3 available. On a fresh
local checkout, the install hook selects the newest stable V2 GitHub release.
Later installs and incremental builds reuse the selection. If you skipped
install scripts, run `pnpm run models:setup` before building.

For a native-only checkout, run the Python helper directly. It uses the
standard library and needs no Node.js or pnpm. Use `python` on Windows.

```sh
python3 scripts/ai-catalogue/setup.py
```

Setup checks the release ZIP against GitHub's SHA-256 and verifies the manifest,
asset lengths and hashes. It stores the original JSON and licence under
`.cache/grida-models/<sha256>/` and records the tag and ZIP digest in
`.cache/grida-models/release.json`. The pnpm command also checks SDK compatibility,
product defaults and subscription identities before activating a release.
Failed checks leave the previous selection in place.

Rust embeds `models.json`. The SDK bundles the same file with `manifest.json`
and `agents.json`. Compilation uses the local cache. Keep it out of Git.
Compatible releases need no npm dependency or lockfile update.

### Refresh or replay a release

The Python helper accepts the same options as the pnpm command.

| Task                                                | Command                                                      |
| --------------------------------------------------- | ------------------------------------------------------------ |
| Verify the active snapshot offline                  | `pnpm run models:setup --check`                              |
| Select the newest stable V2 release                 | `pnpm run models:setup --refresh`                            |
| Select a specific published tag                     | `pnpm run models:setup --tag v2.20261223.0`                  |
| Reproduce a build from its saved tag and ZIP digest | `pnpm run models:setup --release-file /path/to/release.json` |

Save a copy of `release.json` before switching releases. Replay downloads the
exact archive if the matching digest is absent locally. Rebuild after switching.
Review the [published changes](https://github.com/gridaco/models/releases)
for provider bindings, exclusions and retirements, prices and subscription changes.
Follow the [subscription checklist](../../packages/grida-ai-host/docs/chatgpt-subscription-provider.md#update-the-discovery-version)
when changing discovery. For a licence change regenerate the CLI notices with
`node scripts/cli-release/native-notices.mjs`.

## Installed compatibility

The generator projects only the fields and binding shapes implemented by
this client. Unqualified route inputs are omitted. Exact provider SKU rate tables remain
opaque provider facts; they are never converted into guessed per-second prices.
Missing coarse estimates stay
unknown. Text costs are display estimates; where a model has no model-level
regular rate, the supported Vercel provider quote is projected explicitly. None
of these client estimates authorizes or settles hosted spending.

Library's model ID, configured dimensions and normalization remain product
storage contracts. Updating a public model record cannot silently change them.

Builds, tests and typechecks create the SDK and subscription literals in
ignored package directories. These small projections preserve the literal
types that installed clients use. No command rewrites tracked TypeScript or schema files.

Run the following checks from the repository root after a change.

```sh
pnpm turbo build --filter=@grida/ai --filter=@grida/ai-host
pnpm --filter @grida/ai check:generated
cargo build --locked -p grida-cli --features conformance --bin grida-conformance
node scripts/cli-contracts/catalogue-media.mjs --check --native "$PWD/target/debug/grida-conformance"
```

The SDK and [native media adapter](../../crates/grida-ai/src/catalogue/installed.rs)
consume the same native input schemas, public facts, presets and installed
IDs. The conformance check compares every ordered operation, including
rigging, with the SDK's explicit schema-1 inventory. Gateway discovery remains
independent. The native master reads `tiers.nano` directly from the presets for
hosted composer prediction. Local prediction uses the foreground model.

The [native host](../../crates/grida-agent/src/model_catalogue/mod.rs) reads
the embedded text facts directly on first use. Cargo builds require neither Node
nor a catalogue download. Responses context limits apply to exact wire IDs on
the canonical OpenAI route. PNG eligibility applies to exact compatible
Responses selectors even on custom hosts.

The `openai-codex` entries in the public `agents.json` map subscription selectors
to canonical text models in the same release's `models.json`. Desktop intersects
these entries with the account's model offer and installed transport capabilities.
`chatgpt-subscription.json` owns the preferred default and historical saved IDs.
The generator produces the host's bundled selectors for compatibility. The native
mapping for historical captures stays frozen so its stored execution identity can
be checked after public releases change.

For direct native OpenRouter launches, the host derives PNG support from
the exact public binding and model. Both must support tools and image input,
and the model must accept PNG. Supervised launches use the capability captured
from the current binding. Both paths require the canonical OpenRouter route
and a stored OpenRouter key.

The hosted renderer feature-detects the discovery bridge. Released Desktop binaries
without that method retain their existing finite native choices and server-validated
execution; they are not represented as a live discovery snapshot. A new bridge with
empty, failed or expired discovery never takes that compatibility branch.
