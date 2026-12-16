# agent-kit-store-sqlite

SQLite implementation of durable session acceptance, claims, controls, and the
shared execution journal. It accepts an explicit database path in an existing
application-owned directory.

The adapter uses WAL with synchronous FULL commits. Session metadata, immutable
submissions, request receipts, and individual turns have separate records. A
turn commit updates that turn and any terminal session disposition in the same
transaction. Earlier turns are retained independently.

## Schema and opening

The database carries this store's SQLite application identity and schema
version 7. Opening an empty database installs the schema in one transaction.
Opening a version 1 database verifies the original schema and owner profile,
then adds the conversation catalog in one transaction. The upgrade recovers
catalog membership from session configuration. Version 1 did not record
message timestamps, so those conversations have an unknown message time until
new activity arrives. Version 2 upgrades add a durable read position per chat.
Existing history starts read. A newly settled final reply records its ID in
the same transaction as the turn outcome. Acknowledging its displayed revision
or marking it unread updates only that position. Version 4 retains context added while a session is idle, anchored after the last turn in the current history view. Adding context does not claim a turn.
Version 5 retains a private context checkpoint per chat. Compatible review
sessions can resume the last committed checkpoint. A parallel branch retains
its initial snapshot through a restart, even when the shared checkpoint has
advanced. Answering or withdrawing its wait releases that private seed. Closing
the turn releases any remaining seeds. A changed history view or compatibility
scope discards incompatible observations. Deleting the chat removes its
checkpoint. Version 6 adds queue checkout and transfer records without
rewriting existing submissions. A checkout retains its queue rank and capacity
while admission skips it. Transfers retain the source input and recipient turn
alongside the same transaction's journal contribution for live steering.
A suspended turn can also reserve a transfer against an exact pending
wait. Only that turn's resumed driver can publish it, in acceptance
order, alongside the resumed step. Retirement leaves the original
receipt without a runnable queue entry.

Version 7 protects the origin of messages from other chats, including
accepted input awaiting its first journal entry. A writer verifies the
version 6 layout and advances the version in one transaction. It leaves
the stored bytes and fingerprints intact. A read-only catalog can still
inspect a version 6 workspace without upgrading it. Older binaries refuse
the upgraded database. Unrecognized
schemas, other applications’ files, and non-empty files at version 0 are
refused unchanged.

The database records the owner projections it was created with: whether it
keeps a catalog, tracks public conversations and links submissions to source turns. Reopening it
with a different set is refused with `store_profile_mismatch`, so a session is
never admitted without the catalog placement or link its owner relies on.

The optional public catalog records the owner's group and projected message
activity in the same transaction as session creation, input acceptance or
history publication. Its creation and message-time indexes support bounded
pages within one group and across groups. Recent pages use descending message
time, then ascending session ID for ties; undated conversations follow the
dated rows. A cursor retains the observed sort value, so an updated or deleted
anchor still identifies the same boundary. Refresh the first page to see chats
that moved ahead of that boundary. Catalog reads require no transcript,
provider or execution ownership.

`CatalogReader::open(path, false)` opens an existing conversation database
read-only while its writer is active or after it closes. A missing file
returns `None`, and versions 1 through 5 return
`catalog_migration_required`. The caller authorizes the store and conversation
group for each request, including use of a particular bucket or input ID.

- `list_bucket(group, bucket, order, after, limit)` reads 1 to 32 entries
  using the creation or message-time index and an exclusive observed anchor.
  The regular list, unread summary and read-position updates stay in bucket 0.
- `observe(group, session, input)` checks group membership directly in the
  same snapshot as the catalog record, session revision, admission hold,
  history view, latest turn and optional input disposition. A missing,
  foreign or private conversation returns `session_catalog_scope_mismatch`.
  An unknown input in an admitted conversation returns no input. The reader
  checks the exact turn lease for liveness. Its head exposes status, control
  and journal positions, and pending request schemas. Configuration, driver
  state, input text, wait bodies and the settlement account stay private.
- `observe_with_replay` reads those facts and a bounded replay window in
  one transaction. If the writer commits a reply during replay, the next
  observation sees that reply and its corresponding turn state together.

