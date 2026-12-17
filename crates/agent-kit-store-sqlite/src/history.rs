//! Bounded history reads and retained views over immutable turn snapshots.

use super::{
    Inner, MAX_HISTORY_BYTES, MAX_HISTORY_RECORDS, MAX_HISTORY_SCAN_BYTES, MAX_HISTORY_TURNS,
    SqliteStore, bump_revision, commit, database_error, decode, decode_turn, encode, error,
    execute, has_live_session_owner, insert_input, insert_session, load_session, load_turn,
    lookup_request, require_revision, save_request, save_session, sql_number, turn_inputs,
    unsigned,
};
use agent_kit_core::history::{History, HistoryPosition, HistoryRecord};
use agent_kit_core::messages::OutcomeStatus;
use agent_kit_core::turn::{JournalPosition, TurnBinding, TurnState};
use agent_kit_core::{
    ChangeId, Envelope, Error, ErrorKind, Fingerprint, Result, SessionId, TurnId,
};
use agent_kit_sessions::{Acceptance, CreateSession, SessionCreated, SessionRevision, Submission};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::Arc};

mod index;
pub(super) use index::read_history_index;
pub use index::{HistoryIndex, IndexProjection, IndexSource, IndexedRecords};

/// Which history view of a session a read selects.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HistorySelection {
    /// The session's current view.
    Current,
    /// The view that owned this turn, read through the turn before it.
    BeforeTurn(TurnId),
    /// The view with this identity, as a history basis reports it.
    View(SessionRevision),
}

/// Identity of the selected view, seed and all scanned committed snapshots.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryBasis {
    pub view: SessionRevision,
    pub tail: Option<HistoryTail>,
    pub fingerprint: Fingerprint,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryTail {
    pub turn: TurnId,
    pub ordinal: u64,
    pub position: JournalPosition,
}

/// Materialized prefix and caller-owned provenance. Contains no session controls.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HistorySeed {
    pub records: Vec<HistoryRecord>,
    pub provenance: Envelope,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RetainedRecord {
    pub turn: TurnId,
    pub position: JournalPosition,
    pub record: HistoryRecord,
}

/// A seed followed by local records in the selected interval.
#[derive(Clone, Debug, PartialEq)]
pub struct RetainedHistory {
    pub basis: HistoryBasis,
    pub session_revision: SessionRevision,
    pub seed: Option<HistorySeed>,
    pub records: Vec<RetainedRecord>,
}

impl RetainedHistory {
    pub fn into_records(self) -> Vec<HistoryRecord> {
        let mut records = self.seed.map_or_else(Vec::new, |seed| seed.records);
        records.extend(self.records.into_iter().map(|entry| entry.record));
        records
    }
}

/// The destination identity must remain stable across retries. The intent
/// fingerprint binds caller-owned parameters such as the selected message cut.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SeededSession {
    pub create: CreateSession,
    pub source: SessionId,
    pub expected_history: HistoryBasis,
    pub intent: Fingerprint,
}

/// A replacement input is accepted with the revised view, before any new claim.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryRevision {
    pub session: SessionId,
    pub request: ChangeId,
    pub expected_revision: SessionRevision,
    pub expected_history: HistoryBasis,
    pub intent: Fingerprint,
    pub replacement: Submission,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryRevised {
    pub view: SessionRevision,
    pub acceptance: Acceptance,
}

enum RevisionPrefix<F> {
    Portable(F),
    BeforeTurn(TurnId),
}

type TurnProjection<'a> = dyn Fn(&TurnState) -> Vec<HistoryRecord> + 'a;

const REPLAY_PAGE_TURNS: i64 = 32;
const REPLAY_WINDOW_RECORDS: usize = 128;
const REPLAY_WINDOW_BYTES: usize = 256 * 1024;
const MAX_REPLAY_RECORD_BYTES: usize = 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplayCursor {
    // Preserve the original backwards-only cursor on the wire. Index,
    // seek and forward continuations bind to their originating session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session: Option<SessionId>,
    view: SessionRevision,
    boundary: ReplayBoundary,
}

