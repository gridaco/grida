//! Developer inspection of product instructions at the actual inference boundary.

use super::*;
use agent_kit_core::inference::{InferenceRequest, PreparedRequest, ToolOffer};
use agent_kit_core::turn::{OperationInput, TurnState};
use agent_kit_providers::{TransportFailure, TransportRequest, TransportResponse};

/// The ordered system messages and tool declarations from one prepared model call.
#[derive(Serialize)]
pub struct BakedPrompt {
    pub instructions: Vec<String>,
    pub tools: Vec<ToolOffer>,
}

impl BakedPrompt {
    fn read(request: &InferenceRequest) -> Self {
        Self {
            instructions: request
                .messages
                .iter()
                .filter(|m| m.role == Role::System)
                .flat_map(|m| &m.content)
                .filter_map(|part| match part {
                    Content::Text(text) => Some(text.clone()),
                    _ => None,
                })
                .collect(),
            tools: request.tools.clone(),
        }
    }
}

/// Metadata for a retained request. Only a specifically selected operation
/// includes its potentially large system messages and tool declarations.
#[derive(Serialize)]
pub struct RecordedPrompt {
    operation: OperationId,
    request_fingerprint: Fingerprint,
    model: ModelId,
    message_count: usize,
    attempts: usize,
    #[serde(flatten)]
    prompt: Option<BakedPrompt>,
}

fn prepared_requests(
    state: &TurnState,
) -> impl Iterator<Item = (&OperationId, &PreparedRequest, usize)> {
    state
        .operations()
        .iter()
        .filter_map(|(id, operation)| match &operation.record.input {
            OperationInput::Inference(request)
                if !grida_agent_master::approval_review::is_scoped_assessment(
                    request.request(),
                ) && !grida_agent_master::approval_review::is_configured_read_review(
                    operation,
                ) =>
            {
                Some((id, request, operation.attempts.len()))
            }
            _ => None,
        })
}

impl Host {
    /// List recorded inferences by ID, or read a selected request without
    /// reassembling it from today's host, workspace, or provider configuration.
    pub async fn recorded_prompts(
        &self,
        session: SessionId,
        turn: TurnId,
        selected: Option<OperationId>,
    ) -> Result<Vec<RecordedPrompt>> {
        self.store
            .inspect_turn_with(session, turn, move |state| {
                let mut captured = Vec::new();
                for (id, request, attempts) in prepared_requests(state) {
                    if selected.as_ref().is_none_or(|selected| selected == id) {
                        captured.push(RecordedPrompt {
                            operation: id.clone(),
                            request_fingerprint: request.fingerprint(),
                            model: request.request().model.clone(),
                            message_count: request.request().messages.len(),
                            attempts,
                            prompt: selected
                                .is_some()
                                .then(|| BakedPrompt::read(request.request())),
                        });
                    }
                }
                if selected.is_some() && captured.is_empty() {
                    return Err(problem(
                        ErrorKind::Unavailable,
                        "prepared_prompt_unavailable",
                    ));
                }
                Ok(captured)
            })
            .await
    }
}

/// The preview follows ordinary admission, request preparation and journaling.
/// Its transport has no network capability and cannot generate a tool call.
struct Offline;
impl StreamingTransport for Offline {
    fn send(
        &self,
        _: TransportRequest,
        _: RequestControl,
    ) -> BoxFuture<'_, std::result::Result<TransportResponse, TransportFailure>> {
        Box::pin(async {
            Ok(TransportResponse {
                status: 400,
                request_id: None,
                retry_after_ms: None,
                body: Box::pin(futures_util::stream::empty()),
            })
        })
    }
}

fn offline_host(state: &Path) -> Result<Host> {
    let options = ProviderOptions {
        endpoint: "http://127.0.0.1:1/v1".into(),
        model: ModelId::new("prompt-preview")?,
        protocol: ProviderProtocol::OpenAiCompatible,
        credential_env: None,
        credential_home: None,
        max_output_tokens: 1024,
        compatible_output_limit_field: None,
        llama_cpp_input_count: false,
        reasoning: false,
    };
    Host::open_with(
        state,
        Some(|inputs| {
            Execution::with_transport(state, options, None, inputs, |_| Arc::new(Offline))
        }),
    )
}

