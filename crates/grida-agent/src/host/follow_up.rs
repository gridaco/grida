//! Identified follow-ups address one live turn or retain an independent submission.

use super::*;
use agent_kit_store_sqlite::{FollowUp, FollowUpOutcome, FollowUpReceipt};

pub(crate) struct FollowUpIntent {
    pub fingerprint: Fingerprint,
    pub expected_turn: Option<TurnId>,
}

// A correction carries no execution authority and is never runnable.
pub(super) const STEERING_SCHEMA: &str = "grida.agent.native.steering";

#[derive(Serialize, Deserialize)]
pub(super) struct SteeringInput {
    pub settings: InputSettings,
    pub parts: Vec<PromptPart>,
    /// Only an accepted peer input waiting for the current step's results.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deferred: Option<chats::Delivered>,
}

impl FollowUpIntent {
    fn delivery(&self, session: &SessionId, input: Submission) -> FollowUp {
        FollowUp {
            session: session.clone(),
            input,
            intent: self.fingerprint,
            expected_turn: self.expected_turn.clone(),
        }
    }

    pub(crate) async fn replay(
        &self,
        host: &Host,
        session: &SessionId,
        input: &ChangeId,
    ) -> Result<Option<FollowUpReceipt>> {
        match host
            .store
            .input_with_follow_up(session.clone(), input.clone())
            .await?
        {
            None => Ok(None),
            Some((_, Some(receipt)))
                if receipt.intent == self.fingerprint
                    && receipt.expected_turn == self.expected_turn =>
            {
                Ok(Some(receipt))
            }
            Some(_) => Err(problem(ErrorKind::Conflict, "submission_input_changed")),
        }
    }
}

impl DurableSubmission {
    pub(crate) fn from_follow_up(receipt: FollowUpReceipt) -> (Self, FollowUpOutcome) {
        let disposition = match &receipt.outcome {
            FollowUpOutcome::Steered { turn } => {
                InputDisposition::Transferred { turn: turn.clone() }
            }
            FollowUpOutcome::Queued { .. } => InputDisposition::Queued,
        };
        (
            Self::accepted(receipt.acceptance, disposition),
            receipt.outcome,
        )
    }
}

impl Host {
    pub(crate) async fn enqueue_identified(
        &self,
        request: PromptRequest,
        context: SubmissionContext,
        follow_up: Option<FollowUpIntent>,
    ) -> Result<(DurableSubmission, Option<FollowUpOutcome>)> {
        let Some(intent) = follow_up else {
            return self
                .enqueue_with_context(request, context)
                .await
                .map(|receipt| (receipt, None));
        };
        let receipt = self
            .owned_control(move |host| async move {
                host.deliver_follow_up(request, context, intent).await
            })
            .await?;
        let (accepted, outcome) = DurableSubmission::from_follow_up(receipt);
        Ok((accepted, Some(outcome)))
    }