impl ReplayCursor {
    /// A direct seek or continuation towards the newest record.
    pub fn is_forward(&self) -> bool {
        matches!(
            self.boundary,
            ReplayBoundary::ForwardTurn { .. } | ReplayBoundary::ForwardSeed { .. }
        )
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum ReplayBoundary {
    Turn {
        ordinal: i64,
        cut: Option<ReplayCut>,
    },
    Seed {
        before: usize,
    },
    ForwardTurn {
        ordinal: i64,
        start: Option<ReplayStart>,
    },
    ForwardSeed {
        from: usize,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum ReplayStart {
    Message {
        id: agent_kit_core::MessageId,
    },
    Offset {
        from: usize,
        position: JournalPosition,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ReplayCut {
    before: usize,
    position: JournalPosition,
}

pub struct ReplayWindow {
    pub view: SessionRevision,
    /// Displayed records in history order.
    pub records: Vec<ReplayRecord>,
    /// Turns that contributed records, in history order.
    pub turns: Vec<ReplayTurn>,
    pub older: Option<ReplayCursor>,
    /// Continuation of a seek towards the live end, if more records remain.
    pub newer: Option<ReplayCursor>,
}

/// Reads for one turn participating in a transcript page. Every read sees the
/// same committed snapshot as the turn and the page cursor.
pub struct ReplayTurnSource<'a> {
    connection: &'a Connection,
    session: &'a SessionId,
    turn: &'a TurnId,
    is_current_view: bool,
}

impl ReplayTurnSource<'_> {
    /// Whether the turn belongs to the active view's own history.
    pub fn is_current_view(&self) -> bool {
        self.is_current_view
    }

    /// Submissions originally selected by the turn, in claim order.
    pub fn submissions(&self) -> Result<Vec<Submission>> {
        turn_inputs(self.connection, self.session, self.turn)
    }

    /// Inputs transferred to the turn after its claim.
    pub fn transferred_input_ids(&self) -> Result<Vec<ChangeId>> {
        super::queue_actions::transferred_input_ids(self.connection, self.session, self.turn)
    }

    /// Selected annotation receipts from the current view of this session.
    pub fn context_annotation_receipts(
        &self,
        ids: &[ChangeId],
    ) -> Result<BTreeMap<ChangeId, Fingerprint>> {
        super::annotation::context_annotation_receipts(self.connection, self.session, ids)
    }
}

/// A replayed record and the turn that committed it. Inherited seed records
/// belong to no turn of this session.
#[derive(Clone, Debug, PartialEq)]
pub struct ReplayRecord {
    pub turn: Option<TurnId>,
    pub record: HistoryRecord,
}

/// Recorded facts about a turn that contributed to a replay window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReplayTurn {
    pub id: TurnId,
    /// None while the turn has no terminal outcome.
    pub status: Option<OutcomeStatus>,
    /// Wall-clock milliseconds since the Unix epoch at which the turn started.
    pub started_ms: u64,
    /// When the turn first settled, absent until it settles.
    pub settled_ms: Option<u64>,
    /// The tokens the turn's context occupied at its largest model call, as
    /// the provider reported them. Absent when no call reported usage.
    pub context_tokens: Option<u64>,
    /// The outcome account of a settled turn that added no transcript
    /// records, such as context compaction, so a client can still show it.
    /// Absent for turns with records.
    pub silent_account: Option<Envelope>,
    /// This turn installed an actual replacement of earlier model context.
    pub context_replaced: bool,
    /// The window includes the turn's newest record. False when a newer
    /// window holds the rest of the turn.
    pub tail: bool,
}

/// A captured transcript interval. Settled turns are read in bounded pages;
/// the mutable active turn is projected when the interval is opened.
pub struct HistoryReplay {
    inner: Arc<Inner>,
    session: SessionId,
    spans: std::collections::VecDeque<HistorySpan>,
    prefix: Option<Vec<HistoryRecord>>,
    active: Option<Vec<HistoryRecord>>,
    project: fn(&TurnState) -> Vec<HistoryRecord>,
}

impl HistoryReplay {
    pub async fn next(&mut self) -> Result<Option<Vec<HistoryRecord>>> {
        if let Some(prefix) = self.prefix.take() {
            return Ok(Some(prefix));
        }
        let Some(span) = self.spans.front_mut() else {
            return Ok(self.active.take());
        };
        let session = self.session.clone();
        let end = span.end.expect("captured replay span is closed");
        let (after, project) = (span.after, self.project);
        let (after, records) = execute(Arc::clone(&self.inner), move |_, connection| {
            read_replay_page(connection, &session, after, end, project)
        })
        .await?;
        if after >= end {
            self.spans.pop_front();
        } else {
            span.after = after;
        }
        Ok(Some(records))
    }
}

impl SqliteStore {
    /// Read a bounded window of the current view from newest to oldest.
    /// Every callback runs under the store lock and must be pure. `measure`
    /// returns the size of the public record, or zero when the consumer does
    /// not display it. `seed_start` returns the index of the first seed record
    /// the replay shows; the seed records before it are context the replay
    /// never shows.
    pub async fn history_replay_window(
        &self,
        session: SessionId,
        cursor: Option<ReplayCursor>,
        project: fn(&TurnState) -> Vec<HistoryRecord>,
        measure: fn(&HistoryRecord) -> usize,
        seed_start: impl Fn(&HistorySeed) -> Result<usize> + Send + 'static,
    ) -> Result<ReplayWindow> {
        self.history_replay_window_with(
            session,
            cursor,
            project,
            measure,
            seed_start,
            (),
            |_, _, _| Ok(()),
        )
        .await
        .map(|(window, ())| window)
    }

    /// Replay a window and derive additional facts for its contributing turns
    /// (visited newest first) from the same snapshot. The callback borrows the
    /// assembled turn so it can reuse the decode used by the replay.
    #[allow(clippy::too_many_arguments)]
    pub async fn history_replay_window_with<T: Send + 'static>(
        &self,
        session: SessionId,
        cursor: Option<ReplayCursor>,
        project: fn(&TurnState) -> Vec<HistoryRecord>,
        measure: fn(&HistoryRecord) -> usize,
        seed_start: impl Fn(&HistorySeed) -> Result<usize> + Send + 'static,
        mut value: T,
        mut enrich: impl FnMut(&mut T, &TurnState, ReplayTurnSource<'_>) -> Result<()> + Send + 'static,
    ) -> Result<(ReplayWindow, T)> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            let tx = connection.transaction().map_err(database_error)?;
            let window = read_replay_window(
                &tx,
                &session,
                cursor,
                project,
                measure,
                seed_start,
                |state, source| enrich(&mut value, state, source),
            )?;
            tx.commit().map_err(database_error)?;
            Ok((window, value))
        })
        .await
    }

