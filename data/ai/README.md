# AI client configuration

Model facts are maintained in the public [`gridaco/models`](https://github.com/gridaco/models)
catalogue. The exact `@grida/ai-models` dependency in `packages/grida-ai/package.json`
supplies the bundled seed. Desktop checks for newer V2 releases at runtime for its
ChatGPT subscription, OpenRouter and Vercel foreground chat choices and for BYOK
image and video. Effective GG offerings, prices and operation
contracts come from [GG discovery](https://gateway.grida.ai/v1/models).

This directory contains only Grida-owned choices and executable native contracts:

| Source | Responsibility |
| --- | --- |
| `presets.json` | Product membership, listed/staged and legacy choices, defaults, tiers and Library embedding storage pins. |
| `chatgpt-subscription.json` | Preferred subscription default and historical saved identities. |
| [`codex-compatibility.json`](./codex-compatibility.json) | One discovery version per installed subscription adapter. Follow the [verification and rollback procedure](../../packages/grida-ai-host/docs/chatgpt-subscription-provider.md#update-the-discovery-version). |
| `native-inputs.json` | Input schemas implemented by the native/BYOK client adapters. GG operation schemas remain GG-owned. |
| `schemas/presets.schema.json` | Structural envelope for product definitions. |
| `schemas/chatgpt-subscription.schema.json` | Structural envelope for subscription compatibility. |

A provider binding in Models does not implement an adapter. The generator selects
product members and projects only the fields and binding shapes implemented by
this client. Unqualified route inputs are omitted. Exact provider SKU rate tables remain
opaque provider facts; they are never converted into guessed per-second prices.
Missing coarse estimates stay
unknown. Text costs are display estimates; where a model has no model-level
regular rate, the supported Vercel provider quote is projected explicitly. None
of these client estimates authorizes or settles hosted spending.

Library's model ID, configured dimensions and normalization remain product
storage contracts. Updating a public model record cannot silently change them.

From the repository root:

```sh
node scripts/ai-catalogue/generate.mjs
pnpm --filter @grida/ai build
node scripts/ai-catalogue/generate.mjs --bundle
node scripts/ai-catalogue/generate.mjs --bundle --check
```

Generated TypeScript retains literal IDs and the installed-client compatibility
interfaces. Desktop chat and BYOK image and video read newer public facts through the [V2 catalogue store](../../packages/grida-ai/src/catalogue/README.md). The old media membership projection serves the legacy catalogue and callers on
its installed contract. Desktop visual choices use adapter eligibility over V2.
The Rust `operations.json` asset contains only
implemented native operation descriptors. GG runtime discovery is separate. These outputs are checked, not independent
facts authoring homes. Updating the public dependency requires reviewing the
model facts diff, regenerating and testing its consumers. Ordinary GG catalogue
updates do not require changing product defaults or native adapters.

The generator projects `tiers.nano` into the native agent master's
`data/economy-model.txt`. Desktop and the master use the same product choice
when resolving a hosted composer prediction on the chat's connection.

The generator also projects context windows for exact OpenAI model bindings used
by the native Responses profile. The host uses them only for the canonical
OpenAI route.

The `openai-codex` entries in the public `agents.json` map subscription selectors
to canonical text models in the same release's `models.json`. Desktop intersects
these entries with the account's model offer and installed transport capabilities.
`chatgpt-subscription.json` owns the preferred default and historical saved IDs.
The generator produces the host's bundled selectors for compatibility. The native
mapping for historical captures stays frozen so its stored execution identity can
be checked after public releases change.

The generator lists the OpenRouter models that take PNG input: listed product
models whose exact public OpenRouter binding declares tool calls and PNG input.
Native image input also requires the canonical OpenRouter route and stored
OpenRouter key.

The hosted renderer feature-detects the discovery bridge. Released Desktop binaries
without that method retain their existing finite native choices and server-validated
execution; they are not represented as a live discovery snapshot. A new bridge with
empty, failed or expired discovery never takes that compatibility branch.
