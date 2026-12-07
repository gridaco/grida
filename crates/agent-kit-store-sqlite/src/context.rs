//! Retained model context replacements backed by owned turn records.

use super::history::{
    HistoryBasis, HistorySeed, HistorySelection, ProjectionRange, RetainedHistory, View,
    latest_history_turn_in, ordinal as turn_ordinal, project_view, read_view,
    read_view_annotations, read_view_projection, require_basis, seed_bytes, select_view,
    stored_identity, verify_replacement_projection,
};
use super::{
    Acquired, ClaimRecord, MAX_HISTORY_BYTES, PreparedClaim, SqliteStore, bump_revision, commit,
    database_error, decode, error, execute, finish_claim, has_live_session_owner, load_session,
    load_turn, lookup_request, register_owner, require_new_turn, require_revision, save_request,
    save_session, sql_number, turn_layout, turn_view,
};
use agent_kit_core::history::HistoryRecord;
use agent_kit_core::messages::OutcomeStatus;
use agent_kit_core::turn::{JournalAction, JournalChange, TurnBinding, TurnState};
use agent_kit_core::{ChangeId, Envelope, ErrorKind, Fingerprint, Result, SessionId, TurnId};
use agent_kit_sessions::{ClaimOutcome, SessionRevision};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// An owned turn that begins from an opaque checkpoint rather than a submission.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnpromptedClaim {
    pub session: SessionId,
    pub turn: TurnId,
    pub request: ChangeId,
    pub expected_revision: SessionRevision,
    pub expected_context: HistoryBasis,
    pub checkpoint: Envelope,
}

/// A candidate that replaces preceding model context after its producing turn.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ContextInstall {
    pub session: SessionId,
    pub turn: TurnId,
    pub expected_context: HistoryBasis,
    pub expected_outcome: Fingerprint,
    pub replacement: HistorySeed,
    /// Last source turn covered by the replacement. Later source turns stay
    /// in context. With no boundary, the replacement covers the full source.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub covered_through: Option<TurnId>,
}

/// Publish the accepted prefix from a settled ordinary turn's final checkpoint.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TurnContextInstall {
    pub session: SessionId,
    pub turn: TurnId,
    pub expected_context: HistoryBasis,
    /// Fingerprint of the settled producer's final checkpoint. Its contents are opaque to the store.
    pub expected_checkpoint: Fingerprint,
    pub replacement: HistorySeed,
    /// Must precede the producer. The producing turn's own records remain in context.
    pub covered_through: TurnId,
}

enum ContextProof {
    Maintenance(Fingerprint),
    SettledTurn(Fingerprint),
}

struct ContextPublication {
    session: SessionId,
    turn: TurnId,
    expected_context: HistoryBasis,
    replacement: HistorySeed,
    covered_through: Option<TurnId>,
    identity: Fingerprint,
    proof: ContextProof,
}

/// A bounded oldest projection with the exact basis of its full source.
#[derive(Clone, Debug, PartialEq)]
pub struct ContextPrefix {
    pub history: RetainedHistory,
    /// The last projected nonempty turn when a suffix did not fit. All later
    /// turns remain outside the projection and must be retained.
    pub unprojected_suffix_after: Option<TurnId>,
}

/// The requested model projection. Every variant verifies the full selected basis.
pub enum ModelContextSelection {
    Full {
        before_turn: Option<TurnId>,
    },
    Through {
        before_turn: Option<TurnId>,
        turn: TurnId,
    },
    Prefix,
}

