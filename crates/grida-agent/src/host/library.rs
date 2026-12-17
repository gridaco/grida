//! GRIDA-SEC-004 — durable Library requests and chat-owned retained pixels.

use super::*;
use agent_kit_core::history::HistoryRecord;
use agent_kit_core::inference::InputFormat;
use agent_kit_core::messages::{
    Content, MediaRef, Message, OutcomeStatus, ResultContent, Role, ToolArguments, ToolCall,
    ToolResult,
};
use agent_kit_core::tools::{
    Invocation, InvocationContext, InvocationRecovery, RecoveryKind, Tool, ToolDefinition,
    ToolOutcome,
};
use agent_kit_core::turn::{
    OperationInput, OperationOutcome, OperationState, ResponseContract, TurnState, WaitRecord,
};
use agent_kit_core::{ToolCallId, ToolId, WaitId};
use agent_kit_runtime::{TurnOperations, TurnView as OperationView, tool_result_message_id};
use serde_json::{Value, json};

mod open;
pub(crate) use open::Reader;
pub(super) use open::{OPEN_TOOL, OpenTool, Scope};

pub(crate) const TOOL: &str = "design_search";
pub(super) const REQUEST: &str = "grida.agent.library-selection";
const ANSWER: &str = "grida.agent.library-selection.answer";
const QUERY_LIMIT: usize = 2048;
const MAX_REFERENCE_BYTES: usize = 12 * 1024;
pub(crate) const MAX_DISPLAY_RESULT_BYTES: usize = 16 * 1024;
pub(crate) const REFERENCES_CAPABILITY: &str = "co.grida/session/library-references";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Reference {
    pub id: uuid::Uuid,
    pub title: String,
    pub mime: String,
    pub href: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<Preview>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Preview {
    pub url: String,
}

fn invalid_references() -> Error {
    problem(ErrorKind::InvalidInput, "library_selection_answer_invalid")
}

fn reference_url(value: &str) -> Option<reqwest::Url> {
    if value.len() > 2048 || value.chars().any(char::is_control) {
        return None;
    }
    let url = reqwest::Url::parse(value).ok()?;
    (url.host().is_some()
        && (url.scheme() == "https"
            || (url.scheme() == "http"
                && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))))
        && url.username().is_empty()
        && url.password().is_none())
    .then_some(url)
}

fn valid_mime(mime: &str) -> bool {
    let component = |value: &str| {
        value
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&b))
    };
    mime.len() <= 128
        && mime
            .split_once('/')
            .is_some_and(|(kind, subtype)| component(kind) && component(subtype))
}

pub(crate) fn validate_references(references: &[Reference]) -> Result<()> {
    let mut ids = BTreeSet::new();
    if references.is_empty()
        || references.len() > super::attachment_batch::MAX_ATTACHMENTS
        || references.iter().any(|item| {
            !ids.insert(item.id)
                || item.title.trim().is_empty()
                || item.title.encode_utf16().count() > 256
                || item
                    .title
                    .chars()
                    .any(|ch| ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}'))
                || !valid_mime(&item.mime)
                || !reference_url(&item.href).is_some_and(|url| {
                    url.as_str()
                        == format!(
                            "{}/library/o/{}",
                            url.origin().ascii_serialization(),
                            item.id
                        )
                })
                || item
                    .preview
                    .as_ref()
                    .is_some_and(|preview| reference_url(&preview.url).is_none())
                || item.sha256.as_ref().is_some_and(|hash| {
                    hash.len() != 64
                        || !hash
                            .bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                })
        })
        || serde_json::to_vec(references)
            .map_err(|_| invalid_references())?
            .len()
            > MAX_REFERENCE_BYTES
    {
        return Err(invalid_references());
    }
    Ok(())
}

pub(super) fn model_references(references: &[Reference]) -> Value {
    json!(
        references
            .iter()
            .map(|item| json!({"id": item.id, "href": item.href, "mime": item.mime}))
            .collect::<Vec<_>>()
    )
}

fn model_result(references: &[Reference]) -> Value {
    json!({"status":"selected", "references": model_references(references)})
}

fn model_content(references: &[Reference]) -> Vec<ResultContent> {
    vec![ResultContent::Text(format!(
        "The user selected {} Library reference(s). Open an individual reference by its catalog ID when its contents are needed.",
        references.len(),
    ))]
}

