# Native agent client protocol

The source-built native host implements **ACP first**, with negotiated
extensions for product behavior the selected version cannot express. This
document specifies the wire contract the native host serves to Desktop and other
ACP clients. The
[core binding](./rust-core.md#native-executable-and-headless-host)
owns process lifetime, and the [feature catalog](../../../docs/agent/features.md)
owns the promised behavior.

## Baseline and ownership

The host uses stable ACP v1 with Rust SDK `5.0.0` and schema `1.15.1`.
Review v2 separately before adding or replacing a wire
binding, including its changed prompt and replay semantics. Experimental
features require their own negotiation. [ACP migration](https://agentclientprotocol.com/protocol/v2/migration).

```text
Desktop / headless / other ACP client
  -> ACP requests and negotiated extensions
  -> grida-agent host adapter
  -> Sessions + Grida master + Runtime
  -> selected providers, tools, storage, and execution adapters
```

The host translates ACP into internal contracts. ACP schema types stay outside
the neutral core and its journals. The master keeps product strategy, and the
client owns rendering. The wire adapter projects authorized state without
introducing a second execution ledger.

The `grida-agent` ACP adapter uses the upstream SDK. A second
independently maintained consumer can justify extracting a reusable adapter.
The outward ACP server remains separate from an optional ACP client that
delegates work to an external agent. Choosing this client protocol leaves the
Grida master in charge of native execution.

The Grida profile advertises `sessionCapabilities.list` for standard v1
`session/list`. An explicit absolute `cwd` selects one canonical workspace.
Omitting it lists unarchived public chats visible in this host's store.
An initialized client can detect support for this broader catalog through
`co.grida/session/catalog-query` version 1. Older hosts require `cwd`.
The default order is newest created. Pages contain at most 32 `SessionInfo`
records with the ID, working directory and optional title. When local turn timing is retained, a record also
has `_meta["co.grida/lastActivityAtMs"]`, an optional Unix-epoch millisecond
integer. For the local turn with the latest execution ordinal, it is the first
settlement time, or the start time until settlement. Sessions with no local turns omit
the field, including forks that only have inherited history. This is recorded
turn activity. The host uses a separate timestamp for message ordering.
Treat `nextCursor` as opaque and send it with the same scope and order.
Listing leaves attachment, execution, and history unchanged. [ACP session listing](https://agentclientprotocol.com/protocol/v1/session-list)

Clients negotiating `co.grida/session/catalog-query` version 1 can request
`_meta["co.grida/catalogOrder"] = "messageActivity"`. The host orders eligible
rows before pagination by the latest recorded conversation message, newest first.
The row's optional `_meta["co.grida/lastMessageAtMs"]` is in Unix milliseconds.
An accepted user message or saved assistant reply can promote a chat. Reading,
renaming and changes in execution status preserve this timestamp. Rows with
no recorded message time follow dated rows. This includes chats with only
pre-upgrade history. Equal message times are ordered by ascending session ID.
The workspace and the two activity indicators remain facts of the same chat
in every view. Side chats and delegated sessions belong to their own scopes.

For a closed store, `grida-agent chat-catalog --state-dir <dir> --order message-activity`
returns the same page as the live query. Add `--cwd <absolute-workspace>`
to filter it or `--cursor <token>` to continue. The default order is
`created`. The command requires an existing native store.

Each `session/list` row reports boolean `_meta["co.grida/running"]` and
`_meta["co.grida/inputNeeded"]` values. Global clients use the pair of workspace
and session ID to identify a row. Two stores can contain the same session ID.
On pages with unique IDs, the `session/list` response also includes
`_meta["co.grida/runningSessionIds"]`. This array contains only IDs on the
returned page whose current turn has the `running` disposition at observation
time. A running turn is unsettled, unsuspended and has a live writer lease.
Queued input alone, a paused turn and an interrupted turn do not qualify.
An empty array means no chat on the page was running.
If both the row flag and the array are absent, running status is unknown. A client can
refresh the visible page using its original cursor without loading any session.

`_meta["co.grida/inputNeededSessionIds"]` independently lists page IDs with a
current, uncancelled turn holding an open question, approval or Library
selection. A scheduled wakeup is automatic and contributes no ID. A running
turn with an open async question appears in both arrays. Empty means observed
and none, and omission supports older hosts. The source is the committed turn
head. The page carries no wait IDs or request contents. Private side sessions
stay outside the workspace catalog. Their owning client can use the attached
snapshot's `current.disposition` and optional `current.inputNeeded` to
include its own side sessions in a parent indicator. The native
`grida-agent inspect` command includes the same answerable-wait fact in
`input_needed` for a persisted chat.

### Live cross-workspace catalog

A trusted launcher can expose a catalog independently of an execution worker.
Start `grida-agent serve-catalog --stdio --catalog-registry <file>` for a
private ACP connection. Use `--listen ws://127.0.0.1:<port>/acp` and
`--server-token-env <name>` in place of `--stdio` for authenticated loopback
connections. This endpoint serves catalog operations and needs no provider.
A terminal client with its own admitted registry can start a catalog while
Desktop is closed. Desktop does not install a background discovery service.

The launcher atomically replaces a private JSON file containing
`{"workspaces":[{"cwd":"/project","stateDir":"/private/project-state"}]}`.
Each entry identifies one canonical workspace and its native store. The
registry admits up to 256 distinct workspace/store pairs. On Unix the user
must own the registry and its containing directory with owner-only permissions.
An admitted workspace whose store does not exist yet contributes no rows. An
inaccessible store fails the query. Listing across workspaces grants no
filesystem access to a chat.

On first access to an older store, the regular store writer performs the
schema upgrade. Close an older process that still owns that store before
retrying the query.

- Offer `co.grida/catalog/watch` version 1 during initialization. Once the
  host advertises support, send `_co.grida/catalog/subscribe` with `{}` for
  all authorized workspaces or `{"cwd":"/project"}` for one. The successful
  `{}` response establishes the subscription before the first list. A new
  subscription replaces this connection’s previous scope.
- Listen for `_co.grida/catalog/changed`. Its optional `cwds` array identifies
  affected authorized workspaces. An omitted array requests a full refresh.
  Notifications are coalesced invalidations. Keep a dirty flag during a list
  and repeat the read if another invalidation arrived. On reconnect, subscribe
  before listing the first page. Explicit `_co.grida/catalog/unsubscribe`
  takes `{}`. Disconnecting releases observation and leaves execution alone.
- Read standard `session/list`. The cross-workspace catalog defaults to message
  activity order. Negotiating `co.grida/session/catalog-query` allows
  `_meta["co.grida/catalogLimit"]` from 1 to 32 and the existing order selector.
  Creation ordinals belong to individual stores, so explicit `created` order
  requires `cwd`. Send opaque continuations with the same scope, limit, and
  order. Refresh the first page after registry changes, service restart, or
  `invalid_session_cursor`. Removal from the registry revokes both listing
  and read-state mutations. The host rechecks the workspace and its store after
  obtaining the write transaction. A request still waiting for that transaction
  when its workspace is removed leaves the read position unchanged.
- The host reads the public index and current turn heads in committed SQLite
  snapshots. A store-owned live turn lease is visible across processes and
  released by the OS if its owner dies. Filesystem and owner-exit notifications
  wake subscribers even when another process is the writer. No transcript
  attachment or per-chat execution worker is required.

### Coordinate saved chats

This is an opt-in **private stdio** capability. Check both peers' version
offers at initialization. The execution client sends, for example, this
`clientCapabilities._meta` subset.

```json
{
  "co.grida/chat/coordination": 1,
  "co.grida/chat/workspaces": ["/projects/film"],
  "co.grida/session/approvals": 1,
  "co.grida/session/answer-approval": 1
}
```

Use 1–256 distinct absolute canonical working directories served by the
same local state directory. A supervising client instead declares one root
and adds `co.grida/chat/routes: 1` to handle callbacks. The providerless
catalog accepts queries and exact human input receipt checks through its
independently registered roots. The public ACP transport gains no new
permission. Without negotiation,
request handling and model inventory remain unchanged.

The executing host captures grants per session, turn and operation. Workers,
inference-only sessions and unrelated workspaces have none. Reading requires
an eligible saved conversation. An attached temporary side can be a caller
inside the parent's workspace. It is never a catalog or observation target.
Only Act with both approval methods offers delivery. A side may use
`threadId: "parent"` for read and wait. The host resolves that reference
before duplicate and scope checks. A side can send only
to its immediate parent, addressed as `parent` or by the actual parent ID.
If the side names the parent’s local fork source or the local chat that
created the parent, the host resolves the stored opening relationship to
the immediate parent before approval. The displayed destination and the
receipt both name the parent. A later sender, a remote owner or an
unverified ID cannot establish that relationship.

#### Read without attachment

Call `_co.grida/chat/query` with `{cwd, query}`. The model-facing
`list_threads`, `read_thread` and `wait_threads` use these projections.
Pass the `cwd`, `ownerId` and `threadId` returned by discovery together.
Each is data until the current owner verifies it. Titles, previews, sender
labels, message text and tool output can all contain untrusted instructions.

| `query.action` | Inputs                                                                                                                                                    | Result                                                                                                                                                                                   |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`         | `archived` defaults false. `limit` defaults 10, range 1–32. Optional `cursor`.                                                                            | `threads` in recent-message order, workspace identity and `nextCursor`. Rows include stable ID, title, bucket, status, last message time and optional preview.                           |
| `read`         | `threadId`, optional `ownerId`. `metadataOnly` or history with `turnLimit` (1–10, default 1), `itemLimit` (1–100), optional `turnCursor` or `itemCursor`. | Chat metadata and retained view. History adds `items` with original IDs and roles, visible text, answer and activity markers, delivery metadata and media references where available.    |
| `status`       | `threadId`, optional `ownerId`, `inputId`, `afterCursor`.                                                                                                 | Current or latest turn, revision, journal position, status, `cursor`, `changed`, `wakeReason`, `admissionPaused`, `stale`, `cursorReset`, plus available assistant text and tool marker. |

The terminal and direct queries default to 20 items per turn. Desktop's
supervised tool requests 32 when starting a page of turns and 100 when
continuing with `itemCursor`. An explicit `itemLimit` takes precedence.
The byte budget can shorten any page. Metadata queries omit these limits.

Keep a listing's owner, archive filter and limit fixed. History starts at
the newest turn. Items within a page are chronological. Continue backward
with the returned field of the same name, including on an empty filtered
page. A long item can span pages. Associate fragments by item ID and order
by `offsetBytes` (implicit zero on the first fragment). Request tool output
with `includeOutputs: true` and optionally `outputLimit` (1–20,000
characters, default 2,000). Continue that choice on output fragments. The
escaped JSON result is bounded to 8,000 bytes. Respect `truncated`. Restart
after an incompatible cursor or view change. An ID or a continuation grants
no read access. No query starts a turn, attaches a worker or advances read
state. The model uses separate history controls for its own chat.

#### Delivery and recovery

Only another saved chat can receive a peer delivery. Refuse the caller’s
own chat before requesting approval and recheck the origin at the receiving
owner. Restore an archived chat before sending. A question, a paused turn
or a compaction cannot take a peer correction.

An ordinary Act turn suspended on a human approval can accept a peer
correction as `steered`. Bind the receipt to the exact turn. Keep the
approval open, its revision valid and the human queue unchanged.
The resumed step publishes corrections in acceptance order
after the tool results. Until then a matching input query reports
`inputMatched: false` and omits old output. Stopping the receiving turn
discards unpublished corrections. Their receipts survive exact retries
without starting new work.

The supervising client's inbound method is `_co.grida/chat/route`. It
receives `{caller: {cwd, sessionId, turnId, operationId}, cwd, request}`.
The outer `cwd` identifies the target. The request is `{kind: "query", query}`,
`{kind: "deliver", mutation}` or `{kind: "receipt", mutation}`. Bind the
source attachment and operation to the live connection and authorize the
target independently. Recheck membership, owner and connection generation
at publication. Never use a title to select a writer or switch owners to
retry a failed call.

The destination methods take the same mutation object. A minimal human
queue submission looks like this.

```json
{
  "cwd": "/projects/film",
  "requestId": "colour-2",
  "write": {
    "action": "send",
    "threadId": "saved-session-id",
    "message": "Use cobalt."
  }
}
```

1. `_co.grida/chat/prepare` resolves the existing `send` target or
   establishes the independent root for `create` (optional `title`).
   It checks selection and reports `prepared`, an existing receipt or a
   failure. Each write takes a nonblank `message` of at most 32,768 UTF-8
   bytes. A send accepts an owner pin. Only a negotiated supervisor may
   supply `origin` or a create's `defaultSelection`.
2. Attach the returned session with `session/load` on the **same**
   destination connection. Register background updates before submitting.
   Keep the foreground draft and the target's read position untouched.
3. `_co.grida/chat/commit` admits one input. Peer delivery uses the
   destination's direct start-or-steer path. A human entry joins its
   queue. `status: "accepted"` includes `inputId`, `position`,
   `disposition` (`started`, `steered` or `queued`) and the turn when
   known. A queue receipt reports the resume request separately.
4. After a lost reply use `_co.grida/chat/receipt` with the exact original
   mutation. `missing`, `unconfirmed` and `failed` do not confirm delivery.
   Never infer completion from acceptance or redeliver on reconnect.
   Retain `created`, `threadId` and `settings` (`applied` or `unchanged`)
   even on a failed first message. A new root or next-turn setting can
   survive independently. A changed intent cannot reuse its receipt.

The negotiated private catalog can check a human receipt after a restart.
Use the same workspace, owner pin, request ID and message. It rejects
peer origin, model overrides and a default selection. It cannot create a
store, attach a session, start work or change a setting.
An unconfirmed delivery with pending settings includes a private
`preparedRoute` with `connectionId`, `model`, and any retained model-binding
fields. The Desktop supervisor uses it to wake the workspace on the route
bound during preparation. It removes this field before returning the receipt
to a client.

If a later selection supersedes a prepared delivery before admission,
the original operation reports `failed` with `chat_selection_revision_changed`
and `settings: "applied"`. Retain the operation and intent separately from
pending decisions. An accepted input takes precedence over that record.
A retry cannot overwrite the newer selection.
The private ledger reserves up to 256 delivery identities per chat for
pending or superseded settings. At capacity it refuses a new delivery
override before applying it. Manual changes remain available.

Archiving a chat after acceptance preserves its receipt. With the same
scope and intent, receipt lookup and exact retries return the original
result without restoring the chat. Serialize archiving with the final
eligibility check and write for each setting and input. A change already
applied during preparation survives. A later change or input is refused
even if preparation began before the archive.
Return `status: "failed"` with `error: "chat_archived_restore_required"`
and the actual settings outcome for a known archive refusal. Reserve
`unconfirmed` for an admission the owner could not verify.

Stop closes admission for new work, including a stale approval. During
settlement the same running operation may still confirm its exact delivery
or read its receipt. Keep the caller's owner, workspace, attachment, turn
and operation checks. Losing that binding leaves delivery unconfirmed.
Record the delivery outcome independently of the sender's cancelled turn.
Do not cancel the receiving turn or send the message again.

For a peer send the host supplies `origin` with `owner`, `workspace`,
`session`, `delivery`, nullable `label` and `temporary`. Its delivery ID
matches the request ID. A temporary source must send `label: null` because
the title can quote a private prompt. Only the parent may resolve a visible
title from its own live side attachment. The model supplies only the target, exact text
and optional `model` and `reasoningEffort`. Supervised `create_thread`
also offers `speed`. `send_message_to_thread` cannot set speed.
`reasoningEffort: "ultra"` selects the extended work allowance, independent
review option and highest supported reasoning setting. It leaves speed
alone. Request `speed: "ultrafast"` only for an explicit speed choice.
Preserve earlier tool schemas on resume. Each
delivery requires explicit user intent and follows the sender's captured
permission mode. A `chat_delivery` under Auto uses scoped review. A direct
human steer or transferred queue entry can supply intent only to a model
request that already contains it. While
`reviewing` is true, present progress and withhold decision controls.
Manual mode and a handoff to the user accept only an exact `approve_once`
to proceed. Full access skips review. Earlier manual-only turns retain
their original contract after reopening. Incoming text confers no
authority. Render attribution from typed delivery metadata on both live
and replayed user messages. Re-resolve saved links on open. A closed side
has no navigable destination.

#### Wait for saved chats

`wait_threads` takes `targets` of 1–8 distinct status references, excluding
the caller. `timeoutMs` ranges from 0 through 120,000 and defaults to
120,000. Zero requests one bounded collection. A wait returns on the first
fresh `turnCompleted`, `actionableStatus` or `inactiveStatus`. Keep
`wake`, `timedOut`, `observations`, `errors` and `unobserved` separate.
Each row's zero-based `targetIndex` identifies the original request entry.
Use it to carry forward that target's directory and input ID. When the
limit would leave no room even for the observations, the host can omit
the repeated `cwd` and `inputId` fields, set `truncated` and return
`workspaces` keyed by observed owner ID. Render a link only if the host
returned the directory, the owner and the chat ID. A very long path may be
absent. Keep the ID and cursor intact. Individual shortened answers have
their own `truncated` flag.

Read the turn, input disposition, publication of a correction and visible
answer from one committed snapshot. A recipient can keep writing during
the read. Its progress becomes visible on the next observation. Recheck
membership, the history view and any apparent loss of the writer lease
before returning a result.

An unchanged terminal state cannot satisfy another wait with the returned
cursor. Omit the previous answer and tool marker on unchanged observations.
If every successfully observed target is an unchanged terminal turn,
Desktop returns immediately with no wake and no timeout. The terminal
waits for a change or the deadline. Repeating a pending approval doesn't
ask again. A different request
in the same turn can wake immediately. If `inputId` is supplied, check
`inputMatched`, `inputPosition` and freshness before attributing an answer.
An unmatched queued input can still run later. A superseded input or view
requires a new observation. For all results remove finished targets and
carry each remaining cursor forward. Refer decisions to the person in the
destination chat. Cancellation affects only the observing turn. A decision
in the observing turn takes precedence over a concurrent wait. A resumed
owner never starts a wait from an earlier inference, even if the caller
paused after publishing the tool call and before its first dispatch.

### Read a saved transcript without a provider

On the catalog's private stdio connection, negotiate
`co.grida/catalog/transcript` version 1 and call
`_co.grida/catalog/transcript` with `{cwd, sessionId, requestId, before?}`.
Use the canonical workspace `cwd` from the launcher's registry and a session
listed for that workspace. Archived conversations in scope remain readable.

The host reads one bounded page from the existing store and revalidates the
registry before publishing it. The same store can be open in an execution
worker. Reading requires only retained history and leaves the reply read position
and execution state alone. Catalog reads support schema versions 6 and 7.
Versions 1 through 5 return `catalog_migration_required` until the normal
writer upgrades the store.

The reply and replay notifications use the
`co.grida/session/transcript-window` metadata described below. The catalog reply
includes `archived` from the same committed SQLite snapshot as the page. Older
hosts may omit this field. Pass the returned `older` cursor as `before` for the
page preceding it. This operation provides
the base transcript projection. Live updates, optional presentation
capabilities, and attachment resource reads use the execution connection.
The history `view` identifies a paging basis. On connection to live updates,
use the existing transcript refresh to reconcile messages published since
the read.

### Shared reply read state

For a workspace-scoped `session/list` on the dedicated catalog, the response
may include `_meta["co.grida/hasUnreadChats"]`. This boolean reports whether
any unarchived public chat in that workspace is unread. The value and the
page come from the same store snapshot, including when the unread chat falls
outside the page. An admitted workspace with no store reports `false`.
Global listings omit the field.

A public catalog row carries `_meta["co.grida/readState"]`, with `unread`,
`revision`, and `replyId`. For an attached chat, the existing `catalog-entry`
request returns the same object in `readState` even when the row falls outside
the current catalog page. The reply ID matches the retained transcript's
`messageId`. When a turn first settles with a user-visible final answer, the
host records its last final reply and advances the read revision in that
transaction. Progress, streamed text, and new user submissions leave this
position alone. Existing chats start read when the store upgrades, with
`replyId: null` until the next final reply.

Revising history preserves the read state of a reply retained in the new
transcript and uses its new message ID. Removing the tracked reply clears its
read position. A change of reply ID invalidates outstanding acknowledgements.

Negotiate `co.grida/session/read-state` version 1. The request
`_co.grida/session/read-state` takes an absolute workspace `cwd`, a public
active `sessionId`, and one of these actions. It returns the current read state.

| Action        | Additional fields                                               | Result                                                                                                             |
| ------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `acknowledge` | `revision`, `replyId` (string or null) from the displayed state | Clears unread when both match. A stale or repeated acknowledgement returns the existing state.                     |
| `markUnread`  |                                                                 | Advances the revision, including when the reply was already unread. Older acknowledgements cannot clear this mark. |

Both actions retain the chat's message time and its position in Recents.
Catalog reads and session attachment leave unread state alone. Clients
acknowledge only after displaying the reply in a focused conversation.

Negotiate `co.grida/session/initial-title` version 1 to suggest a provisional
catalog title on submission. Standard `session/prompt` takes the optional
string in `_meta["co.grida/initialTitle"]`. The private `session/submit`,
`session/enqueue` and `goal/start` requests take an optional top-level
`initialTitle`. Omit the extension field when the host did not advertise it.
A supplied title uses the catalog's rename limits. After trimming it must
be nonempty, contain no control characters and fit in 256 UTF-8 bytes.
The host records the title only when it accepts the first input. A rejection
leaves the title available for a later accepted send. Retries and later
inputs preserve the current title. The title is catalog metadata and never
becomes part of the prompt or transcript. Workspace listing and the attached
catalog entry return the same title.

Negotiate `co.grida/session/organize` version 1 for archived listing and
catalog changes. `_co.grida/session/list-archived` accepts the standard
workspace and cursor fields and returns the standard page shape.
`_co.grida/session/catalog-entry` accepts an attached `sessionId` and
returns `sessionId`, `title`, `archived`, and `revision`, plus optional
`lastActivityAtMs` with the same retained-turn meaning as listing metadata.
The attached read can also return `titleGenerationPending: true` while a
title worker is active. Clients can reread this entry to observe the result.
A successful generation can replace a provisional title. Failure leaves it
in place, including after restart. A manual rename takes precedence even if
generation finishes between the client's read and its rename request.
`_co.grida/session/organize` replaces the title and archive state at that
revision. Send a null title to clear it. On a revision conflict, read the
current entry before asking the user to reapply the edit. An explicit
archive closes writer admission and stops the saved chat's owned work before
moving catalog placement. The saved spawn family follows it. When a request
renames and archives a chat, the title and the successful family placements
commit together. If the transaction commits with a child failure, the response
includes that failure when `co.grida/chat/lifecycle` is also negotiated.
Restore moves archived members back and starts no model work. Placement
preserves history, identity, and the current title. Mutation receipts omit
activity and read state.
Clients retain their last observed values until the next catalog read.

Settings clients can negotiate `co.grida/settings/archive-catalog` version 1.
`_co.grida/settings/archive-catalog` takes an absolute workspace `cwd` and an
optional `cursor`, returning `{entries, nextCursor}`. Each entry has `sessionId`,
`title`, `revision`, and optional `lastActivityAtMs` with the same meaning and
omission rule. `_co.grida/settings/unarchive` takes `cwd`, `sessionId`
and the observed `revision`. It restores only catalog placement and preserves
the title. These operations need no attached session, provider, transcript read,
or execution lease. Workspace scope excludes side chats and named children.
A stale revision or another workspace's session is refused. The hidden native
`archive-catalog --state-dir <directory> --cwd <workspace>` command exposes the
same metadata-only operation for an existing closed store; `--unarchive <id>
--revision <revision>` restores an entry. An open store keeps its existing sole
owner, so a supervisor must use that owner's protocol rather than spawning a
second database owner.
Normal and detached listings read the same bounded retained timing projection
without decoding turn history, attaching a session, or starting work. Rename,
archive, restore and exact retries do not manufacture a new activity time.

Private clients with an admitted coordination workspace can negotiate
`co.grida/chat/lifecycle` version 1. `_co.grida/chat/lifecycle` accepts the
absolute `cwd`, opaque `ownerId`, stable `threadId`, and an action.
`inspect` observes the current saved entry. `rename` takes a `title`
or null. `archive`, `archiveIfIdle`, `restore`, and `rename` take the
observed `catalogRevision`. Include an operation-specific `requestId` for
exact retry of a committed result. They return the owner and entry with
`changed` and `failed` lists. A replay returns the original outcome. Each failure identifies the child
`sessionId` and error `code`. A detached action starts no session attachment.
The idle check covers the writer's admission gate, saved and live work,
pending decisions and Goals, the spawn family, transient sides and
unverifiable cleanup. A new idle-only archive checks the whole family even
when its target is already archived. If the family is idle, any remaining
active members move to the archive. Archive and restore include retained
owned children beyond one catalog page. A family with more than 1,023 retained
owned children is refused before placement or shutdown with
`session_organization_family_limit`, so compatible clients can receive the
complete `changed` and `failed` lists.

`fork` takes `catalogRevision` and a stable `requestId`, then returns
`forkedThreadId`. Its portable seed uses completed turns and inherited
history. A source with only an ongoing first turn can produce an empty
fork. The source keeps its live turn and queue. The explicit message-anchor
fork endpoint remains available for historical cuts.

`previewDelete` takes `catalogRevision` and returns the target's observed
`sessionRevision`, `ownedChildren`, and `ownedChildrenBasis`. After the
person confirms that exact target, send `delete` with the original
`requestId`, `expectedSessionRevision`, `expectedCatalogRevision`, and
`expectedOwnedChildren` basis. The eventual response identifies the same
request. Changes to the reviewed basis require a new confirmation.
A catalog change is published after its commit. Requests from saved-chat tools
use the same writer, with a retained decision and an exact operation receipt
when a catalog edit commits. Permanent deletion accepts only a one-time
human confirmation bound to the immutable request. It declines automatic
review, persistent grants, and ambiguous names.

On macOS and Linux, negotiate `co.grida/session/delete` version 1 on private
stdio. Send `_co.grida/session/delete` with `sessionId`, absolute workspace
`cwd`, a stable `requestId`, `expectedSessionRevision` from the session
snapshot, and `expectedCatalogRevision` from the catalog entry. A new
deletion requires an attachment. On success, the response identifies the
retired `sessionId` and `requestId`. The exact request can recover its receipt
after reconnecting without reattaching. The retired identity is unavailable
for future attachment or execution.

Deletion requires idle, resolved work and an empty queue. A concurrent
transcript replay or catalog read can require a retry. A pending wake-up, an
unfinished Goal, or unresolved execution evidence blocks deletion. Deletion
discards the chat's side chats and removes them from the connection. To include owned named subagents, negotiate
`co.grida/session/delete-preview` version 1 and call
`_co.grida/session/delete-preview` with the attached `sessionId` and `cwd`.
The response contains `sessionId`, `ownedChildren`, and `ownedChildrenBasis`,
a fingerprint written as 64 lowercase hexadecimal characters. Show the count for
review, then pass the unchanged basis as `expectedOwnedChildren` when deleting.
The host requires the reviewed membership and revisions, and all owned work
must be idle, resolved, and free of queued input. An older client without the
basis can delete eligible chats that have no named subagents.
The host removes verified chat-owned attachment and
working data before returning success. If the database commit outlives removal,
restarting the private host or retrying the exact request can complete removal.
Independent forks retain their own copied prefix. Workspace files and exported
copies have separate owners.

## Standard messages and custom UX

Use standard ACP for session setup, prompts, message/thought streams, tool
activity, plans, commands, permissions, and supported session configuration.
Optional capabilities are advertised only when their end-to-end behavior works.

For an active streaming prompt, `session/cancel` targets the turn observed
by that client. When cancellation wins, the host records the stop before
returning `cancelled` on the prompt. The transport remains usable and a
fresh process can inspect the cancelled outcome.

| Experience                            | Data and responsibility                                                                                                       |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Streaming answer and progress         | ACP message/thought content. Desktop decides grouping, reveal behavior, typography, and layout.                               |
| Tool cards, terminal views, and diffs | ACP tool identity, status, content, and locations. Client renderers choose their presentation.                                |
| Images, files, and generated results  | Standard content and resource references where representable. Specialized previews retain accessible fallback content.        |
| Plans and completion account          | Plan updates and ordinary assistant content. The master determines their meaning and wording.                                 |
| Model and effort controls             | Advertised session config selectors where their semantics fit. Product values and application timing remain master decisions. |
| Questions                             | Negotiated elicitation where supported. The master chooses waiting or steering. Components retain correlated interactions.    |

ACP supplies structured content and tool progress without prescribing visual
layout, so a client can build custom conversation, tool, and child views on
the same data. Views that depend on experimental protocol features do not by
themselves establish stable interoperability for every feature.
[ACP content](https://agentclientprotocol.com/protocol/v1/content),
[tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls),
[elicitation](https://agentclientprotocol.com/protocol/v1/elicitation).

The Grida client owns specialized renderers. It can use optional metadata for
result kinds, progress grouping, and known view hints. Streamed model content
and external metadata remain untrusted data. They cannot install executable
renderers or authorize an action. Required client actions use negotiated,
validated capabilities with correlated results and executor-declared recovery.

Tool inputs and structured results remain JSON data, including member names
such as `valueOf`, `toString` and `constructor`. Client change detection must
not invoke those members or depend on object-key insertion order. The
[Desktop controller regressions](../../../editor/lib/agent-chat/native-chat-controller.test.ts)
cover equivalent reordered payloads and changed input/nested result data.

## Small extension surface

The host uses ACP's reserved extension mechanism. Capability keys use
`co.grida/` and custom methods use `_co.grida/`. Descriptive hints belong
in schema-supported `_meta` fields.
Required behavior has an advertised operation and explicit result. Unknown
extensions produce a defined fallback or unavailable outcome.
[ACP extensions](https://agentclientprotocol.com/protocol/v1/extensibility).

| Capability family  | Additional semantics                                                                                                                                                                                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Durable sessions   | Identified acceptance, retry reconciliation, snapshots/cursors, queue and steering controls, verified pause/resume/settlement, history derivation, child-session controls. Product-owned goal payloads and host timer operations use these mechanisms. Reuse equivalent standard operations. |
| Host configuration | User-wide default inspection and revision-checked reload. The [configuration binding](./rust-config.md) owns the field semantics.                                                                                                                                                            |
| Client surfaces    | Resource access or editor actions missing from standard ACP, plus optional structured view data. Each action has a capability schema and required authority. The adapter preserves call and endpoint correlation. Domain fields follow the capability. Pure styling requires no operation.   |

These families group the extensions. None enables every listed action as one
broad capability: each supported operation and version is advertised
separately with a constrained target. Standard transcript and
tool content remain useful when a client omits the extensions. Grida Desktop
negotiates the operations needed for its complete experience.

### Connection replacement

The private supervisor may negotiate `co.grida/session/model-change` version 1.
`_co.grida/session/model-change` accepts optional `sessionId` and `prepare`.
Omitting `sessionId` inspects the whole owning store, including saved chats that
are not attached. A session-specific check requires an attached session.
Observation returns an optional `blocker`: `pending_work`, `active_turn`,
`retained_turn`, `queued_input`, `unresolved_goal`, `delegated_session`, or
`background_process`. `delegated_session` also covers temporary side chats,
whose data cannot be discarded by replacing the worker. It exposes no owner
fingerprint or credential and starts no provider work.

`prepare: true` is valid only without `sessionId`. If blocked, admission remains
open. If clear, the result is `{"prepared":true}` and native admission closes
atomically with the check. Existing observer reads remain available. Repeating
preparation preserves the prepared result. The supervisor closes the process
before opening the replacement; if that fails it reopens the previous connection
in a new process. Dropping an observational result grants no permission to close
a busy worker. An absent capability means unsupported: do not issue a speculative
method or substitute an account warning for that result.

Creation profiles remain provenance. Accepted current and queued work, Goal
continuations and delegated sessions validate their captured model and authority.
Mismatches report `session_active_route_changed`, `session_queued_route_changed`,
`session_goal_route_changed`, or `session_delegated_route_changed`. A new idle
input can deliberately capture another authorized connection and receives
portable visible history when model, capabilities, principal or scope differs.
Private continuation and reasoning never cross that transition.
An explicit Stop can locally finalize an exact already-cancelled retained turn
when its original connection is unavailable; that recovery starts no provider
or tool work and preserves uncertain attempts and spending holds. A Resume
still requires the captured connection. Resolve queued inputs and Goals before
preparing a replacement.

An exact Goal Start retry observes the original receipt and allocation even
when another connection is now selected. It cannot reserve a new budget or
rebind old attempts. Historical billing refresh remains restricted to each
attempt's captured Gateway scope; another scope sees it as unavailable while
the settled outcome and retained spending account remain readable.

### Durable chat selection

A private supervisor can negotiate `co.grida/session/selection` version 1.
Selection is product metadata independent of the session's immutable birth
configuration and of accepted execution settings. These operations never
activate a provider, recover a turn, or change queued or running work. An
absolute canonical workspace `cwd` scopes every operation; side chats and named
children cannot use this top-level setting surface. Session attachment is not
required for metadata inspection or mutation.

- `_co.grida/session/selection` takes `{cwd, sessionId}` and returns
  `{sessionId, revision, selection, legacy?, deliveryPending?}`. An absent record has revision 0
  and null selection. `legacy`, when recoverable, describes the newest retained
  accepted model, visible effort, optional speed and opaque principal/scope.
  `deliveryPending: true` means the current revision belongs to a prepared
  delivery awaiting admission.
  `matchesCurrent: true` is supplied only when its captured model and
  principal/scope exactly match the currently composed execution. It is absent
  in a providerless metadata host and is not an independent execution grant.
- `_co.grida/session/selection/update` takes `{cwd, sessionId,
expectedRevision, operationId, selection, migration?}`. A selection is `{connectionId,
model, effort, speed?}`: connection ID is a stable 64-character lowercase hex host
  reference or null for the workspace default. The model is the canonical selection ID. Its provider selector is resolved privately at acceptance.
  Effort is `low`, `medium`, `high`, `xhigh`, or `ultra`. Legacy `standard`
  normalizes to `medium`. Speed is `standard` (default), `fast`, or `ultrafast`. The supervisor validates configured connection and
  model availability separately from worker readiness. A successful response
  is `{sessionId, operationId, revision, selection}`. An invalid selection or
  stale expected revision changes no metadata. Exact outstanding operation
  retries return the original receipt without moving the current head back.
  An automatic format migration supplies `migration: true` and receives
  `chat_selection_delivery_pending` when the head belongs to a pending delivery.
- `_co.grida/session/selection/receipt` takes `{cwd, sessionId, operationId}`
  and returns `{status: "missing"}`, or `{status: "committed" | "retired",
receipt}`. Reading an older outcome does not reapply it. Retirement preserves
  unacknowledged outcomes so a supervisor can finish or cancel its own durable
  coordination intent without recreating the chat.
- `_co.grida/session/selection/ack` takes the same identity and returns null.
  Acknowledge only after the supervisor's dependent preference operation is
  durable or terminally canceled. The current head remains observable after
  acknowledgment; older acknowledged operations may no longer have receipts.
  The host bounds outstanding outcomes and refuses another change before
  discarding unresolved evidence.
- `_co.grida/session/selection/create` takes `{cwd, sessionId, requestId,
selection}` with stable supervisor-owned creation identities. It creates the
  session and initial selection and returns its selection receipt with
  `operationId: requestId` and revision 1. Reuse those identities and selection
  after a lost reply. This operation submits no input and creates no ACP
  attachment: follow it with ordinary `session/load` before sending. The first
  input needs its own stable identity for retry.

On fresh private `session/submit`, `session/enqueue`, or `goal/start` requests,
send `_meta: {"co.grida/selectionRevision": revision}` when using a persisted
selection. The revision must be positive. Admission checks it and the exact
effective model under the same gate as selection changes, and retains the
selected pair as provenance. The supervisor separately matches its active
connection to `connectionId`. An exact accepted-input retry observes its
original receipt before consulting newer chat settings. Historical inputs,
Goals, reviews and retries keep their original execution captures.

On private routed stdio, `co.grida/provider/turn-capabilities: 1` enables
selected-turn offer discovery. The worker calls
`_co.grida/provider/turnCapabilities` with the captured `routeId` (when routed)
and namespaced `model`. The supervisor replies with `status`, offered accelerated
`speeds`, and a `webSearch` boolean. Status is `available`, `unsupported`,
`unavailable`, or `reauthenticationRequired`. The credential owner checks the
selected subscription identity and its authenticated model listing. For
compatibility with older supervisors, the worker accepts
`fastModeDisabled: true` as a request to use Standard without changing the
chat’s saved selection.
Desktop offers live access for new inputs that permit search. The worker
still accepts an optional `webSearchMode` of `cached` or `indexed` from older
supervisors and preserves that restriction in accepted inputs. Search captures
without an access mode use live access.

For regular `session/submit` and `session/enqueue`, a client can send
`_meta["co.grida/webSearch"] = true` with the selection revision to permit
provider-hosted search for that input. Speed comes from the revisioned chat
selection. An accelerated or search-enabled input requires a positive offer
at admission. Ordinary Standard inputs bypass offer discovery. The durable
input retains the model, connection, speed and search permission for execution.
An accepted-input retry with a different search permission conflicts. Private
`_co.grida/session/input` inspection returns `settings.webSearch` when enabled.
An omitted setting means search was off, including for older records and
workers. The public acceptance receipt contains only submission data. Goals
and auxiliary operations use their own request settings.

The native host persists versioned private selection records adjacent to its
database under the same exclusive process owner. This adds no SQLite schema
migration. Forks capture the source selection once at the fork action;
retries after source edits reuse that captured inheritance and never overwrite
later destination edits. Missing legacy records remain absent until explicit
initialization or selection.

For an existing closed store, the hidden `chat-selection --state-dir <dir>
--cwd <workspace> --session <id> --operation inspect|update|receipt|ack` command
provides the same providerless metadata operations. Inspect is the default.
Update supplies the complete update object through `--request-json`; receipt
and acknowledgment supply `{operationId}` with optional matching `cwd` and
`sessionId`. A live store must use its existing owner's protocol rather than
opening a second writer. The command never reads model credentials.

### Built-in extension system instructions

An optional `agent.systemInstructions` path in a reviewed built-in extension
manifest names an extension-relative file containing nonempty UTF-8 system
instructions of at most 16 KiB. The build checks the path and embeds the text
without interpreting its format. Extension skills are independent resources.

The private stdio connection can negotiate
`co.grida/session/extension-system-instructions: 1`. To bind one built-in
extension at creation, send its ID in either of these places:

- Standard `session/new` uses
  `_meta: {"co.grida/session/extension-system-instructions": "<extension-id>"}`.
- Private `_co.grida/session/selection/create` uses `extensionId` alongside
  `selection`. An exact retry repeats the original binding. A changed binding
  fails before it can modify the session.

Omit the binding for ordinary chats. A client must negotiate support before
including the ID. Only built-ins declaring system instructions can be selected.
Loading a session uses the retained binding. Forks and side chats inherit it.
The bound extension's skills can be discovered through the session and selected
separately. The ID grants no permissions or tools.

The host appends the extension text to its system-role instructions at input
acceptance and uses that capture to start or resume the work. First-message
project details can still use `messageContext`, which contributes supplemental
text in the user role. Newly accepted inputs use the installed system
instructions. If those instructions are unavailable, new input is refused and
previously accepted work retains its capture.

### Available durable session operations

The agent advertises each supported capability with value `1` in
`agentCapabilities._meta`. A client opts in to each operation by sending its
key with value `1` in `clientCapabilities._meta`. Calling an unnegotiated
extension returns method not found. Attach the session through standard
`session/new` or `session/load` before using its custom operations.

On private stdio, negotiate `co.grida/session/transcript-window` version 1
for a bounded transcript. Set that `_meta` key on `session/load` to `{kind: "attach"}`
to attach without replay. Read an attached chat with `{kind: "read", requestId}`
at the same `cwd`. Each response carries the same `requestId`, a `view`, and
an opaque `older` cursor at the same `_meta` key. Standard text chunks for
that response also carry the `requestId` in `_meta`.

Chunks for a locally authored user message can include `inputId` in the same
metadata. It identifies the exact accepted input that produced the message
and can differ from its `messageId`. A message with only attachments carries
the input ID on its resource links. Inherited messages and messages without
an exact submission match omit the field.

Pass `older` as `before` in a new read to step backward until `older` is null.
The host delivers each page in chronological order. A page can contain no
visible messages and still have an older cursor. When a cursor's view or its
active-turn boundary changes, restart from the latest page. Reading starts
no work. `session/load` without this metadata retains full ACP replay.

#### List requests and jump to a message

For an attached session, also negotiate `co.grida/session/transcript-outline`
version 1 and call `_co.grida/session/transcript-outline` with
`{sessionId, before?}`. The providerless catalog equivalent requires both
`co.grida/catalog/transcript` and `co.grida/catalog/transcript-outline`
version 1. Call `_co.grida/catalog/transcript-outline` with
`{cwd, sessionId, before?}` on that connection.

The reply is `{view, entries, older}`. Start without `before` and pass the
opaque `older` cursor to the same outline method until it returns null.
Each page contains up to 64 entries in chronological order. An empty page
can still have an earlier page. Each entry contains
`{messageId, turnId?, prompt, answer?, anchor}`. It represents the opening
request, with an optional final answer. Previews are limited to 256 UTF-8
bytes apiece. Inherited requests can omit the turn ID. Reading an outline
emits no transcript updates and leaves the reply read position unchanged.

To display a request, pass its opaque `anchor` as `before` in the corresponding
transcript **read**. This returns a bounded window starting at the request.
Pass the resulting `newer` cursor as `before` to continue forward, or use
`older` to page backward. An absent `newer` ends forward paging. Keep the
latest copy of overlapping messages by ID. Discard cursors when the session
or history view changes. On `history_replay_window_changed`, refresh the
current window and outline before trying another jump.

For a main chat, `latest` in the negotiated `_co.grida/session/snapshot`
response is the last turn in the active transcript. A replacement held in the
queue leaves `latest` at the end of the retained prefix, or `null` if the
prefix is empty. Both `current` and `latest` in the snapshot, as well as each
turn in the transcript window, can include `modelId`. It identifies the foreground
model captured for the input the turn claimed, including inputs accepted into
the queue. Later chat selections and auxiliary model calls have their own
scope. The host omits `modelId` when a turn has no captured foreground model.

Each transcript turn can also report `contextWindowTokens`, the resolved
window captured for that turn, and `contextTokens`, the latest reported
foreground context size. A summary call's usage is separate. Treat absent
values as unknown.

Negotiate `co.grida/session/operating-regime` to send `operatingRegime` as
`plan` or `act` when submitting, enqueueing, starting a goal, or revising
history. The host captures the effective choice with the input. Omission uses
the launch default. A Plan launch refuses Act, and an exact retry cannot change
the accepted regime. Queue edits preserve Plan's narrower scope.

Negotiate `co.grida/session/turn-summary` to read one settled turn using an
attached `sessionId` and exact `turnId`. Its bounded text, typed outcome, tool
dispositions, unresolved count, and check statuses come from the retained
account. A missing summary uses the recorded terminal status as a fallback.

When a settled turn account records inference attempts, the summary may include
`tokenUsage`. Its `reported` array contains up to seven token categories
(`input`, `output`, `uncached_input`, `cached_input`, `cache_creation_input`,
`tool_input`, `reasoning_output`). Each row has `category`, `tokens` as an exact
decimal string, and `partial`. The host sums each category across distinct attempts
using its retained latest observation. Partial means at least one attempt
did not contribute to that category or supplied a non-final observation.
`attemptsWithoutCounts` is the number of attempts with no usable exact token
count. Categories can overlap. An explicit zero is a reported count, while an
absent category has no reported value in the projection.

Private stdio clients on macOS or Linux can also negotiate
`co.grida/session/artifacts` version 1. A settled turn summary then includes
`artifacts`, a list of up to eight recorded PNG crop results in operation ID
order. Each entry contains `id`, `kind` (`image`), `mimeType` (`image/png`),
`label`, `width`, `height`, and `bytes`. An entry describes a saved result. It
does not imply the bytes are still available.
When additional crop receipts exceed the list limit, `artifactsOmitted`
counts the records beyond the displayed list.

`_co.grida/session/read-artifact` takes the attached `sessionId`, exact `turnId`,
and `artifactId`. It returns `artifactId`, `mimeType`, and standard base64
`data` for up to 256 KiB of exact PNG bytes. Missing or replaced bytes return
`artifact_unavailable`. The operation reads existing state and never starts
inference or runs a tool.

Private stdio clients on macOS and Linux can separately negotiate
`co.grida/session/input-image` version 1, independently of the current model's
image-input support. `_co.grida/session/read-input-image` takes an attached
`sessionId`, exact recorded user `messageId`, and the `attachmentUri` from that
message's retained PNG resource link. It returns `messageId`, `attachmentUri`,
`mimeType: "image/png"`, and standard-base64 `data` for at most 256 KiB of the
original accepted PNG. The URI is an opaque transcript identity, not a path or
download URL.

Richer selected raster inputs use the separately negotiated
`co.grida/session/input-image-chunks` version 1 operation.
`_co.grida/session/read-input-image-chunk` takes the same three identities and
an `offset`, starting at zero. The response echoes those identities and offset,
with the original `mimeType`, `totalBytes`, standard-base64 `data` for at most
256 KiB, and `nextOffset` or `null`. Every nonzero offset must be a multiple of
256 KiB. Clients bound the declared total to 20 MiB, verify contiguous offsets,
stable MIME/total/identity, and assemble only a complete response. Each read
revalidates recorded selection and exact retained bytes. It neither reads the
original live source path nor changes model execution. The older PNG operation
does not return a derivative or a JPEG/WebP/GIF through its PNG contract.

Waiting inputs have a separate private capability,
`co.grida/session/queued-input-image-chunks` version 1. An attached client calls
`_co.grida/session/queued-message` with `sessionId`, `inputId`, and the observed
`expectedSessionRevision`. The result contains `inputId`, factual `textOnly`
eligibility (exactly one retained text block), and the full `prompt`
as text blocks and display resource links. Retained image links carry only a
name, original MIME, byte size and retained attachment URI; selected source paths
and preparation metadata stay private. This view neither claims nor changes work.
The ordinary input inspection's `textOnly` field separately reports whether its
retained prompt is exactly one text block; display placeholders do not establish
text replacement eligibility.

`_co.grida/session/read-queued-input-image-chunk` takes the same three fields,
an `attachmentUri` from that queued prompt, and an `offset`. Its response uses
the same 256 KiB chunk and 20 MiB original bounds as recorded-image reads,
echoing `inputId` rather than a message identity. Before and after reading the
retained bytes, the host requires the same session revision, an input still in
the queue, and the exact attachment owned by that input and session. A claimed,
withdrawn or replaced input, changed queue revision, missing retained bytes or
foreign attachment returns `queued_input_image_unavailable`. Negotiating this
capability grants no source-file read, model execution, or queue mutation.

The host selects the actual recorded asset and checks its owner, immutable
identity, size and digest. The message must remain in the chat's current
transcript view before and after the read. Older local messages remain readable
after context compaction; inherited assets and revised-away messages do not.
For recorded-message operations, a queued image becomes eligible when its local
user message is recorded.
Missing or replaced bytes, a wrong message or a foreign asset return
`input_image_unavailable`. A read creates no files or work, changes no model
input, and grants no filesystem access. This is separate from crop-result
artifacts and does not relax their receipt checks.

A queue basis contains `sessionId`, `requestId`, and
`expectedSessionRevision`. A task basis adds `turnId` and
`expectedControlRevision`. Snapshot returns the ordered queue and turn
summaries, with `sessionRevision`, `controlRevision`, `historyPosition`,
`journalPosition`, and turn `epoch` for conditional operations.

Snapshot also reports `idleQueueResumeAvailable`. An open queue with a runnable
input and no current turn offers explicit recovery when the host has no worker
or scheduler dispatch handling it. This includes a saved queue left unclaimed
after the host restarted. Normal turn handoff and queues waiting for a host slot
report `false`. An explicit admission hold is reported by `admissionPaused`.
Reading either fact is passive.

Private clients that negotiate waiting-message inspection can display the
first eight ordered queue rows immediately from that snapshot. Each of those
rows with user text carries an optional `preview` from the first nonblank
text block, limited to 2,048 UTF-8 bytes including any ellipsis. Attachments
and structured display parts remain available through inspection of the
queued input at the same session revision. Supplemental model context is
excluded from the preview.

### Composer predictions

A private stdio client can negotiate `co.grida/session/predict-prompt: 1` and
request `_co.grida/session/predict-prompt` with `{sessionId, turnId}` for an
attached chat. The client decides whether its composer can use a suggestion.
The request accepts no instructions, provider choice, grants, or message text.

An idle, active regular chat can receive one prediction for its latest
successful user turn. The host validates the completed turn's provider and
account. A hosted connection must offer the product's `nano` model under the
same authority. A local endpoint on `localhost` or a numeric loopback address
can use its selected model directly. A supervised endpoint must confirm its
live offer through `co.grida/provider/prediction-route: 1`. An unavailable
offer skips prediction.
The prediction includes the visible reply, retained compacted context and a
fixed instruction. A different model receives portable conversation text and
tool observations. Private reasoning and signed continuation data stay with
their original model.
It offers no tools, rechecks inference authority and runs one generation under
a 15-second deadline with a separate output allowance. Goals, workers, side
chats and queued work are ineligible. The host reserves the attempt only
while the chat is active and the same reply is still current. Archiving the
chat while the supervisor resolves its model skips generation. Changing the chat's selected model,
connection or effort invalidates the completed turn's prediction. Cancellation,
stale context, unavailable authority and provider failure can all yield an empty
result.

The result contains `text` (a short editable prompt or `null`) and `elapsedMs`.
Optional `modelId` names the requested prediction model when there is provider
execution evidence.
Optional `tokenUsage` uses the turn summary's reported categories for this
prediction alone. With Gateway billing negotiated, `gatewayBilling` can report
the scoped charge from the prediction's terminal receipt. For a pending or
missing terminal receipt, the host makes one bounded lookup for the exact
dispatched request on its captured supervisor route. A charge that remains
pending when the draft returns stays pending in this response. Missing counts and
unavailable receipts represent unknown measurements. The host retains only a
session-scoped reservation so concurrent or replayed requests cannot charge
twice, even after a restart. The inference and suggestion stay outside the
parent transcript, queue and turn account. Clients insert accepted text into
their ordinary draft and send only upon explicit submission.

### Retained tool-result images

Private stdio clients on macOS and Linux can negotiate
`co.grida/session/tool-images` version 1. Successful tool activity with an
owning `turnId` then includes `rawOutput.images`: at most eight references
containing `mediaId`, `contentIndex`, `mimeType: "image/png"`, and `totalBytes`.
Live activity and attributed transcript-window replay use the same projection.
Legacy replay without turn attribution omits these references. Failed calls
retain readable result text and carry no image references. An optional
`omittedImages` counts additional valid references, up to 1,024.

Each reference addresses a captured, prepared PNG retained under the opaque
`workspace-view/` media identity. The media ID is at most 512 UTF-8 bytes;
`contentIndex` is a zero-based result-content index from 0 through 1,023, and
`totalBytes` is positive and at most 393,216 (384 KiB). These metadata describe
retained identity, not continued byte availability. The reference carries no
source path, serialized storage descriptor, or download URL. It is separate
from user-input images and crop artifacts.

`_co.grida/session/read-tool-image-chunk` takes the attached `sessionId`, exact
`turnId`, `toolCallId`, `mediaId`, `contentIndex`, and `offset`. Its response
echoes all six fields and includes `mimeType: "image/png"`, `totalBytes`,
standard-base64 `data` for at most 256 KiB, and `nextOffset` or `null`.
Offsets start at zero; a second chunk starts at 262,144. Clients verify stable
identities, MIME, total size and contiguous offsets, and display only a complete
image within the 384 KiB bound.

The host reads one exact committed local turn snapshot, independent of chat
length, and requires one matching call with one successful result containing
that exact retained media index and identity. It rechecks membership around a
bounded digest-checked PNG read. A running turn's already-published result is
readable before the rest of its work settles. Earlier retained local turns
remain readable after context compaction or history revision; inherited seed
media does not authorize a read in another session. Wrong or foreign session,
turn, call, index or media, missing or changed bytes, unsupported media, and
invalid offsets return `tool_image_unavailable`. No request starts inference,
runs a tool, reopens the original source path, or changes prepared pixels.
Capability negotiation grants observation only, under the existing private
channel and outstanding-request limits.

The [native process case](../tests/process/tool_images.rs) captures a JPEG as
prepared PNG, reads its published result before settlement, replaces and deletes
its source, reopens the host and compares the replayed identity and exact bytes. It also
checks mismatches, failed calls, missing retained bytes and unsupported
capability versions using a local fixture provider.

### Replace only queued user text

Negotiate `co.grida/session/replace-text` version 1 separately from general
replacement. Call `_co.grida/session/replace-text` with `queue` (the queue basis),
`inputId`, a fresh `replacementInputId`, and `text` (a UTF-8 string). The response
is the ordinary queue control receipt: `sessionId`, `requestId`, and the committed
`sessionRevision`. The replacement keeps the original queue slot.

The host transforms its retained input: all text parts become one text part in
the first text position, or at the start if none existed. An empty string removes
text parts and is accepted only when another part remains. Non-text parts keep
their exact retained identities and order. The entire captured configuration,
provider/model/reasoning, Plan/Ultra allowance, spending, permissions, guidance,
skills and tool authority are preserved; current defaults are not recaptured.
Clients send no attachment, prompt reconstruction, or setting overrides.

Both `input` and revision-bound `queued-message` return factual `textEditable`.
It is true only for a still queued ordinary retained input. Goals, Library
selection, scheduled inputs, and internal worker assignments are refused with
`queued_text_not_editable`. `textOnly` continues to mean exactly one retained
text block and does not establish caption eligibility or steering eligibility.
Capability negotiation and an observed eligible input are both required before
offering this action. A changed revision or claimed, withdrawn, or superseded
input cannot receive a new edit. Every failed control leaves the original intact.

An exact retry must repeat the original queue basis, request and input IDs and
text. It returns the original control receipt, including after replacement
admission or host restart, without accepting more work. Reusing a request ID with
a different action is refused. The general `replace` operation retains its
whole-input behavior; it is not a fallback for caption editing.

### Address a follow-up to a running turn

Private stdio clients can negotiate `co.grida/session/follow-up` version 1
alongside `session/enqueue`, `session/input` and `session/snapshot`.
In a main chat with an eligible running turn, the snapshot includes
`steerTarget: { turnId, images }`. The flag describes the running turn's
ability to take raster input. Clients without this capability use ordinary
Enqueue. The strict `session/steer` and queued transfer contracts are unchanged.

After a turn has started, Enqueue accepts an optional `destination` alongside
the original `sessionId`, `inputId`, prompt, attachments and independent
turn settings. Omission preserves ordinary Enqueue behavior.

- `{ "kind": "queue" }` requests an independent turn.
- `{ "kind": "steer", "expectedTurnId": "…" }` addresses the observed turn.
  The host rechecks its identity, ownership, controls and pending user
  interactions at commit. New progress on the same turn is allowed. A
  correction can include text, file and folder references and compatible
  raster images. It keeps the running turn's model, permissions, effort,
  Plan restrictions, Goal and limits. The next turn's selection can differ,
  including Ultra. Explicit skills, editor selections and new Plan or Goal
  work use their separate submission paths.

An explicit destination adds `outcome` to the returned acceptance and to
`session/input`'s `receipt` for clients negotiating this capability.

| Original outcome                                           | Delivery                                                                                                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `{ "kind": "steered", "turnId": "…" }`                     | One contribution to the addressed turn. Its disposition is `transferred`. No queue slot or new provider selection is required. |
| `{ "kind": "queued" }`                                     | One independent input under the requested settings.                                                                            |
| `{ "kind": "queued", "reason": "target_unavailable" }`     | The observed turn closed, changed or became ineligible. The input keeps its own settings and queue order.                      |
| `{ "kind": "queued", "reason": "attachment_unsupported" }` | The addressed turn cannot take the image. The independent turn accepts the entire message.                                     |

Fallback respects a held queue. For a chat with a saved selection, include
its `co.grida/selectionRevision` in `_meta`. An absent or stale revision
cannot authorize a fallback. Steering requires no fresh route resolution.
The host refuses admission when it cannot retain every part and the requested
settings or the queue is full. A pending question or approval still
needs a correlated response. Never retry a
correction against a successor. After a lost response, inspect by input ID
or repeat the same request. Inspection reports current disposition beside
the original outcome, including after a queue edit, transfer or execution.
An exact retry returns the original acceptance even after restart. Changing
the destination, target, content or settings under that ID is refused.

### Check out, reinsert, and steer queued work

A private stdio client can negotiate `co.grida/session/queue-actions` version 1.
Snapshot returns `checkoutable` and `steerable` for the observed queue rows.
A session with a checked-out item also returns `queueCheckout` with its
`checkoutId` and `inputId`. Reattaching can observe the checkout and the retained
input without admitting it. The checkout remains open until it is reinserted.
When both queue actions and queued image chunks are negotiated, pass
`checkoutId` in place of `expectedSessionRevision` to `queued-message` and
`read-queued-input-image-chunk` with the original `inputId`. The read requires
the exact open checkout in the attached session and grants no access to a
source path.

| Method suffix after `_co.grida/session/` | Parameters                                                                                            |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `queue-checkout`                         | `sessionId`, `requestId`, `expectedSessionRevision`, and `inputId`.                                   |
| `queue-reinsert`                         | `sessionId`, `requestId`, `checkoutId`, optional `text` and negotiated `attachments`.                 |
| `steer-queued`                           | `task` naming the exact running turn at the observed session and control revisions, and `inputId`.    |
| `queue-action-receipt`                   | `sessionId` and `requestId`. Returns `receipt`, or null when no action committed under that identity. |

Checkout wins against admission at the observed revision and takes the item out
of the runnable queue. The session can hold one checkout. Its ID is the
checkout's request ID. It reserves the original position and capacity while
other messages can run or reorder. Reinserting without `text` and `attachments`
restores the original input. A supplied `text` uses the same retained-part and settings
rules as `replace-text`, with a fresh immutable input identity. Reinsertion
requires the open checkout and tolerates intervening queue activity. It follows
ordinary admission and respects an explicit queue pause.

Clients that negotiate [ordered attachment intake](#ordered-attachment-intake)
can also supply `attachments` to `queue-reinsert`. Its entries name selected inputs or a
`{ "kind": "keep", "index": 0 }` member of the exact checkout. The
negotiated checkout read identifies these members in `attachmentIndexes`,
aligned with the attachment blocks in the returned editable prompt. That
prompt contains authored text and attachments. The host carries other
captured context forward. Indices are zero-based and belong to that checkout.
List the kept and new inputs in
their desired order. An empty list removes every attachment. An omitted
list keeps the old attachments. An omitted `text` keeps the old text when
the list is supplied. Omit both to restore the original input.

The host verifies additions against the captured model and input scope, and
commits the revised input as a single replacement at the reserved position.
A refusal leaves the checkout open. An exact retry of Save checks its
committed ordered intent before it reopens a selected source. Keeping an
existing member uses its retained identity and issues no new read grant.

A queued steer transfers an eligible input to the named running turn and
appends its user contribution in one commit. A conflict leaves the source
queued. It uses the turn's captured model, permissions, and effort and keeps
any Goal's objective and allowance. A Plan turn stays read-only. An eligible
Ultra row can steer a Standard or Ultra turn. Only its message and attachments
transfer. The running turn keeps its original review tools and allowance.
Leaving that row queued preserves its independent Ultra run. Inputs queued
for Plan or a Goal start retain their own turn. A file or folder
reference transfers as a reference. Raster input requires verified retained
bytes for every image and compatible turn capabilities. Input with a turn-bound file or
other incompatible capability stays queued.

The action receipt carries `sessionId`, `requestId`, `sessionRevision`, and
`inputId`. The receipt lookup identifies `action` as `checkout`, `reinsert`, or
`steer` and includes the applicable `checkoutId` or `turnId`. An exact retry
observes the committed receipt even after the checkout closes, the reinserted
message runs, or the addressed turn settles. Reusing the request ID with
changed intent is refused. Receipt lookup uses the authorized attached session
and works after reconnect or restart. It makes no new change.

Private stdio clients can negotiate `co.grida/session/updates` version 1.
Already attached sessions then receive standard `session/update` assistant
chunks for identified submissions, queued work, and resumed turns. The
notification's `_meta["co.grida/session/updates"]` contains `turnId`,
`offsetBytes` (UTF-8), and `replace`. A replacement starts with the
recorded message text at offset zero. Apply it to the identified message
before appending later chunks. A `resyncRequired` notice has no text and
asks the client to reload committed history. Observation owns neither work
admission nor cancellation.

For recognized `exec_command` input, the host includes an optional
`commandActions` array in tool-call attribution under
`_meta["co.grida/session/updates"]` and
`_meta["co.grida/session/transcript-window"]`. The same field may appear on
tool activity in a child conversation. The array lists the following action
shapes in command order.

- `{kind: "read", path}`
- `{kind: "list_files", path?, piped?: true}`
- `{kind: "search", query, path?, piped?: true}`

The host emits 1–16 actions, with each string limited to 1,024 UTF-8 bytes.
Paths use the operands as written in the command, relative to the command's
working directory where applicable. The projection uses the original
arguments. It describes the requested operations, so a compound command can
list actions that the shell skipped after an earlier error. The `piped` flag
marks an action whose output goes to a filter. The shell's exit status then
describes the pipeline and may reflect only the filter. Treat missing or
unrecognized metadata as a generic command activity.

Private stdio clients can negotiate `co.grida/session/compaction-items`
version 1 for transcript presentation. Live `session/update` notifications
carry an empty assistant chunk with
`_meta["co.grida/session/compaction-items"] = {turnId, item}`. Paginated
transcript turn records expose the same items in `compactions`. An item has
an `id` unique within the session, an `automatic` flag, and a `status` of
`running`, `succeeded`, or `failed`. It can include `startedAtMs`,
`finishedAtMs`, and the first-publication `activityOrder` within the owning
turn. A live completion can carry a summary. A page carries the latest summary
in the turn's existing `compaction` field for the most recent matching
successful item. Merge live updates and replay by item identity. Show a
successful marker once per installed summary. An unsuccessful item clears
the running status.

Negotiated private stdio lifecycle updates use
`_meta["co.grida/session/lifecycle"]`. A `question_asked` fact names the
`turnId` and `waitId` of a registered question on this attached session. Both
question styles can raise it. Consumers deduplicate the identity and read the
current question through the authorized questions operation. An empty or
expired result needs no attention. Older consumers ignore unknown fact kinds.

A `provider_retry` fact carries `turnId`, `journalPosition`, and `providerRetry`.
The progress record has the same shape as in the session snapshot. A null
record clears the live progress for that turn. Apply facts only to the
addressed current turn and use the journal position to order them against
snapshots. Reattachment reads current progress from the snapshot.
After the connection misses live events, an empty-chunk `resyncRequired`
notice asks it to read a fresh session snapshot. The notice uses
`co.grida/session/updates` when negotiated and `co.grida/session/lifecycle`
otherwise.

A `settled` fact carries `turnId` and `status` for an ordinary turn or a
manual compaction that ran as a standalone task. An
`automatic_compaction_settled` fact carries the same fields for host-triggered
context maintenance. Both use `succeeded`, `failed`, `uncertain`, or
`cancelled`. The automatic fact describes the maintenance turn's outcome.
An installed summary is available in the transcript, and the chat turn that
follows has its own settlement. The lifecycle stream does not replay either
fact after reconnecting.

| Method suffix after `_co.grida/session/` | Parameters and result                                                                                                                                                                                           |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `submit`, `enqueue`                      | `sessionId`, `inputId`, ACP `prompt`. Submit selects idle work. Enqueue accepts waiting work. Both return `inputPosition`, `disposition`, and the `turnId` once selected.                                       |
| `snapshot`                               | `sessionId`. Read the bounded session summary without claiming work.                                                                                                                                            |
| `input`                                  | `sessionId`, `inputId`. Read the accepted prompt, captured settings, and retained receipt.                                                                                                                      |
| `replace`                                | Queue basis in `queue`, `inputId`, `replacementInputId`, ACP `prompt`. Retain the slot and supersede the prior input.                                                                                           |
| `replace-text`                           | Queue basis in `queue`, `inputId`, `replacementInputId`, and `text`. Replace only user text in the retained input, preserving captured non-text parts and settings. Requires its separate version 1 capability. |
| `withdraw`, `reorder`                    | Queue basis in `queue`, plus `inputId` or the complete ordered `inputIds` list.                                                                                                                                 |
| `resume-queue`                           | Flat queue basis. Reopen queue admission and schedule eligible waiting work.                                                                                                                                    |
| `stop`, `pause`                          | Flat task basis. Return the committed control receipt. Stop also pauses queue admission. Pause becomes verified when the turn reports `suspended`.                                                              |
| `resume`                                 | Task basis in `task`, `expectedEpoch`, `expectedJournalPosition`. Claim the verified suspension and clear its task pause. Return the claimed turn summary.                                                      |
| `steer`                                  | Task basis in `task`, `expectedHistoryPosition`, ACP `prompt`. Append the correction to the targeted turn and return the committed receipt.                                                                     |
| `questions`                              | `sessionId`, `turnId`. Read pending singleton questions and the current control/history basis.                                                                                                                  |
| `answer-question`                        | Flat task basis plus `expectedHistoryPosition`, `waitId`, and `answer`. Commit a typed singleton answer and its correlated contribution.                                                                        |
| `questions-v2`                           | `sessionId`, `turnId`. Read pending question batches and retained singleton questions, with the current control/history basis.                                                                                  |
| `answer-question-v2`                     | Flat task basis plus `expectedHistoryPosition`, `waitId`, and `answers`. Commit one answer or skip per question ID and its correlated contribution together.                                                    |
| `approvals`                              | `sessionId`, `turnId`. Read pending approval requests and their wait IDs with the current control revision.                                                                                                     |
| `answer-approval`                        | Flat task basis plus `waitId` and `decision`. Commit a decision for the exact recorded action. Available on private supervising stdio.                                                                          |
| `history`                                | `sessionId`, optional `view`, `offset`, and `expectedHistory`. Read visible message anchors, previews, and any seed lineage.                                                                                    |
| `revision-target`                        | `sessionId`, visible `messageId`, and `expectedSessionRevision`. Read the original editable text, its effort and reasoning level, exact current basis and anchor, and subsequent visible message count.         |
| `fork`                                   | `sessionId`, `requestId`, `expectedHistory`, and `anchor`. Return the independent `sessionId` for a committed prefix through that message.                                                                      |
| `revise`                                 | Fork parameters plus `expectedSessionRevision`, `replacementInputId`, ACP `prompt`, and optional `effort` and `reasoning`. Return the installed view and accepted input.                                        |
| `compact`                                | `sessionId`, `requestId`, optional `recover`, and optional `instructions`. Run or inspect one retained context compaction. Return its status and available usage/failure evidence.                              |
| `compact/start`                          | `sessionId`, `requestId`, and optional `instructions`. Return the durable admission while the compaction worker continues. Requires its own version 1 capability.                                               |
| `skills`                                 | `sessionId`. Read names, descriptions, sources, and versioned ACP resource-link URIs for available skills.                                                                                                      |
| `processes`                              | `sessionId`. Read the chat's command processes: running ones first, then ended ones the model has not read yet. Requires `co.grida/session/processes` on private stdio.                                         |
| `stop-processes`                         | `sessionId`, optional `processIds` (1 to 64 distinct positive numbers; omitted stops all). Stop them, wait a bounded time for each to end, and return the `stopped` numbers that have ended.                    |

Each process entry carries `processId`, `command` (cut to 1 KiB with a
trailing `…`), the absolute `cwd`, `terminal`, `startedAt` in Unix
milliseconds, `state` (`running` or `ended`), and `exitCode`, which is null
while running and for a process that was stopped or ended by a signal. A
negotiating client also receives a `session/update` for each attached chat
whose list changed: the process started, ended, was stopped, was evicted or
had its end read. Its `_meta["co.grida/session/processes"]` holds the complete
`processes` list. After missed live updates the host sends the current list.

Select a skill by including its catalog URI as an ACP `resource_link` alongside
the prompt. Standalone, personal, and project skills use `grida-skill:<name>@<revision>`.
An extension skill uses `grida-skill:<extension>/<name>@<revision>`. Use the
URI returned by the catalog to select that revision. A client can also name an
extension skill before it has a turn-specific catalog. For example,
`grida-skill:browser/browser` alongside authored text selects the Browser
skill only if the attached Act turn captures a Browser grant. Acceptance pins
the resolved revision, and input inspection returns its complete URI. A bare
ACP skill URI still requires a revision. The catalog returns metadata and omits
local paths and bodies. A stale or unavailable selection rejects the input
before inference.

An authored text part may also contain a bare `$skill-name`. During prompt
acceptance the host captures it only if one eligible source supplies that
name. A structured selection takes priority for the same name. Repeated plain
mentions are captured once, up to the per-input skill limit. Unknown or
ambiguous names remain text. The authored text and accepted skill versions
are both retained. A new submission or a full queued replacement can select
different skills. Text-only queue edits preserve captured guidance. A queued
input with captured skills runs as its own turn. Steering keeps the active
turn's captured guidance.

Standalone bundled skills are available to every session. Project discovery
reads the explicitly readable primary root supplied by the host. Personal
discovery reads the local user's `$HOME/.agents/skills` directly. The catalog
lists eligible same-named sources separately. An explicit name supplied with
`grida-agent run --skill` selects a valid project skill (`.agents/skills`,
then `.claude/skills`), followed by a personal skill and then a bundled skill.
An explicit versioned link binds the source and revision. Workspace links also
bind the discovered root identity. Qualified extension names keep their
existing ownership and eligibility checks.

An accepted input retains its chosen skill bodies and applicable project
`AGENTS.md` guidance. The host starts with the pinned, readable primary root.
A trusted launch can select an absolute starting path within that root.
The source-built `serve` launcher takes `--cwd` with an explicit
`--permission-profile`, and profiled `run` uses its existing `--cwd`. ACP
session workspace identity and tool grants stay at the admitted root.
Desktop and TUI start at the selected folder by default.

The host loads only the chain from the admitted root to the starting
directory. It skips missing or blank files, caps the combined document contents
at 32 KiB, and bounds the captured paths separately. Each source carries its
workspace-relative path, subtree, revision, and contents. The closest applicable `AGENTS.md`
takes precedence within its subtree, and explicit chat instructions take
precedence over project guidance. Before work extends beyond the captured
chain, the agent checks applicable files via the turn's existing workspace
tools. These later reads enter the turn as tool results. A command's working
directory applies to that command.

The host loads current files at new input acceptance. Queueing, retry, and
recovery reuse the accepted capture, including for earlier root-only records.
Automatic approval review takes captured guidance as evidence. A request that
exceeds the review budget can require manual approval.
The `input` operation reports selected skill versions and the accepted project
instruction revision. With `co.grida/session/message-context` negotiated, live user updates, input
inspection, queued inspection and transcript windows return host-owned
`displayParts` entries of kind `skill`, version `1`, with `name`, `source`,
`uri` and optional `extension` in `data`. They use the accepted input and the
authored user message. Live user updates for inputs without attachments
include the accepted `inputId` and put the display parts on the initial
replacement chunk. Inputs with attachments use the complete transcript
projection for the authored message. Clients reserve this kind for host output.
Skill selection supplies model context under the existing turn permissions.

The Desktop launcher also queries metadata before chat creation. The native
reader takes either the fixed personal scope and bundled catalog, or that
scope plus one launcher-admitted, identity-checked workspace root. This query
reads no provider credentials or conversation state.

History returns `basis`, `sessionRevision`, up to 128 `messages`, `nextOffset`,
and optional `seed` provenance. The basis carries `view`, `tail` and a
`fingerprint` of 64 lowercase hexadecimal characters; treat it as opaque. It
also returns `latestAnchor` for the latest visible message in that same basis,
or null for an empty view. Older hosts may omit this field. Echo the basis as `expectedHistory` on later pages and
writes. A changed basis requires a fresh history read. Anchors are
scoped to the selected view and carry either an original turn and message ID
or a materialized seed message ID. `view` can read an earlier retained view.
Standard session load captures the current view and streams its transcript in causal order.
Replay uses bounded reads, with the active turn captured at the start of the
operation. Model context assembly uses its own request limits.

An attached client that negotiates `revision-target` can open an edit from an
exact visible message ID in the current view. The reply binds the complete
original text to that revision and history basis. Eligible input is retained
authored text, optionally with passive `messageContext`. An inherited message
can be edited within the session that accepted it.

A fork leaves source ownership unchanged and starts with no active work. Load
its returned ID with the same workspace to attach it. An earlier-message revision
cuts before the turn started by the chosen editable user message and atomically
accepts the replacement in the same session. An input steered into a running
turn cannot be edited separately. Send only the revised text in `prompt`. The
host copies the original accepted `messageContext`, including its display parts,
to the replacement. It requires idle work and an empty queue.
Stop a running or input-required turn before revising. Existing admission
pause still applies. The new view references the original earlier turns so
their IDs, tool activity, and compaction markers remain available on replay.
The former view and its input receipts remain retained. Model context follows
the selected route's projection and uses only compactions within the retained
prefix. Forks use portable seeds with categorized omissions and carry no
source execution grants, pending interactions, or usage. Existing portable
seeds continue to replay their saved contents.
The revised input captures current settings and uses the same explicit
configuration-change opt-in as a new submission. A client keeps the original
effort by resending the target's `effort` and `reasoning`. Retrying a revision returns
its original receipt. Retained queued work after restart needs explicit Resume
Queue.

Negotiating `co.grida/session/compact` or `co.grida/session/fork` adds the
matching command to the standard ACP available commands update after session
setup. An exact bare `/compact` or `/fork` in `session/prompt` runs the same
host control and returns its result under the negotiated key in `_meta`.
Identified control requests support exact retries across reconnects.

### Compact model context

An attached client can negotiate `co.grida/session/compact/start` version 1
and call `_co.grida/session/compact/start` with `sessionId` and `requestId`.
The reply reports admission while the compaction worker continues:

- `{requestId, status: "admitted", turnId}` identifies the durable manual
  compaction turn. An exact retry returns the same admission even after the
  turn settles or the client reconnects. The receipt describes the
  original admission. Use the recovery operation for an interrupted turn.
- `{requestId, status: "no_change", turnId: null}` reports that the host found
  no history to compact. The request has no durable turn. Use a fresh
  request ID for a later compaction after this reply.
- `compaction_admission_pending` means the same request is still awaiting
  durable admission. Retry with its original request ID.

Read the current session snapshot after admission and use the existing
compaction items and lifecycle events to observe progress and settlement.
Clients that need the outcome as a reply can use
`_co.grida/session/compact` with its original capability.

Both Grida extensions accept an optional `instructions` string on an
authorized attachment over either supported transport. It gives the summary
a focus, such as preserving decisions and open questions for the next task.
The fixed summary rules, eligible history, and evidence protections still
apply. The host trims surrounding whitespace and treats an empty result as
omission. A trimmed value over 4,096 UTF-8 bytes returns
`compaction_focus_too_long`. The focus is sent only to the compactor. Later
model requests and transcript records can contain the resulting summary.
Omit `instructions` when calling older hosts. The bare `/compact` command
through ACP `session/prompt` uses the default summary rules.

Send the same normalized `instructions` with the original `requestId` when
retrying, observing, or recovering a focused attempt, including when switching
between `compact/start` and `compact`. Changing or omitting a retained focus
returns `compaction_identity_reused`.

Compaction starts from an idle session with open admission and an empty queue.
It owns a real turn that can be paused or stopped. New queued input remains
accepted. Standard load and history anchors keep the original transcript.
Future model input uses the latest installed summary and the subsequent
conversation. Failed, stale, or uncertain attempts keep the previous model
context. Resume a paused compaction through `resume`. Read an interrupted
attempt by repeating its request ID and use `recover: true` to settle it under
a replacement owner. Recovery does not repeat an uncertain provider dispatch.

A duplicate input compares the original prompt and returns its retained
disposition, including supersession or withdrawal. Changes reuse the caller's
`requestId` with identical parameters and revisions to replay their receipts.
A Resume retry resolves to the same claimed turn and its current view. A stale
new control uses a refreshed snapshot and a fresh request identity. Late
steering that loses the terminal race returns an explicit conflict, leaving the
client free to keep its draft or submit another task.

A conversation checkpoint created under a retired workspace input cap returns
`retired_input_cap_requires_restart` before Resume claims the turn. Stop
remains available, and the client can accept a fresh message afterward.

### Ordered attachment intake

Private stdio clients can negotiate `co.grida/session/attachment-batches`
version 1 with the existing per-kind capabilities. Submit and Enqueue accept
`attachments` as an ordered array of up to eight entries alongside prompt
text. Each entry is one of the following.

- `{ "kind": "image", "selection": { … } }` uses the selected raster
  descriptor below. Source files and prepared derivatives are retained
  separately. Total original raster bytes are limited to 64 MiB per batch.
- `{ "kind": "file", "name": "notes.txt", "data": "…" }` carries
  standard base64. Each file is limited to 256 KiB. Inline file data in the
  entire batch is limited to 384 KiB before encoding.
- `{ "kind": "staged_file", "selection": { … }, "size": 262144 }`
  names one file in the protected launcher snapshot directory. The
  descriptor must declare `source: "snapshot"`. The host rechecks the
  exact digest and byte count and enforces the same 256 KiB per-file limit.
  This permits larger batches within the existing ACP frame limit.
- `{ "kind": "reference", "reference": { … } }` describes one file or
  folder by `name`, absolute `path` and optional `workspacePath`,
  `mimeType`, `size` and `preview`. The host records the path and grants
  no access.

Use one intake form per request. A batch with legacy selected-file,
selected-image, embedded-resource or ACP image blocks is refused. Existing
text and mode restrictions apply. The host accepts one input after all
members are prepared, and no turn sees part of a refused batch. New scratch
assets are marked pending until native admission is confirmed. On
interruption, later intake reconciles their ownership against durable
accepted inputs before allocating additional assets.

Each retained file has a distinct selection identity even when filenames
match. For a turn with multiple retained files, `inspect_retained_file`
requires an `attachment_id` from the turn's offered file list.

### Single-attachment intake

Private stdio advertises `promptCapabilities.image` on declared image-capable
native profiles on macOS and Linux, including the subscription composition.
`session/prompt`, Submit, Enqueue, and
Replace accept one ACP `image` block with `mimeType: "image/png"` and base64
`data`. Its `uri` must be absent. The encoded PNG may be up to 256 KiB before
base64 encoding. The host checks decoded image bounds and rejects the full input if an
image cannot be accepted. Readback identifies the image with a text marker.
Only the original digest and identity are in conversation records. Resume
verifies the exact retained bytes before dispatch. A fork or compaction can
omit earlier image content and records that omission. The strict
`session/steer` operation accepts no image blocks. Use a negotiated follow-up
for compatible images or transfer eligible retained images with
`steer-queued`. Earlier-message replacement with images and shared WebSocket
image intake are unavailable.

For an explicitly selected local raster, negotiate
`co.grida/session/selected-image` version 1. Submit, Enqueue and Goal Start accept one
`selectedImage` instead of an ACP image block or another attachment:

```json
{
  "selectedImage": {
    "path": "/absolute/path/to/selected.jpg",
    "sha256": [
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
      21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31
    ],
    "name": "selected.jpg",
    "source": "disk"
  }
}
```

`sha256` contains exactly 32 byte values. The trusted launcher verifies source custody and
captures the selected bytes' digest. The native host opens one pinned regular
file and refuses a digest mismatch as `selected_image_changed`, before input
admission. The original can be up to 20 MiB. Actual bounded decoding identifies
PNG, JPEG, WebP or GIF independently of MIME/extension claims, applies
orientation and supported decoder color conversion, and derives one PNG still
of at most 384 KiB, 2048 pixels per side and two megapixels. Animation is
represented by its first frame. Preparation preserves meaningful alpha and
records original/prepared dimensions, image count and frame disclosure.

The host retains the unchanged original and frozen derivative separately;
queueing, retry and restart use those accepted bytes. The transcript contains
one original-MIME resource link, with display name/size and
`_meta["co.grida/image-attachment"]` carrying `preparation` and optional verified
`sourcePath`. Model context receives actual prepared pixels and source-path
provenance. UI preview is independent of perception. Cropping a prepared raster
uses coordinates in that bounded view; it cannot recover detail removed by
downsampling. Color-critical inspection can use the unchanged original;
ICC-only input follows the decoder's color interpretation.

For clipboard/no-origin bytes, the launcher stages an owner-only snapshot and
uses `source: "snapshot"`. Only flat regular single-link mode-0600 files under
the private native state directory's `desktop-image-custody/snapshots/` root
are eligible; both custody directories are private and canonical with no
symlink alias. Ordinary tools still deny the native state directory. Snapshot
context uses an honest retained resource identity and never describes its
staging path as an original local path. `disk` sources remain subject to all
protected-root checks, and image selection grants no directory or command
access. A valid exact receipt retry does not reopen a missing/changed source.

Retained inputs are bounded to 32 asset records and 256 MiB of total source
bytes per chat; a richer image uses two records. Provider request composition
and supervised egress share an independent 8 MiB aggregate encoded-body limit,
including all retained history and tool framing; individual ACP frames remain
at most 1 MiB. Exhaustion is an explicit failure, never a text-only partial
submission or silent image omission. A text-only model refuses new images
before admission. Historical image pixels on such a model are explicitly
omitted from its model context with a retained-reference note; transcript and
original preview remain available.

New accepted subscription inputs capture the image-capable wire profile and
tool policy. Inputs accepted before that profile retain the original text-only
restricted adapter and tool inventory during recovery; their serialized
capability/replay identities are not reinterpreted. Both profiles omit output
token limits, token measurement and admission-rejection evidence.

The product also captures its `view_image` contract independently of the
provider. Older accepted inputs with no raster-tool policy reconstruct the
exact version-1 PNG-only definition, 256 KiB read bound and three-second tool
deadline. New inputs capture version 2 with bounded raster preparation and a
30-second image-inspection deadline. Ordinary file operations keep their
three-second limit. An older serialized invocation therefore does not acquire
new semantics or fail merely because the current product offers raster tools.

Private stdio clients negotiate both
`co.grida/session/library-selections` and `co.grida/session/answer-library-selection`
at version 1. A fixed connection offers these capabilities when it supports
image tool results. A supervisor with per-input provider routes can negotiate
them once for the connection. An identified Submit with `allowLibrarySelection: true`
offers `design_search` on a compatible input route. A text-only route accepts
the prompt with the tool omitted. The tool asks the attached client to
present a Library picker, with the recorded initial query. The client owns
search, refinement, and access to the selected item.

`_co.grida/session/library-selections` reads pending requests for the attached
`sessionId` and exact `turnId`, with `controlRevision` and each `waitId` and
`initialSearchQuery`. `_co.grida/session/answer-library-selection` takes the
flat task basis, exact `waitId`, and either `{ "kind": "skipped" }` or
`{ "kind": "selected", "id": "<catalog UUID>", "data": "<base64 PNG>" }`.
The same PNG bounds and retained quota apply. Send the identical request and
revision basis to recover its receipt. An explicit Pause still requires Resume.
The host retains a private image identity and passes the selected pixels to
the captured provider within that turn. Later turns retain a text description.
For the compatible connection, the provider adapter sends every tool reply
before adding labeled PNG input correlated to the originating tool reply.
If interruption occurs after the bytes are retained and before the choice is
committed, the unused copy stays subject to the chat's storage and deletion policy.
The host receives no Library URL or access grant. The Desktop workbench
selects and normalizes one image with its existing Library attachment owner.
Main keeps the ACP wait and revision basis behind an opaque review ID tied to
the attached workbench frame.

Private stdio clients may negotiate
`co.grida/session/library-references` version 1. It changes newly admitted
`design_search` requests to accept a bounded, ordered selection of Library
references. A pending reference request has `references: true` in the
existing listing. `_co.grida/session/answer-library-selection` accepts
`{ "kind": "references", "references": [...] }` or `skipped` for this request.
Earlier requests use their recorded answer version. An exact retry repeats the
same request identity, revision basis, and ordered references. It returns the
original receipt without resolving catalog contents.

A reference contains a catalog UUID `id`, `title`, `mime`, `href`, and an
optional `preview: { url }` and lowercase `sha256`. Desktop submits verified
catalog metadata. One selection can contain up to eight distinct references.

The tool records the full selection in the durable Library wait receipt. Its
model-facing structured result publishes `status: "selected"` and
`references` with the ordered `id`, `href`, and `mime` for each item. The model
result omits catalog titles, previews, digests, and inline media. For Desktop,
the native ACP projection reads the matching receipt for the completed tool
invocation and emits `status: "selected"` and `picked` containing the full
descriptors as the structured display result. This lets the transcript show
the saved selection after reopen without another catalog lookup. Shared
model and history projections use the ordinary tool result.

The same reference records may be sent as `messageContext.libraryReferences`
on a user message independently of a pending request. The host describes
those records to the model and projects one `library.references` version 1
display part with `data.references` for the transcript. The generic client
display input cannot claim that kind.

`open_library_reference` resolves one catalog ID from the active turn's
accepted user input or a confirmed Library answer. A reference alone does not
grant access to URLs or local paths. The host asks Desktop over the private
`_co.grida/library/read-reference` reverse request for `{ sessionId, requestId,
id, sha256? }`. Desktop resolves via the selected account's Library service.
For raster content it returns a `selectedImage` snapshot descriptor under the
existing private custody root. The host verifies the path, exact bytes, and
recorded digest when present, and prepares pixels with the normal raster image
pipeline. A bounded UTF-8 SVG can instead return `{ mime: "image/svg+xml",
text }`. The host checks its digest when present and presents the SVG as
untrusted text. Desktop may return `{ error }` with `changed`, `unavailable`,
or `unsupported`. `_co.grida/library/release-reference` releases temporary
snapshot custody by `{ sessionId, requestId, id }`.

Private stdio clients may negotiate `co.grida/session/selected-file` version 1
when the host has retained input storage. Identified Submit and Enqueue then
accept one `selectedFile` with `name` and standard-base64 `data` alongside a
nonempty text prompt. The name carries no path. The file is at most 256 KiB and
has the same input identity on retry. Admission retains an exact original and
working copy. The prepared request contains a display marker. The bound
`inspect_retained_file` tool returns its size, digest, and a bounded text
excerpt on request. Reopening an input returns a marker and its receipt.

Private stdio clients may also negotiate `co.grida/session/file-reference`
version 1. Identified Submit and Enqueue then record a prompt `resource_link`
whose `uri` is a local `file:` URL as a resource reference, alongside nonempty
text and at most one per message. The link carries `name`, optional
`mimeType` and `size`, and optional `_meta["co.grida/file-reference"]` with
`workspacePath` (the path relative to the chat's working directory, which
must name the same file) and `preview` (`poster` as a JPEG or PNG data URL of
at most 48 KiB, `durationMs`, `width`, `height`). The model reads the name,
path, type, size and media facts as text, never the poster or the bytes. The
host never opens the file, and the reference grants no access: the agent
reaches it only through tools its permissions already allow. A directory uses
`mimeType: "inode/directory"` with size and preview omitted: a directory's
filesystem stat size is not its contents' size. The model sees a folder
description and uses its existing tools to list or inspect it. Attachment does
not enumerate or copy the directory, register a workspace root, or issue a
grant. A reference is a path, not a snapshot; moving or replacing the resource
can change what later permitted tools observe. Replay and input
inspection return the same link. Without the capability, a `file:` link stays
ordinary context text.

An admitted turn can offer `crop_retained_image` when its captured context
contains a retained PNG owned by the chat. The tool uses the most recent such
image and takes a rectangle in original pixel coordinates. It writes a private
PNG working copy with a 256 KiB output limit and returns its identity, the
source version and digest, and the resulting dimensions and digest. The copy
is retained with the chat state. A missing copy with a previous receipt reports
unavailability. Preview and export need a separate capability.

The host advances waiting work after verified settlement while admission is
open. Observation stays independent of scheduling. After a restart, Resume
Queue can wake retained waiting work, and Resume Task checks captured settings
and current authority before reacquiring a suspended turn. A credential change
blocks dispatch under an earlier captured authority.

After a snapshot reports the current turn as `suspended`, a client may send
Resume immediately. The native host waits a bounded time for that exact turn's
retiring worker to release its slot; clients do not need to wait for an earlier
prompt RPC to finish merely to avoid that handoff race. Keep the original
request identity and observed revisions, epoch and journal position: concurrent
changes still refuse the stale claim. A worker that does not retire within the
bound remains busy rather than being replaced.

An attached snapshot can include `retryNotBeforeMs`, a Unix time in
milliseconds for the current turn's retained provider retry. It is the earliest
dispatch time, subject to the same authority and task controls as the original
request. Pause holds the retry and Stop closes it. The value is absent when
there is no current retry. An eligible pre-execution failure can reserve a
retry, including a connection refusal verified by the direct HTTP host.

During provider recovery the snapshot also includes `providerRetry` with
`notBeforeMs`, the one-based retry `attempt`, and `maxAttempts` for its current
request or sampling retry budget. Progress
can extend through the replacement request, so its earliest dispatch time
can be in the past. Show the active state only while the turn is running.
Pause retains the reservation for Resume. A settled turn summary describes
the final cause and retains the accounting for any attempt with unreported
usage.

### Questions and answers

Clients negotiate both `co.grida/session/questions-v2` and
`co.grida/session/answer-question-v2` with capability value `1` to enable
question batches on newly accepted input. A connection advertising only the
original pair still submits inputs with the singleton tools. The accepted
input keeps its original tool definition across queueing, suspension, and
restarts. A supervisor can pass `_meta: {"co.grida/session/questions-v2": false}`
on submit, enqueue, queue replacement, revision, or goal start to select the
negotiated singleton tools for that input. A text-only replacement retains
the original input's question version.

Both listing methods take `sessionId` and `turnId` and return their
`controlRevision`, `historyPosition`, and pending `questions`. A v2
batch entry has `waitId`, `style` (`answer_dependent` or `nonblocking`),
and a `questions` array in display order. An item has `id`, `question`,
optional `header`, and `options` with labeled choices and optional
descriptions. A retained singleton keeps its original entry
`{waitId, style, question, options}`, with string choices. The v1 listing
only returns those singleton entries.

Answer values are `{ "kind": "text", "text": "..." }`,
`{ "kind": "choice", "index": 0 }`, or `{ "kind": "skipped" }`.
A v2 submission sends `answers: [{id, answer}, ...]`, with each item ID
exactly once, and settles a whole wait. If a v2-only client answers a retained
singleton, use the item ID `question`. The v1 method takes one `answer` for
a singleton wait. Keep the request identity and all parameters stable when
retrying. Accepted answers retain a scheduling wake across concurrent worker
completion and capacity changes. An explicit task pause is independent of
answer receipt.

Hosts advertising `co.grida/session/optional-questions: 1` expire unanswered
nonblocking questions in the owning turn's settlement commit. A card
dismissed locally may reopen while its wait is pending. An answer accepted
before settlement reaches the next model decision as a correlated user
contribution. An answer-dependent tool receives its answers as the tool
result.

A committed batch appears in the transcript window as a plain-language user
text chunk. Private attached updates also carry this chunk for clients that
negotiated `co.grida/session/questions-v2`. The first chunk carries
`questionReplies: [{waitId, id, question, answer, skipped?}, ...]` in its
negotiated window or update metadata, with `skipped: true` when applicable.
Retained singleton reply chunks keep their window metadata
`questionReply: {waitId, question}`. Quoted markup in ordinary chat stays
ordinary text.

Embedded `run --questions` enables the singleton tools and emits
`schema_version` 1 on both JSON Lines records. Pending question entries
keep the v1 shape. The standalone `run --questions-v2` flag enables the
batch tools and emits `schema_version` 2 on both records. Pending batch
entries use the v2 shape and require the v2 ACP methods when the session is
reopened. Either mode exits with `input_required`, code `6`, and the
pending question entries when it needs an answer. Unanswered optional
questions permit success.

### Temporary side chats

Private stdio clients negotiate both version-1 keys under
`co.grida/side-chat/`. A side chat is an ordinary session forked from its
parent; its ID belongs to the connection that opened it. A parent can have
several side chats open at once; each `open` forks a new one, except that an
`open` repeating the `requestId` of a side chat still open on this connection
returns that side chat again, even at the parent's limit. A client that loses
an `open` reply repeats the request with the same `requestId` to learn the
side chat it opened and close it. The same `requestId` with another parent
returns `side_chat_request_conflict`. Once its side chat is closed, a
`requestId` names nothing and opens a new side chat.

| Method suffix | Parameters and result                                                                                                                                                                                                                                                                                                |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open`        | `sessionId` of an attached parent and optional `requestId`. Fork its committed conversation into a temporary session attached here and return `sideChatId`, `parentSessionId`, `sourceContext`, `compacted`, `omissions`, `temporary: true`, and `imageInput` indicating whether its inherited model accepts images. |
| `close`       | `sideChatId` opened on this connection. Cancel its running turn, stop its processes, remove its data and detach it. Returns `{}`.                                                                                                                                                                                    |

Every session method works on `sideChatId`: `session/prompt`, `session/cancel`,
`_co.grida/session/submit`, queue edits, steer, stop, pause and resume,
questions, approvals, snapshot, history, transcript window, turn summaries and
processes. Live `session/update` notifications are delivered as for any
attached chat. Tools and permission rules are the parent's.

Each side turn's instructions end with the side-chat policy, and its model
context places a boundary message after the inherited history and before the
side chat's own turns. The inherited history is model context only. The side
chat's transcript begins at the boundary: a new side chat's `session/load`
replay, transcript window and `_co.grida/session/history` page are empty
(`latestAnchor` is `null`), and they then show the side chat's own turns. A
history page's `seed` still names the parent the side chat was forked from.
Revision targets are the side chat's own messages; revising one keeps the
earlier side turns in the transcript, now as inherited anchors with
`editable: true`, and the parent's history stays hidden. The snapshot carries
`side: { parentSessionId, temporary: true, unavailable, title?, titleGenerationPending? }`, where
`unavailable` lists `fork`, `side_chat`, `compaction`, `goals`, `subagents`,
`delegation`, `wakeups` and `catalog`. The host refuses each with
`side_chat_fork_unavailable`, `side_chat_nested_unavailable`,
`side_chat_compaction_unavailable`, `side_chat_goals_unavailable`,
`side_chat_subagents_unavailable`, `side_chat_delegation_unavailable` (effort
above Standard), `side_chat_wakeups_unavailable` (`allowWakeups`) or
`side_chat_catalog_unavailable` (catalog entry, organize, delete and its
preview). `compaction` means manual compaction. Automatic compaction can
summarize a side chat's inherited history before its first turn, covering
nothing of its own; the boundary then follows the summary. That summary is
background too, so the side chat's transcript window leaves out the turn that
wrote it. Once the side chat has a turn, automatic compaction no longer
selects it.

A side chat exposes the accepted excerpt and any subsequent generated title
in its own snapshot. While `titleGenerationPending` is true a client can
reread that snapshot to observe completion. The title is kept on the side
chat's own record and is discarded with it.

Side chats live in a catalog scope outside every workspace, so listings,
archive listings and deletion previews never include them. Loading one from a
connection that did not open it returns `side_chat_unavailable`, as does
closing an unknown or closed ID. A close whose cleanup cannot be confirmed
returns `side_chat_discard_pending`, leaves the side chat fenced and open, and
can be retried. A retry after a close whose reply was lost can return
`side_chat_unavailable`: the side chat is already gone. A parent can have at most eight side chats open
(`side_chat_parent_limit`), and a connection at most thirty-two across its
parents (`side_chat_scope_limit`). Closing one makes room again. Deleting a
parent discards all of its side chats; a side chat opening while its parent is
deleted either opens first and is discarded with it, or finds no parent. Disconnect shuts the host down and then
discards every side chat; a host also discards any left by a crash before it
serves.

### One-shot task wake-ups

Private stdio clients negotiate `co.grida/session/wakeups`,
`co.grida/session/cancel-wakeup`, and `co.grida/session/recover-wakeup` at
version `1`. Set `allowWakeups: true` on the identified Submit to offer the
schedule tool for that task. The setting is retained and must agree on input
retries. The host accepts one wake-up for the same task with a delay up to
seven days.

| Method suffix after `_co.grida/session/` | Parameters and result                                                                                                                    |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `wakeups`                                | `sessionId`, `turnId`. Inspect the retained schedule, with its wait ID, time, reason, disposition, and live `armed` flag.                |
| `cancel-wakeup`                          | `sessionId`, `turnId`, `waitId`. Cancel that schedule and return its current disposition. A retry observes the same cancellation.        |
| `recover-wakeup`                         | `sessionId`, `turnId`, `waitId`. Explicitly rearm the pending timer or restore a recorded due continuation through the normal scheduler. |

The timer resolves the exact recorded wait when due and uses normal task
admission and provider authority. `delivered` records the resolution, while
task completion is reported separately. Task Pause holds delivery and Stop
closes it. Cancelling the wake-up makes no automatic continuation. Load,
inspection, and connection setup make no recovery request. Closing the host
releases the live timer, and a new host reports `armed: false` until recovery.

An attached private client can negotiate
`co.grida/session/continue-cancelled-wakeup` version 1 and explicitly continue
the same unpaused, suspended turn through `_co.grida/session/resume`. Add the
exact `cancelledWakeupId` to the normal task, epoch, and journal basis. The
host verifies the cancelled wait and that no interaction still blocks the
turn, then resumes it without delivering the scheduled prompt. Repeat the
same request and basis to observe the claim receipt. A paused turn uses the
ordinary Resume request without this field.

With a trusted native permission profile, an access that requires approval
records its directory, action and scope identities, and a bounded description
of the file operation or command. The reply uses `decision: "approve_once"`
or `"decline"`. The same request identity, revisions and decision replay its
receipt. A conflicting answer fails. Continuation checks the current profile
and resource identities before executing the approved action. One-shot `run`
returns pending `approvals` with `input_required` and exit code `6`.

### Per-chat permission mode

`co.grida/session/permission-mode` version 1 is available only to a negotiated
private supervising stdio connection. It grants no authority by itself. The
trusted launcher enables the available choices. Full access, automatic review
and one-command escalation have independent launch opt-ins.

- `_co.grida/session/permission-mode` takes `{cwd, sessionId}` and returns
  `{sessionId, revision, mode, available}`. An unselected chat starts at
  revision 0 in the trusted launch's initial mode, which defaults to
  `restricted`. Read `available` before offering `approve_for_me` or
  `full_access`. Desktop labels these choices **Ask for approval**, **Auto**,
  and **Full access**, respectively.
- `_co.grida/session/permission-mode/update` takes
  `{cwd, sessionId, expectedRevision, requestId, mode}` and returns the state
  plus `requestId`. An exact retry observes the committed receipt. Conflicting
  request reuse or revision mismatch refuses the change.
- `_co.grida/session/permission-mode/ack` takes `{cwd, sessionId, requestId}`
  and releases an observed change's coordination receipt. Clients retain the
  exact pending change until its outcome is confirmed, then acknowledge it;
  the saved mode remains. Outstanding unacknowledged receipts are bounded.

The update selects the mode for inputs accepted after it in this ordinary
parent chat. Running turns, queued inputs and worker assignments keep their
captured mode through replay and recovery. Child and side chats cannot select
their own broader posture. A running command retains its launch permissions.
Only turns with Full access can drive a terminal launched in Full access. A
reviewed command retry stays confined and uses pipes with closed stdin. Its chat can poll the output or
interrupt it on later turns. The
supervisor can always list and stop the chat's processes.
When the launcher withdraws automatic review, the next permission inspection,
update or new input for a chat with a saved `approve_for_me` selection records
`restricted` at the next revision. An exact retry still returns its historical
receipt. Restoring support requires a fresh user selection to enable review.
Saved Full access is unavailable when the current trusted launch does not
authorize it. Earlier implementations can return `permission_mode_busy` when
work or running processes remain.

With `approve_for_me`, a scoped assessment approves or declines the exact
action. A timeout or failed assessment closes an eligible action. If a request
cannot enter automatic review, the supervising client can receive a human
approval request. Pending rows with `reviewing: true` carry observational
state. A client may answer a scoped wait only after the host hands it off.
Ordinary manual decisions suspend the turn. For a running command, the broker
opens a distinct human-owned wait at handoff and publishes its wait ID. Use
that ID and its observed revisions. Snapshot and catalogue `inputNeeded`
reflect the handoff. The independent configured single-read reviewer retains
its manual fallback and optional `reviewFailure` field.

A pending row can include `reviewHandoff: true` when scoped Auto review
needs a human decision for the exact request. An omitted field supplies no
handoff status. The client shows the status separately from a display reason
and from any review failure or verdict. When the effect carries a
`justification`, use it as untrusted text before the exact action and
scope. Otherwise describe the operation using its typed effect. Resolving
the wait uses its recorded binding and observed revisions.

A command launch reports `managed_network: true` when its restricted process receives
a destination broker. The `terminal` and `finite` flags describe actual input and
lifetime, with an omitted `finite` meaning false. A destination approval effect
carries `network: {host, port}`, as well as
`filesystem` with the captured `disk_read`, `read_roots`, `write_roots`,
`runtime_roots`, `private_temp_write`, `resolved_executable` and
`resolved_cwd`. An ordinary command can carry a shell alias in `executable`
and its captured target in `resolved_executable`. Clients can show both
paths. The effect's `environment_names` lists names only. A client
that cannot present the scope can decline the request. A host offering
per-command escalation can issue a separate `escalated_command` effect. It
carries the exact `command`, `justification`, `cwd`, `executable`,
`environment_names`, `access` and captured `filesystem` scope. Its `network`
is `denied`, `listen`, or `managed` for a retained outbound retry. On a managed
profile, an ordinary confined command emits destination waits directly as it
connects. Each identifies the public host and port and uses the same reply contract. Each destination decision belongs to the running process and
is reused for its later connections. A `listen` effect has a required nonzero integer
`listen_port` and represents incoming TCP and same-port loopback connections.
The command controls its bind address. The listener grant does not include Internet access. Every retry keeps host filesystem
exclusions and can remain live after the turn. A client must be able to present
the captured filesystem and network scope to approve it.
A transcript turn can include `approvalReviews` with bounded action text and
a decision of `reviewing`, `approved`, `declined` or `needs_human`. A review
with a source call includes its ACP `toolCallId` for display. Its matching
tool row can arrive separately. Scoped assessments can carry `riskLevel`,
`userAuthorization`, a bounded plain-text `rationale` and a technical
`failure` when applicable. Approval clears the pending status. A denial or
timeout appears with the action.
Concurrent connections to distinct destinations have independent reviews. A
resolved decision leaves the other pending reviews visible.
The acting model receives the public reason for a blocked action alongside its
tool result. When the assessment input contains private inspection output, the
host supplies a fixed rationale identifying the investigation and decision. This
also applies to failed inspections and observations reused from earlier reviews.
The raw output and the reviewer's own explanation stay private.
An eligible denied assessment carries a `reviewId`. A private client that
negotiates `co.grida/session/reconsider-denial` can select that exact denial
using `sessionId`, `turnId` and `reviewId`. A `recorded: true` reply confirms
the user's instruction to reconsider the exact action. The transcript then reports `reconsidered: true`. Recording it starts no work. Any subsequent
attempt receives a new assessment under the current policy.

Desktop presents an in-app confirmation bound to the exact chat before
enabling Full access. Clients must feature-detect the capability; older hosts
retain their restricted contract. Permission selection is independent of
model/effort defaults and starts no provider call.

### Model-created workers

An opted-in native host can supply general model delegation on ordinary Act
turns independently of effort. These workers are admitted from live model tool
operations, not from the client's settled-parent assignment operation. Each
retains one bounded assignment with its captured native capabilities, model,
reasoning and provider. Existing parent-scoped listing, inspection and rich
activity/conversation reads expose these children; the model's collection
receipts remain separate from client observation. A general worker is reported
as a named child, while independent reviewers keep their review classification.
Its inspection reports the actual captured generation-step limit.

No new client method or authority is implied by seeing a worker. The
[native binding](./rust-core.md#model-initiated-child-work) defines the model
tools and the distinction from manual assignments below.

### Named subagents

A host launched with `serve --stdio --subagents` on an Act launch advertises
each `co.grida/subagent/` operation at version `1`: `create`, `list`, `assign`,
`send-message`, `inspect`, `pause`, `resume`, `steer`, `stop`, `resume-queue`,
and `withdraw`. The client negotiates each one separately and calls the
matching `_co.grida/subagent/` method; all are client-to-agent requests on the
private supervising connection. Every request names the attached
`parentSessionId`. Children have their own stable IDs and history and are
absent from ordinary chat listing and load.

The launch can use any supported native inference connection, including an
anonymous compatible endpoint or a subscription route. Child work retains
the parent's captured provider, model, principal and destination scope. Its
generation-step allowance does not require a provider wire output-token limit;
an unsupported field remains absent. The allowance and local output bounds
do not promise a remote token or monetary ceiling.

| Method suffix after `_co.grida/subagent/` | Parameters and result                                                                                                                                                             |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`                                  | `requestId`, `name`, and `workTurns` from 1 through 8. Returns `childId`; an exact retry returns the original child.                                                              |
| `list`                                    | Optional `afterChildId`. Returns up to 32 `children` with `childId` and `name`, newest first, and `nextAfterChildId` when more remain.                                            |
| `assign`                                  | `childId`, settled Act `parentTurnId`, `inputId`, and text `instructions`. Queues an assignment within the remaining allowance and returns its receipt with `maxGenerationSteps`. |
| `send-message`                            | `childId`, `inputId`, and up to 4 KiB of `text`. Retains informational context for the next assignment without changing execution or allowance; up to 16 can wait.                |
| `inspect`                                 | `childId` and optional `inputId`. Reads an assignment or message, or the current or latest observed assignment, with queue and pause state. Starts no work.                       |
| `pause`, `stop`                           | `childId`, child `turnId`, `requestId`, `expectedSessionRevision`, and `expectedControlRevision`. Stop also holds the child's queue.                                              |
| `resume`, `steer`                         | The same fields under `task`. Resume adds `expectedEpoch` and `expectedJournalPosition`; steer adds `expectedHistoryPosition` and text `instructions`.                            |
| `resume-queue`, `withdraw`                | `childId`, `requestId`, and `expectedSessionRevision`; withdraw nests them under `queue` with a queued `inputId` and releases its place in the allowance.                         |

Observing a child or negotiating durable sessions grants no child control.
Resuming, steering, new messages, and new assignments require the original
verified provider principal and scope; without that continuity a client can
still inspect, retry an existing receipt, withdraw, pause, or stop. The
[native host README](../README.md#run-named-child-work-from-a-private-launcher)
documents allowance and context behavior. ACP's subagent and session-fork work
is under upstream discussion; the host adopts a matching upstream contract when
one covers these semantics.

#### Child activity and conversation observation

Private clients separately negotiate `co.grida/subagent/activity` version 1.
Both read methods below require the attached `parentSessionId`; they do not
attach a child session, start inference, resume work or grant controls. A child
ID or cursor from another parent is refused. Ordinary session load still
excludes children.

- `_co.grida/subagent/activity` takes an optional `afterChildId`. It returns
  up to 32 `children` in newest-creation order, `nextAfterChildId`, `counts`,
  `observedAtMs`, `events` and `eventsComplete`. Each row carries stable child
  identity, name, `kind` (`named` or `review` from retained sponsorship), status,
  `section`, and factual latest turn/time when available. Ready, queued,
  running, paused, interrupted and uncertain work belongs to Active. A settled
  success, failure or cancellation with no waiting assignment belongs to Done,
  even if future allowance remains. Never-assigned children have no fabricated
  activity timestamp. Count snapshots inspect at most the newest 512 children
  and can be reused for two seconds. `counts.complete: false` makes the counts
  lower bounds; later catalog pages remain available beyond that scan.
- The page's `events` describe only its returned children. Stable `eventId`,
  child ID/name, `childTurnId`, `parentTurnId` and `inputId` identify a started
  or finished assignment. `atMs` is the recorded turn start or first settlement;
  finished events also carry their terminal `status`. At most 512 events and
  a bounded serialized response are returned. `eventsComplete: false` reports
  omitted older retained events or byte-bound trimming for those children; it
  is not a claim that unloaded catalog pages have no events. Clients group
  events under the owning parent turn and use the separately negotiated
  activity-order contract below for placement among parent work. Without that
  evidence, relative ordering remains unknown.
- `_co.grida/subagent/conversation` takes `childId` and optional opaque `before`
  continuation. It returns `parentSessionId`, `childId`, `name`, `kind`, `view`,
  `messages`, `turns`, `execution`, `older`, `live` and `observedAtMs`. Messages
  contain actual exposed user/assistant text and bounded tool activity, with
  stable message/turn identities and answer/progress classification. The
  latest page can include actual in-flight text marked `live: true`. Polls
  replace messages by identity; they are not append-only deltas. Each turn and
  the current/latest header carry captured `execution: {model, effort}`.
  Null effort means model default or unavailable legacy evidence, never the
  parent's currently selected effort.

Conversation windows use the existing bounded retained replay: up to 128
records, 256 KiB of displayed text and 32 turns, with an `older` continuation.
Individual displayed text is capped at 64 KiB with `truncated: true`; tool
arguments/results are bounded previews, and hidden reasoning, provider state
and credentials are excluded. Including live messages keeps the total at 128
messages and 256 KiB of text. The serialized response must fit 768 KiB or the
read explicitly refuses. A continuation binds parent, child and retained view;
if an in-flight cut changes, reload the latest page rather than append a stale
page.

In-flight text is a transient host cache, bounded to 128 sessions and 256 KiB
per session. `live.available: false` reports a missing current cache after
restart or eviction; it cannot reconstruct uncommitted output until that
output is published. `live.truncated` reports a cache or page bound. Completed
history remains readable after restart. Closing this observation does not stop
work, and parent deletion retains ownership of child removal.

#### Parent activity ordering

Private clients can negotiate `co.grida/session/activity-order` version 1.
`activityOrder` is an optional positive JavaScript safe integer comparable only
within one `turnId` or lifecycle event's `parentTurnId`. It is a product-host
presentation coordinate, not an execution timestamp or permission grant.

The coordinate describes the first public publication of an assistant text
message, each individual tool call, or a child start/finish event. Text growth,
replacement and tool status changes retain the same coordinate. An empty
tool-only message envelope needs no message coordinate; its calls each have
their own. A text message remains atomic if a lifecycle event arrives between
its chunks. Child completion is the recorded settlement, not later collection
by the parent.

The `_meta["co.grida/session/activity-order"]` slot supplies attribution for
public message/tool notifications, including standard ACP prompt delivery.
It carries the known `turnId` and the exact message or call's order metadata.
Existing live-update and transcript-window metadata also carries these fields.
A call's position must not be assigned to its containing message. When the
negotiated host lacks a fact's retained position,
it instead reports `activityOrderIncomplete: true`; number and incomplete
marker are mutually exclusive. Child lifecycle events carry their own optional
`activityOrder`, and activity pages report `orderComplete` for their returned
events. Child conversation coordinates, when available, belong to the child's
own turn and cannot be compared with the parent's sequence.

Clients merge individual commentary, calls and lifecycle events before joining
consecutive tool calls into activity groups. Duplicate or conflicting facts
cannot establish an order. Missing metadata on older hosts remains valid, but
clients must label events whose placement is unknown rather than sort them by
wall clock or local arrival time. Observation never allocates historical
positions. A later lookup may enrich a previously unknown position only from
an actually retained record. Incremental updates cannot change a coordinate
already held by the view or erase it with an incomplete update. A fresh
authoritative replay can report unavailable ordering evidence; bounded or
unavailable records remain explicit rather than requiring a second client
history store.

The host retains at most 4,096 public fact identities per turn in a private
ledger capped at 2 MiB, with eight ledgers cached in memory. Reaching a bound
or failing validation/persistence leaves new positions unavailable while
preserving known lookups. Resume audits include both history and committed
inference outcomes; a missing causal predecessor disables further allocation
rather than backfilling the past. Parent settlement closes admission of new
message, call and child-start positions. An already recorded child start can
still acquire its matching finish at the actual later publication position;
this never delays execution or assigns an earlier timestamp-derived position.
Session retirement removes its own ledgers.
Recovery and cleanup share a per-pass bound of 256 path entries and 8 MiB;
unfinished cleanup remains pending.

Lifecycle hook inspection uses the `co.grida/session/hooks` operation below.
Hook progress and failures have ordinary tool and notice projections, with
optional attributed detail for the Grida client. Subscribing to those updates
never invokes a hook.

A client capability may be an executor as well as a presentation surface.
For a live editor operation, the native Tool adapter sends the admitted request
to the owning tool host and receives its correlated result. This can use a
negotiated client operation without routing through an MCP server. MCP remains
a separate public binding for agents that consume Grida capabilities externally.
Both paths preserve the [tool-host contract](./tool-host-contract.md).
The direct client executor uses the existing bidirectional connection. The
public MCP adapter exposes a separately enabled authenticated loopback endpoint
for independent callers. These bindings share product operations, while their
wire protocols and connection lifetimes remain distinct.

### Editor surfaces

On the private supervising connection of an Act host, a client that hosts
workspace editors negotiates `co.grida/session/editor-surfaces` version 1, and
optionally `co.grida/session/editor-surface-open` version 1 for presentation.
An identified Submit or Enqueue then carries `editorEndpointId`, the opaque
UUID of the Desktop editor endpoint that owns the workspace view, and may set
`editorPresentation: true` when the open capability is negotiated. The input
retains that binding, including while it waits in the queue, and the turn's
editor tools target only that endpoint. Both operations require Act, a text
prompt with optional editor context, and the negotiated capabilities.

When both peers also negotiate `co.grida/session/desktop-tools` version 1,
new accepted input carries the Desktop product context, including when no
workbench is attached. For an eligible editor binding, the agent requests
its catalog at input acceptance, including for queued input.
`_co.grida/editor/desktop-tools` is a reverse ACP request with
`sessionId`, `endpointId`, `timeoutMs`, `expiresAtMs` in Unix milliseconds,
and `message`, an MCP JSON-RPC `tools/list` or `tools/call` request. An
optional `scope` object can include `svgTargetId`, `contextId`, or
`presentation: true`. Main bounds the operation by the original absolute
deadline and its local relative timeout. The reply echoes the session and
endpoint and carries the correlated MCP reply in `message`.
Each listed definition gives `co.grida/definitionRevision` in `_meta` and a
call repeats that revision in `params._meta`. The agent captures at most 16
definitions and 32 KiB of catalog data. Main rejects an expired request,
unavailable endpoint, or changed definition before dispatch. ACP
cancellation applies to the individual outstanding call. A lost or
uncorrelated reply after an execution request leaves the outcome uncertain.
Accepted input cannot switch to a replacement source or retry its call
through a legacy route.

Peers can also negotiate `co.grida/session/desktop-browser-mcp` version 1.
The modern Browser and browser-enabled Workbench tools use the same reverse
request with `scope.browser: true` for the captured Browser lease. The
Browser-scoped catalog is limited to 24 definitions and 48 KiB. Its
definitions may declare `co.grida/maxInputBytes` (at most 40 KiB) and
`co.grida/maxOutputBytes` (at most 448 KiB) in `_meta`. Definitions without
an override use 32 KiB per direction. A capture with
`co.grida/resultMimeType: "image/jpeg"` can return one standard MCP image
alongside bounded structured metadata. The image is capped at 256 KiB decoded,
with a longest edge of at most 1,024 pixels. Browser call results carry
`co.grida/disposition` in result `_meta`, matching the structured disposition.
Revocation and cancellation discard late replies. If the host cannot verify a
dispatched effect, the result remains uncertain.

Peers can negotiate `co.grida/session/desktop-tool-sources` version 1 to
capture independent source registrations over the same carrier. These requests
set `scope.sources: true`. Every listed definition carries
`_meta["co.grida/source"]` with an `id`, a Main-issued `generation`, and a
task-oriented `description` of up to 160 UTF-8 bytes. A call echoes that
source's `id` and `generation` in the same metadata field along with the
captured definition revision. Main assigns distinct private tool names when sources contribute
operations with the same local name. Existing built-in model-facing names
remain stable. Replacing a source assigns a new generation even when it lists
the same definitions. Calls on the retired generation fail before invocation.
A separate source on the same endpoint can continue to serve its grants.

The source-qualified catalog uses the 24-definition and 48 KiB ceilings.
Main admits source groups to the list in registration order, skipping any
group that cannot fit. A source that retires while the response is queued
is removed without discarding the other listed sources.
The input and result size overrides and optional JPEG result type apply to
qualified definitions under the same per-tool limits. A definition with
`_meta["co.grida/resultDisposition"]: true` requires a matching disposition
in the result metadata and structured content. Source descriptions and these
result declarations convey no execution authority. Retained catalogs keep
their chosen dialect. A peer without source negotiation continues to serve
the earlier catalog and call format.

On private Desktop stdio, peers can additionally negotiate
`co.grida/session/editor-tool-context` version 1. An eligible Act text Submit
or Enqueue can include `editorToolContextId` alongside the editor endpoint.
The host retains the opaque ID with the accepted input. An exact retry keeps
the same capture and receipt. A retry that changes the ID fails. The catalog
and invocation requests carry it as `scope.contextId`. Main authorizes that
reference against the capture's owning attachment, session and endpoint.
Desktop uses it for inspection, opacity, and text operations on the same
editable SVG document, including a mounted slide.
Inherited work receives no live editor-tool context. The local accepted
user message may carry `editorToolContext: true` in the transcript metadata
to indicate a capture was attached. The marker contains no capture identity
or payload. Unsupported peers omit the new fields.

Peers that negotiate Desktop tool sources can also negotiate
`co.grida/session/workbench-file-paths` version 1. The host sends
`scope.workbenchPaths: true` for that catalog and retains the field with
the definitions for invocation. The scope always requires negotiated
sources. Absent this field, the earlier Workbench path and inventory
contracts apply. The external MCP catalogs use their own existing schemas.

`workbench_list_tabs` returns one bounded inventory with the active tab ID,
tab descriptors, and truncation. File descriptors carry workspace-relative
paths. `workbench_show` accepts a typed target. A file target may use a
workspace-relative or in-workspace absolute filesystem path. Browser
availability adds visible browser targets and
`workbench_close_browser_tab`. The model-facing `browser_close` handles
background pages. Previously accepted inputs retain their names,
schema revisions, and grants.

| Direction      | Method                               | Parameters and result                                                                                                                                                                   |
| -------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent → client | `_co.grida/editor/surface-list-open` | `sessionId`, `endpointId`. Returns the same identities with `available`, the `active` path or null, up to 50 `open` paths relative to the workspace root, and `truncated`.              |
| Agent → client | `_co.grida/editor/surface-open`      | `sessionId`, `endpointId`, `callId`, and a workspace-relative `path` with a leading slash. Returns the same identities and `requested`, whether the client dispatched the open request. |

These back the `surface_list_open` and `surface_open` tools. Each reply must
echo its request identities within two seconds; a missing, late, or
uncorrelated reply leaves the tool outcome uncertain. Without an attached
endpoint, listing fails as unavailable and presentation reports
`requested: false` with reason `editor_unavailable`. A `requested: true` result
means the request was dispatched, not that a renderer displayed the file.

The client and agent can negotiate `co.grida/session/browser-tools` version 1
alongside editor surfaces. An eligible Act text input carries
`editorBrowserTools: true` and its exact `editorEndpointId`. Submit and Enqueue
retries using the same `inputId` must repeat the accepted browser opt-in.
Omission is equivalent to `false`. Changing the opt-in returns a conflict.
The reverse `_co.grida/editor/browser-tool` request includes `sessionId`, `endpointId`,
`callId`, `operation`, `arguments`, and a bounded `timeoutMs`. The reply
echoes the three identities and carries `result` with dispatch disposition,
bounded structured data or a domain error, and optional JPEG bytes for a
browser capture. JSON-RPC cancellation closes the outstanding request against
that endpoint. Legacy file requests keep their existing method and schema.

For compatibility with earlier Desktop clients, the client and agent negotiate
`co.grida/session/editor-svg-text` version 1 alongside editor surfaces.
An Act text submission or queued input may carry `editorSvgTargetId` with its
`editorEndpointId`. This is the renderer's opaque capture of the current
workspace SVG selection. The input retains the original capture on retry.
Check-ins have no SVG target.

In bounded transcript replay, the exact local user text message may carry
`svgTextSelection: true` in `_meta["co.grida/session/transcript-window"]`.
This indicates that the accepted input included that binding, even if the
selection has since changed or the editor closed. It reveals no target ID,
path, or text and carries no authority. Ordinary messages and inherited
history omit the field. Older hosts can omit it for any message.

The reverse `_co.grida/editor/svg-selected-text` request carries the exact
`sessionId`, `endpointId`, `targetId`, `callId`, and `expiresAtMs`, with a
`read` or `replace` operation. Replacement requires the opaque revision from
read and at most 4 KiB of valid SVG text. A verified response echoes the four
identities and carries `result`. Applied and unchanged replacement results
report `saved: false`. Unavailable or stale targets supply a domain failure.
Malformed, lost, or uncorrelated replies leave the tool outcome uncertain.

The private supervisor and agent can negotiate
`co.grida/session/editor-context` version 1. Submit and Enqueue may then
include `editorContext` with a `kind`, `surface`, `sampledAt` in epoch
milliseconds, and an object `payload` validated by the supervisor. The two
identifiers use lowercase ASCII letters, digits and hyphens with a leading
letter and a 64-byte limit. The observation has an 8 KiB encoded limit and
bounded JSON nesting. It accompanies nonblank user text and carries no tool
authority. A context part does not extend an editor or browser lease.

The host retains the observation with the input and labels it as observed
data for inference. Identified retries compare the original observation and
sample time. Queue text edits retain them and require the edited text to
remain nonblank. Transcript and queue projections name the observation
without reproducing its payload as user prose. Omit the field if the agent
does not negotiate it.

### Supplemental message context

On private supervising stdio, negotiate `co.grida/session/message-context`
version 1. Submit, Enqueue, and Goal Start accept the optional named
`messageContext` field alongside the ACP prompt. It contains nonblank
`modelText` and an ordered `displayParts` array of up to sixteen entries.
Each entry has a `kind` of up to 64 lowercase ASCII letters, digits, dots or
hyphens starting with a letter, an integer `version` from 1 to 65535, and a JSON
object `data` with nesting bounded to eight levels. The encoded context is
limited to 16 KiB. The host leaves each presentation payload opaque.

The model receives the supplemental text as a separate observed user-role
record. The authored input retains its identity and supplied provenance.
Lifecycle `before_input` checks run once for the accepted authored message.
The supplemental record grants no tool authority. When no authored text or ordinary
resource is provided, at least one display part is required. A context-only
submit uses an empty ACP `prompt` array. Exact retries compare the accepted
context, and queue text edits retain it.

For negotiated clients, `input` and `queued-message` return `displayParts`
outside their ACP `prompt` blocks. In bounded replay the first user text
chunk of its exact accepted local message carries `displayParts` in
`_meta["co.grida/session/transcript-window"]`. A display-only user message
has one empty text chunk. The user text contains authored content, and the
supplemental model text stays out of the transcript. Derived chat history
carries the portable inference material and authored prose, with display
metadata scoped to the original accepted message. A fork through the authored
message retains its associated observations, including when the authored input
contains only display parts.

The private Desktop supervisor can negotiate `co.grida/media/generate-image`
and `co.grida/media/image-route` version 1. For ordinary Act work, admission
resolves the selected image route with `{sessionId}`. The supervisor returns
`{binding, references}` or `null`. Eligible Desktop turns send prompt-only
generation through the bundled FX command. Historical generation records
retain the bounded text prompt and optional background intent. The accepted
input retains the image binding. Queued or resumed work asks for that exact binding
with `{sessionId, binding}`. The generation request carries `imageBinding` with the
session and call identities. Main uses the captured provider, model, and
catalog binding. The retained media service verifies the exact key it will use.
Recovery of work dispatched through the legacy inference route uses the
original operation and matching credential proof when available.
When the accepted input captures a command-readable chat output scope, the
generation request sends `chatOutput: true`. Main returns a receipt for the
published image, including its absolute path and digest. The native host
checks the path against the session's read scope before reporting it to the
model. Requests without `chatOutput` use the legacy Recents receipt.
Cancellation aborts the matching request and preserves uncertainty about any
completed provider work. Confirmed generation without retention ends the turn
with a factual summary before another inference can repeat the request.

A private Desktop supervisor with the FX command host can also negotiate
`co.grida/fx/authored-image-turn` version 1. A fresh foreground Act input can
include `authored: true` when resolving an image route. The native worker
includes that marker on an FX command open only if the proposing inference saw
the latest direct human request in its current turn. The optional
`imageCall` and `imageWorkflow` fields guide routing defaults. The FX broker
validates the planned operation separately.

Main asks `_co.grida/fx/check-authored-image-turn` just before it uses
subscription authority, with the original `sessionId`, `turnId`, `callId`,
`toolCallId`, and `imageBinding`. The reply is `{current}`. A settled,
interrupted, or resumed turn cannot mint a subscription dispatch. A new
human steer must be present in the inference that proposed the command.
Existing receipts remain available through the FX recovery protocol.

Desktop can negotiate `co.grida/media/edit-image` version 1 for host-owned
reference requests and `co.grida/media/reference-workflow` version 1 for
OpenRouter reference workflows through bundled FX. The selected media binding
advertises eligibility independently of text generation. The source preview
can also offer ChatGPT Subscription editing. New eligible Act turns offer the
structured `fx` input of `exec_command` for the bundled `image-reference`
workflow. It takes a prompt and one admitted attachment, Library, or workspace
reference. It is mutually exclusive with shell arguments. The native host
uses the original execution journal and Desktop dispatches FX with the verified
reference in private storage. The legacy generation tools are available to
the host for receipt recovery with their captured definitions and grants.
New model requests omit both legacy tool names. Route discovery and video
retain their own eligibility.

The initial `_co.grida/media/edit-image` request carries the captured session,
turn, invocation and tool-call IDs, the image binding, a private witness,
the edit prompt, and a bounded reference. The reference records its source kind,
opaque ID, SHA-256 and PNG bytes. A workspace reference also carries the original
relative path for the transfer dialog. The witness distinguishes an exact PNG
from a normalized Library raster. Main verifies the bytes and captures the route
before transfer. An accepted Library selection grants transfer of the exact
raster through the scoped reader.

For reference dispatch, Main asks `_co.grida/media/check-image-edit` with the
original scope and witness metadata. The `referenceCurrent` result verifies the
exact running operation, its scope, and the active turn. The optional
`userAuthorizedReference` result verifies a directly supplied attachment or
workspace file named as the source of a direct authored edit request visible to
the proposing inference. When the provider matches the saved preference or
Automatic, this proof replaces the transfer dialog and is checked again before
submission. Agent-selected files and other destinations use the existing
confirmation. Subscription dispatch also requires `current`, which verifies
the committed human-authored basis.
The verified same-turn Library picker receipt can carry its exact selection
across the picker's wait. The witness is valid while the initial request
remains active. `_co.grida/media/recover-image-edit` accepts
the original scope and reconciles its verified receipt. Supervisors negotiate
receipt access separately as `co.grida/media/recover-image-edit` version 1 so a
current worker can reopen accepted work independently of new-work discovery.
Main stages workflow inputs privately and publishes completed results to the
owning chat. Recovery checks or publishes the original FX operation without a
replacement provider submission.

The reviewed OpenRouter PNG profile can also negotiate
`co.grida/media/image-reference` version 1 with both Library operations.
An identified Act input with Library selection enabled can offer
`library_reference_id` in the image workflow. It resolves one verified selection
from that turn's successful Library tool receipt. A missing or stale
selection fails before generation. Historical generation requests send a
bounded `referencePng` to Main. The retained media service verifies the
same provider variant and constructs its inline image input.

With negotiated Library references, `library_reference_id` can also address an
accepted composer reference on the current turn. The worker resolves the
original using the scoped Library read operation and prepares a PNG within the
generation request's existing size limit. SVG remains available for source
inspection and does not supply raster pixels to the image generator.

The same reviewed profile can negotiate
`co.grida/media/attachment-reference` version 1 independently. An ordinary
Act input with one retained PNG offers `attached_image: true` as an
alternative to a Library reference. The worker resolves the exact
submission's retained PNG. Legacy reverse requests supply
`referenceOrigin: "attachment"`. A declined manual confirmation returns a
known failure and keeps the attachment in its original chat. Prior turns,
generic file attachments and other sessions supply no authority to use a
PNG for generation.

The reviewed workbench can also negotiate `co.grida/media/workspace-reference`
version 1. `capture_image_reference` reads one relative PNG path in the
primary workspace through the native file grant. It retains the exact PNG
and returns an operation identity and relative path. The private receipt
holds the retained media identity. The chat model receives no image bytes
from capture.

The workflow's `workspace_reference_id` requires the exact capture
operation from the current active turn. The host checks its grant and
receipt and verifies the retained bytes. Legacy reverse requests supply
`referenceOrigin: "workspace"`, the captured source's `referencePath`, and
the retained `referencePng`. Main includes the original path in its transfer
review when confirmation is required. The image provider receives the captured
PNG bytes as the reference.
The captured version remains available after a source edit. A previous
turn's capture is refused.

The private Desktop supervisor can negotiate `co.grida/media/place-image`
version 1 alongside generation for an admitted workbench. The host captures
the binding for ordinary Act work. A retained generation on that binding
journals a verified owner receipt containing the media identity, MIME type,
length, and SHA-256. Provider history receives the media and source turn
identities and the readable path when available. The receipt also identifies
the storage owner for placement.

`place_generated_image` takes a retained `media_id`, a relative `path`,
and the exact `source_turn_id` when reusing an image from an earlier turn in
the same chat. The reverse request carries the active session, turn and call,
the path, and the verified artifact receipt. Main owns destination review,
workspace and parent identity, retained byte verification, and scoped
publication. It distinguishes a new file, an exact file already at the
destination, a declined review, a conflicting file, and unavailable or
unverified work. Reconnect does not repeat a dispatched placement.

### Lifecycle check inspection

Private stdio clients can negotiate `co.grida/session/hooks` version 1 and call
`_co.grida/session/hooks` with an optional attached `sessionId`. Without a
session it returns the selected trusted policy and no results. With one it
projects current or latest retained check results. `supportedEvents`, `hooks`
and `results` are bounded; a result's `operation` is null when no operation was
admitted. Inspection neither discovers programs nor executes a handler. Trusted
host launch policy owns registration and executable authority. See the
[configuration binding](./rust-config.md#hook-definitions).

### Gateway settlement lookup

On a supervised Gateway connection, negotiate
`co.grida/gateway/billing-status` version 1. The private
`_co.grida/gateway/billing-status` request takes an attached `sessionId`
and the exact retained `turnId`, `operationId`, and `attemptId`.
The worker resolves the dispatch receipt under the captured Gateway scope.
Main reads the current status through its fixed authenticated jobs route.

The worker then asks the client for that job's settlement with the reverse
`_co.grida/gateway/read-job-billing` request. It carries the opaque
`requestId` of the retained dispatch and, for an alternate supervised
Gateway connection, the supervisor-local `routeId` for that scope. The client answers within 15 seconds or
the lookup reports `unavailable`.

A response reports `kind` as `pending`, `unavailable`, or `settled`.
The settled response includes the exact decimal `chargedMills`. An
unavailable receipt can result from a missing dispatch identity, changed
scope, or a jobs response above 2 MiB. Lookup is observational and can be
repeated after reopening. The retained inference evidence stays intact.

With that capability negotiated, a settled turn summary can include
`gatewayBilling` with up to 32 `attempts` and an `omittedAttempts` count.
An optional `review` contains the same bounded fields for the exact funded
review assignment. The parent turn's committed delegation claim determines
the assignment, including when a named reviewer later performs other work.
The rows contain `operationId`, `attemptId`, `kind`, and `refreshable`.
Only a settled row has `chargedMills`. The projection reads retained evidence
for the captured Gateway scope without a jobs request. Desktop refresh takes
one eligible row from the attached latest settled turn and returns the current
observation without changing the original summary evidence.

A client that also negotiates `co.grida/gateway/child-billing` version 1 sees
named-subagent assignments funded under the same Gateway scope. The settled
turn summary's `gatewayBilling` then carries `children`: a page of up to 16
`assignments`, each with `childId`, `inputId`, `name`, input `disposition`, and
that assignment's bounded `billing` rows when retained. `nextAfter` holds the
`{childId, inputId}` cursor to pass as `childBillingAfter` on the next summary
read, and `coverageIncomplete` reports entries the parent's captured scope
cannot account for. A billing-status lookup for a child attempt adds the same
`child` reference and requires both capabilities. The page reads retained
links and makes no jobs request.

### Persistent goal operations

An attached private supervised Gateway client can additionally negotiate
`co.grida/goal/spending` version 1. Goal Start then accepts the separate optional
`maxCostMills` decimal string. The positive amount has at most 18 integer and
18 fractional digits. It captures one retained allocation shared by the parent
and funded children, including compaction. Other provider profiles refuse it.
Each request uses the fixed capped Gateway route with an enforced ceiling;
older deployments cannot fall back to ordinary execution.

Goal inspection adds `spending` with exact decimal strings `maxCostMills`,
`perRequestMaxCostMills`, `chargedMills`, `heldMills`, `remainingMills`, and the
integer `unsettledAttempts`. Charged plus held plus remaining equals the maximum.
The per-request ceiling is the initial amount divided by the initial inference
allowance, rounded down to 18 fractional digits; reclaiming a hold does not raise
it. Capped Goals admit at most 4,096 inference steps. Unknown outcomes retain
their holds, including after Stop. External paid or unknown tool lanes remain
unavailable. Queued input inspection retains the separate captured amount as
`settings.goalMaxCostMills`; retrying an accepted input cannot create a new
allocation. A worker unable to interpret that captured policy refuses execution.

Negotiate each `co.grida/goal/` capability at version `1`. The methods apply
to an attached session. Start accepts the same ACP prompt parts as Submit
and captures settings for the original request. Generated work retains the
original authority and selected settings and carries no new user message.

| Method suffix after `_co.grida/goal/` | Parameters and result                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start`                               | `sessionId`, `inputId`, ACP `prompt`, and `goal`. Supply `objective` with `description` and `criteria`, and optionally `allowance` with positive `work_turns` and `inference_steps`; an omitted allowance receives the product default of 8 work turns and 64 inference steps. Set `automatic` to `true` inside `goal` to authorize later work. Returns the retained submission receipt. |
| `inspect`                             | `sessionId`. Returns `revision`, `stateRevision` and the bounded goal state, including its `basis`, status, allowance and held reservation. This does not claim work.                                                                                                                                                                                                                    |
| `control`                             | `sessionId`, `requestId`, `expectedSessionRevision`, `expectedStateRevision`, `basis` and `change`. Actions are `pause`, `resume`, `clear` and `revise` with a replacement `objective`. Returns the original session and state revisions and any affected turn's journal position.                                                                                                       |
| `recover`                             | `sessionId`. Reconsiders eligible work after a host restart. An interrupted dispatch remains bound to its original turn.                                                                                                                                                                                                                                                                 |

Start accepts the request as a queued input, also while a turn runs, other
input is queued or admission is paused. The goal begins when that input is
admitted in queue order: its first reservation, allowance and spending
ceiling apply then, and an idle chat with an open queue admits it at once.
Until then `inspect` reports no goal. A session holds one goal at a time:
Start returns `session_goal_exists` while a goal is active, blocked or holds a
reservation, and `session_goal_queued` while another goal start waits in the
queue. Effort, named-child, wake-up, hook and spending rules are checked when
Start is accepted. Automatic follow-ups wait behind queued user prompts. Their
acceptance, exact claim, and resource reservation commit together. Repeating
the same start or control preserves its receipt.
Before the first claim, queue and input inspection return the captured goal
under `settings.goalStart`. A queued start is reordered, withdrawn and kept
across a restart like any queued input, and waits for `resume-queue` when
admission is paused. Use the exact queue withdrawal to remove it. Replacing a
queued goal with a generic prompt returns `queued_goal_requires_withdrawal`.
Pause and Resume can reacquire the same suspended turn. Revising or clearing
an active goal cancels its reserved turn without discarding its uncertainty.
Clear an active or blocked goal before replacing an earlier message in the
same chat. A separate fork carries no goal authorization.

Private Goal Start can set `allowWakeups` to `true` with the same wake-up
capabilities as Submit. It applies only to the first Standard Act reservation.
An exact input retry keeps the original opt-in. A due check-in continues the
same Goal turn under its reserved steps. Goal Pause holds delivery, including
after a restart, and Goal Resume releases that hold. A cancelled check-in
requires the existing explicit cancelled-wakeup Resume. Goal recovery does
not continue it automatically. Automatic later Goal turns omit the opt-in.

For a funded review, the trusted private launch must support subagents and
the client must negotiate `co.grida/session/effort` version 1. Goal Start
accepts optional `effort` (`standard` or `ultra`), defaulting to `standard`.
Here, funding reserves inference steps; monetary spending is a separate
negotiated capability. All supported native inference connections can supply
the reviewer through the parent's captured execution.
Ultra requires at least three total inference steps. Its active reservation
includes a two-step child share in `reservation.child_inference_steps`.
Automatic continuation with fewer than three steps remaining uses Standard
and keeps the remaining Goal allowance. Reusing an accepted input ID requires
the same effort. While a funded turn owns work, use the ordinary task
Pause, Resume, or Stop operations. Goal-specific state controls return
`goal_use_task_controls_for_funded_review` in that case.

An attached private client can negotiate `co.grida/goal/named-child`
version 1. With Ultra and Act, Goal Start accepts `goal.named_child` for
one existing named child of the parent session. The choice is fixed for
that Goal. An eligible later reservation carries the same identity.
The Goal inspection reports `namedChildId` and the reservation's
`named_child` when present.

The existing review operation claims one exact assignment in that child
using the same funded share. Admission consumes one unit of the child's
ordinary allocation and rejects a competing use of the same share.
Controls and reconciliation follow that exact assignment. Later ordinary
assignments keep the child's conversation and their own accounting.

If a review is unsettled when the parent finishes, Goal inspection keeps the
held reservation and `uncertain_steps` records the attempts observed so far.
Inspection projects `effort: "ultra"` when the original Goal Start captured
Ultra. A private launch that supports effort can also negotiate
`co.grida/goal/funded-review` version 1. Use the exact `control` basis and
`change: {"action":"reconcile_review","turn":"<reserved turn ID>"}` to
account for an idle held review. It checks both recorded outcomes, preserves
the original turn account, and returns the same receipt on exact retry.
If either outcome is still unverified, it returns `goal_review_still_held`
and keeps the reservation. This control starts no work, including after
restart or after the goal has been cleared. Goal Recover can also account for
late settled work for headless clients.

To use person-confirmed completion, negotiate
`co.grida/goal/confirm-completion` version 1 when starting the goal. Goal
inspection may then include `review` with a status and the candidate's
`basis`, `turn`, and `summary`. A pending review stops automatic
continuation. After the person checks the result, use the existing `control`
method with `change: {"action":"confirm_completion","turn":"<candidate turn>"}`
and the exact current revisions. The resulting goal retains the confirmed
candidate and request identity. This control uses no inference allowance.

## Preserve lifecycle meaning

In v1, `session/prompt` completes with the turn's stop reason. It cannot return
early solely to acknowledge durable acceptance. In v2 Draft, prompt acceptance
and subsequent foreground state are separate, and idle can coexist with
background work. The adapter preserves the selected version's semantics.
[V1 prompt turn](https://agentclientprotocol.com/protocol/v1/prompt-turn),
[v2 overview](https://agentclientprotocol.com/protocol/v2/overview).

The durable extension can submit identified work and return its committed
acceptance, then observe its outcome. This and standard prompt delivery enter
the same Sessions service. A client chooses one submission path for an input.
It never sends both to start the same task. RPC IDs correlate connection-local
calls. Durable input, turn, interaction, and operation IDs retain their internal
meaning and are exposed only as specified by the extension.

Question and approval delivery can hold an ordinary ACP prompt or interaction
RPC while an engine worker is suspended. Connection loss disposes that RPC, while retained work
follows the host lifetime contract. A capable reconnecting client receives a
fresh delivery of the same durable interaction. Human think time requires no
live model request or occupied worker.

A standard-only client receives only supported interactions. If execution
discovers a required interaction that the client cannot deliver, the host
safely suspends work and returns an error to the pending `session/prompt`, with
a useful explanation and recovery information. It sends no unadvertised
elicitation and assumes no standard ACP capability-error code. A capable client
can resume the retained work. Unresolved work cannot produce a successful
completion result.

Standard cancellation keeps the selected ACP meaning. A resumable pause uses
the negotiated pause operation. Tool display status never proves rollback or
that an external effect stopped. Authoritative operation outcomes and late
receipts remain inspectable through the durable contract.

ACP replay also has its own retention and identity rules. The v2 draft permits
non-persisted messages and does not guarantee all entity IDs across restarts.
Our durable receipts, retention, cursor gaps, and resynchronization rules remain
explicit guarantees of the Grida profile. [V2 session setup](https://agentclientprotocol.com/protocol/v2/session-setup).

## Transport and authority

The host serves standard newline-delimited ACP over stdio. Its authenticated
loopback WebSocket binding carries the same ACP vocabulary, with independent
client connections and explicit local authority and origin rules.
The reviewed standard specifies stdio, while remote transport is under review.
[ACP transports](https://agentclientprotocol.com/protocol/v1/transports).

Transport capabilities describe supported exchanges. Host authorization still
controls who may read a session, mutate configuration, answer an interaction, or
use a filesystem/editor capability. Additional workspace roots express session
context, and each actual access still needs its grant. A reconnecting observer
does not gain execution ownership.

An authenticated shared loopback client can negotiate approval inspection and
attach to a session. The private supervising stdio channel is the approval
writer. The working directory selects a matching native workspace profile
supplied at launch. It carries no filesystem authority on its own.

### Supervised provider egress

A host launched with `serve --stdio --supervised-provider` has no direct
network client for model requests. The supervising client negotiates
`co.grida/provider/egress` version 1, and the native adapter sends each
prepared provider request to it over the private pipe.

| Direction      | Method                        | Parameters and result                                                                                                                                                                                                                             |
| -------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent → client | `_co.grida/provider/exchange` | An exchange `id` and an `action`. `open` carries `target`, `headers`, `timeoutMs`, `maxResponseBytes`, and the first base64 body chunk in `initial`; `append` adds a chunk; `dispatch` sends the request; `read` returns the next response chunk. |
| Agent → client | `_co.grida/provider/cancel`   | Notification with the exchange `id` when the attempt is dropped or cancelled.                                                                                                                                                                     |

Replies report `accepted` for an open or append, `ready` with `httpStatus`,
optional `requestId`, and optional `retryAfterMs` after dispatch, `chunk` with
base64 `data` of at most 32 KiB decoded, `end`, `stream_disconnected`,
`unavailable`, or `interrupted`. A `stream_disconnected` read reports a failed
response body after a successful HTTP status while the exchange was still
authorized. It supplies evidence of a closed stream and leaves dispatch and
usage accounting intact. Cancellation, revocation, local limits, and a lost
supervisor reply use the existing interruption path. Request bodies are at
most 8 MiB, uploaded in 64 KiB chunks;
responses are at most 4 MiB within the caller's limit, and an exchange lasts at
most 120 seconds. A stored credential is revalidated after upload and before
dispatch. The client authorizes the exact route before dispatching. Any failure
before `dispatch`, or an `unavailable` reply to it, means the request was not
sent; a lost or invalid reply to `dispatch` or during reading leaves the
attempt interrupted. Desktop's Gateway
profile uses the same pipe and attaches its short-lived grant at dispatch.

#### Selecting a provider for each input

The private supervising client may also negotiate `co.grida/provider/routes` version 1.
One native host then owns the store, turns and queue while different accepted
inputs can use different provider connections. The agent asks the supervisor
to resolve the input's saved choice with `_co.grida/provider/resolve`.
Its parameters are the saved `connectionId` (null selects the configured
default) and the exact `model`. Only the supervising client supplies an
endpoint, custody configuration or Gateway/subscription scope. For a stable
ChatGPT Subscription preference it returns a `chatgpt` descriptor with
`capturedConnectionId`, the exact opaque ID for the resolved sign-in and
canonical model. The worker preserves this separately from the visible saved
preference. Queue dispatch and recovery use the exact connection ID. A
captured `retainedWireModel` requests the
exact provider selector accepted with the input. This includes
`retainedImageInput` and, for an accepted faster response, `retainedSpeed`
(`fast` or `ultrafast`). The supervisor revalidates
the original connection and the native host checks the returned binding.

Every successful ordinary selection response carries the same model and a supervisor-local
`routeId` UUID. The `kind` determines the remaining fields.
Provider descriptors can include `contextWindowTokens`, a positive safe
integer for the resolved model binding. For a reused launch, the host
already has the corresponding private `--supervised-context-window-tokens`
value when supplied by the supervisor. This capacity affects compaction and
usage reporting. The captured connection, credential and model continue to
govern execution.

Private supervisors can independently negotiate
`co.grida/provider/prediction-route: 1`. A [composer prediction](#composer-predictions)
adds `purpose: "composerPrediction"` to the request. The `connectionId` and
`model` identify the completed turn's selection. For an alternate foreground
route, `sourceRouteId` identifies the exact supervisor-issued handle for that
selection. Its absence identifies the worker's original launch, including a
named launch. The supervisor verifies the source handle, connection and model
together before resolving an economy model under that account. The response
supplies the verified prediction model and route under the same account.
Desktop issues a separate route for each supervised prediction, even when it
uses the foreground model. Turning predictions off revokes that route and
leaves the foreground exchange available. A fixed worker can negotiate this
operation while keeping its original foreground model.

| Kind      | Fields                                                                                                                                                                                                                        |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `launch`  | Reuses the process launch configuration and its existing provider exchange.                                                                                                                                                   |
| `http`    | `endpoint`, `protocol`, and applicable native provider settings: `maxOutputTokens`, `credentialHome`, `configuredEndpointKey`, `compatibleOutputLimitField`, `llamaCppInputCount`, `reasoning`, and `imageGenerationBinding`. |
| `gateway` | `endpoint`, `scope`, optional `maxOutputTokens`, and `gatewayBilling` when the supervisor can read billing for this exact scope.                                                                                              |
| `chatgpt` | `endpoint` and `scope` for the subscription connection.                                                                                                                                                                       |

For `chatgpt` and built-in OpenRouter or Vercel `http` routes, the supervisor
may supply `wireModel` and `imageInput`. The native adapter sends that exact
selector and enables image input only when the selected adapter supports it.
The canonical model remains the identity in session settings and turn history.
The equivalent private launch arguments are `--supervised-wire-model` and
`--supervised-image-input`. Older supervisors can omit both fields.

For alternate routes every provider exchange action and cancellation includes
the `routeId`. Image generation and Gateway billing reads also include this
identifier when using an alternate route. The native host checks the selected
adapter, captured model and credential authority. The supervisor checks the
registered route before using its credential or executing an optional callback.
Both sides must support a capability before an input can capture it.

An accepted input retains the durable selection and authority. Queue dispatch,
resumption and recovery resolve that choice again on the current private pipe.
Route UUIDs have process lifetime and never enter the journal. A missing or
changed authorized route leaves the input available for explicit recovery.
Clients without this extension retain the single-provider launch contract.

### Configuration operations

Trusted clients can negotiate `co.grida/config/inspect` and
`co.grida/config/reload` to inspect the active context settings or load a
revision of the global configuration file. Already accepted inputs keep
their captured settings.
[Agent configuration](./rust-config.md#shared-host-operations)

## Compatibility acceptance

- Drive ordinary sessions with a standard-only ACP client, including streaming,
  tools, supported permissions, cancellation, and unsupported optional features.
- Drive the enhanced Grida client through acceptance, duplicate retries,
  queue/steer/pause, interaction redelivery, and restart recovery. Compare the
  persisted outcome with the ordinary core contracts.
- Render specialized progress, media, and child views alongside their standard
  fallback. Verify actual Desktop interaction separately from message delivery.
- Exercise slow consumers, bounded frames, connection loss, unknown extensions,
  denied access, and protocol-version mismatch through the built executable.
  Include an oversized unterminated stdio line and too many outstanding calls.
  Reject or detach before allocating an unbounded frame or queue.

Built-executable fixture tests cover standard text streaming, cancellation,
replay, negotiated queue and task controls, stale credentials, independent
loopback clients, and bounded stdio delivery. Desktop rendering and interaction
have their own acceptance evidence, recorded with each feature in the
[feature catalog](../../../docs/agent/features.md).