impl SqliteStore {
    /// Read model context with a projector that emits no records for a successful
    /// standalone maintenance turn with no published history. Installed producers
    /// of that kind still contribute their verified heads and idle annotations.
    pub async fn model_context_with(
        &self,
        session: SessionId,
        selection: ModelContextSelection,
        project: impl Fn(&TurnState) -> Vec<HistoryRecord> + Send + 'static,
    ) -> Result<ContextPrefix> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            let (before_turn, through, allow_prefix) = match selection {
                ModelContextSelection::Full { before_turn } => (before_turn, None, false),
                ModelContextSelection::Through { before_turn, turn } => {
                    (before_turn, Some(turn), false)
                }
                ModelContextSelection::Prefix => (None, None, true),
            };
            let revision = load_session(connection, &session)?.revision;
            let (view, before) = context_view(connection, &session, before_turn)?;
            let records_through = through
                .map(|turn| {
                    context_boundary(connection, &session, &view, before, &turn)?
                        .ok_or_else(context_boundary_changed)
                })
                .transpose()?;
            let (history, unprojected_suffix_after) = project_view(
                connection,
                &session,
                revision,
                view,
                Some(&project),
                ProjectionRange {
                    before,
                    allow_prefix,
                    records_through,
                    head_only_recordless_maintenance: true,
                    ..ProjectionRange::default()
                },
            )?;
            Ok(ContextPrefix {
                history,
                unprojected_suffix_after,
            })
        })
        .await
    }

    /// Read the selected history view with its latest eligible context replacement.
    pub async fn context_history_with(
        &self,
        session: SessionId,
        before_turn: Option<TurnId>,
        project: impl Fn(&TurnState) -> Vec<HistoryRecord> + Send + 'static,
    ) -> Result<RetainedHistory> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            let revision = load_session(connection, &session)?.revision;
            read_context(connection, &session, revision, before_turn, &project)
        })
        .await
    }

    /// Read the exact model-context basis without loading its turn snapshots.
    pub async fn context_basis(
        &self,
        session: SessionId,
        before_turn: Option<TurnId>,
    ) -> Result<HistoryBasis> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            let revision = load_session(connection, &session)?.revision;
            let (view, before) = context_view(connection, &session, before_turn)?;
            Ok(read_view_annotations(connection, &session, revision, view, before)?.basis)
        })
        .await
    }

    /// Check a prospective partial replacement with the same projector and limits
    /// as `model_context_with`. Reserve space for the bounded seed and the new
    /// standalone producer's head. Its unpublished operations are outside the model view.
    pub async fn verify_context_replacement_projection_with(
        &self,
        session: SessionId,
        expected: HistoryBasis,
        covered_through: TurnId,
        replacement_bound: HistorySeed,
        project: impl Fn(&TurnState) -> Vec<HistoryRecord> + Send + 'static,
    ) -> Result<()> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            let revision = load_session(connection, &session)?.revision;
            let (view, before) = context_view(connection, &session, None)?;
            let basis = read_view_annotations(connection, &session, revision, view, before)?.basis;
            require_basis(&basis, &expected)?;
            let (mut view, before) = context_view(connection, &session, None)?;
            let through = context_boundary(connection, &session, &view, before, &covered_through)?
                .ok_or_else(context_boundary_changed)?;
            trim_replaced_prefix(&mut view, through, through);
            seed_bytes(&replacement_bound)?;
            view.seed = Some(replacement_bound);
            verify_replacement_projection(connection, &session, revision, view, &project)
        })
        .await
    }

    /// Project a complete-turn context prefix within the ordinary projection and
    /// snapshot scan budgets. If no nonempty turn fits, refuse. Bounded reads of
    /// the remaining turn heads verify the basis of the entire source.
    pub async fn context_prefix_with(
        &self,
        session: SessionId,
        project: impl Fn(&TurnState) -> Vec<HistoryRecord> + Send + 'static,
    ) -> Result<ContextPrefix> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            let revision = load_session(connection, &session)?.revision;
            let (view, before) = context_view(connection, &session, None)?;
            let (history, unprojected_suffix_after) =
                read_view_projection(connection, &session, revision, view, before, &project, true)?;
            Ok(ContextPrefix {
                history,
                unprojected_suffix_after,
            })
        })
        .await
    }

    /// Claim an idle session with an empty queue. The checkpoint and lease
    /// are recorded together, and retries of an accepted claim are observational.
    pub async fn claim_unprompted(&self, request: UnpromptedClaim) -> Result<ClaimOutcome> {
        self.claim_unprompted_for(request, None).await
    }

    /// Claim maintenance ahead of the exact queue head without selecting it.
    pub async fn claim_unprompted_before_input(
        &self,
        request: UnpromptedClaim,
        head: ChangeId,
    ) -> Result<ClaimOutcome> {
        self.claim_unprompted_for(request, Some(head)).await
    }

    async fn claim_unprompted_for(
        &self,
        request: UnpromptedClaim,
        head: Option<ChangeId>,
    ) -> Result<ClaimOutcome> {
        let inner = Arc::clone(&self.inner);
        let prepared = execute(Arc::clone(&inner), move |inner, connection| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(database_error)?;
            let id = &request.session;
            let fingerprint = match &head {
                Some(head) => Fingerprint::of(&(&request, head))?,
                None => Fingerprint::of(&request)?,
            };
            if let Some(receipt) = lookup_request::<ClaimRecord>(
                &transaction, id, "unprompted-claim", &request.request, fingerprint,
            )? {
                return Ok(PreparedClaim::Existing(turn_view(
                    inner, &load_turn(inner, &transaction, id, &receipt.turn)?,
                )?));
            }
            let mut session = load_session(&transaction, id)?;
            require_revision(&session, request.expected_revision)?;
            if session.paused {
                return Err(error(ErrorKind::InvalidState, "session_admission_paused"));
            }
            if session.active_turn.is_some() {
                return Err(error(ErrorKind::Conflict, "session_turn_active"));
            }
            let queued: Option<String> = transaction.query_row(
                "SELECT q.id FROM runnable_queue AS q WHERE q.session=?1 ORDER BY q.queue_order LIMIT 1",
                [id.as_str()], |row| row.get(0),
            ).optional().map_err(database_error)?;
            if queued.as_deref() != head.as_ref().map(ChangeId::as_str) {
                return Err(error(ErrorKind::Conflict, "session_queue_waiting"));
            }
            let (view, before) = context_view(&transaction, id, None)?;
            let history = read_view_annotations(&transaction, id, session.revision, view, before)?;
            require_basis(&history.basis, &request.expected_context)?;
            require_new_turn(&transaction, id, &request.turn)?;
            let mut state = TurnState::with_driver_state(TurnBinding {
                session: id.clone(), turn: request.turn.clone(), epoch: 1,
            }, session.driver_state.clone())?;
            state.apply(JournalChange::new(
                request.request.clone(),
                state.binding().clone(),
                state.position(),
                state.controls().revision,
                vec![JournalAction::SetCheckpoint(request.checkpoint)],
            )?)?;
            turn_layout::write(&inner.turns, &transaction, &state, true)?;
            let owner = register_owner(inner, &transaction, &state)?;
            session.active_turn = Some(request.turn.clone());
            bump_revision(&mut session)?;
            save_session(&transaction, id, &session)?;
            save_request(&transaction, id, "unprompted-claim", &request.request, fingerprint,
                &ClaimRecord::new(request.turn))?;
            commit(inner, transaction)?;
            Ok(PreparedClaim::Acquired(Acquired {
                binding: state.binding().clone(), configuration: session.configuration,
                inputs: Vec::new(), owner,
            }))
        }).await?;
        finish_claim(inner, prepared)
    }

    /// Install once after a successful retained outcome. A changed context,
    /// source view or newer claimed turn leaves the prior replacement intact.
    /// Queued submissions are independent of this model-context boundary.
    pub async fn install_context(&self, request: ContextInstall) -> Result<()> {
        let identity = Fingerprint::of(&request)?;
        self.publish_context(ContextPublication {
            session: request.session,
            turn: request.turn,
            expected_context: request.expected_context,
            replacement: request.replacement,
            covered_through: request.covered_through,
            identity,
            proof: ContextProof::Maintenance(request.expected_outcome),
        })
        .await
    }

    /// Hand off a committed active-turn prefix before another turn can claim it.
    /// An exact retry is observational, including after the history has moved on.
    pub async fn install_settled_turn_context(&self, request: TurnContextInstall) -> Result<()> {
        let identity = Fingerprint::of(&("settled-turn-context", &request))?;
        self.publish_context(ContextPublication {
            session: request.session,
            turn: request.turn,
            expected_context: request.expected_context,
            replacement: request.replacement,
            covered_through: Some(request.covered_through),
            identity,
            proof: ContextProof::SettledTurn(request.expected_checkpoint),
        })
        .await
    }

    async fn publish_context(&self, request: ContextPublication) -> Result<()> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(database_error)?;
            let id = &request.session;
            let session = load_session(&transaction, id)?;
            let (source_view, ordinal) = select_view(
                &transaction, id, HistorySelection::BeforeTurn(request.turn.clone()),
            )?;
            let ordinal = ordinal
                .ok_or_else(|| error(ErrorKind::InvalidState, "stored_data_invalid"))?;
            let view = sql_number(source_view.id.0)?;
            let existing: Option<Vec<u8>> = transaction.query_row(
                "SELECT identity FROM context_replacements WHERE session=?1 AND view=?2 AND turn_ordinal=?3",
                params![id.as_str(), view, ordinal], |row| row.get(0),
            ).optional().map_err(database_error)?;
            if let Some(existing) = existing {
                return if existing.as_slice() == request.identity.bytes() { Ok(()) } else {
                    Err(error(ErrorKind::Conflict, "context_replacement_identity_reused"))
                };
            }
            let (current_view, _) = select_view(&transaction, id, HistorySelection::Current)?;
            if current_view.id != source_view.id || session.active_turn.is_some() {
                return Err(error(ErrorKind::Conflict, "context_install_basis_changed"));
            }
            let settled_turn = match request.proof {
                ContextProof::Maintenance(expected) => {
                    let latest: Option<i64> = transaction.query_row(
                        "SELECT MAX(ordinal) FROM turns WHERE session=?1",
                        [id.as_str()], |row| row.get(0),
                    ).map_err(database_error)?;
                    if latest != Some(ordinal) {
                        return Err(error(ErrorKind::Conflict, "context_install_basis_changed"));
                    }
                    let state = load_turn(inner, &transaction, id, &request.turn)?;
                    let outcome = state.outcome().ok_or_else(|| error(ErrorKind::Conflict, "context_outcome_missing"))?;
                    if outcome.status != OutcomeStatus::Succeeded || Fingerprint::of(outcome)? != expected {
                        return Err(error(ErrorKind::Conflict, "context_outcome_changed"));
                    }
                    false
                }
                ContextProof::SettledTurn(expected) => {
                    if latest_history_turn_in(&transaction, id)?.as_ref() != Some(&request.turn)
                        || has_live_session_owner(inner, id)?
                    {
                        return Err(error(ErrorKind::Conflict, "context_install_basis_changed"));
                    }
                    let has_input: bool = transaction.query_row(
                        "SELECT EXISTS(SELECT 1 FROM submissions WHERE session=?1 AND turn=?2 AND state='completed')",
                        params![id.as_str(), request.turn.as_str()], |row| row.get(0),
                    ).map_err(database_error)?;
                    let state = load_turn(inner, &transaction, id, &request.turn)?;
                    if !has_input || state.outcome().is_none() {
                        return Err(error(ErrorKind::Conflict, "context_outcome_missing"));
                    }
                    let checkpoint = state.checkpoint().map(Fingerprint::of).transpose()?;
                    if checkpoint != Some(expected) {
                        return Err(error(ErrorKind::Conflict, "context_checkpoint_changed"));
                    }
                    true
                }
            };
            let (context, before) = context_view(&transaction, id, Some(request.turn))?;
            let through = match &request.covered_through {
                Some(turn) => context_boundary(&transaction, id, &context, before, turn)?,
                None => Some(ordinal),
            };
            let history = read_view_annotations(&transaction, id, session.revision, context, before)?;
            require_basis(&history.basis, &request.expected_context)?;
            let seed = seed_bytes(&request.replacement)?;
            let through = through.filter(|through| !settled_turn || *through < ordinal)
                .ok_or_else(context_boundary_changed)?;
            transaction.execute(
                "INSERT INTO context_replacements(session,view,turn_ordinal,through_ordinal,seed,identity)
                 VALUES(?1,?2,?3,?4,?5,?6)",
                params![id.as_str(), view, ordinal, through, seed, request.identity.bytes().as_slice()],
            ).map_err(database_error)?;
            commit(inner, transaction)?;
            Ok(())
        }).await
    }
}