pub(crate) fn display_result(references: &[Reference]) -> Value {
    json!({"status":"selected", "picked": references})
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Query {
    initial_search_query: String,
}

impl Query {
    fn parse(arguments: &ToolArguments) -> Result<Self> {
        let ToolArguments::Json(value) = arguments else {
            return Err(invalid_query());
        };
        let query: Self = serde_json::from_value(value.clone()).map_err(|_| invalid_query())?;
        query.validate()?;
        Ok(query)
    }

    fn validate(&self) -> Result<()> {
        if self.initial_search_query.trim().is_empty()
            || self.initial_search_query.len() > QUERY_LIMIT
        {
            return Err(invalid_query());
        }
        Ok(())
    }
}

fn invalid_query() -> Error {
    problem(ErrorKind::InvalidInput, "library_selection_query_invalid")
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    operation: OperationId,
    query: Query,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Answer {
    Selected {
        id: String,
        asset: crate::scratch::AssetRef,
    },
    References {
        references: Vec<Reference>,
    },
    Skipped,
}

pub(crate) enum Selection {
    Selected { id: String, upload: ImageUpload },
    References(Vec<Reference>),
    Skipped,
}

fn wait_id(operation: &OperationId) -> Result<WaitId> {
    WaitId::new(format!("library-selection/{operation}"))
}

fn response_contract(version: u32) -> Result<ResponseContract> {
    Ok(ResponseContract {
        schema: SchemaId::new(ANSWER)?,
        version,
    })
}

pub(super) fn is_selection(wait: &WaitRecord) -> bool {
    wait.request.schema().as_str() == REQUEST
}

fn read_request(wait: &WaitRecord) -> Result<Request> {
    let request: Request = decode(REQUEST, &wait.request)?;
    if !matches!(wait.response.version, 1 | 2)
        || wait.id != wait_id(&request.operation)?
        || wait.response != response_contract(wait.response.version)?
    {
        return Err(problem(
            ErrorKind::Conflict,
            "library_selection_identity_mismatch",
        ));
    }
    request.query.validate()?;
    Ok(request)
}

fn selection_wait(invocation: &Invocation) -> Result<WaitRecord> {
    let request = Request {
        operation: invocation.id().clone(),
        query: Query::parse(invocation.arguments())?,
    };
    Ok(WaitRecord {
        id: wait_id(invocation.id())?,
        request: encode(REQUEST, 1, &request)?,
        response: response_contract(invocation.definition().version)?,
        answer: None,
        withdrawn: false,
    })
}

pub(super) fn generation_reference(
    state: &TurnState,
    catalog_id: &str,
    access: &questions::QuestionAccess,
) -> Result<MediaRef> {
    let unavailable = || {
        problem(
            ErrorKind::Unavailable,
            "image_generation_reference_unavailable",
        )
    };
    let mut reference = None;
    for wait in state
        .waits()
        .values()
        .filter(|wait| is_selection(wait) && !wait.withdrawn && wait.response.version == 1)
    {
        let Some(answer) = &wait.answer else { continue };
        let Answer::Selected { id, asset } = decode(ANSWER, answer)? else {
            continue;
        };
        if id != catalog_id {
            continue;
        }
        if reference.is_some()
            || asset.owner() != &state.binding().session
            || !asset
                .id()
                .as_str()
                .starts_with(retained_inputs::LIBRARY_SELECTION)
        {
            return Err(unavailable());
        }
        let request = read_request(wait)?;
        let operation = state
            .operations()
            .get(&request.operation)
            .ok_or_else(unavailable)?;
        let OperationInput::Tool(invocation) = &operation.record.input else {
            return Err(unavailable());
        };
        if invocation.id() != &request.operation
            || invocation.definition().id.as_str() != TOOL
            || invocation.definition().version != 1
            || !access.accepts(&operation.record.grants)
        {
            return Err(unavailable());
        }
        let expected = selection_wait(invocation)?;
        let Some(OperationOutcome::Tool(outcome)) = operation.outcome() else {
            return Err(unavailable());
        };
        let media = images::media(&asset)?;
        if wait.request != expected.request
            || wait.response != expected.response
            || outcome.status != OutcomeStatus::Succeeded
            || outcome.receipt.as_ref() != Some(answer)
            || outcome.structured.as_ref() != Some(&json!({"status":"selected", "id":id}))
            || outcome
                .content
                .iter()
                .filter_map(|part| match part {
                    ResultContent::Media(media) => Some(media),
                    ResultContent::Text(_) => None,
                })
                .ne(std::iter::once(&media))
        {
            return Err(unavailable());
        }
        reference = Some(media);
    }
    reference.ok_or_else(unavailable)
}

fn accepted_reference(
    state: &TurnState,
    id: uuid::Uuid,
    access: &questions::QuestionAccess,
    supplied: Option<Reference>,
) -> Result<Reference> {
    let mut selected = supplied;
    for (wait, answer) in selected_waits(state) {
        let Answer::References { mut references } = read_answer(wait, answer)? else {
            continue;
        };
        let Some(index) = references.iter().position(|reference| reference.id == id) else {
            continue;
        };
        verified_reference_choice(state, wait, answer, &references, access)?;
        let reference = references.swap_remove(index);
        if selected
            .as_ref()
            .is_some_and(|existing| existing != &reference)
        {
            return Err(unavailable());
        }
        selected = Some(reference);
    }
    selected.ok_or_else(unavailable)
}

/// A completed picker receipt can carry the exact selected image across its
/// own wait. Composer references are supplied independently of this receipt.
pub(super) fn picker_authorizes_reference(state: &TurnState, id: &str) -> bool {
    let (Ok(id), Ok(access)) = (uuid::Uuid::parse_str(id), questions::QuestionAccess::new()) else {
        return false;
    };
    accepted_reference(state, id, &access, None).is_ok()
}

fn selected_waits(state: &TurnState) -> impl Iterator<Item = (&WaitRecord, &Envelope)> {
    state
        .waits()
        .values()
        .filter(|wait| is_selection(wait) && !wait.withdrawn && wait.response.version == 2)
        .filter_map(|wait| Some((wait, wait.answer.as_ref()?)))
}

fn verified_reference_choice<'a>(
    state: &'a TurnState,
    wait: &WaitRecord,
    answer: &Envelope,
    references: &[Reference],
    access: &questions::QuestionAccess,
) -> Result<(&'a OperationState, &'a Invocation, &'a ToolOutcome)> {
    let request = read_request(wait)?;
    let operation = state
        .operations()
        .get(&request.operation)
        .ok_or_else(unavailable)?;
    let OperationInput::Tool(invocation) = &operation.record.input else {
        return Err(unavailable());
    };
    let Some(OperationOutcome::Tool(outcome)) = operation.outcome() else {
        return Err(unavailable());
    };
    let expected = selection_wait(invocation)?;
    if invocation.id() != &request.operation
        || operation.record.id != request.operation
        || invocation.definition().id.as_str() != TOOL
        || invocation.definition().version != 2
        || !access.accepts(&operation.record.grants)
        || wait.request != expected.request
        || wait.response != expected.response
        || outcome.status != OutcomeStatus::Succeeded
        || outcome.truncated
        || outcome.receipt.as_ref() != Some(answer)
        || outcome.structured.as_ref() != Some(&model_result(references))
        || outcome.content != model_content(references)
    {
        return Err(unavailable());
    }
    Ok((operation, invocation, outcome))
}

pub(crate) struct PublishedChoice {
    pub(crate) message: MessageId,
    pub(crate) call: ToolCall,
    pub(crate) result_message: MessageId,
    pub(crate) result: ToolResult,
    pub(crate) references: Vec<Reference>,
}

impl PublishedChoice {
    pub(crate) fn matches_result(
        &self,
        message: &MessageId,
        call: &ToolCallId,
        result_message: &MessageId,
    ) -> bool {
        &self.message == message && &self.call.id == call && &self.result_message == result_message
    }
}

/// Join presentation-only metadata to the exact published tool exchange.
/// A wait answer alone cannot create activity or adorn another result.
pub(crate) fn published_choices(state: &TurnState) -> Vec<PublishedChoice> {
    let mut waits = selected_waits(state).peekable();
    if waits.peek().is_none() {
        return Vec::new();
    }
    let Ok(access) = questions::QuestionAccess::new() else {
        return Vec::new();
    };
    let history = state
        .history()
        .records()
        .iter()
        .map(|HistoryRecord::Message(message)| (&message.id, message))
        .collect::<BTreeMap<&MessageId, &Message>>();
    waits
        .filter_map(|(wait, answer)| {
            let Answer::References { references } = read_answer(wait, answer).ok()? else {
                return None;
            };
            let (operation, invocation, outcome) =
                verified_reference_choice(state, wait, answer, &references, &access).ok()?;
            let origin = operation.record.origin.as_ref()?;
            let call = operation.record.source_call.as_ref()?;
            let inference = state.operations().get(origin)?;
            if !matches!(inference.record.input, OperationInput::Inference(_)) {
                return None;
            }
            let Some(OperationOutcome::Inference(response)) = inference.outcome() else {
                return None;
            };
            let (assistant, recorded) = only(
                response
                    .messages
                    .iter()
                    .filter(|message| message.role == Role::Assistant)
                    .flat_map(|message| {
                        message.content.iter().filter_map(move |part| match part {
                            Content::ToolCall(candidate) if &candidate.id == call => {
                                Some((&message.id, candidate))
                            }
                            _ => None,
                        })
                    }),
            )?;
            if recorded.tool != invocation.definition().id
                || &recorded.arguments != invocation.arguments()
            {
                return None;
            }
            let owner = history.get(assistant)?;
            if owner.role != Role::Assistant
                || only(owner.content.iter().filter_map(|part| match part {
                    Content::ToolCall(candidate) if &candidate.id == call => Some(candidate),
                    _ => None,
                })) != Some(recorded)
            {
                return None;
            }
            let result_message = tool_result_message_id(origin, call).ok()?;
            let published = history.get(&result_message)?;
            let [Content::ToolResult(result)] = published.content.as_slice() else {
                return None;
            };
            if published.role != Role::Tool
                || &result.call != call
                || result.status != outcome.status
                || result.content != outcome.content
                || result.structured != outcome.structured
                || result.truncated != outcome.truncated
            {
                return None;
            }
            Some(PublishedChoice {
                message: assistant.clone(),
                call: recorded.clone(),
                result_message,
                result: result.clone(),
                references,
            })
        })
        .collect()
}

fn only<T>(mut values: impl Iterator<Item = T>) -> Option<T> {
    let value = values.next()?;
    values.next().is_none().then_some(value)
}

fn recorded_invocation<'a>(
    view: &'a OperationView,
    invocation: &Invocation,
) -> Option<&'a OperationState> {
    view.operation(invocation.id()).filter(|operation| {
        matches!(&operation.record.input, OperationInput::Tool(recorded) if recorded == invocation)
    })
}