    /// Capture the current view for observation without taking a turn lease.
    /// The projection must be pure and keep settled history stable through
    /// operation reconciliation. `seed_start` is as for
    /// [`Self::history_replay_window`].
    pub async fn open_history_replay(
        &self,
        session: SessionId,
        project: fn(&TurnState) -> Vec<HistoryRecord>,
        seed_start: impl Fn(&HistorySeed) -> Result<usize> + Send + 'static,
    ) -> Result<HistoryReplay> {
        let replay_owner = Arc::clone(&self.inner);
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let state = load_session(connection, &session)?;
            let (view, _) = select_view(connection, &session, HistorySelection::Current)?;
            let mut end = connection
                .query_row(
                    "SELECT COALESCE(MAX(ordinal),?2) FROM turns
                     WHERE session=?1 AND ordinal>?2 AND (?3 IS NULL OR ordinal<=?3)",
                    params![session.as_str(), view.after, view.end],
                    |row| row.get::<_, i64>(0),
                )
                .map_err(database_error)?;
            let mut active = None;
            if let Some(turn) = state.active_turn {
                let ordinal = connection
                    .query_row(
                        "SELECT ordinal FROM turns WHERE session=?1 AND id=?2",
                        params![session.as_str(), turn.as_str()],
                        |row| row.get::<_, i64>(0),
                    )
                    .map_err(database_error)?;
                if ordinal > view.after && ordinal <= end {
                    if ordinal != end {
                        return Err(error(
                            ErrorKind::InvalidState,
                            "history_active_turn_not_last",
                        ));
                    }
                    active = Some(project(&load_turn(inner, connection, &session, &turn)?));
                    end -= 1;
                }
            }
            Ok(HistoryReplay {
                inner: replay_owner,
                session,
                spans: view
                    .clipped_through(end)
                    .filter(|span| span.end.is_some_and(|end| span.after < end))
                    .collect(),
                prefix: view
                    .seed
                    .map(|seed| replayed_seed(seed, &seed_start))
                    .transpose()?,
                active,
                project,
            })
        })
        .await
    }

    /// The projection runs under the store lock and must be pure.
    pub async fn retained_history_with(
        &self,
        session: SessionId,
        selection: HistorySelection,
        project: impl Fn(&TurnState) -> Vec<HistoryRecord> + Send + 'static,
    ) -> Result<RetainedHistory> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            let revision = load_session(connection, &session)?.revision;
            read_history(connection, &session, revision, selection, &project)
        })
        .await
    }

    /// Capture a committed source view and atomically create an independent session.
    /// Both callbacks must be pure. An exact retry returns its original receipt
    /// without calling them or consulting the source again.
    pub async fn create_seeded(
        &self,
        request: SeededSession,
        project: impl Fn(&TurnState) -> Vec<HistoryRecord> + Send + 'static,
        make_seed: impl FnOnce(RetainedHistory) -> Result<HistorySeed> + Send + 'static,
    ) -> Result<SessionCreated> {
        let fingerprint = Fingerprint::of(&request)?;
        self.create_from_history(
            request.create,
            request.source,
            fingerprint,
            Some(request.expected_history),
            project,
            make_seed,
        )
        .await
    }

    /// Seed an independent session from the current view before its active turn.
    /// The cut is selected under the same transaction that commits the fork.
    pub async fn create_seeded_from_completed(
        &self,
        create: CreateSession,
        source: SessionId,
        intent: Fingerprint,
        project: impl Fn(&TurnState) -> Vec<HistoryRecord> + Send + 'static,
        make_seed: impl FnOnce(RetainedHistory) -> Result<HistorySeed> + Send + 'static,
    ) -> Result<SessionCreated> {
        let fingerprint =
            Fingerprint::of(&("completed-history-fork-v1", &create, &source, intent))?;
        self.create_from_history(create, source, fingerprint, None, project, make_seed)
            .await
    }

    async fn create_from_history(
        &self,
        create: CreateSession,
        source: SessionId,
        fingerprint: Fingerprint,
        expected: Option<HistoryBasis>,
        project: impl Fn(&TurnState) -> Vec<HistoryRecord> + Send + 'static,
        make_seed: impl FnOnce(RetainedHistory) -> Result<HistorySeed> + Send + 'static,
    ) -> Result<SessionCreated> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(database_error)?;
            let destination = &create.id;
            if let Some(receipt) = lookup_request(
                &transaction,
                destination,
                "create",
                &create.request,
                fingerprint,
            )? {
                return Ok(receipt);
            }
            let retained = load_session(&transaction, &source)?;
            let selection = if expected.is_none() {
                retained
                    .active_turn
                    .map_or(HistorySelection::Current, HistorySelection::BeforeTurn)
            } else {
                HistorySelection::Current
            };
            let history = read_history(
                &transaction,
                &source,
                retained.revision,
                selection,
                &project,
            )?;
            if let Some(expected) = expected {
                require_basis(&history.basis, &expected)?;
            }
            let seed = make_seed(history)?;
            let receipt = insert_session(&transaction, &create, inner, Some(&seed))?;
            save_request(
                &transaction,
                destination,
                "create",
                &create.request,
                fingerprint,
                &receipt,
            )?;
            commit(inner, transaction)?;
            Ok(receipt)
        })
        .await
    }

    /// Install a new current view for an idle, empty-queue session. Existing
    /// admission pause is preserved. The seed, prior view boundary, accepted
    /// replacement, and idempotency receipt commit together.
    pub async fn revise_history(
        &self,
        request: HistoryRevision,
        project: impl Fn(&TurnState) -> Vec<HistoryRecord> + Send + 'static,
        make_seed: impl FnOnce(RetainedHistory) -> Result<HistorySeed> + Send + 'static,
    ) -> Result<HistoryRevised> {
        self.revise_history_with(request, project, RevisionPrefix::Portable(make_seed))
            .await
    }

    /// Replace a turn and its suffix in the current view, retaining the
    /// original same-session prefix. The caller's intent binds the target.
    pub async fn revise_history_before_turn(
        &self,
        request: HistoryRevision,
        target: TurnId,
        project: impl Fn(&TurnState) -> Vec<HistoryRecord> + Send + 'static,
    ) -> Result<HistoryRevised> {
        self.revise_history_with::<fn(RetainedHistory) -> Result<HistorySeed>>(
            request,
            project,
            RevisionPrefix::BeforeTurn(target),
        )
        .await
    }

    pub async fn latest_history_turn(&self, session: SessionId) -> Result<Option<TurnId>> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            latest_history_turn_in(connection, &session)
        })
        .await
    }

    async fn revise_history_with<F>(
        &self,
        request: HistoryRevision,
        project: impl Fn(&TurnState) -> Vec<HistoryRecord> + Send + 'static,
        prefix: RevisionPrefix<F>,
    ) -> Result<HistoryRevised>
    where
        F: FnOnce(RetainedHistory) -> Result<HistorySeed> + Send + 'static,
    {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(database_error)?;
            let fingerprint = Fingerprint::of(&request)?;
            let id = &request.session;
            if let Some(receipt) = lookup_request(
                &transaction,
                id,
                "history_revision",
                &request.request,
                fingerprint,
            )? {
                return Ok(receipt);
            }
            let mut session = load_session(&transaction, id)?;
            require_revision(&session, request.expected_revision)?;
            if session.active_turn.is_some() || has_live_session_owner(inner, id)? {
                return Err(error(ErrorKind::Conflict, "history_revision_requires_idle"));
            }
            let queued: bool = transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM submissions WHERE session=?1 AND queue_order IS NOT NULL)",
                [id.as_str()],
                |row| row.get(0),
            ).map_err(database_error)?;
            if queued {
                return Err(error(ErrorKind::Conflict, "history_revision_requires_empty_queue"));
            }
            let end: i64 = transaction.query_row(
                "SELECT COALESCE(MAX(ordinal),0) FROM turns WHERE session=?1",
                [id.as_str()],
                |row| row.get(0),
            ).map_err(database_error)?;
            let previous: Option<String> = if inner.conversations.is_some() {
                transaction.query_row(
                    "SELECT reply_id FROM sessions WHERE id=?1", [id.as_str()], |row| row.get(0),
                ).map_err(database_error)?
            } else {
                None
            };
            let (base, retained) = match prefix {
                RevisionPrefix::Portable(make_seed) => {
                    let history = read_history(&transaction, id, session.revision, HistorySelection::Current, &project)?;
                    require_basis(&history.basis, &request.expected_history)?;
                    let seed = make_seed(history)?;
                    let retained = match (inner.conversations, previous.as_deref()) {
                        (Some(projection), Some(previous)) => (projection.revised_reply)(&seed, previous)?,
                        _ => None,
                    };
                    (Some(encoded_seed(&seed)?), retained)
                }
                RevisionPrefix::BeforeTurn(target) => {
                    original_prefix(&transaction, &request, &target, previous.as_deref(), &project)?
                }
            };
            let reply = retained.as_ref().map(|id| id.as_str());
            if reply != previous.as_deref() {
                transaction.execute(
                    "UPDATE sessions SET reply_id=?2, unread=(?2 IS NOT NULL AND unread),
                     read_revision=read_revision+1 WHERE id=?1",
                    params![id.as_str(), reply],
                ).map_err(database_error)?;
            }
            let closed = transaction.execute(
                "UPDATE history_views SET end_ordinal=?2 WHERE session=?1 AND end_ordinal IS NULL",
                params![id.as_str(), end],
            ).map_err(database_error)?;
            if closed != 1 {
                return Err(error(ErrorKind::InvalidState, "stored_history_view_missing"));
            }
            let acceptance =
                insert_input(inner, &transaction, id, &mut session, &request.replacement, None)?;
            bump_revision(&mut session)?;
            insert_encoded_view(&transaction, id, session.revision, base, end)?;
            save_session(&transaction, id, &session)?;
            let receipt = HistoryRevised { view: session.revision, acceptance };
            save_request(
                &transaction,
                id,
                "history_revision",
                &request.request,
                fingerprint,
                &receipt,
            )?;
            commit(inner, transaction)?;
            inner.changed.notify_waiters();
            Ok(receipt)
        })
        .await
    }
}