`ObservedTurn.pending_request_fingerprint` identifies pending requests in
a session and turn. Answered and withdrawn requests are excluded. The
fingerprint is absent for an empty set.
An observer can distinguish successive requests of the same schema without
seeing their IDs or contents. The fingerprint stays the same through journal
progress, suspension and recovery while those requests remain pending.
Check the turn controls and request schemas separately for eligibility.

Only a turn started in the current history view can supply `latest`. A
revision can leave a retained prefix and older receipts while that field is
empty. Match the requested input's turn to `latest.binding.turn` before
attributing its outcome. A completed receipt alone says nothing about the
current view. For displayed messages, use the bounded replay window and
match the view, turn and journal position. Neither observation changes read
state, reserves a queue slot or acquires an execution lease.

Deleting a session inserts its retirement and removes the session row. Its
turns, parts, messages, submissions, links, receipts, history views and
context replacements are removed with it by foreign-key cascade, as are links
from other sessions to its turns.

A turn is stored as a small head row, one row per operation, history record and
commit receipt, and each conversation message once per session under its digest.
A model call's request and outcome refer to those messages rather than repeating
them, so a turn's stored size grows with what it adds rather than with the
square of its length. A commit encodes and writes only the parts that differ
from the store's previous write of the turn. The store keeps that previous
state in memory: a write inside a transaction is staged and becomes the
remembered state only after the transaction commits, so a rolled-back or
abandoned write is never read back. The execution store is the only writer
of turn rows, so the remembered state always equals the stored rows. Edit the file
only while no store has it open. Reading assembles the same state, so
recovery, identity and evidence checks are unchanged. A store keeps at most 16
unsettled turns, within the largest assembled size of one turn, and releases
the least recently used first.

A lease's control reads, session inspection and claim receipts read a turn's
head and its stored history length rather than assembling the turn, so
watching controls or inspecting an idle session costs the same however long
its turns grew. Inspecting one turn assembles it and refuses malformed
stored data.

One execution store holds an exclusive operating-system lock for its lifetime.
Store clones and bound journal handles share that owner. Another execution store
must wait until ownership is released. A separate catalog client can read
indexed metadata, read bounded history in its authorized conversation group,
or update the read position for an authorized chat. A group-scoped history
read verifies membership and derives the transcript page and its facts in one
SQLite snapshot.
Different sessions execute independently
while short database transactions serialize. Database I/O runs on blocking
workers. The host needs a Tokio runtime to poll asynchronous operations.

An optional bounded driver-state envelope has its own revision and is carried
into each claimed turn. State changes share the transaction with an exact
active-turn control or a turn journal commit. The committed revision appears
in the receipt. The adapter preserves the driver's bytes without interpreting
its policy.
Conditional submission keeps ordinary input identity while fencing admission
at the observed session revision. A new claim can reserve driver state in the
same transaction that claims the input and issues ownership.
`submit_and_claim_preserving_driver_state` accepts one new input and claims
its turn atomically. The request must select just that input at the observed
session revision. An active turn, paused admission, queued input or checkout
prevents insertion. The new turn inherits the existing driver snapshot and
its revision. An exact retry with both original arguments returns the turn's
current view without issuing another lease, even after restart.
Derived driver controls bind an opaque caller intent before computing the new
state. An exact retry returns the original receipt even after later changes.
`control_turn_with_driver_state` derives the opaque change from the locked
snapshot and records the ordinary turn directive under its original request
identity.

`claim_from_operation` atomically creates a session, accepts its first input,
reserves its opaque driver state, and claims its first turn. It requires an
owned source turn with the captured open control revision and the exact
running tool invocation and attempt. The destination session must be absent.
The caller supplies stable destination identities across competing source
operations. Each source operation can record only one destination.
An exact repeat observes the committed destination turn even after the
source owner has released its lease. Repeating a claim never issues another
lease. Recovery of released work remains explicit.