pub(super) async fn defer_for_answer(
    admission: &ToolAdmission,
    operations: &TurnOperations,
) -> Result<ToolDecision> {
    if &admission.operation != admission.invocation.id()
        || !recorded_invocation(&operations.view(), &admission.invocation)
            .is_some_and(|operation| operation.record.grants == admission.grants)
    {
        return Err(problem(
            ErrorKind::Conflict,
            "library_selection_invocation_mismatch",
        ));
    }
    let wait = selection_wait(&admission.invocation)?;
    let id = wait.id.clone();
    operations.request_input(wait).await?;
    let view = operations.view();
    let wait = view.state.waits().get(&id).ok_or_else(unavailable)?;
    Ok(if wait.is_pending() {
        ToolDecision::Defer(id)
    } else {
        ToolDecision::Permit
    })
}

pub(super) struct LibraryTool {
    operations: TurnOperations,
    definition: ToolDefinition,
}

impl LibraryTool {
    pub(super) fn new(operations: TurnOperations, references: bool) -> Result<Self> {
        Ok(Self {
            operations,
            definition: ToolDefinition {
                id: ToolId::new(TOOL)?,
                version: if references { 2 } else { 1 },
                description: if references {
                    "Ask the user to choose references from Grida Library. Provide an initial search query. The user may refine it, choose one or more references, or skip. The result contains reference identities without opening their content."
                } else {
                    "Ask the user to choose one visual reference from Grida Library. Provide an initial search query. The user may refine it or skip the selection."
                }.into(),
                input: InputFormat::Json(json!({
                    "type": "object",
                    "properties": {
                        "initial_search_query": {"type": "string", "minLength": 1, "maxLength": QUERY_LIMIT}
                    },
                    "required": ["initial_search_query"],
                    "additionalProperties": false
                })),
                max_input_bytes: 16 * 1024,
                max_output_bytes: if references { MAX_DISPLAY_RESULT_BYTES } else { 4096 },
                recovery: RecoveryKind::Reconcile,
            },
        })
    }