fn read_context(
    connection: &Connection,
    session: &SessionId,
    revision: SessionRevision,
    before_turn: Option<TurnId>,
    project: &dyn Fn(&TurnState) -> Vec<HistoryRecord>,
) -> Result<RetainedHistory> {
    let (view, before) = context_view(connection, session, before_turn)?;
    read_view(connection, session, revision, view, before, project)
}

fn context_view(
    connection: &Connection,
    session: &SessionId,
    before_turn: Option<TurnId>,
) -> Result<(View, Option<i64>)> {
    let selection = before_turn.map_or(HistorySelection::Current, HistorySelection::BeforeTurn);
    let (mut view, before) = select_view(connection, session, selection)?;
    view.annotation_after = Some(view.spans.first().map_or(view.after, |span| span.after));
    let mut query = connection
        .prepare_cached(
            "SELECT c.turn_ordinal,c.through_ordinal,c.seed,c.identity,
                    EXISTS(SELECT 1 FROM turns WHERE session=?1 AND ordinal=c.turn_ordinal)
                    AND EXISTS(SELECT 1 FROM turns WHERE session=?1 AND ordinal=c.through_ordinal)
             FROM context_replacements AS c
             WHERE c.session=?1 AND c.view=?2 AND c.turn_ordinal>?3 AND c.turn_ordinal<=?4
             ORDER BY c.turn_ordinal DESC LIMIT 1",
        )
        .map_err(database_error)?;
    // A checkpoint remains eligible only if its producing turn survived the edit.
    // Its coverage can end in an older span than the producing turn.
    for span in view.spans.iter().rev() {
        let end = span.end.unwrap_or(i64::MAX);
        let end = before.map_or(end, |before| end.min(before - 1));
        if end <= span.after {
            continue;
        }
        let replacement = query
            .query_row(
                params![session.as_str(), sql_number(span.id.0)?, span.after, end],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, Vec<u8>>(2)?,
                        row.get::<_, Vec<u8>>(3)?,
                        row.get::<_, bool>(4)?,
                    ))
                },
            )
            .optional()
            .map_err(database_error)?;
        let Some((ordinal, through, seed, identity, anchors_exist)) = replacement else {
            continue;
        };
        if seed.len() > MAX_HISTORY_BYTES
            || !anchors_exist
            || through > ordinal
            || !context_contains_turn(&view, before, through)
        {
            return Err(error(
                ErrorKind::InvalidState,
                "stored_context_replacement_invalid",
            ));
        }
        // A full replacement covers the history before the maintenance turn.
        // Contributions anchored after the maintenance turn are still newer.
        let annotation_after = if through == ordinal {
            through - 1
        } else {
            through
        };
        trim_replaced_prefix(&mut view, through, annotation_after);
        view.seed = Some(decode(&seed)?);
        view.seed_identity = Some(stored_identity(identity)?);
        break;
    }
    Ok((view, before))
}