pub(super) fn read_replay_window(
    connection: &Connection,
    session: &SessionId,
    cursor: Option<ReplayCursor>,
    project: fn(&TurnState) -> Vec<HistoryRecord>,
    measure: fn(&HistoryRecord) -> usize,
    seed_start: impl Fn(&HistorySeed) -> Result<usize>,
    mut enrich: impl FnMut(&TurnState, ReplayTurnSource<'_>) -> Result<()>,
) -> Result<ReplayWindow> {
    load_session(connection, session)?;
    let (mut view, _) = select_view(connection, session, HistorySelection::Current)?;
    let forward = cursor.as_ref().is_some_and(ReplayCursor::is_forward);
    if cursor.as_ref().is_some_and(|cursor| {
        cursor.view != view.id || cursor.session.as_ref() != forward.then_some(session)
    }) {
        return Err(replay_changed());
    }
    let mut window = WindowBuilder {
        forward,
        ..WindowBuilder::default()
    };
    let boundary = cursor.map(|cursor| cursor.boundary);
    let mut lower = 0;
    let mut upper = i64::MAX;
    let mut reverse_cut = None;
    let mut forward_start = None;
    match boundary.clone() {
        Some(ReplayBoundary::Turn { ordinal, cut }) => {
            upper = ordinal;
            reverse_cut = cut;
        }
        Some(ReplayBoundary::ForwardTurn { ordinal, start }) => {
            if ordinal <= 0 {
                return Err(replay_changed());
            }
            lower = ordinal;
            forward_start = start;
        }
        Some(ReplayBoundary::ForwardSeed { from }) => {
            let records = view
                .seed
                .take()
                .map(|seed| replayed_seed(seed, &seed_start))
                .transpose()?
                .unwrap_or_default();
            if from >= records.len() {
                return Err(replay_changed());
            }
            window.older = (from > 0).then_some(ReplayBoundary::Seed { before: from });
            if let Some(from) = window.collect(None, records, Some(from), measure)? {
                return Ok(window.finish(
                    session,
                    view.id,
                    Some(ReplayBoundary::ForwardSeed { from }),
                ));
            }
        }
        _ => {}
    }
    if !matches!(&boundary, Some(ReplayBoundary::Seed { .. })) {
        let mut spans: Vec<_> = view
            .clipped_through(upper)
            .filter(|span| span.end.is_some_and(|end| end >= lower))
            .collect();
        if forward {
            if lower > 0 && !spans.first().is_some_and(|span| span.contains(lower)) {
                return Err(replay_changed());
            }
            if let Some(first) = spans.first_mut() {
                first.after = first.after.max(lower.saturating_sub(1));
            }
        } else {
            if !spans.last().is_some_and(|span| span.contains(upper)) && upper != i64::MAX {
                return Err(replay_changed());
            }
            spans.reverse();
        }
        // Both orders walk the (session, ordinal) index from the chosen boundary.
        let order = if forward { "ASC" } else { "DESC" };
        let mut query = connection
            .prepare(&format!(
                "SELECT ordinal,id,head,started_ms,settled_ms,stored_bytes,
                        EXISTS(SELECT 1 FROM context_replacements WHERE turn_ordinal=turns.ordinal)
                 FROM turns WHERE session=?1 AND ordinal>?2 AND ordinal<=?3
                 ORDER BY ordinal {order} LIMIT ?4",
            ))
            .map_err(database_error)?;
        let mut scanned_turns = 0;
        let mut scanned_bytes = 0;
        for span in spans {
            let mut rows = query
                .query(params![
                    session.as_str(),
                    span.after,
                    span.end,
                    REPLAY_PAGE_TURNS + 1
                ])
                .map_err(database_error)?;
            while let Some(row) = rows.next().map_err(database_error)? {
                let ordinal: i64 = row.get(0).map_err(database_error)?;
                let head = row
                    .get_ref(2)
                    .map_err(database_error)?
                    .as_blob()
                    .map_err(|_| error(ErrorKind::InvalidState, "stored_data_invalid"))?;
                let stored = stored_bytes(row.get(5).map_err(database_error)?)?;
                if scanned_turns == REPLAY_PAGE_TURNS
                    || (scanned_turns > 0 && scanned_bytes + stored > MAX_HISTORY_BYTES)
                {
                    let next = if forward {
                        ReplayBoundary::ForwardTurn {
                            ordinal,
                            start: None,
                        }
                    } else {
                        ReplayBoundary::Turn { ordinal, cut: None }
                    };
                    return Ok(window.finish(session, view.id, Some(next)));
                }
                let turn = TurnId::new(row.get::<_, String>(1).map_err(database_error)?)?;
                let state = decode_turn(connection, head, session, &turn)?;
                let position = state.position();
                let records = project(&state);
                let silent_account = records
                    .is_empty()
                    .then(|| state.outcome().and_then(|outcome| outcome.account.clone()))
                    .flatten();
                let offset = if forward && scanned_turns == 0 && lower != 0 {
                    if ordinal != lower {
                        return Err(replay_changed());
                    }
                    let from = match forward_start.take() {
                        Some(ReplayStart::Message { id }) => records
                            .iter()
                            .position(|HistoryRecord::Message(item)| item.id == id)
                            .ok_or_else(replay_changed)?,
                        Some(ReplayStart::Offset {
                            from,
                            position: expected,
                        }) if position == expected && from < records.len() => from,
                        Some(_) => return Err(replay_changed()),
                        None => 0,
                    };
                    window.older = if from > 0 {
                        Some(ReplayBoundary::Turn {
                            ordinal,
                            cut: Some(ReplayCut {
                                before: from,
                                position,
                            }),
                        })
                    } else if let Some((_, previous, _)) =
                        latest_in_spans(connection, session, &view.spans, Some(ordinal))?
                    {
                        Some(ReplayBoundary::Turn {
                            ordinal: previous,
                            cut: None,
                        })
                    } else {
                        let before = view
                            .seed
                            .take()
                            .map(|seed| replayed_seed(seed, &seed_start))
                            .transpose()?
                            .map_or(0, |records| records.len());
                        (before > 0).then_some(ReplayBoundary::Seed { before })
                    };
                    Some(from)
                } else {
                    match reverse_cut.take() {
                        Some(cut) if ordinal == upper && cut.position == position => {
                            Some(cut.before)
                        }
                        Some(_) => return Err(replay_changed()),
                        None => None,
                    }
                };
                let started_ms = unsigned(row.get(3).map_err(database_error)?)?;
                let settled_ms = row
                    .get::<_, Option<i64>>(4)
                    .map_err(database_error)?
                    .map(unsigned)
                    .transpose()?;
                let facts = ReplayTurn {
                    id: turn.clone(),
                    status: state.outcome().map(|outcome| outcome.status),
                    started_ms,
                    settled_ms,
                    context_tokens: context_tokens(&state),
                    silent_account,
                    context_replaced: row.get(6).map_err(database_error)?,
                    tail: forward || offset.is_none(),
                };
                let previous_count = window.turns.len();
                let remaining = window.collect(Some(facts), records, offset, measure)?;
                if window.turns.len() != previous_count {
                    enrich(
                        &state,
                        ReplayTurnSource {
                            connection,
                            session,
                            turn: &turn,
                            is_current_view: span.id == view.id,
                        },
                    )?;
                }
                if let Some(at) = remaining {
                    let next = if forward {
                        ReplayBoundary::ForwardTurn {
                            ordinal,
                            start: Some(ReplayStart::Offset { from: at, position }),
                        }
                    } else {
                        ReplayBoundary::Turn {
                            ordinal,
                            cut: Some(ReplayCut {
                                before: at,
                                position,
                            }),
                        }
                    };
                    return Ok(window.finish(session, view.id, Some(next)));
                }
                scanned_turns += 1;
                scanned_bytes += stored;
            }
        }
        if reverse_cut.is_some() || (lower > 0 && scanned_turns == 0) {
            return Err(replay_changed());
        }
    }
    if forward {
        return Ok(window.finish(session, view.id, None));
    }
    let before = match boundary {
        Some(ReplayBoundary::Seed { before }) => Some(before),
        _ => None,
    };
    let seed = view
        .seed
        .map(|seed| replayed_seed(seed, &seed_start))
        .transpose()?
        .unwrap_or_default();
    let older = window
        .collect(None, seed, before, measure)?
        .map(|before| ReplayBoundary::Seed { before });
    Ok(window.finish(session, view.id, older))
}

#[derive(Default)]
struct WindowBuilder {
    forward: bool,
    older: Option<ReplayBoundary>,
    records: Vec<ReplayRecord>,
    turns: Vec<ReplayTurn>,
    bytes: usize,
}

impl WindowBuilder {
    fn collect(
        &mut self,
        mut turn: Option<ReplayTurn>,
        mut records: Vec<HistoryRecord>,
        offset: Option<usize>,
        measure: fn(&HistoryRecord) -> usize,
    ) -> Result<Option<usize>> {
        let total = records.len();
        if self.forward {
            records.drain(..offset.unwrap_or(0));
            records.reverse();
        } else if let Some(before) = offset {
            if before == 0 || before > records.len() {
                return Err(replay_changed());
            }
            records.truncate(before);
        }
        let id = turn.as_ref().map(|turn| turn.id.clone());
        let mut contributed = false;
        let mut result = Ok(None);
        while let Some(record) = records.pop() {
            let bytes = measure(&record);
            if bytes == 0 {
                continue;
            }
            if !self.records.is_empty()
                && (self.records.len() == REPLAY_WINDOW_RECORDS
                    || self.bytes.saturating_add(bytes) > REPLAY_WINDOW_BYTES)
            {
                let boundary = records.len() + 1;
                result = Ok(Some(if self.forward {
                    if let Some(turn) = &mut turn {
                        turn.tail = false;
                    }
                    total - boundary
                } else {
                    boundary
                }));
                break;
            }
            if bytes > MAX_REPLAY_RECORD_BYTES {
                return Err(projection_limit());
            }
            self.bytes += bytes;
            self.records.push(ReplayRecord {
                turn: id.clone(),
                record,
            });
            contributed = true;
        }
        if let Some(turn) = turn.filter(|turn| contributed || turn.silent_account.is_some()) {
            self.turns.push(turn);
        }
        result
    }

    fn finish(
        mut self,
        session: &SessionId,
        view: SessionRevision,
        next: Option<ReplayBoundary>,
    ) -> ReplayWindow {
        let (older, newer) = if self.forward {
            (self.older, next)
        } else {
            self.records.reverse();
            self.turns.reverse();
            (next, None)
        };
        ReplayWindow {
            view,
            records: self.records,
            turns: self.turns,
            older: older.map(|boundary| ReplayCursor {
                session: None,
                view,
                boundary,
            }),
            newer: newer.map(|boundary| ReplayCursor {
                session: Some(session.clone()),
                view,
                boundary,
            }),
        }
    }
}

/// The seed records a replay shows: those from `seed_start` on.
fn replayed_seed(
    mut seed: HistorySeed,
    seed_start: &impl Fn(&HistorySeed) -> Result<usize>,
) -> Result<Vec<HistoryRecord>> {
    let start = seed_start(&seed)?;
    if start > seed.records.len() {
        return Err(error(ErrorKind::InvalidState, "stored_data_invalid"));
    }
    Ok(seed.records.split_off(start))
}

fn replay_changed() -> Error {
    error(ErrorKind::Conflict, "history_replay_window_changed")
}

pub(super) fn require_basis(current: &HistoryBasis, expected: &HistoryBasis) -> Result<()> {
    if current != expected {
        return Err(error(ErrorKind::Conflict, "history_basis_changed"));
    }
    Ok(())
}

/// Open a session's current view after `after`, with an optional seed.
pub(super) fn insert_view(
    transaction: &Transaction<'_>,
    session: &SessionId,
    view: SessionRevision,
    seed: Option<&HistorySeed>,
    after: i64,
) -> Result<()> {
    insert_encoded_view(
        transaction,
        session,
        view,
        seed.map(encoded_seed).transpose()?,
        after,
    )
}

type EncodedViewBase = (Vec<u8>, Fingerprint);

fn encoded_seed(seed: &HistorySeed) -> Result<EncodedViewBase> {
    Ok((seed_bytes(seed)?, Fingerprint::of(seed)?))
}

fn insert_encoded_view(
    transaction: &Transaction<'_>,
    session: &SessionId,
    view: SessionRevision,
    base: Option<EncodedViewBase>,
    after: i64,
) -> Result<()> {
    // A revised branch cannot inherit private observations from a discarded turn.
    transaction
        .execute(
            "DELETE FROM private_checkpoints WHERE session=?1",
            [session.as_str()],
        )
        .map_err(database_error)?;
    let (bytes, identity) = base.unzip();
    transaction.execute(
        "INSERT INTO history_views(session,view,seed,after_ordinal,seed_identity) VALUES(?1,?2,?3,?4,?5)",
        params![
            session.as_str(),
            sql_number(view.0)?,
            bytes,
            after,
            identity.as_ref().map(|identity| identity.bytes().as_slice())
        ],
    ).map_err(database_error)?;
    Ok(())
}

pub(super) fn seed_bytes(seed: &HistorySeed) -> Result<Vec<u8>> {
    if seed.records.len() > MAX_HISTORY_RECORDS {
        return Err(projection_limit());
    }
    let bytes = encode(seed)?;
    if bytes.len() > MAX_HISTORY_BYTES {
        return Err(projection_limit());
    }
    History::new().append(HistoryPosition::default(), &seed.records)?;
    Ok(bytes)
}

pub(super) struct View {
    pub(super) annotation_after: Option<i64>,
    pub(super) id: SessionRevision,
    pub(super) seed: Option<HistorySeed>,
    pub(super) seed_identity: Option<Fingerprint>,
    pub(super) after: i64,
    pub(super) end: Option<i64>,
    pub(super) spans: Vec<HistorySpan>,
}

#[derive(Clone, Copy)]
pub(super) struct HistorySpan {
    pub(super) id: SessionRevision,
    pub(super) after: i64,
    pub(super) end: Option<i64>,
}

impl HistorySpan {
    pub(super) fn contains(self, ordinal: i64) -> bool {
        self.after < ordinal && self.end.is_none_or(|end| ordinal <= end)
    }
}

impl View {
    fn clipped_through(&self, through: i64) -> impl DoubleEndedIterator<Item = HistorySpan> + '_ {
        self.spans
            .iter()
            .copied()
            .filter(move |span| span.after <= through)
            .map(move |mut span| {
                span.end = Some(span.end.map_or(through, |end| end.min(through)));
                span
            })
    }
}