    fn result(&self, invocation: Invocation, context: InvocationContext) -> Result<ToolOutcome> {
        let view = self.operations.view();
        if invocation.definition() != &self.definition
            || !recorded_invocation(&view, &invocation)
                .and_then(|operation| operation.attempts.last())
                .is_some_and(|attempt| attempt.id == context.attempt)
        {
            return Err(problem(
                ErrorKind::Conflict,
                "library_selection_invocation_mismatch",
            ));
        }
        let expected = selection_wait(&invocation)?;
        let wait = view
            .state
            .waits()
            .get(&expected.id)
            .ok_or_else(unavailable)?;
        if wait.request != expected.request || wait.response != expected.response {
            return Err(problem(
                ErrorKind::Conflict,
                "library_selection_identity_mismatch",
            ));
        }
        if wait.withdrawn {
            let mut outcome = ToolOutcome::failed("library_selection_withdrawn");
            outcome.status = OutcomeStatus::Cancelled;
            return Ok(outcome);
        }
        let answer = wait.answer.as_ref().ok_or_else(unavailable)?;
        let (content, structured) = match read_answer(wait, answer)? {
            Answer::Selected { id, asset } if asset.owner() == &view.state.binding().session => (
                vec![
                    ResultContent::Text(format!("The user selected Library reference {id}.")),
                    ResultContent::Media(images::media(&asset)?),
                ],
                json!({"status": "selected", "id": id}),
            ),
            Answer::Selected { .. } => {
                return Err(problem(
                    ErrorKind::Conflict,
                    "library_selection_scope_mismatch",
                ));
            }
            Answer::References { references } => {
                (model_content(&references), model_result(&references))
            }
            Answer::Skipped => (
                vec![ResultContent::Text(
                    "The user skipped the Library selection.".into(),
                )],
                json!({"status": "skipped"}),
            ),
        };
        Ok(ToolOutcome {
            status: OutcomeStatus::Succeeded,
            content,
            structured: Some(structured),
            receipt: Some(answer.clone()),
            truncated: false,
        })
    }
}

