# ChatGPT subscription OAuth binding

This document binds the native ChatGPT model-provider contract to Grida
Desktop. Grida owns the model loop, sessions, tools, and approvals in its Rust
executable, which Desktop controls over private ACP stdio. ChatGPT supplies
model inference.

The implementation is experimental because OpenAI client registration and
the stable legal/support contract are external release gates. Desktop keeps
the identity in one host-owned configuration module so a future host-owned
registration can replace the current public native-client identity without
changing provider, callback, or renderer code.

> **GRIDA-SEC-008 — ChatGPT subscription OAuth credential boundary.** The
> callback, guarded bridge, credential manager, and exact provider
> destinations are one active local security boundary. “Active” does not mean
> OpenAI has approved or supports the experimental integration.

## Fixed identity and destinations

`desktop/src/chatgpt-configuration.ts` owns the complete Desktop binding:

- authorization: `https://auth.openai.com/oauth/authorize`;
- token exchange/refresh: `https://auth.openai.com/oauth/token`;
- inference: `https://chatgpt.com/backend-api/codex/responses`;
- callbacks: `http://localhost:1455/auth/callback`, then port `1457`;
- scopes: `openid profile email offline_access`;
- product originator: `grida`;
- public Codex native OAuth client id
  `app_EMoamEEZ73f0CkXaXp7hrann`, replaceable with
  `GRIDA_CHATGPT_OAUTH_CLIENT_ID`;
- the generated default model from `data/ai/chatgpt-subscription.json`.

The client id is public native-app identity, not a secret. Desktop accepts no
client secret. It must not be described as Grida-owned or OpenAI-approved.

The authorization query also pins
`id_token_add_organizations=true`,
`codex_cli_simplified_flow=true`, and `originator=grida`. Inference sends
`originator: grida`.

The preferred default is **GPT-6.2 Sol** when the account offers it. Desktop
intersects the signed-in account's listed selectors with the latest available
public Models V2 snapshot and the installed Responses adapter. The Models
release supplies labels and provider bindings. It also maps exact subscription
selectors to canonical model IDs through `agents.json`.

The [subscription definition](../../data/ai/chatgpt-subscription.json) owns
the preferred default and historical saved choices. Follow the [catalogue
authoring guide](../../data/ai/README.md) to update policy or refresh the
bundled offline seed.

A Main-only provider network grant admits exact `auth.openai.com` and
`chatgpt.com` HTTPS origins only on the credential-bearing provider lane. It is
never published to the retained media sidecar. Neither origin joins the
credential-free asset-download lane, and lookalike subdomains are refused.

## Model selection

Ordinary macOS and Linux Desktop exposes the account’s compatible models in
the Welcome and workspace model pickers when its Main-owned subscription host
reports a ready connection. A fresh chat with no persisted or explicit choice
prefers that connection. An explicit choice takes precedence; connecting
ChatGPT never reassigns an existing chat's provider or funding.

Each choice records the subscription provider and exact model. Main resolves
the selection through the existing OAuth host, captures that model under the
current opaque account and sign-in lineage, and supplies only the captured
scope, canonical model and exact selector to the native agent. Saved subscription selections are bound
to that lineage. Token rotation within the same connection preserves the
lineage. A new browser sign-in creates a new lineage and requires an explicit
selection. If the current account offers the saved model, **Use current
account** selects that model for future messages. Accepted work retains its
captured authority.

GPT-5.5 and GPT-5.4 are withdrawn subscription choices. Their saved receipts
remain readable and are presented as unavailable. Selection and dispatch
refuse the withdrawn model until the person chooses a replacement explicitly;
the default recommendation does not replace that saved choice.

