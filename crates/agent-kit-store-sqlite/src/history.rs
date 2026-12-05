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
use agent_kit_core::turn::{JournalPosition, TurnState};
use agent_kit_core::{
    ChangeId, Envelope, Error, ErrorKind, Fingerprint, Result, SessionId, TurnId,
};
use agent_kit_sessions::{Acceptance, CreateSession, SessionCreated, SessionRevision, Submission};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::Arc};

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

type TurnProjection<'a> = dyn Fn(&TurnState) -> Vec<HistoryRecord> + 'a;

const REPLAY_PAGE_TURNS: i64 = 32;
const REPLAY_WINDOW_RECORDS: usize = 128;
const REPLAY_WINDOW_BYTES: usize = 256 * 1024;
const MAX_REPLAY_RECORD_BYTES: usize = 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplayCursor {
    view: SessionRevision,
    boundary: ReplayBoundary,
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
}

/// Reads for one turn participating in a transcript page. Every read sees the
/// same committed snapshot as the turn and the page cursor.
pub struct ReplayTurnSource<'a> {
    connection: &'a Connection,
    session: &'a SessionId,
    turn: &'a TurnId,
}

impl ReplayTurnSource<'_> {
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
    after: i64,
    end: i64,
    prefix: Option<Vec<HistoryRecord>>,
    active: Option<Vec<HistoryRecord>>,
    project: fn(&TurnState) -> Vec<HistoryRecord>,
}