pub async fn bake(
    regime: OperatingRegime,
    side: bool,
    effort: EffortPreset,
    questions: bool,
    subagents: bool,
    cwd: Option<&Path>,
    profile: Option<&Path>,
) -> Result<BakedPrompt> {
    let temporary = tempfile::tempdir()
        .map_err(|_| problem(ErrorKind::Unavailable, "preview_directory_unavailable"))?;
    let state = temporary.path().join("state");
    // A fresh state directory and credential-free route with an in-memory transport.
    let mut host = offline_host(&state)?.with_operating_regime(regime);
    if subagents || effort == EffortPreset::Ultra {
        host = host.with_subagents();
    }
    let cwd = if let Some(path) = profile {
        let profile = crate::launch_permissions::load_permission_profile(path, &state, None)?;
        if profile.before_tool_hook().is_some()
            || profile.completion_hook().is_some()
            || !profile.lifecycle_hooks().is_empty()
        {
            return Err(problem(
                ErrorKind::Unsupported,
                "prompt_preview_executable_hooks",
            ));
        }
        let cwd = profile.primary_directory()?.to_path_buf();
        host = host.with_permission_profile(profile);
        cwd
    } else if let Some(cwd) = cwd {
        host = host.with_headless_guidance(cwd)?;
        cwd.to_owned()
    } else {
        temporary.path().to_owned()
    };
    let parent = host.new_session(cwd).await?;
    let session = if side {
        side_chats::SideChats::default()
            .open(&host, parent, None, || Ok(()), |_| {})
            .await?
            .side_chat_id
    } else {
        parent
    };
    let accepted = host
        .start_prompt(PromptRequest {
            id: change_id()?,
            session: session.clone(),
            parts: vec![PromptPart::Text {
                text: "Preview this prompt.".into(),
            }],
            questions,
            question_batches: questions,
            operating_regime: Some(regime),
            effort: Some(effort),
            reasoning: None,
        })
        .await?;
    accepted
        .completion
        .await
        .map_err(|_| problem(ErrorKind::Unavailable, "prompt_preview_interrupted"))??;
    let prompt = host
        .store
        .inspect_turn_with(session, accepted.turn, |state| {
            let mut requests = prepared_requests(state);
            let (_, request, _) = requests
                .next()
                .ok_or_else(|| problem(ErrorKind::Unavailable, "prepared_prompt_unavailable"))?;
            if requests.next().is_some() {
                return Err(problem(
                    ErrorKind::InvalidState,
                    "unexpected_preview_operations",
                ));
            }
            Ok(BakedPrompt::read(request.request()))
        })
        .await?;
    host.shutdown().await?;
    Ok(prompt)
}

#[cfg(test)]
mod extension_tests {
    use super::*;

    const EXTENSION: &str = "example-extension";
    const SYSTEM_INSTRUCTIONS: &str =
        include_str!("../../tests/fixtures/example-extension/system-instructions.txt");

    fn sample_request(session: &SessionId) -> PromptRequest {
        PromptRequest {
            id: change_id().unwrap(),
            session: session.clone(),
            parts: vec![PromptPart::Text {
                text: "Inspect the workspace.".into(),
            }],
            questions: false,
            question_batches: false,
            operating_regime: None,
            effort: None,
            reasoning: None,
        }
    }

