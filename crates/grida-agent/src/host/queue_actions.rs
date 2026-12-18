//! GRIDA-SEC-004 — checkout and steering preserve the origin of accepted inputs.

use super::*;
use agent_kit_core::turn::{OperationInput, TurnState};
use agent_kit_sessions::QueueAction;
use grida_agent_master::questions::{is_answer_contribution, replies_in_context};

pub(super) const STEERING_SOURCE: &str = "queued-steering";

/// A direct follow-up and a transferred queue entry both contribute a
/// human instruction. Peer delivery replaces the provisional provenance
/// with its typed origin before the message enters the turn.
pub(super) fn is_authored_input(message: &Message) -> bool {
    message.role == Role::User
        && message.provenance.kind == ProvenanceKind::Supplied
        && match message.provenance.source.as_str() {
            "native-client" | message_context::SUPPLIED_SOURCE => true,
            STEERING_SOURCE => message.id.as_str().starts_with("steer/"),
            _ => false,
        }
}

/// Require the latest meaningful user message in this turn to be visible to
/// the inference that proposed the operation. New steering invalidates stale
/// proposals, and peer delivery cannot borrow authority from an earlier input.
pub(super) fn direct_request<'a>(
    state: &'a TurnState,
    operation: &OperationId,
    accept_answers: bool,
) -> Option<&'a Message> {
    direct_request_with(
        state,
        proposing_messages(state, operation)?,
        accept_answers,
        |messages, input| messages.contains(input),
        |_| false,
    )
}

/// The model request can prepend a native description to each attached image.
/// Verify the authored text in that exact message through its projection.
pub(super) fn direct_image_request<'a>(
    state: &'a TurnState,
    operation: &OperationId,
) -> Option<(&'a Message, &'a Message)> {
    let messages = proposing_messages(state, operation)?;
    let input = direct_request_with(
        state,
        messages,
        true,
        |messages, input| {
            messages
                .iter()
                .any(|message| projected_image_request(input, message))
        },
        editor_observation::is_observation,
    )?;
    let projected = messages
        .iter()
        .find(|message| projected_image_request(input, message))?;
    Some((input, projected))
}

fn projected_image_request(input: &Message, projected: &Message) -> bool {
    if input.id != projected.id
        || input.provenance != projected.provenance
        || projected.role != Role::User
    {
        return false;
    }
    let mut projected = projected.content.iter();
    let mut text = input
        .content
        .iter()
        .filter(|part| matches!(part, Content::Text(text) if !text.trim().is_empty()))
        .peekable();
    text.peek().is_some() && text.all(|part| projected.any(|value| value == part))
}

fn proposing_messages<'a>(state: &'a TurnState, operation: &OperationId) -> Option<&'a [Message]> {
    let Some(OperationInput::Inference(source)) = state
        .operations()
        .get(operation)
        .and_then(|tool| tool.record.origin.as_ref())
        .and_then(|origin| state.operations().get(origin))
        .map(|origin| &origin.record.input)
    else {
        return None;
    };
    Some(&source.request().messages)
}

fn direct_request_with<'a>(
    state: &'a TurnState,
    messages: &[Message],
    accept_answers: bool,
    visible: impl Fn(&[Message], &Message) -> bool,
    additional_context: impl Fn(&Message) -> bool,
) -> Option<&'a Message> {
    let inputs = state
        .history()
        .records()
        .iter()
        .rev()
        .map(|HistoryRecord::Message(m)| m)
        .filter(|m| {
            m.role == Role::User && !message_context::is_supplemental(m) && !additional_context(m)
        });
    for input in inputs {
        if !is_answer_contribution(input) {
            return (is_authored_input(input) && visible(messages, input)).then_some(input);
        }
        if !accept_answers
            || !replies_in_context(state, input, messages)
                .is_some_and(|replies| replies.iter().all(|reply| !reply.skipped))
        {
            return None;
        }
    }
    None
}

/// Facts scoped to one observed main chat and its active turn.
#[derive(Default)]
pub(crate) struct QueueActions {
    editable: bool,
    steer_target: Option<QueueSteerTarget>,
}

#[derive(Clone, Default)]
pub(super) struct QueueSteerTarget {
    pub(super) raster: Option<Arc<retained_inputs::RetainedInputs>>,
    pub(super) releasing: Option<Arc<std::sync::atomic::AtomicBool>>,
}

impl QueueSteerTarget {
    pub(super) fn with_raster(storage: Option<Arc<retained_inputs::RetainedInputs>>) -> Self {
        Self {
            raster: storage,
            releasing: None,
        }
    }
}

