# Grida Desktop App

[👉 Download](https://grida.co/downloads)

Desktop requires macOS 13 (Ventura) or later.

The desktop app is the Electron host for the Grida editor. It exposes a
path-scoped preload bridge and supervises the native Rust chat host over
private ACP pipes. Main owns file and Film Recents. A retained service sidecar
keeps files, workspaces, provider settings and media.

Workspace content tabs also host an isolated built-in browser. Browser pages
use DOM `<webview>` presentation under Main-owned admission and browser policy,
and work independently of chat. See the
[browser reference](./docs/browser.md) for navigation, shared history and website data, website support
and live composition verification.

Grida's conversation history and durable execution live in the Rust workspace.
On Macs with Apple silicon, Desktop can also connect to installed
[Claude and Codex command-line agents](#local-agents).
Shared retained media operations live in `@grida/ai`; their HTTP adapters remain
in `@grida/ai-host`. Desktop stays thin: windows, menus,
protocol routing, app lifecycle, IPC sender validation, and sidecar
supervision.

The accepted security architecture for host-native networking and confined
agent execution is [Desktop agent authority](./docs/agent-authority.md).
The native system-browser and loopback flow for using an eligible ChatGPT
subscription is documented in
[ChatGPT subscription OAuth](./docs/chatgpt-subscription-oauth.md).
That flow has an active local credential boundary and remains an experimental
integration: it defaults to the public native Codex OAuth client identity,
never starts Codex/ACP, and is still gated for stable release on a
legal/support contract with OpenAI.

Native agent settings and hooks use `$GRIDA_HOME/config.toml`, defaulting to
`~/.grida/config.toml`. Settings → Configuration creates or opens the file.
Settings → Hooks inspects the source and reviews new or changed definitions.
[Launch profiles](#launch-profiles) · [Hooks](https://grida.co/docs/agent/hooks)

## Architecture

```text
Electron main/preload (desktop)
  -> checks the Desktop support policy and owns updates
  -> owns the live Grida-account projection and versioned Desktop preferences
  -> derives the one sign-in / onboarding / main entry-window role
  -> owns the exact 127.0.0.1 ephemeral listener and per-spawn auth
  -> transfers only accepted connected sockets to the socketless sidecar
  -> owns provider destination grants and a dedicated Chromium network session
  -> serves the bundled renderer at grida-app://desktop

Desktop sidecar composition
  -> @grida/daemon owns the perimeter, shared-provider adapter and local resources
  -> @grida/ai-host/media-server serves media through @grida/ai without chat startup
  -> never loads a TypeScript chat server; Main is its only spawner
  -> serves authenticated daemon HTTP only on main-transferred sockets
  -> requires a host transport over bounded framed stdin/stdout for provider
     requests and credential-free provider-asset downloads

editor /desktop/*
  -> hosts the Desktop account, Library, and support-policy APIs

desktop/renderer
  -> bundles Home, onboarding, Workbench, the file editor, Settings, and Tools
  -> uses the same typed bridge clients for native and hosted service requests
```

Development and packaged builds both load the bundled renderer. Sign-in and
Manage account use the same hosted cookie session. An Insiders package uses
the local editor and Supabase fixture.

On macOS and Linux, ordinary Stable, Insiders and development launches use
native chat. The browser profile and retained service stores keep their owners.
Chats live in `chats/` beside the browser profile. Main claims that directory
once with a `store.json` ownership record and refuses a directory it did not
create. An interrupted first launch can reopen the same store. An unavailable
native executable or failed handshake leaves chat unavailable.
Windows currently starts retained services with chat unavailable pending an
ACL-aware native storage contract.

Development builds stage the Rust host, sandbox helper, and bundled programs
under `desktop/.native-resources/`, outside Forge's disposable `.vite` output.
After acquiring the instance lock, Desktop copies those artifacts into private
runtime storage in the development browser profile. The runtime paths stay
stable across launches and outside the Grida source checkout, so developers
can open the checkout as a workspace while executable write protections apply.

Launching the Desktop app with
`--disable-agent` selects media-only startup before the chat server is imported.
The supervisor translates that app flag to the sidecar's `--agent=disabled`;
direct sidecar invocations use `--agent=disabled|native-chat`. Image, video, music,
sound effects, speech and 3D routes keep the same authenticated transport,
BYOK key store, GG memory custody and durable media root. Agent/session routes,
configured text-provider routes and native ChatGPT auth are absent; the
handshake reports those capabilities as unavailable. No chat database, skill
discovery, scratch preparation or command authority is initialized.
This is a host launch choice, not a renderer setting or fallback after failure.

The separate media entry is an application adapter in the existing package.
It establishes startup independence; Desktop bundles `@grida/ai-host`.
The independently usable model SDK is `@grida/ai`, which owns no HTTP routes,
Desktop lifecycle or chat state.

Small native preferences live in `preferences.json` under
Electron's `userData` directory and are owned exclusively by main. The hosted
renderer receives purpose-specific actions, never a generic preferences
key/value bridge. `DesktopPreferences` uses a small versioned JSON document
with owner-only atomic writes. Voice stores its preferences and one dedicated
provider key encrypted with Electron `safeStorage` in this document. Main sends
completed recordings to the selected provider and returns transcript text.
Account cookies remain in Chromium's default
session cookie jar, while macOS/Linux BYOK API keys use the shared native
`providers/credentials.toml` under Grida home through the sidecar's secret adapter.
ChatGPT OAuth stays in the
agent's `auth.json`. On the first upgrade from Desktop 0.0.13, main consumes the former
renderer onboarding-completion flag through one fixed hidden same-origin probe
and records the migration before selecting an authenticated role. That legacy
flag is never consulted again.

AI endpoint settings use explicit **Connect/Save** as consent for the displayed
endpoint ID and full canonical base URL. Main stores this receipt separately
from sidecar-writable endpoint config under the browser profile's
`provider-authority/` directory. The retained sidecar cannot read or write that
directory, and file/workspace admission and native commands exclude it.
Matching saved consent survives app restarts without dialogs; a new or
externally changed destination requires Connect/Save. Startup and service
recovery recheck the receipt, current config and eligible route before restoring
network access. An unchanged live native chat keeps its network binding after
a service crash. Localhost and IP literals remain the supported destinations;
remote custom hostnames remain unavailable.

Probes consume existing consent. Background metadata refresh merges only
reported model fields into the latest saved config, preserving overrides and
the default model. It cannot create config or authorize a new URL. Delete
revokes durable and live consent before deleting config; publication and
revocation still await the service's grant acknowledgement. Hosted renderers
must feature-detect the optional consent inspection and metadata bridge methods
and skip automatic discovery on older native builds.

The [client authentication blueprint](https://grida.co/docs/reference/authentication)
maps the separate web, Desktop, CLI and provider lifecycles. Current account
cookies are not configured as HttpOnly; this is not a guarantee of isolation
from the trusted same-origin renderer.

Shared BYOK custody (GRIDA-SEC-014) is private plaintext on macOS/Linux.
Desktop and CLI see the same provider changes when they use the same Grida
home. The supervisor captures the same physical authority for custody and
confinement. Linux binds that authority beneath a private namespace alias;
it does not copy keys, reset migration fences or create another store. Both physical and namespace private roots are
excluded from ordinary file and workspace admission. An explicit
`GRIDA_AGENT_USER_DATA` override isolates both agent state and provider custody.
Migration preserves ChatGPT OAuth, retires old API entries and resumes pending
cleanup without reimporting keys. Older mixed-file writers must not run
concurrently. Windows Desktop retains its host-local `auth.json` backend for
BYOK and ChatGPT OAuth; it does not use the shared CLI store. Backend selection
happens before access, and malformed provider custody fails without fallback.
Windows file privacy relies on the inherited user-directory ACL, not POSIX mode
bits or the shared custody protocol. No renderer capability returns stored keys.

On macOS and Linux, the retained service sidecar runs under the native
`RetainedServiceSandbox`: Seatbelt on macOS, bubblewrap with an inherited
seccomp filter on Linux. It has no new socket, listener or direct provider
network capability. Main transfers only accepted connections and performs
provider HTTP. The existing home-secret exclusions, the protected chat state
and writable file/media roots remain in force. The launcher uses
an executable and argument array, captures executable identity and passes no
ambient shell, proxy or provider-key environment. Linux requires an unprivileged
bubblewrap build and working user/PID/network namespaces; setup failure stops
the retained service rather than starting it unconfined.

Linux keeps selected workspace/file paths unchanged while giving settings,
provider custody and media private namespace ancestors with valid mapped
ownership. The same physical files and SQLite lock inodes remain shared with
native clients outside that namespace. Its working temp is namespace-local;
durable media stays in the existing media library.

The agent's commands use the separate Rust native sandbox helper and
per-action permission scope. Neither command nor chat execution is owned by
the retained sidecar, and its private channel has no command lane.

Windows retains its existing unwrapped file/media services with chat and local
agent execution unavailable. Those services have no kernel confinement claim;
renderer admission and HTTP authentication do not establish one.

If a bug reproduces in files, workspaces, BYOK providers or media
operations, add the first test in `packages/grida-daemon` or
`packages/grida-ai-host`; agent execution and sessions belong to the native
agent crates. Not here. Desktop tests should prove the host
adapter still wires the core.

## Video examples

In **Home → Videos**, choose **Blank** under **New project** to start
from scratch, or choose a published Film example. Scroll horizontally or
use the arrows above the examples to browse. Return to the start of
the row to find **Blank**.
Hover over an example to play a short, muted preview. With reduced motion
enabled, cards stay still. Click a card or focus it and press Enter
to open the preview dialog. The film starts playing automatically.

Choose **Create project…** in the preview to name a new project folder.
The parent directory must exist. Desktop leaves existing folders
alone, including empty ones. **Blank**, **Open Project…** and Recents
remain available if the gallery is offline.

Main keeps the SHA-256 of each listed example and sends the selection and
approved destination to the bundled `grida-desktop-registry` helper over
private pipes. The helper uses [grida-registry](../crates/grida-registry)
for catalog lookup, ZIP verification and installation. This works without
chat or a separately installed Grida CLI.

The video editor opens the declared entrypoint, which may be in a subfolder.
If the catalog omits it, Desktop opens the installed folder. The usual editor
readiness check determines when the project appears in Recents. Leaving
Videos cancels a pending download. A completed installation stays on disk
even if the editor cannot open it.

## Saved chats across workspaces

On macOS and Linux, Desktop can read saved chats in registered workspaces
and deliver a message to their existing owner. Reading a chat through the
catalog leaves its window, read position and provider idle. Creating or
messaging another chat requires an explicit user request. The sending chat
applies its captured access mode to each delivery. Auto can approve it in
the background. A new chat uses the recipient workspace's ordinary defaults
unless the authorized action specifies a supported change.
Opening a sender link checks the current workspace, owner and saved chat
again. A renamed chat shows its current title. An archived, removed or
temporary chat has no openable link.

To use the [saved chat CLI](../crates/grida-cli/README.md#saved-chats),
quit Desktop and start it with `GRIDA_DESKTOP_CHAT_CLI=1`. Open the
project in Desktop. Point `GRIDA_DESKTOP_CHAT_SOCKET` or the CLI's
`--socket` option at the canonical absolute path to `chats/cli.sock`
inside the active [browser profile](#launch-profiles).

```sh
export GRIDA_DESKTOP_CHAT_SOCKET="/absolute/path/to/the/profile/chats/cli.sock"
grida agent chat list --cwd /absolute/path/to/project --json
```

This opt-in trusts other programs running as your OS user with ordinary
access to that profile. They can read chat summaries and status and queue
human messages that may incur provider charges. This includes programs run
with **Full access**. Leave the socket disabled on an untrusted account.
Restart Desktop without the flag to disable it.

Main requires a private, user-owned `chats` directory (mode `0700`) and
creates a user-owned socket (mode `0600`). The complete socket path fits
within 103 UTF-8 bytes on macOS or 107 bytes on Linux. Main refuses aliases,
unsafe permissions and pre-existing endpoints. After an abnormal exit,
verify that Desktop has stopped and that the leftover path is its stale
socket before removing it. Failure to start the socket leaves Desktop usable.
See [Desktop agent authority](./docs/agent-authority.md#chat-state) for the
local protocol and trust boundaries.

## Chat attachments

Selecting, dropping or pasting a raster image freezes its original bytes in the
composer. The optional selected-image bridge resolves its genuine native File
origin only in preload. Main checks the selected digest, size and timestamp
against a bounded, pinned source read before publishing a descriptor; a changed
source refuses the whole draft. A File without a native origin becomes a private
snapshot under protected `desktop-image-custody/snapshots` state. Display posters
never become model input. Images stay attached when the selected model or an
older host cannot accept them. Ordinary disk files and folders use references.

Before an ordinary saved-chat submit or enqueue leaves the renderer, one durable
record binds its input identity, text, settings and frozen attachment. Restart
restores that exact request. Retry reads its native receipt before current model
capabilities or source checks; only authoritative absence permits another send.
Unknown outcomes retain the capture, and storage failure prevents dispatch. A
restored reference retains its identity and name but cannot invent a native File;
its receipt can still be recovered. Modern blank drafts use their distinct draft
UUIDs and move only their own row when native creates the chat.

Dropping a local folder in the chat pane or composer stages the original
operating-system `File` for Main to resolve. Main determines the real resource
type and supplies a canonical local resource link with `inode/directory` and
no size or preview. Staging does not read entries or bytes, copy or archive
contents, register a workspace or grant filesystem access. Protected-directory
overlap checks reject private roots, their containing ancestors and canonical
aliases. This metadata route does not mint a directory read scope.

The renderer checks the optional `acceptsDirectoryReference` bridge capability
before effects. Older Main builds report folder references unavailable and
leave the draft and current attachment intact. One attachment per message
still applies. Accepted folder links retain their facts through queues and
reopen; observation starts no provider call or directory read. The agent uses
its existing file-tool and command permissions for later inspection. Plan
withholds commands; attaching an outside folder changes no root or grant.

Sent attachments render outside the user's text bubble. Supported images show
only the image, with no card frame, filename or dimensions caption; files,
folders and videos keep individual cards.
Supported reference rasters and videos can carry bounded still previews made
from the person's original `File`; a video still is not a playback promise.
Raster stills admit PNG/JPEG/WebP/GIF sources up to 4 MiB and 16 Mi-pixels,
within the existing dimension bound, with a five-second deadline. Their
PNG/JPEG display metadata fits the same 48 KiB poster limit as video.
Retained original preview reads negotiate `co.grida/session/input-image-chunks`
for PNG/JPEG/WebP/GIF up to 20 MiB, in decoded chunks of at most 256 KiB. The
legacy `co.grida/session/input-image` capability keeps its PNG-only 256 KiB
contract. Each read is limited to an image owned by the attached chat's recorded
user message. Main keeps the native attachment URI and supplies an opaque
renderer token. The renderer receives original bytes with their recorded MIME,
never a source path or a general file reader. Older binaries without these read
capabilities keep plain file cards. PDF, SVG
and HTML have no chat preview, and folder cards remain free of size and
preview metadata. Presentation changes neither
provider perception nor filesystem authority.

Captured tool images separately negotiate `co.grida/session/tool-images`.
Successful tool results carry at most eight PNG image references; Main replaces
their native media identities with opaque renderer tokens bound to the exact
chat, turn, tool call and result part. `readToolImage` reads those prepared,
retained pixels in chunks of at most 256 KiB, up to 384 KiB per image. It never
rereads the original source path, invokes inference or reruns a tool. Retained
images remain readable after source mutation or removal and after reopening
the chat. Missing bytes report unavailable; failed tool results grant no read.
Input-attachment and crop readers do not accept these identities. Older native
hosts omit the image metadata and retain their readable tool-result text.

Queued attachment display separately negotiates
`co.grida/session/queued-input-image-chunks`. `queuedMessage` returns full text
and bounded display metadata for an input still in the exact observed queue;
its opaque preview token works only with `readQueuedAttachmentPreview` and the
same attachment, input and observation. Native verifies current queued ownership
and session revision before and after each bounded original-image chunk. Reads
create no model work and reject claimed, withdrawn or changed inputs. The
existing `queuedText` edit preflight remains text-only, including for an
image-only input whose legacy inspection is a textual placeholder. Older
Desktop binaries keep their existing queue display without these methods.

Caption editing separately negotiates version 1 of
`co.grida/session/replace-text`. The optional
`acceptsQueuedTextReplacement()` bridge method and the waiting input's factual
`textEditable` flag must both permit the action. Main sends `replaceText` as a
text-only mutation of the retained input, preserving its attachments, captured
model and settings. An empty caption is valid when non-text parts remain. The
original input becomes superseded; retries retain the same observation, request
and derived replacement identities. Main never reconstructs or reuploads
attachments, and never falls back to whole-input replacement. `textOnly` and
the older `queuedText` path stay strict for legacy editing and steering. Older
preloads omit the capability method, while older native hosts return false.
Shipping this path requires a native Desktop release with the matching preload,
Main adapter and Rust host. The renderer enables caption editing when the
native host advertises support.

## Distributions

The package and installer entrypoints build the native agent with the
repository's pinned Rust toolchain and locked dependencies. Install the Rust
toolchain and native linker for your packaging machine, then run:

```sh
pnpm --dir desktop package
pnpm --dir desktop make
```

The default build targets the packaging machine's OS and Node architecture.
For a cross-target package or prebuilt inputs, set
`GRIDA_DESKTOP_NATIVE_ARTIFACTS` to an absolute build-output directory with one
`<platform>-<arch>` subdirectory per target. macOS and Linux x64 or arm64
require `grida-agent`, `agent-kit-sandbox-helper` and `grida-desktop-registry`.
Windows x64 requires `grida-agent.exe` and `grida-desktop-registry.exe`.

Forge stages the executables in `resources/native-agent` before signing and
verifies their architecture, names and permissions in the completed package.
On a matching host it also checks the registry helper version offline,
starts the chat host, reopens an ACP chat and checks clean shutdown.
Cross-target packages receive the static checks.
Installer makers require a freshly verified package. The distribution and
unsigned verification jobs each build and run the executable on their target.
Linux binaries use the builder's GNU runtime.

On macOS and GNU Linux, the Desktop development and package entrypoints also
stage the exact `@grida/fx` platform executable and its license from the
Desktop lockfile into `resources/bundled-programs`. The verifier checks the
target binary and runs `grida-fx --version` on the matching platform. Install
the target FX package at build time for cross-target packaging. Electron Main
uses the installed resource for its own lookups and exposes a verified
read-only command copy and the `desktop-fx` skill through the workspace agent
launch profile. The [FX declaration](../extensions/desktop-fx/extension.json) supplies the
supported targets, resource names, and skill declarations to Desktop packaging and Main's
[FX registration](src/main/fx-extension.ts) binds the viewer to the authorized
workspace. Coordinate FX version changes with the CLI using the
[maintainer guidance for externals](../.agents/skills/externals/SKILL.md).

### Managed Python

Desktop provides [managed Python](python/README.md) for workspace Chat on
macOS and GNU Linux. Run `python3 -I python/distribution/build.py fetch`
from `desktop/` to warm the verified build cache. Development and Forge
stage the [locked archives](python/distribution/lock.json) automatically.
The build machine needs Python 3.11 or newer.

The agent discovers `grida-python` independently of Film and FX. The
[launcher](python/runtime/grida-python) leaves `python`, `python3`, `pip`
and the interactive terminal unchanged. Desktop includes Pillow and
Nothing. The local FX SDK is enabled when the engine version matches.
A different FX checkout leaves other scripts and package commands available.

See the [Python skill](../extensions/desktop-python/skills/desktop-python/SKILL.md)
for installing shared wheels and the [release runbook](../docs/contributing/desktop-release.md#verify-managed-python)
for distribution updates and packaged tests.

The main-process chat client creates or loads a session in its selected
workspace and sends identified text input over ACP. It reads retained input
receipts and turn snapshots separately from execution. Pause and Stop return
control receipts. The snapshot confirms suspension or cancellation, and
Resume targets a verified pause. Reconnecting requires loading the session
again before submitting or controlling work.

Main fixes the native chat paths before the non-chat sidecar starts. It selects
native workspace chat on ordinary macOS/Linux launches and
selected SVG chat on macOS. They use the `chats` store under the browser
profile. Other editions can still modify their own data and shared settings.
Workspace image placement and
local image references are not available through this ordinary path. Native
startup failures surface as errors; retained non-chat services keep their
existing owners.

In the packaged native workspace pane, **Model connection** selects an
authorized connection for new work. Chats share the workspace's saved chat
list. An idle chat can change its model, provider or credential for a future
input, retaining visible conversation as portable context. Accepted turns,
queued inputs, unfinished Goals and delegated work retain their captured
execution and funding. Provider-private continuation and reasoning do not
cross to another connection.

Desktop checks eligibility before replacing a worker or committing a model
selection. A refusal identifies the retained work to resolve and preserves
the previous selection and draft. Replacement must also preserve other chats
owned by the worker, including temporary side chats and running commands.
The global context settings apply to new inputs across workspaces and
connections. Up to eight native workers can be live per Desktop owner.
Desktop closes those workers on quit or account change. The
[model-transition interaction case](../test/desktop-agent-chat-model-transition.md)
remains untested in the app.

For a disposable native chat run, launch a development or Insiders build
with `--native-chat` and `--user-data-dir` set to a precreated owner-only
browser directory. Set `GRIDA_AGENT_USER_DATA` to a separate sibling directory
under the same owner-only root in the system temporary directory. Set
`GRIDA_HOME` to a third sibling directory under that root. The preview requires
all three paths to keep its agent configuration and state isolated.
Chat uses a separate native store for each registered workspace. Main owns the workspace
catalog. On packaged macOS arm64 builds, directory listings, buffered editor
reads and media Range reads use the confined read worker. A directory listing
either returns all entries within its bound or reports a limit error. Workspace
saves use a separate confined writer with the same fractional modification-time
check and explicit force overwrite. Saves accept up to 64 MiB of UTF-8 and
refuse to replace symbolic or hard links. Standalone documents, endpoint settings
and media still use the retained sidecar.
This profile defaults to the Grida account's Gateway connection.

To give one workspace access to a trusted local MCP server in this disposable
Gateway profile, put its bearer in `native-mcp.bearer` under `--user-data-dir`.
Use mode `0600` or `0400` and store the exact token bytes without a newline.
Add these options to the Desktop launch:

```sh
--native-chat-mcp-root=/absolute/canonical/workspace \
--native-chat-mcp-endpoint=http://127.0.0.1:8766/mcp \
--native-chat-mcp-source=local --native-chat-mcp-tool=lookup
```

Open the selected folder through Desktop. Repeat `--native-chat-mcp-tool` for
each tool the agent may invoke. The launch accepts `127.0.0.1` or `[::1]` with
an explicit port and the stateless MCP 2026-07-28 profile. Main binds the
selection to that folder identity and its first authenticated Gateway account,
organization and origin for this launch. Discovery runs when that workspace's
native process starts. Plan prompts cannot use the discovered tools.
The selected workspace can use the peer's tools alongside its attached editor
tools in Act. Each source keeps its own binding for the turn.

The isolated native preview can also launch a saved provider selection. Set
`--native-chat-provider=openrouter` or `--native-chat-provider=vercel` and pass
`--native-chat-model=<catalogue model ID>`. Add the provider key in Desktop
settings first. These profiles use shared key custody on macOS and Linux.

For an approved compatible endpoint, pass
`--native-chat-provider=endpoint:<saved ID>`. Add `--native-chat-model=<saved model ID>`
to choose a registered model. Omit it to use the saved default or the first
registered model. On macOS and Linux, a saved key for that endpoint ID is used
on its approved route. Built-in provider key IDs are reserved. An unavailable
selection leaves the workspace chat unopened.

To export a live workspace view to another local agent, place a separate
64-character hexadecimal bearer in `native-mcp-export.bearer` under
`--user-data-dir`. Use mode `0600` or `0400` and omit a trailing newline.
Add these options to the disposable `--native-chat` launch:

```sh
--native-chat-export-mcp-root=/absolute/canonical/workspace \
--native-chat-export-mcp-listen=http://127.0.0.1:8767/mcp
```

Connect your MCP client to that address with the export bearer. Open the
selected workspace in Desktop to publish its open-tab view. Only the first
admitted workbench frame for that exact folder can publish. Navigating away,
closing the frame, or signing out withdraws the view for this launch. The
listener offers `surface_list_open` independently of any model session.

Add `--native-chat-export-mcp-browser` to make the browser catalog available
to that authenticated client. New browser pages run in the background, and the
client can work with exact browser targets in the selected workbench. Follow
the [browser MCP guide](https://grida.co/docs/agent/grida-mcp#use-the-built-in-browser-from-an-mcp-client)
for the tool workflow and grant scope.

Ordinary macOS and Linux launches offer connected subscription models in the
Welcome and workspace model pickers. Sign in under **Settings → LLM Providers
→ ChatGPT Subscription**. A new chat without a saved or explicit model choice
prefers a ready subscription; explicit choices and existing chats retain their
connection. The preferred subscription default is **GPT-6.2 Sol**
when offered. Desktop intersects the signed-in account's listed models with the
public Models V2 subscription selectors and installed adapter capabilities.
Main refreshes the public catalogue in the background and retains a local
snapshot for offline use. The preferred default and historical IDs live in
`data/ai/chatgpt-subscription.json`. Withdrawn GPT-5.5 and GPT-5.4 selections appear unavailable and
require an explicit replacement. Text, tools, reasoning settings, attached images
and image-viewing tools are supported. Provider-native compaction is unavailable;
Grida can summarize conversation context through its own compaction workflow.

Ultra is available on every supported native model connection. It extends the
inference-step allowance and permits one independent reviewer through the
parent's captured connection. Supported reasoning controls and output-token
fields remain provider capabilities. A subscription connection keeps its
restricted Responses request shape, and Ultra supplies no subscription-quota
or monetary ceiling. Gateway spending guarantees retain their existing owner.

The integration remains experimental independently of its ordinary Desktop
availability. The account and service constraints in the
[OAuth binding](./docs/chatgpt-subscription-oauth.md) still apply.
For a disposable run, `--native-chat-provider=chatgpt` alongside `--native-chat`
selects the subscription's reviewed default model. Signing out withdraws native
subscription work before a replacement connection can start.

The source-built native process owner accepts workspace selections from Electron
main. On macOS and Linux it writes a private launch profile that allows reads
in the primary workspace and asks before reading an eligible additional root.
Main inspects the pending action and answers through its private ACP stdio
connection. A repeat decision uses the original wait and revision basis.
This integration supplies read-only tools.

### Provision Local agent in Linux Insiders

Use a locally built Insiders Debian package and the isolated native chat
profile above. Launch once to register the selected workspace, then close
Desktop. The preview requires a reviewed executable in `/usr/bin` and a
non-setuid `/usr/bin/bwrap`.

The administrator provisions the helper from that exact installed build:

```sh
bundled_helper=/usr/lib/grida-insiders/resources/native-agent/agent-kit-sandbox-helper
helper_digest=$(sha256sum "$bundled_helper" | cut -d ' ' -f 1)
sudo install -D -o root -g root -m 0755 "$bundled_helper" \
  "/usr/libexec/grida-agent/$helper_digest/agent-kit-sandbox-helper"
```

Repeat the provisioning step after installing a build with a different helper
digest. Desktop verifies both copies and requires administrator custody along
the helper paths.

Create an owner-only JSON profile with mode `0600` outside the workspace. Use
`version: 1`, a display `name`, the workspace's `workspaceId`, canonical `root`
and `identity` (`device`, `inode`, `birthTimeNs`). Read these from the matching
workspace row (`id`, `root`, `directory_identity`) in
`workspace-catalog/<SHA-256 of the browser directory path>/workspaces.json`
under the isolated profile root. Set `executable` and `bubblewrap` to objects
with `path` and `sha256` (32 digest bytes as numbers), `arguments` to the peer's
argument list, and `deadlineMs` to a deadline from 1 to 120,000 milliseconds.

On ARM64, set `runtimePaths` to the exact peer executable,
`/lib/ld-linux-aarch64.so.1`, and `/usr/lib/aarch64-linux-gnu`. The x64 layout
uses `/lib64/ld-linux-x86-64.so.2` and `/usr/lib/x86_64-linux-gnu`. Launch the
same isolated profile with `--native-external-acp-profile=/absolute/profile.json`.
Open **Local agent** in the registered workspace.

We support macOS, Windows, and Linux distributions.

[See All Releases](https://github.com/gridaco/grida/releases/latest)

| Name             | Platform | x64 | arm64 | universal | makers           | signed | notes                                         |
| ---------------- | -------- | --- | ----- | --------- | ---------------- | ------ | --------------------------------------------- |
| `Grida`          | `darwin` | ✓   | ✓     | ✓         | `zip`, `dmg`     | ✓      |                                               |
| `Grida`          | `win32`  | ✓   |       |           | `exe (squirrel)` |        | We only support x64 for win32 / not signed () |
| `Grida`          | `linux`  | ✓   | ✓     |           | `deb`, `rpm`     | ✓      |                                               |
| `Grida Insiders` | `darwin` |     |       | ✓         | `zip`, `dmg`     | ✓      | Insiders version is only available for MacOS  |

> Insiders app is a contributor version of the app, which requires additional setup to run.

## Updating Desktop

On macOS and Windows, Home shows a spinner above your account while an
update downloads. Select it to see progress. When the update is ready, the
spinner becomes a download button. If you close the update window, select
that button to reopen it and choose **Restart to update**.

In the production app, choose **Check for Updates…** from the **Grida**
menu on macOS or the **Help** menu on Windows and Linux. Electron Main
checks the hosted Desktop support policy before opening the workstation.
The policy supplies a minimum supported version and an installer version.
When an update is required, Desktop shows its bundled update page.
Restart when Desktop says the update is ready. If automatic installation
is unavailable, including on Linux, open the release from the update page
and install the package for your platform.

The release runbook explains how to publish installers and raise the support
floor. [Desktop release runbook](https://grida.co/docs/contributing/desktop-release)

# Building locally

See the [CONTRIBUTING.md](CONTRIBUTING.md) file for instructions on how to build and run the project locally.

**Quick Start**

The `/desktop` directory is a separate pnpm workspace, while the Grida
packages it links are built by the root workspace. Install both from the
repository root:

```bash
pnpm install
pnpm --dir desktop install
just desktop
```

`just desktop` starts local services as needed and compiles the renderer.
On Apple silicon, both regular and hot starts include [local agents](#local-agents).
Use `just desktop hot` to rebuild the Desktop renderer on save and reload
eligible Desktop windows after a successful build. A reload resets view state
such as the active menu or focused control. Windows reporting unsaved file edits
or holding an active Chat pop-out or browser tab reload when the window is ready.
The Next.js dev server supplies sign-in, Account, and hosted APIs. Turbo
reuses cached dependency builds when their sources have not changed.

Import renderer artwork, cursors, and icons from source so Vite emits them
with the code that uses them. Package verification checks the Vite manifest
and staged resources inside `app.asar`. The Electron check decodes the Home
artwork and Workbench images through `grida-app://desktop` with HTTP blocked.

In one terminal, start the editor dev server:

```bash
pnpm --filter editor dev
```

In a second terminal, start Electron:

```bash
pnpm --dir desktop dev
```

## Launch profiles

Electron Main scopes the instance lock to the browser profile, which holds
cookies, preferences, and chats. Every launch uses `$GRIDA_HOME/config.toml`
for agent settings. The default configuration directory is `~/.grida`, shared with the CLI.
An absolute `GRIDA_HOME` selects the configuration directory and supplies the
default provider home for packaged launches. Source launches have separate
provider homes. Agent data holds retained service settings and ChatGPT OAuth. [Runtime profile](./src/main/desktop-profile.ts)

| Launch                                     | Browser profile              | BYOK provider home        | Agent data                      | Media                      | Managed projects                        |
| ------------------------------------------ | ---------------------------- | ------------------------- | ------------------------------- | -------------------------- | --------------------------------------- |
| Packaged Stable                            | Electron `userData`          | Grida home                | Grida home `/agent`             | Stable media library       | `Documents/Grida Projects`              |
| Packaged Insiders                          | Electron `userData`          | Grida home                | Grida home `/agent`             | Insiders media library     | `Documents/Grida Projects`              |
| `just desktop` or `pnpm --dir desktop dev` | `Grida Dev/Browser`          | `Grida Dev/Home`          | `Grida Dev/Home/agent`          | `Grida Dev/Media`          | `Documents/Grida Dev Projects`          |
| `pnpm --dir desktop dev:insiders`          | `Grida Insiders Dev/Browser` | `Grida Insiders Dev/Home` | `Grida Insiders Dev/Home/agent` | `Grida Insiders Dev/Media` | `Documents/Grida Insiders Dev Projects` |
| Disposable native chat                     | `--user-data-dir`            | `GRIDA_AGENT_USER_DATA`   | `GRIDA_AGENT_USER_DATA`         | `<root>/media`             | `<root>/projects/Grida Projects`        |

The `Grida Dev/` and `Grida Insiders Dev/` paths are relative to Electron's
`appData` directory. Both packaged profiles let Electron resolve `userData`
with the runtime name `Grida`. Windows Desktop stores its provider credentials
in `auth.json` under agent data.

`--user-data-dir` selects the browser profile. `GRIDA_AGENT_USER_DATA` selects
the BYOK provider home and agent data directory. A disposable native chat
launch also requires an explicit `GRIDA_HOME`. Set all three paths to distinct
sibling directories inside a private temporary root, then launch it from a
development or Insiders build with `--native-chat`.

Stable loads `https://grida.co` and registers `grida://`. Insiders and both
source launches use `http://localhost:3000` by default and register `grida-dev://`.
A disposable launch inherits those settings from its build.

### Local agents

Desktop for Apple silicon Macs includes the adapters for Claude and
Codex. Install the [native Claude CLI](https://code.claude.com/docs/en/quickstart)
or [standalone Codex CLI](https://learn.chatgpt.com/docs/codex/cli) outside
your project. Run `claude` or `codex` in Terminal once to sign in if needed.
Intel Mac, Linux and Windows builds omit this integration.

Packaged Desktop checks known installation locations, including
`~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. A custom shell
`PATH`, `CODEX_PATH` or `CLAUDE_CODE_EXECUTABLE` does not change this lookup.
Grida rejects executables resolved through `node_modules`, including
global npm shims.

Choose **Grida**, **Claude** or **Codex** in **Settings → Agents**. The model
menu's **Agent settings…** shortcut takes you there. Choose **LLM Providers**
on that page to manage Grida's model connections. Grida is the default.
If Desktop finds a local agent during first run, you can choose it on Welcome
and go straight to workspace selection. The choice stays with this Desktop
profile across restarts. Home and new chats in workspaces, Videos and pop-outs
use it. An empty workspace chat or pop-out offers a quick picker for Grida
and installed agents. With only Grida available, the icon stays static.
**Settings → Agents** lists missing agents as **Not installed**. Choose
**Set up ↗** to open the installation guide. Desktop checks again when
you return and keeps your default until you choose a different one.

Pick a workspace and send a message, or use the arrow on an empty composer
to open the workspace. Home sends only the chosen draft. Claude and Codex
discover their settings automatically for the selected folder. The workspace
checks them again before sending. If an option changed, review the unsent
draft there. A reload never repeats the send. Gallery workflows use Grida.

To use **Full access** from the first message, choose Claude or Codex, open
the shield menu on Home and select **Full access** if the agent offers it.
Confirm for this chat in the selected project. Cancel keeps the draft and
previous mode. Switching agents or projects clears the approval. You can
also open the workspace with an empty draft to check the mode before sending.

For development on an Apple silicon Mac, run **`just desktop`** to start
Grida Dev on Home. It starts or reuses the editor on port 3000. The regular
development account, Settings, recent projects and workspace windows carry
over. The same agents are available with `just desktop hot` and
`pnpm --dir desktop dev`.

For an isolated project without the account or Home, run **`just desktop agents`**.
This opens a separate development app with Grida, Claude and Codex in the
same workspace. It builds the bundled renderer, adapters and extensions.
No editor server or Supabase instance is required. For a build alone, use
`pnpm --dir desktop dev:acp --build-only`. Quit the previous instance before
reopening an existing build with `pnpm --dir desktop dev:acp --no-build`.

The isolated app has its own **Settings → Agents** preference. Grida uses
its own model connections. Open **Settings → LLM Providers** to connect
one in this profile. The standalone launcher has no hosted Grida account
session. Claude and Codex use their existing local sign-ins. If a selected
installation is missing, reinstall it or choose another agent in Settings.
Desktop checks again on focus and keeps your choice while it is unavailable.

The chat list and search include all three agents in the current project.
Claude and Codex chats have an agent icon. Grida chats start with the title.
Search by title or agent name. **Archived** shows archived chats separately.
Open a chat to manage it with its own agent. The title menu includes
**Unarchive** for archived conversations. A new chat leaves earlier chats
unselected. Changing the default leaves existing chats, unsent drafts,
permission requests and queued messages with their original agent.
Choose **New chat** from the chat list to use the new default.
If archiving a local chat opens a Grida draft, choose **View → Unarchive**
to restore the archived chat.

The same preference and history work in a pop-out. When switching between
Grida and a local agent, the workspace opens a replacement chat window
after the first one returns safely. If it cannot open the new window, the
chat stays in the workspace. Saved Grida conversations keep a separate unsent
draft in each window. A new Grida draft moves with the chat, as do drafts in
Claude and Codex.

You can leave Claude or Codex running while you use another chat. The chat
list shows which conversations are running, need input or have unread
replies. Reopen a chat to catch up, answer a request or press **Stop**.
Queued messages stay with that chat.

You can reload the workspace or pop-out, or close the workspace and
reopen it from Home while Grida is still running. Leave
the Home composer empty to return to your chat. Sending a new prompt from
Home starts a separate chat. Closing a window releases its editor and browser
access. Work already sent to the agent can continue. Quitting Grida, signing
out or forgetting the workspace ends that work. Reopening an interrupted
chat never resends its prompt automatically.

With system notifications enabled, replies and questions from other chats
can notify you while you work. Approval requests can notify you when the
project is in the background. Click to return to the original conversation,
including in a pop-out. A reply stays unread until you view it in a focused
chat. You can also choose **Mark unread** to come back to it later.

Model and effort choices load automatically for the active chat. While the
agent starts, Home, workspace and detached pickers can display its last
reported list and the last known selection for this chat. For new chats
they can use the agent's most recent selection. The profile holds one list
and up to 32 recent selection hints per agent. These hints never enter a
send request. Live options replace the list and enable changes.

A read-only options request can start the selected CLI without opening a
conversation or sending a prompt.
When the agent identifies its default as a listed model, the picker shows
that name once. The default still follows the agent until you choose a
different model.

In the workspace and pop-out, Send moves the message into the transcript
immediately. You can write another draft while Claude or Codex connects.
If startup stops before handoff, Desktop restores the message to an empty
composer or keeps it [beside your newer draft](../docs/agent/controls.md#send-while-a-local-agent-connects).

While a reply is running, press Enter or click Send to queue a follow-up.
You can edit, reorder or remove waiting messages above the composer. Use
**Steer** on a row to give that message to the current turn. To make Send
steer by default, choose **Settings → Personalization → Follow-up behavior**
with **⌘,**. Both windows use this preference. Claude and Codex support
steering through a concurrent ACP v2 prompt. The adapter can hold that
prompt until it finishes the current work.

A waiting message runs after the previous turn finishes normally. **Stop**
pauses the queue until you choose **Resume**. Opening a saved project never
resends an unfinished turn. Check the transcript before retrying a message
marked unconfirmed. A correction stays in the queue until the agent confirms
it entered the conversation. An explicit refusal pauses the queue for review.

For Claude and Codex, follow-ups accept text, inline workspace file
references and [Videos comments](../docs/editor/video/comments.md).
A comment carries the original clip or frame even if you move the playhead.
It leaves the composer draft alone. You can queue another message while
a correction is pending. Send session commands when the agent is idle.
Clear an active editor selection before sending a typed follow-up.

Local agents keep up to 20 waiting messages per chat. Press ↑ in an
empty composer to edit the last waiting message. Enter saves the edit and
Escape restores the original. Both leave the composer ready for typing.

You can change the model, effort, access and other available options while
a reply runs. Each [queued message](../docs/agent/controls.md#queue-work-for-later)
keeps the choices you made when you sent it. **Steer** uses the running
turn’s settings. A new Plan request always gets its own turn.

Use the microphone next to Send to dictate in the workspace or popped-out
chat. On first use it opens [Voice settings](../docs/agent/desktop-settings.md#voice-dictation).
Configure Voice once per Desktop profile for all three agents. Return to
**Settings → Voice** to change it later. Stop adds editable text to
your draft. Send during recording finishes dictation and sends the prompt.
Only your chosen transcription provider receives the recording.

Account usage loads automatically. Open the context meter in the composer
to see remaining allowances, local reset times and any reported credit
balance or monthly spending limit. Before the chat reports context usage,
the ring mirrors the first remaining percentage in the panel. If only a
balance or reset time is available, the ring shows an empty outline. Once
context usage arrives, the ring shows how much context the chat has used.
Hover over the ring to see which reading it shows. Codex can report usage
before the first message. Claude needs a live session with access to account
usage. Grida hides unavailable readings and keeps them out of chat history.

Both agents use their existing local sign-in. Use the signed native Claude
CLI on macOS. Grida verifies it before starting a session. Claude handles
Keychain access itself. If sign-in fails on the first message, your draft
stays in the composer.

Work in a trusted folder. Automatic model discovery runs in a separate
sandbox. Once you start or resume a session, each agent uses its own shell,
settings and permissions through its adapter. Its commands, hooks and
configured tools may have access outside the project. Grida keeps its own
tool approvals and does not supply account tokens or select Full access.
Desktop uses the default agent configuration directories.
It does not forward shell overrides for `CODEX_HOME` or `CLAUDE_CONFIG_DIR`.

Use **File → Open Folder** to select a trusted project. Choose **+ → Files**
to append up to eight project file references to a draft, or type `@` and
part of a filename. Picking files leaves the draft unsent. The agent can
read the referenced paths in the project when you send the message.
You can also drop a project file or folder anywhere in the docked chat.
In a local pop-out, use **+ → Files** or `@`. If a bundled command or
the Grida tool connection is unavailable, the chat says what is missing.
You can keep chatting with the tools that are available.

Use the access button next to **+** to change permissions for the current
session. Each agent supplies its own choices. For example, **Ask for approval**
lets Codex edit project files while Claude asks before making changes.
When offered, **Full access** requires confirmation in the picker.
Use **+ → Plan mode** or `/plan` to plan before
making changes. Codex keeps its access setting while planning. For Claude,
removing Plan restores the previous standard mode when available. Otherwise
it returns to **Ask for approval**. It never restores Full access automatically.

Expand a finished turn to inspect the activity the agent reported. A search
can include a query and sources, a command can include output and an exit
code, and a file change can include a diff. Open a child agent's row to read
its assignment, activity and reply. The list is read-only. A checklist or a
proposed plan appears when the adapter sends one. A suggested follow-up
fills the draft for review. Answering a question and approving a tool are
separate actions. Only the outcome of the interaction is recorded by the
card. The agent may repeat the answer in its reply.

Inline PNG and JPEG previews open in the image viewer. A path alone won't
load an image from disk. Preview files live beside this workspace's private
chat history. Each project can retain 32 distinct previews up to 6 MiB each.
A fork keeps previews it references when the original chat is deleted.
The agent can retain separate copies. Command excerpts, diffs and other
reported content can include private project data.

The [transcript gallery](<../editor/app/(dev)/ui/components/transcript/page.tsx>)
is available at `/ui/components/transcript` on the editor dev server. In
**UI Components → Transcript gallery**, open an example, switch between
320, 420 and 740 px, or reset the example. The gallery uses scripted turns
and never starts an agent. Its permission choices and edits affect only
sample state. In **Queue and Steer**, move a row into the reply, stop the turn
and resume the remaining work. **Voice dictation** uses a scripted transcript and leaves the
microphone off. The adjacent Native Chat playground covers Grida's own agent.

Pop out the chat to keep working in the editor. The conversation follows
the window, including its draft, tool requests and Stop button. An SVG
selection captured on Send can receive undoable, unsaved edits.
[Edit and resubmit](../docs/agent/history.md#try-a-different-direction)
replaces a text turn and later messages in the same chat. **Fork chat**
starts a separate conversation. Both actions leave project files in place.

Each chat remembers its own file and browser tabs. Open a link in a reply
to show a project file in the main window, including when chat is detached.
A completed reply with a single local development URL can show the same
web preview as Grida Chat in the workbench.

Use **File → Open Folder…** (⌘O) to open a Videos project containing
`composition.timeline`. You can also pass `--acp-folder=/absolute/project`
at launch. Open a chat and comment on a picture, a clip or a Media
item. The comment goes to the selected chat and leaves your composer draft
alone. The target appears beside your note. A picture comment can send a
small still to the agent. This also works with chat popped out. The usual
Videos viewer refreshes when the agent saves the edit. Those disk writes
are outside the editor's Undo history. In a busy chat the comment follows
your queue or steer preference and keeps its original target. A failed
handoff leaves the note available for review.

The project window owns editor and browser access. Main registers scoped
MCP tools for the session. A local agent uses its own account, permission
policy and supported tools. Both agents can run the bundled
`grida-python`, `grida-fx` and `nothing` commands with their usual permissions.
For example, ask for an animated film using local FX to resize a layer,
Python to author the timeline and Nothing to check and export an MP4.
This runs in the project folder. Desktop does not pass Grida media
credentials or the shared Python installer to local agents.
The isolated launcher keeps its browser profile and plaintext chat history under
`~/Library/Application Support/Grida ACP Dev`. Local agents can also retain
their own history. Use the standard launches above for a signed-in Grida
account and the full desktop settings.

### Local agent ownership

Packaged Desktop and the development launches register the same project
chat IPC and session implementation. The regular app supplies account and
window authority through [LocalAgentHost](src/main/desktop-local-agents.ts). The isolated
launcher supplies its own project and profile. Neither changes Grida's
native agent loop or gives the renderer a command launcher.

- Desktop Main keeps local agent history under `local-agent-chats` in the
  regular profile's user data, scoped to the Grida account and project.
  It retains live connections, pending submissions and queues. Closing a
  view releases editor access.
  Sign-out and quit also wait for model discovery processes to stop.
- Claude and Codex own execution and permission decisions. Main checks the
  complete set of choices on the live connection before dispatch. The same
  check applies to Home, drafts and queued work.
- The renderer shares composer and transcript controls. Pending input belongs
  to a single subscription. A returning pane reads the current draft and
  turn from Main. An old window's receipt cannot change that state.

### Verify local agent history

Desktop uses ACP v2 for Claude and Codex. With both CLIs installed and
signed in, run the opt-in check from the repo root.

```sh
GRIDA_DESKTOP_TEST_ACP=1 pnpm --dir desktop exec vitest run scripts/acp-smoke.test.ts
```

To check the actual installer, also set `GRIDA_DESKTOP_TEST_ACP_APP` to the
absolute path of the installed `Grida.app`. The check uses its embedded
runtime, adapters and chat preload without modifying the app.

This uses real account quota. It sends synthetic markers in empty temporary
projects, reopens the chats, edits an earlier turn and checks which markers
the agent remembers. It also checks that an explicit fork has a separate
session. The test runs without opening a window. The CLIs may retain their
own session history.

### Adding a chat backend or control

[Workspace events](../docs/wg/ai/agent/events.md#the-seam-under-a-foreign-backend)
are the contract between a running chat and Desktop. Use these boundaries
when adding a feature.

- **Execution.** Each adapter owns the wire protocol, accepted turn,
  persistence and recovery. Report [lifecycle events](src/main/chat-lifecycle.ts)
  from that owner, including confirmed cancellation. Keep a stable session,
  turn and wait identity through view changes. Reopening a view reads state.
  Only a live transition can trigger attention.
- **Desktop Main.** Both launchers bind [navigation](src/main/desktop-chat-navigation.ts)
  for pop-outs, saved chats and references. Both backends call the same
  [notification policy](src/main/agent-notifications-policy.ts) through
  [delivery](src/main/agent-notifications.ts). Supply current ownership,
  visibility, authorization and click routing. Keep previews lazy and
  recheck ownership after asynchronous reads.
- **Presentation.** Put app controls in the [shared composer](../editor/scaffolds/desktop/shared/agent-composer.tsx).
  Each adapter supplies the action or explicitly declines it. Share
  [file intake](../editor/scaffolds/desktop/workbench/use-chat-drops.ts)
  and keep the original draft identity through asynchronous lookups.
  The [preload](scripts/acp-bridge-preload.ts) must supply each service
  admitted for its own window role.
- **Negotiated features.** Add choices to the [shared settings](../editor/lib/agent-chat/acp-contract.ts)
  and map each adapter to its exact [option](src/main/acp-client.ts) or
  `null`. Apply the model first. Revalidate choices and elevated access
  against the live offer before sending. A dropped tool connection leaves
  text chat usable. A missing requested capture must leave the draft unsent.

Typecheck the real launchers. Exercise each changed boundary with one
representative scenario across agents. For lifecycle changes, include
a background turn, a lost view, and a stale or revoked target. Test new
protocol cases at the adapter. Keep the account, directory and frame
checks in Main even when all panes render the same controls.

## Testing

```bash
pnpm --filter @grida/ai-host test
pnpm --dir desktop test
pnpm --dir desktop typecheck
```

Use `@grida/ai-host` tests for retained-service behavior. Use desktop tests for Electron
adapter behavior.

For notification previews and click routing, use the mocked Electron tests.
They capture the notification payload without starting an app or showing banners.

```bash
pnpm --dir desktop exec vitest run src/main/agent-notifications scripts/home/desktop-agents.test.ts
```

Keep `GRIDA_DESKTOP_TEST_ELECTRON` unset for routine checks. When testing a
native integration, select the specific fixture you need. The full browser
host and browser automation tests deliberately focus windows and can switch
macOS Spaces. For hidden fixtures, call `configureHiddenElectron(app)` from
`scripts/hidden-electron.cjs` before `app.whenReady()` and create windows with
`show: false`.

### Chat startup benchmark

```sh
pnpm --dir desktop bench:chat --iterations 5 --json /tmp/grida-chat-timings.json
```

Run on macOS or Linux with a graphical session. The command builds the
production renderer and preload and compiles an optimized native agent for
the current machine. Pass `--resources /path/to/Contents/Resources` to reuse
the native binaries from a compatible Desktop build, or
`--renderer /path/to/renderer` to reuse a compatible Vite output directory.
Both overrides let you reuse build artifacts when repeating measurements.

The benchmark opens the bundled Chat renderer in hidden Electron windows
with an isolated temporary profile, a seeded local conversation, and an
offline provider fixture. Each iteration opens one cold popup and one warm
popup in a fresh Electron process. The cold popup starts the workspace's
native catalog and execution worker after the fixture conversation is
seeded. The warm popup reuses them. The report gives median and p90 timings
by scenario and stage. Use the optional JSON output to keep individual
observations. The first-transcript measurement ends when the saved message
has been rendered into the DOM. It measures the local startup path and
excludes real account and provider setup, custom login-shell startup files,
and OS window presentation. The reported stages can overlap. The raw JSON
includes when each stage finished relative to window creation.

Pass `--view workspace` to open a saved chat in the docked Workbench, or
`--view remembered-workspace` to reopen the Workbench with that chat saved
as the last selection. The second case seeds that selection in the benchmark
preload. Both open a fresh workspace document.

```sh
pnpm --dir desktop bench:chat --view workspace-switch --iterations 20 --json /tmp/grida-chat-switch.json
```

This case alternates between two saved chats through the chat list in an
already-mounted Workbench. Timing starts at selection and records the first
destination message laid out behind the drawer and when the drawer clears it.
The report also shows when the retained page and attached transcript arrive.
Use `--hold-attach` to add a sample that holds the live attachment until the
destination's saved message has rendered. The headless controller suite
checks that the live transcript takes over when attachment resumes.

Pass `--view home-workspace` to time the actual **Open workspace** action on
Home. It verifies that navigation stays in the same document and times the
remembered chat, editable composer, and Quick Start from the click.

To collect timings for a real workspace or Chat popup, quit the development
app, then launch it with a private trace file:

```sh
trace_dir=$(mktemp -d "${TMPDIR:-/tmp}/grida-chat-trace.XXXXXX")
GRIDA_CHAT_STARTUP_TIMING_FILE="$trace_dir/timings.jsonl" pnpm --dir desktop dev
```

Sign in through the app's usual flow. Open one workspace or saved Chat
popup at a time, wait for the transcript, then close the app normally.
The trace contains stage names, timestamps, and durations in milliseconds.
Main records workspace admission, provider preparation, command profile and
login shell, native initialization, and the saved transcript reads.
The observer records the first visible chat message when opening a
workspace from Home or opening a new workspace window or Chat popup.
Fresh documents also record DOM readiness and first contentful paint
when available.

Run the shared browser favicon fixtures in Electron and an installed Chrome
from the repository root. Both use disposable profiles and a loopback server.

```bash
GRIDA_DESKTOP_TEST_ELECTRON=1 pnpm --dir desktop exec vitest run src/main/browser-host.electron.test.ts -t 'favicon pixels'
node desktop/scripts/verify-browser-favicons-chrome.cjs
```

Visible chat link cards can request display metadata for a loopback URL.
Bundled extensions can supply product labels by placing `web-preview.json`
next to their `extension.json` and declaring an exact named HTML meta match.
Desktop reads the page once for every shared lookup. It falls back to ordinary
page metadata when two contributions match. For a custom lookup, add a sibling
`web-preview.ts` that exports a `resolve` function typed as
`NonNullable<WebPreviewProvider["resolve"]>`. Desktop calls a matched resolver
with a bounded same-origin reader and an abort signal.