    async fn assert_prompt(host: &Host, session: &SessionId, expected: usize) {
        let accepted = host.start_prompt(sample_request(session)).await.unwrap();
        accepted.completion.await.unwrap().unwrap();
        host.store
            .inspect_turn_with(session.clone(), accepted.turn, move |state| {
                let (_, prepared, _) = prepared_requests(state).next().expect("prepared request");
                let messages = &prepared.request().messages;
                assert_eq!(messages.first().unwrap().role, Role::System);
                let count = messages
                    .iter()
                    .map(|message| {
                        let count = message
                            .content
                            .iter()
                            .filter_map(|content| match content {
                                Content::Text(text) => {
                                    Some(text.matches(SYSTEM_INSTRUCTIONS).count())
                                }
                                _ => None,
                            })
                            .sum::<usize>();
                        if count > 0 {
                            assert_eq!(message.role, Role::System);
                        }
                        count
                    })
                    .sum::<usize>();
                assert_eq!(count, expected);
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn extension_guidance_is_scoped_to_the_session_and_survives_reopen() {
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().canonicalize().unwrap();
        let state = root.path().join("state");
        let host = offline_host(&state).unwrap();
        let ordinary = host.new_session(cwd.clone()).await.unwrap();
        let bound = host
            .new_session_with_extension_system_instructions(cwd.clone(), Some(EXTENSION.into()))
            .await
            .unwrap();
        for (session, expected) in [(&ordinary, false), (&bound, true)] {
            assert_eq!(
                host.skill_catalog(session.clone())
                    .await
                    .unwrap()
                    .iter()
                    .any(|skill| skill.extension.as_deref() == Some(EXTENSION)),
                expected,
            );
            assert_prompt(&host, session, usize::from(expected)).await;
        }
        assert_eq!(
            host.new_session_with_extension_system_instructions(
                cwd,
                Some("unknown-extension".into())
            )
            .await
            .unwrap_err()
            .code,
            "extension_system_instructions_unknown"
        );
        host.shutdown().await.unwrap();
        drop(host);

        let reopened = offline_host(&state).unwrap();
        assert_prompt(&reopened, &bound, 1).await;
        let side_chats = side_chats::SideChats::default();
        let side = side_chats
            .open(&reopened, bound, None, || Ok(()), |_| {})
            .await
            .unwrap()
            .side_chat_id;
        assert_prompt(&reopened, &side, 1).await;
        reopened.shutdown_discarding_side_chats().await.unwrap();
    }

    #[tokio::test]
    async fn new_work_refuses_a_missing_extension_and_retained_work_uses_its_capture() {
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().canonicalize().unwrap();
        let host = offline_host(&root.path().join("state")).unwrap();
        let execution = host.execution().unwrap();
        let mut configuration =
            SessionConfiguration::ordinary(cwd.clone(), execution, None).unwrap();
        configuration.extension_id = Some("removed-extension".into());
        let session = SessionId::new("older-session").unwrap();
        host.store
            .create(CreateSession {
                id: session.clone(),
                request: change_id().unwrap(),
                configuration: encode(SESSION_SCHEMA, SESSION_VERSION, &configuration).unwrap(),
            })
            .await
            .unwrap();
        let view = host.store.inspect(session.clone()).await.unwrap();
        let request = sample_request(&session);
        let policy = host.submission_policy(&request, false).unwrap();
        let result = host
            .capture_input(&view, request.id, request.parts, policy)
            .await;
        assert_eq!(
            result.unwrap_err().code,
            "extension_system_instructions_unavailable"
        );

        let ordinary = host.new_session(cwd.clone()).await.unwrap();
        let ordinary_view = host.store.inspect(ordinary.clone()).await.unwrap();
        let request = sample_request(&ordinary);
        let policy = host.submission_policy(&request, false).unwrap();
        let mut captured = host
            .capture_input(&ordinary_view, request.id, request.parts, policy)
            .await
            .unwrap();
        let mut stored: StoredPrompt = decode_input(&captured).unwrap();
        let old_instructions = "Previously installed instructions.";
        stored.initial_instructions = Some(old_instructions.into());
        captured.payload = encode_stored_prompt(&stored).unwrap();
        let prepared = host
            .prepare_input(
                execution,
                &session,
                &cwd,
                &captured,
                None,
                false,
                InputAuthority::RequireCaptured,
            )
            .unwrap();
        assert!(prepared.config.instructions.starts_with(old_instructions));
    }
}