Main performs authenticated model discovery. The picker receives eligible
choices and connection status. Raw account responses and credentials stay in
Main. Desktop checks Models V2 at startup and hourly. Main reads the Codex
release from the active catalogue for discovery and uses the bundled
catalogue's release if that field is missing or invalid.
See [verification and troubleshooting](../../packages/grida-ai-host/docs/chatgpt-subscription-provider.md#update-the-discovery-version).

Text, tools, supported reasoning settings, attached images and image-tool
results use the restricted Responses adapter. Grida compacts context through
summary inference. The reusable agent core receives the existing provider contracts.

Ultra is an independent harness capability available on this connection. Its
bounded reviewer uses the parent's captured subscription model, opaque scope
and Main-owned provider broker. It receives no OAuth material and cannot
select another account or route. The restricted Responses adapter continues
to omit unsupported output-token fields; inference-step bounds do not imply
a provider-token, subscription-quota or monetary ceiling. The model's reasoning
settings remain separate capabilities. Parent cancellation, sign-out and host
shutdown retain ownership of child work.

## Ceremony

1. A `/desktop/*` renderer invokes guarded `CHATGPT_CONNECT` IPC with no URL,
   redirect, code, or provider parameters.
2. Electron main binds the configured callback port on both `127.0.0.1` and
   `::1` when available. It emits the registered `http://localhost` URI.
3. Main passes that URI to the credential owner's `start` call.
4. The owner generates state plus PKCE verifier/challenge, retains the
   verifier in one launch-scoped attempt, and returns the authorization URL.
5. Main reconstructs and validates the fixed authorization authority,
   pathname, client id, redirect URI, response type, state, and S256 challenge
   before calling Electron's `shell.openExternal`.
6. The temporary callback accepts one bounded GET on the exact path and Host.
   It compares state in constant time. An invalid state does not consume the
   listener; a valid callback is atomically claimed, closing both listeners to
   replays.
7. Main forwards the code, state, and attempt id directly to the owner's
   `complete` call. A callback already aborted does not reach the owner.
8. The owner exchanges the code through the host-routed provider transport
   and durably stores the refreshable credential.
9. Only after completion returns a ready, secret-free account status does the
   callback render its success page and the IPC invocation resolve.

The callback and credential attempt share a ten-minute lifetime so normal browser
login and MFA remain possible. Every timeout, cancellation, completion error,
main shutdown, and successful terminal response closes the listeners.

The profile sends state and PKCE S256, but no OIDC nonce. The credential owner does not
independently verify JWT signature, JWKS, issuer, or audience. It parses
bounded account/display claims only from the response returned by the exact
TLS-authenticated token endpoint. Trust therefore comes from the pinned token
endpoint and platform TLS trust path, not a second JWT-verification layer.

## Renderer surface

`window.grida.chatgpt` is optional on the protocol-1 bridge and exposes only:

- `connect()`
- `cancel()`
- `status()`
- `sign_out()`
- optional `connectionState()` and `onChange(listener)`

The status DTO contains booleans, optional expiry, and bounded account display
fields. Main reconstructs it field by field. Owner failures reach the renderer
as safe error codes. Connection notices carry only the phase and revision.
Main publishes settlement after updating workspace admission. Open composers
then refresh the available models and resolve the saved selection against
the current connection.

There is no renderer route for OAuth start/complete and no bridge method that
accepts an authorization URL, code, state, verifier, token, or redirect URI.
IPC invokes and broadcasts use the existing Desktop origin, route, and window
role admission checks.

## Cancellation and sign-out

The coordinator records cancellation even while the callback is still
binding, so an early Cancel click cannot be lost. Once the owner has returned
an attempt id, cancellation closes the callback and invalidates that exact
attempt.

The credential manager also binds in-flight exchange persistence to the
attempt generation. Cancelling after the valid callback was claimed but before
the token response is stored must leave the account signed out. Sign-out
invalidates pending exchange/refresh generations before removing the durable
record, so a late network completion cannot resurrect it.

When the credential owner removes a rejected credential, it retains the
reason for subsequent reads in the running Main process. The revision changes
only after that removal wins its compare-and-remove guard. Explicit sign-out
and successful sign-in clear the retained rejection.

Application shutdown closes the callback and cancels its exact attempt. The
subscription owner also drains its workspace processes and accepted
credential work within a bounded wait. Subscription sign-out withdraws those
workspaces before another can open. Grida account sign-out preserves the
separate subscription record.

## Storage and process boundary

The credential owner uses the daemon's `AuthStore` and its owner-only
`auth.json` file. It runs in-process in Electron main and exposes the ceremony
as direct start, complete, cancel, status and sign-out calls with bounded
inputs; there is no HTTP route. The renderer, the retained sidecar and the
Rust executable receive no OAuth tokens. The native model request passes through the private
provider broker, which injects credentials on the exact route.

The disposable profile defaults to Gateway. It can select ChatGPT explicitly with
`--native-chat-provider=chatgpt` alongside `--native-chat` on a supported
development or Insiders profile. That fixed launch uses the reviewed default
subscription model. Ordinary Desktop uses the model-selection flow above;
the experimental account and service availability constraints apply to both.

The implementation never reads `~/.codex/auth.json` or another application's
credential store.

## Verification

The focused offline contract covers:

- preferred/fallback ports and IPv4/IPv6 localhost behavior;
- invalid-state non-consumption, atomic claim, and replay refusal;
- bounded request parsing and non-reflective error pages;
- persistence-before-success, timeout, cancellation, and listener cleanup;
- authorization-URL authority/client/redirect/PKCE validation;
- renderer status reconstruction that drops unknown secret-looking fields;
- cancellation before bind, while the browser is open, and during token
  persistence;
- token-claim parsing only after the exact token endpoint response, without
  claiming nonce/JWT signature/JWKS verification;
- exact provider-lane network grants, held Main-only and never published to
  the sidecar, with no asset-lane grant.

A live-account smoke remains manual because it opens the system browser,
requires the user's ChatGPT account, and may consume plan quota.

### Executed native fixtures

On 2026-11-15, the macOS arm64 native-resource suite in
`desktop/src/main/native-subscription-profiles.test.ts` passed four cases for
ordinary Desktop composition using synthetic Responses. It exercised the
closed catalog without refresh or inference, exact selected-model and High
reasoning dispatch, token rotation, saved-chat restart, changed-lineage refusal
and sign-out withdrawal. An Ultra case executed a separate reviewer and
collected its finding over the same captured model and OAuth route, excluded
parent conversation from the child, and kept unsupported output-token fields
absent. These fixtures establish composed host and native-process behavior;
they do not establish a live subscription request or the Desktop UI flow.

### Executed live smoke

On 2026-07-28, the macOS development build of Desktop `0.0.14` completed the
manual flow against a ChatGPT Pro account:

- the real first-run onboarding step and Settings card rendered the
  experimental native-provider copy and kept Grida sign-in and ACP distinct;
- the signed-out status changed to `signing_in`, exposed Cancel, and opened the
  system browser on `https://auth.openai.com`;
- after OpenAI MFA, the localhost callback completed and the renderer received
  only a ready, secret-free account/status projection;
- one Grida-owned agent turn ran with provider `chatgpt`, model
  `openai/gpt-5.6-terra`, and returned the requested text without an error;
- an Electron relaunch restored the ready connection from persisted custody;
- callback ports `1455` and `1457` were closed after completion, and the
  temporary verification session was deleted.

This is evidence that the current compatibility profile works; it does not
remove the external OpenAI support, registration, terms, or static-model-list
release gates.

## Source review of subscription image generation

Launch a Desktop source build with `GRIDA_DESKTOP_REVIEW_CHATGPT_IMAGES=1`.
With a connected ChatGPT subscription, **Automatic** in **Settings → Media
Providers → Preferred media provider** prefers the ChatGPT plan for one opaque
PNG from text in an authored workspace Act turn. The setting also supports an
explicit **ChatGPT Subscription** choice. Both settings offer compatible BYOK
routes where the preferred provider has no route. An explicitly requested
provider or model requires an exact eligible route. Chat image funding is
independent of the chat model.

The preview also offers one edit of an exact PNG attached to the current
message, selected from the Library, or captured in the workspace. Main checks
the attachment or workspace decision against the exact file before transfer.
Library selection authorizes the original PNG. Editing uses a separately
advertised native capability and an application-prepared `fx/image.edit@1`
workflow pinned to the subscription adapter.

FX's zero USD forecast covers its dollar authorization. The private journal
shares one turn claim across both subscription image operations. The host
checks the exact authored turn, captured connection, and edit input at dispatch.
FX verifies the output before publication to the chat. An unconfirmed
submission stays uncertain. Recovery uses the original receipt and can deliver
a verified output again. Packaged Desktop omits new subscription image work.
