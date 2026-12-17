# ChatGPT subscription provider

`@grida/ai-host/chatgpt-host` exports `ChatGptSubscriptionHost`, which lets a
trusted native host use an eligible ChatGPT account as a text-model provider
for the native agent. The native agent continues to own the model loop, tools,
approvals, sessions, and persistence. This path never launches Codex
app-server and never enters the external ACP agent branch.

One host process constructs the subscription host with these options:

- `userDataPath` — the absolute, normalized directory whose `AuthStore` holds
  the credential;
- `post` — the host's narrow request callback for the two fixed destinations,
  the token endpoint and the subscription Responses endpoint. It returns the
  provider response, or `null` when the host refuses or cannot dispatch;
- `getModels` — optional, fixed authenticated GET of the subscription model offer;
- `turnPreferences` — optional callback that supplies the current
  `webSearchAllowed` permission; and
- `configuration` — a `ChatGptProviderConfig` containing:

- the exact authorization and token endpoints;
- the public native OAuth client id and fixed loopback redirect URIs accepted
  by that configured client profile;
- the exact subscription Responses endpoint;
- the configured product originator;
- the default model, from the generated subscription compatibility projection.

No client secret is accepted. The package generates PKCE verifier/challenge
and state values for each launch-scoped attempt.

Desktop's current experimental host binding defaults to the public Codex
native client id `app_EMoamEEZ73f0CkXaXp7hrann`, with
`GRIDA_CHATGPT_OAUTH_CLIENT_ID` as the replacement seam for a host-owned
registration. It pins:

- `https://auth.openai.com/oauth/authorize`;
- `https://auth.openai.com/oauth/token`;
- `https://chatgpt.com/backend-api/codex/responses`; and
- `http://localhost:1455/auth/callback`, with port `1457` as the registered
  fallback.

This is an experimental interoperability posture, not a claim that the public
client identity is Grida-owned or that OpenAI approves/supports Grida.

## Native-host auth seam

`ChatGptSubscriptionHost` exposes the ceremony as direct calls, without an HTTP
listener or route. Their string inputs are non-empty and total at most 32 KiB:

| Call       | Purpose                                                   |
| ---------- | --------------------------------------------------------- |
| `start`    | Validate a configured redirect URI and create PKCE state. |
| `complete` | Exchange one valid callback code and persist credentials. |
| `cancel`   | Invalidate the named pending attempt.                     |
| `status`   | Return the secret-free subscription status DTO.           |
| `signOut`  | Remove the persisted credential and pending attempt.      |

These calls never appear in a renderer transport. The trusted native host
drives the system-browser and loopback-callback ceremony through them. A
renderer may receive only `ChatGptSubscriptionStatus`; it never receives the
provider account and principal identifiers, authorization code, state, PKCE
verifier, access token, or refresh token.

The callback listener is a host concern. The package validates the exact
redirect URI again before constructing the authorization URL, consumes a
matching attempt only once, and persists the refreshable credential before
reporting a successful completion.

The current profile does not send an OIDC nonce and does not independently
verify JWT signatures, JWKS, issuer, or audience with an OIDC verifier.
Bounded account and display claims are parsed only from the response of the
exact configured TLS-authenticated token endpoint. Trust comes from that
pinned endpoint and the platform TLS trust path. Callback, renderer, project,
and imported credential data are never accepted as claim sources.