`control_operation_pair` applies a source turn control in one transaction with
an exact claimed destination control, a check that the claimed destination
turn has settled, or a check that the supplied deterministic session identity
is absent and unretired. The absence check proves only that identity is
available. The caller chooses the same destination identity for competing
claims. The store preserves opaque driver state and issues no lease.
Exact retries return the original pair receipt even after later controls.
`operation_pair_receipt` reads a committed pair by its original source control.
`control_receipt` reads the ordinary control receipt, and `claim_receipt`
observes the turn of an exactly repeated claim, both without issuing a lease. An independently
recorded control cannot be joined into a pair later.

A paused, suspended turn resumes with its pause lifted in the same
transaction that issues the new lease. `resume_with` reclaims an exact paused turn with one opaque driver state
change or one related destination control or observation. Both changes
commit before the source lease is returned. Reopening the related turn
requires a committed paused suspension and release of its previous owner.
The related turn still needs a separate claim. `resume_receipt` observes the
source turn and retained related control by the original claim request.
Repeating a committed claim never issues a new lease.

The optional owner-defined catalog projects immutable session configuration
into a scope fingerprint once, at creation. A configuration the owner does not
recognize is in no scope. A scoped page returns at most 32 entries
from an owner-selected bucket in reverse creation order. Its anchor must
already belong to that scope. An entry has an optional bounded display label
and its own revision. Updating it leaves execution and history unchanged.
An update or deletion at a stale entry revision is a conflict to reload and
retry.

`catalog_record`, `scoped_catalog_record`, and `list_catalog_records` add a
read-only `latest_turn_activity_ms` fact alongside the writable `CatalogEntry`.
For the latest retained local turn by execution ordinal, it is the first
settlement time when recorded and otherwise its start time, in wall-clock
milliseconds since the Unix epoch. A session without local turns has no value,
including one with queued input or inherited history only. This is a retained execution fact;
it does not order or authorize work, identify the latest message, or measure
catalog creation or organization. Renaming, moving buckets and exact retries
leave it unchanged. Reopening preserves it.

The record page keeps the catalog's 32-entry bound, creation order, scope and
cursor rules. It adds one lookup per returned entry through the existing
session/ordinal turn index, reading just the timing columns. It reads no
configuration, queue, turn snapshot or transcript, and does not read timing
for the lookahead entry. The scoped record checks scope before reading timing;
the unscoped record requires its owner to authorize the session identity, as
with `catalog_entry`. `replace_catalog_entry` still accepts only catalog
metadata, so an observed timestamp never becomes a write precondition or an
authoritative write input. These projections add no schema, clock or write
behavior.

An optional owner projection links an immutable submission to an exact retained
source turn in the acceptance transaction. A linked source turn must be
retained, or the submission is refused. Reads are bounded and require the
source session and turn, and a linked input's current disposition determines
whether it has a turn to inspect. Deleting either side removes the link.

A live lease blocks recovery of its turn. Dropping it makes interrupted execution
eligible for an explicit recovery request. Reopening the database preserves the
turn's operations and outcomes, and recovery advances its writer epoch. Inspection
reports state without starting or resuming execution. Explicit recovery can
also reacquire a released cancelled suspension to record its final disposition.
Cancellation remains active during that recovery. The adapter supplies no
clock-based takeover.

`active_turn_page` lists at most 32 active session and turn identities in
ascending session order without reading snapshots or acquiring leases. Its
cursor is the last returned session identity, even if that session is later
removed. Pages reflect each read rather than a frozen snapshot; a caller must
recheck an identity before acting and restart a pass to observe concurrent
insertions behind its cursor. Malformed stored identities fail explicitly.
The partial active-session index makes each page an indexed traversal.

`session_page` lists at most 32 stored session identities in ascending identity
order, across every catalog scope and bucket, including sessions outside the
catalog. It reads only identities through their existing unique index: no
configuration, driver state, queues, turn snapshots or leases. Its cursor is
the last returned identity when another row exists; an empty or final page
has no continuation. The cursor is a value and need not name a session that
still exists. Pages reflect each read rather than a frozen snapshot. Recheck
each session before acting and restart a pass to observe insertions behind
the cursor. Malformed stored identities fail explicitly. Host-specific policy
and any coordination needed while acting on these observations remain with
the caller.

On Unix, the parent directory must exclude group/other access. Database and lock
files use owner-only permissions, and existing symlinks or hard-linked files are
rejected. Other platforms rely on the host's application-directory access policy.
The lock file is retained so its identity remains stable across opens.