impl QueueActions {
    pub(crate) fn target_images(&self) -> Option<bool> {
        self.steer_target
            .as_ref()
            .map(|target| target.raster.is_some())
    }

    pub(crate) fn checkoutable(&self, input: &Submission) -> bool {
        self.editable && queued_text::text_editable(input)
    }

    pub(crate) fn steerable(&self, input: &Submission) -> bool {
        self.steer_target
            .as_ref()
            .is_some_and(|target| steer_parts(input, target).is_ok())
    }
}

pub(super) fn main_chat(view: &SessionView) -> Result<bool> {
    let configuration = session_configuration(view)?;
    Ok(configuration.side.is_none()
        && configuration.subagent.is_none()
        && configuration.worker.is_none())
}

fn steer_parts(input: &Submission, target: &QueueSteerTarget) -> Result<Vec<PromptPart>> {
    if !queued_text::text_editable(input) {
        return Err(source_unavailable());
    }
    let stored: StoredPrompt = decode_input(input)?;
    // The transfer contributes only the parts. Effort and review grants
    // belong to the independent turn that would otherwise claim this row.
    if !stored.operating_regime.is_act()
        || stored.unavailable_library_selection_requested
        || stored.editor_tool_context_id.is_some()
        || stored.editor_svg_target.is_some()
        || stored.completion_checks.is_some()
        || stored
            .guidance
            .as_ref()
            .is_some_and(crate::skills::CapturedGuidance::has_skills)
        || !stored.parts.iter().all(|part| match part {
            PromptPart::Text { .. } | PromptPart::FileReference { .. } => true,
            PromptPart::RetainedImage { .. } | PromptPart::PreparedImage { .. } => {
                target.raster.is_some()
            }
            _ => false,
        })
    {
        return Err(source_unavailable());
    }
    Ok(stored.parts)
}

pub(super) fn steering_message_id(input: &ChangeId) -> Result<MessageId> {
    MessageId::new(format!("steer/{}", prompt_message_id(input)?.as_str()))
}

/// Strict turn controls use the same ID derivation, but have no submission.
pub(super) fn is_transfer(message: &Message) -> bool {
    message.role == Role::User
        && (message.provenance.delivery_origin().is_some()
            || (message.provenance.source == STEERING_SOURCE
                && message.provenance.kind == ProvenanceKind::Supplied))
}

fn source_unavailable() -> Error {
    problem(ErrorKind::Conflict, "queued_input_not_steerable")
}

fn target_unavailable() -> Error {
    problem(ErrorKind::Conflict, "queue_steer_target_unavailable")
}

impl Host {
    pub(crate) async fn queue_actions(&self, view: &SessionView) -> Result<QueueActions> {
        if !main_chat(view)? {
            return Ok(QueueActions::default());
        }
        let steer_target = match &view.current {
            Some(turn) => self.queued_steer_target(&view.session, turn).await,
            None => None,
        };
        Ok(QueueActions {
            editable: view.checkout.is_none(),
            steer_target,
        })
    }

    pub(super) async fn queued_steer_target(
        &self,
        session: &SessionId,
        turn: &TurnView,
    ) -> Option<QueueSteerTarget> {
        if turn.disposition != TurnDisposition::Running
            || turn.controls.paused
            || turn.controls.cancelled
            || turn.history_position.0 == 0
            || needs_user_input(&turn.pending_request_schemas, Some(turn.disposition))
        {
            return None;
        }
        self.work
            .lock()
            .await
            .active
            .get(session)
            .filter(|active| active.turn == turn.binding.turn)?
            .queued_steer
            .as_ref()
            .filter(|target| {
                !target
                    .releasing
                    .as_ref()
                    .is_some_and(|pending| pending.load(std::sync::atomic::Ordering::Acquire))
            })
            .cloned()
    }

    pub(crate) async fn queue_action_receipt(
        &self,
        session: SessionId,
        request: ChangeId,
    ) -> Result<Option<ControlReceipt>> {
        self.store.queue_action_receipt(session, request).await
    }

    pub(crate) async fn checkout_queued(
        &self,
        session: SessionId,
        request: ChangeId,
        expected: SessionRevision,
        input: ChangeId,
    ) -> Result<ControlReceipt> {
        self.owned_control(move |host| async move {
            let _admission = host.configuration_admission.lock().await;
            let control = ControlRequest {
                session: session.clone(),
                id: request,
                expected_revision: expected,
                action: SessionControl::CheckoutQueued {
                    input: input.clone(),
                },
            };
            if let Some(receipt) = host.store.control_receipt(control.clone()).await? {
                return Ok(receipt);
            }
            let view = host.store.inspect(session).await?;
            if !main_chat(&view)?
                || !view
                    .queued
                    .iter()
                    .any(|row| row.input.id == input && queued_text::text_editable(&row.input))
            {
                return Err(problem(ErrorKind::Conflict, "queued_text_not_editable"));
            }
            host.store.control(control).await
        })
        .await
    }

