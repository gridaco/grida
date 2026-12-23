# Client catalogue and product presets

`@grida/ai/catalogue` contains the lookup types and projections used by Grida's
installed adapters and product defaults. It is not the public GG model inventory.

- A fresh local `pnpm install` [prepares one Models V2 release](../../../../data/ai/README.md#installing-the-catalogue)
  for the SDK and native builds. Later builds reuse that release. Run
  `pnpm run models:setup --refresh` from the repository root to update it.
  `bundledModelCatalogue()` parses the embedded documents with the same
  reader used for Desktop refreshes.
- `data/ai/presets.json` owns recommendations, explicit exclusions, media
  request defaults, specialized feature subsets and Library storage choices.
- [Installed V1 identities](../../../../data/ai/compat/installed-v1.json)
  preserve the finite SDK and native operation contracts. Desktop uses the
  full public seed and newer V2 releases independently of these IDs.
- Package scripts derive `generated/installed.ts` to preserve literal SDK
  types. `generated/seed.ts` imports the original release JSON directly from
  the cache directory named by the ZIP digest. The host builds its own
  subscription constants. Git ignores all three generated modules.
- GG discovery and operation schemas describe current hosted offerings. A Models
  binding or a product recommendation never grants execution support.
- Native adapters keep explicit input/output handling. A new transport or result
  contract requires implementation; an ordinary GG model addition does not.

## Models V2 in Desktop

- **Catalogue SDK.** `@grida/ai/model-catalogue` parses a matched set of Models V2
  documents into read-only text, image, and video facts, provider bindings and agent
  selectors. Callers supply the documents and exact release version. The API
  preserves identifiers and agent tier names from the release and needs no
  network, filesystem, Grida configuration, or provider credentials.
  Video bindings preserve the published endpoint’s whole-second duration bounds
  and choices, resolution choices, and aspect ratios when supplied. The V2
  projection exposes per-second rates for explicit per-second tables and
  OpenRouter's resolution-specific `duration_seconds` SKUs. A rate alone does
  not establish that a request setting is supported.
  Still-image price bounds use complete flat or tiered per-image rates. Models
  with token costs or other price terms do not receive a per-image bound.
- **Grida host service.** `@grida/ai-host/model-catalogue` owns release discovery,
  manifest verification, version ordering and the last verified disk snapshot.
  Desktop Main creates and starts one store for the app and supplies its
  application-data directory.
- **Grida chat.** `ChatModels.list` and `ChatModels.resolve` apply Grida’s installed
  adapter capabilities and product policy to a snapshot and a connection. A
  subscription also needs a matching account offer. Desktop Main supplies the
  resolved choices over IPC for Welcome and workspace chat. The Grida Gateway
  and configured endpoints supply their own inventory.

- **Grida visual media.** `VisualModels` checks the installed image and video
  adapters against exact public bindings. Desktop's retained media sidecar reads
  Main’s verified cache without write access and supplies the resolved choices
  to Settings and the generators. Generation resolves against the same
  catalogue and verifies the provider key before dispatch. Default model IDs
  are explicit product preferences.

The host store restores the newest validated local V2 snapshot before serving chat and media.
It checks jsDelivr's major-version resolver in the background at startup and
hourly. Each newer version supplies an exact-version manifest, model facts and
agent selectors. The store checks the asset lengths, SHA-256 hashes, schemas
and references before atomically replacing the on-disk cache and publishing
the snapshot. Failed or incomplete updates leave the previous snapshot usable.
A first launch without network access uses the bundled seed. Setting
`GRIDA_AGENT_DISABLE_MODELS_FETCH=1` disables public catalogue checks and
keeps the validated local snapshot available.

Desktop defaults follow prompt-capable visual routes. An explicit choice stays
selected if its binding retires. A host with discovery returning no choices
has no native fallback. The older bridge uses the installed inventory.
Main rechecks the retained OpenRouter image binding before dispatch. An
accepted call instead needs its original receipt and matching authority,
even after the route changes. Recovery cannot submit another generation.

## Installed compatibility

The [compatibility directory](./compat) owns the installed SDK projections,
schema-1 reader and store. `MediaOperations()` and image and video clients
without a runtime reader share this inventory. Hosts with a verified V2 view
pass `runtime_catalogue` explicitly. The native reader uses the same frozen
IDs and authored contracts. Conformance checks the complete descriptor list
against `catalog.snapshot.seed()` independently of the SDK constructor default.

The `catalog.snapshot.legacy()` schema-1 entry is retained for older installed
clients. It omits bindings whose opaque SKU pricing or missing coarse estimate
cannot be represented by that protocol; the current client seed retains them.
Neither snapshot authorizes hosted pricing, availability, permissions or billing.
Missing historical cost estimates remain unknown; no absent price becomes zero.

See [the authoring guide](../../../../data/ai/README.md) for generation and checks.
