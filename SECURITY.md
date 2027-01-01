# Security

Trust-boundary tracking for Grida. Every prevented vulnerability gets a
stable id, the id appears in every file the boundary depends on, and
this document is the central registry.

## Convention: `GRIDA-SEC-<id>`

We use `GRIDA-SEC-001`, `GRIDA-SEC-002`, … as canonical ids for
**security boundaries we have prevented**. The format is deliberately
unlike CVE:

- A **CVE** describes a vulnerability that was discovered, often after
  exposure. The id implies "this was a problem."
- A **GRIDA-SEC** id describes a vulnerability that was structurally
  prevented from existing — and a contract with the codebase that it
  must stay prevented. The id is "this is a thing we keep safe."

Every GRIDA-SEC id has:

- An entry in this file with the threat model and the enforcement
  mechanism.
- A grep tag in every file bound by the contract — comments in source,
  callouts in READMEs, ingress filters in scripts.
- An auto-loaded skill ([.agents/skills/security/SKILL.md](.agents/skills/security/SKILL.md))
  that triggers when an agent encounters the tag.

> **The grep is the index.** `grep -r GRIDA-SEC-001 .` returns every
> file in that contract. `grep -r GRIDA-SEC .` returns every security
> boundary in the repo.

## Philosophy: transparent tracking

Grida is open source. The threat model is public; the URLs an attacker
might find are public; the fact that webhooks exist is public. Security
in this repo is therefore **structural**, not secret. We make every
boundary loud, named, and grep-able so that future work doesn't drift
into opening new attack surface by accident.

A developer touching tagged code can't miss the marker; a code review
of any tagged file naturally surfaces the others; an agent picks up the
[security skill](.agents/skills/security/SKILL.md) the moment it sees
"GRIDA-SEC" anywhere in context.

> If you're adding a new boundary, allocate the next sequential id, add
> an entry below, and tag the relevant files. Don't reuse ids; don't
> renumber.

---

## Active boundaries

### `GRIDA-SEC-001` — Retired machine ingress

**What it protects.** Grida does not expose financial-provider callback receivers.
The retired `/webhooks` namespace returns 404 before browser, tenant or handler
processing. Do not reuse that namespace for an unauthenticated mutation.

**Vulnerable scenario (prevented).** An old callback path accidentally regains a
handler or an authentication bypass during unrelated routing work.

**How the code prevents it.** The proxy rejects the entire retired namespace.
Regression checks cover its root and child paths with read, write and preflight
methods on an arbitrary host. They verify no handler pass-through or browser
service loading.

**Files bound by this id.**

- [editor/proxy.ts](editor/proxy.ts) — rejects retired ingress.
- [editor/lib/api/proxy.test.ts](editor/lib/api/proxy.test.ts) — ingress regression checks.

---

### `GRIDA-SEC-002` — Insiders dev harness is local-only

**What it protects.** The `(insiders)` route group remains a local developer
surface. `/insiders/*` is reachable only when `NODE_ENV === "development"`.
Next server actions are HTTP RPC endpoints; hiding a harness link does not
prevent access to its actions. Never import insiders actions from production
routes, which would publish them under a different URL and bypass this gate.

**How the code prevents it.** [editor/proxy.ts](editor/proxy.ts) returns 404 for
`/insiders` and `/insiders/*` outside development, including action POSTs.
[The insiders layout](<editor/app/(insiders)/layout.tsx>) independently calls
`notFound()` outside development. Provider tunnels must not expose this group.

**Retained history.** The former `/insiders/billing` harness exercised privileged
financial lifecycle actions without org-membership checks. It was retired
with Grida's duplicate financial engine; Platform owns current financial QA.
Its deleted billing actions are not current proof or instructions. This ID
retains the threat model and governs every remaining insiders surface.

**What does NOT belong under `(insiders)/`.** Anything that needs to ship to
production. Move a graduating feature to its authenticated product/API surface;
never relax the insiders gate.

---

### `GRIDA-SEC-003` — AI seam org-id trust boundary

**What it protects.** Every call into the AI provider SDKs (Vercel AI
SDK, Replicate, OpenAI, Anthropic, and funded Tripo) is gated and billed against an
`organizationId`. If that id reaches the seam unverified, an attacker
who can choose the id drains another org's credit balance. The
boundary is the rule that **every `organizationId` reaching
`editor/lib/ai/server.ts` has been verified as a member-org for the
calling user.**

**Vulnerable scenario (prevented).** A developer adds a new AI route
handler that reads `organizationId` from the request body and forwards
it straight into the seam. An attacker enumerates `organization_id`
(sequential bigint) and submits requests with `organizationId =
<victim>`. Each request spends the victim's credit and can deny their subsequent
AI work until the account is funded again. Worse, the attacker's free-tier user
enjoys the victim's credit for as long as it lasts. Mass automation makes this an
asymmetric DoS-by-billing attack.

**Why it's specifically risky here.** AI route handlers and server
actions sit on internal/private surfaces, but they are still HTTP
endpoints reachable by any authenticated user. Org membership on product data
reads does not by itself authorize AI spending. GG obtains fresh shared-credit admission for migrated execution; retained native
operations preserve source receipts. Explicit producer membership
verification is still required. Without a structural producer-side rule, every
new AI endpoint is a fresh chance to forget the membership check.

**How the code prevents it.**

1. **Verified organization producers** —
   [editor/lib/auth/organization.ts](editor/lib/auth/organization.ts)
   exports `requireOrganizationId({ user_id, request, routeParams,
inputOrgId })`. It resolves from: route param slug → request
   header `X-Grida-Organization-Id` → explicit input. Every resolved
   id is verified via `assertOrgMember(user_id, org_id)` before
   return. No "current org" is read from session blob / cookie.
   GG execution instead consumes the `org` claim from the exclusively verified
   GRIDA-SEC-006 bearer. That grant was minted after authenticated membership
   verification; the documented token lifetime bounds this authority. Neither
   the GG 3D binding nor its execution seam reads an org from input, cookies,
   account headers or a provider upload reference.
2. **Runtime contract in the seam** —
   [editor/lib/ai/server.ts](editor/lib/ai/server.ts)
   `withTransaction` and the trusted GG adapter validate organization identity; native calls throw
   `MissingOrgIdError` if `organizationId` is missing, non-integer,
   or non-positive. This is **unconditional** on the billed path: the
   former `NEXT_PUBLIC_GRIDA_LOCALDEV_SUPERUSER` exception (synthetic
   `organizationId:0`, gate/ingest/auth skip) has been **removed** —
   no code path skips this check while billing. The only intentional
   bypass is the BYOK carve-out below, and it does not bill.
3. **One billing seam, explicit provider-import owners** —
   [editor/lib/ai/server.ts](editor/lib/ai/server.ts) owns the selected Grida execution entry point; GG owns migrated provider
   dispatch/metering and Platform owns shared financial billing. Retained native
   operations use Grida source admission/receipt integration;
   value imports of `replicate`, `openai`, `@ai-sdk/*`, `@anthropic-ai/sdk`
   and the portable `@grida/ai` execution SDK are restricted to the reviewed seam allowlist.
   The exact `@grida/ai/catalogue` and `@grida/ai/discovery` metadata entries
   are allowed independently: neither executes inference or acquires credentials.
   Enforced by oxlint
   `no-restricted-imports` ([editor/.oxlintrc.jsonc](editor/.oxlintrc.jsonc))
   and the CI audit script
   ([editor/scripts/audit-ai-seam.ts](editor/scripts/audit-ai-seam.ts)).
   A new file that bypasses the seam fails at lint or CI.
   The [trusted GG adapter](editor/lib/ai/gateway-product.ts) uses a distinct
   server workload secret, canonical organization and feature. Its receiver checks
   current credential authority and organization existence; Grida must verify user
   membership before sending the assertion. Browser cookies and personal API keys
   cannot substitute for this credential. All generation/metering stays in GG;
   there is no direct-provider fallback or duplicate native receipt.
4. **3D upload ownership and result custody** — the named
   [3D adapter](editor/lib/ai/gg-three-d.ts) retains only free Tripo presign
   preparation with server-only `GG_TRIPO_API_KEY`. Its key must belong to the
   same provider account as GG. Authenticated caller/org-bound signed upload
   tickets are verified before forwarding an internal typed file reference;
   ordinary users cannot claim a provider file token or arbitrary input URL.
   GG owns paid model generation, checking, rigging, durable observation and
   settlement. Grida validates/downloads product output using its
   [pinned public HTTPS transport](editor/lib/ai/gg-three-d-http.ts), without
   provider credentials, redirects or private DNS destinations. An asset failure
   does not regenerate, refund known cost or issue a second native receipt.
   Already accepted pre-transition work keeps its original source recovery
   obligation; [KI-BILL-005](docs/wg/platform/billing/known-issues.md#ki-bill-005--tripo-jobs-without-an-observed-terminal-receipt-need-reconciliation)
   preserves that historical distinction.

**BYOK carve-out (intentional).** When a contributor sets a `BYOK_*`
key ([editor/lib/ai/models.ts](editor/lib/ai/models.ts) —
`BYOK_OPENROUTER_API_KEY`, `BYOK_VERCEL_AI_GATEWAY_API_KEY`), `grida`/`model`
return a **bare** provider so the **AI-SDK text/chat path** bypasses
the billing seam: no Platform admission or charged usage delivery, **and** the
`MissingOrgIdError` runtime contract above does not fire (a bare
provider has no middleware). The contributor's own provider key is
charged directly — there is no Grida balance, hence no victim to
drain, so the billing trust boundary is moot for that path. **Scope —
AI-SDK path only.** BYOK only swaps the AI-SDK provider; Replicate-
backed actions (`runPrediction`/`withTransaction` — audio, image) are
**not** bypassed and still gate + ingest under BYOK. Accordingly the
`withAiAuth` `balanceCents:0` short-circuit is opt-gated
(`byokBypass`, default `false`): only AI-SDK actions set it, so billed
actions still read the real balance and cannot silently drain credit
while reporting `0`. **BYOK bypasses billing only — never auth.** `requireOrganizationId` and
route/action auth always run, so a logged-in user with no resolvable
org is still rejected. Gated solely by server-only, non-`NEXT_PUBLIC_`
env vars never set in the hosted product (same trust model as other
server-only credentials). Fail-closed: `byok` is
`null` unless a key env var is a non-empty string, so any ambiguity
falls back to the billed path. **Residual risk:** `byok` is resolved
once at module load with no per-request guard — an accidental `BYOK_*`
on a hosted/preview deploy would make every org bypass billing and the
org-id sanity gate (auth still holds). Acceptable only because it is a
contributor/self-host switch under the existing server-env trust model.

**Funded provider authority.** Migrated generation uses the server-only GG product workload configuration.
The retained Library Vercel embedding provider reads only
`GG_VERCEL_AI_GATEWAY_API_KEY` for an explicit API key. An absent or blank value
retains the SDK's per-request platform OIDC resolution; an explicit empty SDK
setting prevents its ambient `AI_GATEWAY_API_KEY` lookup. Replicate predictions
require a nonblank `GG_REPLICATE_API_TOKEN` at execution, with no legacy token
fallback. Contributor overrides never supply these funded clients. Library query
embeddings still use the shared provider without user billing (or the contributor
override locally), and OpenAI model listing keeps its separate `OPENAI_API_KEY`.
Native CLI/Desktop credential names and stored provider IDs are independent of
this server configuration.

**Files bound by this id.** Run `grep -rn GRIDA-SEC-003 .` to enumerate.
Today:

- [editor/lib/auth/organization.ts](editor/lib/auth/organization.ts) — `requireOrganizationId`.
- [editor/lib/ai/server.ts](editor/lib/ai/server.ts) — single seam entry; unconditional runtime gate; BYOK layer switch.
- [editor/lib/ai/models.ts](editor/lib/ai/models.ts) — contributor BYOK and explicit funded Vercel AI Gateway/OIDC authority.
- [Provider credential tests](editor/lib/ai/__tests__/models.test.ts) and
  [Replicate credential tests](editor/lib/ai/__tests__/replicate-credentials.test.ts) —
  funding-role separation, per-request OIDC, missing credentials and preserved billing.
- [GG Tripo execution](editor/lib/ai/gg-three-d.ts) and
  [billing contract tests](editor/lib/ai/__tests__/gg-three-d.test.ts) — verified
  org input, unconditional gate, infrastructure-key-only execution and actual receipts.
- [GG Tripo egress](editor/lib/ai/gg-three-d-http.ts) and
  [transport tests](editor/lib/ai/__tests__/gg-three-d-http.test.ts) — fixed
  API/asset authority, public DNS pinning, verified TLS and no credential-bearing redirects.
- [editor/.oxlintrc.jsonc](editor/.oxlintrc.jsonc) — import lint rule.
- [editor/scripts/audit-ai-seam.ts](editor/scripts/audit-ai-seam.ts) — CI audit.

**What does NOT belong here.** Reading `organizationId` directly off a
request body in any AI-adjacent code. Even if you think you "trust"
the body — Next.js server-action hashes ship in the client bundle and
become public the moment they're shipped. Always go through
`requireOrganizationId` or the exclusively verified, membership-derived GG
claims described above. An upload ticket is never organization authority.

---

### `GRIDA-SEC-004` — Desktop daemon trust boundary

**What it protects.** Grida Desktop supervises a native Rust chat host and a
retained daemon sidecar. The native host owns new chat sessions and agent
execution. The Node sidecar retains local file paths, workspaces, media,
provider settings and shared credential adapters. Native-provider OAuth has its
separate credential boundary (GRIDA-SEC-008). The TypeScript chat composition
has been removed.
Electron main listens on an ephemeral
`127.0.0.1` port and transfers only accepted connected sockets to the
socketless sidecar, whose authenticated daemon protocol is the canonical local
capability surface for the renderer. If anything other than the legitimate
Electron renderer reaches it — another browser tab on grida.co, a
local malware process, a same-origin XSS payload — that party can
exfiltrate secrets, read/write the user's files, and bill AI calls.
The boundary is the rule that **only requests originating from the
desktop's privileged renderer at a `/desktop/*` path, signed with
the per-spawn Basic Auth token, may reach the daemon, and only the
main-owned provider transport may carry the daemon's provider HTTP outside
its sandbox. Electron main owns the exact loopback listener; ServicesSidecar
receives no listener, and the macOS/Linux sandbox grants it no generic
bind/connect authority. Windows does not yet satisfy that containment
clause; its current nonconformance is recorded below.**

**Package shape.** The perimeter and the host capability routes
(files, recents, workspaces, the secrets store) are owned by
[`packages/grida-daemon`](packages/grida-daemon) (`@grida/daemon` —
`DaemonServer`, `http/auth.ts`, `http/origin.ts`, `http/server.ts`).
The media/provider HTTP adapters are mounted behind that perimeter through
the typed `DaemonTenant` seam and ship in
[`packages/grida-ai-host`](packages/grida-ai-host). Its separate
`@grida/ai-host/media-server` entry starts the media routes, BYOK configuration
and scoped GG custody; the package contains no chat runtime, chat SQLite state,
skills or ACP. On macOS/Linux, provider access lazily opens only the shared
credential owner's SQLite exclusion lock (GRIDA-SEC-014). Windows retains the
host-local credential backend described in that entry. Chat enforcement
belongs to the Rust host and native process contracts.

Desktop selects the composition before importing the server. A media-only
launch does not construct a command executor or enable native ChatGPT OAuth. It retains the same main-owned
listener, authenticated perimeter, provider transport and media root. The
choice is explicit host configuration, never an automatic fallback after
agent initialization fails. No second daemon or credential store is created:
the daemon-owned OAuth `AuthStore` remains separate from the shared provider
TOML owner, with one memory-only GG session and one catalogue per composition.
The first provider access retires legacy API entries through GRIDA-SEC-014;
subsequent reads never use that retired source.

The [supervisor](desktop/src/main/services-sidecar-supervisor.ts) loads its
native sandbox before spawning the child. On macOS and Linux an unavailable
sandbox refuses the launch; Windows keeps its explicitly unconfined non-agent
services.

Shared image, video, audio and 3D operations and provider HTTP belong to
[`@grida/ai`](packages/grida-ai/README.md). The tenant supplies narrow key/token
readers and the same host-authorized transport; host adapters retain request admission,
workspace reads, media persistence, and optional chat lifecycle. The SDK does not mount
a route or create a daemon. Extracting an operation grants no additional network
or filesystem authority.

The retained image route can delegate an eligible operation over private
stdio. [Desktop Main](desktop/src/main/fx-byok-image.ts) checks the
options and selected key, then verifies the canonical model and exact
provider binding against its current Models V2 snapshot at dispatch.
For an existing operation, [receipt recovery](desktop/src/main/fx-image-call.ts)
checks the original request and funding authority offline before any new
catalogue lookup. A recovery request cannot start a new operation.
Main uses the staged FX engine for planning and recovery and sends the approved
provider request through its authorized Chromium transport. The FX process receives
no provider key. Main protects the run directory from the sidecar and
restricted agent commands. The sidecar keeps custody of Tools Recents and
falls back only when Main declines before dispatch.

Main resolves chat image funding through the [private image capability](desktop/src/main/native-image-routes.ts).
The native worker receives a chat-scoped opaque binding. Main verifies the
captured image key after reference approval and produces the sidecar witness.
Restoring a call requires its original binding and operation identity.
For a subscription edit, Main matches the native source receipt, exact PNG
digest, and active invocation before transfer and again at dispatch. FX's
private one-step edit waits for durable acceptance and the authorized file call
key before it can use the shared one-image turn allowance. Recovery uses that
accepted operation and verified output. It can run with subscription sending
disabled or after sign-out.
The [hosted media executor](desktop/src/main/fx-chat-media.ts) records the FX
request before it starts. Recovery uses that chat, binding and invocation and
only reattaches the original funding. [Main's adapters](desktop/src/main/fx-chat-provider.ts)
use credential admission for provider requests and fixed OpenRouter job
endpoints for collection. The FX process receives the adapter and opaque
funding identifier with its own HTTP disabled. A funded command gets one connected
socket through the [Desktop handoff](desktop/src/main/native-fx-command-host.ts)
and [native worker](crates/grida-agent/src/fx_command.rs). The helper checks the
worker PID and the worker verifies the command nonce before passing the socket
through the sandbox. [Command receipts](desktop/src/main/fx-chat-command.ts)
bind spend, verified files and the read-only workflow viewer to the original
chat and invocation. Plan and offline commands receive no broker.

**Vulnerable scenario (prevented).** A stored XSS lands on a marketing
page or blog post served from `grida.co`. The user has the desktop app
open. Without the boundary, the XSS calls
`fetch('http://127.0.0.1:<port>/secrets/get?key=byok.openrouter')` and
ships the key to an attacker-controlled host; or
`fetch('http://127.0.0.1:<port>/files/read?docId=…')` and exfiltrates
the user's design files. A parallel local-machine attack: an
unprivileged malware process scans `127.0.0.1:49152-65535`, finds
the daemon, and hits its endpoints (a non-browser client doesn't honor
`Origin` checks). Both attacks defeat the "secrets in keychain"
intuition because the local network is a trust shortcut.

**Why it's specifically risky here.** The desktop V1 renderer URL-loads
`https://grida.co/desktop/...` (a literal path, distinct from the
universal-routing `/_/...` system).
That puts the privileged preload bridge on the same Chromium origin
as every other grida.co page. Without per-path preload scoping and
per-request agent-server auth, "XSS on grida.co" becomes "RCE-equivalent in
the desktop app" (the same failure class as the Discord 2021 Sketchfab
embed → context-isolation-disabled → RCE chain). Industry precedent
(Figma's `FigmaAgent` allowlisting only figma.com + Local Network
Access permission) confirms the threat is real and the mitigation
shape is standard.

**How the code prevents it.** Composed of mutually reinforcing controls; any
single control is insufficient.

1. **Path-scoped preload** — the bridge in
   [desktop/src/preload.ts](desktop/src/preload.ts) installs
   `window.grida` only when `location.pathname` is `/desktop` or starts
   with `/desktop/` at preload-run time. The preload fails closed when
   the current document is not a desktop route.
   Electron preload is the sole bridge installer. Desktop renderer code
   reads the bridge through its typed client.
   A fresh document load that doesn't match the prefix gets no bridge,
   so XSS on `/blog/foo` cannot see it. SPA navigation within an
   already-loaded document is constrained by preload's history guard and
   the `will-navigate` / `did-navigate-in-page` allowlist in
   `desktop/src/window.ts` — `contextBridge.exposeInMainWorld` has no
   revocation API, so the navigation guards defend the post-mount surface.
   Path eligibility is not capability admission by itself:
   `desktop/src/main/desktop-entry-window.ts` resolves an exact sender window
   to its current native role only while that role is stable, and
   `desktop/src/main/ipc-admission.ts` applies a closed role + pathname +
   channel policy inside the common guarded-IPC wrapper. Main rejects auth and
   onboarding paths even before a navigation observer runs; sign-in receives
   only browser launch + read-only title-bar state. Onboarding receives
   ChatGPT controls, completion, and two purpose-scoped main-owned workspace
   operations (read the default or choose/register one folder). On Apple
   silicon, Welcome also lets the user choose a detected agent. It never
   receives the daemon connection tuple or a generic filesystem dialog. A
   transitioning, stale, foreign, or post-sign-out auxiliary renderer resolves
   to no role and receives no IPC capability.

2. **CSP-strict `/desktop/*` routes** — [`editor/proxy.ts`](editor/proxy.ts)
   sets a per-request nonce-based CSP on every `/desktop/*` response,
   following the canonical Next.js pattern (nonce + `'strict-dynamic'`).
   Concretely:
   `default-src 'self'; script-src 'self' 'nonce-<random>' 'strict-dynamic'
'wasm-unsafe-eval'; connect-src 'self' http://127.0.0.1:*
http://localhost:*`. The nonce is generated in the proxy, exposed
   to SSR via the `x-nonce` request header, and Next.js attaches it
   to its own framework scripts automatically. No third-party
   analytics, Sentry, or marketing scripts run on these routes —
   eliminates the "Sentry input masking is fragile" exfil for BYOK
   keys. We chose nonce + `'strict-dynamic'` over `'unsafe-inline'`
   because `/desktop/*` was already dynamic-rendered (bridge gate is
   client-only) — the dynamic-rendering cost most Next.js teams pay
   for nonce CSP is a cost we already pay, so this control stays
   load-bearing at zero additional maintenance.

   **For maintainers:** if you add inline scripts to a `/desktop/*`
   layout or page, they must carry the nonce. Read it via
   `(await headers()).get("x-nonce")` and pass it to whatever you're
   rendering (e.g. `<ThemeProvider nonce={nonce}>` for `next-themes`,
   `<Script nonce={nonce}>` for `next/script`). Next.js handles
   framework scripts and `<Script>` components automatically when the
   `Content-Security-Policy` header is present on the request. Inline
   `<script>` tags written by hand are your responsibility.

3. **Per-request Basic Auth** — the daemon rejects any request without
   `Authorization: Basic <base64("agent:<password>")>`. Password is a
   random 256-bit value generated per sidecar spawn. Electron main sends it in
   the private, versioned stdin bootstrap frame and serves it to preload only
   through guarded IPC; it is never placed on argv, env, disk, or
   `window.grida`.

   Electron main owns the exact `127.0.0.1:<ephemeral>` listener. Each
   loopback connection is accepted paused and transferred as an
   already-connected socket over the per-spawn Node IPC descriptor.
   ServicesSidecar starts `DaemonServer` without a listener and can serve only
   that transferred connection: it receives no listener, destination field,
   bind operation, or connect operation. The descriptor is therefore a socket
   capability channel, not a second daemon protocol. This keeps
   socket creation denied in the sidecar's native profile and preserves
   the main-owned loopback port across Bubblewrap's private Linux network
   namespace.

   **Authenticated liveness and header-only credential.** Liveness probing
   is the **authenticated** `/handshake`; there is deliberately no
   unauthenticated health route for local malware to port-scan against.
   The `Authorization: Basic` header is the only credential carriage:
   `@grida/daemon`'s `http/auth.ts` never reads a credential from the query
   string, and the `DaemonTenant` seam offers no way for a tenant to declare
   one. A credential in a URL can land in logs and history, so adding a
   query carriage for any route is a change to this contract.

4. **Defense-in-depth `Referer` check** — the daemon rejects any request
   whose `Referer` path is not under the host-declared desktop route root. Catches a same-origin
   XSS that somehow bypasses preload scoping (e.g. a future SPA-nav
   race condition).

5. **`secrets.get` does not exist** — the bridge surface in
   [desktop/src/preload.ts](desktop/src/preload.ts) exposes only
   `secrets.has/set/delete`. The media tenant reads keys internally when calling
   the BYOK provider; key material never returns to renderer. Closes
   the exfil path even if all preceding controls were bypassed.

6. **Host-routed provider HTTP** — `@grida/ai-host` composes `@grida/ai`'s two explicit,
   construction-time HTTP operations: authenticated provider requests and
   credential-free provider-asset downloads. Desktop implements them over the
   sidecar's inherited stdin/stdout using a strict length-prefixed protocol;
   stdout is protocol-only and stderr is logs. Desktop's sidecar requires both
   operations before it selects any daemon composition. Electron main
   executes requests through a dedicated, non-persistent Chromium `Session`
   in system-proxy mode.
   It revalidates the host-issued grant, method, exact/suffix origin, headers,
   body bounds, and every redirect; response bytes move only against explicit
   credit and aborts propagate both ways. The download lane contains only
   enumerated provider-owned namespaces — there is no arbitrary public-URL
   grant.
   There is no renderer broker method, loopback proxy, socket path, or
   environment credential. The ChatGPT-subscription grant registered by
   GRIDA-SEC-008 holds only exact `auth.openai.com` token and `chatgpt.com`
   Responses and authenticated subscription models destinations. It is a Main-only grant: Main dispatches it for its
   native subscription host, it is never published to the sidecar, and it is
   never eligible for the asset lane.
   A separate Main-only grant authorizes experimental subscription image
   generation and editing at two exact first-party endpoints. It has no
   generic request channel and cannot authorize a download.
   Voice uses Main-only grants for the exact GPT-Transcribe file endpoint on
   each supported provider. Main decrypts the single saved Voice key and sends
   it only to its selected provider. The renderer submits bounded audio and
   receives text or a typed failure. The bridge scopes transcription to admitted
   composer frames and key changes to the admitted Settings frame.
   When this transport is enabled, the outer native
   policy omits BYOK/GG destinations, so missing provider wiring cannot fall
   back to direct sidecar egress. Electron main transiently observes provider
   request headers and bodies while transporting them, but never persists,
   returns, or logs credentials or bodies; credential ownership and injection
   remain in the sidecar's provider layer.

   Desktop Main publishes the public Models V2 cache with verified release
   hashes and atomic replacement. The [retained service policy](desktop/src/main/sidecar-sandbox-policy.ts)
   gives the sidecar read access to that cache and denies writes on confined
   platforms. File APIs keep the catalogue root outside workspace admission.
   [Visual model resolution](packages/grida-ai/src/catalogue/visual-models.ts)
   validates provider selectors before building adapter requests. The
   Settings and picker view contains compatible model facts and operations.
   Credential presence and the exact launch binding are still checked at
   generation time.

   Anonymous GG discovery has a separate, narrow permission: credential-free
   `GET` requests to exactly `https://gateway.grida.ai/v1/models`,
   `/v1/endpoints` and `/schemas/operations.json`, with no query or body and only
   `Accept`, `Accept-Encoding` and `User-Agent` headers. It grants no inference
   endpoint, alternate port, subdomain or download authority. The
   [network policy](desktop/src/provider-network-policy.ts) and
   [tests](desktop/src/provider-network-policy.test.ts) enforce that permission;
   the [discovery reader](packages/grida-ai/src/gg-discovery.ts) bounds metadata
   bytes, deadlines and cache age. Public metadata never carries a scoped token
   or authorizes spending. Signed-in execution continues through the configured
   Grida API origin; its JWT never goes to public GG discovery or asset hosts.

   Chromium supplies the operating system's effective proxy/PAC, VPN, DNS, and
   platform-trust behavior. Cached or integrated proxy authentication remains
   eligible; Desktop does not collect proxy usernames/passwords, so an
   interactive proxy challenge fails closed with a specific diagnostic. This
   is route compatibility, not a censorship-circumvention tunnel: no route is
   created when Chromium and the operating system have none.

**Endpoint providers (local LLMs).** The
[media composition](packages/grida-ai-host/src/media-server.ts) serves
`/providers/endpoints/*` — CRUD over user-configured OpenAI-compatible
endpoints (Ollama preset, self-hosted gateways), persisted at
`${userData}/endpoints.json` — only when the host opts in with
`endpoint_settings`. The routes use the media tenant's provider transport,
store, and credential allowlist; they grant no local CLI discovery. The split
that keeps the secrets
discipline intact: an endpoint **config** (base URL + registered model list) is
plain readable config the renderer may list back, while an endpoint's
optional **API key** rides the `/secrets/*` surface under the endpoint's
id (the secrets-route allowlist admits configured endpoint ids) and is
never readable. The config validator
(`packages/grida-ai-host/src/protocol/endpoints.ts`) pins the shape —
http(s) URL with no URL userinfo, bounded sizes, unknown fields dropped — so a
config write cannot smuggle credentials or blobs into the readable store.
`base_url` is user-owned egress by design, but renderer configuration is not
network authority: Desktop routes set/delete/probe through guarded main IPC
from the exact Settings main frame. Explicit Connect/Save is consent for the
displayed endpoint; no additional native dialog is required. Main saves a
separate owner-only receipt at `${desktopUserData}/provider-authority/consent.json`,
bound to the endpoint ID and full canonical base URL. The entire receipt
directory is denied to the retained sidecar and excluded from file/workspace
admission; native commands already exclude the browser profile. The
sidecar-writable `endpoints.json` file cannot mint or change this authority.
This policy trusts the first-party Settings renderer to invoke Save only for
an explicit Connect/Save action. IPC admission proves the contained Settings
frame and current authenticated role; it does not prove a physical user gesture
or protect against a compromised trusted Settings renderer invoking Save.
Receipt reads are bounded and reject symlinks, hard links, unsafe ownership or
permissions, malformed documents and unknown versions. Windows retains the
existing inherited browser-directory ACL contract, without a POSIX privacy claim. Only `localhost`, subdomains
of `.localhost`, and IP literals are currently eligible, always as exact
origins. Remote hostnames — including `.local` names — remain withheld because
the current Chromium connector cannot atomically bind proxy/PAC selection and
DNS resolution to one authorization decision. Existing configured endpoints
restore without dialogs only when the current config matches Main's receipt
and the route remains eligible. Missing consent, an externally changed URL,
or a malformed receipt stays unavailable until explicit Connect/Save. Before
every service bootstrap, Main suspends custom grants, then restores matching
config/receipt bindings before exposing readiness. Unchanged bindings retain
their IDs across sidecar crashes so live native chats keep their captured
network; a fresh Main process mints fresh capability IDs. Changed or removed
bindings are discarded. Changing or deleting an endpoint revokes its old live
and durable authorization before replacing/removing config. Grant publication
and revocation still await the sidecar ACK; failure retires that generation.
Per-ID queues cover Save, Delete, discovery metadata and restore, with
generation and Settings-frame rechecks after asynchronous work. A late probe
or refresh cannot recreate deleted config. The optional
`endpoint_authorization` read and `update_endpoint_models` operation consume
existing authorization only. Metadata merges detection-owned fields into
current models and preserves human overrides, defaults and other settings.
Probes require the same exact saved consent and never mint temporary grants. The routes sit
behind the same CORS/Referer/Basic-Auth stack as everything else. The
`/providers/endpoints/probe` route makes the host GET a
user-supplied URL's model listing (the renderer's grida.co origin cannot
reach a local Ollama itself) — the same egress a configured run already
performs; responses are parsed and reduced to
`{id, tool_call, contextWindow}` rows with bounded reads (timeout + size
cap), never proxied raw. The host transport permits an eligible local endpoint
only through that explicit exact-origin grant; it does not turn endpoint
config into a generic proxy.

**External agents.** The TypeScript daemon contains no chat execution, model
resolver, or external-agent subprocess activation; its tenant serves media
operations and provider settings only. Native Local agent execution uses its
own reviewed profile and process confinement described below.

**Electron-side hardening (mandatory; see the
[Electron security checklist](https://www.electronjs.org/docs/latest/tutorial/security)).**
`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`,
`webSecurity: true`, `allowRunningInsecureContent: false`; release builds
load `https://grida.co` while dev loads `http://localhost:3000`;
`will-navigate` blocks navigation off `EDITOR_BASE_URL`;
`setWindowOpenHandler` denies and routes external links through
`shell.openExternal` after validation; `will-attach-webview` rejects every
guest except a one-use, exact-document browser mount admitted under
GRIDA-SEC-016; guest preferences and session selection are forced by Main;
every main-process IPC handler validates `event.senderFrame.url`.

**Saved chat coordination.** The private native connection binds the caller,
its turn, operation and admitted directories. The destination owner checks
the canonical workspace, chat identity, state and captured settings. Reading
or waiting creates no target work. Replies carry typed origin. Neither
retrieved text nor an incoming delivery can authorize another delivery or
supply a human approval. Each delivery requires a direct human instruction
present in the model request that proposed it. A later correction cannot
authorize an earlier proposal. A text correction supplied directly or
transferred from the human queue keeps its origin in automatic review.
Where the order of composition is unknown, an earlier queued “yes” cannot
be attached to a later assistant explanation.

While a receiving Act turn is suspended on a human approval, only that
turn may consume a reserved peer correction. Acceptance leaves the
displayed decision and its control revisions unchanged. Only the human
answer resolves the wait. The tool results and peer inputs publish together
in the receiving journal. Stop before publication leaves the receipt
without a queued request or a new source of authority.

After a human decline, a new operation proposing the same delivery in that
turn still requires a person. Adding or omitting a remote owner pin cannot
clear the refusal. The supervisor checks the actual owner independently.
The sending turn's captured mode determines whether the person or the
scoped reviewer decides that exact action, or Full access skips review. Earlier
manual-only turns retain their original decisions. A temporary side can send only
to its recorded immediate parent. Its title can contain private prompt
text, so the receiver rejects a temporary delivery with a title. Main
resolves source links from the current workspace registry and rechecks
the destination on explicit open. Main withholds both the delivery and its
decision token from renderers unable to display the complete action.

The [store format](crates/agent-kit-store-sqlite/src/schema.rs) prevents
an older writer from reopening an upgraded store and interpreting a
pending delivery as a human prompt. The read-only catalog still accepts
the previous layout without changing it.

The optional [local CLI](desktop/docs/agent-authority.md#local-chat-client)
is a separate Main-owned Unix socket. It is off by default. Enabling it
trusts unconfined processes running as the same local user, including a
command running with Full access, to list chats, query status, start a
chat and submit human input. A confined command has no access to this
private profile. The CLI cannot provide peer provenance, a provider grant,
approval or a transcript query. It exposes neither the daemon protocol
nor the native supervisor route to the renderer.
The private catalog can confirm a human submission after restart within
the same registered workspace. It rejects peer origin and selection
overrides. Receipt lookup grants no execution authority.

**Scoped automatic approval.** A trusted workspace launcher can enable one-action
requests and the per-chat automatic reviewer. The host records each requested
effect, captured authority and exact operation. It validates the retained answer,
file identity or prepared command, current controls and authority before dispatch.
The [review evidence projection](crates/grida-agent/src/host/approval_review/evidence.rs)
uses the preceding assistant message for context. It checks publication order
and the conversation known at submission. The proposing inference identifies
the exact accepted human request and attributed answers. The
[review context](crates/grida-agent-master/src/approval_review/context.rs)
references those contributions in ordered conversation evidence and encodes
each contribution once. It fits the complete action, scope and required
evidence, including the retained set of human refusals, before optional
context under the encoded byte limit. A rejected input in a completed turn
breaks reply pairing without contributing text. Unknown user records and
unresolved checks cannot be skipped. Structured questions associate an
answer with its question and keep assistant text distinct from the person's
answer. A manual approval requires a decision bound to its pending request.
The proposing agent's justification is untrusted display text. Desktop and
the terminal show it before the typed action and effective scope, which must
be inspectable before an affirmative decision. Both clients escape terminal
controls and invisible direction controls for display. A human handoff
displays its own status. The host binds the decision to the retained action,
scope and current revisions independently of the text shown in the prompt.
[Reconsideration](crates/grida-agent/src/host/reconsideration.rs)
requires an exact denial the client can display without masking or truncation.
Settings writes stay with the person. A scoped assessment that denies, times out
or exhausts its technical retries blocks the action. A separate, actionable
human request handles evidence that the reviewer cannot represent. For command
assessments with an existing shell read grant, the host can run a bounded,
offline command under the turn’s filesystem read ceiling. This can include
ordinary files outside the workspace. Protected and revoked locations remain
inaccessible. Private scratch is its only write scope. The reviewer has no
foreground terminal handles or escalation route. An eligible file-only profile
uses the protected, descriptor-relative primary-workspace reader instead.

The captured model provider receives bounded observations. Compatible later
reviews in that chat receive retained observations as quoted, untrusted text.
A checkpoint cannot inject a tool call or grant authority. Raw results stay
out of public projections and foreground model context. Replacing the
active history view or changing the reviewer’s effective settings retires the
reusable context. Checkpoint reuse also requires a compatible review context
format. A pending older review keeps its original action binding. Before
opening a private session in the current format, the host checks its
disposition. An undispatched review, an allow without a committed approval
or a provider context limit can hand off the exact action. A retained denial,
other technical failure or incomplete dispatch blocks execution. The
[approval owner](crates/grida-agent/src/host/permissions.rs) enforces that
block when recovery leaves the wait suspended. Completed receipts keep
their original binding. The host checks the current action, controls and
grants before resolving its wait. A scoped external read uses a verified
descriptor and checks the file version before disclosing its bytes.
Ordinary Act commands in a managed profile receive a host-owned, authenticated
CONNECT proxy. Launching the command grants no destination.
The sandbox permits only the bound IPv4 loopback proxy endpoint on macOS
and a private loopback ingress backed by a protected Unix socket on Linux.
The host records and checks each exact DNS host and port before resolving or
dialing a verified public address. A decision applies to one command process,
including all connections it makes to that destination. Cancelling or ending
the process revokes the credential and closes the tunnels. Pending decisions
from a previous execution owner are withdrawn on resumption. Sensitive
transfers require authority for the data and destination.
Electron Main retains scoped approval objects and issues opaque frame-local tokens.

**Reviewed command retry.** A trusted launcher can opt in with
`allowCommandEscalation` or `--allow-reviewed-command-retry`. The native host
captures the prepared shell, working directory, filesystem and network scope.
The sandbox enforces the filesystem read ceiling, mandatory host exclusions
and agent metadata restrictions. On macOS, one reviewed TCP listener can use
its captured port. The command chooses its bind address. Outbound TCP is limited to loopback on
the same port so the process can check readiness. The automatic reviewer checks
a local preview's loopback bind. Desktop binds the exact reported effect to its
one-use approval token. The originating chat owns the closed-stdin process and
the supervisor can stop it. Later commands use their own captured authority.
Plan and worker restrictions still apply.

**Explicit Full access.** A trusted launch can separately opt into
Full access, and Desktop Main requires an in-app confirmation for the exact
chat before selecting it. In a workspace the review is tied to the current
attachment. On Home, Main validates the registered destination and binds a
short-lived review to the current Welcome frame and one reserved new chat.
Same-document Welcome navigation can change its display preset while retaining
the review. Other navigation and frame teardown revoke it.
Confirmation marks the reservation approved. Starting the chat consumes that
approval once and applies Full access. Home receives the session identity
without an attachment or a send capability. The private,
negotiated permission-mode operation is not a model tool. The host records the
per-chat selection at a serialized admission boundary. Running turns, queued
inputs and worker assignments keep their captured posture. New chats start
restricted. Only a turn with captured Full access can drive a process launched in that
mode. The supervisor can still list and stop the chat's processes.

Full access deliberately removes model-command filesystem, network and IPC
confinement. Same-user code can read or modify local credentials, Grida state,
installed files and other same-user processes wherever OS permissions allow.
Private file modes and cleared environments do not isolate these resources
from that code. The command-level exclusions in GRIDA-SEC-004 and
GRIDA-SEC-014 protect confined executions, including approved escalation.
The renderer bridge, retained-sidecar sandbox and purpose-bound provider
transport keep their own boundaries. Full access adds no OS privilege
elevation or automatic credential injection and does not require automatic
approval review.

The native helper provides process ownership, input/output bounds, terminal
interaction, deadlines and best-effort cleanup for unconfined launches. Its
evidence identifies the unconfined backend and cannot claim filesystem,
destination, hostile-process isolation or Linux PID-namespace termination.
Detached descendants may survive. Restricted setup failure still refuses the
launch and never selects this path. Host-owned reviewed checks retain their
confined execution scope.

**Native command adapter (restricted profile).** A host can construct the adapter for one
authorized execution scope after probing the installed native sandbox. A model
command runs as `<shell> -c <cmd>` in the user's named POSIX shell: the
captured environment's `SHELL` only when it is an absolute path to an
executable `sh`, `bash`, `zsh` or `dash`, otherwise `/bin/sh`. The call
supplies the command line, an optional working directory and a terminal
choice. The host owns the process environment and stdin. A separately
granted file can supply bounded stdin to a finite read-only command through
[`input_file`](crates/grida-agent/src/permissions/command_input.rs). The
host checks the file grant and prepares the command under the primary
workspace scope. A command still running when its wait ends is kept by its
chat in the host's process store. Turn end, cancellation, pause and approval
waits leave it running; it ends when the model or a person stops it, it is
evicted for a newer process (64 per chat),
its chat is deleted, or the host shuts down. Kept processes run under a
24-hour scope. A changed composer permission choice applies to later inputs.
Processes keep their launch posture. Within a compatible turn, the launch
approval covers terminal input. A policy that must review every command
should refuse interactive terminals. The host reports unverified cleanup at
shutdown and lets the queue proceed. Filesystem grants, network scope, private
temporary storage, and the termination guarantee come from the host and
native sandbox.
A host profile can let programs read and execute anywhere except its protected
paths (disk read) and start from the host's environment minus Grida's own
`GRIDA_*` variables and the provider credential variable the host was launched
with. The host's state, the profile file, and private credential and
configuration paths stay read-and-write protected. Grida homes stay protected
from command writes, including under a writable parent. With disk read,
their ordinary files remain readable. Under the default file scope,
version-control and agent metadata (`.git`, `.agents`, `.grida`, `.codex`,
`.aws`) directly under a writable root stay
read-only once it exists when the command starts; agent configuration
(`.grida`, `.codex`) is protected even before it exists. On Linux the sandbox
holds an empty, read-only placeholder directory at such a missing path for the
command and removes it after a verified end, since bubblewrap can only carve
out a path that exists. A command can therefore initialize a new repository,
and the next command cannot change it.
A command that may write the project may also write the shared `/tmp`, as the
policy's workspace-write level allows; the host's stores never live there,
and a profile allowing such commands is refused unless its private temporary
parent lies outside `/tmp` (Desktop keeps it in `/var/tmp` on Linux).
A protected path inside a granted location is carved out of it; one
that contains a location granting what it denies still refuses the scope. Platform services
toolchains need (system information, the user database, the per-user cache
and temporary directory lookup, logging, certificate trust, semaphores,
pseudo-terminals, and resolving top-level links such as `/tmp`) are allowed;
they grant no file contents or network access. The
[permission policy](docs/wg/ai/agent/permissions.md) owns these defaults.

Restricted native text writes and edits run in the trusted host, not the sandbox, so they
enforce the same boundary themselves. A write needs a current write grant,
bound only after the profile's write rule admitted that exact action. The path
is relative with normal components only; each folder is walked beneath the
pinned root with symlinks refused and the device checked against the root, and
the final folder is verified to still be inside the root. Missing folders are
created beneath it. Version-control and agent metadata names are refused as
the first component. Content goes to an exclusive temporary file in the same
folder and is renamed into place; an edit also confirms the file is unchanged
since it was read. Desktop grants the Default preset's write rule only for the
selected project folder and registers no additional folders. Its file
mutations stay inside the project, and a request cannot add a folder grant.
Desktop supplies programs its captured login-shell environment, minus app
variables.
Preparation refusals share one tool response regardless of path existence.

**Agent settings file.** The native configuration owner loads one user-wide
`$GRIDA_HOME/config.toml`, defaulting to `~/.grida/config.toml`. A person
can edit the file and use a trusted client's negotiated inspection and reload
operations. Settings can request file creation or a specific personalization
change through the native writer. The writer validates the source, checks for
concurrent edits, stages the complete document in a fixed private directory,
and publishes the result atomically under its lock.

Confined agent commands and file adapters protect the global config path,
including when the user selects a custom Grida home. macOS confinement
excludes the names used by earlier writers, including new files under those
names. On Linux, a profile with broad reads holds a shared lock against those
writers and excludes copies already on disk. The home stays read-denied if
the lock or inventory is unavailable. The current writer shares that lock
and serializes publication inside its private staging directory. Full access
has its explicit unconfined filesystem semantics. Earlier accepted inputs retain
their captured settings. A retained workspace-file request does not confer
authority over the global file.

The adapter retains supervision after the runtime cancels an invocation. The
host's cleanup barrier reports pending or unverified command identities before
the host releases resources that depend on cleanup. Same-process reconciliation
matches the invocation and attempt against retained evidence. A missing match
leaves the result uncertain.

The retained sidecar starts no chat runtime and receives no command executor.
Native command execution belongs to the Rust host and its scoped sandbox
helper. The captured permission profile constrains the exact working directory,
grants, protected paths, temporary scope, deadline and cancellation. The master
keeps action admission, suspension and final accounting separate from the
provider transport. See the [native command owner](crates/grida-agent/src/command.rs)
and [native sandbox](crates/agent-kit-sandbox/src/lib.rs).

The Apple Silicon command profile permits the Apple GPU user client and
the Metal shader compiler service by exact name. The captured scope governs
file and network access.

The TypeScript command execution and its SRT worker were removed. Retained
file/media services use a separate native Seatbelt or bubblewrap/seccomp
launch; they receive no model command executor.

The current macOS retained-service profile permits metadata only on exact
protected roots and their ancestors, so registry admission can revalidate their
canonical identities. Protected contents, directory listings, extended
attributes and other descendant metadata remain denied. Actual native tests
exercise fresh managed-workspace creation alongside protected-root rejection.

- **Process sessions (native confinement).** A
  [native process session](crates/agent-kit-sandbox/src/native/session.rs)
  runs a prepared command under the same scope without the finite wall-clock
  limit; the scope deadline, cancellation, a stop request and dropping its
  handle still end it. The [trusted helper](crates/agent-kit-sandbox/src/helper.rs)
  uses the owner's end of its private status channel as a control channel for
  interrupt and stop. End of stream or any unknown byte ends everything the
  helper launched: on macOS the payload (a terminal payload's own group), the
  rest of the payload's session and then the launcher group; on Linux the helper's exit as the PID namespace's
  first process. A session or finite command therefore does not outlive an
  owner that disappears. Interrupts reach the payload only through the helper.
  A terminal session allocates its pseudo-terminal inside the sandbox through
  the existing Seatbelt pseudo-terminal allowance or bubblewrap's private
  `/dev`; sessions add no profile or syscall-filter rule. On macOS a terminal
  payload leads a session outside the launcher group. The helper signals it
  only while it is unreaped, then ends every remaining process of the
  payload's session, including job-control groups, and confirms that in its
  report only when none remains; otherwise the cleanup evidence is
  unverified. On macOS, a descendant that starts a session of its own can
  outlive a stop; Linux keeps the PID-namespace guarantee. [Native sandbox tests](crates/agent-kit-sandbox/tests/native.rs)
  cover retained output, terminal input, interrupts, stop with background
  descendants, the scope deadline, handle drop and owner loss.
- **Network (retained service, native confinement).** On macOS and Linux the
  retained file/media sidecar runs under native Seatbelt or bubblewrap/seccomp
  confinement with no direct network: its profile has an empty domain
  allowlist and denylist, and local binding is off. Construction refuses any
  other network posture (`retained_service_direct_network_forbidden`), and on
  Linux the syscall filter also denies new sockets. The daemon remains
  reachable because Electron main owns the exact-`127.0.0.1` loopback listener
  and transfers only accepted connected sockets, and provider HTTP for media
  and subscription work flows through main's provider transport over inherited
  channels. The retained process therefore has no network owner of its own.
  Windows retained services run without kernel confinement and receive no
  model command executor.

**Human terminal (deliberate contrast to the agent shell).** The
workbench's Terminal pane (`bridge.terminal.*`) is a real, **unsandboxed**
login PTY — arbitrary code execution by design, accepted under the same
trust model as VSCode's integrated terminal: the human runs commands as
themselves, on their own machine, with their own privileges (no
escalation). It is deliberately NOT wrapped in an agent sandbox and
deliberately NOT part of the agent's tool surface. The agent's restricted
commands, including approved escalation, use the native sandbox. Explicit
Full access uses the supervised unconfined backend. No code path hands the
agent a handle to a human terminal. What makes the surface acceptable is that
only the legitimate desktop renderer can reach it: the four terminal IPC
channels are registered through the same sender-frame `guarded()` wrapper
as every other native capability (editor origin + `/desktop/*` path), the
preload exposes them only on desktop routes, and the PTY host
(`desktop/src/main/terminal-host.ts`) additionally (a) resolves the spawn
cwd from a workspace **id** through the sidecar registry — the renderer
never passes a raw path, (b) binds each terminal to the WebContents that
created it so one window cannot drive another window's shell, (c) caps
PTYs per window, and (d) kills every PTY on window close and app quit.
A contract test (`desktop/src/main/terminal-host.test.ts`) fails if a
terminal channel is ever registered outside `guarded()`.

**Hosted auth + hosted AI.** The desktop signs the webview into a
first-class Supabase cookie session via the system browser + PKCE +
`grida://auth/callback` deep link — that flow is its own boundary,
`GRIDA-SEC-005` below. The hosted "included" AI provider — **Grida
Gateway (GG)**, the `gg` provider, GRIDA-SEC-006 — amends the old
"sidecar holds no cloud credentials" invariant to its precise form:
**the sidecar may hold ONLY the purpose-scoped, short-lived AI token**
(memory-only, pushed by the renderer over `/auth/gg/set`, never
`auth.json`, never a refresh token) — the durable session stays in the
webview cookie jar. Files registered under this record for that work
(all marked `GRIDA-GG`):
`packages/grida-ai-host/src/providers/gg-session.ts`,
`packages/grida-ai/src/{gg-session,music-client}.ts`,
`src/http/routes/gg-auth.ts`, and the `gg` arms in
`src/providers/{resolve-image,resolve-video}.ts`. Electron main transports GG requests and can
transiently observe the scoped bearer header, but does not retain, persist,
return, or log it; steady-state token custody remains in the sidecar.
Entitlement enforcement stays server-side (the hosted endpoints gate + meter).

**Update channel.** Release builds must be signed/notarized by platform
policy. Security-sensitive runtime deps are reviewed as part of the
desktop release checklist; do not treat broad semver ranges as acceptable
for code running inside this boundary without an explicit review note.

**Workspace media streaming.** The desktop media viewer renders
workspace images/videos from a custom privileged scheme,
`grida-workspace://workspace/<workspaceId>/<relPath>`, instead of inlining
bytes as base64 (which capped the viewer at 1 MiB). This adds a new
renderer-reachable file-read **origin**, so it is recorded here. The trust
model keeps the boundary intact. On compatibility profiles, Main proxies the
request to the sidecar's streamed `GET /workspaces/file` route with private
Basic Auth and the original `Range` header. The sidecar applies its workspace
file containment checks. On the qualified packaged native profile, Main
captures the exact directory identity during trusted workspace open, confirms
it still matches a current workspace registration and admits one read-only
worker under Seatbelt. The worker validates the directory identity, protected
roots and descriptor containment. Missing or changed admission ends the
request before any compatibility proxy. The renderer builds the URL as a pure
string without credentials. The bundled CSP lists the workspace host in
`img-src`, `media-src` and `connect-src`. The protocol does not enable
`bypassCSP` or cross-origin page fetches. A constant
host (`workspace`) carries no data so standard-URL host canonicalization can't
corrupt the id; both ids live in the path.

**First-party library images (reference-first artwork).** The artwork-station
gather step (`design_search`) shows the user images from the Grida **Library**,
and the picked references are kept as URLs and rendered directly (never
downloaded). The desktop CSP allows the selected first-party Library origin in
`img-src` only. Supabase (`NEXT_PUBLIC_SUPABASE_URL`) remains the default;
`NEXT_PUBLIC_GRIDA_LIBRARY_STORAGE_PROVIDER=tigris` explicitly selects the
Tigris asset origin and retains the configured Supabase image origin for saved
references. This is distinct from the generated-media rule above: generation
provider CDNs (fal/openrouter/…) stay excluded — generated media is sidecar
bytes via `data:`/`blob:`/`grida-workspace:`. Origins come from the explicit
provider configuration. An unset Supabase origin is omitted, and malformed
values cannot widen the policy.
`proxy.test.ts` pins both the allow (library origin in `img-src` only) and the
deny (provider CDNs still excluded). The alternative — proxying library images
through `grida-workspace:` like generated media — was rejected: the library is
first-party public read-only storage, and the product keeps its pins as URLs.

**Public images in Desktop chat.** The Desktop image policy adds the exact
HTTPS hosts `images.unsplash.com` and `upload.wikimedia.org` to `img-src`.
The [shared policy](editor/lib/desktop/image-policy.ts) also supplies the
chat renderer's allowlist. Other external image references become an explicit
open action. The public hosts have image-only admission, and inline and
fullscreen chat images omit the referrer.

**FX showcase previews.** Desktop Home renders pinned posters and clips from
the public FX CDN. The Desktop CSP allows `https://fx-cdn.grida.co/showcase/`
for `img-src` and `media-src` only. The gallery requests these assets with
anonymous CORS.

For a legacy native workbench chat attachment, the [Library selection action](<editor/app/(library)/library/attachment.ts>)
requires an authenticated catalog UUID and reads its exact Supabase bucket
object with bounded size and time, without redirects. It checks the catalog
metadata and recorded digest when available. The renderer encodes only those
returned bytes as a bounded PNG and submits it through the existing native
image intake. The current picker sends catalog IDs. Desktop loads catalog
metadata through the fixed hosted service. The service derives bounded PNG
previews from the catalog source and delivers only the thumbnails through the
Library bridge. An authorized native tool can open a selected original through
the separate read operation. This selection grants no provider URL or
filesystem access.

**Video examples.** The authenticated Videos frame can request a list of
example IDs with display text, project sizes, film metadata and validated
media URLs, then select one listed ID. Main retains the
ZIP digests for that frame and obtains a new project path through a native
dialog. The renderer cannot supply a catalog, artifact URL, hash or path.
Main checks the destination against protected roots and binds the selected
parent directory identity to the install.

The helper resolves the thumbnail, preview and film against the catalog's
`assetBase`. It checks the declared type and content-addressed path for
each asset. Main accepts only the matching filename under
`https://examples.grida.co/assets/<sha256>/`. The renderer loads those
public assets with anonymous CORS. The CSP allows the CDN's `/assets/`
prefix only for images and media. Viewing a preview grants no installation
or filesystem access.

The fixed, one-shot Desktop registry helper receives one bounded request
over private stdin. It has no account or provider credentials. Navigation
or teardown closes the pipe to cancel the operation. Its only network
destinations are the public examples catalog on `grida.co` and ZIPs on
`examples.grida.co`. It pins validated public addresses, verifies TLS and
rejects redirects. The shared installer applies the verification, staging
and exclusive publication rules in GRIDA-SEC-013. After installation, Main
admits only the declared relative entrypoint or the new folder through the
existing video project opener. Only a ready viewer records a recent project.

**Auto-created projects (managed root).** The reference-first home lets a
newcomer start without choosing a folder: it posts to `POST /workspaces/create`,
which mints a new **empty** project directory (just the folder — no `.canvas`,
no manifest, no document of any kind). This adds a new renderer-reachable
**write** authority (previously the renderer could only register a folder the
user had already picked through the OS dialog), so it is recorded here. The
boundary holds by three rules, none of which trust the caller for a path: (a)
the managed root is **host-injected** — the supervisor passes
`--projects-root=<~/Documents/Grida Projects>` (`desktop/src/main/services-sidecar-supervisor.ts`),
never derived from the request; a host that wired no root refuses with a 400.
(b) The request's `name` is **slugified to a single filesystem segment**
(`WorkspaceRegistry.createProject` / `slugifyProjectName`): path separators,
`..`, NUL, and control chars cannot survive, so it can never be a path. (c) The
minted directory's realpath is **asserted strictly under the managed root** via
the shared `containsPath` (`path-contains.ts` — the same prefix+sep discipline
as the media store's containment asserts); an escape is removed and rejected. There is
**no `seed` field** anymore: the route body is `{ name? }` only, and the
registry writes nothing but the directory, so the earlier manifest-injection
surface is removed outright rather than field-constrained — whatever document
the workspace eventually holds is created by the AGENT through its own
already-bound (and separately-gated) fs write capability, not by this route.
The retained sidecar's structured `fs` writes remain inside its coarse native
profile. A created project becomes an in-process workspace root for structured
tools. Native model commands receive their exact permission scope through the
Rust host and sandbox helper, independently of these retained service roots.
`workspaces.create.test.ts` pins traversal-name containment,
that the created project is empty (an unexpected `seed` body is inert), and the
no-managed-root refusal.

The [private network host](desktop/src/main/provider-network-host.ts) establishes
bootstrap and control before provider-network initialization. Only an authorized
provider request starts the memory-only Chromium session; it still waits for
successful system-proxy configuration. Cancellation and shutdown settle pending
requests without dispatch. After that wait, the host rechecks the exact current
destination grant before Chromium receives the request. Initialization failure
has no direct-network fallback. [Boundary tests](desktop/src/main/provider-network-host.test.ts)
cover delayed/failed setup, revoked grants and late completion after shutdown.

The [account owner](desktop/src/main/account-session.ts) reports scoped Gateway
mint unavailability through a typed, credential-free failure. The
[chat IPC owner](desktop/src/main/native-chat-ipc.ts) exposes only its fixed
readiness state through one status channel; there is no separate availability
probe, and a launch that cannot start workspace chat reports it unavailable
rather than selecting another chat runtime. Executable, storage and other
startup failures remain distinct.
Listing model connections does not start the default provider. Explicit selection
still validates the configured binding and the current frame/workspace before
activation; it does not authorize a funding fallback or infer permission to use
a different credential. Renderer recovery preserves the selected profile's
history boundary. Development worker/helper resources live outside Forge's
build-cleanup directory and retain the same fixed-path and binary validation.

**Retained tool-image observation.** The negotiated private-stdio tool-image
reader exposes only the captured prepared PNG of an exact successful tool
result. Session, turn, call, result-content index and retained media identity
are checked against the owning turn before and after the integrity-checked
storage read. It accepts no source path and cannot execute a tool or inference.
Missing retained bytes are unavailable; they are never reconstructed from a
changed source file. Reads are limited to the prepared-image byte budget and
canonical bounded chunks.

Desktop Main exchanges that metadata for a purpose-specific opaque token bound
to the exact worker/session/result. Guarded IPC validates the current sender's
attachment before and after reading, bounds concurrent reads and bytes, and
validates the echoed chunk identity and raster framing. Tool-image tokens are
not user-attachment or crop capabilities. The renderer receives only captured
pixels through this reader, with no additional filesystem or model grant.

Generated-media previews use a separate token for a successful generation
receipt. Main pins the destination to the chat before publishing the result.
For a named FX artifact it reads a bounded regular file, verifies its type,
byte count, and SHA-256 against the original request, and commits one file
using the [chat output store](desktop/src/main/native-chat-outputs.ts). The command sandbox
grants a read-only view of the owning chat's output directory and masks the
shared parent. Command approval captures the directory before its first image
can change the scope. Permanent deletion pins the original output location
and its directory identity in private state until cleanup is confirmed.
Preview reads check the receipt against the attached chat before and after
reading, and send only the bytes and media type.
The Tools window owns the media library's general listing, reads, and Finder
actions.

**Files bound by this id.** Run `grep -rn GRIDA-SEC-004 .` to enumerate.

- The [packager](desktop/scripts/package-with-native-agent.mjs) selects the
  [Apple silicon target](desktop/src/main/native-chat-launch.mjs) for local
  agents. [Forge](desktop/forge.config.ts) rejects a mismatched target or
  development override. The [resource builder](desktop/scripts/bundled-local-agents.mjs)
  stages [pinned adapters and notices](desktop/scripts/build-acp-adapters.mjs)
  and the narrow pop-out preload before signing. The [package check](desktop/scripts/verify-packaged-bundle.mjs)
  verifies these files and both entry points. The installed app reads only
  its own [Resources directory](desktop/src/main/acp-resources.ts) for those
  files. Agent executables and their credentials stay outside the installer.
  The [development launcher](desktop/scripts/start-dev.mjs) uses [separate
  staging](desktop/scripts/dev-acp.mjs) before calling the [Forge runner](desktop/scripts/forge-cli.mjs).
- The [Home entry](desktop/scripts/home/main.ts) adds a
  [preload](desktop/scripts/home/preload.ts) to the regular app on supported Macs.
  [Main](desktop/scripts/home/desktop-agents.ts) uses the
  [host contract](desktop/src/main/desktop-local-agents.ts) for window admission
  and session teardown. It checks the active account,
  admitted window, live frame, bundled route, registered folder and directory
  identity. Home can stage one [validated request](desktop/scripts/home/chat-request.ts)
  for its next matching workspace. The URL contains no prompt or settings.
  Full access requires confirmation of the selected agent’s advertised mode.
  Home and the workspace share the [mode checks](editor/lib/agent-chat/acp-contract.ts).
  Main blocks chat changes until the new chat takes the request. The workspace
  verifies the final live choices, including the mode and its description,
  before sending. A reload cannot
  replay that request. [Request tests](desktop/scripts/home/chat-request.test.ts)
  cover untrusted destinations and elevated modes. Both launch paths
  use the same [project binding](desktop/scripts/acp-project.ts) and
  [chat IPC](desktop/scripts/acp-project-ipc.ts). Only the originating window
  can supply editor context. A detached local chat gets a narrow preload.
  Main retains accepted turns by account, workspace, directory identity and
  video scope. Reloading or closing a window revokes its frame and tools.
  A replacement must pass the project and sender checks again before it can
  read the current chat or answer a pending request. Background activity
  invalidates the chat list without broadcasting transcripts. The
  [lifetime tests](desktop/scripts/home/desktop-agents.test.ts) cover stale
  answers, navigation during admission and reconnecting without replay.
  The [catalog observer](desktop/scripts/acp-catalog-activity.ts) signals a
  metadata change to the current project only. Its
  [tests](desktop/scripts/acp-catalog-activity.test.ts) cover detachment
  during subscription and coalescing invalidations.
- Both launch paths use the same [agent preference
  handlers](desktop/scripts/acp-agent-preferences.ts) and [preload](desktop/scripts/acp-bridge-preload.ts).
  Main verifies the live main frame, bundled URL and native role. Onboarding,
  the Agents section of Settings and admitted workspace or pop-out chats can
  save the default for new chats. Home can read it and open Agent settings.
  Home and a workspace may share one document, so the preload checks the
  current path on each write. Main independently checks the frame, exact URL,
  role and agent availability again inside the serialized write. Saving a
  choice cannot send a prompt or change a saved chat. A change signals a
  fresh read. The [renderer](editor/scaffolds/desktop/shared/agent-preference.ts)
  receives names and availability without paths, sign-in data or a general
  preferences bridge. [IPC tests](desktop/scripts/acp-agent-preferences.test.ts)
  cover stale frames, changed installations and the packaging guard.
- The standalone [development host](desktop/scripts/acp-native.ts) owns its
  file catalog separately. It may open during a new, supervised provider
  retry. The [supervisor](desktop/src/main/services-sidecar-supervisor.ts)
  retires the failed generation and publishes no connection until the next
  one is ready. A pending retry cannot waive a later setup refusal. The
  [supervisor tests](desktop/src/main/services-sidecar-supervisor.test.ts)
  check both cases.
- The [development workspace](desktop/scripts/acp-electron.ts) and ordinary
  Desktop share the [native chat binding](desktop/src/main/native-workspace-chat.ts).
  The [development preload](desktop/scripts/acp-preload.ts) adds
  [navigation](desktop/scripts/acp-bridge-preload.ts) only for bundled project
  and chat documents. Main verifies the owning window, exact current frame,
  workspace and folder identity before returning chat metadata. A detached
  chat requests a [validated destination](desktop/scripts/acp-navigation.ts).
  Main forwards only the agent and issued chat identifiers to the workspace
  after a successful [window return](desktop/src/main/agent-notifications.ts).
  Leaving a project invalidates in-flight reads. The shared list uses a
  read-only, single-workspace [archive query](desktop/src/main/native-archives.ts).
  Cross-workspace Settings actions still require their original opaque handles.
  [Window](desktop/scripts/acp-chat-windows.test.ts),
  [preload](desktop/scripts/acp-bridge-preload.test.ts),
  [return](desktop/src/main/agent-notifications.test.ts) and
  [navigation](desktop/scripts/acp-navigation.test.ts) tests check these limits.
- Both launch paths bind the [active chat window](desktop/scripts/acp-chat-windows.ts),
  [workspace and turn](desktop/src/main/acp-workspace.ts), [local adapter launch](desktop/src/main/acp-process.ts),
  [Claude signature check](desktop/src/main/acp-claude-session.ts),
  [private tool registration](desktop/src/main/acp-mcp.ts),
  [Desktop tool grants](desktop/src/main/acp-desktop-tools.ts) and
  [current editor frame](desktop/src/main/acp-selection-host.ts). Only the project
  can supply a selection. The detached chat can present and answer the live
  request. The [project workbench](desktop/renderer/acp-workbench.ts) owns
  tab restoration and editor selection across chat transfers. The
  [workbench handoff](editor/scaffolds/desktop/workbench/chat-workbench-handoff.ts)
  switches tab groups only after Main accepts a change. Local presentation
  keys stay in the renderer. Main checks the original chat ID and project
  before routing a file link back to this frame.
  [Videos admission](desktop/scripts/acp-video-project.ts) uses the same
  folder identity and viewer grant as the editor. The
  [comment binding](desktop/renderer/acp-video-input.ts) follows the active
  window. A submitted
  [video comment](desktop/src/main/acp-editor-input.ts) binds the current
  project, chat, agent and request ID. Main validates the display context
  and checks the JPEG markers and size before sending an optional frame
  to an image-capable agent. A queued frame stays in a private file beside
  the chat catalog until handoff or removal. Main alone derives its path
  from the digest, checks file ownership, size, mode, link count and content
  on read, and drops unreferenced frames after committing the catalog.
  A missing or changed frame holds the comment for review. The local
  transcript retains the note, context and image digest. The agent can retain the submitted image under its own
  policy. [Workspace tests](desktop/src/main/acp-workspace.test.ts) cover
  stale targets, retries, image capability and draft isolation.
  Main rechecks the chat frame and workspace before copying its
  directory to the clipboard. The external CLI retains its own sign-in and
  network policy. Both adapters discover tools over their private ACP connection.
  Automatic model previews run under the macOS project profile without a
  session or extension grant. For a live session, Main selects the adapter,
  verified CLI, launch environment and project. Before initiating the Claude
  session it also checks Anthropic's signature and rechecks the installation
  and project. The pinned adapters use the agents' own settings, shell,
  hooks, servers and permissions. Only use this launcher with trusted
  projects. A local agent can access resources outside the project under
  its own policy and the user's OS permissions. Grida supplies no provider
  credentials or general shell RPC, and adds no OS sandbox to live sessions.
  The agent handles sign-in. Grida does not answer agent approvals silently.
  Grida tool calls still require a current project and turn, including
  after a permission change. [Process tests](desktop/src/main/acp-process.test.ts)
  check the preview and session environments. [Signature tests](desktop/src/main/acp-claude-session.test.ts)
  cover rejection of a different signed executable.
  [Turn events](desktop/src/main/acp-turn-events.ts) and
  [tool reports](desktop/src/main/acp-tool-report.ts) select bounded display
  fields for local history. Command output and edits are sensitive even
  after filtering. Do not export them as telemetry. Child notifications
  must pass [session routing](desktop/src/main/acp-child-activity.ts).
  [Questions](desktop/src/main/acp-questions.ts) admit known survey forms
  during a live request. Answers are separate from permission options.
  [Preview storage](desktop/src/main/acp-transcript-images.ts) admits bounded
  inline PNG and JPEG data. Main checks active window and chat membership
  before reading a digest, rejects links and verifies ownership, size and
  content hash. A tool's file name or remote URL never grants a preview read.
  Desktop can match a local image link to a retained result using a hash of
  the exact output path supplied with the pixels. Only the retained content
  digest can be used for display. For older Codex results without a path
  hash, Main can check a bounded set of owned, regular PNGs in the original
  session's fixed output directory. It accepts only a unique match to bytes
  already in that chat. No Markdown destination selects a directory or file
  for this check. [Recovery tests](desktop/src/main/acp-transcript-images.test.ts)
  cover links, ownership permissions, ambiguity and resource limits.
  [Workspace](desktop/src/main/acp-workspace.test.ts) and
  [window tests](desktop/scripts/acp-chat-windows.test.ts) cover chat changes,
  reload, corruption, deletion and pop-out handoff.
  The [development app](desktop/scripts/acp-electron.ts) keeps Voice settings
  in its own profile. It binds each window to its exact top-level document.
  The [microphone policy](desktop/src/main/voice-microphone.ts) permits
  audio capture only for a configured composer. The development session
  permits fullscreen only for an admitted workspace main frame. Automatic
  fullscreen and other permission requests remain denied.
  The detached [composer bridge](desktop/src/bridge/composer-voice.ts)
  can read and subscribe to secret-free settings, request transcription and
  cancel its own upload. It can also open Voice settings. Only the separate
  settings window can change the key or preferences. The local agent receives
  submitted text through the existing prompt path. [Permission tests](desktop/src/main/voice-microphone.test.ts)
  and [role tests](desktop/src/main/ipc-admission.test.ts) pin these limits.
  The Personalization section has a separate window role that can read
  preferences and update only the follow-up behavior in this development
  profile. [Settings tests](desktop/src/main/settings-ipc.test.ts) cover
  section changes and rejected writes. The [follow-up rules](editor/lib/agent-chat/acp-follow-ups.ts)
  bound waiting work and preserve independent message identities. Main
  checks the current chat, observed turn and queue revision before acting.
  While editing, a checkout token binds changes to that exact edit even
  when a different row advances. A new checkout replaces the token.
  [Turn settings](desktop/src/main/acp-turn-settings.ts) bind each waiting
  message to its choices. Only the idle session can apply those settings.
  Main rechecks the live offers and the exact permission description before
  dispatch. A saved choice is never proof of consent to elevate access.
  Full access and custom profile confirmations expire with the connection.
  The [client](desktop/src/main/acp-client.ts) uses negotiated steering
  with an explicit idle response. A missing receipt cannot trigger a second
  dispatch. Queued work starts without a later editor selection. Restart
  and interruption hold pending work for explicit review.
  The standalone development launcher stays outside the packaged app.
- The private [chat protocol](crates/grida-agent/src/acp/extensions/chats.rs)
  binds [workspace access](crates/grida-agent/src/host/chats.rs),
  [input schemas](crates/grida-agent/src/host/chats/schema.rs),
  [turn grants and consent](crates/grida-agent/src/host/chats/tools.rs),
  [human steering identity](crates/grida-agent/src/host/queue_actions.rs),
  [native image-edit witness](crates/grida-agent/src/host/image_generation/edit.rs),
  [Main image-edit request decoder](desktop/src/main/native-image-edit-request.ts),
  [owner admission](crates/grida-agent/src/host/chats/delivery.rs),
  [store version checks](crates/agent-kit-store-sqlite/src/schema.rs)
  and [upgrade tests](crates/agent-kit-store-sqlite/tests/catalog.rs),
  [bounded history](crates/grida-agent/src/host/chats/reader.rs),
  [observation](crates/grida-agent/src/host/chats/wait.rs) and
  [private review evidence](crates/grida-agent/src/host/approval_review/evidence.rs)
  and [review context encoding](crates/grida-agent-master/src/approval_review/context.rs).
  [Projection tests](crates/grida-agent/src/host/chats/reader/tests.rs) and
  [native process cases](crates/grida-agent/tests/process/chats.rs) check
  [admission](crates/grida-agent/tests/process/chats/admission.rs),
  [delivery](crates/grida-agent/tests/process/chats/delivery.rs),
  [delivery review](crates/grida-agent/tests/process/chats/review.rs),
  [review after steering](crates/grida-agent/tests/process/chats/review/steering.rs),
  [corrections waiting for approval](crates/grida-agent/tests/process/chats/observation/held.rs),
  [destination clarification](crates/grida-agent/tests/process/chats/review/clarify.rs),
  [history](crates/grida-agent/tests/process/chats/history.rs),
  [observation](crates/grida-agent/tests/process/chats/observation.rs),
  [settings](crates/grida-agent/tests/process/chats/settings.rs) and
  [provider dispatch](crates/grida-agent/tests/process/responses.rs).
- The [Desktop authority contract](desktop/docs/agent-authority.md#local-chat-client),
  [owner routing](desktop/src/main/native-chat-routes.ts) and its
  [tests](desktop/src/main/native-chat-routes.test.ts) distinguish the
  [local port](desktop/src/main/native-chat-cli.ts) and its
  [tests](desktop/src/main/native-chat-cli.test.ts) from
  [renderer admission](desktop/src/main/ipc-admission.test.ts).
  [Typed origins](packages/grida-desktop-bridge/src/native-chat-delivery.ts)
  and [parser tests](packages/grida-desktop-bridge/src/native-chat-delivery.test.ts)
  constrain [lookup](editor/lib/agent-chat/native-chat-references.ts) and
  [revalidation](editor/lib/agent-chat/native-chat-references.test.ts).
- The [CLI client](crates/grida-cli/src/runtime/chat.rs) checks
  [receipts](crates/grida-cli/src/runtime/chat/reply.rs) in
  [process tests](crates/grida-cli/tests/agent_chat.rs). The terminal owns
  [approval display](crates/grida-cli/src/bin/agent-tui/approval.rs) and sends
  explicit decisions through private stdio for the current attached wait.
  Complete command scope or chat delivery details are required for the prompt.
  The terminal also owns
  [chat switching](crates/grida-cli/src/bin/agent-tui/chats.rs),
  [transcript links](crates/grida-cli/src/bin/agent-tui/transcript_links.rs),
  [message layout](crates/grida-cli/src/bin/agent-tui/message_view.rs) and
  [navigation tests](crates/grida-cli/src/bin/agent-tui/chat_tests.rs).
- The packaged renderer binds the [local renderer authority](desktop/src/main/bundled-renderer-origin.ts)
  and [asset handler](desktop/src/main/bundled-renderer.ts) to a dedicated Electron
  session. Only that session receives the private workspace-media protocol and
  renderer microphone policy. Main checks the bundled scheme,
  authority, exact routes, top-level frame, and window role before admitting IPC.
  [Bundled Library configuration](desktop/bundled-library-origin.ts) can add
  one exact image origin to the policy. HTTP loopback origins are valid only
  for local builds. The origin grants image loads only.
  Bundled document reads and writes use the exact window and document identifier
  registered by Main. Standalone opens carry the selected file and parent
  identity from the [target check](desktop/src/main/recent-target.ts) into
  registration by the [native file owner](desktop/src/main/native-document-files.ts)
  or [retained file owner](packages/grida-daemon/src/files/registry.ts).
  Media and settings use fixed, route-scoped IPC operations.
  Main keeps the sidecar credential and checks sender admission before returning
  a service result. The [hosted Workbench adapter](desktop/src/main/desktop-workbench-services.ts)
  reads fixed account, billing, and Library endpoints using the authenticated
  session. The [Library route](editor/app/desktop/library/route.ts) accepts bounded
  catalog queries and IDs, verifies the account, and delegates attachment reads
  to the shared Library reader. The [bridge contract](packages/grida-desktop-bridge/src/library.ts)
  bounds the data and raster bytes returned to admitted renderers.
  The [native Library tool](crates/grida-agent/src/host/library/open.rs) binds
  original reads to the admitted turn. The [Main Library reader](desktop/src/main/native-library-references.ts)
  resolves selected identities and stages raster bytes for that native worker.
  Tools has a separate, argument-free action that opens organization setup in
  the system browser at the fixed hosted profile URL.

- The [local renderer handler](desktop/src/main/bundled-renderer.ts) sets
  the bundled Content Security Policy. The runtime and packaged manifest
  verifier share the [flat asset path and MIME policy](desktop/bundled-renderer-assets.mjs).
  The handler's [contract tests](desktop/src/main/bundled-renderer.test.ts) pin the asset
  categories and permitted network destinations.

- [Desktop personalization settings](desktop/src/main/desktop-personalization.ts),
  [physical config reads](desktop/src/main/native-agent-files.ts) and
  [prediction route resolution](desktop/src/main/native-prediction-route.ts)
  keep the user opt-in, config integrity and the authorized connection in Main.
  Settings alone can edit global search mode and suggested prompts. Main rechecks
  the frame before replacing the file, serializes preference writes, and checks
  for concurrent hand edits. Invalid source revokes hosted search permission and
  suggestions and preserves the original file.
  Turning predictions off revokes pending model lookup and provider dispatch
  for that opt-in across all Desktop windows.
  The [native prediction host](crates/grida-agent/src/host/prediction.rs)
  verifies the completed turn's authority before tool-free inference.

- Retained tool images: [native result authorization](crates/grida-agent/src/host/tool_images.rs),
  [private ACP reader](crates/grida-agent/src/acp/extensions/tool_images.rs),
  [native process regression](crates/grida-agent/tests/process/tool_images.rs),
  [Main token and chunk owner](desktop/src/main/native-tool-images.ts) and
  [its tests](desktop/src/main/native-tool-images.test.ts), with the existing
  native chat process, chat adapter, guarded chat IPC and path-scoped preload.

- The [native activity-order owner](crates/grida-agent/src/host/activity_order.rs)
  retains only public fact identities and bounded per-turn presentation
  coordinates under the existing private store owner. Its files do not contain
  text, tool arguments, provider reasoning or credentials. Ordering is assigned
  before publication independently of subscribers; observation performs lookup
  only and cannot invent missing historical positions. Protected native state,
  scoped parent/child observation and session retirement still apply. The
  [Main order decoder](desktop/src/main/native-activity-order.ts) requires the
  negotiated contract and validates positive safe integers, incomplete markers
  and matching attribution. Missing evidence stays unplaced; an activity
  coordinate cannot authorize a tool, access another chat or change execution.
  [Decoder tests](desktop/src/main/native-activity-order.test.ts) and
  [public DTO tests](packages/grida-desktop-bridge/src/native-activity-order.test.ts)
  retain those bounds and compatibility rules.

- Full access selection and capture: [native permission mode](crates/grida-agent/src/host/access.rs),
  [private ACP adapter](crates/grida-agent/src/acp/extensions/permission_mode.rs),
  [Main review owner](desktop/src/main/native-agent-permission-mode.ts), and
  [helper posture protocol](crates/agent-kit-sandbox/src/wire.rs). These add an
  explicitly confirmed unconfined path without relaxing restricted execution
  or retained-service containment. Headless evidence lives in the
  [permission-mode process tests](crates/grida-agent/tests/process/full_access.rs) and
  [one-command approval cases](crates/grida-agent/tests/process/approvals/escalation.rs).

- The [development resource preparer](desktop/scripts/prepare-dev-native-agent.mjs)
  builds the locked Rust host and helper, strips only staged copies and verifies
  their executable format through the same package stager. After taking the
  instance lock, [Main stages the fixed payload](desktop/src/main/native-development-resources.ts)
  in private development profile storage outside the checkout and uses those
  paths for the native launch. The retained sidecar excludes the private
  runtime from file grants and denies access in its OS sandbox. Packaged
  launches use the installed resources.
  Forge cleanup tests cover the build inputs and the private runtime copies.
  Ordinary macOS/Linux launches select native chat in either channel. The
  supervisor never starts the historical chat runtime; unavailable native chat
  cannot silently enable it.
  Ordinary chat excludes installed application resources in packaged launches.
  In a source run, the workspace may contain the checkout's Electron
  dependencies and native build inputs. Native executable write protections and
  private state and credential exclusions apply in both launches.
  Windows retains non-chat services and withholds chat until native private
  storage is supported. This does not establish Windows kernel containment.

- The [Desktop packaging entrypoint](desktop/scripts/package-with-native-agent.mjs)
  builds from the locked workspace or takes an explicit absolute artifact root.
  [Native agent package staging](desktop/scripts/native-agent-package.mjs),
  [Forge hooks](desktop/forge.config.ts), and the
  [package verifier](desktop/scripts/verify-packaged-bundle.mjs) bind that input
  to fixed architecture-checked executables in application resources outside
  the archive. Installer makers require a fresh package that passed this check.
  Build output custody stays with the packaging owner. Launch-time trust and
  helper identity remain enforced by the native host.
- [Bundled command staging](desktop/scripts/bundled-programs.mjs) checks the
  exact platform package in the [FX declaration](extensions/desktop-fx/extension.json)
  and copies the executable into app resources before signing. The
  [Desktop FX owner](desktop/src/main/fx-extension.ts) verifies that installed
  resource before using it. [Command runtime projection](desktop/src/main/native-command-runtime.ts)
  checks the copy against the app resource, places it outside the installation
  and command write grants, and keeps the installation exclusion in effect.
  The command profile exposes the fixed program directory and verifies the
  projected launcher helper. Continuing a paused turn binds the verified
  inventory revision. Live sandbox paths still point to the current process’s
  private copy. The bundled FX skill is enabled with the verified command
  projection.
- [Python staging](desktop/python/distribution/build.py) verifies the
  [locked archive hashes](desktop/python/distribution/lock.json), including
  cached inputs, before extraction. Only maintainers run the
  [lock refresh](desktop/python/product/refresh.py).
  [Desktop packaging](desktop/python/product/bundle.mjs) and
  [command admission](desktop/python/command.ts) share
  [inventory validation](desktop/python/layout.mjs). Main pins physical
  files from app resources. The projection verifies the installed bytes,
  including signed native modules and the package directory binding.
  [Desktop](desktop/src/main/desktop-commands.ts) registers Python and its
  skill independently of media programs. The
  [FX adapter](desktop/python/product/fx.ts) and
  [launcher setup](desktop/python/product/fx.sh) bind the SDK only with a
  matching engine in the command projection. The
  [launcher](desktop/python/runtime/grida-python) starts an isolated
  interpreter. Scripts use ordinary command review and confinement.
  [Desktop permissions](desktop/src/main/native-agent-permissions.ts) can
  capture a private command directory under the user's home. It cannot
  overlap the primary project. Only a separately reviewed command in
  `python-packages` can write to that store under the default profile.
  [Package management](desktop/python/runtime/grida_packages.py) uses
  bundled uv with the existing proxy and destination reviews. Installs
  respect bundled versions. The [import path](desktop/python/runtime/sitecustomize.py)
  appends shared packages after the bundled libraries without evaluating
  downloaded `.pth` files. The interpreter reads the same pinned directory
  even if a command changes `HOME`. Imported libraries execute under the
  importing command's permissions. The macOS
  [signing rules](desktop/python/distribution/signing.mjs) permit Python
  to load external native libraries. The installer and libraries gain no
  entitlements. The Electron host's profile is unchanged.
- The [Videos bridge](desktop/src/bridge/video-comment.ts) and
  [IPC handlers](desktop/src/main/ipc-handlers.ts) restrict example requests
  to the Videos tab. The [gallery](desktop/renderer/video-example-gallery.tsx)
  and [preview player](editor/scaffolds/desktop/home/gallery-video.tsx)
  use the [bundled renderer's media policy](desktop/src/main/bundled-renderer.ts).
  [Desktop projects](desktop/src/main/desktop-projects.ts)
  owns the selected release and picker. The [registry process adapter](desktop/src/main/desktop-registry.ts)
  and [pipe tests](desktop/src/main/desktop-registry.test.ts) cover the fixed
  executable, request limits and cancellation. The [native helper](crates/grida-desktop-registry/src/main.rs)
  and [network adapter](crates/grida-desktop-registry/src/http.rs) restrict
  requests to the official registry. [Helper tests](crates/grida-desktop-registry/src/tests.rs)
  and [process tests](crates/grida-desktop-registry/tests/process.rs) check
  the protocol with [local fixtures](crates/grida-desktop-registry/tests/support/mod.rs).
  The [shared destination checks](crates/grida-registry/src/destination.rs)
  retain parent and staging identities through publication.
- The [Film declaration](extensions/desktop-film/extension.json) identifies the
  supported native packages and fixed host and CLI paths. The [Film stager](desktop/scripts/bundled-film.mjs)
  stages and verifies the native closure outside ASAR. The [Film resolver](desktop/film-extension.mjs)
  selects that host for packaged launches and permits a checkout override only
  in source launches. The [Film command resolver](desktop/src/main/film-command.ts)
  pins the fixed CLI and the physical files named by its packaged native
  inventory. The command projection exposes `nothing` on the shell search path and
  keeps its media helpers in the accompanying read-only runtime directory.
  The [video project host](desktop/src/main/video-editor-host.ts)
  binds the viewer bridge to the selected film and admitted frame.
  The [document adapter](desktop/src/bridge/video-document.ts) and its
  [tests](desktop/src/bridge/video-document.test.ts) cover JSON snapshot transfer
  on admitted viewer replies. The
  [Film Chat host](desktop/src/main/video-chat-host.ts) publishes an existing
  registered workspace to that frame and leaves chat authorization with the
  Desktop chat bridge. The [Film cover host](desktop/src/main/video-project-covers.ts)
  resolves recent IDs in Main and verifies that the retained entry still resolves
  to its stored path and the cover resolves beside it. It uses the selected
  `nothing-host` executable for bounded cover frames and releases the scene
  worker when Videos navigates or closes. The Videos IPC handler checks the caller's authenticated
  Desktop window and Videos route, and rechecks the originating main frame
  after async work.
- [Native agent process owner](desktop/src/main/native-agent-process.ts) and
  [its fixtures](desktop/src/main/native-agent-process.test.ts) start the fixed
  resource executable without a shell. They select the child environment,
  negotiate ACP on private pipes, bound frames and outstanding requests, and
  keep the child under ownership through EOF shutdown. Only projected error
  codes cross the process diagnostics boundary. Renderer authorization and
  chat store selection are separate from this process contract.
- [Supervised provider HTTP](crates/grida-agent/src/supervised_provider.rs)
  and the [Desktop provider broker](desktop/src/main/native-provider-egress.ts)
  use a negotiated capability on the same private stdio connection. The
  broker independently checks the exact configured provider route and its
  allowed headers. [Electron's connector](desktop/src/main/provider-network-host.ts)
  rechecks the live network grant at dispatch, uses the dedicated
  memory-only Chromium session, and starts one POST without following
  redirects. Upload and pull are bounded. Cancelling the exchange or closing
  the child aborts the request. This mode has no native direct-network fallback.
  The [Gateway launch profile](crates/grida-agent/src/gg.rs) accepts only a
  scope label, the selected model, and the fixed Gateway base. It sends no
  credential over the pipe. The accepted execution fingerprint prevents a
  different Gateway account or organization scope from dispatching retained
  work. A new idle request can explicitly select another authorized connection.
- [Configured native provider selection](desktop/src/main/native-provider-selection.ts)
  resolves a registered model through the authenticated settings owner and
  binds its requests to the approved chat endpoint. A saved endpoint key is
  looked up by its own configured ID in shared native custody. The
  [supervised provider](crates/grida-agent/src/supervised_provider.rs)
  accepts this selection only on a private broker launch and refuses reserved
  built-in key identities. The broker pipe carries key bytes only in the
  provider request header. The child rechecks captured credential custody
  after the broker buffers the request and before dispatch.
  Main also compares its captured stored value under the shared credential
  lock, rechecks network authority, and starts the request before releasing
  that lock. A failure after initiation is reported as uncertain. This checks
  observed values and does not detect an unobserved change away and back.
  [Main's grant owner](desktop/src/main/provider-network-authority.ts)
  rotates the captured grant when the approved base changes, including a path
  change on the same origin. Retained launch profiles cannot use the new grant.
  Built-in OpenRouter and Vercel profiles require a compatible provider binding
  for the selected canonical model and a stored key from the supervisor's
  credential home. The catalog supplies the exact wire selector. It cannot
  supply a destination or authorize a credential. Their broker authorizes
  only that provider's fixed Chat Completions route. These profiles permit
  manual subagents, ordinary Ultra reviews, and Goal-funded reviews under the
  same captured authority, as do other supported native provider connections.
  The built-in stored-key launch path is limited
  to shared custody on macOS and Linux. [Process fixtures](desktop/src/main/native-provider-selection.test.ts)
  exercise built-in and configured keys and refusal after credential replacement.
  [OpenAI project discovery](desktop/src/main/native-openai-models.ts) uses a
  separate Main-only grant for the fixed model-list GET and the Responses
  generation POST. The picker receives model IDs and safe status. A discovery
  result is published only while its captured key still matches.
  The media sidecar uses a separate provider grant for the authenticated
  OpenAI Images generation POST. The grant admits one fixed URL, refuses
  redirects, and permits neither chat requests nor asset downloads.
  The isolated [Desktop profile](desktop/src/main/native-desktop-profile.ts)
  accepts only a saved provider identity and model choice. The
  [workspace launcher](desktop/src/main/native-desktop-agent.ts) resolves
  that selection through Main's settings and grant owners before starting the
  child. An unavailable selection leaves the workspace unopened.
- The [Desktop native chat client](desktop/src/main/native-agent-chat.ts)
  fixes the workspace context at startup and accepts session handles issued
  on that ACP connection. Controls use a host observation of the exact
  session, turn, and revisions. A reconnect requires a new attachment before
  the same scoped control can be retried. [Process tests](desktop/src/main/native-agent-chat.test.ts)
  cover cross-session rejection, stale controls, and continuation after restart.
  The workspace Effort choice is forwarded only when the trusted native
  child negotiates it. Main preserves the exact choice for reviewed requests
  and refuses to resubmit a retained Ultra message on an incompatible
  connection. The renderer sees only whether review findings were collected
  in a summary for its exact observed turn.
- **Settings archives.** The [archive owner](desktop/src/main/native-archives.ts)
  enumerates only registered, currently admitted workspace roots and mints
  bounded opaque catalog handles. The [Desktop archive composition](desktop/src/main/native-desktop-archives.ts)
  uses the shared workspace adapter for both ordinary retained-service and
  isolated native-profile launches; [composition tests](desktop/src/main/native-desktop-archives.test.ts)
  exercise both paths without creating a model worker.
  The [Settings IPC adapter](desktop/src/main/native-archive-ipc.ts)
  requires an admitted Settings main frame and rechecks it across asynchronous
  work. Listing and unarchiving use metadata-only native catalog operations,
  reuse the existing database owner, or open an existing closed store without
  a provider. They never attach or resume a session. A separate View request
  consumes the same Settings frame's short-lived restoration handle and
  rechecks the registered workspace before routing the resolved chat through
  Main's existing workspace navigation. The core's workspace-scope check
  excludes side chats and named children, while catalog revision checks
  prevent stale updates. [Owner tests](desktop/src/main/native-archives.test.ts),
  [IPC tests](desktop/src/main/native-archive-ipc.test.ts), and the
  [native catalog fixture](crates/grida-agent/tests/process/catalog.rs) defend
  these restrictions. No renderer-supplied native path or SQL is accepted.
- **Model connection replacement.** The private negotiated
  [model-change handler](crates/grida-agent/src/acp/extensions/model_change.rs)
  exposes a read-only blocker observation and a terminal preparation to the
  owning supervisor. The [host barrier](crates/grida-agent/src/host/model_change.rs)
  fences controls and admission, inspects every stored session through bounded
  [session pages](crates/agent-kit-store-sqlite/src/lib.rs), and refuses pending,
  active, retained or queued work, unresolved Goals, temporary side chats,
  running background commands and pending title requests. Successful preparation
  closes admission before the worker can be drained. A read-only observation
  alone never authorizes replacement. Main prepares the destination first,
  serializes workspace changes and preserves the prior selection until launch
  and persistence succeed. A launch failure restores the prior route with fresh
  handles; deferred restoration is fenced against workspace closure and later
  selections. Unsupported binaries refuse before replacement. No credential,
  provider-private replay state or execution grant crosses to the renderer.
  The [workspace owner tests](desktop/src/main/native-workspace-agents.test.ts)
  verify blocker/no-retirement, rollback, concurrent changes and closure;
  native process tests verify captured-route recovery and the terminal barrier.
- **Chat attachments by reference.** A file attached to a native chat message
  that is not sent directly (any file other than a PNG or a file of up to
  256 KiB, such as a video) goes by reference: the agent receives its path,
  name, type and size, never its bytes, and the reference grants nothing.
  A dropped folder uses the same reference contract with type `inode/directory`
  and no content byte size or media preview. Attaching it does not enumerate,
  copy or archive its contents and does not add a read root or grant.
  The renderer offers folders only when the native binary exposes the optional
  directory-reference bridge capability; an older binary leaves the draft intact.
  The renderer passes only the person's dropped, pasted or picked `File`; the
  [preload request owner](desktop/src/bridge/file-reference-request.ts)
  resolves its path with `webUtils.getPathForFile` and refuses a page-built
  File or a page-supplied path. Absolute source paths and reference URIs stay
  on the host. For a recorded project audio or video reference, Main can
  project a bounded workspace-relative path when the file name and URI
  match that path under the chat's working directory. The window's workspace
  media protocol independently checks registration and containment on read.
  [Main](desktop/src/main/native-file-reference.ts) resolves it again to a
  canonical regular file or directory, derives its type and reads only its
  metadata. It refuses special files and any overlap with Grida's
  protected stores (the chat state directory, the Desktop profile and
  `~/.grida`), including ancestor folders and aliases, before sending one ACP
  `resource_link`.
  The [host](crates/grida-agent/src/host/file_references.rs) records the
  reference only for a client that negotiated `co.grida/session/file-reference`,
  checks that a workspace path names the same resource inside the chat's working
  directory, and never opens it. The agent reaches the resource only through its
  existing permissions: file tools inside the project, sandboxed commands
  elsewhere except protected paths. Nothing is copied, so no new readable
  location exists. A fork, side chat or compaction keeps the reference's
  description (name, type, size and path), never file content. [Process tests](crates/grida-agent/tests/process/file_references.rs)
  show a workspace file read or folder listed by the existing tools and
  outside/protected references
  refused by them; [Main tests](desktop/src/main/native-file-reference.test.ts)
  cover protected folders, ancestors and aliases, special files and metadata-only
  resolution.
- **Recorded input image previews.** Main maps only validated retained image
  links from the attached chat to bounded opaque selectors through the
  [input image selector](desktop/src/main/native-input-images.ts). The renderer
  cannot choose a path, asset object, foreign message or another chat's URI.
  The negotiated [native reader](crates/grida-agent/src/acp/extensions/input_images.rs)
  and [retained image owner](crates/grida-agent/src/host/images.rs) verify the
  exact locally recorded user message and session-owned asset, its digest and
  current visibility. Legacy PNG reads retain their old bound. Raster-original
  reads use at most 256 KiB per correlated chunk, totaling at most 20 MiB.
  Main validates media type, offsets, size and selector identity, limits reads
  per frame and rechecks the frame afterward. The operation is observational
  under a text-only model too: no inference, filesystem grant or route change.
  Missing or retired data remains unavailable. Video posters retain their
  separate display-only contract. [Selector tests](desktop/src/main/native-input-images.test.ts),
  [worker fixtures](desktop/src/main/native-agent-process.test.ts),
  [IPC fixtures](desktop/src/main/native-chat-ipc.test.ts) and
  [raster process cases](crates/grida-agent/tests/process/raster_images.rs)
  exercise identity, bounds, old hosts and revocation.
- **Saved chat selections.** The [Main coordinator](desktop/src/main/native-chat-selections.ts)
  and [tests](desktop/src/main/native-chat-selections.test.ts) own bounded
  non-secret draft/default records beneath the protected Desktop data root.
  Typed frame-scoped [IPC](desktop/src/main/native-chat-ipc.ts) resolves a
  configured connection; no renderer-selected endpoint, credential or generic
  file write enters the record. Main validates opened file owner, private
  modes, link count, size, inode and UTF-8; detects stale file replacement;
  and fsyncs staged data before rename and directory synchronization.
  Durable intents precede native changes, and finalized defaults precede
  cleanup acknowledgment. Unknown outcomes retain the operation identity.
  The [native selection owner](crates/grida-agent/src/host/selection.rs) keeps
  independent revisions and bounded outstanding receipts under the existing
  exclusive database owner, without adding schema or driver-state meanings.
  Its [private extension](crates/grida-agent/src/acp/extensions/selection.rs)
  requires negotiation and canonical workspace ownership, excludes side/child
  sessions and performs no inference. Admission checks exact selected model,
  revision and effort; accepted retries first observe their original capture.
  Retirement, fork inheritance and promotion cannot resurrect retired session
  identities. [Native process cases](crates/grida-agent/tests/process/selection.rs)
  cover negotiation, providerless access, sole ownership and admission.
  Main resolves the built-in extension ID from the admitted launch context
  and rechecks that context during creation. The renderer supplies neither
  the ID nor the system instructions. The native host resolves the ID against
  its compiled catalog and retains it with the chat. The binding grants no
  access or tools.
  [Private protocol](crates/grida-agent/docs/rust-client-protocol.md#built-in-extension-system-instructions)
- **Explicit raster source custody.** The [selected-image request gate](desktop/src/bridge/selected-image-request.ts),
  [Main source owner](desktop/src/main/native-selected-images.ts),
  [native image owner](crates/grida-agent/src/host/images.rs) and
  [bounded preparation](crates/grida-agent/src/host/image_preparation.rs)
  distinguish disk provenance, protected clipboard snapshots, retained originals
  and prepared model pixels. Main binds the real File or managed snapshot to
  session/input identity; native rechecks bounded source bytes and digest.
  Snapshot claims ingest only the exact protected custody subtree, never an
  arbitrary secret path. Disk ingestion preserves protected-root and alias
  refusal and grants no parent-directory or command access. Unsupported image
  input accepts neither text nor pixels. New model media resolves immutable
  retained derivatives, never a UI poster or a changed live path. Generation
  reference transfer retains its separate small, unchanged-PNG confirmation
  rules. [Main custody cases](desktop/src/main/native-selected-images.test.ts),
  [delivery cases](desktop/src/main/native-agent-selected-images.test.ts) and
  [native raster cases](crates/grida-agent/tests/process/raster_images.rs)
  verify these boundaries with synthetic providers.
  [Request-gate cases](desktop/src/bridge/selected-image-request.test.ts) and
  [bridge DTO cases](packages/grida-desktop-bridge/src/native-chat.test.ts)
  pin the typed input boundary before source custody is entered.
  The [batch preload gate](desktop/src/bridge/attachment-batch-request.ts)
  uses the same selected `File` check for each path. The
  [Main batch adapter](desktop/src/main/native-attachment-batch.ts) binds
  temporary copies to the session, request and ordered attachment slot and
  revalidates the frame before dispatch. It stages larger retained file
  batches through protected custody, keeping the existing ACP frame limit.
  File and folder references still name only metadata, using the same
  protected-root checks and granting no access to their contents. Temporary
  copies are removed after confirmed admission or when a failed preparation
  owns the copies it created. [Preload batch tests](desktop/src/bridge/attachment-batch-request.test.ts)
  and [Main stage tests](desktop/src/main/native-attachment-batch.test.ts) pin
  ordered custody, path refusal and uncertain delivery recovery.
- **Attachment batches.** The [private ACP intake](crates/grida-agent/src/acp/extensions/attachments.rs)
  accepts bounded ordered inputs on an attached session. The
  [native attachment owner](crates/grida-agent/src/host/attachment_batch.rs)
  applies the same selected-raster checks per member. A staged retained file
  must be in the protected snapshot directory and match its exact size and
  digest. [Scratch custody](crates/grida-agent/src/scratch.rs) records pending
  asset identities under the owning session. Later intake reconciles those
  identities against durable accepted input before removing uncommitted bytes.
  Keeping an attachment in a queued edit resolves only to an index in the
  exact native checkout. It confers no new filesystem authority.
- [Desktop workspace ownership](desktop/src/main/native-workspace-agents.ts)
  shares one startup across requests for the same registered workspace and
  canonical root. It bounds concurrent engine ownership and withdraws lookup
  when shutdown begins. It drains pending launches and closes each native
  child before releasing that child's provider connection. Window navigation
  and observer teardown do not close the workspace engine.
  A disconnected child stops serving attachments. The workspace can be reopened
  after the process owner observes exit. Reopening does not replay interrupted
  provider work, and the old provider connection is released before launch.
  A failed launch closes provider egress and retains workspace ownership if the
  exact child's termination is unverified. The child and its pipes must close
  before a replacement can start. [Quarantine fixtures](desktop/src/main/native-workspace-agents.test.ts)
  verify late close, refusal of duplicate launch, and unverified drain.
- [Native Desktop composition](desktop/src/main/native-desktop-agent.ts) looks
  up the selected workspace in the retained sidecar registry before launch.
  It binds the main-owned Gateway connection and scoped read profile, withdraws
  workspace ownership on account sign-out, and drains it on app quit. Forget
  fences pending admissions and drains the workspace's default and saved-profile
  workers before the catalog removes the entry. A worker without observed exit
  remains unavailable to replacement. The
  [disposable native profile](desktop/src/main/native-desktop-profile.ts)
  requires separate canonical browser, agent, and configuration directories
  under an owner-only temporary root outside known installed Desktop data and
  Grida home locations. The ordinary workspace-only launch keeps chats in the Main-owned
  chat store under the browser profile. It
  applies the established home-secret exclusions to native workspace grants,
  and captures and rechecks the registered directory identity across all live
  or starting connection workers. Ordinary root and nested Deck requests use
  the same path and frame validation as catalog-backed workspaces. The retained
  service sandbox denies the chat store while keeping the ordinary Media owner
  available. Other editions can still write their own data or shared settings;
  this launch does not assert exclusive custody.
- [Native chat IPC](desktop/src/main/native-chat-ipc.ts) is available to
  the current top-level workspace, verified deck, or selected SVG frame under
  the existing authenticated window guard. The [native workspace catalog](desktop/src/main/native-workspace-catalog.ts)
  verifies the registered directory and the root deck marker or an implicit
  `.canvas` root. Main rechecks the deck frame and directory generation before
  a request and before returning its result. A root deck shares the worker
  for its registered directory. A nested deck requires the exact canonical
  bundle under the committed workspace. Its worker and saved chats bind to
  both directory identities, and its file grant covers only the bundle.
  [Profile staging](desktop/src/main/native-agent-permissions.ts) also
  restricts the [command runtime](desktop/src/main/native-agent-command-profile.ts)
  to the selected roots and runtime files. Only an ordinary workspace can
  retain disk reads or offer Full access. The [worker test](desktop/src/main/native-desktop-agent.test.ts)
  checks a file in the deck, its parent, a sibling and a link outside the deck.
  Main rechecks the nested bundle before delivery and drains its worker on
  replacement, after the last frame leaves, or on parent Forget. A standalone
  SVG requires the [exact native document owner](desktop/src/main/native-document-files.ts) and
  rechecks its physical identity before requests and delivery. Its chat worker
  uses private storage and a private working directory, without a project grant
  or external tool host. The attached editor can publish only `/canvas.svg`
  and provide a captured SVG selection. The editor still owns Save.
  Document window retirement drains its worker. Workbench presentation and
  external-agent commands remain scoped to the workbench route.
  Attachments and observed control revisions are issued in Main. A copied
  handle or workspace URL alone confers no access. Navigation invalidates
  the frame's attachments and observation delivery. Forget withdraws matching
  workspace and deck attachments and startup observations. The
  [preload](desktop/src/preload.ts) forwards bounded text and resync payloads
  through the [typed bridge](packages/grida-desktop-bridge/src/native-chat.ts).
  [IPC fixtures](desktop/src/main/native-chat-ipc.test.ts) exercise frame and
  workspace isolation, exact control targeting, and navigation cleanup.
  An explicit Resume Queue for idle retained work uses the attached current
  observation and its revision. Reopening or inspecting the chat does not
  dispatch that work; older Main versions do not advertise the added action.
  Transcript reads use the same attachment and recheck scope after a bounded
  replay of committed visible text. Live updates keep their own attribution.
  Turn summaries take an attachment-local observation token. Main selects
  the latest observed settled turn and rechecks the frame and turn before
  returning bounded text and validated disposition counts and check statuses.
  The workspace picker's saved-chat discovery uses the main-owned workspace and a bounded cursor.
  Active and archived pages return bounded IDs and titles with the next
  cursor after the same frame and workspace recheck. Discovery creates no
  chat attachment. Organization derives its target from the frame's exact
  attachment, forwards the metadata revision, and revalidates the attachment
  after the native reply. An archive can return a short-lived Undo receipt for
  its confirmed transition and saved revision. Only the same admitted workspace
  frame can use it, once, through metadata-only unarchive of that chat.
  The [command adapter](desktop/src/main/native-agent-commands.ts) dispatches
  only negotiated compact and fork controls for the attached chat. Main
  captures the fork basis and anchor together from bounded committed history
  and rechecks the attachment before dispatch and after the reply.
  The [revision adapter](desktop/src/main/native-agent-revisions.ts) captures
  the exact observed revision and history anchor in Main. Its opaque edit
  token belongs to the current attachment. An unverified reply keeps both
  request identities and the exact replacement text and mode for retry.
  Settings opens the user-wide file and submits typed personalization
  changes through the [native configuration owner](crates/grida-agent/src/configuration.rs).
  The owner resolves the Grida home independently of chat storage. Each
  worker captures the active revision when accepting input. An edit applies
  to subsequent inputs once the worker restarts or explicitly reloads it.
  The [model selector](desktop/src/main/native-chat-profiles.ts) accepts only
  opaque IDs in the admitted workspace. Main resolves the current approved
  saved endpoint, built-in BYOK connection, or discovered Gateway chat model
  before starting a separate chat worker. OpenRouter and Vercel selections use
  their fixed reviewed routes and existing private key custody. Gateway
  choices use the default worker's captured scope without minting a grant.
  The separate worker verifies the opaque binding against the exact model,
  origin, account and organization of its own scoped grant. It uses the
  existing fixed Gateway chat route.
  Before a workspace opens, the Welcome composer can list only the
  workspace-independent choices (built-in provider keys and saved endpoints)
  through a channel [IPC admission](desktop/src/main/ipc-admission.ts) grants
  to the exact Welcome route, and to no native chat channel there. [Main](desktop/src/main/native-chat-ipc.ts)
  answers only the current, loaded Welcome main frame and drops a reply the
  frame navigated away from. The listing names no workspace, starts no worker,
  selects nothing and returns no saved receipt. The opened workspace commits the
  chosen ID through the ordinary selection above, which resolves it again.
  A configured endpoint profile's identity captures its `max_tokens`
  output-limit field; a saved profile reopens only when the current launch
  reproduces that identity under the same endpoint and custody checks.
  Main rejects invalid endpoint URLs and plain HTTP outside loopback before
  looking up a key or requesting endpoint approval.
  A saved llama.cpp profile retains its distinct identity and uses the generation
  route on the same approved numeric-loopback `/v1` endpoint, with the original
  key and egress checks.
  The private profile record contains display labels and semantic IDs. It
  retains no endpoint URL or credential bytes. A changed connection cannot
  reopen history under a different owner. Switching models invalidates the
  requesting frame's previous attachments and leaves other owners intact.
  Native startup accepts only a start flag. Main resolves the workspace from
  the admitted route and rechecks that scope before returning readiness.
  Navigation invalidates an outstanding reply. A failed native startup reports
  unavailability and cannot select another chat engine.
- [Live editor observations](crates/grida-agent/src/editor_surfaces.rs)
  require the negotiated private Desktop stdio capability. Main issues the
  binding for an exact authorized [chat attachment](desktop/src/main/native-editor-surfaces.ts).
  The [private MCP binding](desktop/src/main/native-desktop-tools.ts) correlates
  each request with this endpoint and limits discovery and calls to its
  accepted tool scope. It checks the tool definition revision and preserves
  the original request deadline through dispatch.
  The [source registry](desktop/src/main/native-desktop-tool-sources.ts)
  keeps a distinct Main-issued generation and lifetime for each registered
  source on the endpoint. The carrier checks the captured registration before
  dispatch and discards a late result if that registration retires. Copying a
  tool name and revision cannot redirect a call to a different registration.
  Native workbench and browser grants distinguish visible tab closure from
  background page cleanup. Both operations retain the exact bound page and
  workbench validation at the Main receiver.
  The [Browser MCP adapter](desktop/src/main/desktop-browser-mcp.ts) uses the
  captured Browser lease and discards replies after revocation.
  [Native tool image validation](crates/grida-agent/src/file_tools/tool_image.rs)
  bounds and verifies the JPEG before placing prepared media under the
  owning tool-result scope.
  Each observation revalidates the current frame and chat. Navigation or
  replacement revokes the binding. Rust retains it with the accepted input,
  checks the reply's chat and endpoint identity, and bounds the projected
  workspace-relative paths. The read supplies editor context only and confers
  no file, network, or document-edit authority.
- The [SVG selection tools](desktop/src/main/desktop-selected-svg-selection.ts)
  use one negotiated editor-tool context for an eligible Act text input,
  including queued input. The scope resolves through the exact input and
  owning attachment. The [surface validator](packages/grida-desktop-bridge/src/native-editor-surfaces.ts)
  validates the selection source against the active tab. Slide and board pin
  paths must stay inside their bundle. A dedicated bundle window publishes
  bundle-relative source paths. Main rechecks its directory generation before
  dispatch and before accepting the result, and accepts a root board selection
  only on that route.
  The [renderer owner](editor/scaffolds/desktop/shared/editor-selection.ts)
  captures the active view and exact target at Send. The capture binds the
  content revision of an editable SVG or the board and pin identity of a
  whole document. Main compares the submitted target with the published
  selection before binding the input. A mismatch makes the capture stale,
  including on retry. The renderer checks the capture against the live source
  before dispatch. A board pin exposes bounded read-only inspection. Editable SVG
  selections expose bounded locators and supported editor commands.
  Mutations use editor commands and leave disk writes to Save. Main checks
  the original deadline and [correlated reply](desktop/src/main/native-editor-svg-replies.ts)
  against the captured scope. Cancellation releases the pending reply and
  discards late results. An unverified mutation remains uncertain and is
  never replayed. The transcript marker carries no token and the external
  inventory has no grant.
- The [earlier SVG text binding](desktop/src/main/desktop-selected-svg-text.ts)
  remains available to earlier peers with the original captured text grant.
  Its scoped and bounded replies still require the same admitted frame,
  attachment, and deadline.
- [Workbench presentation](desktop/src/main/desktop-workbench-tools.ts) and
  the [earlier binding](desktop/src/main/desktop-artifact-presentation.ts)
  require a separately issued grant and a subscription from the exact attached
  workbench. Main resolves modern file targets within the captured workspace
  and checks the published view after validation. It sends a bounded internal
  path to the authorized frame. The editor verifies the target and the original
  view before activation. A repeated dispatch recovers the recorded receipt
  without another send. An unconfirmed dispatch stays in the turn's evidence.
  The master permits continuation only for an exact trusted file reveal under
  the captured turn grant.
- The [native text observer](crates/grida-agent/src/acp/live.rs) projects
  assistant text from owned turns on negotiated private stdio. It checks
  attachment before serialization and uses the existing bounded ACP delivery
  window. Losing the observer or falling behind cannot cancel a turn.
- Background attention uses a separate capability on the same private
  connection. The observer identifies the attached chat, turn and verified
  settlement, approval wait or question wait. The
  [Desktop worker owner](desktop/src/main/native-desktop-agent.ts) fences
  delivery and notification clicks by the current account, worker, chat and
  its model connection.
  Both launchers bind [chat navigation](desktop/src/main/desktop-chat-navigation.ts)
  to the same authorized workspace checks for restores, references,
  notification clicks and pop-outs. The isolated launcher admits only its
  current project. The [lifecycle observer](desktop/src/main/chat-lifecycle.ts)
  reports failures by event kind without recording payloads.
  For a successful turn, [Main](desktop/src/main/agent-notifications.ts) can
  show the chat title and a bounded excerpt from that turn’s saved final reply.
  For a question, it can show the chat title and the question from the matching
  open wait. Approval, failure and uncertain outcomes use fixed copy. System
  notification settings control where previews appear. Main routes clicks to
  the authorized workspace. An existing workbench can take
  only its latest pending click from the exact current main frame after it
  connects. Main rechecks the account, source worker, and workspace at take
  and discards pending targets on scope change or renderer teardown. The
  earlier push still supports older renderers. A reopened workspace carries
  the saved model selector in its local URL fragment. Selecting any target
  still requires ordinary workspace and saved-connection admission. Attention
  events are transient and grant no execution, transcript, or filesystem access.
  Development [local chat owners](desktop/src/main/acp-workspace.ts) publish
  the same notification facts directly to Main. The [project binding](desktop/scripts/acp-project.ts)
  checks the directory grant and open wait before showing a preview. A click
  rechecks the signed-in account, registration, directory identity and chat.
  [Reopening](desktop/scripts/home/notification-window.ts) a Videos project
  requires a fresh window grant for the matching scope. The
  [tests](desktop/scripts/home/notification-window.test.ts) cover replacement,
  account changes and admission failure. No local chat ID, prompt or response
  is added to the URL. The existing workspace index can carry a pending
  destination. A read receipt applies only to the selected local chat and
  matching reply revision. It grants no additional access.
- **Saved-chat metadata.** [Native session listing](crates/grida-agent/src/host/catalog.rs)
  and the [dedicated ACP catalog](crates/grida-agent/src/acp/catalog_service.rs)
  expose public workspace chats. The dedicated host reads workspace and store
  pairs from its launcher's private manifest. A caller can narrow that membership
  by workspace. The [SQLite catalog](crates/agent-kit-store-sqlite/src/catalog.rs)
  checks conversation group and active membership before listing or updating a
  read position. Private side chats, delegated sessions and archived chats stay
  outside this view. The [store reader](crates/agent-kit-store-sqlite/src/catalog_reader.rs)
  opens an existing recognized conversation store. Its only chat mutation is a
  read-position update. Acknowledgement must match the current revision and
  reply ID. [Catalog observation](crates/grida-agent/src/acp/catalog_service/observation.rs)
  rechecks membership before emitting an invalidation. Listing and watching
  require no transcript, attachment or execution grant.
- The [Desktop catalog](desktop/src/main/native-desktop-chat-catalog.ts) resolves
  registered workspace IDs to their admitted roots and private state directories.
  [Main's catalog connection](desktop/src/main/live-chat-catalog.ts) publishes
  those pairs and revalidates the workspace roots represented on a page. The
  [IPC adapter](desktop/src/main/chat-catalog-ipc.ts) admits listing and observation
  from authenticated Home and workspace main frames. It revokes access on
  navigation. Listing returns workspace IDs and bounded chat metadata. A
  saved transcript read derives its workspace from the current admitted
  workspace frame and uses the negotiated private stdio catalog. The catalog
  checks conversation membership and reads the bounded page and archive status
  in one read-only snapshot. Main checks the reply belongs to the request and
  rechecks the workspace root and frame before returning it. A read
  acknowledgement or manual unread mark also derives its workspace from the
  admitted workspace frame. [Organizer controls](crates/grida-agent/src/acp/extensions/catalog.rs)
  on the original attached route require an attached chat and its observed
  organizer revision. The [private saved-chat lifecycle route](crates/grida-agent/src/acp/extensions/saved_chats.rs)
  instead verifies the admitted workspace owner, stable chat ID, and revision
  before resolving a detached target. The [native organizer](crates/grida-agent/src/host/catalog/organization.rs)
  fences the verified saved family against new admission during archive.
  [Native process](crates/grida-agent/tests/process/live_catalog.rs),
  [Main catalog](desktop/src/main/live-chat-catalog.test.ts) and
  [IPC](desktop/src/main/chat-catalog-ipc.test.ts) tests cover these boundaries.
- [Saved-chat deletion](crates/grida-agent/src/acp/extensions/deletion.rs)
  requires negotiated private stdio and both observed revisions. The
  original route requires an attached chat. The detached route fences
  observation against the verified saved ID. An exact scope-bound retry can
  recover the retirement receipt.
  A separate negotiated preview captures the exact owned child membership and
  revisions. The [host](crates/grida-agent/src/host/deletion.rs) fences the reviewed
  family under the admission owner, verifies every child belongs to that parent
  and workspace, and rejects outstanding work. SQLite retires the family in one
  transaction. Chat-owned retained
  attachments and working copies are removed from the exact verified private
  directory. Its identity commits with retirement so recovery never selects a
  replacement at the same path. Removal verifies the known directory layout
  and uses pinned descriptors. Unverified removal retains the pending record.
  The connection fences transcript replay, live notification delivery, and
  side chat creation before revoking the deleted attachment. The transaction
  retires SQLite records and their execution identity. Authored files,
  and independently retained chats have separate custody.
  Desktop selects the chat through its exact frame attachment, checks the
  observed execution and catalog revisions, and requests confirmation in a
  [Main-owned bundled dialog](desktop/src/main/chat-deletion-dialog.ts).
  The isolated dialog runs its bundled UI without the application preload.
  Main intercepts its answer and dismisses it when the requesting frame
  navigates. The [saved-chat tool adapter](crates/grida-agent/src/host/chats/lifecycle.rs)
  binds deletion to a single human confirmation of the exact workspace, target,
  revisions, and child basis. The answer follows the private approval channel.
  The [built-host lifecycle tests](crates/grida-agent/tests/process/chats/lifecycle.rs)
  exercise scoped targeting, denial, and exact confirmation under Auto.
  A lost reply reuses the confirmed request. A matching receipt
  revokes every attachment for that exact chat owner, including subscriptions
  and any in-flight load that could reinstall the retired attachment.
- [Native goal controls](crates/grida-agent/src/acp/extensions/goals.rs) require
  version negotiation and session attachment on the existing ACP perimeter.
  The [goal owner](crates/grida-agent/src/host/goals.rs) conditions each
  automatic claim on the captured goal revision, allowance and original
  settings. It revalidates current authority before dispatch. A generated
  turn receives no new access.
  For a manual goal, an explicit idle Resume records authority for one further
  work turn. The existing claim atomically consumes that authority under the
  captured goal revision and allowance; replaying the control cannot create
  another turn. While it is queued, a distinct Resume is refused and the
  pending state is disclosed only to clients that negotiated it. Pause,
  objective changes and Clear invalidate it.
  The [Desktop goal adapter](desktop/src/main/native-agent-goals.ts) retains
  the exact goal, driver, and session revisions behind a frame-scoped token.
  Goal inspection is read-only. Desktop starts work through explicit user
  acceptance of the objective and allowance. Desktop neither negotiates nor
  offers check-ins.
  Revising the objective or criteria uses the same attached observation and
  request identity. The worker cancels any affected owned turn and retains
  its recorded work and allowance.
  Completion confirmation requires a negotiated, attached user control. The
  inspected work turn and objective revision are retained behind the same
  scoped token. The owner commits the exact confirmation only while idle
  with a settled, accounted proposal and preserves its original turn receipt.
  A queued goal retains its start request across restart. The Host refuses
  generic replacement while the goal is queued. Withdrawal uses the original
  input identity and the observed queue revision.
- The [Desktop approval coordinator](desktop/src/main/native-agent-permissions.ts)
  derives a read profile from main-owned workspace selection. An approval
  answer takes a review issued by the coordinator for the exact session,
  turn, wait, and revisions. The process owner's generic RPC methods refuse
  raw approval answers. The typed answer uses private stdio. The [fixtures](desktop/src/main/native-agent-permissions.test.ts)
  exercise a real native read and retry its receipt after a child restart.
  The workspace pane receives a bounded display target and an attachment-local
  review token. Its reply supplies only the token and a decision. Main retains
  the action and revision basis, and navigation invalidates its tokens.
  The [approval prompt](editor/scaffolds/desktop/shared/agent-approval.tsx)
  renders the reason and exact details as text and withholds approval when the
  command scope is incomplete. The [browser cases](editor/scaffolds/desktop/workbench/native-permission-mode.browser.tsx)
  cover inspection in a narrow pane.
- Native chat question tokens are issued separately from approval tokens.
  Main retains the exact wait and session, control, and history revisions.
  An answer cannot grant access. An ordinary queued message cannot answer a
  question. The [native process fixture](desktop/src/main/native-agent-questions.test.ts)
  covers an answer during independent work, a separate queue, and stale replies.
- Native queue edits use the attached frame's observed session revision and
  retained input identities. Main bounds text previews and computes a move's
  full ordering. It rechecks the frame after replacement preflight. Steering
  uses a separate request with the observed turn, control, and history basis.
  The [queue process fixture](desktop/src/main/native-agent-queue.test.ts)
  verifies exact retries, stale revisions, and the queue held after Stop.
- The [Desktop side-chat adapter](desktop/src/main/native-agent-side-chats.ts)
  opens side chats for an attached parent on the private child connection and
  records which session is a side chat of which parent. Each side session is
  an ordinary attachment only of the frame that opened it: the
  [native chat owner](desktop/src/main/native-chat-ipc.ts) adds it to that
  frame's attachments, within the frame's attachment bound, so every chat
  method, delivery and process control takes it under the same exact-frame
  checks, and another frame cannot name it. Loading a side session by its ID
  is refused, notifications never name one, and a side chat opens no side
  chat. Closing or detaching one removes only that side chat; detaching its
  parent, deleting the parent, navigating, or a scope change removes every
  side chat of that parent. Each removal drops the attachment and its
  subscriptions before the child discards the session. Main keeps a side
  session it can name, including one learned by repeating a lost open by its
  request ID, refused for loading until the child confirms its discard, and
  retries an unconfirmed discard until then. A side chat's
  generated title reaches the frame only inside that side chat's own
  snapshot, validated like a catalog title.
- The [Desktop background process adapter](desktop/src/main/native-agent-background-processes.ts)
  lists and stops a chat's kept processes only when the native child
  advertises the capability. Main names the frame's attached chat and checks
  each reply against that exact session. Listings, process IDs and command
  text are bounded, and a stop reply cannot name a process it did not request.
  Listing grants no input, output or execution authority.
- [Native capability host](crates/grida-agent/src/tool_host.rs) and
  [its fixtures](crates/grida-agent/tests/tool_host.rs) bind a tool lease to
  a single capability and endpoint lifetime. The dispatcher checks the
  definition revision, validates arguments before dispatch and correlates the
  result with the original call. Closing the endpoint revokes its grants.
  A missing or mismatched reply retains the original call binding and an
  uncertain outcome. The executor still owns authorization at its boundary,
  including Electron sender validation when it routes to an editor.
- The [MCP listener](crates/grida-agent/src/mcp.rs) and
  [its process fixtures](crates/grida-agent/tests/mcp.rs) bind a separate,
  explicitly enabled local service to a numeric loopback address. It checks
  the exact authority and path, rejects browser origins, and authenticates each
  request before the SDK can route it. It shares one
  [loopback bearer perimeter](crates/grida-agent/src/loopback_bearer.rs) with
  the shared ACP listener, so both apply the same checks. The bearer value is
  removed before dispatch. Discovery and dispatch use only the capability grants
  selected at export startup. The headless and default live profiles select
  one capability each. The explicit browser export selects the reviewed
  browser and workbench catalog independently of chat and provider startup.
  [Main's live export owner](desktop/src/main/native-editor-mcp-export.ts)
  captures a separate private bearer and the exact selected workspace. Only
  its first current, authenticated workbench frame can publish bounded
  workspace-relative paths. Navigation, destruction, sign-out, or identity
  change withdraws the view without retargeting. The [private pipe](crates/grida-agent/src/mcp/editor.rs)
  correlates each read and retires on framing, timeout, or connection failure.
  The [browser MCP adapter](crates/grida-agent/src/mcp/browser.rs) and
  [native editor adapter](crates/grida-agent/src/editor_surfaces/browser.rs)
  use the [shared browser catalog](crates/grida-agent/src/browser_tools.rs)
  and correlate each bounded result with its own call and endpoint.
- The outbound [MCP client](crates/grida-agent/src/mcp_client.rs) captures
  only a trusted source's explicitly selected tools. Its
  [HTTP transport](crates/grida-agent/src/mcp_client/http.rs) sends the
  sensitive bearer only to the configured numeric loopback address and
  path. It bypasses proxies, refuses redirects, and bounds discovery and
  responses. The caller owns trust in the local peer and grants the
  captured lease before model use. Server annotations cannot grant access
  or authorize replay. Loss of a correlated result leaves the call
  uncertain. The [native launch](crates/grida-agent/src/main.rs) selects the
  peer and a separate environment credential before admitting work.
  When an Act turn also has a live editor attachment, the
  [host](crates/grida-agent/src/host.rs) binds each source independently.
  [Tool admission](crates/grida-agent/src/host/permissions.rs) routes by the
  exact captured grant selection, and the inventory rejects duplicate tool
  identities before exposing the tools to the model.
  [Desktop Main](desktop/src/main/native-mcp-launch.ts) enables this path only
  in an explicit disposable Gateway launch. It pins the selected canonical
  workspace identity and the first exact account, organization and origin
  scope. Main reads a bounded owner-only bearer from the protected browser
  profile by descriptor, refuses replacement, and passes it only in the
  selected native child's environment. Renderer, sidecar and command custody
  remain separate. Other supervised profiles fail before discovery.
  [Turn authority](crates/grida-agent/src/host/host_tools.rs) binds the
  selected definitions to the accepted lease and excludes Plan. The opt-in
  native headless operation uses the same definition and execution as the
  standalone MCP host. It reports unavailable presentation and carries no
  filesystem or editor authority. A replacement MCP connection cannot
  resume retained tool authority. Shutdown closes the tool owners before
  draining owned turns. The
  [transport fixtures](crates/grida-agent/tests/mcp_client.rs) and
  [launch fixtures](crates/grida-agent/tests/process/outbound_mcp.rs)
  exercise the native server and an independent peer.
- [Private subagent controls](crates/grida-agent/src/acp/extensions/subagents.rs)
  require an attached parent and a trusted opt-in launch. The
  [host](crates/grida-agent/src/host/subagents.rs) rechecks the child's
  retained parent link and verified provider scope before new delivery.
  Discovery reads only the attached parent's bounded catalog and validates
  each retained parent link before returning names and IDs. Inspection binds
  the selected input and result to the same observed child turn. Work
  assignments also require the exact settled sponsoring turn. Informational
  messages retain their own receipts and wait for an approved assignment to
  claim them as attributed user data. Message delivery and exact receipt retry
  leave execution unchanged. Pause, Resume, Steer, and Stop target an exact
  child turn and use the ordinary revision checks. Stop atomically holds the child queue. Resume,
  queue release and Steer revalidate provider continuity. Child creation holds
  the session admission lock through the parent check and durable insertion.
  The [allocation policy](crates/grida-agent-master/src/subagents.rs)
  binds a work reservation to the ordinary durable claim. Manually created named assignments
  receive no workspace, tool, or delegation grants. The
  [process fixtures](crates/grida-agent/tests/process/subagents.rs) check
  attachment scope, restart, exact result attribution, and allowance reuse.
- [General delegation](crates/grida-agent/src/host/delegation.rs) is a separate
  operation-owned worker profile, not a widening of manual children or reviewers.
  New ordinary Act intake captures its exact product policy and bounded allowance.
  Each spawn operation admits one child under its original provider and permission
  capture; replay reconciles that child instead of repeating admission. Native
  tools and skills are explicitly rebound to the child; live editor handles,
  settings writes, extra approval and recursive delegation are unavailable.
  Ask remains a refusal in the worker, never an automatic grant. Worker-owned
  process capability ends with the assignment. A required private completion
  check records retirement before success; fallback and explicit Stop also
  request cleanup. Collection is observational and cannot manufacture
  verification from an empty process table after restart. Task status and
  resource retirement are distinct receipts. Parent controls
  fence admission and propagate to owned children, preserving independent pause.
  [Worker authority tests](crates/grida-agent/src/host/delegation/tests.rs) and
  [built-process cases](crates/grida-agent/tests/process/delegation.rs) cover
  captured authority, neutral artifact work and read-only/Ask boundaries.
  The [master policy](crates/grida-agent-master/src/delegation.rs) accepts
  completion evidence only from its exact captured tools and live grants,
  correlated by child, accepted input and execution turn.
- A sponsored child profile binds one funded slot to an exact source turn
  and tool operation. Starting that child checks the admitted operation's
  definition, arguments, grant, and attempt. The
  [claim transaction](crates/agent-kit-store-sqlite/src/lib.rs)
  verifies current source ownership and controls before admitting a worker.
  The child uses the captured model and operating regime with a separate text
  assignment and does not automatically inherit the parent transcript. A new
  anonymous ordinary review may
  receive a child-bound read-only grant for the already-allowed primary directory.
  It receives no additional-directory grant, commands, writes, approvals, or
  delegation. Existing protected-path rules still apply within the primary tree.
  Goal-funded, named, and older text-only work retain their original scope.
  The host verifies the retained parent, profile and directory identity again
  on recovery. Exact start retries observe the
  retained assignment without redispatch. Parent Pause and Stop, including
  cancellation and shutdown, apply through the
  [operation pair transaction](crates/agent-kit-store-sqlite/src/control_pair.rs),
  which verifies the exact child claim or fences the absent slot. The
  child's product state distinguishes independent and ancestor pause causes.
  The [native host](crates/grida-agent/src/host/sponsorship.rs) returns the
  committed receipt on exact retries without advancing either control.
  Parent Resume commits the related disposition with the parent lease.
  An independent child Pause remains in force. A reopened child reclaims
  its own lease from the related receipt's exact binding and driver revision.
  Current launch and provider authority are checked before dispatch. A later
  paired Pause or Stop fences an earlier wake. Replaying a committed Resume
  can recover readiness after a lost response or process restart.
- A named Goal reviewer is an existing child of the attached parent and
  shares its funded review slot. [Goal admission](crates/grida-agent/src/host/goals.rs)
  checks ownership and captured provider authority. The [named assignment owner](crates/grida-agent/src/host/sponsorship/named.rs)
  binds the Goal revision, parent turn, child input and exact child turn.
  The existing claim transaction consumes the slot and the child's
  allocation together. Paired controls and late accounting follow that
  assignment, with ordinary child work retaining separate accounting.
- [Ultra](crates/grida-agent/src/host/sponsorship.rs) captures the
  separate parent and child allowances with the accepted input. Only that
  turn receives the exact review start and collection grants. The start
  uses the active parent attempt and current controls. Recovery can observe
  the originally admitted child without launching another. The
  [collection tool](crates/grida-agent/src/host/sponsorship/collection.rs)
  verifies the parent operation, accepted child input and exact child turn.
  It returns a bounded excerpt of verified findings, or a disposition without
  findings, and leaves child execution unchanged.
  [Private ACP](crates/grida-agent/src/acp/extensions.rs) accepts an explicit
  effort only when the trusted launch supports sponsorship and the client
  negotiated the capability. Changed effort cannot reuse an accepted input
  or revision request. Queue edits retain accepted effort and steering keeps
  the current turn's choice.
  Reviewer admission depends on the harness and JSON-tool capability, not the
  provider's identity or an optional wire output-token field. Parent and child
  use the same captured execution and transport. Generation steps, deadlines
  and output-byte limits remain bounded; an omitted provider token cap does
  not promise a remote token or quota ceiling. Real monetary reservations and
  Gateway child receipts retain their separate existing enforcement.
- Native Desktop opts into named children through a trusted launch with the
  captured provider transport, independently of its provider protocol or funding.
  Main derives the sponsor from the exact attached parent observation and
  retains that sponsor for an exact assignment retry. It checks child, input,
  and turn identities before returning bounded assignment
  and result text. A frame receives a control token only for the displayed
  assignment's current turn. Main keeps the child identity and the session,
  control, history, and execution revisions behind the token. Pause, Resume,
  Steer, and Stop revalidate the exact attachment before dispatch and after
  settlement. An exact retry uses the original request identity and basis.
  Informational messages and queue controls use a separate bounded
  child-observation token. Queue mutations use the captured revision and
  selected input identity. The message result echoes the retained input
  and text without dispatching an assignment.
  [Launch](desktop/src/main/native-desktop-agent.ts),
  [Main adapter](desktop/src/main/native-agent-subagents.ts),
  [IPC](desktop/src/main/native-chat-ipc.ts),
  [bridge projection](packages/grida-desktop-bridge/src/native-subagents.ts).

- Rich child observation uses its own negotiated private capability. The
  [native projection](crates/grida-agent/src/host/subagent_activity.rs) and
  [private protocol](crates/grida-agent/src/acp/extensions/subagent_activity.rs)
  require an attached parent, verify each child's actual parent and hold the
  parent's retirement barrier during reads. Ordinary session loading continues
  to refuse child sessions. Status pages, retained lifecycle events and visible
  conversation pages are bounded; provider reasoning, continuation state and
  credentials are excluded. Actual uncommitted visible text has a bounded
  transient cache and reports missing or shortened progress explicitly.
  The [Main observation adapter](desktop/src/main/native-subagent-activity.ts)
  validates returned parent/child identity, count/event/message limits and
  public fields before projection. Older-page continuations are replaced by
  bounded attachment-local tokens bound to the exact parent session object and
  child. A token from another window, attachment or child grants no read.
  [IPC admission](desktop/src/main/native-chat-ipc.ts) revalidates the current
  frame and attachment after asynchronous reads; the native adapter rechecks
  its own parent attachment and negotiated availability too. These operations
  expose no ordinary child attachment or control token and start no inference,
  recovery or tool work. Existing child controls keep their separate observed
  authority. [Projection and cursor tests](desktop/src/main/native-subagent-activity.test.ts),
  [Main/native execution tests](desktop/src/main/native-agent-activity.test.ts)
  and [public bridge contract tests](packages/grida-desktop-bridge/src/native-subagents.test.ts)
  retain these separate boundaries.

- The [native-chat invoke adapter](desktop/src/bridge/native-chat-invoke.ts)
  preserves canonical machine error identity across Electron's invoke envelope.
  It accepts only the exact envelope for the invoked known native-chat channel
  and a whole bounded ASCII machine code. It never recognizes a substring in
  arbitrary prose, a nested error or an envelope naming a different channel.
  A recognized code crosses as a fresh error without the original stack,
  cause or diagnostic fields; unknown rejections retain their existing meaning.
  This adaptation grants no dispatch or retry authority: the client still
  requires its exact authoritative absence code before retrying an unchanged
  input identity. [Unit tests](desktop/src/bridge/native-chat-invoke.test.ts)
  and the [sandboxed Electron regression](desktop/src/bridge/native-chat-invoke.electron.test.ts)
  with its [isolated fixture](desktop/src/bridge/native-chat-invoke.electron.cjs)
  cover that transport boundary. The [native draft-promotion regression](desktop/src/main/native-chat-draft-promotion.test.ts)
  exercises durable chat and first-input identity independently of this error
  transport adaptation. Preload still exposes the original typed bridge object
  under its existing path guard; optional methods and subscription ownership
  are unchanged.

- Main retires chat attachments and workspace browser guests when navigation
  leaves their scope. The preload resolves late teardown locally once the
  active route has lost the corresponding capability. The
  [Electron navigation regression](desktop/src/bridge/workspace-cleanup.electron.test.ts)
  and its [isolated fixture](desktop/src/bridge/workspace-cleanup.electron.cjs)
  exercise both active-route dispatch and late cleanup after navigation.

- Portable Rust provider contracts: [crates/grida-ai/src/catalogue.rs](crates/grida-ai/src/catalogue.rs),
  [crates/grida-ai/src/discovery.rs](crates/grida-ai/src/discovery.rs),
  [crates/grida-ai/src/input.rs](crates/grida-ai/src/input.rs),
  [crates/grida-ai/src/lib.rs](crates/grida-ai/src/lib.rs),
  [crates/grida-ai/src/media.rs](crates/grida-ai/src/media.rs),
  [crates/grida-ai/src/sse.rs](crates/grida-ai/src/sse.rs),
  [standalone Gateway media](crates/grida-ai/src/standalone.rs),
  [crates/grida-ai/src/tripo.rs](crates/grida-ai/src/tripo.rs).
  These preserve this boundary. Rust conformance adapters, where present, are
  feature-gated and excluded from the distributed executable.

Direct Tripo model generation adds the [SDK client](packages/grida-ai/src/tripo-client.ts),
[validated inputs](packages/grida-ai/src/tripo-inputs.ts), and
[client tests](packages/grida-ai/src/tripo-client.test.ts), plus the
[host route](packages/grida-ai-host/src/http/routes/model-generation.ts),
[wire contract](packages/grida-ai-host/src/protocol/model-generation.ts),
[route tests](packages/grida-ai-host/src/http/routes/model-generation.test.ts), and
[daemon integration tests](packages/grida-ai-host/src/model-generation-daemon.test.ts).
Only the fixed Tripo API origin receives its key; enumerated Tripo asset hosts
use the credential-free download lane. The feature accepts bounded inline
images, never caller-selected URLs, and persists downloaded GLB bytes rather
than expiring provider URLs. Existing auth, Referer, preload and native transport
controls apply to the new route.

The shared SDK rigging boundary additionally binds
[rigging-client.ts](packages/grida-ai/src/rigging-client.ts),
[rigging-inputs.ts](packages/grida-ai/src/rigging-inputs.ts),
[rigging-operations.ts](packages/grida-ai/src/rigging-operations.ts),
[producer tests](packages/grida-ai/src/rigging-client.test.ts), and
[tripo-transport.ts](packages/grida-ai/src/tripo-transport.ts), the internal
upload/task/GLB validation transport shared with model generation.

Mesh rigging keeps structured eligibility separate from media output through
[rigging routes](packages/grida-ai-host/src/http/routes/rigging.ts),
[wire contracts](packages/grida-ai-host/src/protocol/rigging.ts),
[route tests](packages/grida-ai-host/src/http/routes/rigging.test.ts), and
[daemon integration tests](packages/grida-ai-host/src/rigging-daemon.test.ts).
The existing `three_d` capability admits both operations in the media
composition. One operation holds the upload/decode memory reservation
until its result is encoded and saved. No input path or URL grants filesystem or
network access; source GLB bytes are uploaded without mutating saved media.
Native `caps.media.rigging` and both optional bridge methods gate older builds.
Authorized multipart POSTs to the exact Tripo `/v3/files` endpoint receive
a 64 MiB native request allowance (covering the SDK's 60,000,000-byte mesh plus
multipart framing). The separate `provider:tripo-upload` grant admits only
HTTPS PUT to `tripo-data.s3.us-west-2.amazonaws.com`, with an
`application/octet-stream` body of at most 60,000,000 bytes. No Authorization,
cookie or API-key header is permitted, and main refuses every upload redirect.
Other requests keep their 32 MiB cap. Electron main's
64 MiB aggregate upload budget, per-frame bounds and credential-free result
download grants remain enforced.

Funded Tripo uses the same feature routes with explicit `provider: "gg"` and the
composition's existing in-memory GG store, never a BYOK fallback. The SDK owns
the bounded native inputs (20,000,000 bytes per image, 60,000,000 bytes per mesh),
reference preparation, fixed signed PUT and 64 MiB self-contained GLB output.
The hosted server admits already-uploaded file tokens only after verifying its
owner-bound ticket; renderer/native input remains bytes, not provider tokens or
URLs. The direct SDK's separate uploaded-input methods validate exact token/media
type shapes and are unavailable on the GG lane.
`caps.media.tripo_gg` and `caps.media.rigging_gg` distinguish funded-capable builds
from earlier BYOK-capable builds. Bridge dispatch refuses unsupported funding
without switching providers. These additions bind the
[GG SDK adapter](packages/grida-ai/src/gg-tripo.ts),
[adapter tests](packages/grida-ai/src/gg-tripo.test.ts),
[uploaded-input and receipt tests](packages/grida-ai/src/tripo-uploaded.test.ts),
[native funding tests](packages/grida-ai-host/src/http/routes/gg-tripo.test.ts),
[bridge contract](packages/grida-desktop-bridge/src/index.ts) and
[contract tests](packages/grida-desktop-bridge/src/index.test.ts), plus the
[preload](desktop/src/preload.ts) and [preload tests](desktop/src/preload-contract.test.ts).
The [network policy](desktop/src/provider-network-policy.ts),
[sidecar transport](desktop/src/services-sidecar-network.ts),
[main network host](desktop/src/main/provider-network-host.ts) and their respective
[policy](desktop/src/provider-network-policy.test.ts),
[sidecar](desktop/src/services-sidecar-network.test.ts), and
[main](desktop/src/main/provider-network-host.test.ts) tests pin the separate upload grant.

- [Windows credential compatibility tests](packages/grida-daemon/src/secrets-windows.test.ts) and [provider composition tests](packages/grida-ai-host/src/providers/windows-custody.test.ts) — platform-selected host-local custody, preserved OAuth records and keyless GG image resolution, with strict provider failures that never switch the payer to GG. These simulate platform selection with disposable files; they do not certify native Windows ACLs.

- [Public SDK exports](packages/grida-ai/src/index.ts), [operation discovery](packages/grida-ai/src/media-operations.ts), [shared route eligibility](packages/grida-ai/src/media-routes.ts), [input rules](packages/grida-ai/src/media-inputs.ts), and [schema primitives](packages/grida-ai/src/input-schema.ts) — credential-free descriptors and JSON parsing share execution's route and input policy. Discovery neither constructs authority nor promises access. Image count is bounded before key reads or paid submission. [Public discovery tests](packages/grida-ai/src/media-operations.test.ts) and [native parser parity tests](packages/grida-ai/src/media-input-parity.test.ts) pin those boundaries.

Today:

- [Media server entry](packages/grida-ai-host/src/media-server.ts), [shared host composition](packages/grida-ai-host/src/media-host.ts), [media server tests](packages/grida-ai-host/src/media-server.test.ts), and [built-entry isolation tests](packages/grida-ai-host/src/media-server-isolation.test.ts) — the media composition mounts existing routes behind the daemon perimeter and receives the same narrow credential, provider-HTTP and media-persistence capabilities. It adds no query-string credential, native-provider route or command executor; endpoint-provider routes mount only when the host opts in. It is the only daemon tenant.
- [Media tenant wiring tests](packages/grida-ai-host/src/media-tenant-wiring.test.ts) — every generation route group receives the same host media service; music receives no BYOK store and the ElevenLabs groups receive no GG authority.
- [Desktop composition](desktop/src/sidecar/daemon.ts) and [its tests](desktop/src/sidecar/daemon.test.ts) — select retained services before loading the server; their option types admit only disabled or native-chat service modes. Native OAuth lives in its dedicated host; no command executor is supplied to the retained service. The [supervisor tests](desktop/src/main/services-sidecar-supervisor.test.ts) pin disabled-mode argv and the absence of scratch preparation while retaining the outer network fence.
- An admitted [native preview](desktop/src/main/native-desktop-profile.ts)
  excludes known Grida homes and installed Desktop data from
  workspace and standalone document admission and the retained sidecar's read
  and write scope. The [file registry](packages/grida-daemon/src/files/registry.ts)
  rechecks those exclusions for retained document IDs and refuses hard-linked
  files in this profile. The exclusions use known launch paths.
- An ordinary macOS launch with the agent disabled can register
  selected SVGs through [Main's file owner](desktop/src/main/workspace-media-access.ts).
  The exact file and its parent identity constrain the native read and save
  worker. Known agent roots, Desktop stores, the media root and packaged
  resources stay excluded. The file-only preload argument grants neither a native chat
  binding nor durable chat identity.
- The ordinary native-chat launch uses that same selected SVG owner with
  private Main-owned document identity receipts. A selected document frame can
  attach only its exact rootless chat and captured text selection; it receives
  no surrounding-directory or general filesystem authority. Disabled-agent
  startup retains its file-only behavior.
- The [native chat store](desktop/src/main/native-chat-store.ts) takes its
  path facts from the primary app's [sidecar supervisor](desktop/src/main/services-sidecar-supervisor.ts),
  which fixes them before any retained service starts. Its
  [retained sidecar composition](desktop/src/sidecar/daemon.ts) provides media
  and configured endpoint settings without a chat or command tenant. The store
  lives under the browser profile apart from the agent data, provider home and
  media root. Its one ownership record binds those path facts; it refuses state
  it did not record, a record with other fields, or a store recorded for other
  profile paths. Each workspace store binds the
  selected workspace identity and canonical root in a private directory.
  [Fixtures](desktop/src/main/native-chat-store.test.ts) exercise refused
  state, credential overlap and workspace isolation with real native processes.
- The [native workspace inventory](crates/grida-agent/src/permissions.rs)
  offers commands for ordinary text reads in a primary directory with
  unconditional read command authority. A command with `input_file` can
  receive one bounded UTF-8 file as stdin in an eligible narrow read profile.
  This uses an independent named-directory or exact-file grant. The host
  requires an explicit directory and relative path. The default disk-read
  profile uses ordinary command scope for disk reads. An outside-project
  approval binds the file identity and version. The source stays with the host.
  The command runs in finite, offline, read-only confinement at the primary
  root. Its authority permits private scratch and withholds terminal input,
  background yield, and workspace writes. A retained input keeps the original
  tool inventory and permission capture.
- The [native Plan regime](crates/grida-agent/src/host.rs) selects investigation
  tools under the existing read grants and withholds working-copy mutation,
  settings changes and timers. A Plan command requires the captured read
  command grant and a [confined execution scope](crates/grida-agent/src/permissions.rs).
  It follows the launch profile's captured disk-read posture and keeps the
  profile's protected-path exclusions. It writes only to private scratch and
  runs without network or elevation. The host applies that boundary under
  Full access as well. The durable input captures the regime and read policy.
  Queue edits and restart cannot widen Plan to Act. A Plan launch can observe or stop retained
  Act work and refuses to resume it.
  [Regime process tests](crates/grida-agent/tests/process/operating_regime.rs)
  cover queue edit, restart and separate Act submission.
  [Command process tests](crates/grida-agent/tests/process/approvals.rs)
  cover Plan command admission and confinement.
- The native [turn summary](crates/grida-agent/src/acp/extensions/summaries.rs) requires a negotiated capability and an attached chat. It reads the exact settled turn and projects bounded plain text, tool disposition counts, unresolved counts, check statuses, whether independent review findings were collected, and provider-reported token subtotals in a fixed set of categories. Raw operations, arguments, child identities, provider state, and attempt-level usage attribution stay in the host.
- [Native goal host](crates/grida-agent/src/host/goals.rs) binds goal tools to the exact session, reserved turn, and goal revision. The tools read captured goal metadata or record a proposal. Their grant cannot authorize workspace, command, or provider operations. Explicit goal acceptance retains the selected permissions and uses the ordinary queue and turn owner.
- An Ultra Goal draws its review share from the existing Goal reservation.
  [Funding observation](crates/grida-agent/src/host/sponsorship/funding.rs)
  verifies the same parent operation and child input as review collection,
  then reads recorded attempts from the exact child turn. The Goal host
  retains unresolved allowance and reconciles definite late work against the
  current driver-state revision. While a funded turn owns work, the client
  uses the paired task controls for Pause, Resume and Stop. [Process fixtures](crates/grida-agent/tests/process/goals/funding.rs)
  verify allowance, held usage, restart and control behavior.
- On supported native connections whose worker negotiates review, Desktop can
  offer an Ultra Goal and explicitly
  reconcile a held review through the [attached Goal inspection](desktop/src/main/native-agent-goals.ts).
  The negotiated [native control](crates/grida-agent/src/acp/extensions/goals.rs)
  binds the exact objective basis, revisions and reserved turn to an account-only
  receipt. A stale inspection or unverified outcome cannot release held steps.
- The optional [Goal file verifier](crates/grida-agent/src/goal_verification.rs)
  matches each configured criterion to its complete native read under the
  exact recorded turn grant. The launch profile bounds and binds the rules to
  the captured authority. The [Master](crates/grida-agent-master/src/goals/settlement.rs)
  gives the model bounded references to verified operations and independently
  checks the cited evidence at settlement. [Built fixtures](crates/grida-agent/tests/process/goals/verification.rs)
  cover mismatched criteria, paths and bytes, and retained observations after restart.
- The native [wake-up ACP extension](crates/grida-agent/src/acp/extensions/wakeups.rs) requires private stdio, a negotiated capability, and an attached session. The [timer host](crates/grida-agent/src/host/wakeups.rs) binds an explicit opt-in to its admitted turn, resolves the exact wait, and uses ordinary continuation authority. Restart recovery requires a separate identified request. [Process tests](crates/grida-agent/tests/process/wakeups.rs) cover private scope, ownership, cancellation, and restart.
- Private [Goal Start](crates/grida-agent/src/acp/extensions/goals.rs) can opt
  into one check-in for its first Standard Act reservation. The
  [Goal host](crates/grida-agent/src/host/goals.rs) binds the opt-in to the
  accepted input. Goal Resume signals the timer after its durable control
  commits.
  Cancellation still requires exact explicit continuation. Automatic Goal
  follow-ups use the remaining allowance and receive no timer grant from the
  original input.
- Native [completion checks](crates/grida-agent/src/host/completion_checks.rs)
  require trusted launch selection and an exact turn-bound grant. The built-in
  text check uses only the bounded recorded answer. An optional command in the
  [launch profile](crates/grida-agent/src/launch_permissions.rs) runs in Act under
  the existing read-only primary scope and no-network [command supervisor](crates/grida-agent/src/command.rs).
  It receives literal arguments and bounded event input without inherited
  credentials. [Native preparation](crates/agent-kit-sandbox/src/native.rs)
  verifies the reviewed digest against the bound executable identity. The
  [executable custody check](crates/agent-kit-sandbox/src/native/reviewed.rs)
  requires an unprivileged launch and proves the canonical system executable
  and its ancestors are root-owned, without non-owner write access or extended
  ACLs. A separate unprivileged profile cannot use its write grant to modify
  these bytes. Both checks stay outside the model's tool inventory. A trusted
  hook-only profile also withholds the general command offer and its grant.
  The private check retains the same sandbox and cleanup owner. A trusted
  `beforeTool` profile can also require the private [pre-tool check](crates/grida-agent/src/host/before_tool.rs)
  for an Act command after permission and before the target attempt. It receives
  the bounded validated command arguments: the command line, working directory,
  terminal choice and access. Later process input is not checked. The check
  cannot grant the target authority.
  An unconfirmed check blocks later admissions in the same turn after it is observed; effects
  already admitted can finish. This profile supports Standard Act Goals;
  Plan and Ultra Goals remain unavailable.
  [Process tests](crates/grida-agent/tests/process/hooks.rs) cover hook-only
  launch, refusal of a matching user-owned program, launch changes,
  interruption, and exact retained attempts.
- [Private side-chat controls](crates/grida-agent/src/acp/extensions/side_chats.rs)
  are offered only on private stdio, require negotiation and an attached
  parent, and attach the side chat only to the opening connection; another
  connection cannot load it. The [side-chat owner](crates/grida-agent/src/host/side_chats.rs)
  forks the parent's committed history through the ordinary
  [fork lowering](crates/grida-agent-master/src/conversation_seed.rs), which
  excludes source system instructions, tool payloads, reasoning and provider
  continuation state. A side chat is an ordinary session under the parent's
  execution, workspace and captured permission profile, so it gains no
  authority the parent lacks; approval `ask` rules still ask. Its writes and
  commands are not structurally blocked: the
  [side-chat policy](crates/grida-agent-master/src/side_chat.rs) and history
  boundary steer the model away from mutation unless the person asks, and
  only the permission profile bounds what a tool may do. The host refuses
  delegation, subagents, goals, wake-ups, forks, nested side chats,
  manual compaction and catalog changes for a side session where each is
  admitted; automatic compaction may summarize only the inherited history,
  before the first side turn, and the boundary follows that summary. The host
  rejects a retained side input that carries any refused option. The inherited
  history is model context only: replay, transcript windows, history pages and
  revision targets of a side session begin after it, and leave out the summary
  of a compacted copy, so a side chat never re-presents the parent's
  conversation. A parent holds at most eight open side chats and a connection
  thirty-two. Side sessions live in a catalog scope outside every workspace,
  and a side chat's generated title stays on that session's own record,
  readable only through its snapshot on the opening connection. Close, parent deletion,
  connection shutdown and the sweep a host runs before serving cancel their
  work, stop their processes and [discard](crates/agent-kit-store-sqlite/src/deletion.rs)
  their records, spending authority and retained attachments; unconfirmed
  cleanup leaves the session fenced for the next sweep.
  [Process tests](crates/grida-agent/tests/process/side_chats.rs) verify
  private scope, parent permissions and approvals, refusals, the transcript
  beginning at the boundary, the per-parent and per-connection bounds, a
  title kept out of the catalog, and every discard path.
- The [chat title owner](crates/grida-agent/src/host/titles.rs) titles an
  untitled chat from its first request through a temporary host: a separate
  in-memory journal, only the selected inference authority, and tools denied.
  It writes the title only while the chat is
  still untitled at the same catalogue revision, as the chat's own record
  rather than a person's catalog action, so it also titles a side chat that
  refuses those actions. A client opts in at launch.
  The [process test](crates/grida-agent/tests/process/catalog.rs) verifies a
  tool-free title request and that a rename is never replaced.
- [Desktop media startup proof](desktop/src/sidecar/media-startup.test.ts), [build fixture](desktop/src/sidecar/testing/media-startup-build.mjs), and [runtime guard](desktop/src/sidecar/testing/media-startup-guard.cjs) — actual Vite sidecar output, private framed provider/control traffic and main-transferred loopback sockets, with synthetic BYOK/GG responses and owned temporary state. Import/network tripwires and absent chat/scratch files test startup isolation; they are not an OS-sandbox, installed-app or provider integration certification.
- The isolated native Desktop profile gives Main sole ownership of
  `recent.json` in its private browser directory. Its recents IPC uses the
  current authenticated top-level frame. Paths are remembered metadata and
  document admission remains separate. The retained sidecar withholds its
  recents routes and denies file contents and mutation under the browser
  directory. Compatibility launches retain the daemon store. Native startup
  leaves the legacy store in its original location.
- The isolated native Desktop profile registers workspaces through the
  [Main catalog](desktop/src/main/native-workspace-catalog.ts). The current
  native folder picker or a Main-owned OS open admits a new directory.
  Reopening a raw renderer-supplied path must match a registered canonical
  path and directory identity. [Project history](desktop/src/main/project-history.ts)
  remembers locations and seeds existing workspace recents on first use. The
  [project opener](desktop/src/main/desktop-projects.ts) resolves recent IDs in
  Main and checks the current target during each open. Only a trusted folder
  selection can register a workspace. Recents and selected files can reuse an
  existing registration through the workspace catalog.
  The catalog lives outside Chromium state under the instance-locked profile.
  Its [bounded reader](packages/grida-daemon/src/workspaces/catalog-reader.ts)
  validates each committed scope and the [directory identity](packages/grida-daemon/src/workspaces/directory-identity.ts).
  The confined compatibility carrier mounts only its guarded file routes
  for that catalog, and the sandbox denies writes to the catalog directory.
  Native chat startup resolves the Main catalog, and the packaged range
  reader opens the exact admitted directory. Existing profiles retain their
  compatibility registry.
- The [native workspace span reader](crates/grida-agent/src/workspace_file.rs)
  binds metadata and output to one descriptor. Its [private process](crates/grida-agent/src/workspace_file/stdio.rs)
  requires the registered directory identity and protected roots before
  opening a file. Bounded chunks recheck the open inode and current grant
  before exposing bytes. [Process tests](crates/grida-agent/tests/workspace_file_process.rs)
  verify exact byte spans, refused paths and read-only Seatbelt composition.
  The [buffered editor reader](desktop/src/main/native-workspace-reads.ts)
  uses the same worker on the qualified packaged native profile. It reads
  only from the catalog's current directory identity, revalidates before
  returning bytes to the attached frame and preserves the descriptor's
  fractional modification time for the existing write precondition.
  The [directory reader](crates/grida-agent/src/workspace_file/directory.rs)
  enumerates one pinned directory without following child symlinks. It verifies
  the directory again before returning the complete bounded listing. Desktop
  uses the same catalog and frame checks as buffered reads.
  Workspace path search reads each exact relative directory through that
  pinned reader, omits symlink entries, and revalidates the registered root
  before returning a bounded list of relative names and kinds.
  The [workspace writer](crates/grida-agent/src/workspace_file/write.rs)
  runs with a separate kernel scope and pins the destination parent. It
  checks the existing target and any supplied fractional modification time
  before atomic replacement. Main holds catalog mutation until the admitted
  save settles and retains ownership if process exit cannot be confirmed.
  The read worker retains its read-only profile.
- The [selected document worker](crates/grida-agent/src/workspace_file/document.rs)
  checks protected paths and the exact canonical file and parent identities.
  Its [Seatbelt owner](desktop/src/main/workspace-file-worker.ts) grants parent
  metadata and one readable file. A save can write only the selected name and
  its one private staging name. The read scope cannot list the parent or read
  sibling content. [Built fixtures](desktop/src/main/selected-document-worker.test.ts)
  cover a direct child of a synthetic home, aliases and replacement, stale
  saves, and streaming above the separate workspace text limit.
  The packaged macOS arm64 native profile registers trusted standalone opens
  in the [Main file owner](desktop/src/main/native-document-files.ts). The
  [IPC handlers](desktop/src/main/ipc-handlers.ts) require the exact assigned
  window, top-level document route and document ID. Navigation revokes the
  active request and invalidates the read basis for saving. Closing a window
  does not release a dispatched save before its child exits. [Owner fixtures](desktop/src/main/native-document-files.test.ts)
  cover retirement and uncertain writes. The [preload](desktop/src/preload.ts)
  advertises its local file capability only at the route with the ID assigned
  to that window by Main.
  The [private document identity store](desktop/src/main/native-document-identities.ts)
  verifies a bounded receipt for the selected path digest and exact file and
  parent identities. Main advances the key after a verified save and checks the
  live file and window owner before returning it. An unverified replacement
  cannot inherit the previous key. File access stays with the exact document
  worker.
- The [native Open Recent menu](desktop/src/menu.ts) and [recent projects palette](editor/scaffolds/desktop/home/recent-projects-command.tsx)
  reopen a saved project through the existing catalog before navigating.
  After authenticated entry admission, native file and catalog opens can
  proceed while the retained sidecar restarts. Other opens still
  require a live sidecar, and initial entry still waits for retained readiness.
  A replaced folder requires a fresh native picker selection. [Menu](desktop/src/menu.test.ts)
  and [Range](desktop/src/main/workspace-media-protocol.test.ts) fixtures
  check refusal and the exact grant after restart.
- [Host media error mapping](packages/grida-ai-host/src/http/routes/media-generation-errors.ts) — callers supply safely projected SDK failures before logging/status adaptation. The mapper logs supplied details and must never receive raw upstream errors; provider details are removed by each operation and route boundary.
- [Shared 3D operations](packages/grida-ai/src/three-d-client.ts) and [endpoint tests](packages/grida-ai/src/three-d-client.test.ts), and [lifecycle tests](packages/grida-ai/src/three-d-lifecycle.test.ts) — three explicit fal model contracts with private input/key snapshots and safe byte-only results. Authenticated queue URLs must use exact `queue.fal.run`; primary GLB downloads use the existing fal asset namespaces without credentials. The shared [media invocation](packages/grida-ai/src/media-request.ts) bounds the ten-minute generation, including key lookup, polling and download. JSON is capped at 1 MiB and GLB at 64 MiB with header/version/length checks; no paid retry, provider URL, raw error or filename reaches the result. The [3D host route](packages/grida-ai-host/src/http/routes/three-d.ts), [its tests](packages/grida-ai-host/src/http/routes/three-d.test.ts), [wire protocol](packages/grida-ai-host/src/protocol/three-d.ts), and [composed-daemon storage proof](packages/grida-ai-host/src/media-daemon.test.ts) retain wire admission, bounded base64 decoding, exclusive generation, fixed filenames and optional receipts. This replaces the former agent `fal-three-d.ts` adapter; it grants no new provider or GG authority.
- [editor/lib/supabase/server.ts](editor/lib/supabase/server.ts) — `createClientFromBearer` (bearer-auth shim for existing private editor routes that allow Desktop-originated calls without browser cookies).
- [Shared provider credential admission](packages/grida-ai/src/provider-credentials.ts)
  and [its tests](packages/grida-ai/src/provider-credentials.test.ts) — pure first-party
  key normalization and explicitly invoked authenticated checks. Checks require an
  injected provider transport, use one fixed HTTPS GET with a ten-second deadline
  and bounded JSON response, reject redirects, and expose only safe result/failure
  codes. They never store credentials or run implicitly before generation. The
  [SDK contract](packages/grida-ai/README.md) records official format evidence,
  permission limits and the separate authority required for future custom endpoints.
- [Shared image operation](packages/grida-ai/src/image-client.ts), [provider HTTP](packages/grida-ai/src/http.ts), [BYOK image adapters](packages/grida-ai/src/image-byok.ts), [GG request helpers](packages/grida-ai/src/gg.ts), [URL admission tests](packages/grida-ai/src/gg.test.ts), [GG image adapter](packages/grida-ai/src/image-gg.ts), and [provider entry](packages/grida-ai/src/providers.ts) — caller-selected provider authority, live credential reads, distinct request/download lanes, and safe image outcomes. The operation never retries a failed paid batch; requested multiple images may require multiple provider-sized batches. Existing agent imports delegate to these owners. The [SDK contract](packages/grida-ai/README.md) defines host responsibilities. [Image operation tests](packages/grida-ai/src/image-client.test.ts) and [download tests](packages/grida-ai/src/http.test.ts) pin credential isolation, safe failures and bounded asset reads. The [queue and URL helpers](packages/grida-ai/src/fetch-helpers.ts), [their tests](packages/grida-ai/src/fetch-helpers.test.ts), and [BYOK adapter tests](packages/grida-ai/src/image-byok.test.ts) preserve provider-owned polling and credential-free result downloads.
- [HTTP image adapter tests](packages/grida-ai-host/src/http/routes/images.test.ts) — existing admission and host persistence around the shared operation, reference capability before file reads, safe host failures, and no paid retry.
- [Shared video operation](packages/grida-ai/src/video-client.ts), [provider adapters](packages/grida-ai/src/video-models.ts), and [bounded invocation](packages/grida-ai/src/media-request.ts) — video resolution and execution without host types. One submission uses the selected provider and a private invocation credential; a changed key cannot retarget an accepted job. The exact fal `fal-ai/veo3.1/lite/image-to-video` binding admits one HTTPS frame or PNG/JPEG/WebP bytes up to 8,000,000 bytes. Shared native/JSON rules expose that exact capability, bound base64 before decoding, snapshot bytes before credential lookup, and reject unsupported representations/options before generation authority. Its private adapter creates a bounded inline data URL and maps accepted numeric duration/dimensions to the documented fal wire. Other bindings retain HTTPS-only frame inputs; no filesystem read, upload route or new host grant is added. Submission, polling and result reads share a deadline and cancellation. Provider-owned URL restrictions and separate request/download lanes remain enforced; all result representations are bounded before bytes reach the host. HTTP admission, base64 wire responses and media persistence remain in the [video route](packages/grida-ai-host/src/http/routes/video.ts), with a thin [resolver adapter](packages/grida-ai-host/src/providers/resolve-video.ts). This replaces the former agent `video-byok.ts` owner. [Operation tests](packages/grida-ai/src/video-client.test.ts) pin provider wires, image input bounds/snapshots, credentials, cancellation, deadlines, hostile results and safe failures; [route tests](packages/grida-ai-host/src/http/routes/video.test.ts) pin the host contract.
- [Shared music operation](packages/grida-ai/src/music-client.ts) and [its tests](packages/grida-ai/src/music-client.test.ts) — GG-only text-to-music with no BYOK credential capability or direct Replicate access. Current operation metadata selects a supported JSON contract; the scoped token stays on the Grida API submission and original-job status requests. Result MP3 bytes use only the credential-free, host-authorized asset lane. The shared [media invocation](packages/grida-ai/src/media-request.ts) bounds its lifetime and response reads; only bounded MP3 bytes and MIME type leave the operation, and download failure never resubmits generation. The [music route](packages/grida-ai-host/src/http/routes/music.ts) retains HTTP admission, canonical filenames and optional root-level storage receipts, pinned by [route tests](packages/grida-ai-host/src/http/routes/music.test.ts). This replaces the former agent `gg-media.ts` music adapter.
- [Shared sound-effect operation](packages/grida-ai/src/sound-effect-client.ts) and [its tests](packages/grida-ai/src/sound-effect-client.test.ts) — the existing ElevenLabs BYOK model uses one fixed provider endpoint and a live key from the host's narrow reader. No GG credential or download destination is available. The shared [media invocation](packages/grida-ai/src/media-request.ts) bounds credential lookup, response reads and cancellation; only nonempty MP3 bytes within 16 MiB and a MIME type leave the operation. The [sound-effects route](packages/grida-ai-host/src/http/routes/sound-effects.ts) and [its tests](packages/grida-ai-host/src/http/routes/sound-effects.test.ts) retain admission, missing-key status, wire encoding, filenames and optional root-level receipts. Safe failures omit credential and upstream details. This replaces the former agent `elevenlabs-sound-effects.ts` adapter.
- [Standalone package proof](scripts/ai-local/proof.mjs), [cleanup/report tests](scripts/ai-local/proof.test.mjs), [runtime guard](scripts/ai-local/network.cjs), [image consumer](scripts/ai-local/consumer.mjs), [video consumer](scripts/ai-local/video-consumer.mjs), [music consumer](scripts/ai-local/music-consumer.mjs), [sound-effect consumer](scripts/ai-local/sound-effect-consumer.mjs), [speech and voice consumer](scripts/ai-local/text-to-speech-consumer.mjs), [3D consumer](scripts/ai-local/three-d-consumer.mjs), and [guide](scripts/ai-local/README.md) — packed public exports with only declared production dependencies, synthetic transports, and guarded ambient network/credential/state access. No Grida host is installed or started.
- [packages/grida-daemon/src/path-contains.ts](packages/grida-daemon/src/path-contains.ts) — shared `path.sep`-prefix containment used by the media store's containment asserts, protected-root overlap checks, and `createProject`'s managed-root assert (one source so the discipline can't drift).
- [packages/grida-daemon/src/media.ts](packages/grida-daemon/src/media.ts) and [protocol/resources.ts](packages/grida-daemon/src/protocol/resources.ts) — host-rooted durable binary-media store and its path-free DTO vocabulary. Entries use opaque UUID directories, validated single-segment filenames and MIME types, owner-only atomic writes with metadata committed last, bounded whole-file reads (64 MiB), descriptor-relative realpath containment, exact-root symlink refusal, and `O_NOFOLLOW` file handles. Save admission is serialized per store instance and refuses new items past 512 committed records or 4 GiB logical bytes; it never evicts published media. Corrupt or incomplete entries fail independently. Native path resolution exists only on the Node-only server export and is omitted from the tenant's persistence-only `DaemonServices.media` view; there is no media HTTP route or generic renderer filesystem capability.
- [packages/grida-ai-host/src/http/routes/generated-media-persistence.ts](packages/grida-ai-host/src/http/routes/generated-media-persistence.ts), [images.ts](packages/grida-ai-host/src/http/routes/images.ts), [video.ts](packages/grida-ai-host/src/http/routes/video.ts), [three-d.ts](packages/grida-ai-host/src/http/routes/three-d.ts), [music.ts](packages/grida-ai-host/src/http/routes/music.ts), [sound-effects.ts](packages/grida-ai-host/src/http/routes/sound-effects.ts), and [text-to-speech.ts](packages/grida-ai-host/src/http/routes/text-to-speech.ts) — generated image/video/3D/music/sound-effect/speech bytes are best-effort persisted through the optional host media service. Only a neutral filename, MIME type, and bytes enter the store: prompts, provider/model identity, credentials, and native paths do not. Text-to-speech voice discovery additionally projects upstream rows to bounded `{ voice_id, name }` values. A persistence failure is reduced to a generic warning and cannot discard or replace the already-generated response.
- [Shared text-to-speech operation](packages/grida-ai/src/text-to-speech-client.ts), [speech tests](packages/grida-ai/src/text-to-speech-client.test.ts), and [voice discovery tests](packages/grida-ai/src/text-to-speech-voices.test.ts) — exact-origin ElevenLabs BYOK speech and bounded voice discovery. Generation validates text and one encoded voice path segment before submission; listing keeps one key snapshot across bounded pages and projects only IDs/names. The existing [media invocation](packages/grida-ai/src/media-request.ts) bounds key lookup, provider requests and result reads. Nonempty MP3 output is capped at 16 MiB; no GG or download authority is available. Safe failures retain actionable provider denial without upstream bodies or credentials. The [text-to-speech routes](packages/grida-ai-host/src/http/routes/text-to-speech.ts) and [their tests](packages/grida-ai-host/src/http/routes/text-to-speech.test.ts) retain admission, wire/status adaptation and optional root-level receipts. This replaces the former agent `elevenlabs-text-to-speech.ts` adapter.
- [packages/grida-daemon/src/workspaces.ts](packages/grida-daemon/src/workspaces.ts) — opened workspace registry and root canonicalization.
- [packages/grida-daemon/src/workspaces/fs.ts](packages/grida-daemon/src/workspaces/fs.ts) — guarded file operations over a containment **scope** (a `{ id, root }`: the workspace or the session scratch directory). Every read and write realpath-checks containment to that scope's root. The streamed-media export (`openFile`) resolves containment once and pins the read to a contained file descriptor opened with `O_NOFOLLOW`. It streams in bounded chunks without a whole-file limit. Generic text and default byte reads have a 1 MiB limit. The buffered workspace-resource route has a separate 8 MiB limit.
- [SVG document admission](packages/grida-daemon/src/files/svg-document.ts) limits registered standalone SVG documents and explicit workspace SVG document reads to 8 MiB. Workspace admission requires a `.svg` path and uses the existing containment or native worker checks. The compatibility reader checks the size and reads bounded bytes from the same descriptor. Native readers check worker metadata before allocating a buffer or requesting bytes. Size errors expose only the byte counts and, for a registered document, its basename.
- [packages/grida-daemon/src/http/routes/workspaces.ts](packages/grida-daemon/src/http/routes/workspaces.ts) — `/workspaces/*` registry + fs routes, including the streamed, Range-aware `GET /workspaces/file` that the `grida-workspace://` scheme proxies to. Same Auth/Origin/Referer guards as the base64 readers; containment via `workspaceFs`.
- [Workspace media protocol](desktop/src/main/workspace-media-protocol.ts), [shared display URLs](desktop/src/bridge/workspace-media.ts), [Main registration](desktop/src/main/workspace-media-registry.ts), [profile selection](desktop/src/main/workspace-media-access.ts), [read worker owner](desktop/src/main/workspace-file-worker.ts) and [route tests](desktop/src/main/workspace-media-protocol.test.ts) — the `grida-workspace://` handler selects the compatibility proxy or an exact native registered directory. The native worker receives one range over private pipes with no network or fork grant, and Main bounds children until process close. The [shared Range response](packages/grida-daemon/src/http/workspace-file-response.ts) formats an already authorized byte reader.
- `desktop/src/preload.ts` exposes fixed channels through `contextBridge` on allowlisted bundled Desktop documents. Main owns the daemon credential and uses the [media transport](packages/grida-ai-host/src/media-transport.ts). Retained media IPC accepts opaque IDs and returns path-free descriptors and bounded bytes.
- [packages/grida-desktop-bridge/src/index.ts](packages/grida-desktop-bridge/src/index.ts) — renderer-safe bridge protocol and DTO vocabulary, including the optional path-free media library contract.
- `desktop/src/bridge/contract.ts` — Desktop-local IPC channel vocabulary plus re-export of the renderer-safe bridge contract.
- `desktop/src/window.ts` — blocks exposed desktop windows from navigating outside `/desktop/*`; injects non-secret preload arguments.
- `desktop/src/services-sidecar.ts` — retained-service entrypoint; Main is its sole spawner, and it accepts only main-transferred daemon sockets.
- `desktop/src/services-sidecar-daemon-sockets.ts` — injects only validated, already-connected socket capabilities into the unbound HTTP server; it exposes no listen, bind, connect, or target-selection operation.
- `desktop/src/services-sidecar-channel.ts`, `provider-network-policy.ts`, and `services-sidecar-network.ts` — strict private stdio framing, destination/header policy and the sidecar's explicit provider/provider-asset transport client. The channel carries no host command lane: `command.*` frames are unknown types, and malformed or unknown frames fail the channel.
- `desktop/src/main/services-sidecar-socket-host.ts` — owns the exact loopback listener, pauses accepted sockets, rejects non-loopback peers, and transfers the bounded connected capability over per-spawn Node IPC.
- `desktop/src/main/provider-network-host.ts` and `provider-network-authority.ts` — main-owned Chromium network execution, bounded response streaming, redirect/route reauthorization and per-spawn built-in/custom grant state. Main executes no command for the sidecar; native model commands run in the Rust host.
- `desktop/src/main/voice.ts` and `voice-microphone.ts` — Main-owned Voice key encryption and provider-bound GPT-Transcribe requests. Microphone requests require the admitted composer and a configured Voice provider.
- `packages/grida-ai/src/gpt-transcription.ts` — provider-specific recording encoding and bounded transcript decoding over a host-supplied transport.
- `desktop/src/main/provider-endpoint-consent.ts` — protected Main-owned durable endpoint receipts, explicit Save consent, exact binding restoration, non-minting discovery and serialized revocation. [Consent cases](desktop/src/main/provider-endpoint-consent.test.ts) and [startup cases](desktop/src/main/provider-endpoint-startup.test.ts) pin persistence and ordinary startup/restart wiring; adjacent authority, supervisor and [Settings IPC cases](desktop/src/main/settings-ipc.test.ts) pin transport ACK and frame admission.
- The [finite command supervisor](crates/grida-agent/src/command.rs) runs reviewed hook and completion checks. It retains the authorized scope, owns cleanup across runtime cancellation, and reconciles the original attempt.
- Model commands run through the [chat process store](crates/grida-agent/src/processes.rs) and its [command tools](crates/grida-agent/src/processes/tools.rs). Each launch uses the approved scope and captured environment; later input reaches only that chat's own processes. Stop, eviction, deletion, scope lifetime and shutdown end them; a changed permission profile governs only later launches, and unverified cleanup is reported at shutdown. The [native session](crates/agent-kit-sandbox/src/native/session.rs) and [trusted helper](crates/agent-kit-sandbox/src/helper.rs) end a session at its scope deadline, on stop or handle drop, and when its owner disappears. The [private process controls](crates/grida-agent/src/acp/extensions/processes.rs) list and stop processes only for an attached chat on a negotiated private connection. [Command tests](crates/grida-agent/tests/commands.rs), [process tests](crates/grida-agent/tests/process/processes.rs) and [native sandbox tests](crates/agent-kit-sandbox/tests/native.rs) cover this boundary.
- The [confined ACP turn driver](crates/grida-agent/src/acp/external.rs) is
  selected only by a trusted embedding. It requires a reviewed executable and
  revalidates the exact prompt grant before dispatch. The sandbox's bounded
  stdio carries no inherited credentials or ambient network grant. Peer
  callbacks cannot confer permissions, file access, or terminal access.
  The owned worker retains the turn lease through process cleanup. A retained
  handoff without a receipt cannot cause automatic replay. [Native peer and
  SQLite fixtures](crates/grida-agent/tests/external_acp.rs) exercise this boundary.
  The [headless launcher](crates/grida-agent/src/process/external.rs) selects
  an owner-private profile and pins one read-only workspace. The state,
  profile, and private Grida roots are outside the peer grant. It claims the
  turn before publishing acceptance and verifies settlement against that
  same SQLite store. The native fixture also exercises this built entrypoint.
  The [installed CLI route](crates/grida-cli/src/agent.rs) uses that same
  launcher before opening account or provider authority. The explicit profile
  selects the reviewed system executable, scope, and helper.
  The [Desktop external run owner](desktop/src/main/native-external-runs.ts)
  accepts a private Linux launch profile, checks the registered directory
  identity, and pins the helper and system bubblewrap. An installed preview
  requires an administrator-owned copy matching the packaged helper's
  digest. The peer's runtime is limited to its reviewed executable and the
  fixed glibc loader and library roots. The package tree remains protected.
  Desktop records each
  request identity before dispatch, sends the prompt on private stdin with a
  cleared environment, and keeps replacement blocked until the prior owned
  work has a verified cleanup receipt or evidence it did not dispatch.
  [Main subprocess fixtures](desktop/src/main/native-external-runs.test.ts)
  cover exact retries, Stop, frame withdrawal, and recovery of missing replies.
  Desktop composes this owner after the primary instance admits an isolated
  Linux native profile. The [native workspace catalog](desktop/src/main/native-workspace-catalog.ts)
  reserves dedicated peer scratch against ordinary workspace grants. It checks
  the exact scratch identity and keeps existing custody denials for the peer.
  Forget waits for the selected owner to drain before withdrawing the workspace.
  The optional [Desktop bridge](packages/grida-desktop-bridge/src/native-external-agent.ts)
  exposes status, identified text submission, and Stop.
  [Main IPC](desktop/src/main/native-external-run-ipc.ts) restricts the capability
  to the selected authenticated workspace frame and its exact observed run.
  Navigation withdraws the observation and closes pending admission.
- The native [permission owner](crates/grida-agent/src/permissions.rs) resolves an explicit host profile, binds a durable decision to one action and its captured scope, and fences revocation at command spawn. [Sandbox preparation](crates/agent-kit-sandbox/src/native.rs) checks the exact opened directory and captures executable and scope identity. [Native permission tests](crates/grida-agent/tests/permissions.rs) cover decline, restart, identity changes and revocation.
- The native [approval extension](crates/grida-agent/src/acp/extensions/approvals.rs) requires the private supervising stdio client for answers. Attached shared clients can read pending approvals. The [host](crates/grida-agent/src/host/permissions.rs) checks the retained action and revisions and holds the execution slot while a reviewed hook check's command cleanup is pending; unverified hook cleanup stops automatic queue advancement. Model command processes belong to their chat and do not hold the slot; deletion and host shutdown clean them up. [Process tests](crates/grida-agent/tests/process/approvals.rs) cover private review, restart, exact retries, cancellation, and confined command dispatch.
- Trusted launch configuration can select [automatic review](crates/grida-agent/src/host/approval_review.rs) for one exact file read already governed by `ask`. The [review policy](crates/grida-agent-master/src/approval_review.rs) bounds the evidence and gives the selected provider no tools, absolute root, or file content. Only a valid retained result on the same action, scope, control, and history basis can answer the ordinary pending approval. Manual decisions and current file grants still govern. The host filters reviewer output before the public stream. [Built tests](crates/grida-agent/tests/process/approvals/reviewer.rs) cover exact scope, manual precedence, restart, and interruption.
- In per-chat Auto mode the [review coordinator](crates/grida-agent/src/host/approval_review.rs) binds a private provider dispatch to the exact action. The [investigation](crates/grida-agent/src/host/approval_review/investigation.rs) offers the [confined shell](crates/grida-agent/src/permissions/review_shell.rs) when the turn captured the necessary grant, or the [bounded file reader](crates/grida-agent/src/permissions/review_files.rs) when only a file read is available. The [review session](crates/grida-agent/src/host/approval_review/session.rs) and [private checkpoint store](crates/agent-kit-store-sqlite/src/checkpoint.rs) bind retained evidence to one chat, history view and compatible permissions and model settings. Only a durably answered trunk review can publish its next checkpoint. [Store cases](crates/agent-kit-store-sqlite/tests/store/checkpoint.rs) and [host cases](crates/grida-agent/tests/process/approvals/reviewer.rs) cover recovery, ownership and retired context.
- The [native ACP confinement fixtures](crates/grida-agent/tests/process/approvals/confinement.rs) retarget a folder alias into a protected root during approval and verify both direct and aliased reads and writes are refused under Seatbelt or bubblewrap. The Linux cases probe socket denial inside the command namespace and verify detached work stops, retaining explicit uncertainty when native cleanup cannot be confirmed.
- Each [shared ACP listener](crates/grida-agent/src/acp/websocket.rs) has one bearer and one trusted Host. Deploy independent authorities as separate processes with separate private state, listener tokens, provider grants and workspace profiles. The [built deployment fixtures](crates/grida-agent/tests/process/approvals/deployments.rs) exercise cross-token and cross-session refusal, duplicate state ownership, separate provider routing, and concurrent native command scopes. Whole-host containment depends on the deployment's own filesystem and network isolation.
- The native [workspace bindings](crates/grida-agent/src/workspace.rs) and [retained input store](crates/grida-agent/src/scratch.rs) separate captured locations from current grants and enforce supplied protected roots. Working-copy receipts retain their source identity. [Workspace tests](crates/grida-agent/tests/workspace.rs) and [scratch tests](crates/grida-agent/tests/scratch.rs) exercise replacement, traversal, private publication and restart.
- On a profile with image-bearing tool results, [workspace image inspection](crates/grida-agent/src/file_tools/native.rs) uses the ordinary exact read grant. The captured legacy definition retains PNG/256 KiB behavior; the new captured definition accepts bounded PNG/JPEG/WebP/GIF preparation. Both retain source/version checks and correlation between the tool result and the next provider request. [Later context](crates/grida-agent/src/host/history.rs) identifies elided pixels. [Process regressions](crates/grida-agent/tests/process/images.rs) and [raster cases](crates/grida-agent/tests/process/raster_images.rs) cover source replacement, decline, aliases, retained bytes and old definition reconstruction.
- The legacy inline-PNG [ACP input path](crates/grida-agent/src/acp.rs) and [queue handlers](crates/grida-agent/src/acp/extensions/lifecycle.rs) accept image bytes only from attached private stdio clients with a supported provider profile. The [image host](crates/grida-agent/src/host/images.rs) validates the PNG and retains it outside the authored workspace. The [Responses adapter](crates/agent-kit-providers/src/responses.rs) and [compatible adapter](crates/agent-kit-providers/src/openai.rs) resolve the exact original only for admitted provider requests. The [compatible profile](crates/grida-agent/src/http.rs) requires a listed model whose OpenRouter binding declares PNG input, the canonical OpenRouter route, and the saved credential source. [Process tests](crates/grida-agent/tests/process/images.rs) exercise queue restart, byte identity, and shared client refusal. The [saved-provider fixture](desktop/src/main/native-desktop-agent.test.ts) checks exact PNG egress and refusal on unsupported profiles using synthetic credentials and responses.
- The trusted [embedded run](crates/grida-agent/src/process.rs) can supply one explicit local PNG argument. The [image host](crates/grida-agent/src/host/images.rs) opens a bounded regular file without following a final symlink, checks the opened version, and validates it before input acceptance. A run with no selected project uses a private empty context identity and grants no project access. The [built fixture](crates/grida-agent/tests/process/images.rs) reopens the exact crop and verifies the original file bytes and directory contents.
- The Desktop PNG picker supplies bytes from a selected browser file. [Main](desktop/src/main/native-agent-chat.ts) checks the private child's advertised image capability, exact chat attachment, byte limit, and PNG signature. The bridge carries image bytes only. The [Desktop process fixture](desktop/src/main/native-agent-images.test.ts) exercises exact retry, queued-image preservation, and both native admission paths.
- Desktop selected-file intake carries one bounded byte buffer and a display name through the [path-scoped preload](desktop/src/preload.ts) and [attached chat IPC](desktop/src/main/native-chat-ipc.ts). [Main](desktop/src/main/native-agent-chat.ts) validates the name and bytes and rechecks the attachment after submission. The [private ACP routes](crates/grida-agent/src/acp/extensions.rs) require negotiated selected-file intake and verify the bounded payload before staging it. This creates no filesystem path or workspace grant. The retained file tool may disclose only its structured inspection result and a requested bounded excerpt. [Built process fixtures](desktop/src/main/native-agent-images.test.ts) verify queue identity, no implicit upload, restart, and no provider replay.
- Standard [ACP embedded resources](crates/grida-agent/src/acp.rs) use the same selected-file owner on an attached private stdio connection. The supplied bytes enter the retained store and the URI contributes only a sanitized display name. Separate grants govern any later file or network access. [Built process fixtures](crates/grida-agent/tests/process/retained_files.rs) cover byte identity, scope refusal, and retry after restart.
- [Library selection](crates/grida-agent/src/acp/extensions/library.rs) requires an attached private stdio client, negotiated inspection and answer operations, and consent on the identified input. The [host](crates/grida-agent/src/host/library.rs) checks the session, turn, wait and revision basis before retaining one bounded PNG under that chat. It commits the exact choice before continuation can resolve the image. The host performs no catalog fetch, accepts no path or URL, and issues no new filesystem grant. Later model context keeps the text result without the pixels. [Built process fixtures](crates/grida-agent/tests/process/images.rs) cover the exact answer and restart path.
- The negotiated Library reference path records an ordered catalog selection before resolving a wait. [Native authorization](crates/grida-agent/src/host/library/open.rs) checks that the exact reference belongs to the admitted turn, checks the captured digest when one is available, and rechecks the turn after the read. [Main](desktop/src/main/native-library-references.ts) resolves only catalog UUIDs through the fixed Library service under the worker’s account scope. Raster originals cross through private selected-image custody. Catalog links and preview metadata carry no filesystem or network authority. The preview bridge reads a bounded Library-generated thumbnail by UUID and delivers it to the requesting Desktop frame.
- The native host enables compatible PNG tool results only for the [OpenRouter PNG profile](crates/grida-agent/src/http.rs). The [adapter](crates/agent-kit-providers/src/openai.rs) validates the tool reply sequence, resolves retained bytes within its request bounds, and correlates the image to its reply in the same provider request. The [built child and Main egress fixture](desktop/src/main/native-desktop-agent.test.ts) verifies the saved key, exact route and one copy of the selected image in the continued request.
- [Desktop IPC](desktop/src/main/native-chat-ipc.ts) admits the Library interaction only from the exact workbench route and its attached frame. Main maps an opaque review ID to the captured session, turn, wait and revision basis. The renderer passes catalog references, a legacy catalog ID with bounded PNG bytes, or a skip. Main canonicalizes reference metadata and rechecks the frame on return. [IPC fixtures](desktop/src/main/native-chat-ipc.test.ts) cover navigation and attempts to use another attachment's review.
- [Native image generation](crates/grida-agent/src/host/image_generation.rs) requires the negotiated private Desktop supervisor and a saved OpenRouter or Vercel connection. [Main](desktop/src/main/native-image-generation.ts) captures the curated model, provider variant, and background capability. On the retained service path, each call supplies a fresh proof from the worker's current captured key. The [retained service](packages/grida-ai-host/src/http/routes/images.ts) checks that proof against the key it returns to the image operation, including at dispatch. The proof stays outside the model request and the journal. Replies carry only a bounded receipt, a known generation without retention, or a failure disposition. Cancellation addresses the exact reverse request. The host ends the turn after an unverified delivery and keeps any established generation facts in the summary. [Built worker fixture](desktop/src/main/native-media-generation.integration.test.ts) exercises the captured route, restart, and Stop.
- A negotiated generation reference is available for a Library-enabled Act input on the OpenRouter PNG profile. The [selection owner](crates/grida-agent/src/host/library.rs) verifies the exact current turn's successful Library operation, answer, and retained digest. Main accepts one bounded PNG under the existing private capability, and the [retained service](packages/grida-ai-host/src/http/routes/images.ts) verifies the captured provider variant and constructs the inline image input. The tool grants no path or URL access. [Built worker fixture](desktop/src/main/native-media-generation.integration.test.ts) covers pause, reopen, and prior-turn refusal.
- [Hosted media](crates/grida-agent/src/host/image_generation/hosted.rs) uses a durable native invocation ID and the chat’s captured binding. Its recovery request can observe and collect that invocation. It cannot start a new submission.
- A separately negotiated attachment reference binds one exact PNG from the current Act submission to the OpenRouter image route. The [native host](crates/grida-agent/src/host/image_generation.rs) verifies the retained source and bytes before the reverse request. [Main](desktop/src/main/native-image-generation.ts) requires a [focused workbench confirmation](desktop/src/main/native-workspace-review.ts) before dispatch. Declining or revoking a review before dispatch sends no image request. Previous turn context and generic file attachments supply no generation reference authority. [Built worker fixture](desktop/src/main/native-media-generation.integration.test.ts) covers decline, exact transfer, and prior-turn refusal after reopen.
- A separately negotiated workspace reference starts with a [native file capture](crates/grida-agent/src/file_tools/native.rs) under the primary workspace's read grant. The capture refuses aliased paths and retains the exact PNG. The [generation owner](crates/grida-agent/src/host/image_generation/workspace_reference.rs) verifies the active turn, read grant, capture operation, typed receipt, and retained bytes. [Main](desktop/src/main/native-image-generation.ts) reviews the captured source in the focused workbench and keeps its path out of the image service request. [Built worker fixture](desktop/src/main/native-workspace-image-reference.integration.test.ts) verifies source replacement while paused, exact transfer after reopen, and prior-turn refusal.
- [Generated image placement](crates/grida-agent/src/host/image_generation/placement.rs) requires an ordinary Act turn and a verified generation receipt from the same chat. [Main](desktop/src/main/native-image-placement.ts) binds the requested relative path to the selected workspace and existing parent identity, checks the retained bytes against the receipt, and calls the [scoped file worker](crates/grida-agent/src/workspace_file/write.rs) after a native confirmation on the focused workbench. Navigation, teardown, or exact request cancellation revokes the approval. Publication creates one new file atomically. An existing identical regular file can satisfy a retry, while a different file or an aliased destination stays untouched. The artifact stays in Recents after placement fails. [Built worker fixture](desktop/src/main/native-image-placement.integration.test.ts) covers a conflicting destination and reuse of the retained bytes after reopen.
- The native [image crop tool](crates/grida-agent/src/host/image_tools.rs) receives a turn-bound grant to the most recent retained model image owned by the chat; new raster crops use its prepared PNG. [Tool authority](crates/grida-agent/src/host/permissions.rs) checks that grant independently from workspace permissions. The [scratch owner](crates/grida-agent/src/scratch.rs) verifies the retained image digest and working-copy receipt before bounded, atomic replacement. The crop result exposes the copy identity and digest. [Process tests](crates/grida-agent/tests/process/images.rs) verify restart retention, missing-copy refusal, chat isolation, and untouched project files.
- The source-built [file intake](crates/grida-agent/src/host/selected_file.rs)
  reads only the selected regular file through a pinned descriptor. The
  [retained owner](crates/grida-agent/src/host/retained_inputs.rs) retains the
  original and a separate byte-exact copy before acceptance. The
  [inspection tool](crates/grida-agent/src/host/retained_file.rs) grants only
  the accepted task a bounded read of that copy, without a filesystem path
  argument or workspace authority. The provider receives display metadata and
  may request a bounded text excerpt through the tool. [Process fixtures](crates/grida-agent/tests/process/retained_files.rs)
  verify isolation, restart and refusal after loss of either copy.
- Bundled skills are compiled into the native host, so no file exists for the
  agent's file tools to read and none is extracted or granted. The
  [bundled skill reader](crates/grida-agent/src/host/bundled_skills.rs)
  resolves a bundled skill only inside the turn's captured listing. For a new
  extension member it checks the captured owner, local name and document revision.
  The lookup reads compiled text and accepts no filesystem path. [Tool
  authority](crates/grida-agent/src/host/permissions.rs) checks its turn-bound
  grant independently from workspace permissions, and project skills in the
  same listing are read with the ordinary file tools under the existing
  grants. [Process fixtures](crates/grida-agent/tests/process/skills.rs)
  cover the read and the refusal of an unlisted name.
- The native [artifact read](crates/grida-agent/src/acp/extensions/summaries.rs) requires negotiated private stdio and an exact attached session. It returns a bounded PNG only when the settled turn's successful crop receipt matches the existing private scratch bytes. The read uses pinned descriptors, creates no files, and exposes no path, digest, or unrelated tool output. [Process tests](crates/grida-agent/tests/process/images.rs) cover reopen, a replaced or missing copy, and refusal across sessions and shared connections.
- The Desktop [artifact IPC](desktop/src/main/native-chat-ipc.ts) admits only an artifact listed for the same attachment's latest observed finished turn. Main rechecks the frame, chat, and observation after the read. The [PNG response validator](desktop/src/main/native-agent-artifacts.ts) validates the bounded byte response against the selected descriptor and returns only bytes. The [Desktop fixture](desktop/src/main/native-agent-images.test.ts) verifies restart recovery and missing-file refusal through the built native child.
- Queued input inspection uses the separately negotiated private [native routes](crates/grida-agent/src/acp/extensions/input_images.rs). The [host](crates/grida-agent/src/host/images.rs) verifies the exact retained input and owning attachment with the observed queue revision or open checkout before and after reading bytes. Each chunk is at most 256 KiB and its original is bounded to 20 MiB. Claimed, withdrawn, replaced, stale and foreign inputs reject without dispatch or mutation. [Main's queued display owner](desktop/src/main/native-queued-messages.ts) replaces hidden transport URIs with bounded opaque selectors scoped to the session, input and queue revision or checkout identity. [IPC](desktop/src/main/native-chat-ipc.ts) additionally rechecks the initiating frame and latest observation after delivery. The existing input inspection reports factual text-only eligibility, so rendering an image does not permit text replacement to discard it. [Native process fixtures](crates/grida-agent/tests/process/raster_images.rs), [Main decoder fixtures](desktop/src/main/native-queued-messages.test.ts) and [IPC fixtures](desktop/src/main/native-chat-ipc.test.ts) cover scope, revocation, bounded bytes and observational behavior.
- The [retained file exporter](desktop/src/main/retained-file-export.ts) publishes a new file exclusively from bounded retained bytes. A window-owned chooser supplies the destination to Main. The chat caller supplies only its attachment, observation and artifact identities, and the Tools caller supplies only its media item ID. Main rechecks the initiating scope before publication. Existing destination files and the retained result remain available after a failed copy.
- The native [read-only file adapters](crates/grida-agent/src/file_tools.rs) revalidate the turn's selected directory against current grants and protected roots. [Native path opening](crates/grida-agent/src/file_tools/native.rs) uses pinned directory handles and refuses link traversal. [File tool tests](crates/grida-agent/tests/file_tools.rs) cover grant revocation and protected files.
- The [settings owner](crates/grida-agent/src/configuration.rs) validates the global config and serializes managed writes. The [Settings writer](desktop/src/main/native-agent-config.ts) rechecks renderer authority before confirming the native write. [Permission admission](crates/grida-agent/src/permissions.rs) gives restricted tools only their current workspace or exact-file grants. [Native configuration tests](crates/grida-agent/tests/process/configuration.rs) and [approval process tests](crates/grida-agent/tests/process/approvals.rs) cover global loading and restricted access. [Settings writer tests](desktop/src/main/native-agent-config.test.ts) cover native confirmation and frame revocation.
- The native [history extension](crates/grida-agent/src/acp/extensions/history.rs) requires a negotiated operation and an attached source session. The [host](crates/grida-agent/src/host/history.rs) binds a derivation to committed history and keeps a fork in the source workspace. The [portable projection](crates/grida-agent-master/src/conversation_seed.rs) copies visible text with omission evidence and keeps raw tool data, provider state, and grants out of the seed. An edit target resolves the visible anchor to the exact first text submission of a turn within the attached chat. A same-chat revision references only the original turns visible before that anchor. Replay remains attached to that chat. Earlier views can contribute recorded review outcomes. Reconsideration stays scoped to the current view. The replacement uses its own captured execution authority and applies the selected route’s ordinary history projection. The host takes any passive message context for the edit from that same accepted submission. Inherited context from another chat cannot authorize a source input read. [Native process tests](crates/grida-agent/tests/process/history.rs) cover attachment, source ownership, and fresh tool permissions.
- Desktop's [bounded transcript read](desktop/src/main/native-agent-chat.ts) rechecks the frame's exact attachment through [Main IPC](desktop/src/main/native-chat-ipc.ts), correlates chunks to the current read, and caps buffered text. The [ACP handler](crates/grida-agent/src/acp.rs) requires the negotiated capability, an attached chat, and its workspace. Cursors select only the attached chat's current history view. Reading grants no execution authority.
- The [conversation outline](crates/grida-agent/src/host/history/outline.rs) uses the same visible history as replay. The [history index](crates/agent-kit-store-sqlite/src/history/index.rs) binds cursors to the session and current view. [Catalog reads](crates/agent-kit-store-sqlite/src/catalog_reader.rs) verify workspace membership in the read transaction.
- `desktop/src/main/sidecar-sandbox-policy.ts` — binds Desktop's strict sandbox posture for the retained sidecar on the daemon's own policy frame: empty direct external egress (no development baseline and no agent provider hosts), host-routed provider HTTP, no generic local bind/connect authority, and an exact read/write grant for the long-lived sidecar's app-managed media root.
- `desktop/src/main/services-sidecar-supervisor.ts` — generates the per-spawn password; spawns/supervises the daemon sidecar; captures the native retained-service scope; owns both private channels, forwards the one main-owned media-root fact, and grants no direct provider networking. Windows retains explicitly unconfined non-agent compatibility services with native chat unavailable.
- `desktop/src/main/retained-service-sandbox.ts` and its tests — shell-free Seatbelt or bubblewrap launch, executable identity recheck, literal/canonical protected paths, native-ABI seccomp, inherited IPC, denied new sockets and safe owned mask cleanup. Actual macOS and unprivileged Linux ARM64 fixtures cover filesystem denial and Main-transferred connected sockets. Native setup failure has no unconfined fallback on macOS/Linux.
- `desktop/src/main/desktop-entry-window.ts` — owns the exact bridge-attached entry window and admits auxiliary native windows only while the authenticated main role is active. Committed quit revokes renderer admission and invalidates queued or in-flight entry reconciliation. The Grida-account transition is additionally bound by GRIDA-SEC-005.
- `desktop/src/main/protocol-router.ts` — deep-link protocol guard; the auth callback arm is bound by GRIDA-SEC-005.
- `desktop/src/main/desktop-profile.ts` and `desktop/src/main/media-host.ts` — one media root resolved by Main for the launch and its purpose-scoped adapter. The renderer can list, read, reveal, or save a copy by opaque item ID, or open the fixed library folder. Paths and filesystem details stay in Main. Whole-file reads are serialized, save-copy admits one active picker, and the recent view is capped at 20 records.
- `desktop/src/main/ipc-handlers.ts`, `desktop/src/main/ipc-sender.ts`, and `desktop/src/main/ipc-admission.ts` — validate sender frame, window role, pathname and channel before executing OS capabilities. Diagnostics redact URL credentials, query and fragment. Sign-in and onboarding use closed entry-role allowlists. Media library channels require the exact main-role `/desktop/tools` route. Save-copy revokes its admission on main-frame navigation or teardown and rechecks it after the picker and before publication. Custom endpoint changes require the exact Settings main frame; explicit Connect/Save records full-destination consent in protected Main state.
- `desktop/src/main/desktop-projects.ts` — resolves project locations and keeps registered workspace reopens distinct from explicit folder selections.
- `packages/grida-daemon/src/daemon-server.ts` — lifecycle owner for the same guarded Hono app in either loopback-listening or socketless host-delivered `fetch(Request)` mode; shutdown cancels and joins active response streams.
- `packages/grida-daemon/src/http/server.ts` — daemon route registration and the `DaemonTenant` seam behind shared guards; the media tenant from `packages/grida-ai-host/src/media-server.ts` is the only tenant.
- `packages/grida-ai-host/src/http/routes/secrets.ts` — BYOK key presence/set/delete route group; no key-read route.
- `packages/grida-daemon/src/transport.ts` — Basic Auth signing, fetch plumbing, typed HTTP errors, and the daemon route methods; `packages/grida-ai-host/src/media-transport.ts` — the media tenant client extending it.
- `packages/grida-daemon/src/http/auth.ts` — Basic Auth middleware; the header is the only credential carriage. [Guard tests](packages/grida-daemon/src/http/auth.test.ts) and the [browser perimeter harness](packages/grida-daemon/src/http/perimeter.browser.test.ts) refuse a query-string credential.
- `packages/grida-daemon/src/http/origin.ts` — Origin allowlist and host-declared Referer-path guard.
- `packages/grida-daemon/src/auth/file.ts` — `auth.json` chmod 0o600 read/write.
- `packages/grida-daemon/src/secrets.ts` — `auth.json`-backed BYOK key store; exposes only `has`, `set`, and `delete` to routes.
- `packages/grida-daemon/src/sandbox/policy.ts` — daemon sandbox policy frame (secret-path denies and an optional development-network baseline). Desktop builds the sidecar policy from it directly with the development baseline off and no provider hosts, so direct external networking is absent.
- [Library byte locations](editor/lib/library/storage.ts) and [their tests](editor/lib/library/storage.test.ts) — explicit provider selection and validated first-party image origin used by the CSP's Library `img-src` carve-out. They add no connection or provider authority.
- [editor/lib/desktop/bridge.ts](editor/lib/desktop/bridge.ts) — typed client of `window.grida` + SSR-safe presence detector (`useDesktopBridge`).
- [desktop/src/main/host-apps.ts](desktop/src/main/host-apps.ts) — private desktop UX registry for “Open in…” app detection/opening.
- [Workspace media menu](desktop/src/main/window-context-menu.ts) — Main copies the displayed image at the click position. The [isolated player listener](desktop/src/bridge/media-player-menu.ts) handles trusted context clicks on custom controls and card backgrounds in the [workspace](desktop/src/preload.ts) and [chat pop-out](desktop/scripts/acp-chat-preload.ts). It passes the player kind and display URL to its own window, with no page bridge method. Main checks the active workspace frame, supported audio or video extension and canonical media URL, optionally with the viewer’s numeric revision. Revealing a file rechecks it through the window’s media protocol before calling the file manager.
- [Workspace audio previews](desktop/src/main/window-media.ts) — The [isolated preload](desktop/src/bridge/workspace-audio-preview.ts) checks the live bundled workspace route on each request, including after navigation from Home. It accepts the display URL of a mounted audio player with a known duration up to 60 seconds. Main accepts one [preview request](desktop/src/bridge/workspace-media.ts) at a time per window from the current workspace frame. It checks the canonical audio URL and registered media scope, bounds the read to a complete file up to 2 MiB and discards stale results. Decoding stays in the preload. The page receives only 72 normalized peaks or an empty result.
- [desktop/src/main/workspace-files.ts](desktop/src/main/workspace-files.ts) — move-to-trash for a workspace entry (file or folder); re-validates that `relPath` resolves inside the workspace root, and isn't the root itself, before `shell.trashItem`.
- [desktop/src/main/terminal-host.ts](desktop/src/main/terminal-host.ts) — human-terminal PTY host: workspace-id-resolved cwd, per-WebContents terminal ownership, per-window PTY cap, kill-on-close; the unsandboxed-by-design surface described under "Human terminal" above.
- [editor/scaffolds/desktop/workbench/terminal-pane.tsx](editor/scaffolds/desktop/workbench/terminal-pane.tsx) — xterm.js view over the `terminal` bridge namespace; renderer side of the human terminal.
- `desktop/src/main.ts` — Electron main entry; acquires the single-instance lock (deferred to `ready` so a secondary instance can forward a macOS `open-file` path via `additionalData` before quitting — before any sidecar/window/IPC is created, preserving the one-sidecar invariant); routes `open-file`/`open-url`/`second-instance` opens.
- [desktop/src/main/open-handoff.ts](desktop/src/main/open-handoff.ts) — pure codec for the secondary→primary "open" forward; tolerant `decode` so a foreign or legacy `second-instance` payload is never mistaken for an open.

The shared provider-file extension also binds
[ProtectedRoots](packages/grida-daemon/src/protected-roots.ts), its
[alias tests](packages/grida-daemon/src/protected-roots.test.ts),
and [file/workspace grant tests](packages/grida-daemon/src/provider-root-grants.test.ts).
The existing file/workspace registries consume this common native gate; GRIDA-SEC-014 records custody and the exact protected-root
wiring. No file grant or cached handle may admit the shared provider subtree.

**What does NOT belong here.** A `secrets.get` method on the bridge.
A bridge installed unconditionally (without `pathname` scoping). A
daemon that binds `0.0.0.0`. An app that loads grida.co's
non-`(desktop)` routes inside the desktop window without revoking the
bridge first. Any IPC handler in Electron main that acts without
checking `event.senderFrame.url`. A `grida://` deep-link handler that
exchanges OAuth codes itself — the exchange belongs to the same-origin
`/desktop/auth/callback` route against the webview-held PKCE verifier
cookie (GRIDA-SEC-005). The fixed `http://localhost` callback for the native
ChatGPT model provider is a separate main-owned ceremony registered under
GRIDA-SEC-008; it must not reuse or widen this Grida-account deep-link arm.

---

### `GRIDA-SEC-005` — Desktop sign-in deep-link boundary

**What it protects.** Desktop sign-in gives the Electron webview a
first-class Supabase **cookie session** — the same session shape as a
browser tab, so every existing cookie-gated route and middleware works
unchanged. The ceremony runs in the system browser (RFC 8252; embedded
webviews are blocked by providers) and returns through the
`grida://auth/callback` deep link. The boundary is the rule that **a
`grida://` deep link is untrusted, world-invokable input: it must never
be able to create, steal, or redirect a session by itself. Main sends the code
to the fixed `/desktop/auth/callback` endpoint, and the cookie-held PKCE
verifier remains the authority for exchange.**

**Vulnerable scenario (prevented).** Custom-protocol URLs are invokable
by any webpage and any local process (`open "grida://…"`). Without the
boundary: (a) login-CSRF — an attacker mints their OWN authorization
code and fires `grida://auth/callback?code=<attacker-code>` at the
victim's app, silently signing the victim into the attacker's account so
later work is saved where the attacker can read it; (b) a phished or
replayed single-use code is redeemed by a party other than the app that
started the flow; (c) the deep link is used as a navigation primitive to
walk the privileged (bridge-attached) window to an attacker-chosen URL.

**Why it's specifically risky here.** The desktop window carries the
`window.grida` bridge (GRIDA-SEC-004), so a navigation primitive fed by
an unauthenticated OS-level input lands directly on the app's most
privileged surface. And the repo is open source — the exact flow shape,
paths, and params are public, so the design must not rely on obscurity.

**How the code prevents it.**

1. **PKCE verifier confined to the Electron cookie jar** —
   [editor/app/desktop/auth/start/route.ts](editor/app/desktop/auth/start/route.ts)
   mints the `@supabase/ssr` code-verifier cookie on a route-handler
   response (the supabase/ssr#55-safe shape) and returns the same-origin
   `/desktop-auth` launch-page URL carrying the `code_challenge`. The
   sign-in method is chosen on that web page
   ([editor/app/(untracked)/desktop-auth/](<editor/app/(untracked)/desktop-auth/page.tsx>)),
   and every method binds its GoTrue flow to the forwarded challenge
   (`host/auth/desktop-auth-flow.ts`, pinned by its test) — so the
   desktop never names a provider, and whatever the method, the
   resulting `code` is exchangeable ONLY with the jar-held verifier: a
   code minted against a _different_ verifier is rejected by GoTrue
   (closes the naive login-CSRF); a phished victim code is single-use,
   expires in 5 minutes, and is useless off-machine without the jar.
2. **The challenge is confidentiality-sensitive in transit** — in this
   design the `code_challenge` doubles as the binding token between "the
   desktop that started this flow" and an acceptable code: an attacker
   who learns a victim's challenge can mint a code bound to it _for the
   attacker's own account_ and fire the deep link at the victim, logging
   the victim into the attacker's account (login-CSRF via challenge
   replay — a _random_ attacker challenge is harmless, but the victim's
   is not). It is unguessable (256-bit) and must not be disclosed, so the
   launch page lives in the analytics-free `(untracked)` route group
   ([editor/app/(untracked)/layout.tsx](<editor/app/(untracked)/layout.tsx>))
   — no Google/Vercel pageview script ever sees its URL — with
   `Referrer-Policy: no-referrer` so the challenge never leaks via a
   `Referer` header either. The insiders redirect target is likewise
   analytics-free (and dev-only). Address-bar / history exposure is
   inherent to any browser OAuth handoff and bounded by the 5-min,
   single-use code; the systematic third-party beacon is what is closed
   here.
3. **Pure, stateless, fixed-target parser** —
   [desktop/src/main/protocol-router.ts](desktop/src/main/protocol-router.ts)
   has no Electron dependency, performs no code exchange, holds no auth state,
   and never searches for or navigates a window. It reduces untrusted protocol
   input to a closed native intent whose target is the constant
   `/desktop/auth/callback` path on the configured editor origin, forwarding
   only the known `code`/`error*` parameters. The route destination stays
   fixed and the parser consumes each URL once.
4. **Exact entry-window ownership** —
   [desktop/src/main/desktop-entry-window.ts](desktop/src/main/desktop-entry-window.ts)
   owns the one canonical sign-in → onboarding → main `BrowserWindow`.
   [desktop/src/main.ts](desktop/src/main.ts) gives the parser's closed callback
   intent only to that controller—never a focused-window, first-window, or
   URL-matched fallback. The controller re-checks the exact configured origin
   and `/desktop/auth/callback` path before Main exchanges the code through
   Chromium's default session. While the entry role is
   booting or sign-in they bypass onboarding and work-file admission. Once
   onboarding or main is active, stale/world-invokable account callbacks are
   ignored so they cannot navigate a live workstation away from user work.
5. **Code exchange through the fixed callback endpoint** —
   [the callback route](editor/app/desktop/auth/callback/route.ts) requires
   Main's `Sec-Grida-Desktop-Account-Session: exchange-code` intent and
   browserless Fetch Metadata. Main sends the single-use code in the POST body
   with Chromium's cookie-held verifier. The route uses the standard Supabase
   exchange and returns a status without navigating a window. The entry
   controller re-probes the cookie session through
   [the account client](desktop/src/main/account-session.ts) and
   [the fixed account endpoint](editor/app/desktop/auth/me/route.ts),
   combines only the resulting `signed-in` / `signed-out` state with native
   non-secret Desktop preferences, and chooses the next role. Before its first
   authenticated role decision, the current controller may load the fixed,
   hidden
   [legacy onboarding migration document](editor/app/desktop/auth/migrate-onboarding/route.ts)
   once, read only the exact former onboarding boolean, persist that result
   and a durable migration marker in native preferences, and remove the
   renderer key best-effort. Renderer storage is never ongoing authority and
   is never consulted again. A transport, redirect, migration-probe,
   upstream-availability, or schema failure fails closed; none is evidence
   that the user is signed out or that migration completed.
6. **Redirect containment; non-navigating sign-out** — the `will-redirect` guard in
   [desktop/src/window.ts](desktop/src/window.ts) holds server 302s to
   the same same-origin `/desktop/*` allowlist as user navigations
   (`will-navigate` does not fire for server redirects, so without the
   hook a redirect chain could walk the bridge-attached window
   off-surface). Blocked redirects are NOT handed to the OS browser.
   Sign-out is the same-origin
   [editor/app/desktop/auth/sign-out/route.ts](editor/app/desktop/auth/sign-out/route.ts):
   navigating the webview to the web `/sign-out` would be blocked and
   `shell.openExternal`'d — logging the user out of their OS browser. The
   desktop route accepts only Electron main's explicit
   `Sec-Grida-Desktop-Account-Session: sign-out` intent accompanied by
   browserless Fetch Metadata (`Sec-Fetch-Site: none`,
   `Sec-Fetch-Mode: no-cors`, `Sec-Fetch-Dest: empty`, and no `Origin`).
   Those `Sec-` headers cannot be authored by renderer fetch/XHR/form/service
   worker code, so a renderer cannot mutate the shared cookie around the
   controller. The route returns only a non-redirecting `204` on success; an
   HTTP response never selects the next native role.
7. **One serialized global sign-out** —
   [desktop/src/main/ipc-handlers.ts](desktop/src/main/ipc-handlers.ts)
   accepts the account sign-out capability only from the exact Settings path,
   then delegates to the entry controller. The controller requires the main
   role and closes every other registered auxiliary window before mutating the
   shared cookie session. If an existing dirty-window close handler keeps any
   auxiliary window alive, sign-out aborts while credentials are still intact.
   Before the cookie mutation starts, the controller synchronously revokes IPC
   admission from every sender. Only after that close phase succeeds does
   [desktop/src/main/account-session.ts](desktop/src/main/account-session.ts)
   POST to the fixed sign-out endpoint, reject redirects or non-success,
   treat that success as the irreversible cookie-mutation authority, and
   transition the same entry window to sign-in. An auxiliary Settings sender
   may stay hidden only long enough for Electron to serialize its successful
   invoke reply; it has no admitted IPC role in that interval and main then
   destroys it. A later account probe cannot roll back cookie deletion or
   leave the UI presenting a confirmed main role.
   Reconciliation that independently discovers signed-out state also clears
   the sidecar's short-lived hosted-account capacity before it hides auxiliary
   surfaces and presents sign-in.
8. **Ceremony in the system browser only** — the launch URL travels
   renderer → `shell.open_external` (http/https-validated IPC); the
   webview never loads a provider page, and the `…://auth/callback`
   redirect is allowlisted in Supabase
   ([supabase/config.toml](supabase/config.toml) locally; the hosted
   project's dashboard in production). The scheme is **per-environment**:
   production returns to `grida://`, while local dev/insiders
   builds register and return to `grida-dev://` — so a machine running
   BOTH a dev build and the installed production Grida never has the two
   fight over one OS handler. The target is chosen from the build channel
   (`process.env.NODE_ENV` in the editor's
   [auth-deeplink.ts](editor/lib/desktop/auth-deeplink.ts);
   `app.isPackaged`/insiders in the desktop's `env.ts`), **never from
   request input**, so it stays a fixed, non-attacker-controllable
   constant. The router
   ([protocol-router.ts](desktop/src/main/protocol-router.ts)) accepts
   either scheme with byte-identical fixed-target behavior; the OS only
   ever delivers a build its own declared scheme.

Chromium holds the durable Desktop account session. The single Voice provider key is
encrypted by Electron in Main-owned Desktop preferences.
Chromium's default session owns the account cookie jar. The current Supabase SSR
helpers do not configure these cookies as HttpOnly; trusted same-origin renderer
code is not excluded from that cookie authority. This boundary relies on the
fixed ceremony, renderer/navigation controls and native capability separation,
not a renderer-inaccessible cookie guarantee;
the entry account client invokes `session.defaultSession.fetch` only for the
two fixed same-origin account routes. Main never reads or exports cookie/token
material, and `DesktopAccountSession` returns only the three-state projection
needed by the entry controller—not the route's account payload. Main persists
non-secret Desktop preferences and the encrypted Voice key separately from the
shared provider credentials.
Its provider
broker does transiently route BYOK/GG request headers and bodies; the sidecar
owns persisted BYOK material and may hold the purpose-scoped, short-lived
hosted-AI token (GRIDA-SEC-006), a memory-only grant. The durable Grida account
session is refreshed by the same `@supabase/ssr` middleware machinery as the
web app. Hosted Account opens in the default session without a preload. The
bundled renderer runs in its own Electron session and requests a
credential-free account projection from Main.

The one-time [renderer migration](desktop/src/main/renderer-draft-migration.ts)
copies allowlisted draft and workspace records between fixed, preload-free
documents. Its [isolated-world code](desktop/src/main/renderer-draft-migration-world.js)
preserves binary attachments and leaves the source available if the copy is
interrupted. Account cookies remain in the default session.

**Files bound by this id.** Run `grep -rn GRIDA-SEC-005 .` to enumerate.

- The [Home development binding](desktop/scripts/home/desktop-agents.ts)
  reads the verified subject from Main and releases local sessions on sign-out
  or loss of main-window admission. The [launch environment](desktop/src/env.ts)
  uses the same profile-defined origin and callback scheme for all agents.
  Local development uses `http://localhost:3000`.

- [Role admission tests](desktop/src/main/ipc-admission.test.ts) keep chat
  operations outside the sign-in and onboarding windows.
- [supabase/config.toml](supabase/config.toml) — redirect allowlist entries: `grida://auth/callback` (production) + `grida-dev://auth/callback` (local dev/insiders). The hosted dashboard allowlists only the production `grida://` target.
- [editor/lib/desktop/auth-deeplink.ts](editor/lib/desktop/auth-deeplink.ts) — the single, per-environment `…://auth/callback` redirect-target constant (build-time, never request input). Must stay aligned with the desktop's `DEEP_LINK_SCHEME` (`desktop/src/env.ts`).
- [editor/app/desktop/auth/start/route.ts](editor/app/desktop/auth/start/route.ts) — PKCE start; verifier cookie + launch-page URL (method-neutral; the desktop never names a provider).
- [editor/app/(untracked)/desktop-auth/page.tsx](<editor/app/(untracked)/desktop-auth/page.tsx>) + [editor/app/(untracked)/layout.tsx](<editor/app/(untracked)/layout.tsx>) — the web launch page and its analytics-free root layout. Shares the sign-in shell ([editor/components/auth/sign-in-shell.tsx](editor/components/auth/sign-in-shell.tsx)) and Google button (`authorize_url` mode); validates the challenge, binds the offered method's GoTrue flow to it, mirrors the web sign-in's insiders routing (`NEXT_PUBLIC_GRIDA_USE_INSIDERS_AUTH` → redirect to the insiders page with the challenge forwarded). Deliberately NOT a `(site)` sibling: `(site)` loads Google/Vercel analytics that would beacon the challenge-bearing URL. The `(untracked)` group must never gain a URL-reporting script.
- [editor/host/auth/desktop-auth-flow.ts](editor/host/auth/desktop-auth-flow.ts) — the flow vocabulary shared by the launch page and the insiders route: challenge validation, challenge-bound authorize/OTP builders, verify-link extraction pinned to the Supabase origin (pinned by `desktop-auth-flow.test.ts`).
- [editor/app/(insiders)/insiders/auth/basic/sign-in/route.ts](<editor/app/(insiders)/insiders/auth/basic/sign-in/route.ts>) (+ the hidden `challenge` passthrough in [basic/page.tsx](<editor/app/(insiders)/insiders/auth/basic/page.tsx>)) — the insiders **email+password** desktop branch: verifies the password exactly like the web insiders flow, then mints the challenge-bound code by firing the GoTrue OTP and consuming the emailed verify link straight from the local Mailpit capture, so the developer keeps email+password and still traverses the production verify → `grida://` → exchange path. A password grant alone can never produce a challenge-bound code (GoTrue returns sessions directly for passwords), which is why the mint rides the OTP-link machinery. Local-only by GRIDA-SEC-002 (`/insiders/*` 404s outside development), which is what makes the Mailpit coupling acceptable (pinned by its `route.test.ts`).
- [editor/app/desktop/auth/callback/route.ts](editor/app/desktop/auth/callback/route.ts) — browserless PKCE exchange using the desktop cookie jar and a fixed POST endpoint with a status-only response.
- [editor/app/desktop/auth/migrate-onboarding/route.ts](editor/app/desktop/auth/migrate-onboarding/route.ts) — returns a fixed, script-free hosted-origin document for Main's one-time onboarding and renderer storage reads. Main controls the migration window and its preload policy.
- [editor/app/desktop/auth/me/route.ts](editor/app/desktop/auth/me/route.ts) — no-store, same-origin account projection; distinguishes upstream unavailability from signed-out state (pinned by `route.test.ts`).
- [editor/lib/desktop/account-session-state.ts](editor/lib/desktop/account-session-state.ts) — shared signed-in/signed-out/unavailable classification for the account projection and protected Desktop server routes; retryable or unclassified auth failures fail closed instead of rendering sign-in (pinned by `account-session-state.test.ts`).
- [editor/app/desktop/auth/sign-out/route.ts](editor/app/desktop/auth/sign-out/route.ts) — native-Fetch-Metadata-gated, non-redirecting sign-out (never renderer-callable and never the web `/sign-out`; pinned by `route.test.ts`).
- [desktop/src/deep-link.ts](desktop/src/deep-link.ts), [desktop/src/env.ts](desktop/src/env.ts), [desktop/forge.config.ts](desktop/forge.config.ts), and [desktop/scripts/prepare-dev-electron-branding.mjs](desktop/scripts/prepare-dev-electron-branding.mjs) — closed per-environment scheme vocabulary and registration; production and local/insiders never contend for one handler.
- [Desktop launch profile](desktop/src/main/desktop-profile.ts) — selects the editor origin and callback scheme from the build channel and sets the development browser profile before Electron initializes the session.
- [desktop/src/main/open-handoff.ts](desktop/src/main/open-handoff.ts) + [desktop/src/main.ts](desktop/src/main.ts) — collect OS/secondary-instance callback URLs, re-validate them through the parser, and deliver the closed intent only to the canonical entry controller.
- [desktop/src/main/protocol-router.ts](desktop/src/main/protocol-router.ts) — stateless auth arm with a fixed target and closed callback parameter allowlist.
- [desktop/src/main/account-session.ts](desktop/src/main/account-session.ts) — fixed-route, redirect-refusing account projection and native-intent sign-out over Chromium's cookie-owning session (pinned by `account-session.test.ts`).
- [Hosted account windows](desktop/src/main/hosted-account-windows.ts) open
  Account and the one-time onboarding migration document in the existing
  default session without a preload or native IPC.
- [Development agent preferences](desktop/scripts/acp-agent-preferences.ts) —
  the [Home entry](desktop/scripts/home/desktop-agents.ts) checks the
  canonical onboarding role before admitting an agent preference request.
  The [tests](desktop/scripts/acp-agent-preferences.test.ts) also cover
  workspace navigation and role changes before a queued write. Choosing an
  agent neither completes onboarding nor changes the account session.
  Signing out or forgetting a workspace revokes the corresponding live chats.
  The [lifetime tests](desktop/scripts/home/desktop-agents.test.ts) check
  that a departing frame loses access immediately and a new attachment
  cannot reuse the history until shutdown or removal finishes.
- [desktop/src/main/desktop-preferences.ts](desktop/src/main/desktop-preferences.ts) — non-secret, versioned native onboarding authority; owns the durable one-time renderer-migration marker, writes are serialized and atomic, future schemas are read-only, and no generic renderer preferences capability exists (pinned by `desktop-preferences.test.ts`).
- [desktop/src/main/desktop-entry-window.ts](desktop/src/main/desktop-entry-window.ts) — exact entry-window ownership, serialized role transitions, one-time fixed-surface onboarding migration, callback re-probe, role-aware blocked-navigation recovery, auxiliary-window admission, and close-before-sign-out ordering (pinned by `desktop-entry-window.test.ts`).
- [desktop/src/main/ipc-handlers.ts](desktop/src/main/ipc-handlers.ts) + [desktop/src/main/ipc-admission.ts](desktop/src/main/ipc-admission.ts) — exact sender/role/path/channel validation for the one native account-sign-out transition and narrow sign-in/onboarding IPC capability sets (pinned by `ipc-admission.test.ts`).
- The [chat catalog IPC adapter](desktop/src/main/chat-catalog-ipc.ts) binds each
  metadata request and observer to the admitted Home or workspace main frame.
  Only a workspace frame can update read positions in its own workspace.
- [desktop/src/window.ts](desktop/src/window.ts) — `will-redirect` guard; `isAllowedNavigation` predicate (pinned by `window.test.ts`).

**What does NOT belong here.** Direct Supabase code exchange in Electron Main.
A PKCE verifier carried on the deep link, the bridge, or argv.
A router that uses a destination taken from deep-link input or forwards
parameters beyond `code` and `error*`. A desktop webview navigation to
`(auth)` routes or the web `/sign-out`. Sidecar- or main-held SESSION
tokens (the scoped hosted-AI token is the one sanctioned exception,
registered under GRIDA-SEC-006 and the GRIDA-SEC-004 hosted-AI
paragraph). The launch page in a route group that loads Google/Vercel
analytics (or any URL-reporting script) — the challenge in its URL is
confidentiality-sensitive, so it stays in `(untracked)`. Provider OAuth for
the native ChatGPT model provider: its fixed localhost callback, sidecar-held
credential, and model egress are the distinct GRIDA-SEC-008 boundary and never
produce a Grida webview cookie session.

---

### `GRIDA-SEC-006` — Hosted-AI scoped-token boundary

The [task spending authority](crates/grida-agent/src/host/spending.rs),
[Goal adapter](crates/grida-agent/src/host/goals.rs),
[private Gateway extension](crates/grida-agent/src/acp/extensions/gateway_billing.rs),
[Desktop egress](desktop/src/main/native-provider-egress.ts), and
[Gateway connection](desktop/src/main/native-gateway-connection.ts) bind optional
Goal ceilings to the existing supervised Gateway principal. The
[capped route](<editor/app/(api)/(public)/api/v1/ai/chat/completions/capped/route.ts>),
[shared request owner](editor/lib/ai/native-chat-route.ts),
[cap parser](editor/lib/ai/gateway-spending.ts), and
[Gateway adapter](editor/lib/ai/gateway-product.ts) require the fixed capped
request contract before dispatch. An older server refuses that route; there is
no uncapped retry. Exact retained allocations cover parent and funded child
inference, including compaction. Unknown outcomes keep their holds after an
execution retry. Chat deletion checks that the owning spending ledger has
settled before retiring it. Paid or unknown external tool lanes are withheld
from capped Goals. Rejected input preflight publishes no allocation; accepted
retries cannot recreate missing authority. Desktop displays this evidence through its
[Goal owner](desktop/src/main/native-agent-goals.ts) and
[exact amount parser](editor/lib/agent-chat/goal-spending.ts).

> **Surface.** This is the **security half of Grida Gateway (GG)** — the
> `token` surface. Every file here carries **both** `GRIDA-SEC-006` and
> its appropriate `GRIDA-GG` surface marker; touching it runs the [`security`](.agents/skills/security/SKILL.md)
> review first, then the [`gg`](.agents/skills/gg/SKILL.md) surface skill.
> The gateway endpoints, the `gg` client provider, and the desktop token
> wiring are the other GG surfaces (`GRIDA-GG: gateway|provider|desktop`),
> governed by the same skill. Domain spec:
> [Hosted AI](https://grida.co/docs/wg/platform/hosted-ai).

**What it protects.** Hosted ("no-BYOK") AI calls from Desktop or an independent native host are
authenticated by a **purpose-scoped, short-lived, org-bound JWT** — and
by nothing else. The `/api/v1/ai/*` endpoints never accept a Supabase
access token, a cookie session, or an API key. Desktop's `/desktop/auth/token`
and native `/api/v1/auth/gg` use one shared mint owner; each requires its own
live account authentication and verified org membership. The
boundary is the rule that **the credential a native process holds for
AI grants only a 15-minute window (with 60 seconds of clock tolerance) of AI calls billed to an org the
user was a member of — and nothing more.**

**Vulnerable scenario (prevented).** A desktop process credential leaks
— a log line, a crash dump, a local proxy, an exfiltrated memory
snapshot. If that credential were the user's Supabase access token, the
attacker gets the user's whole API surface: RLS-scoped database reads,
storage, profile — the account, for up to an hour, renewable if the
refresh token ever traveled with it. With the scoped token the blast
radius is: AI calls, on one org's credit, for the 900-second signed window
plus the accepted 60-second clock tolerance, and the
token is structurally useless everywhere else (audience check) —
Supabase never even sees it.

**Why it's specifically risky here.** The sidecar is a long-lived local
daemon that makes third-party network calls with credentials in memory;
it is exactly the process class where credentials leak. And the desktop
webview session (GRIDA-SEC-005) is a full first-class login — handing
_that_ to the daemon would collapse two carefully separated trust
levels into one.

**How the code prevents it.**

1. **Two authenticated adapters, one mint policy** —
   [editor/app/desktop/auth/token/route.ts](editor/app/desktop/auth/token/route.ts)
   requires `auth.getUser()` and resolves the org through the
   GRIDA-SEC-003 verified resolver (session fallback, or explicit
   `org_id` through `requireOrganizationId` → `assertOrgMember`). The
   route accepts no org header — no new org-id trust input. CSRF is
   bounded by SameSite=Lax auth cookies + same-origin-only readability
   (no CORS on `/desktop/*`). Its Desktop main projection adds the verified
   account subject only for the browserless native intent under GRIDA-SEC-005.
   Native `/api/v1/auth/gg` instead uses GRIDA-SEC-010's
   live OAuth verification and an explicit positive safe-integer organization ID.
   Its fixed membership query retains that exact bearer and filters the verified
   user and organization in the same statement. Unknown/invisible membership is
   denied without a service-role read or browser fallback. Both adapters call
   `gg.mint`: per-user quota → host-owned member lookup → one signer. Neither
   mint reads credits or performs provider/billing work.
2. **Scope is cryptographic, not conventional** —
   [the GG token policy](editor/lib/gg/tokens.ts) signs
   HS256 with a dedicated server-only secret (`GG_TOKEN_SECRET`),
   pins `algorithms: ["HS256"]` (no alg-swap) and `aud: "gg:ai"`.
   A Supabase token fails verification structurally (different keys),
   and this token fails everywhere Supabase tokens are accepted.
3. **15-minute expiry, 60s clock tolerance** — verification requires integer
   issue/expiry claims, a positive window no longer than 900 seconds, and no
   issue time beyond the tolerance. Expiry is the unit of revocation; abandoning
   a leaked token requires no server state.
4. **Fail-closed secret handling** — unset or <32-byte secret →
   `not_configured` → 503. There is no fallback path to a weaker
   credential. Rotation via `GG_TOKEN_SECRET_PREVIOUS`
   is verify-only; signing always uses current. Retire the previous key only
   after the last old-key token's 900-second lifetime plus 60-second tolerance.
5. **Verification is local and exclusive** — every `/api/v1/ai/*`
   handler authenticates via `verifyGgToken` only; none construct a
   Supabase client from the bearer value (`createClientFromBearer` is
   the _other_ pattern, for first-party Supabase tokens on
   `/private/*` routes — grep-able invariant).
6. **Custody doctrine (client half)** — the Desktop media daemon holds the token in
   memory only: never `auth.json`, never disk, never a refresh token.
   Chromium's account session remains the only durable credential
   (GRIDA-SEC-005). Main mints over the fixed authenticated account route and
   hands the grant to the sidecar. The bundled renderer receives expiry and
   organization metadata through admitted IPC. Main orders grant writes and
   clears so a late mint cannot restore a grant after account revocation.
   Provider requests use
   the GRIDA-SEC-004 host transport: Electron main necessarily observes the
   scoped bearer header and request body in transit, but does not retain,
   persist, return, or log them and never receives the durable webview session.
   The [native chat connection](desktop/src/main/native-gateway-connection.ts)
   instead retains its own scoped grant in main memory. It obtains the grant
   from the [account owner](desktop/src/main/account-session.ts) through the
   fixed cookie-authenticated mint. Sign-out and a detected subject change
   invalidate its authority. Refresh retains the same origin, subject, and
   organization. The connector adds the bearer only to the fixed chat route
   through the dedicated provider session. The child receives no bearer or
   account cookie through that connection.
   The reviewed default model may receive a user-selected retained PNG on
   that route. The native resolver verifies its owner, identity, size and
   digest before dispatch. Other Gateway model and origin combinations do
   not gain image input from this profile.
   The connector requests Gateway billing evidence on that same chat POST.
   The [chat route](<editor/app/(api)/(public)/api/v1/ai/chat/completions/route.ts>)
   emits a terminal observation only for an authenticated Gateway execution
   with a matching job request ID. The [native Gateway adapter](crates/grida-agent/src/gg.rs)
   checks that identity against the observed response header and binds the
   evidence to the captured scope. Pending observations carry no amount.
   On opted-in native chat streams, the route bounds the terminal billing
   read and cancels it with the caller. An unavailable read leaves the
   original inference finish and usage intact and a valid receipt pending.
   The early request ID remains available on cancellation, and generic
   compatible endpoints have no Gateway receipt decoder.
   The private [billing lookup](crates/grida-agent/src/acp/extensions/gateway_billing.rs)
   resolves the retained request ID from one attached session's exact
   inference attempt and compares its original authority with the current
   Gateway scope. Main uses the current scoped grant for a bounded fixed
   jobs GET. The response exposes settlement status and a verified amount,
   and leaves the original inference receipt intact.
   Turn summary reads a bounded projection of retained evidence under the
   same scope. The renderer receives local operation and attempt identities.
   An explicit refresh must match an eligible row in the current attachment's
   latest settled turn, its exact funded review, or an indexed child assignment.
   The worker resolves the
   review through the parent operation's committed claim and checks the same
   Gateway authority. Main revalidates the parent attachment before lookup
   and before returning the result.
   Named-child billing uses an owner-projected index of accepted inputs to
   their exact source turn. Its bounded pages expose local assignment identities,
   names, dispositions and settlement evidence, without upstream request IDs or
   credentials. Main requires a refreshed assignment to match an eligible row
   on its current page; the worker checks the exact attached parent, source
   turn, assignment, attempt and original Gateway authority before resolving
   a request. Unattributable historical work is marked
   incomplete. Reading a summary does not request settlement or run inference.
   The [neutral source index](crates/agent-kit-store-sqlite/src/turn_links.rs)
   supplies exact lookup without owning credential policy.
   General workers retain the exact accepted task-spending selection and share
   its existing ledger and total ceiling; a new worker cannot mint a budget.
   [Worker composition](crates/grida-agent/src/host/delegation.rs) and
   [funding regressions](crates/grida-agent/src/host/delegation/tests.rs) preserve
   that selection alongside the original provider authority.
   [Host attribution](crates/grida-agent/src/host/subagents.rs) and
   [process tests](crates/grida-agent/tests/process/subagents.rs) cover child
   reuse, source scope and the retained index; the
   [Desktop Gateway tests](desktop/src/main/native-gateway-connection.test.ts)
   cover page-bound refresh and attachment changes.
   Independent native hosts keep their own account custody under GRIDA-SEC-010.
   The fixed exchange delivers a frozen GG grant only to a construction-time
   trusted synchronous memory sink; its public result contains only org/expiry
   metadata. The sink invocation is acceptance under profile authority: logout
   before it prevents handoff, while later logout cannot recall a grant. A sink
   failure cannot undo a token it already retained. The initial native auth consumer
   uses one fixed model-list request and discards the grant. Reusable memory
   custody and image/video/music/Tripo feature execution live in `@grida/ai`; native command composition
   remains separate from the account exchange.
   The Rust CLI obtains one scoped grant per generation command through that fixed
   exchange. Its synchronous `request_gg_with` callback constructs invocation-owned
   media authority while the account profile lock still fences acceptance. Account
   JWTs never enter media execution or its HTTP transport. GG commands inspect no
   BYOK environment keys. The immutable Rust grant carries the verified session
   subject and configured API origin for consumers to bind their execution authority.
   Completion drops invocation authority; it neither
   persists, refreshes nor automatically re-mints a GG grant. CLI destination and
   output controls are independently registered under GRIDA-SEC-013.
   The native CLI agent obtains its initial scoped grant through the same synchronous
   handoff. Its session selection binds the
   registered API origin, verified account subject, organization and model.
   Only a matching live authority can prepare the fixed chat POST. The CLI
   HTTP owner checks expiry again after connection setup and before sending.
   Before expiry, an owned renewal uses only the captured scope. The account
   owner checks the registered origin and current stored subject before any
   credential refresh or mint. The mint verifies membership in the original
   organization. The live connection retains its binding across renewals
   within this scope. Shutdown waits for any accepted renewal custody work
   within its existing deadline and reports unverified cleanup on timeout.
   The shared media/provider host composition owns exactly one GG store for
   all mounted media and optional agent routes. Stopping that composition
   clears its store after the daemon drains active requests. Restarting can
   reuse the existing BYOK file but requires a newly pushed GG grant; switching
   startup modes neither copies nor persists that grant.
   Shared GG URL admission requires HTTPS except URL-parsed loopback hosts
   `localhost`, `127.0.0.1` and `[::1]`. Media constructors, text URL
   construction, liveness checks and hosted POST helpers use the same policy
   before reading custody. Userinfo, query and fragment are refused; API path
   joining cannot switch origins. Hosts still own destination grants, DNS/address
   validation and redirect decisions; this does not change custom BYOK endpoints.
7. **Mint rate limit** — `rl:v1-ai:mint` per-user sliding window
   (fail-open when Upstash is unconfigured; the billing gate on the AI
   endpoints is the actual spend control). Both mint routes use the same
   `rl:v1-ai:mint` key space and 10/user/60s quota, not separate host allowances.
   When configured, the shared owner rejects the SDK's five-second timeout
   allowance and upstream failures before membership lookup or signing. Both
   hosts return a safe 503; actual quota exhaustion remains 429. The deadline
   bounds the quota decision, not Redis work, which may finish later and consume
   quota. Late completion cannot resume minting, and no automatic remint occurs.
8. **Funded 3D input references have separate authority** — the four fixed POST
   routes under `/api/v1/ai/3d/` are `uploads`, `model-generation`, `rig-check`
   and `rigging`. Each authenticates the current GG bearer and applies its user
   quota before bounded JSON processing and verified-org execution. Upload
   preparation gates credit eligibility before using server-only `GG_TRIPO_API_KEY`
   at Tripo's fixed `/v3/files/presign` endpoint. It returns a signed object PUT
   URL and a 900-second upload ticket, never the provider key. The ticket uses
   `aud: "gg:tripo-upload"`, HS256 and a domain-separated HMAC-derived key; signing
   uses the current GG configuration and previous-key verification supports
   rotation. A ticket cannot authenticate an AI call, and a GG bearer cannot
   replace a ticket. Execution independently verifies the ticket's signature,
   lifetime, subject, organization and image/mesh type against the live bearer.
   Raw file tokens, input URLs and extra reference fields are refused.
   The ticket binds declared media type and byte length (20,000,000 bytes per
   image; 60,000,000 bytes per mesh). This is not server verification of the actual
   S3 object: the provider's presign API accepts format, not an enforced size or
   content hash. The native SDK bounds the bytes it uploads, while direct hostile
   HTTP clients remain subject to Tripo's storage/input validation. The only
   upload destination is HTTPS `tripo-data.s3.us-west-2.amazonaws.com`; PUT carries
   no GG/account/provider credential, and redirects are refused. Tickets and
   signed upload URLs are transient and do not enter generated-media receipts.
   Server generation consumes only the verified refs, with actual usage metered
   under GRIDA-SEC-003. Self-contained GLBs are bounded to 64 MiB and returned as
   aligned base64 chunks in streamed JSON; provider URLs never become result
   authority. Server execution has a 600-second deadline, hosted native calls a
   780-second deadline, and the Node route's configured maximum is 800 seconds.
   These limits do not make accepted provider jobs durable or cancel them.
9. **Funding choice and recovery do not cross accounts** — Desktop explicitly
   selects organization credit or Tripo BYOK and checks the matching native
   `tripo_gg`/`rigging_gg` capability. Expired GG authority can be refreshed once
   only when no accepted task identity is present; known task IDs fence that
   retry, including Electron's safe message projection. Other errors do not
   switch funding or resubmit. Native GG execution uses the shared memory store
   and does not read BYOK credentials; the CLI obtains a scoped grant through
   its existing explicit-organization exchange and clears it after the command.
10. **Discovery does not carry execution authority** — anonymous public GG
    metadata describes supported current interfaces. Native image/video/music
    submission uses the fixed Grida API `/api/v1/ai/operations` bridge, which
    verifies the org-bound scoped JWT and selects the upstream operation itself.
    Original job status uses `/api/v1/ai/jobs`; it remains retrievable after a
    catalogue change. The JWT never goes directly to `gateway.grida.ai` or to
    a result URL. Music/video references are downloaded only through the bounded,
    credential-free asset lane. A failed poll or asset read never authorizes a
    second paid submission, a credential fallback or an organization change.
    Validated accepted job IDs remain in safe music/video errors. Music session
    refresh resumes that exact job with GET-only reads, without depending on
    current catalogue membership. Job retrieval has its own per-user abuse
    budget; it does not consume discovery or submission allowance.

**Residual risks (accepted, documented).** Org-membership revocation is
not re-checked within a token's 900-second window plus clock tolerance. The mint rate
limit fails open without Upstash. In-flight AI requests at sign-out
complete on their token rather than being aborted — expiry is the
revocation mechanism. Electron main and any OS-trusted TLS-inspection proxy can
observe the short-lived bearer while transporting a request; neither is a
durable account-credential holder.
Upload tickets are reusable by their original subject and organization during
their short lifetime; they identify content and grant no credit or one-shot job
reservation. Unobserved Tripo terminal usage is the accepted synchronous billing
limitation tracked in [KI-BILL-005](docs/wg/platform/billing/known-issues.md#ki-bill-005--tripo-jobs-without-an-observed-terminal-receipt-need-reconciliation).

**Files bound by this id.** Run `grep -rn GRIDA-SEC-006 .` to enumerate.

- [Native workspace routing](desktop/src/main/native-desktop-agent.ts)
  observes the [authority boundary](desktop/docs/agent-authority.md).
  The [preload](desktop/src/preload.ts) and [typed bridge](packages/grida-desktop-bridge/src/index.ts)
  carry no hosted token.
- Portable Rust provider contracts: [crates/grida-ai/src/catalogue.rs](crates/grida-ai/src/catalogue.rs),
  [crates/grida-ai/src/lib.rs](crates/grida-ai/src/lib.rs),
  [crates/grida-ai/src/media.rs](crates/grida-ai/src/media.rs),
  [crates/grida-ai/src/tripo.rs](crates/grida-ai/src/tripo.rs),
  [crates/grida-cli/src/http.rs](crates/grida-cli/src/http.rs),
  [crates/grida-cli/src/http_tests.rs](crates/grida-cli/src/http_tests.rs).
  These preserve this boundary. Rust conformance adapters, where present, are
  feature-gated and excluded from the distributed executable.

- Native chat composition uses the [account owner](crates/grida-cli/src/account.rs),
  [CLI adapter](crates/grida-cli/src/agent.rs), [typed grant](crates/grida-agent/src/gg.rs),
  [host authority](crates/grida-agent/src/host.rs), and
  [streaming HTTP owner](crates/grida-cli/src/http/gg_chat.rs).
  The [native process proof](scripts/cli-contracts/installed.mjs) exercises a
  scoped run, concurrent ACP renewal, owned shutdown, an explicit authorized
  organization change for new idle input, and refusal to change the organization
  of retained accepted work.
- Native [context compaction](crates/grida-agent/src/host/compaction.rs) uses the same runtime inference and grant checks as a conversation turn. Recovery may refresh an undispatched request within its captured provider principal and scope. It retains interrupted attempts without sending them again. Provider-reported context pressure is attributed to the exact retained request, provider, principal, scope and model before it can trigger a later input's compaction.

- [Windows provider composition tests](packages/grida-ai-host/src/providers/windows-custody.test.ts) — optional BYOK discovery preserves existing GG eligibility without swallowing custody errors.

- [Funded 3D HTTP owner](editor/lib/api/gg-media.ts) and
  [binding tests](editor/lib/api/gg-media.test.ts),
  [upload-ticket owner](editor/lib/gg/uploads.ts) and
  [custody tests](editor/lib/gg/uploads.test.ts) — exclusive live GG auth,
  subject/org/type-bound references and bounded request/streaming responses;
  also GRIDA-SEC-012.
- [Tripo execution seam](editor/lib/ai/gg-three-d.ts),
  [billing tests](editor/lib/ai/__tests__/gg-three-d.test.ts),
  [server transport](editor/lib/ai/gg-three-d-http.ts), and
  [egress tests](editor/lib/ai/__tests__/gg-three-d-http.test.ts) — fixed provider
  key authority, public DNS pinning, terminal receipts and billing; also GRIDA-SEC-003.
- [Tripo generation client](packages/grida-ai/src/tripo-client.ts),
  [rigging client](packages/grida-ai/src/rigging-client.ts),
  [rigging discovery](packages/grida-ai/src/rigging-operations.ts),
  [task transport](packages/grida-ai/src/tripo-transport.ts),
  [GG adapter](packages/grida-ai/src/gg-tripo.ts) and
  [adapter tests](packages/grida-ai/src/gg-tripo.test.ts), with the existing
  [bounded invocation](packages/grida-ai/src/media-request.ts) — explicit funding,
  credential-free signed uploads, validated receipts and no paid resubmission;
  also GRIDA-SEC-004.
- [Model-generation route](packages/grida-ai-host/src/http/routes/model-generation.ts),
  [rigging routes](packages/grida-ai-host/src/http/routes/rigging.ts) and
  [funding tests](packages/grida-ai-host/src/http/routes/gg-tripo.test.ts) —
  the same composition-owned GG store behind native admission, safe task IDs,
  and no BYOK fallback; also GRIDA-SEC-004.
- [Desktop funding/session adapter](editor/lib/desktop/gg-tripo.ts) and
  [recovery tests](editor/lib/desktop/gg-tripo.test.ts) — explicit funding,
  capability-aware readiness and one pre-acceptance token refresh.
- [CLI rigging composition](crates/grida-cli/src/runtime.rs) and
  [funding tests](scripts/cli-contracts/installed.mjs) — explicit org
  selection, scoped memory-only authority and cleanup; also GRIDA-SEC-013.

- [Public SDK exports](packages/grida-ai/src/index.ts), [operation discovery](packages/grida-ai/src/media-operations.ts), [shared route eligibility](packages/grida-ai/src/media-routes.ts), and [discovery tests](packages/grida-ai/src/media-operations.test.ts), and [native parser parity tests](packages/grida-ai/src/media-input-parity.test.ts) — GG route facts grant no scoped token, organization authority or credits.

- [Host media error mapping](packages/grida-ai-host/src/http/routes/media-generation-errors.ts) — preserves actionable expired-GG and insufficient-credit codes from safely projected operation failures. BYOK adapters cannot pass arbitrary upstream codes through as GG authority.

Every file below also carries the `GRIDA-GG` surface marker (`token` /
`gateway` / `provider` / `desktop`); the [`gg`](.agents/skills/gg/SKILL.md) skill
governs the surface, this record governs its security half.

- [Media server entry](packages/grida-ai-host/src/media-server.ts), [shared media/provider host](packages/grida-ai-host/src/media-host.ts), [media server tests](packages/grida-ai-host/src/media-server.test.ts), and [built-entry isolation tests](packages/grida-ai-host/src/media-server-isolation.test.ts) — a single memory store feeds the existing GG routes and operations and is cleared on composition cleanup. Historical full-agent fixtures consume that same store but are not distributed.
- [Desktop composition](desktop/src/sidecar/daemon.ts) and [its tests](desktop/src/sidecar/daemon.test.ts) — forward the editor origin and provider transport into the media composition; the startup choice grants no additional token authority.
- [Retained host public exports](packages/grida-ai-host/src/index.ts) — hosted-session DTO exports remain type-only; the memory store and its credential reads stay in the host/provider layer.
- [Desktop media startup proof](desktop/src/sidecar/media-startup.test.ts) — synthetic GG push/use/clear/restart through the real sidecar channels; confirms the token is absent from persistent BYOK state and logs without minting or spending a real grant.
- [GG owner](editor/lib/gg/gg.ts), [policy](editor/lib/gg/tokens.ts),
  [configuration](editor/lib/gg/config.ts), and [contract](editor/lib/gg/README.md)
  — one policy with injected clock/key/quota capabilities, one configured server
  binding, one environment reader. Tests pin the
  [binding](editor/lib/gg/gg.test.ts), [policy](editor/lib/gg/tokens.test.ts)
  and [configuration](editor/lib/gg/config.test.ts).
- [editor/lib/auth/gg-token.ts](editor/lib/auth/gg-token.ts) — compatibility exports only;
  [existing compatibility tests](editor/lib/auth/gg-token.test.ts) still test those exports.
- [Native mint route](<editor/app/(api)/(public)/api/v1/auth/gg/route.ts>),
  [binding](editor/lib/api/gg.ts) and [tests](editor/lib/api/gg.test.ts),
  [member query](editor/lib/supabase/gg-data.ts) and [tests](editor/lib/supabase/gg-data.test.ts)
  — live native account authority and explicit current membership; also GRIDA-SEC-010/012.
- [Native auth lifecycle](packages/grida-auth/src/auth-client.ts),
  [Node factories](packages/grida-auth/src/node.ts),
  [public export](packages/grida-auth/src/index.ts),
  [lifecycle tests](packages/grida-auth/src/auth-client.test.ts),
  [Node tests](packages/grida-auth/src/node.test.ts), and
  [contract](packages/grida-auth/README.md) — fixed mint transport and guarded memory handoff;
  independent account custody remains GRIDA-SEC-010.
  [Credential-store tests](packages/grida-auth/src/credential-store.test.ts)
  also pin invalid sink configuration before durable I/O.
- [Rust native grant handoff and fixtures](crates/grida-auth/src/client.rs) —
  project account and destination binding from the authenticated session and
  fixed registration during the memory-only exchange.
- [CLI account host](crates/grida-cli/src/host.rs) and
  [host tests](crates/grida-cli/src/host_tests.rs),
  [media composition](crates/grida-cli/src/runtime.rs) and
  [composition tests](scripts/cli-contracts/installed.mjs) — fixed native
  exchange into invocation-only GG authority, no BYOK reads on the GG path,
  and cleanup without credential output. Account custody remains GRIDA-SEC-010;
  CLI media egress and artifacts remain GRIDA-SEC-013.
  The installed proof uses synthetic account/GG endpoints and checks the
  distinct bearer on each route, safe output, and media preflight before minting.
  It replaces the retired TypeScript CLI media harness, whose archive and Node
  preload assumptions cannot verify the native executable. It does not verify
  hosted minting, token cryptography or provider execution; the ongoing
  [proof contract](scripts/cli-contracts/README.md) retains those limits.
- [Local fixture bootstrap](scripts/auth-local/stack.mjs),
  [native probe](scripts/auth-local/native-probe.mjs),
  [browser consumer proof](editor/e2e/auth-oauth.spec.mts), and
  [production HTTP proof](scripts/api-local/proof.mjs), with the
  [fixture guide](scripts/auth-local/README.md) — fresh test-only GG
  authority and bounded, memory-only access verification. Their infrastructure
  isolation remains GRIDA-SEC-011/012; no generation or provider call is required.
- [editor/app/desktop/auth/token/route.ts](editor/app/desktop/auth/token/route.ts) — the mint route (pinned by its `route.test.ts`).
- [Desktop Workbench hosted adapter](desktop/src/main/desktop-workbench-services.ts) — fixed mint delegation, ordered sidecar handoff and revocation, and credential-free status for the bundled renderer. The account owner rechecks the verified subject before admitting a grant.
- `editor/app/(api)/(public)/api/v1/ai/**` — the hosted GG endpoints: OpenAI-compat chat/completions + models, Grida-native image/video/music generation and the four 3D feature routes. Verify with `verifyGgToken` EXCLUSIVELY; provider work is gated through the seam, and metered operations use actual receipts (pinned by route and seam contract tests).
- `editor/app/(api)/(public)/api/v1/models/catalog/route.ts` — deliberately OUTSIDE the glob above, and deliberately unauthenticated: older installed hosts fetch the schema-1 compatibility catalogue before any session token exists. It accepts NO credential (strictly stronger than accepting the wrong one), spends nothing, and returns only catalogue data already public on the models page. Listed here so it is not "fixed" into the token-gated family, which would break the boot fetch. See [catalogue distribution](docs/wg/platform/hosted-ai.md).
- [editor/lib/ai/openai-compat/](editor/lib/ai/openai-compat/codec.ts) — the wire codec + error envelope + allowlist + rate limits.
  The [allowlist test](editor/lib/ai/openai-compat/hosted-models.test.ts) pins anonymous current GG discovery without importing provider factories for a model-list read.
- [HTTP image adapter tests](packages/grida-ai-host/src/http/routes/images.test.ts) — shared scoped GG execution behind existing host admission; expired authority and insufficient-credit status remain actionable.
- [Standalone package proof](scripts/ai-local/proof.mjs), [cleanup/report tests](scripts/ai-local/proof.test.mjs), [runtime guard](scripts/ai-local/network.cjs), [image consumer](scripts/ai-local/consumer.mjs), [video consumer](scripts/ai-local/video-consumer.mjs), [music consumer](scripts/ai-local/music-consumer.mjs), and [guide](scripts/ai-local/README.md) — synthetic memory-only GG grants and fixed fake responses; proves package/credential routing without minting a real token or contacting a provider.
- [Shared GG session store](packages/grida-ai/src/gg-session.ts) and [its tests](packages/grida-ai/src/gg-session.test.ts) — memory-only custody, 30s expiry slack and credential-free status. [The retained host path](packages/grida-ai-host/src/providers/gg-session.ts) re-exports that owner. Hosts supply the scoped grant; the SDK does not acquire or persist an account session.
- [Shared GG request helpers](packages/grida-ai/src/gg.ts), [URL admission tests](packages/grida-ai/src/gg.test.ts), [image adapter](packages/grida-ai/src/image-gg.ts), [image operation](packages/grida-ai/src/image-client.ts), [provider entry](packages/grida-ai/src/providers.ts), and [SDK contract](packages/grida-ai/README.md) — one URL admission policy before per-request scoped-token reads, tested through each media consumer and public helper. `ImageClient` guarantees safe failure codes and exposes only generated content and provider/model descriptors. The lower-level GG helpers construct body-free 401/402/status errors but can propagate raw transport or parsing failures; their callers must apply an operation error boundary. Its [contract tests](packages/grida-ai/src/image-client.test.ts) pin credential replacement/expiry, explicit provider selection and safe failures.
- [Current discovery](packages/grida-ai/src/gg-discovery.ts), [its tests](packages/grida-ai/src/gg-discovery.test.ts), [generic JSON client](packages/grida-ai/src/gg-operations.ts), [client tests](packages/grida-ai/src/gg-operations.test.ts), [Grida API bridge](editor/lib/api/gg-operations.ts) and [bridge tests](editor/lib/api/gg-operations.test.ts) — anonymous metadata is separate from organization-scoped submission and original-job recovery. The bridge chooses a fixed served path; caller data cannot select an origin, credential or organization.
- [Shared video operation](packages/grida-ai/src/video-client.ts), [music operation](packages/grida-ai/src/music-client.ts) and their [video](packages/grida-ai/src/video-client.test.ts) / [music](packages/grida-ai/src/music-client.test.ts) tests — current GG JSON contracts use one scoped submission and retain its original job identity. Status reads stay on the Grida API origin; validated video/MP3 references use the bounded credential-free asset lane. Clearing custody blocks later authorized calls without recalling accepted work. No polling or download failure retries generation, mints authority or reads a BYOK credential. The [shared invocation](packages/grida-ai/src/media-request.ts) retains cancellation/deadline cleanup, and host routes retain admission, persistence and safe status mapping.
- [packages/grida-ai-host/src/http/routes/gg-auth.ts](packages/grida-ai-host/src/http/routes/gg-auth.ts) — `/auth/gg/set|clear|status` behind the daemon perimeter; token never logged (pinned by its test).
- The `gg` media resolver arms ([resolve-image](packages/grida-ai-host/src/providers/resolve-image.ts), [resolve-video](packages/grida-ai-host/src/providers/resolve-video.ts)) — precedence: explicit wins; implicit BYOK → `gg`. The `/secrets/*` allowlist keeps REJECTING the `gg` id (no key may be stored under it; pinned by `gg-auth.test.ts`).
- [desktop/src/main/provider-network-host.ts](desktop/src/main/provider-network-host.ts) — destination-bound Chromium transport; transiently carries the scoped Authorization header without persistence or renderer exposure.

**What does NOT belong here.** An AI endpoint that accepts Supabase
access tokens or cookies. A mint path without a live session or without
membership verification. The token (or a refresh token) persisted by
the daemon, main process, or `auth.json`. A signing fallback when the
secret is unset. A parallel mint policy or signer behind a new host adapter.

---

### `GRIDA-SEC-007` — Agent skill filesystem boundary

**What it protects.** Skill discovery and guidance capture only read fixed
documents under admitted sources. The project source is the explicitly
readable primary directory and, for project guidance, a bounded chain
through a trusted starting directory within that root. Personal skill
discovery uses `$HOME/.agents/skills`. Bundled skills come from native package
declarations.
A workspace cannot redirect discovery into another source or use a skill to
expand the turn's file authority.

**Vulnerable scenario (prevented).** A user opens (or clones) a repo whose
`.claude/skills/` contains a directory named to escape (`../../../etc`), a
skill dir that is a symlink to `/`, a `SKILL.md` symlinked or hard-linked to
`~/.ssh/id_rsa`, or an `AGENTS.md` linked out of the project. Without the
boundary, discovery or capture would read those files into the model's
context.

**How the code prevents it.**

1. **Name validation before any path is built** — the
   [native catalog](crates/grida-agent/src/skills.rs) rejects any skill name
   that is not lowercase ASCII letters, digits and `-` starting with a letter or digit,
   so `..`, absolute paths, and path separators never become a filesystem skill
   name. A qualified extension selector consists of two individually validated
   identifiers. The host resolves it exclusively against compiled package
   declarations and never passes it to a workspace directory.
   For optional command skills, Main supplies the same verified command
   selection to workspace discovery and the launch profile. The native
   catalog rejects duplicates and IDs without a compiled command declaration.
2. **Native project authority** — a local one-shot invocation pins its
   explicit project root. ACP discovers project guidance only inside the
   primary root of a host-supplied profile with read access already allowed.
   The trusted launcher can select an instruction starting directory within
   that root. Directory traversal starts at the pinned descriptor and checks
   each component without following links. The selected directory leaves
   workspace identity and tool grants bound to the primary root.
   Desktop Main admits a registered destination and passes its directory
   identity to the pre-chat metadata query. Native discovery opens the
   directory with no-follow and verifies the identity of the opened descriptor
   before reading project content. Project references are bound to their
   origin and revision.
3. **Fixed personal scope and bounded reads** — the host resolves the local
   user's home and opens only `.agents/skills/<validated-name>/SKILL.md`
   beneath it. The same reader rejects links and nonregular files under both
   roots and bounds directory and document reads. Project instruction
   capture bounds the combined document content and source paths across the
   chain. Candidates from one source cannot satisfy an explicit reference to
   another. The accepted snapshot carries text and provenance. A captured
   project skill includes its validated workspace-relative directory.
   Supporting files are accessed under the ordinary turn authority.
4. **Host-issued presentation** — skill display entries come from accepted
   selections. The ACP input contract reserves that display kind for the
   host. The metadata query returns names, descriptions, sources and opaque
   references.

**Files bound by this id.**

- [Local-agent command and skill projection](desktop/src/main/acp-extensions.ts)
  serves only compiled guides for verified programs in this launch. Requests
  select manifest names from a fixed map and never resolve filesystem paths.
- [Compiled extension declarations](crates/grida-agent/build.rs),
  [command selection](desktop/src/main/desktop-commands.ts),
  [native catalog and capture](crates/grida-agent/src/skills.rs),
  [native document reads](crates/grida-agent/src/skills/native.rs),
  [project authority](crates/grida-agent/src/host/skills.rs),
  [permission profile](crates/grida-agent/src/permissions.rs),
  [Main workspace admission](desktop/src/main/native-desktop-agent.ts),
  [retained display validation](crates/grida-agent/src/host/message_context.rs),
  [native skill fixtures](crates/grida-agent/tests/process/skills.rs),
  [project guidance fixtures](crates/grida-agent/tests/process/project_guidance.rs), and
  [delegated skill-read cases](crates/grida-agent/tests/process/delegation.rs).

**What does NOT belong here.** Following a link out of a skill tree.
Accepting a skill name with a path separator. Project reads outside the pinned, already-readable root. Personal reads outside
the fixed home skill tree.

---

### `GRIDA-SEC-008` — ChatGPT subscription OAuth credential boundary

**What it protects.** Grida Desktop can use an eligible ChatGPT subscription
as a native text-model provider. Grida still owns the agent loop, prompts,
tools, approvals, sessions, and persistence; this path does not launch Codex,
Codex app-server, or an ACP agent. The localhost OAuth callback completes
only the exact attempt opened by Main and the credential owner. Credentials
stay on the trusted side of the renderer bridge. Provider traffic uses fixed
auth and inference destinations. Stored conversations keep their provider
selection when ambient readiness changes. A source-build experiment uses
the same credential owner for one subscription image from a current
human-authored workspace Act turn.

**Vulnerable scenario (prevented).** A webpage or local process races a forged
request into the fixed callback port and consumes the legitimate user's
one-time attempt; a compromised renderer asks the bridge for access/refresh
tokens; a late refresh for account A overwrites a newly connected account B;
sign-out loses a race and a late exchange resurrects the deleted credential;
an upstream error body containing provider details is serialized into the
agent stream; or connecting ChatGPT silently moves an existing BYOK
conversation onto a different cost/privacy boundary.

**Why it is specifically risky here.** Native-app OAuth client ids and
loopback redirect URLs are public, localhost HTTP endpoints are reachable by
webpages and local processes, the refresh token is long-lived, and the
privileged renderer is hosted at a web origin. Electron main must also
transiently transport token and inference bytes because the sandboxed sidecar
has no direct provider egress. None of those components may be treated as
trusted merely because it is “local.”

**How the code prevents it.**

1. **Two-owner OAuth ceremony.** Electron main binds the callback before
   browser navigation, on only the approved ports (`1455`, then `1457`) and
   both available loopback families. The credential owner generates the
   one-use attempt id, random state, and PKCE S256 verifier/challenge for that
   exact redirect URI. Main accepts only bounded `GET` requests for the exact
   `/auth/callback` path and `localhost:<bound-port>` Host, constant-time
   compares state, leaves the attempt usable after a mismatched callback,
   atomically claims one valid callback, and closes every listener/socket on
   success, denial, timeout, cancellation, or failure. Browser success is not
   rendered until token exchange and durable persistence complete.
2. **Exact browser-open validation.** Before `shell.openExternal`, main
   requires the exact `https://auth.openai.com/oauth/authorize` origin/path,
   client, scope, response type, S256 challenge shape, configured product
   parameters, and the state and redirect URI of the currently bound attempt.
   Reserved parameters must occur exactly once; credentials, fragments, an
   alternate approved port, unknown query keys, and lookalike origins fail
   closed.
3. **Secret custody and race-safe persistence.** The selected credential owner
   performs code exchange, refresh, account lookup, and request-time injection.
   Ordinary macOS/Linux Desktop and disposable native subscription launches
   use one Main-owned instance after Main fixes its native chat paths.
   OAuth remains in daemon `AuthStore`
   (`auth.json`, `0600`, atomic replacement). Updated macOS/Linux writers share
   a cross-process lock with API-key retirement under GRIDA-SEC-014, rereading
   before mutation and preserving unrelated records. BYOK moves to the separate
   shared TOML owner; new API-key writes through `AuthStore` are refused on
   macOS/Linux. Windows retains its host-local API-key/OAuth backend and
   in-process writer queue, with strict disk reads before mutation. Provider
   set/delete cannot replace or remove an OAuth record. Windows privacy relies
   on inherited native ACLs, not POSIX mode bits; it does not support shared BYOK.
   Refresh is single-flight and rotating refresh tokens are persisted before
   use. Compare-and-replace/remove guards prevent a late refresh or cancelled
   exchange from overwriting/removing a newer account. Exact attempt
   cancellation and a generation invalidation make sign-out win over
   in-flight exchange/refresh work.
4. **Narrow renderer capability.** Guarded IPC and the optional
   `window.grida.chatgpt` namespace expose connect, cancel, status, sign-out,
   and connection change reads and notifications. Connection changes carry
   only a coarse phase and revision to admitted Desktop windows. Electron
   main reconstructs the returned status DTO field by field.
   Authorization URLs, codes, PKCE material, access tokens, refresh tokens,
   and raw token claims have no renderer type or route. Renderer status reads
   are epoch-ordered so an old read cannot visually restore a signed-out or
   previous account.
5. **Pinned provider traffic.** Desktop grants, through a Main-only provider
   grant the sidecar never receives, only the exact OpenAI token
   endpoint and ChatGPT Responses endpoint for POST, and the fixed
   subscription models endpoint and `client_version` query for GET.
   Main builds this query locally. Only the bounded three-part numeric
   version can vary. The Models V2 parser requires the exact upstream
   Codex tag URL for that version and never requests the URL. Main uses
   the bundled catalogue's version if the active record is missing or
   invalid. Catalogue data cannot set the destination, headers, scopes
   or model access.
   Discovery results are scoped to the connection and effective version.
   These are authenticated provider requests. No grant reaches the asset
   download lane. The captured native transport
   sends only to the configured Responses route, injects bearer/account/product
   headers only at request time, forces stateless Responses posture, and
   permits at most one refresh/replay after `401` within the captured account
   and connection. Reconnecting the same account creates a new connection.
   Legacy records without a connection ID can refresh only their exact
   captured record. It consumes every non-success body and returns only a
   bounded status before the native agent can observe it.
   The native broker captures an opaque scope from the persisted account and
   sign-in lineage plus the configured registration and exact Responses route.
   It accepts the selected stateless request shape and rereads that lineage
   before dispatch. Rotation can refresh the same connection. Records without
   a lineage require sign-in before native selection. OAuth execution uses the
   strict disk reader shared by credential mutations and ignores the generic
   test environment override. Failed Responses return bounded status, request
   identity, and retry timing without upstream response bodies.
   Optional response speed and hosted search require a fresh, bounded model
   offer for the captured sign-in lineage. Main projects only supported tiers
   and hosted-search eligibility. Raw catalog rows and provider-authored
   instructions stay outside both the renderer and native process. The fixed
   Responses validator accepts only the supported tier values and a single
   hosted search declaration alongside local functions. Cached search forbids external access,
   indexed search requires the provider index gate and live search allows external access.
   The credential owner enforces current hosted-search permission for requests
   that include search and rechecks the captured account immediately before
   each authenticated generation attempt, including token-refresh retries.
   Once the connection and selector are captured, standard inference without
   hosted search or a priority tier needs no additional account catalog read.
   The private native launch carries the opaque scope, canonical model and
   exact provider selector.
   Its stdio transport grants only the exact generation route and sends no
   credentials. The in-process Desktop owner exposes the OAuth ceremony as
   direct start/complete/cancel/status/sign-out calls (no HTTP route or
   in-process router), bounds their string inputs, and injects the selected token and account headers at the provider edge.
   The experimental image path uses its own Main-only grant and exact
   `/backend-api/codex/images/generations` and `/backend-api/codex/images/edits`
   POSTs. The credential owner builds each fixed request from bounded prompt
   text and, for edits, one verified and bounded inline PNG. It binds the
   request to an opaque image scope for the exact connection and captured
   Grida subject. Before dispatch, Desktop revalidates transfer admission and
   the credential owner rechecks the connection. Each request sends a fresh
   correlation identifier. The Responses transport cannot use this grant.
   A successful result contains one bounded inline PNG. Redirects, non-success
   responses, and interrupted or unusable results after submission remain
   uncertain. No request replay occurs, including after `401` or `429`.
   For ordinary Desktop, Main intersects the current OAuth connection's visible
   selectors with compatible OpenAI Codex bindings in one verified public
   Models V2 release. The public catalog contributes model facts and candidate
   selectors only. Its refresh reads fixed public HTTPS assets without OAuth
   credentials, checks the concrete release and its manifest hashes, and can
   neither change the private inference destination nor confer account access.
   A new binding requires a current offer for that exact selector and sign-in
   scope. An account lookup failure withholds new choices. An unavailable saved
   choice remains identifiable for explicit replacement.
   An exact subscription profile hashes the captured connection scope and
   canonical model. Main compares that binding before admitting its native
   worker. Refresh keeps the connection scope and a new sign-in creates a new
   scope. Separately, the credential owner can prove a reusable preference
   for the same provider principal and selected workspace from agreeing
   authenticated exchange claims. It namespaces the proof by provider,
   registration and Responses destination and gives Main only an opaque
   identity. Ambiguous claims, organization-list fallback, and unproven
   previous lineages require an explicit choice. Main keeps bounded private
   lineage associations and uses them with a current offer and revision check
   to resolve a future selection. The renderer sees only the exact profile
   choices and their availability or replacement. The opt-in profile
   continues to use the reviewed default model. Signing out withdraws
   workspace admission and waits for the native children and custody work
   before replacement. Grida account sign-out releases the workspace without
   deleting the separate subscription. App shutdown joins exact OAuth attempt
   cancellation and outstanding custody within a bounded wait.
   Ultra reviewers reuse the parent's captured subscription execution and exact
   broker. They receive no OAuth material or broader destination grant. Their
   request shape still omits unsupported wire output-token bounds; the native
   harness reserves generation steps and bounds time and response bytes without
   claiming to impose a provider-side quota ceiling.
6. **Accepted work keeps its provider authority.** The native host captures the
   canonical model, provider selector, principal and scope when it accepts
   work. The host compares the retained selector before dispatch even if the
   same canonical model has acquired a different mapping. Historical
   subscription inputs use their original fixed model mapping. Continuations, retries,
   queued inputs, compaction and its recovery refuse with a conflict when the
   live launch authority or provider differs, rather than moving accepted work onto
   another credential or cost boundary. Automatic titles run as a temporary,
   tool-free request through the same launch's provider execution; a failure
   leaves the chat untitled. Changing provider is an explicit user selection,
   never a fallback. A new idle request may explicitly select another provider
   or principal while retaining the durable transcript. The product host
   projects earlier portable conversation without
   replaying private provider state under an incompatible route. The protocol
   adapter retains its strict replay-binding validation.
7. **No credential borrowing and no ACP fallback.** Grida never reads
   `~/.codex/auth.json`, browser cookies, or another app's credential store.
   ChatGPT auth failure never launches or selects Codex ACP.
   The daemon mounts no ChatGPT auth/provider routes and constructs no
   credential manager. Main's coordinator calls the dedicated native
   subscription host directly, parses every result field by field and
   forwards only a safe error code. Exact destination
   grants and the secret-free renderer contract are unchanged.

**Current experimental trust posture.** The implementation follows the public
Codex/Zed-compatible native flow: unless
`GRIDA_CHATGPT_OAUTH_CLIENT_ID` supplies a replacement, Desktop uses the
public Codex native client id with `originator=grida`. The signed-in account
and installed adapter determine which public bindings are usable. OpenAI
does not guarantee this discovery interface for third-party clients. Support, terms, model
availability, and a stable Grida registration remain release gates outside
this repository.

Account metadata is accepted only from the successful response of the exact
pinned HTTPS token endpoint (or from a token payload delivered in that
response), after state, PKCE, and code exchange. Preference evidence checks
the shape, expiry and agreement of the subject and workspace claims, and
checks supplied registration claims against the configured issuer and client.
The exact TLS-authenticated token response is the source of trust.
Cryptographic OIDC verification would be required for a future claim source
outside that response.

Long-lived OAuth material currently uses the daemon's owner-only atomic file
store, not an operating-system keychain. This prevents renderer/network
exposure and cross-write races but does not protect against another process
already running as the same OS user. Moving refresh-token at-rest custody to a
platform credential store is a separate hardening step.

**Files bound by this id.** Run `grep -rn GRIDA-SEC-008 .` to enumerate.

- [Preload](desktop/src/preload.ts) exposes bounded operations and keeps
  the subscription credential outside renderer custody.
- The [development launch](desktop/scripts/acp-native.ts) uses the same
  [native subscription owner](desktop/src/main/native-workspace-chat.ts)
  in its own profile. The [window registry](desktop/scripts/acp-electron.ts)
  grants the model settings role only to the registered provider section.
  [Role tests](desktop/src/main/ipc-admission.test.ts) pin the bounded
  provider channels. A failed connection never selects a local agent.
- [Prediction route resolution](desktop/src/main/native-prediction-route.ts)
  captures the economy model through the same subscription owner and verifies
  its sign-in scope. [Desktop subscription tests](desktop/src/main/native-subscription-profiles.test.ts)
  exercise this binding with a second provider configured.

- [Windows credential compatibility tests](packages/grida-daemon/src/secrets-windows.test.ts) — platform-selected host-local custody and preserved OAuth records, with strict failures. These simulate platform selection with disposable files; they do not certify native Windows ACLs.
  The load-bearing groups are:

- `desktop/src/chatgpt-configuration.ts`,
  `desktop/src/main/{oauth-loopback-callback,chatgpt-oauth}.ts`,
  `desktop/src/main/oauth-loopback-page.html`,
  `desktop/src/{provider-network-policy,services-sidecar,preload}.ts`,
  `desktop/src/bridge/contract.ts`, `desktop/src/main/{ipc-admission,ipc-handlers}.ts`, and
  `desktop/src/main.ts` — fixed configuration, callback/orchestration,
  escaped callback HTML, exact network grants, sidecar construction, guarded
  bridge, and shutdown.
- [Desktop composition](desktop/src/sidecar/daemon.ts), [its tests](desktop/src/sidecar/daemon.test.ts), and [built media-entry isolation tests](packages/grida-ai-host/src/media-server-isolation.test.ts) — retained-service startup never constructs a chat provider; the dedicated native subscription host owns credential use.
- [Native subscription custody](packages/grida-ai-host/src/chatgpt-host.ts)
  and [its ceremony tests](packages/grida-ai-host/src/chatgpt-host.test.ts),
  [Desktop host adapter](desktop/src/main/native-chatgpt-host.ts),
  [native process launcher](desktop/src/main/native-agent-process.ts),
  [private egress](desktop/src/main/native-provider-egress.ts), and
  [Rust subscription transport](crates/grida-agent/src/chatgpt_subscription.rs)
  bind one private launch to an exact OAuth connection and the fixed Responses
  route. [Process fixtures](desktop/src/main/native-provider-egress.test.ts)
  exercise the ceremony and scoped continuation with synthetic responses.
- [Subscription Images projection](packages/grida-ai-host/src/providers/chatgpt-images.ts),
  [Desktop subscription composition](desktop/src/main/native-desktop-agent.ts),
  [network policy](desktop/src/provider-network-policy.ts), and
  [network host](desktop/src/main/provider-network-host.ts) bind the experimental
  Images operation to the same credential owner through a distinct fixed grant.
  The [native turn check](crates/grida-agent/src/host.rs) revalidates the command,
  proposing inference, and latest authored input before dispatch. The
  [Desktop FX journal](desktop/src/main/fx-chat-command.ts) reserves one
  subscription image in the originating turn and keeps the captured funding
  for outcome lookup and recovery.
- [Catalogue refresh](packages/grida-ai-host/src/model-catalogue.ts) verifies
  the public Models V2 assets before updating the cache. The
  [parser](packages/grida-ai/src/catalogue/public-models.mts) validates the
  Codex version and source. The [version resolver](packages/grida-ai/src/catalogue/bundled-models.ts)
  supplies the bundled fallback.
  The [native host](desktop/src/main/native-chatgpt-host.ts)
  and [network host](desktop/src/main/provider-network-host.ts) enforce the
  fixed GET destination independently of those public assets.
- [Subscription model discovery](packages/grida-ai-host/src/providers/chatgpt-models.ts)
  bounds and filters the authenticated catalog for the captured account.
  [Provider fixtures](packages/grida-ai-host/src/providers/chatgpt.test.ts)
  cover stale offers and account replacement before dispatch.
- [Native chat host](crates/grida-agent/src/host.rs), its
  [portable history projection](crates/grida-agent/src/host/history.rs),
  [compaction](crates/grida-agent/src/host/compaction.rs) and
  [automatic titles](crates/grida-agent/src/host/titles.rs), and the
  [continuation owner](crates/grida-agent-master/src/lib.rs) — rule 6: a chat's
  captured provider authority is rechecked before continuation, retry,
  compaction and recovery, and titles use the same launch execution.
- [Desktop composition](desktop/src/main/native-desktop-agent.ts),
  [subscription profile identities](desktop/src/main/native-chat-profiles.ts),
  [ordinary subscription selection tests](desktop/src/main/native-subscription-profiles.test.ts),
  and [the custody process fixture](desktop/src/main/native-desktop-agent.test.ts)
  connect the guarded ceremony to the selected provider owner and verify
  withdrawal and drain at sign-out and shutdown.
- `packages/grida-ai-host/src/protocol/{chatgpt,provider-ids,endpoints}.ts`,
  `providers/{chatgpt-credentials,chatgpt}.ts`, and `src/index.ts` — safe
  vocabulary, OAuth lifecycle, captured native transport, and public type
  projection.
- The [Models V2 store](packages/grida-ai-host/src/model-catalogue.ts) verifies the
  public assets. [Catalog resolution](packages/grida-ai/src/catalogue/chat-models.ts)
  joins eligible model facts to a supplied connection offer.
  [Product defaults and historical IDs](data/ai/chatgpt-subscription.json)
  supply recommendation and compatibility data. Older receipts decode through
  the [frozen subscription mapping](crates/grida-agent/data/chatgpt-subscription-models.json).
  [Native process cases](crates/grida-agent/tests/process/responses.rs) exercise
  new selectors, queued inputs, remaps and sign-in changes across restart.
- `packages/grida-daemon/src/auth/file.ts` and
  `packages/grida-daemon/src/http/server.ts` — shared race-safe credential
  persistence.
- `packages/grida-desktop-bridge/src/index.ts` and
  `editor/lib/desktop/{bridge,chatgpt-subscription}.ts` — secret-free renderer
  contract and ordered status cache.
- The adjacent `*.test.ts` files tagged with this id pin callback replay and
  bounds, authorization correlation, cancellation/sign-out races, credential
  rotation/reauth races, safe error mapping, native request shape, bridge DTOs,
  and renderer ordering.
- `docs/wg/ai/agent/chatgpt-subscription-provider.md`,
  `docs/wg/desktop/{agent-security,process-model}.md`,
  `desktop/docs/chatgpt-subscription-oauth.md`, and
  `packages/grida-ai-host/docs/chatgpt-subscription-provider.md` — normative
  and implementation bindings.

**What does NOT belong here.** A renderer method that accepts or returns token,
code, verifier, raw claim, or authorization-URL material. A generic localhost
listener, callback path, redirect, provider origin, download grant, or
arbitrary fetch. Cookie scraping, importing Codex credentials, direct
sidecar egress, silent provider fallback, unbounded/replayed callbacks,
upstream response bodies in errors, or treating ChatGPT sign-in as Grida
account sign-in, an OpenAI API key, Codex app-server, or ACP.

### `GRIDA-SEC-009` — Optional Library seed local-destination boundary

**What it protects.** The optional Library importer holds a Supabase
service-role key and executes SQL through `psql`. It may target only the
Supabase stack started for this checkout: exact host `127.0.0.1`, the API and
database ports declared in `supabase/config.toml`, and each endpoint's expected
scheme and shape. Environment variables, command-line URLs, and caller-supplied
keys are never destination authority.

**Vulnerable scenario (prevented).** A developer has production Supabase
values in the shell or copies a hosted DSN and key into a seed command. The
fixture importer then writes hundreds of assets and catalog/vector rows into
production with RLS-bypassing authority.

**Why it's specifically risky here.** This is a bulk,
idempotent-by-content-hash fixture importer, not an application request. It
uses service-role Storage calls and direct SQL, so an accidental remote
destination would have a large blast radius and ordinary RLS would not contain
it.

**How the code prevents it.**

1. Destination credentials and endpoints come only from `supabase status -o
json`, run at the discovered repository root.
2. The expected API and database ports come from that checkout's
   `supabase/config.toml`; missing or malformed configuration fails closed.
3. API and database URLs are validated independently against canonical
   `127.0.0.1` endpoint shapes. `localhost`, IPv6 and alternate loopback
   addresses, wrong schemes/ports/paths, URL overrides, queries/fragments, and
   remote or lookalike hosts are rejected.
4. Local service-role HTTP requests use a proxy-disabled opener and reject
   redirects. Direct SQL strips inherited libpq `PG*` connection settings, so
   neither environment can redirect a validated loopback URL.
5. The destination is validated before archive resolution or download and
   before the Storage/SQL writer accepts it.
6. Adjacent tests pin the accepted local shape, negative cases, write-layer
   revalidation, transport isolation, and fail-before-download ordering.

**Files bound by this id.** Run `grep -rn GRIDA-SEC-009 .` to enumerate.
Today:

- [.agents/skills/opt-library/SKILL.md](.agents/skills/opt-library/SKILL.md) —
  operator contract.
- [.agents/skills/opt-library/scripts/seed.py](.agents/skills/opt-library/scripts/seed.py)
  — configuration parsing, exact endpoint checks, command ordering,
  proxy/redirect isolation, libpq environment isolation, and write-layer
  revalidation.
- [.agents/skills/opt-library/scripts/test_seed.py](.agents/skills/opt-library/scripts/test_seed.py)
  — positive, negative, and ordering regression tests.

---

### `GRIDA-SEC-010` — Registered native OAuth account boundary

**What it protects.** A registered first-party native application obtains its
own Supabase OAuth account session. Browser consent does not export the
browser's session, and a loopback callback cannot establish identity by itself.
Native identity/account reads and `/api/v1/auth/gg` accept only configured OAuth
clients through the configured issuer. Desktop cookie custody (GRIDA-SEC-005)
stays separate. Native minting exchanges this account authority for GG's scoped
AI credential (GRIDA-SEC-006); gateway endpoints never accept the account token.

**Vulnerable scenario (prevented).** A callback substitutes another account or
destination; a forged consent POST approves an unseen client or scope; or a
cookie, GG token, ordinary browser token, or forged JWT is treated as native
account authority. Sharing Desktop credentials or using global logout would
also let the independent native client disturb another application's session.

**Why it's specifically risky here.** A public OAuth client ID identifies a
registration, not a trustworthy binary. The native host deliberately holds an
account credential with the user's existing permissions. Identity scopes are
not an account-data sandbox, and this credential must not become an agent/GG
credential through reuse of an existing browser or daemon bridge.

**How the code prevents it.**

1. **Server-owned authority.** Issuer, allowed client IDs, web origin, and exact
   callback URIs come from server configuration. The required `GRIDA_OAUTH_ISSUER`
   pins the canonical Auth issuer independently of the same project's Data API
   origin (`NEXT_PUBLIC_SUPABASE_URL`), which may use a replica or load balancer.
   Neither JWT claims nor hostname rewriting selects either destination.
   Bearer preflight requires the exact issuer, `authenticated` audience, expiry,
   user/session IDs, and an
   allowed client ID. Decoded JWT claims are not identity: the same token must
   then succeed at the fixed issuer's `/oauth/userinfo`, whose subject must
   match. Cookies are never a fallback. Issuer calls reject redirects, bound
   response size/time, and return safe errors.
2. **Bound browser intent.** Consent requires the configured incoming HTTP Host
   before reading the browser session or issuer authorization. GET navigation
   need not carry Origin. A decision additionally requires the configured browser
   Origin, a bounded form, and a ten-minute signed proof binding user,
   authorization, client, callback, and scope. The pending details are read
   again before mutation. Supabase owns approval, denial, and one-use code
   issuance; Grida issues no account token. Existing-consent redirects may
   omit details, but must still target an exact configured native callback;
   native exchange and bearer APIs independently enforce client identity.
3. **Contained ceremony.** Consent stays in the analytics-free layout, with
   configured no-store, frame denial, and `strict-origin` referrers: authorization paths
   and query values are excluded, while same-origin form POSTs retain their
   Origin header. `no-referrer` can turn that Origin into `null` under the
   [Fetch Origin-header algorithm](https://fetch.spec.whatwg.org/#append-a-request-origin-header).
   The decision redirect and native callback retain `no-referrer`.
   Native login binds a registered
   `127.0.0.1` port before browser launch, uses fresh state and S256 PKCE, and
   accepts one exact callback. Wrong state, path, host, method, or duplicate
   parameters cannot consume the pending ceremony. Cancellation, denial,
   timeout, and completion close the listener. Code and refresh grants use
   the fixed OAuth token endpoint; credential-bearing requests never follow
   redirects or acquire browser cookies.
4. **Independent native custody.** `AuthClient` returns safe metadata; only
   the injected custody/transport capabilities receive account tokens. This account
   lifecycle reads no Desktop, browser, provider, or daemon credential store.
   The separate `@grida/auth/providers` entry owns API keys under GRIDA-SEC-014;
   sharing private-file and lock primitives does not share account authority. Its
   single-writer lifecycle serializes mutations, rejects overlapping login
   and refresh, and invalidates stale work on logout/cancellation. Accepted
   refresh rotations survive a later identity-check failure; the access token
   and identity remain the last verified values until that check succeeds. Logout
   clears this custody before remote work. It constrains the captured JWT to
   the configured issuer/client/user and a non-nil session ID; missing session
   targeting cannot reach an issuer fallback to account-wide logout. Expired
   or near-expired logout performs at most one detached refresh in memory and
   requires the same session binding. It never persists the renewed credentials
   or emits signed-in metadata after clearing. Live identity verifies the
   selected bearer before requesting only `scope=local`; failed remote revocation
   is reported rather than changing to global/grant revocation. Only completed
   200/204 responses confirm logout. The client discards every logout response
   body and limits CLI failure diagnostics to a fixed stage and, for a response
   from the issuer, the HTTP status.
5. **Durable profile authority.** The Node and Rust custody owners bind a private profile to
   canonical home, issuer, client ID, and API origin. Keyring is the initial
   default; explicit file selection is remembered. Backend failure never
   selects another store. Keyring writes require exact read-back, established
   entries cannot disappear into a signed-out result, and logout retains a
   secret-free revision. File custody validates ownership, permissions, links,
   and macOS ACL grants; atomic replacement never publishes partial JSON.
   Backend migration records intent before copying credentials and blocks auth
   until old-backend cleanup completes. Pending migration resumes explicitly.
6. **Cross-process mutation authority.** Every coordinated lifecycle mutation,
   including verification and empty logout, shares one profile lock and advances
   its durable revision. Login captures a revision before consent and compares
   it on commit, without holding a lock during browser interaction. SQLite OS
   locks release on process exit; acquisition times out without stealing a
   running lock. The lock carries no credentials and never rolls back completed
   custody writes. Accepted rotation survives later identity failure. Unpublished
   temporary credential files are cleaned under authority, never adopted.
7. **Fixed native account transport.** `requestAccount` owns credential-bearing
   requests to the configured API origin: `organizations.list` accepts only an
   optional positive safe-integer cursor; `credits.read` requires a positive
   safe-integer organization ID. There is no arbitrary URL, method,
   header, user selector, token getter, or caller-installed operation. The
   package validates bounded ordered pages and credits with a matching organization,
   explicit cache states, safe integer amounts, valid timestamps and consistent
   gate fields. Extra fields are discarded; failures expose safe codes. Billing
   policy remains server-owned. Near-expiry refresh and result acceptance share
   coordinated custody; accepted rotations survive read failure. HTTP failures are never replayed.
   Same-instance logout fences pending reads; another process's logout is
   ordered after any read already accepted under the profile lock. Accepted
   data and already-sent remote work cannot be retracted.
8. **Membership-scoped organization reads.** The enforcing account adapter
   verifies the live native bearer before creating a database source with that
   exact Authorization value and the same configured project's publishable key.
   The fixed GET selects only `id,name,display_name` from `public.organization`;
   existing membership RLS decides visibility. No cookie client, service role,
   RPC, browser organization preference, or caller-selected user is involved.
   Exact RLS-visible counts and validated ascending IDs preserve page continuation
   despite a lower database row cap. Zero visible rows succeed explicitly;
   database failures and malformed/incomplete results never become empty accounts.
9. **Passive credits retain membership authority.** The issuer live-verifies
   the native bearer before the fixed Platform credit transport. It forwards
   original native authority only as `X-Grida-Native-Token` with the separate
   `platform.grida-ssr` workload credential. Platform checks current canonical
   membership and permits native authority only on the passive credits route.
   The adapter validates matching org, unknown-versus-zero state, original cache
   time, exact safe integers, and gate fields before returning the published DTO.
   Missing configuration, denied membership, or malformed/incomplete results
   never become a balance. No source financial-view fallback, provisioning,
   refresh, or provider call occurs. A display projection cannot authorize paid
   execution; an already-authorized read is not instantaneous revocation.
10. **Fixed scoped-GG exchange.** `requestGgAccess` accepts only an explicit
    positive safe-integer organization ID and posts to the configured API origin's
    `/api/v1/auth/gg`. A missing construction-time memory sink fails before custody
    or I/O. The package validates and freezes a bounded grant matching that org,
    with expiry in the future and at most 960 seconds from its clock. It rechecks
    expiry before invoking the captured synchronous sink under the same custody
    and generation authority as account reads. Only the sink receives the GG
    token; the public result contains organization/expiry metadata. Neither
    account custody nor storage gains a GG token. Logout before invocation fences
    delivery; a later logout or throwing sink cannot recall an accepted grant.
    There is no automatic replay, remint or weaker credential fallback. The
    server independently verifies the live OAuth bearer and explicit current-user
    membership before the shared GG mint policy signs a token.
11. **Thin CLI account host.** Account commands select the public hosted
    registration pinned in the executable: fixed HTTPS issuer/API, client ID and
    registered loopback callbacks. No environment or repository configuration
    changes hosted destination authority. Custody uses the canonical Grida home
    or an explicit absolute `GRIDA_HOME`, with issuer/client/API profile binding.
    The bundled `sb_publishable_...` project key supplies admission only on the
    fixed issuer logout request, alongside the user bearer. It is not identity;
    key rotation does not create a different credential profile. Secret/service
    keys and legacy JWT keys fail configuration validation before custody.
    Empty/relative overrides and filesystem-root/user-home targets fail before
    custody. The explicit local fixture file remains bounded and owner-controlled,
    accepts only the fixed local issuer/API and registered callbacks, and requires
    a separate home outside ordinary Grida home, including filesystem aliases.
    Invalid local configuration never falls back to hosted authority. The host
    discovers no dotenv/repository configuration, Desktop cookies or provider keys. Browser
    launch uses a fixed OS executable with a constructed environment and one
    validated authorization URL argument, without a shell or `BROWSER` override.
    Explicit manual login writes that URL only to stderr. Noninteractive reads
    never start login. The fixed command grammar delegates to public auth/account
    owners; JSON and terminal output contain safe DTOs or classified failures,
    never arbitrary exception objects. Help, version and docs do not open custody
    or network. Cancellation closes pending login but waits for noncancellable
    custody work, reporting that a write may have completed.
    Media commands' BYOK inputs and shared provider store are separate under
    GRIDA-SEC-013/014 and are never consulted by account custody. Native GG generation
    consumes the fixed scoped handoff in rule 10, not an account-token getter.

**Limits and adoption gates.** Producer tests are not deployment certification.
The real local Auth 2.196.0 consumer proof has passed login/denial/consent reuse,
code replay rejection, bearer credential rejection, rotating refresh, seeded
organization RLS, and session-local, grant-wide, and account-wide revocation.
The hosted issuer reported Auth 2.199.0 and returned HTTP 403 for session-local
logout after a successful CLI login and account read. Auth 2.198.0 began
rejecting client OAuth sessions at `/logout`. CLI custody was cleared with
revocation unconfirmed. The
[Supabase Auth revocation issue](https://github.com/supabase/auth/issues/2998)
tracks issuer support for ending a single OAuth session.
The public native organization-page operation also passed the real local API/RLS
proof: separate users see their own organizations, a temporary non-owner
membership becomes visible and then disappears with the same native token, and
the copied package lists organizations across process restarts.
The credits extension passed member/outsider/removal reads, direct REST isolation,
unprovisioned and unobserved cache versus zero, the shared gate's boundary cases,
and unchanged cache snapshots around each read. The account client and copied
auth/account packages also passed explicit/sole-member selection and credits
across process restarts. Subscription billing remains outside this milestone.
The GG extension also passed against local Auth 2.196.0 and PostgreSQL
15.8.1.085: native OAuth mint, GG-only model-list access, cross-user and
removed-membership denial, revocation, and copied-package restart/remint with
unchanged billing snapshots and no persisted GG grant. An accepted grant retained
its documented expiry window. Neither this local result nor offline checks
substitute for hosted routing verification and the ingress assumptions under GRIDA-SEC-012. A model-list
result establishes access, not credit eligibility or provider readiness.
It also passed separate-process restart using a copied package and disposable
test custody. This verifies the local fixture and that test adapter; separate
durable custody tests exercise the Node storage and cross-process contract.
The local proof uses Next.js development mode, whose page renderer replaces
HTML Cache-Control with `no-cache, must-revalidate`. Consent remains
`force-dynamic` with configured `no-store`; the actual hosted HTML header must
be verified before deployment. JSON identity and consent decision responses
retain `no-store` and are asserted by the local proof.
The deployed issuer must enforce signature verification and live-session
rejection on userinfo, with session-local logout proved against its actual
version and gateway. Client registration remains administrative; dynamic
registration is outside this boundary. Durable custody currently supports local
macOS/Linux filesystems; Node custody requires a main-thread host. Rust CLI
blocking work retains the same SQLite authority through settlement. Windows
account custody and worker-thread Node custody fail closed. The OS, dependencies, and same-user process are trusted;
keyring storage does not isolate credentials from authorized same-user code.
Native keyring access may prompt and cannot safely be cancelled mid-write. A
crash between issuer rotation and saving can require login. Post-rename sync
failure may report failure after a complete write; it never rolls back a spent
token. Filesystem backups/snapshots are outside local cleanup guarantees.
Explicit file recovery of uninitialized metadata cannot clean untracked keyring
entries after manual metadata loss; deleting profile files is not logout.
Existing web/Desktop global logout may revoke native
sessions, and other APIs may accept already-issued JWTs until expiry. Native
OAuth retains the user's existing account authority beyond the CLI command
vocabulary; neither identity scopes nor client-side transport restrict existing
database/API permissions. Organization listing uses existing RLS. Other account,
billing, and GG operations still need their own server authorization; identity
verification supplies none implicitly. Organization pages observe current
membership separately, without a snapshot guarantee across page requests.

The former TypeScript CLI remains in Git history. Reviewed golden CLI cases,
current TypeScript SDK consumers and frozen custody fixtures retain the ongoing
contracts without building or executing the retired CLI.
The obsolete TypeScript archive preparer, installed proofs, Linux smoke and CLI
Node preloads were removed after native cutover: they depended on the retired
package manifest, and their interception could not constrain a Rust process.
Their historical results remain in Git; they are not current acceptance gates.
The [native installed proof](scripts/cli-contracts/installed.mjs) exercises the
current executable directly, while the real local-issuer proof below covers
the independently provisioned OAuth service. Neither certifies hosted deployment.

**Files bound by this id.**

- [Native installed OAuth proof](scripts/cli-local/native-proof.mjs) and
  [guard tests](scripts/cli-local/native-proof.test.mjs) — the real native CLI
  against an explicitly owned local issuer, isolated custody and fixed fixture
  origins. Test setup never grants arbitrary issuer or production authority.

- Native implementation and synthetic cross-language verification: [crates/grida-auth/README.md](crates/grida-auth/README.md),
  [crates/grida-auth/src/conformance.rs](crates/grida-auth/src/conformance.rs),
  [crates/grida-cli/src/account_tests.rs](crates/grida-cli/src/account_tests.rs),
  [crates/grida-cli/src/http_tests.rs](crates/grida-cli/src/http_tests.rs),
  [scripts/cli-contracts/auth-driver.mjs](scripts/cli-contracts/auth-driver.mjs),
  [scripts/cli-contracts/auth-keyring.test.mjs](scripts/cli-contracts/auth-keyring.test.mjs),
  [scripts/cli-contracts/auth-macos.mjs](scripts/cli-contracts/auth-macos.mjs),
  [scripts/cli-contracts/auth-macos.test.mjs](scripts/cli-contracts/auth-macos.test.mjs),
  [scripts/cli-contracts/auth-linux.sh](scripts/cli-contracts/auth-linux.sh),
  [scripts/cli-contracts/auth-process.test.mjs](scripts/cli-contracts/auth-process.test.mjs),
  [scripts/cli-contracts/cli.mjs](scripts/cli-contracts/cli.mjs).
  The frozen [account-v1 contract](packages/grida-auth/fixtures/account-v1/README.md)
  and [custody bytes](packages/grida-auth/fixtures/account-v1/custody.json) check
  historical profile binding, file/keyring envelopes and logout tombstones
  against the current owners without native credential access.
  These preserve this boundary. Rust conformance adapters, where present, are
  feature-gated and excluded from the distributed executable.
  The native keyring gate exercises the production logout tombstone and revision
  contract across all four TypeScript/Rust process pairings, with exact native
  readback after restart. The fixture creator cleans up only its uniquely
  bound disposable entries; cross-application item deletion is not account custody.
  macOS checks require explicit opt-in and allow local applications to access
  newly created, uniquely labelled synthetic entries. This verifies custody
  bytes and lifecycle, not application-authorization policy; macOS signing
  partitions and keychain locks may still prompt. Cleanup matches the fixture's
  unique label as well as service/account. Developer runs change no existing
  item, default/search preference, or global access policy. The separate macOS
  CI wrapper requires explicit opt-in and GitHub-hosted runner metadata. It
  creates a private synthetic keychain, snapshots and temporarily changes only
  that disposable runner user's default/search preferences, and verifies its
  owned marker and selected keychain before starting native operations. Exact
  fixture label/service/account/path selectors constrain partition changes to
  confirmed created items. The wrapper terminates its owned test process group
  before restoring preferences and removing the keychain; unconfirmed process
  termination retains the private keychain for runner disposal. Cleanup failures
  fail the gate, and abrupt cancellation relies on disposable VM destruction.
  Pure tests check guards and command/cleanup scope without OS credential calls;
  actual unattended behavior requires qualification by the hosted macOS workflow.

- [editor/lib/auth/oauth-server.ts](editor/lib/auth/oauth-server.ts),
  [bearer.ts](editor/lib/auth/bearer.ts), and
  [oauth-consent.ts](editor/lib/auth/oauth-consent.ts) — configured authority,
  issuer verification, consent proof, and callback policy. Configuration
  separation and fail-closed validation are covered by
  [oauth-server.test.ts](editor/lib/auth/__tests__/oauth-server.test.ts).
- Native CLI [grammar](crates/grida-cli/src/grammar.rs),
  [safe failure types](crates/grida-cli/src/lib.rs),
  [process entry](crates/grida-cli/src/main.rs) and
  [output](crates/grida-cli/src/output.rs) — offline parsing and safe errors,
  checked by adjacent Rust tests and [shared cases](scripts/cli-contracts/cases.json).
  [Native host](crates/grida-cli/src/host.rs), [account composition](crates/grida-cli/src/account.rs),
  [command runtime](crates/grida-cli/src/runtime.rs), [safe domain errors](crates/grida-cli/src/error.rs)
  and [HTTP](crates/grida-cli/src/http.rs) enforce the same shipped/local registration and fixed account routes.
- Rust account custody: [client](crates/grida-auth/src/client.rs),
  [configuration](crates/grida-auth/src/config.rs), [custody](crates/grida-auth/src/custody.rs),
  [keyring](crates/grida-auth/src/keyring.rs), [private native files/locks](crates/grida-auth/src/native.rs),
  [wire projections](crates/grida-auth/src/wire.rs) and [entry](crates/grida-auth/src/lib.rs).
  Blocking mutations retain their SQLite guard through publication; CLI joins them before reporting interruption.
- [Consent page](<editor/app/(untracked)/oauth/consent/page.tsx>),
  [decision route](<editor/app/(api)/private/oauth/decision/route.ts>), and
  [identity route](<editor/app/(api)/(public)/api/v1/auth/me/route.ts>) — browser
  and native entry points. Their producer tests are
  [oauth-bearer.test.ts](editor/lib/auth/__tests__/oauth-bearer.test.ts),
  [oauth-consent.test.ts](editor/lib/auth/__tests__/oauth-consent.test.ts), and
  [oauth-web.test.tsx](editor/lib/auth/__tests__/oauth-web.test.tsx).
- [Shared native HTTP owner](editor/lib/api/native.ts) and
  [shared bearer data transport](editor/lib/supabase/native-data.ts) — one live
  authenticator, safe HTTP envelope and bounded public-schema REST reader for
  the fixed account/GG adapters; covered by their adapter and data-source tests.
- [Account HTTP adapter](editor/lib/api/account.ts) and its
  [tests](editor/lib/api/account.test.ts) — the identity binding owns live bearer
  verification, input/output validation, bodyless HEAD/OPTIONS, and safe errors.
  Machine request dispatch is separately governed by GRIDA-SEC-012.
- [Native GG route](<editor/app/(api)/(public)/api/v1/auth/gg/route.ts>),
  [GG adapter](editor/lib/api/gg.ts) and [tests](editor/lib/api/gg.test.ts),
  [member query](editor/lib/supabase/gg-data.ts) and
  [tests](editor/lib/supabase/gg-data.test.ts) — fixed account-to-GG exchange,
  shared live verification and explicit same-user membership; also GRIDA-SEC-006/012.
- [Organization route](<editor/app/(api)/(public)/api/v1/account/organizations/route.ts>)
  and [route tests](editor/lib/api/organizations.test.ts),
  [account projection](editor/lib/account/account.ts) and
  [projection tests](editor/lib/account/account.test.ts),
  [RLS data source](editor/lib/supabase/account-data.ts) and
  [data-source tests](editor/lib/supabase/account-data.test.ts) — native authority
  reaches fixed user-scoped reads without cookie or privileged-client dependencies.
- [Credits route](<editor/app/(api)/(public)/api/v1/account/credits/route.ts>) and
  [route tests](editor/lib/api/credits.test.ts),
  [native Platform adapter](editor/lib/platform/native-credits.ts) and
  [tests](editor/lib/platform/native-credits.test.ts),
  [fixed billing transport](editor/lib/platform/billing-consumer.ts) and
  [tests](editor/lib/platform/billing-consumer.test.ts) — passive Platform
  projection with original native authority, exact DTO validation, and no source
  financial fallback; also GRIDA-SEC-012.
- [Historical credits-view migration](supabase/migrations/20260909103531_grida_billing_credits.sql)
  and [schema record](supabase/schemas/grida_billing.sql) retain source history.
  They do not define current runtime credit authority.
- [Analytics-free layout](<editor/app/(untracked)/layout.tsx>) and
  [response headers](editor/next.config.ts) — retain GRIDA-SEC-005 while also
  protecting this consent ceremony.
- [Native lifecycle](packages/grida-auth/src/auth-client.ts),
  [Node adapter](packages/grida-auth/src/node.ts), and
  [public export](packages/grida-auth/src/index.ts) — independent host contract,
  loopback, transport, and secret custody; pinned by
  [lifecycle tests](packages/grida-auth/src/auth-client.test.ts) and
  [Node tests](packages/grida-auth/src/node.test.ts). The
  [package contract](packages/grida-auth/README.md) records both custody modes
  and their limits.
- [Credential store](packages/grida-auth/src/credential-store.ts),
  [keyring adapter](packages/grida-auth/src/keyring.ts),
  [private files](packages/grida-auth/src/private-files.ts), and
  [profile lock](packages/grida-auth/src/profile-lock.ts) — durable custody,
  backend transitions, file protection, and crash-released authority. Adjacent
  tests are [store](packages/grida-auth/src/credential-store.test.ts),
  [keyring](packages/grida-auth/src/keyring.test.ts),
  [files](packages/grida-auth/src/private-files.test.ts), and
  [lock](packages/grida-auth/src/profile-lock.test.ts).
- [Persistent native consumer](packages/grida-auth/src/persistent-auth.test.ts)
  exercises the public package from isolated subprocesses. The
  [build configuration](packages/grida-auth/tsdown.config.mts) retains standalone
  file-mode consumption and leaves native keyring loading lazy.
- The [local auth workflow](.github/workflows/auth-local.yml) also runs the
  native custody suite on macOS/Linux, with an owned-entry macOS keyring smoke.
- The [local consumer proof](editor/e2e/auth-oauth.spec.mts) and
  [copied-package probe](scripts/auth-local/native-probe.mjs) also obey the
  separate local provisioning boundary, GRIDA-SEC-011.
- [CLI OAuth client registration](crates/grida-cli/src/host.rs),
  [CLI host](crates/grida-cli/src/host.rs) and
  [host tests](crates/grida-cli/src/host_tests.rs),
  [command lifecycle](crates/grida-cli/src/runtime.rs) and
  [lifecycle tests](scripts/cli-contracts/installed.mjs),
  [process entry](crates/grida-cli/src/main.rs),
  [grammar](crates/grida-cli/src/grammar.rs) and
  [grammar tests](scripts/cli-contracts/cases.json),
  [output](crates/grida-cli/src/output.rs) and
  [output tests](crates/grida-cli/src/output.rs) — fixed operations,
  independent custody, explicit browser launch, and safe presentation.
- The [installed native proof](scripts/cli-contracts/installed.mjs) checks manual
  callback login, account reads, cancellation and local logout with synthetic
  local endpoints and private custody. Hosted registration is pinned by the
  [host tests](crates/grida-cli/src/host_tests.rs); neither is hosted OAuth
  enforcement evidence.
- [CLI launcher](packages/grida-cli/native/bin.mjs) and
  [contributor contract](packages/grida-cli/CONTRIBUTING.md) select a prebuilt native executable without credential access
  and document the hosted deployment/acceptance gates. The
  [real-issuer proof contract](scripts/cli-local/README.md) describes native
  file custody across local login, restart, concurrency, reads and logout,
  without injecting an application clock; fixture isolation is GRIDA-SEC-011.
- [Auth lifecycle tests](packages/grida-auth/src/auth-client.test.ts) and
  [persistent auth tests](packages/grida-auth/src/persistent-auth.test.ts) exercise
  controlled-clock refresh/logout behavior separately from installed CLI
  acceptance. The [mixed-process contracts](scripts/cli-contracts/auth-process.test.mjs)
  exercise TypeScript/Rust custody and serialized refresh with synthetic sessions.
- [Native package installation proof](scripts/cli-release/native-proof.mjs) and
  [native release workflow](.github/workflows/cli-native.yml) verify the bundled
  archive and installed launcher across the release matrix, including Alpine;
  they do not establish real-issuer or keyring support on every target.

---

### `GRIDA-SEC-011` — Local Supabase OAuth provisioning boundary

**What it protects.** The OAuth proof provisions and stops only its owned,
disposable `grida_auth_test` fixture. Its tooling does not inherit hosted
credentials, linked-project state, or the ordinary editor environment.
GRIDA-SEC-010 separately governs the account authority exercised by the proof.

**Vulnerable scenario (prevented).** A developer or CI run accidentally uses
an inherited Supabase token, linked project, Docker context, or dotenv file to
provision against the wrong infrastructure; cleanup stops another local stack;
or a test emits credentials through browser artifacts. This harness exercises
administrative OAuth registration and real account sessions, so ordinary test
defaults would cross those boundaries.

**How the code prevents it.**

1. **Fixed fixture authority.** Configuration pins project, origins, callback
   allowlist, and tool versions. State validation checks canonical private
   paths and the reviewed TOML hash. CLI calls use an explicit workdir and Unix
   Docker socket, with no login, link, hosted management, or stop-all operation.
2. **No ambient credentials.** Child environments are constructed from scratch
   with a private home. Only allowlisted repository migrations and seed are
   copied; linked metadata and ancestor dotenv files are refused before CLI
   use. Editor snapshots exclude dotenv and generated files and load only
   fixture settings. Outputs use a `0700` directory and `0600` secret files.
3. **Owned lifecycle.** A fixture lock and state identity gate inspection and
   cleanup. Start refuses occupied fixture ports, containers, or volumes;
   stop names only the owned project and uses `--no-backup`.
4. **Explicit local registration.** Bootstrap uses only the fixed local API
   and does not follow redirects. It checks the actual Auth image/version,
   issuer discovery, and disabled dynamic registration, then creates or reuses
   a fixture public client with `token_endpoint_auth_method=none` and exact
   callbacks. Public client configuration excludes administrative credentials.
   Bootstrap creates fresh independent consent and GG signing secrets in the
   private fixture output; neither is inherited from the developer environment.
5. **Contained proof execution.** The dedicated editor uses Node fetch/TCP
   guards; the consumer restricts browser and fetch destinations to exact
   fixture origins. Its dedicated runner disables traces, video, screenshots,
   and service workers; the ordinary runner excludes this test. The standalone
   probe uses private disposable custody and safe IPC results. Its scoped GG
   recipient holds the grant in memory for one fixed same-origin model-list
   request and discards it; it exports no account/GG token through IPC. Fresh
   fixture signing authority is separately governed by GRIDA-SEC-006. Offline configs
   skip env loading. CI verifies the downloaded CLI checksum, supplies no hosted
   credentials, cleans up only its fixture, and uploads no credential artifacts.
   The installed native CLI proof verifies the candidate's single archive and
   all eight bundled executable hashes, then installs offline into a private
   tree. It selects production file custody explicitly before session access,
   captures manual authorization URLs only in memory, and supplies the fixed
   local registration to the production native host. It does not open the OS
   keyring. Reports contain hashes and safe phase metadata only; owned
   browser/profile/process cleanup precedes report writing. This installed
   proof does not intercept native network calls or inject an application clock.
   The separate current auth-package probe advances its own application clock
   to exercise detached logout renewal without modifying issuer time, tokens
   or credential files. The auth fixture explicitly asserts the logout admission
   key and its absence on other account requests; the more permissive local
   gateway alone cannot prove hosted key admission. Both captured and renewed
   refresh tokens must fail after logout, while another native session and the
   browser remain usable.

**Limits.** This is local provisioning, not hosted deployment certification.
The executable, repository, dependencies, Docker engine, and same-user process
environment are trusted. The retained auth-local Node guard allows other
loopback ports and Unix sockets and is not an OS network sandbox. Native CLI
destination admission belongs to the production host and HTTP adapter, not this
guard. The retired TypeScript CLI proof and its preloads were removed because
their package and interception assumptions do not apply to the native executable.
The harness checks executable versions;
checksum verification belongs to release acquisition and CI. Public container
image downloads remain necessary. The original injected-custody probe does not
prove durable product storage. The separately installed CLI proof exercises the
production file backend and cross-process lock on its recorded platform; it does
not certify an OS sandbox, hostile-local-user protection, hosted registration,
the system browser launcher, or OS keyring availability.

**Files bound by this id.**

- [Native installed OAuth proof](scripts/cli-local/native-proof.mjs) and
  [guard tests](scripts/cli-local/native-proof.test.mjs) — the real native CLI
  against an explicitly owned local issuer, isolated custody and fixed fixture
  origins. Test setup never grants arbitrary issuer or production authority.

- [guards.mjs](scripts/auth-local/guards.mjs),
  [stack.mjs](scripts/auth-local/stack.mjs), and
  [config.toml](scripts/auth-local/config.toml) — destinations, ownership,
  environment, lifecycle, and registration.
- [editor.mjs](scripts/auth-local/editor.mjs),
  [network.cjs](scripts/auth-local/network.cjs), and
  [native-probe.mjs](scripts/auth-local/native-probe.mjs) — isolated hosts.
  [discovery.mjs](scripts/auth-local/discovery.mjs) supplies anonymous synthetic
  model, endpoint and operation documents on loopback; it rejects execution,
  credentials and request bodies. A latched loopback-only verdict is checked by CI
  after both proofs; cleanup cannot hide a prior violation. No public Gateway
  request is needed.
- [guards.test.mjs](scripts/auth-local/guards.test.mjs),
  [network.test.mjs](scripts/auth-local/network.test.mjs),
  [discovery.test.mjs](scripts/auth-local/discovery.test.mjs), and
  [consumer proof](editor/e2e/auth-oauth.spec.mts) — adjacent verification.
- [Dedicated Playwright config](editor/playwright.auth.config.ts),
  [ordinary Playwright config](editor/playwright.config.ts),
  [offline Vitest config](editor/vitest.oauth.config.ts),
  [CI workflow](.github/workflows/auth-local.yml), and
  [harness contract](scripts/auth-local/README.md) — execution and adoption.
- [Installed native proof contract](scripts/cli-local/README.md) — separate
  native processes and production file custody using this fixture's registered
  client, with explicit limits on expiry, keyring and network-isolation evidence.

---

### `GRIDA-SEC-012` — Machine API request isolation

**What it protects.** `/api/v1` requests cannot acquire browser authority or be
handled as tenant pages through the shared Next.js web pipeline. Newly bound
account and funded 3D routes select an operation whose adapter supplies authentication and
HTTP policy; declaring a route does not let its author silently omit those rules.
Native account credentials remain GRIDA-SEC-010; GG credentials remain GRIDA-SEC-006.

**Vulnerable scenario (prevented).** A web redirect or maintenance page replaces
an API response; cookie refresh mutates a machine caller's session; host-based
tenant routing intercepts an API path; or a route declares account authentication
but exports its own unguarded handler. A shared helper can also accidentally pull
browser cookies, UI code or request-global state into account operations.

**How the code prevents it.**

1. **Early, explicit machine dispatch.** `proxy.ts` classifies the reserved
   namespace before importing browser maintenance, cookie, tenant or Desktop
   dependencies. `policy.ts` accepts configured Host authorities only, ignores
   forwarded host claims, and admits registered paths only. Unknown paths,
   unsupported hosts, encoded aliases and noncanonical casing receive safe 404s.
   Invalid configuration and explicit API maintenance receive safe 503s. These
   responses are uncached, carry no cookies or redirects, and grant no identity.
2. **Pre-proxy routing is part of the boundary.** `next.config.ts` replaces
   automatic trailing-slash redirection with its web-only equivalent and excludes
   the reserved namespace from the existing generic web connect redirect. The
   shared namespace pattern covers percent-encoded ASCII aliases too. Config
   tests match actual header/redirect/rewrite rules against API paths; the local
   production-mode proof also exercises real Next routing and web positive controls.
3. **Bindings enforce authority.** `operations.ts` is the complete inventory.
   `account.ts` and `gg.ts` accept only their implemented operations. The shared
   `native.ts` owner validates the declared credential/response policy and
   verifies the live OAuth bearer,
   validates and projects identity fields, rejects input on the input-free identity
   operation, and owns all seven method exports. HEAD retains authentication;
   OPTIONS discloses only allowed methods. Rejected methods and input never call
   the issuer. Empty-body inspection has a deadline and rejects actual payloads.
   Organization listing accepts only a canonical cursor and projects bounded pages.
   Credits require a canonical org ID, query a fixed membership-scoped view and
   return a passive projection. Both create the RLS source only after verification,
   preserve that exact bearer and ignore browser defaults.
   Native GG mint accepts only POST with one explicit JSON organization ID;
   bodyless OPTIONS declares its methods, while GET/HEAD and other methods are 405. The parser rejects extra/duplicate fields, query input, malformed UTF-8,
   invalid media/encoding/length declarations and noncanonical IDs before issuer
   work. It bounds route-entry body reads to 1024 bytes and one second. The shared
   REST transport retains the verified bearer and uses the independently configured
   same-project Data API origin, never a destination derived from the Auth issuer;
   the mint's member query filters that user and organization together before
   the GG owner signs. Authentication,
   parsing, membership and signing failures keep the native no-store envelope.
   The separate `gg-media` binding admits exactly the four `/api/v1/ai/3d/`
   operations under GRIDA-SEC-006; it does not use native account authentication.
   Routes export only its fixed seven-method template, Node runtime, dynamic
   execution and `maxDuration = 800`. Only POST executes; bodyless OPTIONS
   advertises methods, and all other methods return 405. GG verification precedes
   per-user quota and the 64 KiB/one-second JSON body reader. Query arguments,
   content encodings, malformed UTF-8, invalid length declarations, unknown
   fields and unauthorized upload refs fail without provider execution. The
   native SDK validates operation-specific controls after reference substitution.
   Results are no-store JSON with no-referrer/nosniff headers; 64 MiB GLB bytes
   are encoded in aligned chunks rather than one buffered base64 response.
4. **Source checks reject drift.** `audit-api.ts` compares real App/Pages route
   placements with the inventory and verifies the complete native binding AST.
   New handlers cannot use the seven pinned legacy GG/catalogue exceptions.
   Resolved import traversal checks API/account/GG owners, including aliases,
   re-exports and installed package runtime entries, for Next/React, browser/UI,
   dynamic-loader and environment-ownership violations. Invalid fixture trees
   prove the checks fail. The API workflow runs on every PR without path filters.
   The GG extension pins its four paths, credential family, POST/OPTIONS policy
   and complete binding AST. Exactly one reviewed dependency edge is exempted
   from the browser-free API traversal:
   `lib/api/gg-media.ts` → `lib/ai/gg-three-d.ts`. That named execution owner passes
   the verified org into the existing GRIDA-SEC-003 billing seam, whose privileged
   billing/provider graph is reviewed separately. This is not a generic graph
   exemption: direct browser imports in the GG adapter and account/API imports
   of the execution seam still fail the audit. The AI seam's independent import
   audit and lint rules restrict portable SDK execution to its exact owners.
5. **Runtime proof stays local.** `scripts/api-local` builds a private production
   Next snapshot from the real API, proxy and config sources. Its synthetic
   loopback Auth and Data servers reject crossed service requests; web tripwires
   verify two-user identity/cache separation, credential rejection, method/input
   errors, configured hosts, API maintenance,
   organization pagination and failure semantics, and production insiders gating.
   The GG extension uses a fresh synthetic signing key with the real mint and
   model-list implementations, including credential-family separation and
   missing-signing-configuration cases, without a credit query or provider call.
   Its synthetic database exposes rows for the exact bearer only; this exercises
   request wiring, while real Supabase RLS is proved separately. It constructs the child environment, copies
   no dotenv/session files, bounds requests/process waits and removes owned
   source/build/listeners. Application network guards reject unowned destinations;
   no hosted credentials or uploaded artifacts are required.

**Limits.** This protects the managed namespace and binding conventions; source
checks are not a sandbox against malicious repository authors. Existing GG and
catalogue handlers remain explicit legacy bindings with their own credential,
streaming, error and cache contracts. Fixed native operations currently cover
identity, organization listing, cached credits and GG access. The separate funded
3D binding owns its described HTTP/authentication/input policy; provider execution
and billing remain GRIDA-SEC-003/006, including the synchronous limitation in
[KI-BILL-005](docs/wg/platform/billing/known-issues.md#ki-bill-005--tripo-jobs-without-an-observed-terminal-receipt-need-reconciliation).
Next may normalize malformed repeated
slashes or backslashes with a redirect before proxy; the machine response
contract applies to paths admitted by that framework parsing layer.
Next.js 16.2.6's Node proxy clones POST bodies in `next-server.js` and awaits
`requestData.body.finalize()` before route entry. In `body-streams.js`, that
finalizer awaits the original stream's `endPromise`. The application's
1024-byte/one-second mint parser therefore does not bound pre-route upload
buffering or upload time. Managed Vercel deployments rely on the platform's
request-size limits and slow-client protections for this shared ingress layer:
Vercel documents a [4 MB Routing Middleware body limit](https://vercel.com/docs/routing-middleware#limits-on-requests),
a [4.5 MB Function payload limit](https://vercel.com/docs/functions/limitations#request-body-size),
and [pre-routing Slowloris defenses](https://vercel.com/blog/life-of-a-vercel-request-what-happens-when-a-user-presses-enter).
These are hosting assumptions, not guarantees implemented by the mint parser.
The application promises no particular network upload deadline; a function's
execution timeout does not establish one. Deployment checks must confirm the
intended hosting/routing path. Self-hosted deployments must supply their own
ingress size and slow-client controls before exposing the application.
The local HTTP proof replaces unrelated web services with tripwires and uses a
synthetic issuer. It does not certify the full web build, actual Supabase
cryptography/RLS, those web modules' import side effects, or deployment routing.
GRIDA-SEC-011's real local OAuth proof remains separate. The runtime, repository,
installed dependencies, native build tools and same-user host are trusted;
application network hooks are not an OS sandbox. Hosted verification remains a
release requirement.

**Files bound by this id.**

- [API guide](editor/lib/api/README.md), [inventory](editor/lib/api/operations.ts),
  [policy](editor/lib/api/policy.ts), and [policy tests](editor/lib/api/policy.test.ts).
- [Funded 3D binding](editor/lib/api/gg-media.ts),
  [HTTP contract tests](editor/lib/api/gg-media.test.ts),
  [upload references](editor/lib/gg/uploads.ts) and
  [reference tests](editor/lib/gg/uploads.test.ts) — scoped GG auth, subject/org
  custody, bounded inputs and streamed output; also GRIDA-SEC-006. The four routes
  are [uploads](<editor/app/(api)/(public)/api/v1/ai/3d/uploads/route.ts>),
  [model-generation](<editor/app/(api)/(public)/api/v1/ai/3d/model-generation/route.ts>),
  [rig-check](<editor/app/(api)/(public)/api/v1/ai/3d/rig-check/route.ts>) and
  [rigging](<editor/app/(api)/(public)/api/v1/ai/3d/rigging/route.ts>).
- [Account adapter](editor/lib/api/account.ts), [adapter tests](editor/lib/api/account.test.ts),
  and [identity binding](<editor/app/(api)/(public)/api/v1/auth/me/route.ts>) — also GRIDA-SEC-010.
- [Shared native HTTP owner](editor/lib/api/native.ts) and
  [shared bearer REST transport](editor/lib/supabase/native-data.ts) — fixed
  bindings share authentication, response policy and bounded reads; also GRIDA-SEC-010.
- [Native GG binding](<editor/app/(api)/(public)/api/v1/auth/gg/route.ts>),
  [adapter](editor/lib/api/gg.ts) and [tests](editor/lib/api/gg.test.ts),
  [member source](editor/lib/supabase/gg-data.ts) and
  [tests](editor/lib/supabase/gg-data.test.ts) — explicit native authority and
  member lookup before the shared GRIDA-SEC-006 token owner; also GRIDA-SEC-010.
- [Organization binding](<editor/app/(api)/(public)/api/v1/account/organizations/route.ts>),
  [operation tests](editor/lib/api/organizations.test.ts),
  [account projection](editor/lib/account/account.ts) and
  [tests](editor/lib/account/account.test.ts), and
  [RLS data source](editor/lib/supabase/account-data.ts) and
  [tests](editor/lib/supabase/account-data.test.ts) — also GRIDA-SEC-010.
- [Credits binding](<editor/app/(api)/(public)/api/v1/account/credits/route.ts>) and
  [operation tests](editor/lib/api/credits.test.ts),
  [native Platform adapter](editor/lib/platform/native-credits.ts) and
  [tests](editor/lib/platform/native-credits.test.ts),
  [fixed transport](editor/lib/platform/billing-consumer.ts) and
  [tests](editor/lib/platform/billing-consumer.test.ts) — also GRIDA-SEC-010.
- [Proxy](editor/proxy.ts), [dispatch tests](editor/lib/api/proxy.test.ts),
  [Next config](editor/next.config.ts), and [routing tests](editor/lib/api/routing.test.ts).
- [Source audit](editor/scripts/audit-api.ts), [audit tests](editor/scripts/audit-api.test.ts),
  [offline configuration](editor/vitest.api.config.ts), and [CI workflow](.github/workflows/api.yml).
- [HTTP proof](scripts/api-local/proof.mjs), [network guards](scripts/api-local/network.cjs),
  [guard tests](scripts/api-local/network.test.mjs), and [proof guide](scripts/api-local/README.md).

---

### `GRIDA-SEC-013` — CLI media credential, egress and output boundary

**What it protects.** An independent `grida` process consumes explicit BYOK keys
or a scoped GG grant and writes generated media to a user-selected local directory.
Provider data cannot choose credential destinations or output filenames.
An examples registry can supply project contents only inside a new folder.
Account credentials stay with GRIDA-SEC-010. GG's cryptographic scope stays with
GRIDA-SEC-006. This is a CLI host boundary, separate from the Electron renderer,
sidecar channel and OS sandbox in GRIDA-SEC-004.

**Vulnerable scenario (prevented).** A generic fetch path sends a provider or
account credential to a result URL or a redirected/private address; repository
configuration silently supplies authority; malformed input reaches a paid operation
before local validation; or a provider filename overwrites a chosen local file.
Raw provider errors, prompts or credentials could also enter terminal output or
generation receipts without a fixed projection.

**How the code prevents it.**

1. **Explicit inputs and shared operation rules.** The fixed grammar requires a
   provider/model and explicit input/output directory for generation. JSON input
   and friendly request-building flags are exclusive; duplicate fields and competing
   stdin readers are rejected. Media flags select only a compatible advertised
   variant and never discard media or change provider/model. Scalar parameters
   use the published field type, then the same normative SDK parser as JSON. It
   accepts no literal key argument, custom provider origin or raw provider-option
   passthrough. In execution commands, `--key-stdin` cannot share stdin with
   JSON/text or select the signed-in `grida` provider. Direct Gateway files use
   explicit command-line flags, including `--file` alongside JSON for named
   multipart fields. Bundled `MediaOperations` descriptors and the SDK's
   normative parser establish the exact executable route and validate JSON
   before credential custody is opened.
   Ordinary listing/inspection needs no credential or network. An availability
   filter reports key presence or cached organization eligibility explicitly;
   neither establishes provider access or generation success.
2. **Invocation-owned credentials.** `ProviderCredentials` reads the six
   named process environment slots (`OPENROUTER_API_KEY`, `AI_GATEWAY_API_KEY`,
   `FAL_KEY`, `ELEVENLABS_API_KEY`, `TRIPO_API_KEY`, `GG_API_KEY`), an explicitly allocated stdin key, or the
   shared provider owner under GRIDA-SEC-014. Execution
   inspects only its selected provider. Provider settings also admit the
   standalone Grida Gateway key (`GG_API_KEY`) for shared-store consumers.
   There is no dotenv, repository, legacy Desktop file or account-store lookup.
   Stdin replaces the matching environment slot; successful explicit inputs bypass
   constructing or opening the stored-key owner for that provider. Missing inputs
   use the shared file; blank/malformed explicit input fails without fallback.
   All selected file/environment/stdin keys use the shared AI provider admission
   policy: bounded to 4 KiB, normalized, header-safe, free of known template values,
   and checked against documented first-party formats without guessed suffix lengths.
   Vercel AI Gateway legacy keys remain opaque where upstream specifies no retirement contract.
   Stdin has a cancellable 30-second bound. Only the
   trusted SDK key reader receives secret strings. Status projects presence and
   source and plaintext storage mode; disposal drops private references. Explicit
   configure/remove commands mutate shared custody without opening account auth.
   The `grida` provider obtains an org-bound grant through
   the auth owner's guarded fixed exchange into invocation-owned media authority
   without opening a BYOK reader. The media transport never receives the account JWT.
3. **Destination-bound egress.** The native HTTP owner admits credential-bearing requests
   only on its reviewed provider host/path/method allowlist, with provider-specific
   header families. GG permits only the invocation's selected origin: the shipped
   public registration's HTTPS API origin or the fixed local fixture, with only
   image/video/music generation POST paths and the four exact
   `/api/v1/ai/3d/{uploads,model-generation,rig-check,rigging}` POST paths, with no
   query parameters. Current GG discovery additionally admits anonymous GETs to
   exactly `https://gateway.grida.ai/v1/models`, `/v1/endpoints` and
   `/schemas/operations.json`, with no authority, query or body. The current
   operation bridge accepts POST `/api/v1/ai/operations`; original jobs use
   GET `/api/v1/ai/jobs` with only a validated `request_id` query.
   Provider redirects are rejected without
   replay. The download lane is HTTPS GET/HEAD with no credential, cookie, body or
   caller-selected Host header. Each connection and download redirect resolves
   fresh DNS, rejects the entire answer if any address is non-public, and pins one
   validated address for the native connection while retaining the original TLS
   hostname and certificate verification, including hosted GG. The direct
   `gg` provider has a separate HTTPS allowlist on `gateway.grida.ai` for the
   supported media POST routes and GET `/v1/jobs/{id}`. Its credential is
   distinct from the Grida grant and is never sent to discovery or download. The explicitly selected local GG fixture is the sole
   private-address exception. Direct requests use no ambient fetch, proxy agent,
   cookie jar or pooled connection. Header/body sizes, DNS/connect time, total
   request lifetime and streamed responses are bounded; SDK-specific limits may
   be lower. The hosted 3D request alone receives a 780-second lifecycle allowance.
   The separate native agent transport admits the exact GG chat-completions
   POST at the grant's registered origin. It reuses address validation, TLS and
   HTTP framing, and bounds the live stream by bytes and deadline. Its billing
   receipt opt-in has a single fixed header value on that POST. The terminal
   evidence must match the dispatch request ID and captured scope. The media
   lane retains its separate routes.
   The separate signed-upload branch permits only HTTPS PUT to
   `tripo-data.s3.us-west-2.amazonaws.com`, an `application/octet-stream` byte
   body of at most 60,000,000 bytes, and harmless content headers. It accepts no
   Authorization, cookie or provider-key header and follows no redirect; GG
   authority remains on the selected GG origin. No failed paid request is
   automatically resubmitted.
   Standard DNS64 addresses under `64:ff9b::/96` are admitted only when their
   embedded IPv4 address passes the same public-address rules. Translations of
   loopback, private and other denied IPv4 ranges remain denied; one denied
   address still rejects the whole DNS answer. Other translation prefixes gain
   no exception.
4. **Input and output preflight; publication.** Explicit UTF-8 JSON/text file/stdin
   input is bounded to 16 MiB. Selected local images have an 8 MiB per-file bound,
   a 16 MiB aggregate read bound, and structural PNG/JPEG/static WebP header checks.
   The assembled JSON is capped at 16 MiB including base64. Input reads snapshot a
   regular file once and have a 30-second lifetime including open/stat; late opens
   are closed after cancellation. No path is expanded from JSON/text, no image is
   transcoded, and no URL is fetched as input. HTTPS inputs pass through only under
   the SDK's declared input contract. Direct Gateway sends bounded multipart
   inputs with at most 81 MiB total, 20,000,000 bytes per image and 60,000,000
   bytes per mesh. It records the submission identity and public input schema
   before sending. Explicit replay reconstructs the body from user-selected
   inputs and matches the original route, body digest and key fingerprint.
   Receipts store no input contents or credentials. Read-only recovery uses
   the original job ID. A new private output directory
   must have an existing parent. Before opening keys or account custody, a probe
   exercises the same exclusive write/fsync/hard-link publication used for results.
   Saving checks the reserved directory's identity, writes private temporary
   files and atomically links them under fixed numbered names without replacing
   an existing destination. Only known MIME types select an extension; other
   content uses `.bin`. A final receipt projects model/provider/binding, sizes,
   hashes and local paths, never prompts, tokens or provider metadata. A failed
   save reports already published artifact paths without restarting generation.
   Cleanup removes only owned temporary files and a still-empty reservation,
   never recursively deletes an output directory.
5. **Safe completion and presentation.** Process signals abort pending media
   work and are checked before submission. Once the SDK returns bytes, saving
   finishes even after a signal; cancellation cannot undo upstream charges.
   Failure output contains classified safe values, including partial-save metadata,
   with no arbitrary exception, response body or stack. Human-readable paths and
   metadata have terminal controls escaped. Credentials and GG authority remain invocation-owned and are dropped on completion;
   the binary uses exit codes without forcing exit
   through a pending custody or file write.
6. **Explicit credential checks before registration.** CLI `ai providers configure`
   validates the entered key through the shared AI owner, then invokes that owner's
   single authenticated GET before opening custody. The host permits only OpenRouter's
   `/api/v1/key`, Vercel AI Gateway's `/v1/credits`, fal's `/v1/models/pricing` with exactly
   one fixed `endpoint_id=fal-ai/flux/dev`, and Tripo's `/v3/account/balance`.
   This does not grant other platform APIs.
   The shared owner rejects redirects, bounds the request/body lifecycle to ten seconds
   and 64 KiB of UTF-8 JSON, and discards account/key/pricing metadata. Rejected,
   denied, malformed, cancelled or unavailable checks never replace the stored key.
   ElevenLabs has no suitable permission-neutral check and reports `not_supported`
   without a request. Acceptance is transient metadata; it is neither stored nor
   consulted as future authorization. Ordinary reads and generation never invoke
   checks. Future custom endpoints require their own credential/destination policy.
7. **Launcher scope.** The npm launcher holds no credential. It hands `fx` and
   the arguments after it unchanged to the exactly pinned `@grida/fx`, a separate
   product with its own key loader. For native hosted image calls the launcher
   supplies an installed executable locator. The CLI stages a copy and verifies
   the exact released bytes before executing it. FX receives no CLI
   credential, custody path or GG grant. Its private hosted adapter validates
   the captured image operation before the existing native HTTP transport sends
   it once. Planning has no provider dispatch. Once execution is requested,
   reconciliation only reads the original FX request ID. The launcher's update
   check is one credential-free GET of npm's public `grida`
   dist-tags, at most daily, from a detached process with an empty environment. It
   sends no identifier, writes only its own record under the Grida home, and never
   changes a command's input, output or exit status.
8. **Example installation.** The default catalog or an explicit trusted
   `--registry` selects a Registry v1 snapshot. Anonymous HTTPS GETs use the
   public-address and TLS checks above with no redirects. The only artifact
   request is for the selected ZIP under the declared asset base. A missing
   object permits one fresh resolution of the same ID with the same caller pin.
   The installer bounds the catalog to 2 MiB and the ZIP to 256 MiB. It checks
   the path digest, streamed size and SHA-256 before reading ZIP entries.
   It accepts only regular files and directories with distinct portable paths,
   limits the tree to 10,000 entries including parents, and checks both declared
   and actual output against 256 MiB per file and 1 GiB total. It runs no
   project code. A private sibling staging directory and exclusive rename keep
   partial projects out of the destination, even if the destination appears
   during transfer. An optional entrypoint is relative path metadata. The
   installer neither opens the path nor requires a matching file in the ZIP.
   The catalog's hash alone cannot authenticate a custom publisher.

**Limits and verification.** The executable, SDK dependencies, runtime, OS trust
store, process environment and same-user code are trusted. This is not an OS
sandbox or protection from same-user malware, hostile filesystem replacement,
credential-bearing shell history supplied outside the CLI, or memory inspection.
Dropping credential references does not guarantee erasure of every temporary
allocation or a parent process's environment. The hard-link probe proves that publication works
at preflight time, not future disk capacity, crash durability or uninterrupted
filesystem access. Signals, local cleanup and no-resubmission do not cancel an
accepted provider job or recall a spent/accepted GG grant. Provider-internal
execution retries are outside this host's control. Hosted OAuth/GG registration,
real provider availability, proxy compatibility and platform release certification
remain separate gates. Synthetic socket/installed-package checks do not prove
those services or replace GRIDA-SEC-011's real local OAuth proof.

**Files bound by this id.**

- npm [launcher](packages/grida-cli/native/bin.mjs), [update notice](packages/grida-cli/native/update.mjs)
  and [launcher tests](scripts/cli-release/native.test.mjs) — executable selection, the `fx`
  handoff to the pinned `@grida/fx`, and the credential-free update check.
- [Hosted FX executable admission](crates/grida-cli/src/runtime/fx/installed.rs),
  [one-shot runner](crates/grida-cli/src/runtime/fx.rs),
  [private provider adapter](crates/grida-cli/src/runtime/fx/adapter.rs),
  [native proof](crates/grida-cli/src/runtime/fx/tests.rs) and
  [installed launcher proof](scripts/cli-release/native-proof.mjs) — pinned engine,
  exact operation, retained native egress, and lookup of the same accepted request.
- Native CLI [grammar](crates/grida-cli/src/grammar.rs),
  [safe failure types](crates/grida-cli/src/lib.rs),
  [entry](crates/grida-cli/src/main.rs) and
  [output](crates/grida-cli/src/output.rs) — syntax and output gates
  before host work. The [conformance runner](scripts/cli-contracts/cli.mjs),
  [golden cases](scripts/cli-contracts/cases.json) and
  [native parser driver](crates/grida-cli/src/bin/conformance.rs) exercise these gates
  with isolated homes, explicit child environments and mutation assertions.
  [Input lowering](crates/grida-cli/src/input.rs), [file grants/publication](crates/grida-cli/src/files.rs),
  [credential selection](crates/grida-cli/src/credentials.rs), [domain errors](crates/grida-cli/src/error.rs)
  and [runtime](crates/grida-cli/src/runtime.rs) retain preflight, explicit authority and paid-result publication.
  [Standalone Gateway replay](crates/grida-cli/src/runtime/gateway.rs) keeps
  the original submission identity, bounds local input, and validates the
  replay contract before sending to the fixed Gateway origin.
- Rust [HTTP adapter](crates/grida-cli/src/http.rs), [bounded framing guard](crates/grida-cli/src/http_wire.rs)
  and [transport tests](crates/grida-cli/src/http_tests.rs): one admitted connection, all-address DNS validation,
  original-name TLS, no proxy/pool/retry, credential-free redirects and owned bounded response bytes.
  A strict 32 KiB guard checks response heads/trailers before Hyper receives terminating bytes;
  Hyper's buffer-size option alone is not the enforcing boundary.
  Account JSON is capped at 65,536 bytes with a 15-second deadline; logout and
  non-success bodies are discarded at headers. The exact Vercel video route
  closes after its first complete SSE data event using the shared incremental
  framer, so an open upstream socket cannot withhold an already delivered result.
- The [init command](crates/grida-cli/src/runtime/init.rs) uses the shared
  [registry host contract](crates/grida-registry/README.md).
  Its [anonymous downloads](crates/grida-cli/src/http/registry.rs) stream
  into the registry's [bounded response sink](crates/grida-registry/src/transport.rs).
  The shared [catalog](crates/grida-registry/src/catalog.rs),
  [installer](crates/grida-registry/src/lib.rs),
  [destination checks](crates/grida-registry/src/destination.rs) and
  [ZIP reader](crates/grida-registry/src/archive.rs) enforce the snapshot,
  verification and publication rules. [Installation tests](crates/grida-registry/src/tests.rs)
  and [archive tests](crates/grida-registry/src/archive/tests.rs) exercise
  those boundaries alongside the [local TLS fixture](crates/grida-cli/src/runtime/init/tests.rs)
  and installed CLI checks.
- [Provider credential owner](crates/grida-cli/src/credentials.rs) and
  [tests](crates/grida-cli/src/credentials.rs) — scoped process
  inputs, safe presence metadata and invocation cleanup.
- [Provider registration](crates/grida-cli/src/runtime.rs) and
  [storage adoption tests](scripts/cli-contracts/installed.mjs) —
  one explicit supported check before custody, with no overwrite on failure.
  The [shared provider policy](packages/grida-ai/src/provider-credentials.ts) and
  [producer tests](packages/grida-ai/src/provider-credentials.test.ts) retain
  GRIDA-SEC-004; shared custody retains GRIDA-SEC-014.
- [Media composition](crates/grida-cli/src/runtime.rs) and
  [tests](scripts/cli-contracts/installed.mjs) — public SDK parsing,
  preflight, authority selection and safe completion; also GRIDA-SEC-006.
- [Media transport](crates/grida-cli/src/http.rs) and
  [tests](crates/grida-cli/src/http_tests.rs) — fixed credential routes,
  DNS pinning, TLS authority, credential-free redirects and bounded streams.
  Hosted GG authority reuses the public [CLI registration](crates/grida-cli/src/host.rs),
  whose metadata remains governed by GRIDA-SEC-010.
- The [GG chat stream](crates/grida-cli/src/http/gg_chat.rs) and
  [transport tests](crates/grida-cli/src/http_tests.rs) reuse direct native
  admission and hold one connection until completion, cancellation, or drop.
- [Input/artifact owner](crates/grida-cli/src/files.rs) and
  [tests](crates/grida-cli/src/files.rs) — explicit input, publication
  preflight, no overwrite and partial-save reporting.
- [Request input assembly](crates/grida-cli/src/input.rs) and
  [tests](scripts/cli-contracts/cases.json) — explicit file flags,
  schema-typed scalar input, bounded encoding, advertised variant selection,
  human inspection and the shared SDK validation boundary.
- [Output projection](crates/grida-cli/src/output.rs) and
  [tests](crates/grida-cli/src/output.rs),
  [launcher](packages/grida-cli/native/bin.mjs), and
  [contributor contract](packages/grida-cli/CONTRIBUTING.md) — safe presentation and the
  portable Rust SDK boundary. These retain GRIDA-SEC-010 for account commands.
- [Documentation checker](scripts/cli-docs/check.mjs) and
  [feature-only validation driver](crates/grida-cli/src/bin/conformance.rs) —
  production grammar/input validation without host construction, credential
  access, output reservation or command dispatch. Installed help/schema checks
  use empty homes and the platform OS network-denial perimeter.
- [Installed native proof](scripts/cli-contracts/installed.mjs) and
  [proof contract](scripts/cli-contracts/README.md) — separate native processes,
  private homes and synthetic local OAuth/account/GG endpoints, including
  preflight, bearer separation, artifact publication and cancellation. No real
  provider call is made. The obsolete TypeScript media proof and Node CLI
  preloads were removed because they could not instrument this executable;
  native egress enforcement is exercised by the HTTP adapter tests above.

The CLI rigging entry and its boundary tests are
[command runtime](crates/grida-cli/src/runtime.rs) and
[installed acceptance proof](scripts/cli-contracts/installed.mjs).
They consume the neutral rigging SDK with explicit CLI file grants and a chosen
funding source. The signed-in `grida` provider uses the existing native account
exchange into invocation-only organization-scoped authority. The direct `gg`
provider uses its Gateway API key on the fixed public routes. `ai rigging check` returns structured
eligibility; `ai rigging run` is the explicit paid submission and publishes GLB bytes through the existing safe
output directory. `--mesh` snapshots one regular file under the SDK's
60,000,000-byte bound; JSON input retains its 16 MiB limit. Syntax, mesh/options
and output publication preflight run before key access. Direct Tripo rigging
adds POST `/v3/animations/rig-check` and `/v3/animations/rig`;
retargeting and arbitrary query/destination variants remain denied. Rigging
receipts add the feature and safe task ID/reported credits; existing generation
receipts retain their shape. Provider or save failure preserves an accepted
task's identity without retrying it. These files also bind GRIDA-SEC-006 for GG
grant custody and cleanup.

---

### `GRIDA-SEC-014` — Shared native provider credential boundary

Scoped command review receives the names of environment variables and the
prepared filesystem grants. An escalated command includes its effective
confined scope, command, resolved shell and working directory, environment
variable names and justification. The review excludes environment values,
proxy credentials and the private protected-path inventory. A
one-file approval rechecks the host’s protected paths, including the adopted
credential home, before returning bytes.

Desktop [hook registration](desktop/src/main/native-agent-hooks.ts),
[its tests](desktop/src/main/native-agent-hooks.test.ts),
[launch profile owner](desktop/src/main/native-agent-permissions.ts),
[native hook owner](crates/grida-agent/src/host/lifecycle_hooks.rs), and
[inspection extension](crates/grida-agent/src/acp/extensions/hooks.rs) also bind
GRIDA-SEC-004. Desktop hook definitions come only from the global user-owned
`$GRIDA_HOME/config.toml`; old workspace JSON registries are never loaded or
promoted. Settings-only, main-frame IPC reviews exact configured revisions and
records explicit trust separately from definitions. Source directories may be
user-owned 0755, with no other-writer access or ACLs; private trust receipts are 0600. Registration captures explicitly trusted root/system-owned program bytes,
safe ancestors and literal arguments, while native admission validates the
complete bounded launch profile. Fresh workers load current trusted definitions;
existing workers and accepted work keep their captured policy. Checks run in the task's captured
read scope without networking or credential access. Text-only reviewers gain
no filesystem grant to run checks. Inspection does not execute handlers, and
missing or changed programs do not prevent observational recovery or Stop.
The [master lifecycle](crates/grida-agent-master/src/lifecycle_hooks.rs) decides
event order and bounded continuation; it receives no credential authority.

The [chat selection owner](crates/grida-agent/src/host/selection.rs),
[bounded raster preparation](crates/grida-agent/src/host/image_preparation.rs),
and [Main draft/default coordinator](desktop/src/main/native-chat-selections.ts)
with [its tests](desktop/src/main/native-chat-selections.test.ts) also bind
GRIDA-SEC-004. Selection files contain opaque connection/model preferences,
never credentials or grants, and inherit the native/Desktop data-root tool
denials. Preparing an attached image does not broaden those denials or the
separate generation-reference transfer contract. Existing account/provider
custody and captured dispatch authority remain unchanged.

The [standalone Gateway chat connection](desktop/src/main/native-gateway-api-key.ts)
reads the shared `gg` key in Electron Main and captures its identity for the
selected model. The [Main-only network policy](desktop/src/provider-network-policy.ts)
admits only the official Gateway Chat Completions POST. The renderer and native
worker receive the connection identity without the key. Opening or resuming
work checks the captured key before dispatch.
[Custody and route test](desktop/src/main/native-gateway-api-key.test.ts)

**What it protects.** Independent native applications share BYOK API keys in one
private plaintext TOML authority per Grida home. Account OAuth (GRIDA-SEC-010),
ChatGPT subscription OAuth (GRIDA-SEC-008) and memory-only GG grants
(GRIDA-SEC-006) remain separate. A provider key does not establish Grida identity.

**Vulnerable scenario (prevented).** Independent writers lose one another's keys,
unsafe file aliases expose credentials, corrupt storage silently selects a stale
copy, or a deleted key reappears when an old mixed credential file is imported.
A partial migration could retire its source before the canonical replacement is
durable or discard unrelated OAuth records.

**How the code prevents it.**

1. **One explicit authority.** `ProviderCredentialStore` requires a normalized
   absolute native home and uses only `providers/credentials.toml` beneath it.
   It has no account, project, environment, network, keyring or alternative-file
   discovery. The separate Node entry leaves the neutral account export unchanged.
   Its versioned language-neutral protocol defines strict TOML types, UTF-8,
   provider/key/file bounds, no unknown fields and fixed safe failure codes.
   Missing files alone mean absence; malformed or unsupported files are errors.
   Listing reveals IDs only; secret reads are for trusted native SDK injection.
2. **Private publication.** The existing private-file owner validates every path
   component, file ownership/mode/link count, opened inode and macOS ACL grants.
   Existing safe 0755 ancestors are permitted; the provider directory is 0700
   and its files 0600. No existing permission repair or unsafe alias is accepted.
   Writes create an exclusive private temporary, fsync, rename and sync the parent.
   Post-rename failure never restores old credentials. Cleanup under lock removes
   only validated owned temporary names and never adopts them as credentials.
3. **Cross-process exclusion.** All operations use the same private SQLite
   rollback lock, including readers and removal of absent keys. A process-wide
   queue coordinates separately loaded copies before opening/closing its inode.
   OS locks release on crash; bounded acquisition never steals a live lock.
   The lock stores no secrets and never rolls back a completed file publication.
   `CredentialLock` exposes that same coordination for another native credential
   writer without exposing SQLite handles or changing its file protection policy.
4. **Irreversible migration.** A source writer lock precedes the canonical lock.
   The one-time source callback returns API-key entries only. Existing canonical
   keys win; absent-key removal leaves a durable tombstone before first import.
   The merged canonical document and pending fence become durable before source
   retirement. Pending blocks ordinary stored operations and retries retirement
   without rereading or importing keys. Complete calls neither source callback.
   Retirement must preserve unrelated source records and complete durably; its
   failures remain pending. There is no dual-write mode or fallback to the source.

5. **Independent native adoption.** Desktop supplies its canonical provider home
   explicitly, and standalone daemon hosts default to their own isolated data
   path. `SecretsStore` delegates to the public owner and runs one-time migration
   through the legacy writer lock. Its routes still expose only presence/set/delete.
   Linux's retained service binds the same physical provider directory beneath
   private namespace ancestors with valid mapped ownership. Strict ownership,
   ACL and path checks remain enabled. The underlying files and SQLite lock
   inodes are unchanged; migration state and tombstones are neither copied nor
   reset. Native clients outside the namespace keep the physical canonical home.
   File/workspace admission excludes both physical private roots and the private
   namespace prefix; chat-state and preview-profile exclusions also project into
   bound views.
   Every updated macOS/Linux OAuth mutation shares the legacy lock and rereads
   disk before changing a record. Strict legacy reads bypass test environment
   content; retirement removes API entries only and cleans validated old temporaries.
   ChatGPT refresh and Grida account login are not migrated into this store.
   Backend selection precedes access: Windows Desktop keeps its existing host-local
   `auth.json`, with no shared-store access, migration, dual writes or failure
   fallback. Its provider reads reject malformed/blank entries, invalid UTF-8,
   non-regular or multiply linked files and oversized contents; missing files alone mean
   absence. Writes reread disk under the existing in-process queue. Provider
   publication checks the same 1 MiB encoded UTF-8 document limit as reads
   before replacing a file, so a rejected write leaves custody usable. Provider
   set/delete preserve OAuth records, and custody failures cannot silently make
   automatic provider resolution select GG.
6. **Explicit CLI inputs and writes.** The CLI grammar never accepts literal key
   arguments. Configure reads hidden terminal input or explicitly allocated stdin;
   input is bounded and validated before custody opens. The terminal is restored
   on success, failure, timeout or cancellation. Native home resolution reads no
   project file. Environment/stdin override selection happens before storage is
   constructed. Native GG execution uses its scoped login grant. Configure/remove
   await durable mutations through signals. Status and failures project only
   fixed safe metadata. No key, prefix, parser excerpt or native error is printed.
   No account setup is required. CLI configuration performs GRIDA-SEC-013's
   supported provider check before opening custody. Stored-key consumption uses static validation
   only. The TOML owner itself stays provider-opaque and never performs network I/O.
   Provider removal leaves account sessions and environment variables untouched.

7. **Provider files cannot become tool grants.** The daemon supplies the provider
   directory as a fixed protected native root. `ProtectedRoots` rejects ancestor,
   descendant and alias overlap, including an absent subtree; unresolved/dangling
   aliases fail closed. File/workspace registries recheck stored handles and roots,
   so earlier registration cannot retain newly forbidden authority. Agent structured
   filesystem admission uses the same topology rule before granting reads.
   Desktop's finite-command policy denies this exact directory while its
   long-lived credential host retains custody access. Native read-only
   adapters require a current directory grant and recheck supplied protected
   roots before opening a target and delivering results. The native permission
   profile carries the same protected paths into command confinement. An
   approval of a confined operation remains bounded by those denials,
   including an approved command that updates version-control metadata. No
   renderer can configure or remove these protections.
   The [native launch profile](crates/grida-agent/src/launch_permissions.rs)
   is selected by the supervisor and read from a private canonical file. It
   adds fixed denials for host state and the profile file. In the default,
   configured, and provider-selected Grida homes, it denies reads and writes
   to provider and auth custody, private agent and CLI state, and the agent
   configuration and its staging files. It denies writes throughout those
   homes. Native file and workspace admission still reject overlap with the
   protected homes. A profile that changes these denials gets a new identity,
   so earlier accepted work cannot acquire the widened read scope on restart.
   File tools also deny installed executables, and confined commands cannot
   write them. A session working directory only selects an exact matching
   profile. Chat input and workspace content confer no grants. The protected
   agent settings file (GRIDA-SEC-004) stays outside every restricted
   command scope and accepts only reviewed defaults. Full access relinquishes
   command and file-tool exclusions. Ordinary-user unconfined code can reach
   readable credential files and mutate application state. The provider
   bridge keeps custody of its keys.
   The [Desktop launch adapter](desktop/src/main/native-agent-permissions.ts)
   publishes owner-only profiles from canonical main-selected roots and
   protects the native state and additional custody paths. The profile path
   changes with its contents, so simultaneous launches with different
   selections cannot substitute one another's scope before startup.
   Staging limits the [command profile](desktop/src/main/native-agent-command-profile.ts)
   to the selected workspace's read authority. A nested deck receives no
   broader command reads, extra output root or Full access option.
   The [native chat store](desktop/src/main/native-chat-store.ts) refuses a
   native chat store that overlaps the selected credential home. The
   [Desktop catalog](desktop/src/main/native-desktop-chat-catalog.ts) takes
   its workspace and store pairs from that same protected layout.

8. **Credential continuity stays in private custody.** The native agent can
   persist a bounded, versioned record under its explicit private host directory.
   Each record binds an opaque lineage to a random identity and a salted proof
   of the credential bytes. It uses the existing native path, ACL, lock, and
   atomic publication checks. Only the random identity crosses into replay
   state. A different credential value rotates the identity. Malformed or
   unsupported custody fails closed. A match establishes equality between the
   observed values. The host establishes account identity and execution
   authorization separately.
   The shared provider store can admit a trusted synchronous action while an
   exact captured key still matches under its writer lock. It passes no key to
   the action and rejects reentrant custody access. Errors after the action may
   have started an external effect and cannot prove that dispatch was refused.

9. **Native provider requests keep their selected destination.** The HTTP adapter
   injects a freshly validated credential only for its captured provider binding
   and finite operation. Responses generation uses the fixed route on the
   configured API base. Stored OpenAI keys require the reviewed
   vendor base URL, while custom destinations require an explicit environment
   credential. Requests disable redirects and automatic retries.
   The Desktop OpenAI connection owns a dedicated key slot outside the custom
   endpoint ID range. The [endpoint settings route](packages/grida-ai-host/src/http/routes/providers.ts)
   validates deletion as a custom endpoint operation before removing its key.
   The supervised native route selects the dedicated slot only for the official
   Responses base with an explicit model binding and no custom key. The ordinary
   host's OpenAI slot and legacy endpoint identities keep their existing meaning.

**Limits and verification.** This is plaintext user-level custody, not encryption,
secure erasure, provider revocation, protection from same-user code, or backup
protection. A supported filesystem, OS, runtime and dependencies are trusted.
The shared implementation supports main-thread Node 24+ on macOS/Linux; Windows
and worker threads fail before shared file access. The separate Windows Desktop
compatibility backend requests private file creation but relies on inherited user
directory ACLs: it does not validate Windows DACLs, establish POSIX-mode privacy,
or provide cross-process exclusion. Compatibility with older applications
that ignore the shared locks or keep using the old API-key file is unsupported.
Deleting the whole TOML file or manually changing migration metadata can erase
its fences. A failure after rename may already have committed a complete change.
The source owner is responsible for its format, safe atomic retirement and all
updated legacy writers using the same source lock. `CredentialLock` preserves a
callback's domain error; its host must project that error safely.

Synthetic private-home tests cover schema/encoding/permissions/aliases, malformed
and unsupported stores, canonical precedence and deletion fencing, interrupted
retirement and uncertain publication. A copied built package verifies independent
processes, mixed ESM/CommonJS copies, restart and SIGKILL recovery. This is local
platform evidence, not Windows or cross-platform release certification.
Current TypeScript/Rust custody contracts and native installed configuration
checks retain the shared-store adoption evidence. The retired TypeScript CLI
proof was removed with its obsolete archive/preload assumptions; the current
TypeScript custody owner, protocol fixtures and cross-language tests remain.

**Files bound by this id.**

- The [standalone chat host](desktop/scripts/acp-native.ts) passes the
  private development home to its native services and protects the profile
  from workspace registration and confined Grida tools. The
  [development app](desktop/scripts/acp-electron.ts) supplies neither
  Grida settings nor a credential route to local adapters. A CLI running
  as the user retains its own filesystem permissions.
- [Saved-chat delivery](crates/grida-agent/src/host/chats/delivery.rs)
  retains destination provider authority through
  [supervised requests](crates/grida-agent/tests/process/responses.rs). The
  [host permission gate](crates/grida-agent/src/host/permissions.rs) and
  [Desktop profile](desktop/src/main/native-agent-permissions.ts)
  keep credential paths outside ordinary tool grants.
- [Native file validation](desktop/src/main/native-agent-files.ts) supplies
  the physical-file checks for hook configuration, trusted receipts and
  pinned executables when Desktop shares its global config with Settings.

- [General worker composition](crates/grida-agent/src/host/delegation.rs) and
  [its authority tests](crates/grida-agent/src/host/delegation/tests.rs) —
  retain the parent's captured permission and provider authority, with private
  credential roots still denied and no ambient credential source added.

- [Native chat selection](crates/grida-agent/src/host/selection.rs),
  [raster preparation](crates/grida-agent/src/host/image_preparation.rs),
  [Main draft/default owner](desktop/src/main/native-chat-selections.ts), and
  [Main owner tests](desktop/src/main/native-chat-selections.test.ts) —
  product metadata and bounded input preparation inherit fixed private-root
  denials without changing credentials, replay custody or dispatch authority.

- [Native attachment batches](crates/grida-agent/src/host/attachment_batch.rs)
  use the existing protected-root checks for selected sources and admit staged
  copies only from session-bound custody. Reusing a retained attachment from a
  queue checkout confers no filesystem grant. The
  [attachment process tests](crates/grida-agent/tests/process/attachment_batches.rs)
  cover refusal without partial admission.

- [Documentation checker](scripts/cli-docs/check.mjs) and
  [feature-only validation driver](crates/grida-cli/src/bin/conformance.rs) —
  parse configuration examples without opening or mutating provider custody.

- [Hosted FX CLI handoff](crates/grida-cli/src/runtime/fx.rs) and its
  [provider adapter](crates/grida-cli/src/runtime/fx/adapter.rs) keep the selected
  provider key in Grida's native HTTP exchange.

- Native implementation and synthetic cross-language verification: [crates/grida-auth/README.md](crates/grida-auth/README.md),
  [crates/grida-auth/src/conformance.rs](crates/grida-auth/src/conformance.rs),
  [crates/grida-auth/src/credential_lock.rs](crates/grida-auth/src/credential_lock.rs),
  [credential continuity store](crates/grida-auth/src/credential_continuity.rs),
  [native agent custody](crates/grida-agent/src/custody.rs),
  [native provider HTTP dispatch](crates/grida-agent/src/http.rs),
  [supervised provider transport](crates/grida-agent/src/supervised_provider.rs),
  [private Desktop broker](desktop/src/main/native-provider-egress.ts),
  [Desktop provider selection](desktop/src/main/native-provider-selection.ts),
  [standalone Gateway chat custody](desktop/src/main/native-gateway-api-key.ts),
  [standalone Gateway chat fixtures](desktop/src/main/native-gateway-api-key.test.ts),
  [standalone Gateway CLI custody](crates/grida-cli/src/runtime/gateway.rs),
  [OpenAI project discovery](desktop/src/main/native-openai-models.ts),
  [OpenAI discovery fixtures](desktop/src/main/native-openai-models.test.ts),
  [Desktop stored-key fixtures](desktop/src/main/native-provider-selection.test.ts),
  [provider broker fixtures](desktop/src/main/native-provider-egress.test.ts),
  [native agent custody tests](crates/grida-agent/tests/custody.rs),
  [native workspace protection](crates/grida-agent/src/workspace.rs),
  [native permission admission](crates/grida-agent/src/permissions.rs),
  [scoped command file input](crates/grida-agent/src/permissions/command_input.rs),
  [native permission tests](crates/grida-agent/tests/permissions.rs),
  [native file adapters](crates/grida-agent/src/file_tools.rs),
  [native file opens](crates/grida-agent/src/file_tools/native.rs),
  [file adapter tests](crates/grida-agent/tests/file_tools.rs),
  [Desktop media registration](desktop/src/main/workspace-media-registry.ts),
  [media profile protection](desktop/src/main/workspace-media-access.ts),
  [confined media read](desktop/src/main/workspace-file-worker.ts),
  [exact document worker](crates/grida-agent/src/workspace_file/document.rs),
  [document isolation tests](desktop/src/main/selected-document-worker.test.ts),
  [standalone file owner](desktop/src/main/native-document-files.ts),
  [selected document identity receipts](desktop/src/main/native-document-identities.ts),
  [standalone file owner tests](desktop/src/main/native-document-files.test.ts),
  [private retained inputs](crates/grida-agent/src/scratch.rs),
  [native retained-input owner](crates/grida-agent/src/host/retained_inputs.rs),
  [native image input references](crates/grida-agent/src/host/images.rs),
  [native scratch image crop](crates/grida-agent/src/host/image_tools.rs),
  [workspace tests](crates/grida-agent/tests/workspace.rs),
  [retained input tests](crates/grida-agent/tests/scratch.rs),
  [crates/grida-auth/tests/process.rs](crates/grida-auth/tests/process.rs),
  [crates/grida-auth/tests/providers.rs](crates/grida-auth/tests/providers.rs),
  [scripts/cli-contracts/auth-driver.mjs](scripts/cli-contracts/auth-driver.mjs),
  [scripts/cli-contracts/auth-process.test.mjs](scripts/cli-contracts/auth-process.test.mjs).
  These preserve this boundary. Rust conformance adapters, where present, are
  feature-gated and excluded from the distributed executable.

- [Windows credential compatibility tests](packages/grida-daemon/src/secrets-windows.test.ts) and [provider composition tests](packages/grida-ai-host/src/providers/windows-custody.test.ts) — platform-selected host-local custody, preserved OAuth records and keyless GG image resolution, with strict provider failures that never switch the payer to GG. These simulate platform selection with disposable files; they do not certify native Windows ACLs.

- Native CLI [grammar](crates/grida-cli/src/grammar.rs),
  [safe failure types](crates/grida-cli/src/lib.rs) and
  [entry](crates/grida-cli/src/main.rs) — reject literal-key and conflicting
  authority syntax before host dispatch. Rust [provider store](crates/grida-auth/src/providers.rs),
  [native files/SQLite lock](crates/grida-auth/src/native.rs) and [auth entry](crates/grida-auth/src/lib.rs)
  preserve shared TOML custody and migration fencing. The CLI [credential resolver](crates/grida-cli/src/credentials.rs),
  [host](crates/grida-cli/src/host.rs), [runtime](crates/grida-cli/src/runtime.rs) and
  [safe errors](crates/grida-cli/src/error.rs) inspect only selected overrides and verify once before saving.

- [Provider entry](packages/grida-auth/src/providers.ts),
  [store](packages/grida-auth/src/provider-credential-store.ts),
  [store tests](packages/grida-auth/src/provider-credential-store.test.ts), and
  [process tests](packages/grida-auth/src/provider-process.test.ts).
- [Native entry](packages/grida-auth/src/node.ts),
  [credential lock](packages/grida-auth/src/credential-lock.ts), and
  [lock tests](packages/grida-auth/src/credential-lock.test.ts).
- [Private-file owner](packages/grida-auth/src/private-files.ts) and
  [profile lock](packages/grida-auth/src/profile-lock.ts), shared with
  GRIDA-SEC-010; existing account guarantees remain enforced.
- [Package contract](packages/grida-auth/README.md),
  [build](packages/grida-auth/tsdown.config.mts),
  [language-neutral protocol](packages/grida-auth/PROVIDER-CREDENTIALS-V1.md), and
  [conformance fixtures](packages/grida-auth/fixtures/providers-v1/README.md).
- [Daemon credential facade](packages/grida-daemon/src/secrets.ts),
  [legacy OAuth owner/migration](packages/grida-daemon/src/auth/file.ts),
  [migration tests](packages/grida-daemon/src/secrets.test.ts),
  [protected-root owner](packages/grida-daemon/src/protected-roots.ts),
  [alias tests](packages/grida-daemon/src/protected-roots.test.ts),
  [file/workspace grant tests](packages/grida-daemon/src/provider-root-grants.test.ts),
  [file registry](packages/grida-daemon/src/files/registry.ts),
  [workspace registry](packages/grida-daemon/src/workspaces.ts),
  [daemon composition](packages/grida-daemon/src/daemon-server.ts),
  [services seam](packages/grida-daemon/src/http/server.ts),
  [Node exports](packages/grida-daemon/src/server.ts),
  [package contract](packages/grida-daemon/README.md), and
  [daemon contract](packages/grida-daemon/docs/daemon-server.md).
- [CLI provider commands](crates/grida-cli/src/runtime.rs),
  [native home adapter](crates/grida-cli/src/host.rs),
  [invocation owner](crates/grida-cli/src/credentials.rs),
  [hidden input](crates/grida-cli/src/credentials.rs),
  [stdin configuration tests](scripts/cli-contracts/installed.mjs), and
  [shared-store adoption tests](scripts/cli-contracts/installed.mjs).
  Grammar, dispatch, media composition and installed proof retain GRIDA-SEC-013.
  [Shared static/probe policy](packages/grida-ai/src/provider-credentials.ts),
  [producer tests](packages/grida-ai/src/provider-credentials.test.ts), and the
  [provider entry](packages/grida-ai/src/providers.ts) remain owned by the AI package
  under GRIDA-SEC-004; they add no provider awareness to the TOML storage protocol.
- [Desktop launch profile](desktop/src/main/desktop-profile.ts) supplies the
  absolute provider and configuration homes to Main. Packaged launches default
  to the CLI's provider home. Source launches isolate provider custody in their
  application data directory and use the global agent configuration by default.
- Desktop [supervisor](desktop/src/main/services-sidecar-supervisor.ts),
  [retained-service sandbox](desktop/src/main/retained-service-sandbox.ts),
  [sidecar](desktop/src/services-sidecar.ts),
  [composition](desktop/src/sidecar/daemon.ts),
  [outer policy](desktop/src/main/sidecar-sandbox-policy.ts), and
  [native permission loader](crates/grida-agent/src/launch_permissions.rs), with
  [supervisor tests](desktop/src/main/services-sidecar-supervisor.test.ts),
  [retained-service sandbox tests](desktop/src/main/retained-service-sandbox.test.ts),
  [composition tests](desktop/src/sidecar/daemon.test.ts),
  [outer-policy tests](desktop/src/main/sidecar-sandbox-policy.test.ts), and
  [native sandbox tests](crates/agent-kit-sandbox/tests).
  The [built startup proof](desktop/src/sidecar/media-startup.test.ts) and
  [its guard](desktop/src/sidecar/testing/media-startup-guard.cjs) distinguish
  custody-only SQLite access from any other storage startup. These retain
  GRIDA-SEC-004's channel, sandbox and renderer guarantees. The
  [Desktop contract](desktop/README.md) and
  [agent authority contract](desktop/docs/agent-authority.md) document host custody.
- The [media server](packages/grida-ai-host/src/media-server.ts) carries
  native custody/protected-root facts, never renderer-selected key paths.
  [Built media isolation tests](packages/grida-ai-host/src/media-server-isolation.test.ts),
  the [agent contract](packages/grida-ai-host/README.md), and the
  [ChatGPT custody contract](packages/grida-ai-host/docs/chatgpt-subscription-provider.md)
  bind startup isolation and the separate OAuth lifecycle.

---

### `GRIDA-SEC-015` — Account-to-media credential handoff

**What it protects.** Composing native account access with media execution does
not make the account access or refresh token a provider credential. The CLI
host explicitly selects BYOK or a scoped GG handoff, and the corresponding
account/GG server verifiers keep their credential families separate. The
[client authentication blueprint](docs/reference/authentication.md) maps this
composition alongside browser, Desktop and independent provider sessions.

**Vulnerable scenario (prevented).** A new media command forwards the user's
full account token as an AI key, treats a GG grant as account identity, or turns
a missing BYOK key into implicit account access/credit spending. Sharing model
operations must not merge the credentials held by their different hosts.

**Why it's specifically risky here.** CLI and Desktop expose the same models
through different account ceremonies and storage owners. A common account,
provider interface or HTTP bearer shape does not make those credentials
interchangeable. Public application registration/API keys are not user identity.

**How the code prevents it.**

1. **Explicit CLI composition.** The native command runtime resolves the selected
   provider and validates generation input/output admission before account authority.
   Its GG branch constructs invocation-owned `ExecutionAuthority::Gateway` inside
   the auth owner's guarded synchronous grant handoff; no BYOK reader is opened.
   Its BYOK branch opens provider custody without opening native account custody.
   Errors do not switch the selected provider or funding path. Completion drops
   invocation authority; interruption is checked before a subsequent mint or submission.
   Native agent chat uses the same scoped handoff for explicitly selected GG
   execution, with its own host-owned conversation state.
2. **Account ingress is not GG ingress.** The native bearer owner admits only
   the configured issuer/client and required user/session/expiry claims, then
   verifies the same bearer at fixed live OAuth userinfo. Cookies and GG tokens
   cannot satisfy that account contract. GRIDA-SEC-010/012 own the full native
   principal and machine request boundary.
3. **Scoped media authority has its own verifier.** GG signs/verifies with its
   dedicated server key, HS256 algorithm, `gg:ai` audience, organization and bounded
   lifetime. The shared mint policy resolves membership before signing. An
   account bearer cannot substitute for that grant; a resulting GG grant is
   rejected by the account API. GRIDA-SEC-006 owns cryptographic scope and the
   Desktop/native mint adapters; GRIDA-SEC-013 owns CLI credential egress.
4. **Existing owners stay independent.** GRIDA-SEC-005 owns Desktop account
   cookies, 010 owns CLI account custody, 008 owns ChatGPT provider OAuth, and
   014 owns shared BYOK. The blueprint is an index of those owners, not a new
   store, token type, authentication service or permission mechanism.

**Limits.** This is a composition contract over existing enforcement. It does
not certify hosted logout, make all clients' logout scope identical, revoke
already-issued GG grants immediately, or sandbox an account bearer against
every legacy/browser/Supabase endpoint. CLI explicit-provider policy is not an
account-wide BYOK-only preference. Independent stores do not prevent deliberate
account-wide revocation by another client. Keep release-specific acceptance and
incident investigations out of the architectural guarantee.

**Files bound by this id.**

- Native implementation and synthetic cross-language verification: [crates/grida-cli/src/account_tests.rs](crates/grida-cli/src/account_tests.rs).
  These preserve this boundary. Rust conformance adapters, where present, are
  feature-gated and excluded from the distributed executable.

- Rust [account composition](crates/grida-cli/src/account.rs) and [runtime](crates/grida-cli/src/runtime.rs)
  acquire a scoped GG grant for the selected organization, independently of provider custody.
  Account transport and media transport are distinct capabilities; no account token enters media execution.
- The [native agent command](crates/grida-cli/src/agent.rs) receives only the
  scoped chat connection under the same account handoff.
- [CLI media composition](crates/grida-cli/src/runtime.rs) and
  [tests](scripts/cli-contracts/installed.mjs) — real SDK handoff, BYOK/account
  independence, missing-key failure, no stale grant reuse or credential output.
- [CLI rigging composition](crates/grida-cli/src/runtime.rs) and
  [tests](scripts/cli-contracts/installed.mjs) — eligibility and rigging
  use the same explicit-organization scoped handoff, never account tokens as
  provider credentials; also GRIDA-SEC-006/013.
- [Native bearer verifier](editor/lib/auth/bearer.ts) and
  [tests](editor/lib/auth/__tests__/oauth-bearer.test.ts) — accepted account family
  and live issuer verification, including rejection of other credential classes.
- [GG token policy](editor/lib/gg/tokens.ts) and
  [tests](editor/lib/gg/tokens.test.ts) — separate scoped authority and lifetime.
- [Native GG exchange tests](editor/lib/api/gg.test.ts) — membership-bound mint
  and the minted grant's rejection as account authority.
- [Client authentication blueprint](docs/reference/authentication.md) — the
  cross-client authority and lifecycle model contributors must keep aligned.

---

### `GRIDA-SEC-016` — Desktop browser guest boundary

**What it protects.** Untrusted browser pages remain ordinary sandboxed web
content. They cannot obtain the privileged Desktop bridge, application account
cookies, provider networking, private workspace protocol or authority over
another window's pages. Main owns admission, page identities, browser policy
and cleanup. A mounted guest belongs to its live hosting document; replacing
that document revokes its authority and ends its guests.

**Vulnerable scenario (prevented).** A website navigates a guest to a
`/desktop/*` URL and is mistaken for the application renderer because it shares
an owning window or URL shape. It then invokes native IPC, triggers an account
reconciliation or loads private workspace resources. A stale workbench document
could also act on pages owned by its replacement, or race storage clearing to
keep authenticated website state alive.

**Why it's specifically risky here.** Browser guests are DOM webviews in the
same window as the privileged Workbench. Origin, pathname and
`BrowserWindow.fromWebContents` are insufficient evidence that a caller is the
actual privileged top-level Workbench document.

**How the code prevents it.**

1. **Separate guest contexts.** Main forces sandboxing, context isolation,
   disabled Node integration and disabled nested webviews at guest admission.
   Renderer-supplied preferences and preload paths are discarded. Main approves
   only its bundled sandboxed link-intent helper; that helper exposes no
   application bridge or Node API to website scripts. Guests receive neither
   the application preload nor its additional arguments. Main forces the shared browser session, ignoring
   renderer partition names; it never uses the default account or provider
   session and installs no private workspace protocol on the browser session.
2. **Exact shell admission.** Common native IPC requires the exact window
   `webContents` and its current top-level sender frame, in addition to the
   existing origin, route and native role checks. Main matches the bundled
   Workbench's exact scheme and authority explicitly. Browser IPC is limited to
   workspace shells, with global browsing-data clearing and bounded shared
   history management also admitted in Settings. Those management operations
   grant no attachment or existing-page control authority. The optional open-page
   management intent accepts only a canonical HTTP(S) address; Main selects an
   existing admitted owner and emits a native-created page outcome. A Settings
   document cannot select a window, lease or page identity. Private guest link
   IPC independently validates the actual registered guest and current main
   frame, records a bounded one-use click intent and uses Chromium's native
   referrer metadata. It is not part of the Grida website bridge. Global
   account-navigation reconciliation likewise checks
   exact shell identity before acting. Guest navigation to a Desktop URL grants
   no native authority and cannot hide or reconcile the owning shell.
3. **Attachment, mount and page ownership.** Main verifies the workspace
   against the registered workspace catalog and rechecks frame, URL and role after that
   asynchronous admission. Each attach rotates an opaque lease bound to the
   current document. Commands validate that lease and page ownership. A
   native-issued one-use bootstrap identifies an authorized mount; it is not
   a website URL, partition or raw webContents ID. A global deny-by-default
   attachment guard checks the exact shell, current document, lease and page,
   consumes the claim and suppresses automatic loading of caller attributes.
   The actual created guest is correlated by object identity with its exact
   host and must be the guest supplied by `did-attach-webview`. Main installs
   policy before navigating that registered guest. Unknown, duplicate, replayed,
   nested and stale mounts are rejected.
   Document loss ends pages and invalidates the lease; stale or canceled
   attachments cannot replace a newer one. Window destruction and role withdrawal revoke the
   lease and remove the owner before closing its pages. Notifications and
   focus use the retained live shell identity, since a window wrapper can
   outlive its destroyed contents.
   A committed document replacement also revokes a browser attachment created
   after that navigation had already started, so a late attachment cannot
   leave a guest admitted under a different application document.
4. **Website behavior without application authority.** Typed creation/navigation,
   history, restoration, favicon fetching and default-browser handoff retain
   strict HTTP(S) destination validation. Separately bounded live locations
   allow ordinary generated `blob:`, `about:blank`/`srcdoc` and `data:` documents
   under Chromium's web-origin rules. These transient values grant no native
   fetch, file or application-protocol access and are not restart URLs. Main
   continues rejecting file, executable, credential-bearing HTTP(S) and private
   top-level destinations. Session request guards and observed-document
   containment supplement cancellable navigation; they are not a preexecution
   scripting barrier against the trusted embedder.
   Ordinary links create owned browser tabs. Scripted/form/named windows use
   real managed native child contents, retaining native opener, POST, referrer
   and close semantics. Main forces the isolated browser session and security
   preferences, installs child policy at creation and never gives these windows
   an application role or application preload. No arbitrary webContents
   adoption is used. Native dialogs and normal Leave/Stay behavior do not grant
   additional authority; forced owner/document teardown remains explicit.
   External-app links use a separate Main policy. Actual top-document clicks on
   mail, telephone and SMS links can open the OS handler. Other protocols ask
   for native consent; remembered consent applies only to a real click from the
   same site and protocol during this Desktop session. Scripted requests with an
   identified website context always ask; requests without attributable context
   remain unavailable. Chromium's direct external launch is denied in favor of
   this mediation. Frame-initiated handoffs retain Chromium's sandbox checks and
   actual requesting-frame identity. Malformed, file, executable, internal and
   Grida protocols are refused, and a stale requesting document cannot complete
   an OS handoff.
   Browser-site permissions are mediated by Main using actual requester and
   embedding frame origins where the API supplies them, bounded session grants
   and explicit native consent/source/device choosers. Null-webContents checks
   can consume an existing origin grant but cannot invent an active-page prompt.
   Sparse device APIs retain their actual origin/device evidence rather than
   inferring an application role. Unknown powers and unattributable restricted
   filesystem overrides remain unavailable. Permission reset revokes future
   choices and waits for document replacement or guest destruction to end
   active streams. Main forces a close when a reload stalls and requires
   confirmation before reporting success. Once reset starts, initiating-document
   loss cannot abandon that cleanup. USB forget
   removes the matching remembered origin/device grant; persistent-capable
   device checks use metadata shared with their chooser representation.
   Native ephemeral USB/HID/serial grants can remain inside Chromium until
   relaunch, which reset discloses after a device choice has been accepted.
   Development TLS exceptions require a native choice for the exact browser
   host and certificate's DER SHA-256 fingerprint. Unmatched certificates keep
   Chromium's verdict; account/provider TLS is untouched. Chromium may cache
   accepted browser trust until relaunch, which the UI/reference disclose.
   HTTP authentication uses a script-free, isolated native form naming the
   actual site or proxy challenge. Its bounded POST is intercepted before
   network transmission, credentials never enter URLs, and callback ownership
   is rechecked before use. Grida/provider credentials are never borrowed.
   Native forms use a bounded pool of isolated sessions with deny-all defaults;
   closing a form replaces its request closures and clears storage before reuse.
   A slot with failed cleanup is not reused. Managed-window find submits to a
   session-local HTTP 204 handler, retaining its script-free form without network
   transmission or another browsing context. Tokens and actual dialog contents
   still fence each submission.
   Downloads are admitted from an actual owned website into a native-selected
   folder or save destination. Filenames are bounded/sanitized and automatic
   destinations are reserved without overwriting existing files. Accepted
   native jobs have their own lifetime after a tab closes and never execute
   or automatically open downloaded files. Caller-supplied native paths are
   not management arguments.
5. **One persistent browser profile.** Every browser page shares one explicit
   browser session across workspaces and windows. Ownership leases authorize
   page operations, never a profile choice. Closing pages or withdrawing an
   owner does not clear shared website storage. The application account and
   provider sessions remain separate and are never cleared by this feature.
   A single global clear operation is available from the exact admitted
   workspace or Settings document. Main shows its own all-windows confirmation
   with Cancel as the default and rechecks that exact document after the
   asynchronous confirmation. No workspace, partition or path selector is
   accepted. A global lock blocks competing browser admission and page work;
   cleanup closes all owners' pages, aborts retained work, and clears browser
   history, storage, connections, cache and authentication before unlocking. Recognized
   legacy experimental browser partitions are cleaned only by this explicit
   action, without merging their cookies into the shared profile or touching
   account/provider partitions. Version3 is explicit: old scoped operations
   are not forwarded to a global clear under an older client's confirmation.
   Separate history/cache operations leave pages and sign-ins intact; permission
   reset reloads pages. Version4 explicitly negotiates generated metadata,
   native-created outcomes, cancellable close and the larger page bound.
6. **Bounded observations.** The typed bridge carries bounded page
   metadata and revisioned snapshots, not raw Electron objects, credentials,
   scripts or debugger commands. DOM/CSS owns presentation; no native geometry
   or overlay classification crosses this bridge. Website metadata remains
   untrusted display data. The optional thumbnail operation returns only a bounded JPEG of an owned
   page's rendered viewport to the admitted hosted shell. Callers cannot
   choose capture regions, formats, scripts or native options. Capture keeps
   hidden pages hidden, limits concurrency and rechecks attachment, page and
   navigation lifetime before publishing pixels. Hover images are transient
   display data; the presentation neither persists them nor polls for updates.
   An optional favicon read returns only bounded raster data for the owned
   guest's current document. Icon URLs come from Chromium or from the
   guest's isolated preload, scoped to the exact top frame and document nonce.
   Callers cannot request arbitrary URLs. Fetches use the isolated guest
   session without cookies or authentication and validate each HTTP(S) redirect.
   Candidate count, response bytes and time are bounded. One lazy sandbox
   decodes images without network or application access and returns validated
   PNG data to Main. Cacheable results are held only for the current document.
   Navigation and teardown abort requests and discard late results. The
   workbench loads only the returned image data.
   A separate optional link-preview operation accepts a loopback HTTP(S) URL
   with an explicit port from a live workspace attachment. Main uses a bounded
   credential-free loopback connection and parses inert HTML. Bundled extension
   declarations can recognize display metadata in both preview operations.
   Optional provider resolvers can request one bounded read on the same loopback
   origin through Main, within the preview's time and byte limits.
   Only bounded text and sandbox-decoded raster data
   reach the workbench. Each attachment owns its subscribers and cached results.
   Cancellation, attachment retirement and browser reset revoke pending results.
   Completed previews may report missing metadata, while canceled or skipped
   requests publish no lookup result. Cache freshness stays inside Main.
   A page's self-declared product identity conveys display information only.
   A distinct optional public-link operation shares workspace ownership and
   cancellation. Main only opens credential-free HTTP(S) connections on the
   standard ports. It checks DNS results for globally routable addresses and
   pins the checked address while keeping TLS hostname verification. Each
   redirect undergoes the same checks. Requests are bounded by time, response
   size and concurrency. Main parses inert HTML for display text and may read
   one site icon and one declared Open Graph image. Cross-origin image
   destinations and every redirect receive the same public-address checks.
   The image-only sandbox turns bounded sources into bounded raster bytes.
   Only those bytes and display text reach the workbench. Public cache entries
   have a separate namespace and expire in memory with the workspace attachment.
   Optional versioned history reads expose only bounded, validated URL/title/
   last-visit snapshots to exact admitted workspace or Settings documents.
   Main records actual successful guest navigations; renderers cannot insert
   visits or choose a history file. History changes publish revision-only
   invalidations, and asynchronous reads/removals recheck their initiating
   document. The bounded device-local history store serializes persistence,
   removal and clearing; queued writes and stale title updates cannot restore
   removed entries. Its fixed private file is read with regular-file, size and
   no-follow checks and atomically replaced with owner-only permissions.
7. **Explicit automation custody.** Main admits a background shell from its
   own fixed bundled document and binds it to a live browser tool scope and an
   exact workbench frame. The shell starts hidden without the application
   preload and can mount only the one guest admitted by its native-issued
   claim. The authorizing workbench bounds pending and live background pages.
   Background pages stay outside workbench presentation. Scope loss,
   global data clearing and guest teardown retire their authority. Native Act
   and the opt-in authenticated MCP export route calls to exact Main-owned
   targets. [Local agent tools](desktop/src/main/acp-desktop-tools.ts) revoke
   the browser lease when a chat leaves the view, even if the turn continues.
   [Tests](desktop/src/main/acp-desktop-tools.test.ts) cover pending actions
   and the exact tab selected for a close request.
   Browser tools receive opaque page or tab handles and bounded domain
   results. The private debugger resolves actual guest contents, and document,
   frame and viewport guards limit interaction and capture to the requested
   live page. Main marks trusted automation input for the exact guest through
   dispatch and keeps it outside human external-app and workbench shortcuts.
   Background pages cannot start a native download. A workbench page opened or
   changed by automation requires a fresh native save choice for each download.
   The requirement survives navigation and lease withdrawal because Chromium
   may report a download after the tool settles. New child tabs inherit their
   opener's requirement at creation. Managed windows consult their owning page.
   Page evaluation runs with ordinary website authority. Browser
   image results have their own bounded, exact tool-result custody.
8. **FX viewer observations and file intent.** Desktop probes the app-carried
   executable against the admitted workspace root and checks the live service
   instance. Main correlates the exact top-level browser document and its
   portable FX subject with that response. Page data remains untrusted. A
   bounded selection sample requires the same selected workbench tab and
   document; an arbitrary browser page receives no FX bridge or credentials.
   The exact first-party workbench can explicitly prepare a portable file from
   its selected viewer. A browser guest has no channel to invoke this action.
   Main rechecks the current guest, document, service and registered workspace
   before resolving the reference. A source goes through ordinary workspace
   file admission. Recorded artifacts use one bounded workspace read. Main
   verifies the size and digest of those exact bytes and returns only an
   allowlisted inert raster snapshot. The snapshot has no path or write target.
   A portable preview lookup uses the current workbench workspace and returns
   only the current service readiness or destination. It never starts FX.

**Limits.** Browser pages retain normal web networking, including reachable
local services; this is not the native command sandbox. Local services must
continue enforcing their own authentication and browser perimeter, including
GRIDA-SEC-004. A selected upload or accepted download is an explicit user file
operation. Website sign-ins intentionally apply across all browser tabs; browser storage
separation protects the application and provider sessions. The admitted shell may read its
own pages' thumbnail pixels; the bridge does not prove a physical hover event.
The admitted hosted workbench is a trusted embedder. Stock webview elements
intrinsically expose APIs for their own guests, including script execution and
navigation; the purpose-specific bridge does not remove those APIs.
`javascript:` execution is in-document scripting and can occur without a
document request. Some programmatic local document loaders also bypass
cancellable navigation and request hooks. The session request guard is not a
preexecution barrier against the trusted embedder's existing scripting power.
This boundary therefore does not isolate a guest's website contents from its authorized workbench. It isolates guest websites from native
application authority and unrelated profiles. An authorized browser tool can
interact with its site and read site data through the exact guest. Website
networking and the shared profile apply to browser tool pages. Raw debugger
commands, remote debugging, native files and application credentials remain
outside that tool surface. Users can open DevTools for an actual owned page.

**Files bound by this id.**

- [Development workbench](desktop/scripts/acp-electron.ts) and
  [local-agent tools](desktop/src/main/acp-desktop-tools.ts) use the same Main
  guest admission and exact project document lease. Browser action reviews
  expire with the turn. The detached chat cannot own or mount a guest.
- `desktop/src/main/browser-host.ts` — fixed guest preferences, profiles,
  admission, mount correlation, leases, navigation, downloads and teardown.
- `desktop/src/main/browser-automation-window.ts`,
  `desktop/src/main/browser-automation.ts`,
  `desktop/src/main/browser-automation-arguments.ts`,
  `desktop/src/main/browser-automation-guest.ts`, and
  `desktop/src/main/desktop-browser-tools.ts` — fixed background shell,
  admitted target and document checks, typed operations and bounded captures.
- `desktop/src/main/desktop-browser-mcp.ts` — dispatch scoped to the captured
  lease, bounded image results and reply revocation on the private MCP carrier.
- `desktop/src/main/desktop-workbench-tools.ts` and
  `desktop/src/main/native-editor-surfaces.ts` — exact captured workspace and
  view, with Browser observations and browser-tab actions gated by their lease.
- `desktop/src/main/fx-viewer.ts` and its tests — exact project service and
  document correlation, bounded FX observations, independent file authorization
  and workspace-relative resolution results.
- `desktop/src/main/fx-extension.ts` — admitted workspace lookup, protected-root
  checks and Desktop-owned FX executable and viewer registration.
- `desktop/src/main/fx-workspace-files.ts` and its tests — workbench-only file
  preparation, workspace containment, and immutable verified raster snapshots.
- `desktop/src/main/browser-favicon.ts` and its tests — bounded, isolated
  favicon fetching and document-lifetime cache.
- `desktop/src/main/browser-favicon-decoder.ts` — image-only Chromium
  sandbox and bounded raster output.
- `desktop/src/main/web-preview.ts` — bounded credential-free metadata and
  image reads, provider admission and bounded per-attachment lookup lifetime.
- `desktop/src/main/web-preview-provider.ts` — exact and unambiguous matching
  of provider declarations against page metadata, for display only.
- `desktop/src/main/public-link-preview.ts` and its tests — verified public
  destinations and pinned, credential-free transport for public link previews.
- `desktop/src/main/browser-legacy-profiles.ts` and its tests — narrowly
  recognized legacy browser cleanup without account/provider partition access.
- `desktop/src/main/browser-history.ts` and its tests — bounded shared history,
  private persistence and ordered removal/clear barriers.
- `desktop/src/browser-guest-preload.ts` and its tests — isolated one-use
  native link intent and document-scoped favicon metadata.
- `desktop/src/main/browser-site-policy.ts` and its tests — actual frame origins,
  native website consent/choosers, session grants and scoped development TLS.
- `desktop/src/main/browser-auth-dialog.ts` and its tests — isolated native
  challenge form and bounded, non-transmitted credential submission.
- `desktop/src/main/browser-dialog-sessions.ts` and its tests — bounded isolated
  dialog-session slots, deny-all defaults and cleanup before safe reuse.
- `desktop/src/main/browser-downloads.ts` and its tests — native directory
  preferences, safe destination reservation and accepted job lifetime.
- `desktop/src/main/browser-page-tools.ts` and its tests — owned guest utilities
  without script/debugger-command transport.
- `desktop/src/main/browser-find-dialog.ts` and its tests — isolated, bounded
  native find UI for managed website windows.
- `desktop/src/main/browser-external-links.ts` and its tests — bounded OS-app
  handoffs, native consent and requesting-document lifetime checks.
- `desktop/forge.config.ts` — packages the fixed approved guest helper preload.
- `desktop/src/menu.ts` and its tests — actual application origin and session
  checks keep managed website windows out of workbench menu routing.
- `desktop/Info.plist`, `desktop/build/entitlements.mac.plist` and
  `desktop/scripts/prepare-dev-electron-branding.mjs` — browser-related macOS
  usage descriptions and native capability declarations.
- `desktop/src/main/ipc-handlers.ts` and `desktop/src/main/ipc-admission.ts` —
  exact shell/frame and operation-specific workspace or Settings admission.
- [Frame observers](desktop/src/main/ipc-sender.ts) revoke pending Settings
  confirmations and document grants independently even when multiple owners
  share a frame. [Observer tests](desktop/src/main/ipc-sender.test.ts)
  cover disposal, same-document travel and failed callbacks.
- The [browser session](editor/scaffolds/desktop/workbench/workspace-browser-session.ts)
  and [tabs](editor/scaffolds/desktop/workbench/workspace-browser-tabs.ts)
  release renderer observers when a project document leaves. Main still owns
  navigation revocation. Same-document disposal explicitly detaches the lease.
  [Guest lifecycle tests](editor/scaffolds/desktop/workbench/browser-guest-mounts.test.tsx)
  distinguish the two paths.
- `desktop/src/main.ts` and `desktop/src/window.ts` — global attachment guard,
  fixed shell preferences, exact account-navigation observer and role teardown.
- `desktop/src/preload.ts` and `desktop/src/bridge/contract.ts` — purpose-scoped
  browser IPC and event projection for the shell only.
- `packages/grida-desktop-bridge/src/browser.ts` and `browser.test.ts` — bounded
  browser values and URL, mount and observation validation.
- `desktop/src/main/browser-host.test.ts` and
  `desktop/src/main/browser-host.electron.test.ts` with its
  `browser-host.electron.cjs` fixture — ownership, storage and destroyed-shell
  regressions, including real isolated Chromium composition.

---

## Adding a new GRIDA-SEC entry

1. Allocate the next sequential id (`GRIDA-SEC-017` for the next one).
2. Add an "Active boundaries" subsection here with the same shape as
   GRIDA-SEC-001: what it protects, vulnerable scenario, why it's risky
   here, how the code prevents it, files bound.
3. Tag every relevant file with the new id (header comment for source,
   callout block for docs, comment in scripts).
4. The skill at [.agents/skills/security/SKILL.md](.agents/skills/security/SKILL.md)
   auto-loads on any "GRIDA-SEC" mention; no need to register
   per-id with the skill.

## Reporting a vulnerability

Please email security@grida.co or universe@grida.co. We respond within 48 hours.

Include the affected route, authentication context and reproduction steps when reporting a routing vulnerability.