    pub(crate) async fn reinsert_queued(
        &self,
        session: SessionId,
        request: ChangeId,
        checkout: ChangeId,
        text: Option<String>,
        attachments: Option<Vec<AttachmentEdit>>,
    ) -> Result<ControlReceipt> {
        self.owned_control(move |host| async move {
            let _admission = host.configuration_admission.lock().await;
            let intent = attachments
                .as_ref()
                .map(|items| attachment_batch::edit_fingerprint(&checkout, &text, items))
                .transpose()?;
            if let Some(intent) = intent
                && let Some(receipt) = host
                    .store
                    .queue_action_receipt(session.clone(), request.clone())
                    .await?
            {
                let changed = || problem(ErrorKind::Conflict, "attachment_batch_conflict");
                let Some(QueueAction::Reinserted {
                    checkout: previous,
                    input,
                }) = &receipt.queue_action
                else {
                    return Err(changed());
                };
                if previous != &checkout {
                    return Err(changed());
                }
                #[derive(Deserialize)]
                struct CapturedEdit {
                    queue_attachment_edit: Option<String>,
                }
                let accepted = host
                    .store
                    .input(session.clone(), input.clone())
                    .await?
                    .ok_or_else(changed)?;
                let stored: CapturedEdit = decode_input(&accepted.input)?;
                if stored.queue_attachment_edit.as_deref() != Some(intent.to_hex().as_str()) {
                    return Err(changed());
                }
                host.kick_queue_at(session, Some(receipt.revision)).await;
                return Ok(receipt);
            }
            let replacement = if text.is_some() || attachments.is_some() {
                let unavailable = || problem(ErrorKind::Conflict, "queue_checkout_unavailable");
                let checkout_receipt = host
                    .store
                    .queue_action_receipt(session.clone(), checkout.clone())
                    .await?
                    .ok_or_else(unavailable)?;
                let Some(QueueAction::CheckedOut { input }) = checkout_receipt.queue_action else {
                    return Err(unavailable());
                };
                let original = host
                    .store
                    .input(session.clone(), input)
                    .await?
                    .ok_or_else(unavailable)?;
                let replacement_id = ChangeId::new(format!(
                    "queue-edit/{}",
                    Fingerprint::of(&request)?.to_hex()
                ))?;
                Some(
                    if let (Some(attachments), Some(intent)) = (attachments, intent) {
                        if original.disposition
                            != (InputDisposition::CheckedOut {
                                checkout: checkout.clone(),
                            })
                        {
                            return Err(unavailable());
                        }
                        let view = host.store.inspect(session.clone()).await?;
                        host.replace_queued_attachments(
                            &view,
                            &original.input,
                            replacement_id,
                            text,
                            attachments,
                            intent,
                        )
                        .await?
                    } else {
                        queued_text::replacement(
                            &original.input,
                            replacement_id,
                            text.expect("ordinary edit has text"),
                        )?
                    },
                )
            } else {
                None
            };
            let control = ControlRequest {
                session: session.clone(),
                id: request,
                expected_revision: SessionRevision::default(),
                action: SessionControl::ReinsertQueued {
                    checkout,
                    replacement,
                },
            };
            if let Some(receipt) = host.store.control_receipt(control.clone()).await? {
                // Reconcile the exact committed wake without releasing newer work.
                host.kick_queue_at(session, Some(receipt.revision)).await;
                return Ok(receipt);
            }
            host.require_chat_admission(&session).await?;
            let result = host.store.control(control).await;
            if intent.is_some() {
                host.settle_input_assets(&session).await;
            }
            let receipt = result?;
            host.kick_queue(session).await;
            Ok(receipt)
        })
        .await
    }