`SqliteStore::open_in_memory` keeps the same session, lease, and journal
contracts in one memory-only database. Its state lasts only as long as a
store clone or bound journal remains alive.

A session admits at most 256 queued inputs and 32 MiB of encoded pending payloads.
Each input uses the core's bounded versioned envelope. A single turn's stored rows
are limited to 64 MiB, and the state a reader assembles from them to 512 MiB.
An over-limit write is rejected before its transaction commits.
These bounds are storage admission limits. Retention and cleanup policy belong to
the host.

Acceptance positions remain immutable while queued work has its own ordering.
Replacement and withdrawal preserve original payloads and dispositions.
Their controls, queue updates, and receipts commit together. A submission's
disposition is one recorded state, and the schema ties its queue order, turn
and replacement to that state. An accepted submission is its own retry
receipt. The same identity and content return the original acceptance, and
the same identity with other content is `request_identity_reused`.

An identified follow-up additionally binds the caller's original intent and
optional target. `try_steer_input` checks the exact running turn and a pure
caller predicate against its latest journal. A successful contribution,
immutable input, transfer link and receipt commit together without occupying a
queue slot. An unavailable target returns no receipt and writes nothing. The
caller can prepare independent work outside the transaction and accept it with
`queue_follow_up`, preserving any admission hold. `input_with_follow_up` reads
the current disposition and original delivery decision together. A later edit,
transfer or claim leaves the decision unchanged. Ordinary submissions and
follow-ups cannot reuse one another's input IDs.

`try_hold_input` compares the suspended turn binding, journal position,
controls and open waits in the write transaction. It allocates a position
and records a transfer and receipt without changing the visible session
revision. A new reservation checks the turn's transfer count and encoded
bytes against the same limits as the queue, independently of queue usage.

The active view reads its retained prefix and committed local records in
append order. A before-turn revision references a closed same-session view
through its retained boundary, reusing original turn rows and their IDs.
Existing materialized seeds remain readable. Older native builds refuse to
read a view that uses the new reference format. A historical read before a turn
selects the view that originally owned that turn. Projection reads the retained
snapshots without modifying them or acquiring a lease. It returns an explicit
limit error if the result exceeds 4,096 records or 8 MiB encoded, or the scan
exceeds 4,096 turns or 128 MiB of stored snapshots.

`retained_history_with` also exposes seed provenance, view identity and committed
journal positions. A seeded session can capture the committed view of a running
source and retain the materialized prefix independently. Revising history requires
an idle session and an empty queue. The new view and replacement input commit in
one transaction, preserving admission pause, previous views and turn snapshots.
Creation and revision use a committed history basis and return their original
receipts for exact retries.

The history basis covers the view, seed and every scanned snapshot, including
later evidence recorded for an older turn. Session inspection keeps reporting
the latest retained execution. The selected history basis identifies the latest
turn in that particular view when one exists.

An unprompted claim uses the same lease and retained journal as a submitted
turn. The initial checkpoint and exact model-context basis are committed with
the claim. An owned successful turn can install one context replacement by
matching its retained outcome and covered history. Model reads select the
latest eligible replacement from a turn in the selected history, then the
remaining retained turns. Transcript reads and queued submissions retain their
existing records.

A bounded context-prefix read can return an older complete-turn prefix when
the ordinary context projection would exceed its record, byte or snapshot
scan limit. It identifies the last projected turn. Claim and installation
verify the exact basis, including later turn heads, without assembling the
omitted snapshots. The basis read still enforces turn and head scan bounds
and refuses malformed turn identities. An eligible idle annotation can mark
the coverage boundary when the preceding replacement already covered its
anchor turn. A through-turn read requires a boundary represented in that
same model context. Before automatic recovery from a projection limit,
the prospective replacement can be checked against the same limits with
room for the bounded summary and its durable maintenance head. An installed
standalone maintenance turn with no published history contributes its head to
model reads while the turn is in the context window. Idle annotations remain
eligible at the coverage boundary even when it excludes that head. The retained
operation snapshot remains available to transcript replay and other full readers.