fn trim_replaced_prefix(view: &mut View, through: i64, annotation_after: i64) {
    // A span ending exactly here can still own annotations at the boundary.
    view.spans
        .retain(|span| span.end.is_none_or(|end| end >= through));
    for span in &mut view.spans {
        span.after = span.after.max(through);
    }
    view.annotation_after = Some(annotation_after);
}

fn context_boundary(
    connection: &Connection,
    session: &SessionId,
    view: &View,
    before: Option<i64>,
    turn: &TurnId,
) -> Result<Option<i64>> {
    let Some(ordinal) = turn_ordinal(connection, session, turn)? else {
        return Ok(None);
    };
    if context_contains_turn(view, before, ordinal) {
        return Ok(Some(ordinal));
    }
    if let Some(after) = view.annotation_after
        && super::annotation::has_idle_record_at(
            connection,
            session,
            &view.spans,
            after,
            before,
            ordinal,
        )?
    {
        return Ok(Some(ordinal));
    }
    Ok(None)
}

fn context_boundary_changed() -> agent_kit_core::Error {
    error(ErrorKind::Conflict, "context_coverage_boundary_changed")
}

fn context_contains_turn(view: &View, before: Option<i64>, ordinal: i64) -> bool {
    before.is_none_or(|before| ordinal < before)
        && view.spans.iter().any(|span| span.contains(ordinal))
}