impl HistoryReplay {
    pub async fn next(&mut self) -> Result<Option<Vec<HistoryRecord>>> {
        if let Some(prefix) = self.prefix.take() {
            return Ok(Some(prefix));
        }
        if self.after >= self.end {
            return Ok(self.active.take());
        }
        let session = self.session.clone();
        let (after, end, project) = (self.after, self.end, self.project);
        let (after, records) = execute(Arc::clone(&self.inner), move |_, connection| {
            read_replay_page(connection, &session, after, end, project)
        })
        .await?;
        self.after = after;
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
                after: view.after,
                end,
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
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(database_error)?;
            let fingerprint = Fingerprint::of(&request)?;
            let destination = &request.create.id;
            if let Some(receipt) = lookup_request(
                &transaction,
                destination,
                "create",
                &request.create.request,
                fingerprint,
            )? {
                return Ok(receipt);
            }
            let revision = load_session(&transaction, &request.source)?.revision;
            let history = read_history(
                &transaction,
                &request.source,
                revision,
                HistorySelection::Current,
                &project,
            )?;
            require_basis(&history.basis, &request.expected_history)?;
            let seed = make_seed(history)?;
            let receipt = insert_session(&transaction, &request.create, inner, Some(&seed))?;
            save_request(
                &transaction,
                destination,
                "create",
                &request.create.request,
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
            let history = read_history(&transaction, id, session.revision, HistorySelection::Current, &project)?;
            require_basis(&history.basis, &request.expected_history)?;
            let end: i64 = transaction.query_row(
                "SELECT COALESCE(MAX(ordinal),0) FROM turns WHERE session=?1",
                [id.as_str()],
                |row| row.get(0),
            ).map_err(database_error)?;
            let seed = make_seed(history)?;
            if let Some(projection) = inner.conversations {
                let previous: Option<String> = transaction.query_row(
                    "SELECT reply_id FROM sessions WHERE id=?1", [id.as_str()], |row| row.get(0),
                ).map_err(database_error)?;
                if let Some(previous) = previous {
                    let retained = (projection.revised_reply)(&seed, &previous)?;
                    let reply_id = retained.as_ref().map(|id| id.as_str());
                    if reply_id != Some(previous.as_str()) {
                        transaction.execute(
                            "UPDATE sessions SET reply_id=?2, unread=(?2 IS NOT NULL AND unread),
                             read_revision=read_revision+1 WHERE id=?1",
                            params![id.as_str(), reply_id],
                        ).map_err(database_error)?;
                    }
                }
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
            insert_view(&transaction, id, session.revision, Some(&seed), end)?;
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
    let (view, _) = select_view(connection, session, HistorySelection::Current)?;
    if cursor.as_ref().is_some_and(|cursor| cursor.view != view.id) {
        return Err(replay_changed());
    }
    let mut window = ReverseWindow::default();
    let boundary = cursor.map(|cursor| cursor.boundary);
    if !matches!(&boundary, Some(ReplayBoundary::Seed { .. })) {
        let end = view.end.unwrap_or(i64::MAX);
        let (upper, mut cut) = match &boundary {
            Some(ReplayBoundary::Turn { ordinal, cut })
                if *ordinal > view.after && *ordinal <= end =>
            {
                (*ordinal, cut.clone())
            }
            Some(ReplayBoundary::Turn { .. }) => return Err(replay_changed()),
            _ => (end, None),
        };
        let mut query = connection
            .prepare(
                "SELECT ordinal,id,head,started_ms,settled_ms,stored_bytes,
                        EXISTS(SELECT 1 FROM context_replacements WHERE turn_ordinal=turns.ordinal)
                 FROM turns WHERE session=?1 AND ordinal>?2 AND ordinal<=?3
                 ORDER BY ordinal DESC LIMIT ?4",
            )
            .map_err(database_error)?;
        let mut rows = query
            .query(params![
                session.as_str(),
                view.after,
                upper,
                REPLAY_PAGE_TURNS + 1
            ])
            .map_err(database_error)?;
        let mut scanned_turns = 0;
        let mut scanned_bytes = 0;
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
                return Ok(
                    window.finish(view.id, Some(ReplayBoundary::Turn { ordinal, cut: None }))
                );
            }
            let turn = TurnId::new(row.get::<_, String>(1).map_err(database_error)?)?;
            let state = decode_turn(connection, head, session, &turn)?;
            let position = state.position();
            let records = project(&state);
            let silent_account = records
                .is_empty()
                .then(|| state.outcome().and_then(|outcome| outcome.account.clone()))
                .flatten();
            let before = match cut.take() {
                Some(cut) if ordinal == upper && cut.position == position => Some(cut.before),
                Some(_) => return Err(replay_changed()),
                None => None,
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
                tail: before.is_none(),
            };
            let previous_count = window.turns.len();
            let remaining = window.collect(Some(facts), records, before, measure)?;
            if window.turns.len() != previous_count {
                enrich(
                    &state,
                    ReplayTurnSource {
                        connection,
                        session,
                        turn: &turn,
                    },
                )?;
            }
            if let Some(before) = remaining {
                return Ok(window.finish(
                    view.id,
                    Some(ReplayBoundary::Turn {
                        ordinal,
                        cut: Some(ReplayCut { before, position }),
                    }),
                ));
            }
            scanned_turns += 1;
            scanned_bytes += stored;
        }
        if cut.is_some() {
            return Err(replay_changed());
        }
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
    Ok(window.finish(view.id, older))
}

#[derive(Default)]
struct ReverseWindow {
    records: Vec<ReplayRecord>,
    turns: Vec<ReplayTurn>,
    bytes: usize,
}

impl ReverseWindow {
    fn collect(
        &mut self,
        turn: Option<ReplayTurn>,
        mut records: Vec<HistoryRecord>,
        before: Option<usize>,
        measure: fn(&HistoryRecord) -> usize,
    ) -> Result<Option<usize>> {
        if let Some(before) = before {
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
                result = Ok(Some(records.len() + 1));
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

    fn finish(mut self, view: SessionRevision, older: Option<ReplayBoundary>) -> ReplayWindow {
        self.records.reverse();
        self.turns.reverse();
        ReplayWindow {
            view,
            records: self.records,
            turns: self.turns,
            older: older.map(|boundary| ReplayCursor { view, boundary }),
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
    // A revised branch cannot inherit private observations from a discarded turn.
    transaction
        .execute(
            "DELETE FROM private_checkpoints WHERE session=?1",
            [session.as_str()],
        )
        .map_err(database_error)?;
    let bytes = seed.map(seed_bytes).transpose()?;
    let identity = seed.map(Fingerprint::of).transpose()?;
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
}

pub(super) fn select_view(
    connection: &Connection,
    session: &SessionId,
    selection: HistorySelection,
) -> Result<(View, Option<i64>)> {
    let (before, view) = match selection {
        HistorySelection::Current => (None, None),
        HistorySelection::BeforeTurn(turn) => {
            let ordinal = connection
                .query_row(
                    "SELECT ordinal FROM turns WHERE session=?1 AND id=?2",
                    params![session.as_str(), turn.as_str()],
                    |row| row.get::<_, i64>(0),
                )
                .optional()
                .map_err(database_error)?
                .ok_or_else(|| error(ErrorKind::InvalidInput, "turn_missing"))?;
            (Some(ordinal), None)
        }
        HistorySelection::View(id) => (None, Some(sql_number(id.0)?)),
    };
    let sql = match (before, view) {
        (Some(_), _) => "SELECT view,seed,after_ordinal,end_ordinal,seed_identity FROM history_views
                        WHERE session=?1 AND after_ordinal<?2 AND (end_ordinal IS NULL OR ?2<=end_ordinal)
                        ORDER BY after_ordinal DESC,view DESC LIMIT 1",
        (_, Some(_)) => "SELECT view,seed,after_ordinal,end_ordinal,seed_identity FROM history_views
                        WHERE session=?1 AND view=?2",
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
        Some(row) => {
            let seed = row
                .get_ref(1)
                .map_err(database_error)?
                .as_blob_or_null()
                .map_err(|_| error(ErrorKind::InvalidState, "stored_data_invalid"))?;
            let seed = seed
                .map(|bytes| {
                    if bytes.len() > MAX_HISTORY_BYTES {
                        return Err(projection_limit());
                    }
                    decode(bytes)
                })
                .transpose()?;
            View {
                annotation_after: None,
                id: SessionRevision(unsigned(row.get(0).map_err(database_error)?)?),
                seed,
                seed_identity: row
                    .get::<_, Option<Vec<u8>>>(4)
                    .map_err(database_error)?
                    .map(stored_identity)
                    .transpose()?,
                after: row.get(2).map_err(database_error)?,
                end: row.get(3).map_err(database_error)?,
            }
        }
        // Every session holds its current view and the view of each turn.
        None if view.is_none() => {
            return Err(error(
                ErrorKind::InvalidState,
                "stored_history_view_missing",
            ));
        }
        None => return Err(error(ErrorKind::InvalidInput, "history_view_missing")),
    };
    Ok((selected, before))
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
    let mut query = connection.prepare(
        "SELECT ordinal,id,head,stored_bytes FROM turns
         WHERE session=?1 AND ordinal>?2 AND (?3 IS NULL OR ordinal<=?3) AND (?4 IS NULL OR ordinal<?4)
         ORDER BY ordinal LIMIT ?5",
    ).map_err(database_error)?;
    let mut rows = query
        .query(params![
            session.as_str(),
            view.after,
            view.end,
            before,
            MAX_HISTORY_TURNS + 1
        ])
        .map_err(database_error)?;
    let annotations = super::annotation::idle_records(connection, session, &view, before)?;
    let annotation_identity = (!annotations.is_empty())
        .then(|| Fingerprint::of(&annotations))
        .transpose()?;
    let mut annotations = annotations;
    let mut budget = HistoryBudget::default();
    if let Some(seed) = &view.seed {
        budget.add(&seed.records)?;
    }
    let mut records: Vec<RetainedRecord> = Vec::new();
    if let Some(additions) = annotations.remove(&unsigned(view.after)?) {
        budget.add(&additions)?;
        let id = connection
            .query_row(
                "SELECT id FROM turns WHERE session=?1 AND ordinal=?2",
                params![session.as_str(), view.after],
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
    let mut snapshots = Vec::new();
    let mut unprojected_suffix_after = None;
    let mut scanned_turns = 0;
    let mut scanned_bytes = 0;
    while let Some(row) = rows.next().map_err(database_error)? {
        let ordinal = unsigned(row.get(0).map_err(database_error)?)?;
        let turn = TurnId::new(row.get::<_, String>(1).map_err(database_error)?)?;
        let head = row
            .get_ref(2)
            .map_err(database_error)?
            .as_blob()
            .map_err(|_| error(ErrorKind::InvalidState, "stored_data_invalid"))?;
        scanned_turns += 1;
        scanned_bytes += stored_bytes(row.get(3).map_err(database_error)?)?;
        if scanned_turns > MAX_HISTORY_TURNS || scanned_bytes > MAX_HISTORY_SCAN_BYTES {
            return Err(projection_limit());
        }
        let state = decode_turn(connection, head, session, &turn)?;
        let position = state.position();
        if unprojected_suffix_after.is_none() {
            let mut projected = project(&state);
            if let Some(additions) = annotations.remove(&ordinal) {
                projected.extend(additions);
            }
            match budget.add(&projected) {
                Ok(()) => records.extend(projected.into_iter().map(|record| RetainedRecord {
                    turn: turn.clone(),
                    position,
                    record,
                })),
                Err(error) if allow_prefix && error == projection_limit() => {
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
            state.binding().epoch,
        ));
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