    pub(crate) async fn steer_queued(
        &self,
        control: TurnControl,
        input: ChangeId,
    ) -> Result<ControlReceipt> {
        self.owned_control(move |host| async move {
            let _admission = host.configuration_admission.lock().await;
            let source = host
                .store
                .input(control.session.clone(), input.clone())
                .await?
                .ok_or_else(source_unavailable)?;
            // Accepted inputs are immutable, so recovery can reconstruct the
            // transfer fingerprint without a live target or opening attachments.
            let stored: StoredPrompt = decode_input(&source.input)?;
            let message = steering_message(&input, &stored.parts)?;
            let message_id = message.id.clone();
            let request = ControlRequest {
                id: control.request,
                session: control.session,
                expected_revision: control.expected_session,
                action: SessionControl::TransferQueued {
                    input: input.clone(),
                    turn: control.turn.clone(),
                    expected: control.expected_control,
                    records: vec![HistoryRecord::Message(message)],
                },
            };
            if let Some(receipt) = host.store.control_receipt(request.clone()).await? {
                return Ok(receipt);
            }
            host.require_chat_admission(&request.session).await?;
            let view = host.store.inspect(request.session.clone()).await?;
            let turn = view
                .current
                .as_ref()
                .filter(|turn| turn.binding.turn == control.turn)
                .ok_or_else(target_unavailable)?;
            if !main_chat(&view)? {
                return Err(target_unavailable());
            }
            // Bind the eligibility read to the exact observed revisions. The
            // store checks these again in the transfer transaction.
            if view.revision != control.expected_session {
                return Err(problem(ErrorKind::Conflict, "stale_session_revision"));
            }
            if turn.controls.revision != control.expected_control {
                return Err(problem(ErrorKind::Conflict, "stale_control_revision"));
            }
            let target = host
                .queued_steer_target(&view.session, turn)
                .await
                .ok_or_else(target_unavailable)?;
            if source.disposition != InputDisposition::Queued {
                return Err(source_unavailable());
            }
            let parts = steer_parts(&source.input, &target)?;
            verify_raster(&view.session, &parts, target.raster).await?;
            let receipt = host.store.control(request).await?;
            host.activity_order
                .record_message(&view.session, &control.turn, &message_id);
            Ok(receipt)
        })
        .await
    }
}

pub(super) fn steering_message(input: &ChangeId, parts: &[PromptPart]) -> Result<Message> {
    let [mut message]: [Message; 1] = prompt_input(input, parts)?
        .try_into()
        .map_err(|_| source_unavailable())?;
    message.id = steering_message_id(input)?;
    // A correction cannot answer an approval or a question.
    message.provenance.source = STEERING_SOURCE.into();
    Ok(message)
}

