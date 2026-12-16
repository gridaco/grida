//! Accept an identified input directly into a running turn or into the queue.

use super::*;

pub(super) const KIND: &str = "follow-up";

/// `intent` binds the client's original content and options before preparation.
/// The store also binds the exact prepared submission and requested destination.
#[derive(Clone, Debug, Serialize)]
pub struct FollowUp {
    pub session: SessionId,
    pub input: Submission,
    pub intent: Fingerprint,
    /// None requests ordinary queue placement. A named turn is the only
    /// permitted recipient of a direct contribution.
    pub expected_turn: Option<TurnId>,
}

/// The original delivery decision, independent of later queue controls.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FollowUpReceipt {
    pub acceptance: Acceptance,
    pub intent: Fingerprint,
    pub expected_turn: Option<TurnId>,
    pub outcome: FollowUpOutcome,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FollowUpOutcome {
    Steered { turn: TurnId },
    Queued { reason: Option<String> },
}

type Eligibility = Box<dyn FnOnce(&TurnState) -> Result<bool> + Send>;

enum Delivery {
    Steer {
        records: Vec<HistoryRecord>,
        eligible: Eligibility,
    },
    Hold {
        expected: Box<TurnView>,
        eligible: Eligibility,
    },
    Queue {
        reason: Option<String>,
    },
}

impl SqliteStore {
    /// Read a delivery decision by input identity before recapturing resources.
    /// The caller must check the original intent and target on a retry.
    pub async fn follow_up_receipt(
        &self,
        session: SessionId,
        id: ChangeId,
    ) -> Result<Option<FollowUpReceipt>> {
        execute(Arc::clone(&self.inner), move |_, db| {
            load_session(db, &session)?;
            retained_request(db, &session, KIND, &id)
        })
        .await
    }

    /// Read current disposition together with the immutable original decision.
    /// An ordinary submission has no follow-up receipt.
    pub async fn input_with_follow_up(
        &self,
        session: SessionId,
        id: ChangeId,
    ) -> Result<Option<(InputView, Option<FollowUpReceipt>)>> {
        execute(Arc::clone(&self.inner), move |_, db| {
            load_session(db, &session)?;
            let Some(input) = find_input(db, &session, &id)? else {
                return Ok(None);
            };
            Ok(Some((input, retained_request(db, &session, KIND, &id)?)))
        })
        .await
    }

    /// Append the contribution derived from the submission at the current
    /// journal position. The eligibility check must be pure and bounded.
    /// None means the exact target was unavailable and nothing was written.
    /// The caller can then prepare a queue submission outside the transaction.
    pub async fn try_steer_input(
        &self,
        request: FollowUp,
        records: Vec<HistoryRecord>,
        eligible: impl FnOnce(&TurnState) -> Result<bool> + Send + 'static,
    ) -> Result<Option<FollowUpReceipt>> {
        self.deliver_follow_up(
            request,
            Delivery::Steer {
                records,
                eligible: Box::new(eligible),
            },
        )
        .await
    }

    /// Reserve a contribution for this exact suspended step without resolving
    /// its wait, changing the journal, or making the input independently runnable.
    /// The driver publishes the contribution with the resumed step's history.
    pub async fn try_hold_input(
        &self,
        request: FollowUp,
        expected: TurnView,
        eligible: impl FnOnce(&TurnState) -> Result<bool> + Send + 'static,
    ) -> Result<Option<FollowUpReceipt>> {
        self.deliver_follow_up(
            request,
            Delivery::Hold {
                expected: Box::new(expected),
                eligible: Box::new(eligible),
            },
        )
        .await
    }

    /// Accept independent work, preserving the admission hold and any reason
    /// the requested turn could not receive it. Exact retries replay first.
    pub async fn queue_follow_up(
        &self,
        request: FollowUp,
        reason: Option<String>,
    ) -> Result<FollowUpReceipt> {
        self.deliver_follow_up(request, Delivery::Queue { reason })
            .await?
            .ok_or_else(|| error(ErrorKind::InvalidState, "follow_up_receipt_missing"))
    }

