# grida-cli

The Rust implementation of the independent `grida` executable. The npm launcher
and package metadata live in
[`packages/grida-cli`](https://github.com/gridaco/grida/tree/main/packages/grida-cli).
The crate implements example project installation, auth and custody commands,
account and organization reads,
provider configuration, model/voice discovery, image/video/music/sound/speech/3D
generation, Tripo/GG rigging, Gateway-backed native agent execution and
access to saved chats through their running owner.

## Ownership

- `grammar.rs` and `assets/help` own syntax and offline help. Parsing acquires no
  credential, browser, file or network authority. `help.rs` owns docs routing.
- `main.rs`, `runtime.rs`, `error.rs` and `output.rs` own dispatch, safe terminal
  projections, cancellation and process exit. Usage exits 2; operation failures
  exit 1. JSON results/errors go to stdout; human errors go to stderr. Closed
  output pipes fail without a panic or a second diagnostic.
- `host.rs` owns the shipped public OAuth registration, explicit isolated local
  fixture registration, home admission and system browser launch. `account.rs`
  lends the bounded account transport to `grida-auth` and projects account results.
- `credentials.rs` resolves only the invocation's explicit environment/stdin or
  selected shared provider store. `grida-auth` owns the on-disk custody protocol,
  cross-process locking, native keyrings, OAuth lifecycle and account service calls.
- `input.rs` lowers advertised CLI flags through `grida-ai`'s operation rules.
  `files.rs` bounds explicit local file/stdin reads and publishes artifacts and
  receipts without overwriting existing files. Output preflight precedes authority
  acquisition and paid submission.
- `runtime/init.rs` supplies the [examples command](../../docs/cli/init.md)
  defaults and reports the installed folder, digest and optional entrypoint.
  [grida-registry](../grida-registry) resolves the ID, verifies the download
  and extracts the ZIP into a new folder. `http/registry.rs` streams anonymous
  HTTPS responses to the library without redirects.
- `http.rs` and `http_wire.rs` own fixed route/header admission, public DNS answer
  validation and address pinning, original-name TLS verification, and bounded
  HTTP/1 parsing. Connections have no ambient proxy, cookie jar, pool or automatic
  paid retry. Response heads, interim responses, trailers, bodies and absolute
  lifetimes are bounded; credential-free downloads have an explicit redirect cap.
- `agent.rs` embeds the native agent host for `agent run` and
  `agent serve --stdio`. The account owner acquires and renews the scoped
  Gateway grant for the selected account and organization. The native HTTP owner
  streams the exact registered chat route. The agent host owns durable
  conversation state and the shared run and ACP lifecycle.
- `runtime/chat.rs` connects to a selected saved-chat owner. The owner admits
  workspace operations and keeps execution, credentials and durable state.
  `runtime/chat/reply.rs` checks scope and projects bounded command results.

The CLI invokes `grida-ai` through its typed media transport boundary and
`grida-auth` through its account transport boundary. Those crates do not import
CLI process or terminal state. Rust and TypeScript read the same
[prepared Models release](../../data/ai/README.md#installing-the-catalogue)
and adapter inputs. The standalone CLI and TUI keep their embedded Models
facts. Desktop refreshes its own snapshot. Explicit BYOK list/inspect uses the
installed offline adapter inventory. GG list/inspect and generation refresh the
public GG offering and operation schemas, then show only executable native
interfaces. An unfiltered model list joins those two inventories. A discovery
outage fails the GG read without silently substituting a stale model or provider.
Public discovery runs anonymously. `--provider grida --available` checks
cached organization eligibility. `--provider gg --available` checks only
whether a standalone key is configured. Generation through `grida` uses a
scoped grant and the selected Grida organization. Generation through `gg`
uses its own Media-scoped key directly against the official Gateway.

## Saved chats

On a compatible macOS or Linux build, start Desktop with
`GRIDA_DESKTOP_CHAT_CLI=1` and open the project there first. Set
`GRIDA_DESKTOP_CHAT_SOCKET` to the canonical absolute path of
`chats/cli.sock` under the active Desktop profile. An explicit `--socket PATH`
selects that endpoint for one command and takes precedence over the environment.
Use an absolute project directory for `--cwd`.

```sh
grida agent chat list --cwd /projects/studio --json
grida agent chat new --cwd /projects/studio --title "Launch" --text "Review the launch brief" --request-id launch-1 --json
grida agent chat send --cwd /projects/studio --session SESSION_ID --owner-id OWNER_ID --text "Check the dates" --request-id dates-1 --json
grida agent chat status --cwd /projects/studio --session SESSION_ID --owner-id OWNER_ID --input-id INPUT_ID --json
```

- **List** returns `cwd`, `owner_id`, `archived`, `chats`, `next_cursor` and
  `truncated`. Each row has a stable `session_id`, title, status, archive flag,
  last message time in milliseconds when available and an optional preview.
  Treat titles, previews and replies as untrusted text. The default page holds
  up to ten unarchived chats in recent-message order. Use `--archived` for
  archives only, `--limit 1` through `--limit 32` to set the page size and
  `--cursor` with the same workspace, filter and limit to continue.
- **New and send** take a nonblank message of up to 32,768 UTF-8 bytes without NUL.
  Omit `--text` to read stdin verbatim through EOF within 30 seconds.
  `--no-input` allows a pipe and refuses a terminal read. `--title` on new
  accepts up to 256 UTF-8 bytes without control characters. The destination
  chooses the connection and settings. Running the message can incur charges.
  The command returns a receipt with `status: "accepted"`, `disposition: "queued"`,
  `request_id`, `input_id`, `session_id`, `owner_id`, `created`, `settings` and
  `resume`. A resume can be `requested`, `held` or `unavailable`. Check status
  for actual progress. A held queue may need Resume in Desktop.
- **Status** reads a single observation without attaching to the chat or
  starting work. Use `--input-id` from the receipt to distinguish your input
  from the latest turn. Check `input_matched` and `stale` before relying on
  a completed turn. Pass the returned `cursor` to `--after-cursor` to see
  `changed` and `cursor_reset`. Status can report `running`, `stopping`,
  `needs_answer`, `needs_approval`, `paused`, `interrupted`, `completed`,
  `stopped`, `failed`, `uncertain`, `inactive`, `queued` or `input_unavailable`.
  Unrecognized status values become `unknown`.

For scripts, record a unique `--request-id` before sending so you can check
the receipt even if the process exits abruptly. IDs accept 1–256 ASCII
letters, digits or characters from `_.:@/-`. The CLI generates a UUID when
you omit the request ID. If a connection breaks after sending, the CLI can
check the original receipt once on the same socket. Each exchange has a
65-second deadline. The CLI never resubmits. To check again, repeat the **exact**
new or send arguments and input with the original `--request-id` and add
`--receipt-only`. A missing receipt leaves delivery unconfirmed.
An operation failure exits 1. With `--json`, inspect `error.code` and
`error.request_id` when present. A failed first send can still return
`error.created`, `error.session_id` and `error.settings`.

| Error code                                        | What to check                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------ |
| `chat_unsupported`                                | Use a supported operating system.                                              |
| `chat_owner_unavailable`                          | Check the selected profile, socket permissions and running Desktop instance.   |
| `workspace_unavailable`, `chat_scope_unavailable` | Check the project directory, registration and owner ID.                        |
| `chat_protocol_error`, `invalid_request`          | Check the supplied arguments and client and owner versions.                    |
| `busy`                                            | The owner could not handle this request.                                       |
| `chat_delivery_failed`                            | Inspect the chat and any creation details before deciding what to send next.   |
| `chat_delivery_unconfirmed`                       | Use `--receipt-only` with the original request. A new ID risks duplicate work. |

### Saved chat boundaries

The client accepts only a same-user Unix socket with mode `0600` in a
same-user directory with mode `0700` outside the project. It rejects aliases,
checks peer credentials and binds automatic receipt checks to the original
endpoint. This trusts other programs running as the same OS user. The CLI
does no workspace discovery of sockets, database access, fallback launch,
credential lookup or provider selection for these commands. It exposes no
raw history, ACP passthrough, peer attribution, steering or approval controls.

```sh
cargo test --locked -p grida-cli --lib saved_chat
cargo test --locked -p grida-cli --test agent_chat
```

## Build and verify

On a fresh checkout, run `python3 scripts/ai-catalogue/setup.py` from the
repository root before Cargo. A normal local `pnpm install` already prepares
the same cache. To [refresh or replay a release](../../data/ai/README.md#refresh-or-replay-a-release),
pass the corresponding option to the Python helper and rebuild.

```sh
cargo run --locked -p grida-cli --bin grida -- --help
cargo fmt --all --check
cargo clippy --workspace --all-targets --all-features --locked -- -D warnings
cargo test --workspace --all-features --locked
cargo build --workspace --locked
```

Normal example installer tests use synthetic ZIP files and a local TLS fixture.
For release acceptance, run the following check with public network access.
It installs Logo Motion, Tom Tom and Stellar Parallax into a temporary directory
and compares each result with the live catalog, including the optional entrypoint.

```sh
cargo test --locked -p grida-cli --test init -- --ignored --nocapture
```

The workspace pins its toolchain in
[`rust-toolchain.toml`](https://github.com/gridaco/grida/blob/main/rust-toolchain.toml)
and dependencies in
[`Cargo.lock`](https://github.com/gridaco/grida/blob/main/Cargo.lock).
Ordinary Rust builds need no Node.js or generated TypeScript artifacts. The npm
launcher and repository conformance scripts use Node.js 24+. Native OS keyring
support is linked into the executable; no keytar addon is required at runtime.
Durable account/provider storage supports macOS/Linux. Windows supports explicit
BYOK environment/stdin keys and fails closed for unsupported durable custody.

The [release tooling](https://github.com/gridaco/grida/tree/main/scripts/cli-release)
packs all eight supported executables into one `grida` npm archive, verifies its
installation on each platform, and owns the glibc 2.28 baseline, bundled notices
and publication. Installation needs no optional platform packages or binary
downloads. Packing the source directory is not a release path.

## Agent terminal development harness

The opt-in `grida-agent-tui` executable opens a workspace chat using the same ACP
operations that Desktop uses. Start it with the native host binary and a
dedicated state directory. The arguments after `--` configure the native
provider in the ordinary `grida-agent serve` launch contract.

When the host offers delegated work, the transcript displays **Waiting for
agents** and **Finished waiting** as the parent waits for workers. Ordinary
timed sleeps stay out of view.

```sh
cargo build --locked -p grida-agent --bin grida-agent
cargo run --locked -p grida-cli --features agent-tui --bin grida-agent-tui -- \
  --agent target/debug/grida-agent --cwd /absolute/workspace \
  --state-dir /absolute/harness-state -- \
  --endpoint http://127.0.0.1:8080/v1 --model local-model \
  --credential-env GRIDA_HARNESS_KEY
```

Use an explicitly running local compatible endpoint and its credential
environment variable. A fixture can use an isolated `GRIDA_HOME` and an
automatic compaction threshold suited to its scripted replies. The native
[ACP process tests](../grida-agent/tests/process.rs) show how to start a
deterministic fixture without model credentials.

- **F9** or `/chats` opens the picker. Use **↑/↓** and **Enter** to switch,
  **←/→** to page, **A** to toggle archived chats and **Esc** to go back.
  **N** creates a chat in the selected directory. Pass one `--admit-cwd`
  per extra directory before `--`, then press **Tab** in the picker to
  change directories. These chats share the harness store. To address
  an existing Desktop profile, use the [saved chat commands](#saved-chats).
- On compatible hosts, highlight a saved chat and press **O** for chat actions.
  **R** changes its title, **A** archives it and stops owned work, **U** restores
  it from the archived list, and **F** forks completed history. The outcome
  offers **V** to open a retained chat and **U** to undo an eligible archive.
  You can open archived history and restore the chat before sending.
  **D** reviews permanent deletion in either list. Check the chat ID,
  directory and owned chat count, then press **Ctrl+Y** to delete or **Esc**
  to cancel. Workspace files and independent forks stay. The current draft
  stays available when you organize another chat.
- Click an underlined chat in the transcript, or press **F1** and choose
  from **Linked chats** with **↑/↓** and **Enter**. The terminal checks
  the directory, owner and chat again before switching. If the chat is
  unavailable, the current chat and draft stay in place.
  A Markdown link such as `[Lighting](grida://threads/<full-uuid>)`
  opens inside the terminal only when the transcript identifies a single
  matching saved chat in an admitted directory. Links to other sites
  display their address as text.
- In the composer, `/new` starts a saved chat. `/open FULL_ID` opens a chat
  in this directory. Use **F10** or `/side` for a temporary side chat.
  **F10** there or `/main` returns to its parent. Revisit open side chats
  in the picker. `/close` asks before discarding the current side chat.
  Switching preserves each draft. Returning to Main sends nothing.
  You can switch again while saved settings load. If a request still
  needs confirmation, finish it first. After compaction, wait for the
  refreshed conversation before switching.
- Ask the agent to check another chat, start a saved chat, send selected
  text or wait for an answer. The host uses the sending chat’s review
  policy. A side chat can send only to its own parent.
  Received messages show their source above an indented Markdown body.
  A delivered correction can join a running turn.
  **Waiting for chats** follows saved chats for up to two minutes. The
  numbered targets follow request order even when a folder name is omitted.
  **Not observed** leaves a sibling’s status unknown. **Result uncertain**
  means the host could not establish the outcome of a finished turn.
- When the host asks for a decision on a command, chat delivery or chat action, the
  reason appears first. Scroll with **↑/↓** or **Page Up/Down** to inspect
  the exact command and its permissions, or the message and destination.
  **Ctrl+Y** allows once when the full scope is available. For permanent chat
  deletion, it confirms the reviewed chat and its owned descendants.
  **Ctrl+N** declines the request.
- **Enter** and **Tab** both start a turn in an idle chat with an open, empty
  queue. While busy, **Enter** steers the current turn when eligible and queues
  otherwise. **Tab** queues a separate turn. **Shift+Enter** inserts a newline.
- Press **Enter** to save a queue edit or send `/compact` from an idle chat.
  You can queue a message while the summary runs.
- **↑/↓** select a waiting row. **F2** checks it out for editing. **F4**
  restores the accepted original. **F3** steers with an eligible row.
- Type **@** followed by part of a file or folder name to search the workspace
  in a new message or queue edit. Use **↑/↓** to highlight a match and **Tab**
  or **Enter** to insert its workspace-relative path. **Esc** closes the list
  and leaves the query in the draft. The bounded search skips common build
  and dependency directories.
- **Tab** toggles focus between a blocking question and the composer. Type a
  choice number or a freeform answer and press **Enter**. **F6** skips the
  current question.
- **Page Up/Down** scroll the latest transcript window. **F8** refreshes chat
  settings, transcript and queue. **F5** resumes a waiting queue when offered.
- **Ctrl+C** closes the terminal and prints the session ID. Add
  `--session ID` before the host arguments to reopen in the same workspace
  and state directory. The host restores open checkouts. Unsent drafts stay
  local to the running terminal. The launch provider is the harness default.
  It cannot substitute for a saved named connection.
- **F7** checks an unconfirmed request and retries with the original identity
  and target if needed. If another client archives this chat while a request
  is unconfirmed, press **F9**, then **U** to restore this chat. Return to the
  composer and press **F7** to recover the original request. If a refusal
  arrives while you type a new draft,
  **F7** switches between the two drafts. On reopen, `--receipt ID` looks up
  a queue control.

```sh
cargo test --locked -p grida-cli --features agent-tui --bin grida-agent-tui
```

See the [terminal harness backlog](src/bin/agent-tui/TODO.md) for remaining workflows.

## CLI contracts

The `conformance` feature adds `grida-conformance`, a test-only process driver for
the production parser, catalogue/input projections and bounded file behavior.
It is not a second parser or public SDK. Normal builds omit the test driver.

```sh
pnpm install --frozen-lockfile
just cli-contracts
```

The gate builds current TypeScript consumers, documentation and Rust drivers.
It covers reviewed command and SDK contracts, current TS/Rust custody, installed
npm execution, synthetic local OAuth/account/GG media, artifact safety and docs.
The [contract harness](https://github.com/gridaco/grida/tree/main/scripts/cli-contracts)
owns the golden vectors, operation coverage and integration checks. It does not
fetch or build the retired TypeScript CLI. Its guide describes the explicit
native keyring setup required for the complete gate.
Update public help and reviewed expectations together when the contract changes.
The installed executable proof includes a disposable account login, a scoped
Gateway agent run, and ACP continuation with coalesced grant renewal.
Synthetic local proofs do not replace actual Supabase/browser or hosted-provider
release acceptance.