Caller-owned pure projections can inspect a committed turn or transform each
turn's history within those bounded reads. They acquire no execution lease.
A turn view reports its history position, and a history contribution or
answer-with-contribution applies only while that position is unchanged.
External answers and history contributions are rejected after cancellation,
while the turn owner can still record already-observed outcomes.

## Delete an idle session

`delete_idle` removes one saved session conditionally and retires its identity.
A `DeleteSession` names the session, its owner-defined catalog scope, a stable
request identity, and the observed session and catalog revisions. In one
immediate transaction the store checks both revisions, requires no active turn,
no live owner and an empty queue, and runs the owner's pure checks over the
session's configuration and driver state and over each retained turn within
the history scan bounds. It then records the identity in `session_retirements` and removes the session
with every row it owns. A retired identity cannot be created again
(`session_identity_retired`), and an absence check for a deterministic
identity treats it as taken.

An exact retry returns the original `SessionDeleted` receipt without
rechecking retired state; `deletion_receipt` reads that receipt. A changed
revision or a request reused with different content is a conflict, and a busy
or queued session is refused with `session_deletion_requires_idle` or
`session_deletion_requires_empty_queue`.

`delete_idle_with_dependents` also retires a reviewed family. The caller first
reads `retirement_dependencies` for an owner-defined dependent scope, which
returns at most 128 sessions and a basis over their membership and revisions,
and passes that scope and basis in `DeleteDependents`. The deletion fails with
`session_deletion_dependencies_changed` if the basis moved; otherwise every
dependent must be idle and pass the owner's checks, and all are retired in the
same transaction.

`discard` removes a temporary session without those conditions: its turns may
be unsettled and its queue nonempty. The caller names the session's
owner-defined scope, which must still match, and no live writer in this process
may hold one of its turns (`session_discard_requires_idle`). The identity is
retired the same way, with an optional cleanup identity.

Removal of owner storage outside the database is two-phase.
`delete_idle_with_cleanup` and `delete_idle_with_dependents` retain an
optional 32-byte cleanup identity with the retirement. After a restart,
`pending_retirement_cleanup` pages through retirements still awaiting cleanup,
16 at a time, and `finish_retirement_cleanup` clears only that exact identity
once the owner has verified removal. Retrying the exact deletion request
returns the cleanup identity while it is still pending.

## Read history backward

`history_replay_window` reads the current view of a session from newest to
oldest in bounded windows without acquiring a lease. The caller supplies a
pure projection from each turn to its displayed records and a measure that
returns a record's displayed size, or zero for a record it does not show. A
window holds up to 128 displayed records and 256 KiB, scans up to 32 turns or
the history byte limit per call, and refuses a single record over 1 MiB. It
returns the records in history order with the turn that committed each one,
recorded facts about each contributing turn (status, start time, settle time
once settled,
reported context tokens, whether the window holds the turn's newest record,
and the account of a settled turn that added no records), and an opaque
`ReplayCursor` for the next older window, or none at the start of the view.
Inherited seed records come last and belong to no turn of this session. A
pure `seed_start` callback names the first seed record the replay shows; the
seed records before it stay context only, and the oldest window ends at it.

The cursor is bound to the view and to the turn and position at which it cut.
If history is revised, or the cut turn's journal position changes, the next
read fails with `history_replay_window_changed`; restart from the latest
window. `open_history_replay` instead captures the current view once and
yields its seed from `seed_start`, settled turns in pages, and the projected
active turn last.

## Index and seek through history

`history_index` reads the current view in pages of up to 64 turns. It checks
the accumulated record bytes against the 8 MiB history budget between turns.
Its projection can read the first and last committed records by key, skipping
intermediate tool results, operation requests, checkpoints and receipts.
The projection selects at most one message per local turn. A separate seed
projection sees the displayed portion of the inherited records. The catalog
reader checks the conversation group in the same transaction.

Each entry carries an opaque cursor for `history_replay_window`. This read
starts at the selected message and returns a bounded window in history order.
Use `older` to read the preceding window or `newer` to continue toward the
live end. The index and forward cursors belong to one session and view. A
changed view, missing target or changed mid-turn position requires a fresh
read. The index cursor used for paging and the message cursor used for a jump
serve different reads.
