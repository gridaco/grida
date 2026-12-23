# Offline AI package proof

> **GRIDA-SEC-004 / GRIDA-SEC-006** — explicit provider transport and scoped GG
> authority are bound by [SECURITY.md](../../SECURITY.md).
> **GRIDA-GG: provider** — this proof never contacts a provider or gateway.

```sh
pnpm --filter @grida/ai test:package
```

Requires Node 24+, its bundled npm, a POSIX `tar`, the repository's installed
dependencies and a [prepared Models release](../../data/ai/README.md).
Run `pnpm run models:setup` from the repository root before going offline.
The proof does not install dependencies, read dotenv files, start a
service, use a developer credential store, or change the workspace install graph.
The package command runs cleanup/runtime-tool regressions followed by the full
proof. The existing package-test CI runs it on pull requests and main. The proof
can also be invoked directly with `node scripts/ai-local/proof.mjs`.

The runner generates the SDK compatibility modules from the prepared Models V2
release and Grida presets before hashing and auditing the source tree. This
includes the ignored TypeScript files in `src/catalogue/generated/`. It builds
[`@grida/ai`](../../packages/grida-ai/README.md) into a private temporary
directory and runs `npm pack` with lifecycle scripts disabled,
offline mode, empty npm configuration, and a constructed environment. It then
inflates each archive with Node's built-in gzip decoder, capped at 64 MiB per
uncompressed tar. The fixed tar executable lists and extracts that private plain
tar; neither GNU nor BSD tar needs to discover an external decompressor on PATH.
The report retains the original npm archive integrity. The runner copies declared
production dependencies and required peers from the installed graph. Versions must satisfy the declaring
manifest. Nested dependencies retain their resolution; no workspace symlinks or
application packages are supplied. Optional dependencies absent from the current
platform remain absent.

The public consumer runs once using ESM imports and once using CJS `require`.
Both root and `/providers` exports must work; private media implementations and Grida
agent, daemon, auth, account, CLI, Desktop and framework packages are unavailable.
The `/catalogue` entry must load in ESM and CommonJS. It provides native adapter
facts, product presets, the schema-1 compatibility codec and the offline V2
seed. Only the generated `seed.ts` may import `manifest.json`, `models.json` and
`agents.json` from the directory selected by `.cache/grida-models/release.json`.
The proof hashes the release record, selected files and upstream licence,
checks the packed `dist/LICENSE.models` against that licence and rejects
imports from the cache or Models package in emitted JavaScript and declarations.
The media, rigging and Tripo input readers share
`data/ai/native-inputs.json`. The packed SDK works without a checkout or a
separately installed Models package. Current GG offerings come from anonymous
discovery, never a bundled provider binding.
Synthetic transports exercise OpenRouter, Vercel AI Gateway, fal and scoped GG image
generation and video submit/poll/result chains, input capability discovery, credential-free result downloads,
explicit provider selection, missing credentials, single submission on failure,
safe error projection, cleared GG authority, and video cancellation during a
stalled credential lookup without a late submission. Returned PNG signature bytes
and synthetic video bytes test transport and result contracts, not media decoding
or real model quality. Music exercises both existing GG Lyria models, text/seed
validation, token rotation/clearing, safe failures, bounded responses, and late
response cancellation. It grants no download destination. Synthetic MP3 prefix
bytes test the transport contract without producing or decoding a recording.
Sound effects exercise the existing ElevenLabs BYOK model, exact option forwarding
and omission, key rotation/removal, safe failures, bounded MP3 responses, and
cancellation during key lookup and submission. The provider key never enters a
download lane or result; synthetic signature bytes carry no recording.
Text-to-speech exercises existing ElevenLabs v3 speech without prior discovery,
verbatim text and encoded voice IDs, bounded voice pagination with one key
snapshot, projected and sorted voices, and default-voice pages larger than the
requested page size. Key removal, safe provider denial, malformed responses and
cancellation cannot leak credentials or cause a retry. Its MP3 prefix bytes are
synthetic, and neither speech nor voice discovery grants a download destination.
3D exercises the three current fal endpoints and their distinct prompt/image
fields, private image/key snapshots, credential-free GLB download, safe failures
and cancellation without resubmission. The synthetic twelve-byte GLB header tests
transport and header validation, not a renderable scene or full glTF validity.
Typed consumers pin endpoint-specific inputs and reject mixed signatures or
unimplemented provider options; future 3D operations need explicit contracts.

Separate `.mts` and `.cts` consumers compile through the packed public exports
with NodeNext resolution, `types: []`, and `skipLibCheck: false`. Source and emitted
declarations are also checked for Node and Grida host imports. This does not
certify every browser/runtime or a standalone npm release: these packages remain
private, and packed `workspace:*` dependencies are supplied explicitly by this
proof. Shipping a public CLI requires bundling or another deliberate distribution
step.

The normal Node dependency branch is preserved. The pinned upstream AI SDK loads
Vercel OIDC helpers that import filesystem modules. Runtime guards allow package
module loading, but reject ambient credential environment lookups and filesystem
state reads, existence/metadata probes, or writes. The pinned OIDC path's
`existsSync`, `readFileSync`, `mkdirSync`, `writeFileSync`, and `chmodSync` operations
are covered. Positive controls verify the guards, including fal's `FAL_KEY`, before the SDK loads; importing
and exercising the SDK must then cause zero rejected accesses. Global fetch,
HTTP/socket and DNS entry points are denied, so only the injected synthetic
transport can service a provider operation. These are test tripwires, not an OS
sandbox or protection against hostile dependency code.

The runner attempts to remove its temporary package trees, archives, HOME and
build output on completion or a handled failure. A removal failure records
`cleaned: false` and `passed: false` and exits unsuccessfully; it does not replace
an earlier operation failure or skip writing the report. It writes a local, ignored report to
`.cache/ai-local/result.json` containing source hashes, package versions, archive
integrities, case names and counts. It verifies source hashes again at the end so
concurrent source changes cannot receive a successful report. No tokens, prompts,
response bodies or generated media are retained in the report.