// The disjoint shape makes an old reader fail closed when it expects a seed.
#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum ViewReference {
    #[serde(rename = "retained_prefix_v1")]
    RetainedPrefix { view: SessionRevision, through: i64 },
}

#[derive(Deserialize)]
#[serde(untagged)]
enum StoredViewBase {
    Reference(ViewReference),
    Seed(HistorySeed),
}

struct StoredView {
    span: HistorySpan,
    base: Option<StoredViewBase>,
    identity: Option<Fingerprint>,
}

const BY_VIEW: &str = "SELECT view,seed,after_ordinal,end_ordinal,seed_identity FROM history_views
                       WHERE session=?1 AND view=?2";

fn history_view_missing() -> Error {
    error(ErrorKind::InvalidState, "stored_history_view_missing")
}

fn invalid_lineage() -> Error {
    error(ErrorKind::InvalidState, "stored_history_reference_invalid")
}

pub(super) fn latest_history_turn_in(
    connection: &Connection,
    session: &SessionId,
) -> Result<Option<TurnId>> {
    // Most observations need only the active view's local tail.
    let local: Option<String> = connection
        .prepare_cached(
            "SELECT id FROM turns WHERE session=?1 AND ordinal>(
                SELECT after_ordinal FROM history_views WHERE session=?1 AND end_ordinal IS NULL)
             ORDER BY ordinal DESC LIMIT 1",
        )
        .map_err(database_error)?
        .query_row([session.as_str()], |row| row.get(0))
        .optional()
        .map_err(database_error)?;
    if let Some(local) = local {
        return TurnId::new(local).map(Some);
    }
    let (view, _) = select_view(connection, session, HistorySelection::Current)?;
    latest_in_spans(connection, session, &view.spans, None).map(|turn| turn.map(|(_, _, id)| id))
}