    async fn deliver_follow_up(
        &self,
        request: FollowUp,
        delivery: Delivery,
    ) -> Result<Option<FollowUpReceipt>> {
        execute(Arc::clone(&self.inner), move |inner, db| {
            let fingerprint = Fingerprint::of(&request)?;
            let tx = db
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(database_error)?;
            let FollowUp {
                session,
                input,
                intent,
                expected_turn,
            } = request;
            if let Some(receipt) = lookup_request(&tx, &session, KIND, &input.id, fingerprint)? {
                return Ok(Some(receipt));
            }
            let mut chat = load_session(&tx, &session)?;
            // An ordinary submission occupies this identity even when the
            // requested target is already gone and the payload is identical.
            if find_input(&tx, &session, &input.id)?.is_some() {
                return Err(error(ErrorKind::Conflict, "request_identity_reused"));
            }
            let (acceptance, outcome) = match delivery {
                Delivery::Steer { records, eligible } => {
                    let turn = expected_turn.as_ref().ok_or_else(|| {
                        error(ErrorKind::InvalidInput, "follow_up_target_required")
                    })?;
                    if chat.active_turn.as_ref() != Some(turn) {
                        return Ok(None);
                    }
                    let state = load_turn(inner, &tx, &session, turn)?;
                    if !is_running(inner, &state)? || !eligible(&state)? {
                        return Ok(None);
                    }
                    let acceptance = accept_input(
                        inner,
                        &tx,
                        &session,
                        &mut chat,
                        &input,
                        InputPlacement::Transferred(turn),
                    )?;
                    let control = ControlRequest {
                        id: ChangeId::new(format!("follow-up/{}", fingerprint.to_hex()))?,
                        session: session.clone(),
                        expected_revision: chat.revision,
                        action: SessionControl::AppendHistory {
                            turn: turn.clone(),
                            expected: state.controls().revision,
                            expected_history: state.history().position(),
                            records,
                        },
                    };
                    apply_control(inner, &tx, &control, chat, Some(state))?;
                    (acceptance, FollowUpOutcome::Steered { turn: turn.clone() })
                }
                Delivery::Hold { expected, eligible } => {
                    let turn = &expected.binding.turn;
                    if chat.paused
                        || chat.active_turn.as_ref() != Some(turn)
                        || expected_turn.as_ref() != Some(turn)
                        || expected.binding.session != session
                    {
                        return Ok(None);
                    }
                    let state = load_turn(inner, &tx, &session, turn)?;
                    if !state.is_suspended()
                        || !state.controls().admits_work()
                        || !state.waits().values().any(|wait| wait.is_pending())
                        || turn_view(inner, &state)? != *expected
                        || !eligible(&state)?
                    {
                        return Ok(None);
                    }
                    // Unlike live steering, a reservation has no journal write
                    // to bound it yet. Limit the turn's transfer set separately
                    // from the ordinary queue. Exact retries returned above.
                    let (count, bytes): (i64, i64) = tx
                        .query_row(
                            "SELECT COUNT(*), COALESCE(SUM(length(s.payload)), 0)
                         FROM queue_transfers AS t
                         JOIN submissions AS s ON s.session=t.session AND s.id=t.input
                         WHERE t.session=?1 AND t.turn=?2",
                            params![session.as_str(), turn.as_str()],
                            |row| Ok((row.get(0)?, row.get(1)?)),
                        )
                        .map_err(database_error)?;
                    if count >= MAX_PENDING_INPUTS
                        || bytes.saturating_add(encode(&input.payload)?.len() as i64)
                            > MAX_PENDING_BYTES
                    {
                        return Err(error(ErrorKind::LimitExceeded, "turn_transfer_limit"));
                    }
                    let acceptance = accept_input(
                        inner,
                        &tx,
                        &session,
                        &mut chat,
                        &input,
                        InputPlacement::Transferred(turn),
                    )?;
                    // Only the private position allocator advanced. The
                    // session view and the pending decision must remain valid
                    // for a client already displaying this exact request.
                    save_session(&tx, &session, &chat)?;
                    (acceptance, FollowUpOutcome::Steered { turn: turn.clone() })
                }
                Delivery::Queue { reason } => {
                    let acceptance = accept_input(
                        inner,
                        &tx,
                        &session,
                        &mut chat,
                        &input,
                        InputPlacement::Queued(None),
                    )?;
                    bump_revision(&mut chat)?;
                    save_session(&tx, &session, &chat)?;
                    (acceptance, FollowUpOutcome::Queued { reason })
                }
            };
            let receipt = FollowUpReceipt {
                acceptance,
                intent,
                expected_turn,
                outcome,
            };
            save_request(&tx, &session, KIND, &input.id, fingerprint, &receipt)?;
            commit(inner, tx)?;
            inner.changed.notify_waiters();
            Ok(Some(receipt))
        })
        .await
    }
}