pub(super) async fn verify_raster(
    session: &SessionId,
    parts: &[PromptPart],
    storage: Option<Arc<retained_inputs::RetainedInputs>>,
) -> Result<()> {
    let media = parts
        .iter()
        .filter_map(|part| match part {
            PromptPart::RetainedImage { asset } => Some(images::media(asset)),
            PromptPart::PreparedImage { image } => Some(images::raster_media(image)),
            _ => None,
        })
        .collect::<Result<Vec<_>>>()?;
    if media.is_empty() {
        return Ok(());
    }
    let storage = storage.ok_or_else(source_unavailable)?;
    for item in &media {
        if images::asset_ref(item)?.owner() != session {
            return Err(source_unavailable());
        }
    }
    tokio::task::spawn_blocking(move || {
        for item in media {
            storage.resolve(&item, image_preparation::MAX_PREPARED_BYTES)?;
        }
        Ok(())
    })
    .await
    .map_err(|_| images::retained_unavailable())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_kit_core::inference::{
        InferenceRequest, InputFormat, Modality, ModelCapabilities, PreparedRequest,
        ProviderBinding,
    };
    use agent_kit_core::messages::ToolArguments;
    use agent_kit_core::tools::{
        Invocation, InvocationContext, RecoveryKind, Tool, ToolDefinition, ToolOutcome,
    };
    use agent_kit_core::turn::{JournalAction, JournalChange, OperationRecord, TurnBinding};
    use agent_kit_core::{BindingId, BoxFuture, GrantId, PrincipalId, ScopeId, ToolCallId, ToolId};
    use serde_json::json;

    struct Command(ToolDefinition);

    impl Tool for Command {
        fn definition(&self) -> &ToolDefinition {
            &self.0
        }

        fn validate(&self, _: &ToolArguments) -> Result<()> {
            Ok(())
        }

        fn invoke(&self, _: Invocation, _: InvocationContext) -> BoxFuture<'_, ToolOutcome> {
            unreachable!("the fixture records the command proposal")
        }
    }

    #[test]
    fn paid_command_proposal_cannot_borrow_authority_from_a_later_steer_or_from_history() {
        let authored = steering_message(
            &ChangeId::new("first").unwrap(),
            &[PromptPart::Text {
                text: "Create a square.".into(),
            }],
        )
        .unwrap();
        let later = steering_message(
            &ChangeId::new("later").unwrap(),
            &[PromptPart::Text {
                text: "Create a circle.".into(),
            }],
        )
        .unwrap();
        let mut peer = later.clone();
        peer.provenance.kind = ProvenanceKind::Observed;
        peer.provenance.source = "peer-delivery".into();

        let mut state = TurnState::new(TurnBinding {
            session: SessionId::new("chat").unwrap(),
            turn: TurnId::new("turn").unwrap(),
            epoch: 1,
        })
        .unwrap();
        let grants = GrantSelection {
            authority: AuthorityBinding {
                principal: PrincipalId::new("principal").unwrap(),
                binding: BindingId::new("binding").unwrap(),
                scope: ScopeId::new("scope").unwrap(),
            },
            grants: vec![GrantId::new("grant").unwrap()],
        };
        let provider = ProviderId::new("fixture").unwrap();
        let inference = PreparedRequest::from_validated(
            InferenceRequest {
                model: ModelId::new("fixture").unwrap(),
                messages: vec![authored.clone()],
                tools: vec![],
                max_output_tokens: None,
                extension: None,
                reasoning: None,
            },
            ProviderBinding {
                provider,
                authority: grants.authority.clone(),
            },
            ModelCapabilities {
                revision: BindingId::new("capabilities").unwrap(),
                input_modalities: [Modality::Text].into(),
                json_tools: true,
                text_tools: false,
                max_output_tokens: None,
                reasoning: Default::default(),
            },
        )
        .unwrap();
        let command = OperationId::new("command").unwrap();
        let tool = ToolId::new(crate::processes::EXEC_COMMAND).unwrap();
        let mut inventory = Inventory::new();
        inventory
            .insert(Arc::new(Command(ToolDefinition {
                id: tool.clone(),
                version: 1,
                description: "FX command".into(),
                input: InputFormat::Json(json!({"type":"object"})),
                max_input_bytes: 1024,
                max_output_bytes: 1024,
                recovery: RecoveryKind::Reconcile,
            })))
            .unwrap();
        let invocation = inventory
            .snapshot(std::slice::from_ref(&tool))
            .unwrap()
            .prepare(
                command.clone(),
                &tool,
                agent_kit_core::messages::ToolArguments::Json(json!({})),
            )
            .unwrap()
            .invocation()
            .clone();
        let origin = OperationId::new("inference").unwrap();
        apply(
            &mut state,
            "proposal",
            vec![
                JournalAction::prepare(OperationRecord {
                    id: origin.clone(),
                    input: OperationInput::Inference(inference),
                    origin: None,
                    source_call: None,
                    grants: grants.clone(),
                }),
                JournalAction::prepare(OperationRecord {
                    id: command.clone(),
                    input: OperationInput::Tool(invocation),
                    origin: Some(origin),
                    source_call: Some(ToolCallId::new("call").unwrap()),
                    grants,
                }),
            ],
        );
        assert!(direct_request(&state, &command, true).is_none());
        apply(
            &mut state,
            "authored",
            vec![JournalAction::AppendHistory(vec![HistoryRecord::Message(
                authored.clone(),
            )])],
        );
        assert_eq!(direct_request(&state, &command, true), Some(&authored));

        for message in [later, peer] {
            let mut newer = state.clone();
            apply(
                &mut newer,
                "new-input",
                vec![JournalAction::AppendHistory(vec![HistoryRecord::Message(
                    message,
                )])],
            );
            assert!(direct_request(&newer, &command, true).is_none());
        }
    }

    #[test]
    fn projected_attachment_keeps_exact_authored_intent_and_origin() {
        let original = steering_message(
            &ChangeId::new("edit").unwrap(),
            &[PromptPart::Text {
                text: "Recolor the circle.".into(),
            }],
        )
        .unwrap();
        let mut projected = original.clone();
        projected
            .content
            .insert(0, Content::Text("Native attached-image context".into()));
        assert!(projected_image_request(&original, &projected));
        projected.content.pop();
        assert!(!projected_image_request(&original, &projected));
        projected.content.extend(original.content.clone());
        projected.provenance.kind = ProvenanceKind::Observed;
        assert!(!projected_image_request(&original, &projected));
    }

    fn apply(state: &mut TurnState, name: &str, actions: Vec<JournalAction>) {
        state
            .apply(
                JournalChange::new(
                    ChangeId::new(name).unwrap(),
                    state.binding().clone(),
                    state.position(),
                    state.controls().revision,
                    actions,
                )
                .unwrap(),
            )
            .unwrap();
    }
}