The public Codex registration uses the same simplified native authorization
parameters. Its [account-save path](https://github.com/openai/codex/blob/main/codex-rs/login/src/server.rs#L894-L911)
requires the ID token and access token to agree on the ChatGPT user and the
selected workspace. The [provider claim parser](https://github.com/openai/codex/blob/main/codex-rs/login/src/token_data.rs#L190-L203)
reads both from the `https://api.openai.com/auth` claim namespace. Grida
requires that agreement and checks the selected workspace against the exact
account used for provider requests. A first-listed organization, email,
plan, or model offer supplies no continuity evidence. A conflict or missing
claim leaves the new sign-in unverified for reconnect preferences. An ID
token's audience and authorized party must agree with the configured client
when present. The access token targets the provider resource.
[OpenID Connect ID-token validation](https://openid.net/specs/openid-connect-core-1_0.html#IDTokenValidation)

## Credential lifecycle

The provider stores one OAuth record under the `chatgpt` provider id in the
daemon-owned `AuthStore`. OAuth remains in `auth.json`, owner-only on macOS/Linux
and subject to inherited native ACLs on Windows.
GRIDA-SEC-014 moves macOS/Linux API keys into separate shared TOML custody. Updated
macOS/Linux OAuth mutations and one-time BYOK retirement share a process lock,
preserving OAuth records and atomic writes through migration; Windows retains
its host-local API-key/OAuth backend without claiming this new process-lock
guarantee. Provider mutations preserve the OAuth record.

Access-token refresh is single-flight. A rotating refresh token is durably
written before the corresponding access token can be used. Sign-out advances
a generation guard so an exchange or refresh already in flight cannot restore
a deleted credential.

The OAuth record stores versioned, opaque account-preference evidence for
verified exchanges. A legacy record can supply evidence only through the
owner-stored bearer for that exact line of credentials, with the expected issuer and
OAuth client, explicit principal, and explicit workspace matching the recorded request
account. The issuer and client fields identify the registration that issued
the bearer. [OpenAI access-token reference](https://developers.openai.com/siwc/token-sharing-open-source/token-reference)

The credential owner can hand that opaque evidence to Main before
replacing or removing the proven connection. Missing old evidence requires
an explicit account choice. Rotation preserves the verified preference within
the same connection and refuses a response that contradicts it. An expired
legacy bearer can establish its own historical identity for backfill on
rotation or retirement. Fresh admission still requires current credentials
and a current model offer.

Each subscription request reads credentials inside the subscription host,
which injects:

- `Authorization: Bearer …`;
- the account-scoping header from the authenticated token claims;
- the configured product originator; and
- the subscription Responses compatibility header.

Provider responses and token-endpoint bodies are never copied into public
auth errors. Refresh or inference authentication failure is terminal for the
selected provider; the native agent does not silently move the turn to another
provider.

## Native inference

The host exposes these operations to trusted native callers.

- `scope()` reads the current sign-in lineage locally so the caller can
  reject a choice captured under another account before issuing a request.
- `inventory()` returns the visible selectors offered by the signed-in
  account and an opaque scope for that sign-in. It distinguishes an empty
  account offer, a discovery failure and a sign-in that needs attention.
  Desktop joins the selectors to one public Models V2 release to obtain the
  canonical chat IDs and supported native capabilities.
- `preference()` reads a verified account preference and its exact sign-in
  scope locally. The preference identity is scoped to the provider, OAuth
  registration, and exact Responses destination. Main can test whether the
  proof is still current before admitting fresh input. This value stays out of
  the picker catalog, renderer status, and the native execution route.
- `capture(modelId, binding)` binds the exact subscription wire selector to
  that account. A replaced sign-in or a selector absent from the account
  offer cannot authorize dispatch. The captured connection returns the fixed
  Responses target, wire selector and a `request(body, signal)` function.

Desktop passes the canonical model, resolved wire selector and opaque
subscription scope privately to the supervised native process. The native
adapter sends each request through
[supervised provider egress](../../../crates/grida-agent/docs/rust-client-protocol.md#supervised-provider-egress)
with only `Content-Type` and `Accept` headers. Main accepts the exact target
and header set and attaches the credential inside the captured connection.

The connection refuses any body that departs from the native request shape:
the captured model, streaming, `store: false`, string `instructions`, and
encrypted reasoning as the only included field. Alongside ordinary functions
it can offer one `web_search` tool on a compatible model. New search requests
set `external_web_access: true`. The validator also accepts previously
captured cache-only and index-gated requests with their original limits.
Accelerated speed uses `service_tier: "priority"` or `"ultrafast"` and
requires an offer for the captured account and model. The credential owner
checks current search permission on each POST attempt that includes search.
Revoking search permission or failing to read it can block a previously
accepted request that uses search. A connection captured under a replaced
account lineage answers `401` without dispatch, and a new capture yields
a different scope.

The canonical chat model ID and the subscription selector may differ. The
selected public ID identifies the user's model in the chat while the captured
selector identifies the model on the provider request. An accepted input
keeps its captured selector when a public release changes the mapping. The
signed-in account must still offer that selector.

### Optional features on the selected connection

The subscription host reads the signed-in account's fixed
`GET /backend-api/codex/models?client_version=…` through Main. Accelerated
speeds require both the public agent entry and a compatible tier in the
authenticated offer. The verified full HTTP Responses hosted search profile
currently covers GPT-6.2 Sol. Search also requires the user's current
permission.

Concurrent requests share one discovery read per sign-in lineage and effective
discovery version. A version change invalidates pending offers. Successful
offers expire after five minutes. Discovery failures briefly suppress retries
and withhold new choices. An old sign-in's response cannot repopulate the
current offer. Raw account data, provider instructions and credentials stay in
the host.

### Update membership and the default

Desktop reads canonical text model facts from `models.json` and subscription
selectors from the OpenAI Codex entry in `agents.json` of the same public
Models V2 release. The picker lists compatible models that the current account
offers. A new compatible selector can become usable when the catalogue
refreshes. Adding a wire protocol or changing Grida's verified search
compatibility still requires an adapter change.

[`data/ai/chatgpt-subscription.json`](../../../data/ai/chatgpt-subscription.json)
owns the product default and historical retired IDs. The default is recommended
when available. Saved choices whose model or account is unavailable require an
explicit replacement. The host also supports the bundled compatibility map
for callers that supply only a model ID. See the
[catalogue update workflow](../../../data/ai/README.md) for generating and
checking the offline seed and compatibility projections.

### Update the discovery version

Desktop checks Models V2 at startup and hourly. Main sends one numeric
`client_version` for the entire account inventory. It comes from
`agents["openai-codex"].client_version.version` in the active snapshot.
The parser checks the three numeric parts and the matching official release
URL. Major, minor and patch releases all qualify. A selector’s
`minimal_client_version` is diagnostic only.

A failed catalogue download leaves the current snapshot in place. If the
snapshot lacks a valid Codex release, Main uses the release in the bundled
snapshot. A failed account request does not trigger a version downgrade.
Desktop 0.16.0 still reads the [legacy mapping](../../../data/ai/codex-compatibility.json)
from Grida main. Keep it available while those clients are supported.
Current clients use only the Models catalogue for version selection.

Run the live checks below before publishing a new Codex version in Models,
before merging a Grida seed that adopts it and before merging a new value in
the Desktop 0.16.0 mapping, including a mapping-only change. Installed clients
can pick up either change on their next refresh. A [rollback](#recovery) to a
previously verified mapping can proceed immediately.

#### Stage the candidate

From the Grida root on macOS or Linux, create a private test profile for
each build. For a bundled seed, follow the [generation steps](../../../data/ai/README.md#generated-compatibility-data)
and skip the cache step below.

```sh
stage=$(mktemp -d) || exit 1
mkdir -m 700 "$stage/home" "$stage/agent" "$stage/browser" || exit 1
```

For an unpublished snapshot, stage the assets for the normal
[cache reader](../src/model-catalogue.ts) using Python 3.12. Use a clean,
reviewed `../models` checkout with the catalogue regenerated and release
tags up to date. The candidate must be newer than the build's bundled seed.
These commands preserve the release bytes for hash verification and publish
nothing.

```sh
tag=$(python3 ../models/scripts/release.py version) || exit 1
python3 ../models/scripts/release.py build --version "$tag" --out "$stage/assets" || exit 1
python3 - "$stage" <<'PY' || exit 1
import json, pathlib, sys

root = pathlib.Path(sys.argv[1])
cache = root / "browser" / "model-catalogue"
cache.mkdir()

def read(name):
    return (root / "assets" / name).read_bytes().decode("utf-8")

manifest = read("manifest.json")
release = {
    "version": json.loads(manifest)["version"].removeprefix("v"),
    "manifest": manifest,
    "models": read("models.v2.json"),
    "agents": read("agents.v2.json"),
}
with (cache / "catalogue-v2.json").open("x") as file:
    json.dump(release, file, ensure_ascii=False)
PY
```

For a mapping-only change, use the assets from the matching
[published release](https://github.com/gridaco/models/releases/latest)
in `$stage/assets` and run just the Python cache writer. For any legacy
test, also copy the proposed `data/ai/codex-compatibility.json` to
`$stage/browser/model-catalogue/codex-desktop-responses-v1.json`.

Choose the [launch profile](../../../desktop/README.md#launch-profiles) for
the build under test. Run the command below in the shell that created
`$stage`.

- **Source build.** Start the [local editor](../../../CONTRIBUTING.md#authenticated-local-development)
  on port 3000 in a separate terminal. Use a local test account and workspace.
- **Packaged stable 0.16.0.** Replace `pnpm --dir desktop dev --` with the
  path to the 0.16.0 executable. Keep the environment and browser path.
  This build uses [grida.co](https://grida.co) for sign-in and hosted APIs.
  Use an authorized hosted test account and workspace. The local editor
  and its seeded account are unnecessary for this launch.

```sh
GRIDA_HOME="$stage/home" GRIDA_AGENT_USER_DATA="$stage/agent" \
  GRIDA_AGENT_DISABLE_MODELS_FETCH=1 \
  pnpm --dir desktop dev -- --user-data-dir="$stage/browser"
```

Disabling catalogue downloads still allows signed-in discovery. Connect
the authorized ChatGPT subscription through the app and sign out after testing.

#### Live checks

1. Open the picker and check
   `[grida] ChatGPT model discovery` in the Main log. Match `clientVersion`,
   its source (`catalogue` for staged V2, `bundled` for the seed or `cached`
   for the staged legacy mapping) and the catalogue version to the candidate.
   Stop if the reader fell back or the versions differ. Check
   `accountDiscovery` for sign-in or request failures. A selector in
   `aboveVersion` has a declared minimum above the effective version.
   Even a version meeting the minimum can omit a model.
2. Compare the full lists on Home and in a workspace against the baseline
   and after reopening both pickers.
   Use the same authorized, eligible account for live discovery. For the
   default and each new selector, verify a streamed tool call, return its
   result with the matching call ID and check that the streamed reply uses
   that result and completes.
3. Record the exact Models and Codex versions, selectors and outcomes without
   saving account data. If the live checks fail or cannot run, defer the
   version change. A simulated offer or a test of a previous patch cannot
   establish compatibility with the candidate.

#### Recovery

- For clients that follow Models, correct bad release metadata in Models
  and publish a newer verified V2 snapshot. If the service changes its
  discovery, streaming or tool protocol, update the adapter and ship Desktop.
- For Desktop 0.16.0, restore the previous verified value of
  `adapters["desktop-responses-v1"]` in the [legacy mapping](../../../data/ai/codex-compatibility.json)
  on Grida `main`. A Models update cannot change this client's discovery
  version. Deleting the mapping leaves the cached value in use. After a
  successful startup or hourly refresh, check the Main log for the restored
  version and compare both pickers. Restart with only the mapping download
  unavailable and verify the cached version and account choices again.

## Network authority

OAuth exchange, refresh, and inference use the host's fixed `post` callback.
Authenticated model discovery uses its separate `getModels` callback. Desktop
routes both through its Main-owned provider network service. The subscription
host refuses any other destination or request shape before credentials are
attached.

Desktop source builds can supply a separate transport capability for the
Codex backend's fixed generation endpoint. It sends one text prompt with
fixed image options under the current credential scope, and accepts one
bounded inline PNG. A known pre-dispatch rejection and an unconfirmed
post-dispatch outcome are distinct. Each generation dispatches once, including
when the provider returns an authentication or rate-limit error.
The release gate below applies to this operation.

The native Responses adapter sends stateless requests (`store: false`) and
places Grida's system instructions in the top-level `instructions` field
required by the subscription wire.

## Boundaries

The Desktop binding is part of the active
`GRIDA-SEC-008: ChatGPT subscription OAuth credential boundary`. The security
tag covers the exact callback, renderer-safe status, host-owned credential
lifecycle, and destination-bound provider transport. It does not turn the
experimental OAuth/backend profile into a supported public OpenAI contract.

- Image input support on a text model grants only image input. The source
  review obtains separate authority for image generation.
- This package does not import or inspect Codex CLI/Desktop credential files.
- A stable legal/support contract with OpenAI is an external release gate.
  Shipping the adapter and its public-client default does not claim that an
  arbitrary client id/redirect is accepted or that Grida is approved.
- The at-rest store currently inherits `AuthStore`'s owner-only file boundary.
  Moving OAuth records to an OS keychain is a future host/storage change, not
  a reason to expose them through the renderer.