impl Tool for LibraryTool {
    fn definition(&self) -> &ToolDefinition {
        &self.definition
    }

    fn validate(&self, arguments: &ToolArguments) -> Result<()> {
        Query::parse(arguments).map(|_| ())
    }

    fn invoke(
        &self,
        invocation: Invocation,
        context: InvocationContext,
    ) -> BoxFuture<'_, ToolOutcome> {
        Box::pin(async move {
            self.result(invocation, context)
                .unwrap_or_else(|error| ToolOutcome::failed(&error.code))
        })
    }

    fn recover(
        &self,
        recovery: InvocationRecovery,
        context: InvocationContext,
    ) -> BoxFuture<'_, ToolOutcome> {
        Box::pin(async move {
            self.result(recovery.invocation, context)
                .unwrap_or_else(|_| ToolOutcome::uncertain())
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingSelection {
    wait_id: WaitId,
    initial_search_query: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    references: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Selections {
    session_id: SessionId,
    turn_id: TurnId,
    control_revision: ControlRevision,
    pub(super) selections: Vec<PendingSelection>,
}

pub(super) fn pending(state: &TurnState) -> Result<Selections> {
    let selections = state
        .waits()
        .values()
        .filter(|wait| wait.is_pending() && is_selection(wait))
        .map(|wait| {
            let request = read_request(wait)?;
            Ok(PendingSelection {
                wait_id: wait.id.clone(),
                initial_search_query: request.query.initial_search_query,
                references: wait.response.version == 2,
            })
        })
        .collect::<Result<_>>()?;
    Ok(Selections {
        session_id: state.binding().session.clone(),
        turn_id: state.binding().turn.clone(),
        control_revision: state.controls().revision,
        selections,
    })
}

impl Host {
    pub(crate) fn accepts_library_selection(&self) -> bool {
        self.execution
            .as_ref()
            .is_some_and(|execution| execution.tool_result_images)
    }

    pub(crate) async fn library_selections(
        &self,
        session: SessionId,
        turn: TurnId,
    ) -> Result<Selections> {
        self.store.inspect_turn_with(session, turn, pending).await
    }

    pub(crate) async fn answer_library_selection(
        &self,
        control: TurnControl,
        wait_id: WaitId,
        selection: Selection,
    ) -> Result<ControlReceipt> {
        if let Selection::References(references) = &selection {
            validate_references(references)?;
        }
        // The wait, not the current client, chooses the accepted answer schema.
        self.owned_control(move |host| async move {
            // Serialize selection intake with other answers and scheduler
            // ownership, so competing selections cannot both retain pixels.
            let work = host.work.lock().await;
            if work.closed {
                return Err(problem(ErrorKind::Unavailable, "host_shutting_down"));
            }
            let target = wait_id.clone();
            let expected = control.expected_control;
            let (existing, version, can_wake) = host
                .store
                .inspect_turn_with(
                    control.session.clone(),
                    control.turn.clone(),
                    move |state| {
                        let wait = state
                            .waits()
                            .get(&target)
                            .filter(|wait| is_selection(wait))
                            .ok_or_else(unavailable)?;
                        read_request(wait)?;
                        if wait.withdrawn
                            || (wait.answer.is_none()
                                && (state.outcome().is_some()
                                    || state.controls().revision != expected))
                        {
                            return Err(conflict());
                        }
                        Ok((
                            wait.answer.clone(),
                            wait.response.version,
                            state.outcome().is_none()
                                && state.controls().admits_work()
                                && state.waits().values().all(|other| {
                                    other.id == wait.id
                                        || !grida_agent_master::questions::blocks_progress(other)
                                }),
                        ))
                    },
                )
                .await?;
            let compatible = match &selection {
                Selection::Selected { .. } => version == 1,
                Selection::References(_) => version == 2,
                Selection::Skipped => matches!(version, 1 | 2),
            };
            if !compatible {
                return Err(invalid_references());
            }
            if can_wake {
                work.check_answer_capacity(&control.session, &control.turn)?;
            }
            let answer = if let Some(existing) = existing {
                match (&selection, decode_version(ANSWER, version, &existing)?) {
                    (Selection::Skipped, Answer::Skipped) => existing,
                    (
                        Selection::Selected { id, upload },
                        Answer::Selected {
                            id: recorded,
                            asset,
                        },
                    ) if *id == recorded
                        && asset.owner() == &control.session
                        && upload.matches(&asset) =>
                    {
                        existing
                    }
                    (Selection::References(incoming), Answer::References { references })
                        if *incoming == references =>
                    {
                        existing
                    }
                    _ => return Err(conflict()),
                }
            } else {
                let session = host.store.inspect(control.session.clone()).await?;
                if session.revision != control.expected_session
                    || !session.current.as_ref().is_some_and(|turn| {
                        turn.binding.turn == control.turn && turn.controls.revision == expected
                    })
                {
                    return Err(conflict());
                }
                let answer = match selection {
                    Selection::Skipped => Answer::Skipped,
                    Selection::References(references) => Answer::References { references },
                    Selection::Selected { id, upload } => {
                        let storage = host
                            .execution()?
                            .retained_inputs
                            .clone()
                            .ok_or_else(unavailable)?;
                        let cwd = session_configuration(&session)?.cwd;
                        let owner = control.session.clone();
                        let target = wait_id.clone();
                        let asset = tokio::task::spawn_blocking(move || {
                            storage.retain_library_image(&owner, &cwd, &target, upload)
                        })
                        .await
                        .map_err(|_| unavailable())??;
                        Answer::Selected { id, asset }
                    }
                };
                encode(ANSWER, version, &answer)?
            };
            let action = SessionControl::Resolve {
                turn: control.turn.clone(),
                expected,
                wait: wait_id,
                answer,
            };
            host.resolve_interaction_locked(work, control, action, can_wake, None)
                .await
        })
        .await
    }
}

fn unavailable() -> Error {
    problem(ErrorKind::Unavailable, "library_selection_unavailable")
}

fn conflict() -> Error {
    problem(
        ErrorKind::Conflict,
        "library_selection_no_longer_answerable",
    )
}

fn decode<T: serde::de::DeserializeOwned>(schema: &str, value: &Envelope) -> Result<T> {
    decode_version(schema, 1, value)
}

fn read_answer(wait: &WaitRecord, value: &Envelope) -> Result<Answer> {
    match decode_version(ANSWER, wait.response.version, value)? {
        answer @ Answer::Skipped => Ok(answer),
        answer @ Answer::Selected { .. } if wait.response.version == 1 => Ok(answer),
        Answer::References { references } if wait.response.version == 2 => {
            validate_references(&references)?;
            Ok(Answer::References { references })
        }
        _ => Err(invalid_references()),
    }
}

fn decode_version<T: serde::de::DeserializeOwned>(
    schema: &str,
    version: u32,
    value: &Envelope,
) -> Result<T> {
    if value.schema().as_str() != schema || value.version() != version {
        return Err(problem(
            ErrorKind::InvalidState,
            "library_selection_contract_invalid",
        ));
    }
    serde_json::from_slice(value.bytes()).map_err(|_| {
        problem(
            ErrorKind::InvalidState,
            "library_selection_contract_invalid",
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_kit_core::AttemptId;
    use agent_kit_core::inference::{
        InferenceOutcome, InferenceRequest, InferenceStatus, PreparedRequest,
    };
    use agent_kit_core::turn::{JournalAction, JournalChange, OperationRecord, TurnBinding};

    const CATALOG: &str = "d365c5fb-5833-48e9-a081-ae6d52c9b49c";

    struct SelectionFixture(ToolDefinition);

    impl Tool for SelectionFixture {
        fn definition(&self) -> &ToolDefinition {
            &self.0
        }
        fn validate(&self, arguments: &ToolArguments) -> Result<()> {
            Query::parse(arguments).map(|_| ())
        }
        fn invoke(&self, _: Invocation, _: InvocationContext) -> BoxFuture<'_, ToolOutcome> {
            unreachable!("fixture writes the selected tool receipt directly")
        }
    }

    fn state(turn: &str) -> TurnState {
        TurnState::new(TurnBinding {
            session: SessionId::new("fixture-session").unwrap(),
            turn: TurnId::new(turn).unwrap(),
            epoch: 1,
        })
        .unwrap()
    }

    fn selection_invocation(id: OperationId, version: u32) -> Invocation {
        let tool = ToolId::new(TOOL).unwrap();
        let mut inventory = Inventory::new();
        inventory
            .insert(Arc::new(SelectionFixture(ToolDefinition {
                id: tool.clone(),
                version,
                description: "Choose a Library reference".into(),
                input: InputFormat::Json(json!({"type":"object"})),
                max_input_bytes: 1024,
                max_output_bytes: 1024,
                recovery: RecoveryKind::Reconcile,
            })))
            .unwrap();
        inventory
            .snapshot(std::slice::from_ref(&tool))
            .unwrap()
            .prepare(
                id,
                &tool,
                ToolArguments::Json(json!({"initial_search_query":"fixture"})),
            )
            .unwrap()
            .invocation()
            .clone()
    }

    fn question_grants() -> GrantSelection {
        GrantSelection {
            authority: AuthorityBinding {
                principal: PrincipalId::new("grida-local").unwrap(),
                binding: BindingId::new("grida-questions-v1").unwrap(),
                scope: ScopeId::new("local-interaction").unwrap(),
            },
            grants: vec![agent_kit_core::GrantId::new("question").unwrap()],
        }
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

    fn record_selection(
        state: &mut TurnState,
        suffix: &str,
        owner: &str,
        matched_receipt: bool,
    ) -> MediaRef {
        let id = OperationId::new(format!("design-{suffix}")).unwrap();
        let attempt = AttemptId::new(format!("attempt-{suffix}")).unwrap();
        let invocation = selection_invocation(id.clone(), 1);
        let wait = selection_wait(&invocation).unwrap();
        let wait_id = wait.id.clone();
        let asset = serde_json::from_value(json!({
            "owner": owner,
            "id": format!("{}fixture-{suffix}", retained_inputs::LIBRARY_SELECTION),
            "version": 1,
            "name": images::NAME,
            "size": 12,
            "digest": ([7_u8; 32])
        }))
        .unwrap();
        let media = images::media(&asset).unwrap();
        let answer = encode(
            ANSWER,
            1,
            &Answer::Selected {
                id: CATALOG.into(),
                asset,
            },
        )
        .unwrap();
        let receipt = if matched_receipt {
            answer.clone()
        } else {
            encode(ANSWER, 1, &Answer::Skipped).unwrap()
        };
        let actions = vec![
            JournalAction::prepare(OperationRecord {
                id: id.clone(),
                input: OperationInput::Tool(invocation),
                origin: None,
                source_call: None,
                grants: question_grants(),
            }),
            JournalAction::OpenWait(wait),
            JournalAction::ResolveWait {
                wait: wait_id,
                answer,
            },
            JournalAction::StartAttempt {
                operation: id.clone(),
                attempt: attempt.clone(),
            },
            JournalAction::CompleteAttempt {
                operation: id,
                attempt,
                outcome: OperationOutcome::Tool(ToolOutcome {
                    status: OutcomeStatus::Succeeded,
                    content: vec![ResultContent::Media(media.clone())],
                    structured: Some(json!({"status":"selected", "id":CATALOG})),
                    receipt: Some(receipt),
                    truncated: false,
                }),
            },
        ];
        apply(state, &format!("choice-{suffix}"), actions);
        media
    }

    #[test]
    fn generation_reference_requires_one_matching_same_turn_selection_and_receipt() {
        let access = questions::QuestionAccess::new().unwrap();
        let mut selected = state("selected-turn");
        let media = record_selection(&mut selected, "first", "fixture-session", true);
        assert_eq!(
            generation_reference(&selected, CATALOG, &access).unwrap(),
            media
        );
        assert!(generation_reference(&state("different-turn"), CATALOG, &access).is_err());
        let mut foreign = state("foreign-selection");
        record_selection(&mut foreign, "foreign", "other-session", true);
        assert!(generation_reference(&foreign, CATALOG, &access).is_err());
        let mut mismatch = state("wrong-receipt");
        record_selection(&mut mismatch, "mismatch", "fixture-session", false);
        assert!(generation_reference(&mismatch, CATALOG, &access).is_err());
        record_selection(&mut selected, "second", "fixture-session", true);
        assert!(generation_reference(&selected, CATALOG, &access).is_err());
    }

    #[test]
    fn picker_edit_authority_requires_the_exact_committed_selection_receipt() {
        let (selected, _, _) = reference_exchange(true);
        let (mismatched, _, _) = reference_exchange(false);
        assert!(picker_authorizes_reference(&selected, CATALOG));
        assert!(!picker_authorizes_reference(&mismatched, CATALOG));
        assert!(!picker_authorizes_reference(
            &selected,
            &uuid::Uuid::new_v4().to_string()
        ));
    }

    fn reference_exchange(matched_receipt: bool) -> (TurnState, [Message; 2], Vec<Reference>) {
        let mut state = state("reference-exchange");
        let origin = OperationId::new("inference").unwrap();
        let inference_attempt = AttemptId::new("inference-attempt").unwrap();
        let selection = OperationId::new("selection").unwrap();
        let selection_attempt = AttemptId::new("selection-attempt").unwrap();
        let invocation = selection_invocation(selection.clone(), 2);
        let wait = selection_wait(&invocation).unwrap();
        let wait_id = wait.id.clone();
        let grants = question_grants();
        let inference = PreparedRequest::from_validated(
            InferenceRequest {
                model: ModelId::new("model").unwrap(),
                messages: vec![],
                tools: vec![],
                max_output_tokens: None,
                extension: None,
                reasoning: None,
            },
            ProviderBinding {
                provider: ProviderId::new("provider").unwrap(),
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
        let call = ToolCallId::new("call").unwrap();
        let provenance = Provenance {
            source: "fixture".into(),
            kind: ProvenanceKind::Observed,
            fingerprint: None,
        };
        let assistant = Message {
            id: MessageId::new("assistant").unwrap(),
            role: Role::Assistant,
            phase: None,
            content: vec![Content::ToolCall(ToolCall {
                id: call.clone(),
                tool: invocation.definition().id.clone(),
                arguments: invocation.arguments().clone(),
            })],
            provenance: provenance.clone(),
        };
        let references = vec![Reference {
            id: CATALOG.parse().unwrap(),
            title: "Private title".into(),
            mime: "image/svg+xml".into(),
            href: format!("https://example.test/library/o/{CATALOG}"),
            preview: Some(Preview {
                url: "https://preview.test/fixture".into(),
            }),
            sha256: Some("7".repeat(64)),
        }];
        let answer = encode(
            ANSWER,
            2,
            &Answer::References {
                references: references.clone(),
            },
        )
        .unwrap();
        let receipt = if matched_receipt {
            answer.clone()
        } else {
            encode(ANSWER, 2, &Answer::Skipped).unwrap()
        };
        let result = ToolResult {
            call: call.clone(),
            status: OutcomeStatus::Succeeded,
            content: model_content(&references),
            structured: Some(model_result(&references)),
            truncated: false,
        };
        let result_message = Message {
            id: tool_result_message_id(&origin, &call).unwrap(),
            role: Role::Tool,
            phase: None,
            content: vec![Content::ToolResult(result.clone())],
            provenance,
        };
        apply(
            &mut state,
            "exchange",
            vec![
                JournalAction::prepare(OperationRecord {
                    id: origin.clone(),
                    input: OperationInput::Inference(inference),
                    origin: None,
                    source_call: None,
                    grants: grants.clone(),
                }),
                JournalAction::StartAttempt {
                    operation: origin.clone(),
                    attempt: inference_attempt.clone(),
                },
                JournalAction::CompleteAttempt {
                    operation: origin.clone(),
                    attempt: inference_attempt,
                    outcome: OperationOutcome::Inference(InferenceOutcome {
                        status: InferenceStatus::Completed,
                        messages: vec![assistant.clone()],
                        usage: vec![],
                        failure: None,
                        receipt: None,
                        terminal_receipt: None,
                    }),
                },
                JournalAction::prepare(OperationRecord {
                    id: selection.clone(),
                    input: OperationInput::Tool(invocation),
                    origin: Some(origin),
                    source_call: Some(call),
                    grants,
                }),
                JournalAction::OpenWait(wait),
                JournalAction::ResolveWait {
                    wait: wait_id,
                    answer,
                },
                JournalAction::StartAttempt {
                    operation: selection.clone(),
                    attempt: selection_attempt.clone(),
                },
                JournalAction::CompleteAttempt {
                    operation: selection,
                    attempt: selection_attempt,
                    outcome: OperationOutcome::Tool(ToolOutcome {
                        status: result.status,
                        content: result.content,
                        structured: result.structured,
                        receipt: Some(receipt),
                        truncated: result.truncated,
                    }),
                },
            ],
        );
        (state, [assistant, result_message], references)
    }

    fn publish(state: &mut TurnState, messages: [Message; 2]) {
        apply(
            state,
            "publish",
            vec![JournalAction::AppendHistory(
                messages.into_iter().map(HistoryRecord::Message).collect(),
            )],
        );
    }

    #[test]
    fn published_library_choice_requires_the_recorded_owner_result_and_receipt() {
        let (mut state, messages, references) = reference_exchange(true);
        assert!(published_choices(&state).is_empty());

        let mut wrong_owner = state.clone();
        let mut wrong_messages = messages.clone();
        wrong_messages[0].id = MessageId::new("other-assistant").unwrap();
        publish(&mut wrong_owner, wrong_messages);
        assert!(published_choices(&wrong_owner).is_empty());

        let mut wrong_result = state.clone();
        let mut wrong_messages = messages.clone();
        let call = ToolCallId::new("call").unwrap();
        let other_origin = OperationId::new("other-inference").unwrap();
        wrong_messages[1].id = tool_result_message_id(&other_origin, &call).unwrap();
        publish(&mut wrong_result, wrong_messages);
        assert!(published_choices(&wrong_result).is_empty());

        let (mut wrong_receipt, wrong_messages, _) = reference_exchange(false);
        publish(&mut wrong_receipt, wrong_messages);
        assert!(published_choices(&wrong_receipt).is_empty());

        publish(&mut state, messages.clone());
        let choices = published_choices(&state);
        let [choice] = choices.as_slice() else {
            panic!("expected one published Library choice")
        };
        assert!(choice.matches_result(&messages[0].id, &call, &messages[1].id));
        assert_eq!(choice.references, references);
        assert_eq!(
            choice.result.structured,
            Some(json!({
                "status": "selected",
                "references": [{"id": CATALOG, "mime": "image/svg+xml", "href": references[0].href}],
            }))
        );
    }
}
