---
name: ai-models
description: >
  Update Grida product model presets, native adapter compatibility and the public
  Models release. Distinguish canonical facts from live GG offerings.
  Use for model selection, ChatGPT subscription updates, client catalogue
  updates and model-discovery drift.
---

# AI model ownership and client updates

## Choose the owner first

| Subject                                                                                   | Canonical owner                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model identities, labels, releases, labs, provider bindings, capabilities, regular prices | Public [`gridaco/models`](https://github.com/gridaco/models), used at runtime by Desktop chat and BYOK image and video. Fresh builds resolve the stable major in [models.version](../../../data/ai/models.version). |
| Currently served GG models, effective capabilities, prices and operation schemas          | [GG models](https://gateway.grida.ai/v1/models), [endpoints](https://gateway.grida.ai/v1/endpoints), [operation schemas](https://gateway.grida.ai/schemas/operations.json).                                         |
| Defaults, tiers, explicit chat exclusions, media request settings and feature subsets     | `data/ai/presets.json`.                                                                                                                                                                                             |
| Executable native/BYOK inputs and adapters                                                | `data/ai/native-inputs.json`, `packages/grida-ai/src/`, `crates/grida-ai/src/`.                                                                                                                                     |
| Library model/dimensions/normalization storage invariant                                  | `presets.json` → `library_embedding`; coordinate existing vectors before changing it.                                                                                                                               |

Do not recreate an authored factual catalogue or GG allowlist in Grida. A public
Models binding is a fact, not installed adapter support or GG availability.
Normal GG additions using an implemented interface need no model-ID code change.
A new transport, input contract or result format needs an actual client adapter.

`@grida/ai/catalogue` is the client compatibility projection plus product presets.
Its `models` values come from the external release; its `catalog` adds product
choices and the retained schema-1 installed-client protocol. It is not a second
facts authoring home. Unknown prices/estimates remain unknown, never zero.
Historical client estimates cannot authorize or settle hosted spending.

Desktop foreground chat resolves public facts through `ChatModels` in
`@grida/ai/catalogue`. Subscription choices require a selector in the public
`agents.json`, a compatible native adapter and an offer from the signed-in
account. OpenRouter and Vercel use the exact selected provider binding.
For subscription policy, `data/ai/chatgpt-subscription.json` owns the preferred
default and historical saved IDs. Update active public selectors in the Models
project. See the [subscription provider runbook](../../../packages/grida-ai-host/docs/chatgpt-subscription-provider.md#update-membership-and-the-default).

Desktop BYOK image and video use `VisualModels` over the same V2 snapshot.
Settings, pickers, and execution share adapter eligibility. The frozen
`data/ai/compat/installed-v1.json` keeps previous SDK IDs and flags
for schema 1 and native operations. Do not add new models to that fixture.
New compatible V2 bindings need no preset entry. Use `excluded_text_ids` for
deliberate project-key, OpenRouter and Vercel exclusions. The direct native
OpenRouter PNG reader checks exact binding capabilities and exclusions.
Supervised launches carry the current binding's image permission.
[Catalogue ownership](../../../packages/grida-ai/src/catalogue/README.md#models-v2-in-desktop)

## Codex discovery checklist

Use the [discovery runbook](../../../packages/grida-ai-host/docs/chatgpt-subscription-provider.md#update-the-discovery-version)
for every ChatGPT Subscription selector or Codex client release, including patch-only changes.

- Check the stable Codex CLI release and npm version against the agent-level
  `client_version` in Models. Keep selector minima diagnostic. Desktop follows
  the active V2 snapshot across major, minor and patch releases. Keep Codex
  versions out of application code. Desktop 0.16.0 alone needs the legacy mapping.
- Check that the bundled snapshot supplies a valid version. Exercise cache
  restore, absent or malformed metadata, late responses and account changes.
  Preserve explicit selections and queued bindings across refreshes.
- Before publishing a Codex version change in Models or introducing a new legacy mapping value, [stage the candidate](../../../packages/grida-ai-host/docs/chatgpt-subscription-provider.md#stage-the-candidate)
  and verify it on an authorized account. A rollback to a previously verified
  mapping can proceed immediately. Compare Home and workspace choices.
  For the default and each new selector,
  verify live discovery, a streamed tool call and a completed streamed reply
  that uses its result. Record both versions and outcomes. Defer the version
  change if live verification fails or cannot run.

## Updating the public seed or product presets

Read [`data/ai/README.md`](../../../data/ai/README.md). Fresh builds select
the newest stable Models V2 release. Use `pnpm run models:setup --refresh`
to refresh an existing checkout, then rebuild. Compare the full upstream
diff when reviewing a release. Keep the record and JSON out of Git.
Review lower/removed/zero prices, billing
units, provider IDs, capabilities and retirements against regular-price evidence.
Do not copy promotional rates or infer price equivalence across providers.
Source corrections belong in the public Models project, not local overrides.

Product recommendations never replace an explicit saved selection. Defaults must
remain active listed members; partial order must be deliberate and duplicate-free.
BYOK, custom endpoints, Ollama and ChatGPT subscription identities retain their
own selection and credential rules. Special background-removal/upscale tools
remain separate feature contracts; no need to advertise them as general GG models.

Run from the repository root:

```sh
pnpm turbo build --filter=@grida/ai --filter=@grida/ai-host
pnpm --filter @grida/ai check:generated
pnpm --filter @grida/ai --filter @grida/ai-host test
pnpm --filter @grida/ai --filter @grida/ai-host typecheck
cargo test -p grida-ai --locked
cargo test -p grida-agent --locked --lib model_catalogue
```

The generator validates both product and subscription schemas. Preserve the
Library storage tuple, typed feature subsets and historical subscription IDs.
Commit the SDK pin, lockfile and authored policy or contract changes. Keep published assets out of Git.
Package scripts rebuild ignored literal modules. Rust reads the shared data
directly. Verify [native descriptor parity](../../../data/ai/README.md#installed-compatibility)
and review intentional fixture changes in the CLI contract gate. Run editor typecheck
when touching its consumers.

## Discovery, execution and recovery

GG discovery is anonymous, bounded and shared per client host; it carries no
execution credential. Respect cache expiry and unavailable state rather than
restoring retired GG models from a bundled list. The hosted renderer preserves
released binaries lacking the discovery bridge through their existing finite
native choices; never enter that compatibility path after a capable host's
empty, failed or expired read. Desktop checks for newer V2 facts in the
background. Its verified cache and bundled seed provide offline metadata.
Keep `/api/v1/models/catalog` readable for older clients using
`catalog.snapshot.legacy()`. Omit shapes that schema 1 cannot represent and
preserve the exact facts in the current seed. GG discovery remains the
authority for current GG offerings.

Signed-in product usage keeps organization-scoped authorization and the existing
native response contracts. It does not require a standalone GG customer API key.
Preserve accepted task identity and recovery after discovery changes; failed
result retrieval never justifies a second paid submission. Hosted billing,
reservations and settlement remain service-owned. Read
[`hosted-ai.md`](../../../docs/wg/platform/hosted-ai.md) and the `GRIDA-SEC-006`
trust boundary for the native consumer contract.

Paid probes, production changes and deployments require their own authorization;
a catalogue update alone does not authorize them.
