# grida-cli

The Rust implementation of the independent `grida` executable. The npm launcher
and package metadata live in
[`packages/grida-cli`](https://github.com/gridaco/grida/tree/main/packages/grida-cli).
The crate implements auth and custody commands, account and organization reads,
provider configuration, model/voice discovery, image/video/music/sound/speech/3D
generation, Tripo/GG rigging, and Gateway-backed native agent execution.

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

The CLI invokes `grida-ai` through its typed media transport boundary and
`grida-auth` through its account transport boundary. Those crates do not import
CLI process or terminal state. Rust and the continuing TypeScript/web packages
consume shared generated adapter contracts. Explicit BYOK list/inspect uses the
installed offline adapter inventory. GG list/inspect and generation refresh the
public GG offering and operation schemas, then show only executable native
interfaces. An unfiltered model list joins those two inventories. A discovery
outage fails the GG read without silently substituting a stale model or provider.
Public discovery runs anonymously. `--provider grida --available` checks
cached organization eligibility. `--provider gg --available` checks only
whether a standalone key is configured. Generation through `grida` uses a
scoped grant and the selected Grida organization. Generation through `gg`
uses its own Media-scoped key directly against the official Gateway.

## Build and verify

```sh
cargo run --locked -p grida-cli --bin grida -- --help
cargo fmt --all --check
cargo clippy --workspace --all-targets --all-features --locked -- -D warnings
cargo test --workspace --all-features --locked
cargo build --workspace --locked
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

The opt-in `grida-agent-tui` executable opens a single chat using the same ACP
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
  and target if needed. If a refusal arrives while you type a new draft,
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