    async fn deliver_follow_up(
        &self,
        request: PromptRequest,
        context: SubmissionContext,
        intent: FollowUpIntent,
    ) -> Result<FollowUpReceipt> {
        validate_prompt_parts(&request.parts)?;
        let session = &request.session;
        let reason = {
            let _admission = self.configuration_admission.lock().await;
            if let Some(receipt) = intent.replay(self, session, &request.id).await? {
                return Ok(receipt);
            }
            if self.work.lock().await.closed {
                return Err(problem(ErrorKind::Unavailable, "host_shutting_down"));
            }
            self.require_chat_admission(session).await?;
            let view = self.store.inspect(session.clone()).await?;
            if !queue_actions::main_chat(&view)? || view.latest.is_none() {
                return Err(problem(
                    ErrorKind::Unsupported,
                    "follow_up_requires_main_turn",
                ));
            }
            if let Some(turn) = &intent.expected_turn {
                if request.operating_regime.is_some_and(|mode| !mode.is_act())
                    || context.editor_svg_target.is_some()
                    || context.editor_tool_context_id.is_some()
                    || request.parts.iter().any(|part| {
                        !matches!(
                            part,
                            PromptPart::Text { .. }
                                | PromptPart::FileReference { .. }
                                | PromptPart::Image { .. }
                                | PromptPart::SelectedImage { .. }
                        )
                    })
                {
                    return Err(problem(
                        ErrorKind::Unsupported,
                        "follow_up_requires_separate_turn",
                    ));
                }
                let mut reason = "target_unavailable";
                if let Some(current) = view
                    .current
                    .as_ref()
                    .filter(|current| &current.binding.turn == turn)
                    && let Some(target) = self.queued_steer_target(session, current).await
                {
                    let images = request.parts.iter().any(|part| {
                        matches!(
                            part,
                            PromptPart::Image { .. } | PromptPart::SelectedImage { .. }
                        )
                    });
                    if images && target.raster.is_none() {
                        reason = "attachment_unsupported";
                    } else {
                        let result = self
                            .contribute(&view, turn, &request, &intent, target, images)
                            .await;
                        if images {
                            self.settle_input_assets(session).await;
                        }
                        if let Some(receipt) = result? {
                            return Ok(receipt);
                        }
                    }
                }
                Some(reason.to_owned())
            } else {
                None
            }
        };
        // Provider resolution belongs only to the independent run. An intervening
        // selection change must fail capture rather than reroute the input.
        let (host, options) = self.for_foreground(session, &context).await?;
        let host = host
            .for_fresh_image(&request, context.allow_wakeups, true)
            .await;
        let _admission = self.configuration_admission.lock().await;
        if let Some(receipt) = intent.replay(self, session, &request.id).await? {
            return Ok(receipt);
        }
        let session = request.session.clone();
        self.require_chat_admission(&session).await?;
        let view = self.store.inspect(session.clone()).await?;
        // An absent revision may use launch settings only when there is no
        // saved selection. An explicit revision is checked by capture_input.
        if context.selection_revision.is_none() {
            host.selection_at_revision(&view, 0)?;
        }
        let (input, _) = host
            .capture_queued(&view, request, context, options)
            .await?;
        let retained = attachment_batch::has_retained_assets(&input);
        let result = self
            .store
            .queue_follow_up(intent.delivery(&session, input), reason)
            .await;
        if retained {
            host.settle_input_assets(&session).await;
        }
        let receipt = result?;
        self.kick_queue(session).await;
        Ok(receipt)
    }

    async fn contribute(
        &self,
        view: &SessionView,
        turn: &TurnId,
        request: &PromptRequest,
        intent: &FollowUpIntent,
        target: queue_actions::QueueSteerTarget,
        images: bool,
    ) -> Result<Option<FollowUpReceipt>> {
        let session = &request.session;
        let Some(active) = self
            .store
            .sole_turn_submission(session.clone(), turn.clone())
            .await?
        else {
            return Ok(None);
        };
        let mut settings = InputSettings::for_input(&active)?;
        settings.goal_start = None;
        settings.goal_max_cost_mills = None;
        settings.skills.clear();
        let cwd = session_configuration(view)?.cwd;
        self.check_attachment_paths(&request.parts, &cwd)?;
        let mut parts = request.parts.clone();
        if images {
            let storage = target
                .raster
                .ok_or_else(|| problem(ErrorKind::Unsupported, "image_input_unavailable"))?;
            parts = self
                .retain_uploads(session, &cwd, &request.id, parts, storage.clone())
                .await?;
            queue_actions::verify_raster(session, &parts, Some(storage)).await?;
        }
        let message = queue_actions::steering_message(&request.id, &parts)?;
        let message_id = message.id.clone();
        let input = Submission {
            id: request.id.clone(),
            payload: encode(
                STEERING_SCHEMA,
                1,
                &SteeringInput {
                    settings,
                    parts,
                    deferred: None,
                },
            )?,
        };
        let receipt = self
            .store
            .try_steer_input(
                intent.delivery(session, input),
                vec![HistoryRecord::Message(message)],
                |state| {
                    let pending = state
                        .waits()
                        .values()
                        .filter(|wait| wait.is_pending())
                        .map(|wait| wait.request.schema().clone())
                        .collect();
                    Ok(!needs_user_input(&pending, Some(TurnDisposition::Running)))
                },
            )
            .await?;
        if receipt.is_some() {
            self.activity_order
                .record_message(session, turn, &message_id);
        }
        Ok(receipt)
    }
}