fn latest_in_spans(
    connection: &Connection,
    session: &SessionId,
    spans: &[HistorySpan],
    before: Option<i64>,
) -> Result<Option<(SessionRevision, i64, TurnId)>> {
    let mut query = connection
        .prepare_cached(
            "SELECT ordinal,id FROM turns WHERE session=?1 AND ordinal>?2 AND ordinal<=?3
         ORDER BY ordinal DESC LIMIT 1",
        )
        .map_err(database_error)?;
    for span in spans.iter().rev() {
        let end = span.end.unwrap_or(i64::MAX);
        let end = before.map_or(end, |before| end.min(before - 1));
        if end <= span.after {
            continue;
        }
        let row: Option<(i64, String)> = query
            .query_row(params![session.as_str(), span.after, end], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()
            .map_err(database_error)?;
        if let Some((ordinal, id)) = row {
            return Ok(Some((span.id, ordinal, TurnId::new(id)?)));
        }
    }
    Ok(None)
}

pub(super) fn ordinal(
    connection: &Connection,
    session: &SessionId,
    turn: &TurnId,
) -> Result<Option<i64>> {
    connection
        .query_row(
            "SELECT ordinal FROM turns WHERE session=?1 AND id=?2",
            params![session.as_str(), turn.as_str()],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)
}

fn original_prefix(
    connection: &Connection,
    request: &HistoryRevision,
    target: &TurnId,
    previous_reply: Option<&str>,
    project: &TurnProjection<'_>,
) -> Result<(Option<EncodedViewBase>, Option<agent_kit_core::MessageId>)> {
    let session = &request.session;
    let (view, _) = select_view(connection, session, HistorySelection::Current)?;
    let cutoff = ordinal(connection, session, target)?
        .filter(|cutoff| view.spans.iter().any(|span| span.contains(*cutoff)))
        .ok_or_else(|| error(ErrorKind::InvalidInput, "history_anchor_not_visible"))?;
    let base = latest_in_spans(connection, session, &view.spans, Some(cutoff))?
        .map(|(view, through, _)| (view, through))
        // A genuine seed precedes even the first physical turn of its root.
        .or_else(|| {
            view.seed
                .as_ref()
                .and_then(|_| view.spans.first())
                .map(|root| (root.id, root.after))
        });
    let base = base
        .map(|(view, through)| {
            let reference = ViewReference::RetainedPrefix { view, through };
            Ok((encode(&reference)?, Fingerprint::of(&reference)?))
        })
        .transpose()?;
    let (history, _) = project_view(
        connection,
        session,
        request.expected_revision,
        view,
        Some(project),
        ProjectionRange {
            records_through: Some(if previous_reply.is_some() {
                cutoff - 1
            } else {
                0
            }),
            ..ProjectionRange::default()
        },
    )?;
    require_basis(&history.basis, &request.expected_history)?;
    let retained_reply = previous_reply.and_then(|previous| {
        history
            .seed
            .iter()
            .flat_map(|seed| &seed.records)
            .chain(history.records.iter().map(|item| &item.record))
            .find_map(|HistoryRecord::Message(message)| {
                (message.id.as_str() == previous).then(|| message.id.clone())
            })
    });
    Ok((base, retained_reply))
}

fn stored_view(row: &rusqlite::Row<'_>) -> Result<StoredView> {
    let base: Option<StoredViewBase> = row
        .get_ref(1)
        .map_err(database_error)?
        .as_blob_or_null()
        .map_err(|_| error(ErrorKind::InvalidState, "stored_data_invalid"))?
        .map(|bytes| {
            if bytes.len() > MAX_HISTORY_BYTES {
                return Err(projection_limit());
            }
            decode(bytes)
        })
        .transpose()?;
    let identity = row
        .get::<_, Option<Vec<u8>>>(4)
        .map_err(database_error)?
        .map(stored_identity)
        .transpose()?;
    if let Some(StoredViewBase::Reference(reference)) = &base
        && identity != Some(Fingerprint::of(reference)?)
    {
        return Err(invalid_lineage());
    }
    Ok(StoredView {
        span: HistorySpan {
            id: SessionRevision(unsigned(row.get(0).map_err(database_error)?)?),
            after: row.get(2).map_err(database_error)?,
            end: row.get(3).map_err(database_error)?,
        },
        base,
        identity,
    })
}

fn resolve_view(
    connection: &Connection,
    session: &SessionId,
    selected: StoredView,
) -> Result<View> {
    let HistorySpan { id, after, end } = selected.span;
    let seed_identity = selected.identity;
    let mut spans = vec![selected.span];
    let mut next_base = selected.base;
    let seed = loop {
        let (view, through) = match next_base {
            None => break None,
            Some(StoredViewBase::Seed(seed)) => break Some(seed),
            Some(StoredViewBase::Reference(ViewReference::RetainedPrefix { view, through })) => {
                (view, through)
            }
        };
        let child = spans.last().ok_or_else(invalid_lineage)?;
        if view.0 >= child.id.0 || through > child.after || spans.len() as i64 > MAX_HISTORY_TURNS {
            return Err(invalid_lineage());
        }
        let mut statement = connection.prepare_cached(BY_VIEW).map_err(database_error)?;
        let mut rows = statement
            .query(params![session.as_str(), sql_number(view.0)?])
            .map_err(database_error)?;
        let ancestor = stored_view(
            rows.next()
                .map_err(database_error)?
                .ok_or_else(invalid_lineage)?,
        )?;
        if through < ancestor.span.after || ancestor.span.end.is_none_or(|end| through > end) {
            return Err(invalid_lineage());
        }
        spans.push(HistorySpan {
            end: Some(through),
            ..ancestor.span
        });
        next_base = ancestor.base;
    };
    spans.reverse();
    Ok(View {
        annotation_after: None,
        id,
        seed,
        seed_identity,
        after,
        end,
        spans,
    })
}

pub(super) fn select_view(
    connection: &Connection,
    session: &SessionId,
    selection: HistorySelection,
) -> Result<(View, Option<i64>)> {
    let (before, view) = match selection {
        HistorySelection::Current => (None, None),
        HistorySelection::BeforeTurn(turn) => {
            let ordinal = ordinal(connection, session, &turn)?
                .ok_or_else(|| error(ErrorKind::InvalidInput, "turn_missing"))?;
            (Some(ordinal), None)
        }
        HistorySelection::View(id) => (None, Some(sql_number(id.0)?)),
    };
    let sql = match (before, view) {
        (Some(_), _) => "SELECT view,seed,after_ordinal,end_ordinal,seed_identity FROM history_views
                        WHERE session=?1 AND after_ordinal<?2 AND (end_ordinal IS NULL OR ?2<=end_ordinal)
                        ORDER BY after_ordinal DESC,view DESC LIMIT 1",
        (_, Some(_)) => BY_VIEW,
        _ => "SELECT view,seed,after_ordinal,end_ordinal,seed_identity FROM history_views
              WHERE session=?1 AND end_ordinal IS NULL",
    };
    let mut statement = connection.prepare(sql).map_err(database_error)?;
    let mut rows = if let Some(value) = before.or(view) {
        statement.query(params![session.as_str(), value])
    } else {
        statement.query([session.as_str()])
    }
    .map_err(database_error)?;
    let selected = match rows.next().map_err(database_error)? {
        Some(row) => stored_view(row)?,
        // Every session holds its current view and the view of each turn.
        None if view.is_none() => {
            return Err(history_view_missing());
        }
        None => return Err(error(ErrorKind::InvalidInput, "history_view_missing")),
    };
    Ok((resolve_view(connection, session, selected)?, before))
}

fn read_replay_page(
    connection: &Connection,
    session: &SessionId,
    mut after: i64,
    end: i64,
    project: fn(&TurnState) -> Vec<HistoryRecord>,
) -> Result<(i64, Vec<HistoryRecord>)> {
    load_session(connection, session)?;
    let mut query = connection
        .prepare(
            "SELECT ordinal,id,head,stored_bytes FROM turns WHERE session=?1 AND ordinal>?2 AND ordinal<=?3
             ORDER BY ordinal LIMIT ?4",
        )
        .map_err(database_error)?;
    let mut rows = query
        .query(params![session.as_str(), after, end, REPLAY_PAGE_TURNS])
        .map_err(database_error)?;
    let mut records = Vec::new();
    let mut scanned_bytes = 0;
    let mut scanned_turns = 0;
    while let Some(row) = rows.next().map_err(database_error)? {
        let head = row
            .get_ref(2)
            .map_err(database_error)?
            .as_blob()
            .map_err(|_| error(ErrorKind::InvalidState, "stored_data_invalid"))?;
        // A single durable turn may exceed the target page size. Never split
        // its projection or accumulate it alongside other large turns.
        let stored = stored_bytes(row.get(3).map_err(database_error)?)?;
        if scanned_turns != 0 && scanned_bytes + stored > MAX_HISTORY_BYTES {
            return Ok((after, records));
        }
        let turn = TurnId::new(row.get::<_, String>(1).map_err(database_error)?)?;
        let state = decode_turn(connection, head, session, &turn)?;
        records.extend(project(&state));
        after = row.get(0).map_err(database_error)?;
        scanned_turns += 1;
        scanned_bytes += stored;
    }
    if scanned_turns < REPLAY_PAGE_TURNS {
        after = end;
    }
    Ok((after, records))
}

fn read_history(
    connection: &Connection,
    session: &SessionId,
    session_revision: SessionRevision,
    selection: HistorySelection,
    project: &TurnProjection<'_>,
) -> Result<RetainedHistory> {
    let (view, before) = select_view(connection, session, selection)?;
    read_view(connection, session, session_revision, view, before, project)
}

pub(super) fn read_view(
    connection: &Connection,
    session: &SessionId,
    session_revision: SessionRevision,
    view: View,
    before: Option<i64>,
    project: &TurnProjection<'_>,
) -> Result<RetainedHistory> {
    read_view_projection(
        connection,
        session,
        session_revision,
        view,
        before,
        project,
        false,
    )
    .map(|(history, _)| history)
}

pub(super) fn read_view_projection(
    connection: &Connection,
    session: &SessionId,
    session_revision: SessionRevision,
    view: View,
    before: Option<i64>,
    project: &TurnProjection<'_>,
    allow_prefix: bool,
) -> Result<(RetainedHistory, Option<TurnId>)> {
    project_view(
        connection,
        session,
        session_revision,
        view,
        Some(project),
        ProjectionRange {
            before,
            allow_prefix,
            ..ProjectionRange::default()
        },
    )
}

pub(super) fn verify_replacement_projection(
    connection: &Connection,
    session: &SessionId,
    session_revision: SessionRevision,
    view: View,
    project: &TurnProjection<'_>,
) -> Result<()> {
    project_view(
        connection,
        session,
        session_revision,
        view,
        Some(project),
        ProjectionRange {
            reserve_maintenance_turn: true,
            head_only_recordless_maintenance: true,
            ..ProjectionRange::default()
        },
    )?;
    Ok(())
}

/// Read the full basis and its annotations without assembling turn snapshots.
pub(super) fn read_view_annotations(
    connection: &Connection,
    session: &SessionId,
    session_revision: SessionRevision,
    view: View,
    before: Option<i64>,
) -> Result<RetainedHistory> {
    project_view(
        connection,
        session,
        session_revision,
        view,
        None,
        ProjectionRange {
            before,
            ..ProjectionRange::default()
        },
    )
    .map(|(history, _)| history)
}

#[derive(Default)]
pub(super) struct ProjectionRange {
    pub(super) before: Option<i64>,
    pub(super) allow_prefix: bool,
    /// Later turn heads still contribute to the basis.
    pub(super) records_through: Option<i64>,
    /// The caller's projector emits no records for successful recordless maintenance.
    pub(super) head_only_recordless_maintenance: bool,
    /// Leave room for the successful standalone producer of a prospective replacement.
    pub(super) reserve_maintenance_turn: bool,
}

#[derive(Deserialize)]
struct BasisHead {
    binding: TurnBinding,
    position: JournalPosition,
}

pub(super) fn project_view(
    connection: &Connection,
    session: &SessionId,
    session_revision: SessionRevision,
    view: View,
    project: Option<&TurnProjection<'_>>,
    range: ProjectionRange,
) -> Result<(RetainedHistory, Option<TurnId>)> {
    // An installed replacement with no submitted input was verified as a
    // successful maintenance outcome. A settled ordinary producer needs an input.
    let mut query = connection.prepare(
        "SELECT ordinal,id,head,stored_bytes,
                CASE WHEN ?6 AND history_len=0 AND settled_ms IS NOT NULL
                THEN EXISTS(SELECT 1 FROM context_replacements WHERE turn_ordinal=turns.ordinal)
                     AND NOT EXISTS(SELECT 1 FROM submissions WHERE session=turns.session AND turn=turns.id)
                ELSE 0 END
         FROM turns
         WHERE session=?1 AND ordinal>?2 AND (?3 IS NULL OR ordinal<=?3) AND (?4 IS NULL OR ordinal<?4)
         ORDER BY ordinal LIMIT ?5",
    ).map_err(database_error)?;
    let mut annotations = view
        .annotation_after
        .map(|after| {
            super::annotation::idle_records(connection, session, &view.spans, after, range.before)
        })
        .transpose()?
        .unwrap_or_default();
    let annotation_identity = (!annotations.is_empty())
        .then(|| Fingerprint::of(&annotations))
        .transpose()?;
    let mut budget = HistoryBudget::default();
    if let Some(seed) = &view.seed {
        budget.add(&seed.records)?;
    }
    let mut records: Vec<RetainedRecord> = Vec::new();
    let mut snapshots = Vec::new();
    let mut unprojected_suffix_after = None;
    let mut scanned_turns = i64::from(range.reserve_maintenance_turn);
    let mut head_bytes = usize::from(range.reserve_maintenance_turn) * super::MAX_STORED_TURN_BYTES;
    let mut snapshot_bytes = 0usize;
    for span in &view.spans {
        if unprojected_suffix_after.is_none()
            && range.records_through.is_none_or(|end| span.after <= end)
            && let Some(additions) = annotations.remove(&unsigned(span.after)?)
        {
            budget.add(&additions)?;
            let id = connection
                .query_row(
                    "SELECT id FROM turns WHERE session=?1 AND ordinal=?2",
                    params![session.as_str(), span.after],
                    |row| row.get::<_, String>(0),
                )
                .map_err(database_error)?;
            let turn = TurnId::new(id)?;
            let position = super::turn_layout::read_facts(connection, session, &turn)?.position;
            records.extend(additions.into_iter().map(|record| RetainedRecord {
                turn: turn.clone(),
                position,
                record,
            }));
        }
        let mut rows = query
            .query(params![
                session.as_str(),
                span.after,
                span.end,
                range.before,
                MAX_HISTORY_TURNS + 1,
                range.head_only_recordless_maintenance,
            ])
            .map_err(database_error)?;
        while let Some(row) = rows.next().map_err(database_error)? {
            let signed_ordinal = row.get(0).map_err(database_error)?;
            let ordinal = unsigned(signed_ordinal)?;
            let turn = TurnId::new(row.get::<_, String>(1).map_err(database_error)?)?;
            let head = row
                .get_ref(2)
                .map_err(database_error)?
                .as_blob()
                .map_err(|_| error(ErrorKind::InvalidState, "stored_data_invalid"))?;
            scanned_turns += 1;
            head_bytes += head.len();
            if scanned_turns > MAX_HISTORY_TURNS || head_bytes > MAX_HISTORY_SCAN_BYTES {
                return Err(projection_limit());
            }

            let in_range = range
                .records_through
                .is_none_or(|end| signed_ordinal <= end);
            let recordless_replacement: bool = row.get(4).map_err(database_error)?;
            let mut project_turn = project.filter(|_| {
                in_range && unprojected_suffix_after.is_none() && !recordless_replacement
            });
            if project_turn.is_some() {
                let stored = stored_bytes(row.get(3).map_err(database_error)?)?;
                snapshot_bytes = snapshot_bytes.saturating_add(stored);
                if snapshot_bytes > MAX_HISTORY_SCAN_BYTES {
                    if !range.allow_prefix {
                        return Err(projection_limit());
                    }
                    let last = records.last().ok_or_else(projection_limit)?;
                    unprojected_suffix_after = Some(last.turn.clone());
                    project_turn = None;
                }
            }
            let (position, epoch, mut projected) = if let Some(project) = project_turn {
                let state = decode_turn(connection, head, session, &turn)?;
                (state.position(), state.binding().epoch, project(&state))
            } else {
                let head: BasisHead = decode(head)?;
                if &head.binding.session != session || head.binding.turn != turn {
                    return Err(error(
                        ErrorKind::InvalidState,
                        "stored_turn_binding_mismatch",
                    ));
                }
                (head.position, head.binding.epoch, Vec::new())
            };
            if in_range && unprojected_suffix_after.is_none() {
                if let Some(additions) = annotations.remove(&ordinal) {
                    projected.extend(additions);
                }
                match budget.add(&projected) {
                    Ok(()) => records.extend(projected.into_iter().map(|record| RetainedRecord {
                        turn: turn.clone(),
                        position,
                        record,
                    })),
                    Err(error) if range.allow_prefix && error == projection_limit() => {
                        let last = records.last().ok_or(error)?;
                        unprojected_suffix_after = Some(last.turn.clone());
                    }
                    Err(error) => return Err(error),
                }
            }
            // The basis describes the full source even when only a complete-turn
            // prefix fits the projection. Claim and installation verify it again.
            snapshots.push((
                HistoryTail {
                    turn,
                    ordinal,
                    position,
                },
                epoch,
            ));
        }
    }
    let history = RetainedHistory {
        basis: HistoryBasis {
            view: view.id,
            tail: snapshots.last().map(|(tail, _)| tail.clone()),
            fingerprint: {
                let base = Fingerprint::of(&(session, view.id, view.seed_identity, snapshots))?;
                match annotation_identity {
                    Some(additions) => Fingerprint::of(&(base, additions))?,
                    None => base,
                }
            },
        },
        session_revision,
        seed: view.seed,
        records,
    };
    Ok((history, unprojected_suffix_after))
}

#[derive(Default)]
struct HistoryBudget {
    records: usize,
    bytes: usize,
}

impl HistoryBudget {
    fn add(&mut self, records: &[HistoryRecord]) -> Result<()> {
        if self.records + records.len() > MAX_HISTORY_RECORDS {
            return Err(projection_limit());
        }
        for record in records {
            self.bytes += encode(record)?.len() + usize::from(self.records != 0);
            self.records += 1;
            if self.bytes > MAX_HISTORY_BYTES - 2 {
                return Err(projection_limit());
            }
        }
        Ok(())
    }
}

fn projection_limit() -> agent_kit_core::Error {
    error(ErrorKind::LimitExceeded, "history_projection_limit")
}

/// Context size from the last inference that contributed to published history.
/// Internal calls and earlier, larger requests do not measure the active context.
fn context_tokens(state: &TurnState) -> Option<u64> {
    let published = state
        .history()
        .records()
        .iter()
        .map(|HistoryRecord::Message(message)| message);
    state
        .latest_published_inference(published)
        .and_then(|(_, outcome)| outcome.context_tokens())
}

/// A turn's stored size: its head, parts and distinct messages.
pub(crate) fn stored_bytes(value: i64) -> Result<usize> {
    usize::try_from(value).map_err(|_| error(ErrorKind::InvalidState, "stored_data_invalid"))
}

/// A stored 32-byte identity.
pub(crate) fn stored_identity(bytes: Vec<u8>) -> Result<Fingerprint> {
    let bytes: [u8; 32] = bytes
        .try_into()
        .map_err(|_| error(ErrorKind::InvalidState, "stored_data_invalid"))?;
    Ok(Fingerprint::from_bytes(bytes))
}
