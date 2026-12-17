//! Versioned product operations layered over standard ACP.

pub(super) mod approvals;
mod attachments;
pub(super) mod catalog;
pub(super) mod chats;
pub(super) mod compaction;
mod deletion;
pub(super) mod gateway_billing;
mod goals;
mod permission_mode;
pub(super) const GOAL_SPENDING: &str = goals::SPENDING;
mod history;
mod hooks;
mod input_images;
pub(super) mod library;
mod lifecycle;
mod model_change;
mod prediction;
mod processes;
pub(super) mod tool_images;
pub(super) use processes::PROCESSES;
mod questions;
mod queue_actions;
mod routes;
mod saved_chats;
mod selection;
mod side_chats;
mod skills;
mod subagent_activity;
mod subagents;
mod summaries;
mod wakeups;

use super::{ConnectionSessions, host_error, prompt_part, prompt_parts, unavailable};
use crate::host::{
    DurableSubmission, EditorObservation, Host, InputSettings, PromptPart, PromptRequest,
    SubmissionContext,
    message_context::{DisplayPart, MessageContext},
};
use agent_client_protocol::v1::schema::{ContentBlock, Meta};
use agent_client_protocol::{
    Client, Error, HandleDispatchFrom, JsonRpcRequest, JsonRpcResponse, Result, on_receive_request,
};
use agent_kit_core::history::HistoryPosition;
use agent_kit_core::messages::OutcomeStatus;
use agent_kit_core::turn::{ControlRevision, JournalPosition};
use agent_kit_core::{BindingId, ChangeId, Fingerprint, ModelId, SessionId, TurnId};
use agent_kit_sessions::{
    ControlReceipt, InputDisposition, InputView, SessionRevision, TurnDisposition, TurnView,
};
use routes::RequestRoutes;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

const SUBMIT: &str = "co.grida/session/submit";
const CATALOG_QUERY: &str = "co.grida/session/catalog-query";
const INITIAL_TITLE: &str = "co.grida/session/initial-title";
const FILE_INTAKE: &str = "co.grida/session/selected-file";
const IMAGE_INTAKE: &str = "co.grida/session/selected-image";
/// A prompt `resource_link` with a `file:` URI names a local file or directory by
/// reference: the host records its path and facts and never reads it.
const FILE_REFERENCE: &str = "co.grida/session/file-reference";
const EDITOR_CONTEXT: &str = "co.grida/session/editor-context";
pub(super) const MESSAGE_CONTEXT: &str = "co.grida/session/message-context";
const EXTENSION_SYSTEM_INSTRUCTIONS: &str = "co.grida/session/extension-system-instructions";
pub(super) const QUESTION_BATCH_LIST: &str = "co.grida/session/questions-v2";
const SNAPSHOT: &str = "co.grida/session/snapshot";
const STOP: &str = "co.grida/session/stop";
const OPERATING_REGIME: &str = "co.grida/session/operating-regime";
const EFFORT: &str = "co.grida/session/effort";
const CONFIG_INSPECT: &str = "co.grida/config/inspect";
const CONFIG_RELOAD: &str = "co.grida/config/reload";
const CAPABILITIES: [&str; 7] = [
    SUBMIT,
    INITIAL_TITLE,
    SNAPSHOT,
    STOP,
    OPERATING_REGIME,
    CONFIG_INSPECT,
    CONFIG_RELOAD,
];

pub(super) fn advertised(
    reviewer: bool,
    subagents: bool,
    delete_chat: bool,
    effort: bool,
    goal_effort: bool,
    files: bool,
) -> Meta {
    capability_keys(reviewer, subagents, delete_chat, effort, goal_effort, files)
        .map(|key| (key.into(), 1.into()))
        .collect()
}

fn effort(
    sessions: &Mutex<ConnectionSessions>,
    selection: Option<crate::EffortPreset>,
) -> Result<Option<crate::EffortPreset>> {
    if selection.is_some() {
        require(sessions, EFFORT, None)?;
    }
    Ok(selection)
}

fn operating_regime(
    sessions: &Mutex<ConnectionSessions>,
    selection: Option<crate::OperatingRegime>,
) -> Result<Option<crate::OperatingRegime>> {
    if selection.is_some() {
        require(sessions, OPERATING_REGIME, None)?;
    }
    Ok(selection)
}

fn initial_title(
    sessions: &Mutex<ConnectionSessions>,
    title: Option<String>,
) -> Result<Option<String>> {
    if title.is_some() {
        require(sessions, INITIAL_TITLE, None)?;
    }
    Ok(title)
}

pub(super) fn prompt_initial_title(
    sessions: &Mutex<ConnectionSessions>,
    meta: Option<&Meta>,
) -> Result<Option<String>> {
    let Some(value) = meta.and_then(|meta| meta.get("co.grida/initialTitle")) else {
        return Ok(None);
    };
    let title = value
        .as_str()
        .ok_or_else(|| Error::invalid_params().data("invalid_initial_title"))?;
    initial_title(sessions, Some(title.to_owned()))
}

pub(super) fn extension_system_instructions_id(
    sessions: &Mutex<ConnectionSessions>,
    meta: Option<&Meta>,
) -> Result<Option<String>> {
    let Some(value) = meta.and_then(|meta| meta.get(EXTENSION_SYSTEM_INSTRUCTIONS)) else {
        return Ok(None);
    };
    require(sessions, EXTENSION_SYSTEM_INSTRUCTIONS, None)?;
    let id = value
        .as_str()
        .ok_or_else(|| Error::invalid_params().data("invalid_extension_system_instructions"))?;
    Ok(Some(id.to_owned()))
}

#[cfg(test)]
#[test]
fn extension_system_instructions_require_private_negotiation() {
    let advertised_by_client = [(EXTENSION_SYSTEM_INSTRUCTIONS.into(), Value::from(1))]
        .into_iter()
        .collect();
    let meta = [(
        EXTENSION_SYSTEM_INSTRUCTIONS.into(),
        Value::from("example-extension"),
    )]
    .into_iter()
    .collect();
    for private in [false, true] {
        let sessions = Mutex::new(ConnectionSessions {
            negotiated: negotiated(
                Some(&advertised_by_client),
                private,
                false,
                false,
                false,
                false,
                false,
            ),
            ..ConnectionSessions::default()
        });
        assert!(
            extension_system_instructions_id(&sessions, None)
                .unwrap()
                .is_none()
        );
        let explicit = extension_system_instructions_id(&sessions, Some(&meta));
        if private {
            assert_eq!(explicit.unwrap().as_deref(), Some("example-extension"));
        } else {
            assert!(explicit.is_err());
        }
    }
}

pub(super) fn catalog_order(
    connection: &Mutex<ConnectionSessions>,
    request: &agent_client_protocol::v1::schema::ListSessionsRequest,
) -> Result<crate::host::CatalogOrder> {
    use crate::host::CatalogOrder;
    let Some(order) = request
        .meta
        .as_ref()
        .and_then(|meta| meta.get("co.grida/catalogOrder"))
    else {
        return Ok(CatalogOrder::Created);
    };
    require(connection, CATALOG_QUERY, None)?;
    match order.as_str() {
        Some("created") => Ok(CatalogOrder::Created),
        Some("messageActivity") => Ok(CatalogOrder::MessageActivity),
        _ => Err(Error::invalid_params().data("invalid_catalog_order")),
    }
}

pub(super) fn negotiated(
    meta: Option<&Meta>,
    reviewer: bool,
    subagents: bool,
    delete_chat: bool,
    effort: bool,
    goal_effort: bool,
    files: bool,
) -> BTreeSet<&'static str> {
    capability_keys(reviewer, subagents, delete_chat, effort, goal_effort, files)
        .filter(|key| meta.and_then(|meta| meta.get(*key)).and_then(Value::as_u64) == Some(1))
        .collect()
}

fn capability_keys(
    reviewer: bool,
    subagents: bool,
    delete_chat: bool,
    effort: bool,
    goal_effort: bool,
    files: bool,
) -> impl Iterator<Item = &'static str> {
    CAPABILITIES
        .into_iter()
        .chain(lifecycle::CAPABILITIES)
        .chain(reviewer.then_some(queue_actions::CAPABILITY))
        .chain(reviewer.then_some(crate::host::chats::CAPABILITY))
        .chain(reviewer.then_some(crate::host::chats::LIFECYCLE))
        .chain(reviewer.then_some(crate::host::chats::ROUTES))
        .chain(reviewer.then_some(lifecycle::FOLLOW_UP))
        .chain(reviewer.then_some(attachments::CAPABILITY))
        .chain(questions::CAPABILITIES)
        .chain([questions::OPTIONAL])
        .chain(approvals::capabilities(reviewer))
        .chain(history::CAPABILITIES)
        .chain([compaction::COMPACT, compaction::START])
        .chain([skills::CATALOG])
        .chain([hooks::INSPECT])
        .chain([summaries::SUMMARY])
        .chain(reviewer.then_some(prediction::CAPABILITY))
        .chain(summaries::artifact_capability(reviewer))
        .chain(input_images::capability(reviewer))
        .chain(input_images::chunks_capability(reviewer))
        .chain(input_images::queued_capability(reviewer))
        .chain(tool_images::capability(reviewer))
        .chain([
            catalog::ORGANIZE,
            catalog::ARCHIVE_CATALOG,
            CATALOG_QUERY,
            catalog::READ_STATE,
        ])
        .chain(delete_chat.then_some(deletion::DELETE))
        .chain(delete_chat.then_some(deletion::PREVIEW))
        .chain(goals::CAPABILITIES)
        .chain(side_chats::capabilities(reviewer))
        .chain(wakeups::capabilities(reviewer))
        .chain(processes::capabilities(reviewer))
        .chain(subagents::capabilities(reviewer && subagents))
        .chain((reviewer && subagents).then_some(subagent_activity::CAPABILITY))
        .chain((reviewer && effort).then_some(EFFORT))
        .chain((reviewer && goal_effort).then_some(goals::FUNDED_REVIEW))
        .chain((reviewer && goal_effort && subagents).then_some(goals::NAMED_CHILD))
        .chain((reviewer && files).then_some(FILE_INTAKE))
        .chain(reviewer.then_some(IMAGE_INTAKE))
        .chain(reviewer.then_some(model_change::MODEL_CHANGE))
        .chain(reviewer.then_some(selection::CAPABILITY))
        .chain(reviewer.then_some(permission_mode::CAPABILITY))
        .chain(reviewer.then_some(FILE_REFERENCE))
        .chain(reviewer.then_some(EDITOR_CONTEXT))
        .chain(reviewer.then_some(MESSAGE_CONTEXT))
        .chain(reviewer.then_some(EXTENSION_SYSTEM_INSTRUCTIONS))
        .chain(reviewer.then_some(super::projection::TRANSCRIPT_WINDOW))
        .chain(reviewer.then_some(super::projection::TRANSCRIPT_OUTLINE))
        .chain(reviewer.then_some(super::projection::ACTIVITY_ORDER))
        .chain(reviewer.then_some(compaction::ITEMS))
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[request(method = "_co.grida/session/submit", response = SubmitResponse)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Submit {
    #[serde(rename = "_meta")]
    meta: Option<Meta>,
    session_id: SessionId,
    input_id: ChangeId,
    initial_title: Option<String>,
    prompt: Vec<ContentBlock>,
    selected_file: Option<SelectedFile>,
    selected_image: Option<crate::host::SelectedImage>,
    attachments: Option<Vec<attachments::Attachment>>,
    #[serde(default)]
    allow_wakeups: bool,
    #[serde(default)]
    allow_library_selection: bool,
    operating_regime: Option<crate::OperatingRegime>,
    effort: Option<crate::EffortPreset>,
    #[serde(default)]
    reasoning: Option<agent_kit_core::inference::ReasoningEffort>,
    editor_endpoint_id: Option<BindingId>,
    #[serde(default)]
    editor_presentation: bool,
    #[serde(default)]
    editor_browser_tools: bool,
    editor_svg_target_id: Option<BindingId>,
    editor_tool_context_id: Option<BindingId>,
    editor_context: Option<EditorObservation>,
    message_context: Option<MessageContext>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SelectedFile {
    name: String,
    data: String,
}

impl std::fmt::Debug for SelectedFile {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SelectedFile")
            .finish_non_exhaustive()
    }
}

fn identified_prompt(
    prompt: Vec<ContentBlock>,
    image_intake: bool,
    embedded_context: bool,
    file: Option<SelectedFile>,
    image: Option<crate::host::SelectedImage>,
    sessions: &Mutex<ConnectionSessions>,
    incompatible: bool,
) -> Result<Vec<crate::host::PromptPart>> {
    let has_embedded = prompt
        .iter()
        .any(|block| matches!(block, ContentBlock::Resource(_)));
    if has_embedded && incompatible {
        return Err(Error::invalid_params().data("selected_file_options_unsupported"));
    }
    let references = file_references(&prompt, sessions, incompatible)?;
    let mut parts = prompt_parts(prompt, image_intake, embedded_context)?;
    // `prompt_parts` maps each block to one part, in order.
    for (part, reference) in parts.iter_mut().zip(references) {
        if let Some(reference) = reference {
            *part = crate::host::PromptPart::FileReference { reference };
        }
    }
    if parts
        .iter()
        .filter(|part| matches!(part, PromptPart::FileReference { .. }))
        .count()
        > 1
    {
        return Err(Error::invalid_params().data("file_reference_count_limit"));
    }
    if image.is_some() && file.is_some() {
        return Err(Error::invalid_params().data("file_attachment_count_limit"));
    }
    if let Some(image) = image {
        require(sessions, IMAGE_INTAKE, None)?;
        if !image_intake {
            return Err(Error::invalid_params().data("image_input_unavailable"));
        }
        if has_embedded
            || parts.iter().any(|part| {
                matches!(
                    part,
                    crate::host::PromptPart::Image { .. }
                        | crate::host::PromptPart::FileReference { .. }
                )
            })
        {
            return Err(Error::invalid_params().data("file_attachment_count_limit"));
        }
        image.validate().map_err(host_error)?;
        parts.push(crate::host::PromptPart::SelectedImage { selection: image });
    }
    if let Some(file) = file {
        require(sessions, FILE_INTAKE, None)?;
        if incompatible {
            return Err(Error::invalid_params().data("selected_file_options_unsupported"));
        }
        if has_embedded
            || parts
                .iter()
                .any(|part| matches!(part, PromptPart::Image { .. }))
        {
            return Err(Error::invalid_params().data("file_attachment_count_limit"));
        }
        if !parts.iter().any(|part| matches!(part, crate::host::PromptPart::Text { text } if !text.trim().is_empty())) {
            return Err(Error::invalid_params().data("selected_file_requires_text"));
        }
        parts.push(crate::host::PromptPart::File {
            file: crate::host::FileUpload::decode(&file.name, &file.data).map_err(host_error)?,
        });
    }
    Ok(parts)
}

fn append_editor_context(
    parts: &mut Vec<PromptPart>,
    observation: Option<EditorObservation>,
    sessions: &Mutex<ConnectionSessions>,
) -> Result<()> {
    if let Some(observation) = observation {
        require(sessions, EDITOR_CONTEXT, None)?;
        parts.push(PromptPart::EditorObservation { observation });
    }
    Ok(())
}

fn append_message_context(
    parts: &mut Vec<PromptPart>,
    context: Option<MessageContext>,
    sessions: &Mutex<ConnectionSessions>,
) -> Result<()> {
    if let Some(context) = context {
        require(sessions, MESSAGE_CONTEXT, None)?;
        if !context.library_references.is_empty() {
            require(sessions, crate::host::library::REFERENCES_CAPABILITY, None)?;
        }
        parts.push(PromptPart::MessageContext { context });
    }
    Ok(())
}

fn display_parts(
    parts: Vec<DisplayPart>,
    sessions: &Mutex<ConnectionSessions>,
) -> Vec<DisplayPart> {
    if !sessions
        .lock()
        .unwrap()
        .negotiated
        .contains(MESSAGE_CONTEXT)
    {
        return Vec::new();
    }
    parts
}

/// The file references among a prompt's blocks, aligned with the blocks. Only a
/// client that negotiated file references sends them; for any other client a
/// `file:` link stays ordinary context text.
fn file_references(
    prompt: &[ContentBlock],
    sessions: &Mutex<ConnectionSessions>,
    incompatible: bool,
) -> Result<Vec<Option<grida_agent_master::file_reference::FileReference>>> {
    let linked = |block: &ContentBlock| matches!(block, ContentBlock::ResourceLink(link) if link.uri.starts_with("file:"));
    if !prompt.iter().any(linked) || require(sessions, FILE_REFERENCE, None).is_err() {
        return Ok(vec![None; prompt.len()]);
    }
    if incompatible {
        return Err(Error::invalid_params().data("file_reference_options_unsupported"));
    }
    if !prompt
        .iter()
        .any(|block| matches!(block, ContentBlock::Text(text) if !text.text.trim().is_empty()))
    {
        return Err(Error::invalid_params().data("file_reference_requires_text"));
    }
    prompt
        .iter()
        .map(|block| match block {
            ContentBlock::ResourceLink(link) if linked(block) => file_reference(link).map(Some),
            _ => Ok(None),
        })
        .collect()
}

fn file_reference(
    link: &agent_client_protocol::v1::schema::ResourceLink,
) -> Result<grida_agent_master::file_reference::FileReference> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Details {
        workspace_path: Option<String>,
        preview: Option<grida_agent_master::file_reference::Preview>,
    }
    let invalid = |code: &'static str| Error::invalid_params().data(code);
    let path = reqwest::Url::parse(&link.uri)
        .ok()
        .filter(|uri| uri.scheme() == "file" && uri.host_str().is_none_or(str::is_empty))
        .and_then(|uri| uri.to_file_path().ok())
        .and_then(|path| path.to_str().map(str::to_owned))
        .ok_or_else(|| invalid("file_reference_path_invalid"))?;
    let details = match link
        .meta
        .as_ref()
        .and_then(|meta| meta.get(super::projection::FILE_REFERENCE_META))
    {
        Some(value) => serde_json::from_value::<Details>(value.clone())
            .map_err(|_| invalid("file_reference_details_invalid"))?,
        None => Details {
            workspace_path: None,
            preview: None,
        },
    };
    let reference = grida_agent_master::file_reference::FileReference {
        name: link.name.clone(),
        path,
        workspace_path: details.workspace_path,
        mime_type: link.mime_type.clone(),
        size: match link.size {
            Some(size) => {
                Some(u64::try_from(size).map_err(|_| invalid("file_reference_size_invalid"))?)
            }
            None => None,
        },
        preview: details.preview,
    };
    reference.validate().map_err(invalid)?;
    Ok(reference)
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcResponse)]
#[serde(rename_all = "camelCase")]
struct SubmitResponse {
    session_id: SessionId,
    input_id: ChangeId,
    input_position: u64,
    disposition: SubmissionDisposition,
    turn_id: Option<TurnId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    replacement_input_id: Option<ChangeId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    outcome: Option<lifecycle::Outcome>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum SubmissionDisposition {
    Queued,
    Claimed,
    Completed,
    Superseded,
    Withdrawn,
    CheckedOut,
    Transferred,
}

impl From<DurableSubmission> for SubmitResponse {
    fn from(submission: DurableSubmission) -> Self {
        let (disposition, turn_id, replacement_input_id) = match submission.disposition {
            InputDisposition::Queued => (SubmissionDisposition::Queued, None, None),
            InputDisposition::Claimed { turn } => {
                (SubmissionDisposition::Claimed, Some(turn), None)
            }
            InputDisposition::Completed { turn } => {
                (SubmissionDisposition::Completed, Some(turn), None)
            }
            InputDisposition::Superseded { replacement } => {
                (SubmissionDisposition::Superseded, None, Some(replacement))
            }
            InputDisposition::Withdrawn
            | InputDisposition::CheckedOut { .. }
            | InputDisposition::Transferred { .. } => {
                (SubmissionDisposition::Withdrawn, None, None)
            }
        };
        Self {
            session_id: submission.session,
            input_id: submission.input,
            input_position: submission.position,
            disposition,
            turn_id,
            replacement_input_id,
            outcome: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[request(method = "_co.grida/session/snapshot", response = SnapshotResponse)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Snapshot {
    session_id: SessionId,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcResponse)]
#[serde(rename_all = "camelCase")]
struct SnapshotResponse {
    session_id: SessionId,
    session_revision: SessionRevision,
    queued_inputs: usize,
    queue: Vec<QueuedInput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    queue_checkout: Option<queue_actions::OpenCheckout>,
    #[serde(skip_serializing_if = "Option::is_none")]
    steer_target: Option<SteerTarget>,
    admission_paused: bool,
    #[serde(default)]
    idle_queue_resume_available: bool,
    current: Option<TurnSummary>,
    latest: Option<TurnSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    retry_not_before_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_retry: Option<super::live::ProviderRetry>,
    /// Present on a temporary side chat.
    #[serde(skip_serializing_if = "Option::is_none")]
    side: Option<crate::host::side_chats::SideSnapshot>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SteerTarget {
    turn_id: TurnId,
    images: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueuedInput {
    input_id: ChangeId,
    input_position: u64,
    settings: InputSettings,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    checkoutable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    steerable: Option<bool>,
}

// Bound the extra display text in a snapshot independently of the queue length.
const QUEUE_PREVIEW_ROWS: usize = 8;
const QUEUE_PREVIEW_BYTES: usize = 2048;

fn queued_input(
    view: &InputView,
    include_preview: bool,
    actions: Option<&crate::host::queue_actions::QueueActions>,
) -> Result<QueuedInput> {
    let (settings, parts) = InputSettings::with_parts(&view.input).map_err(host_error)?;
    let preview = if include_preview {
        parts.into_iter().find_map(|part| match part {
            PromptPart::Text { text } if !text.trim().is_empty() => {
                if text.len() > QUEUE_PREVIEW_BYTES {
                    let end = text.floor_char_boundary(QUEUE_PREVIEW_BYTES - '…'.len_utf8());
                    Some(format!("{}…", &text[..end]))
                } else {
                    Some(text)
                }
            }
            _ => None,
        })
    } else {
        None
    };
    Ok(QueuedInput {
        input_id: view.input.id.clone(),
        input_position: view.position,
        settings,
        preview,
        checkoutable: actions.map(|actions| actions.checkoutable(&view.input)),
        steerable: actions.map(|actions| actions.steerable(&view.input)),
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnSummary {
    turn_id: TurnId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    model_id: Option<ModelId>,
    epoch: u64,
    journal_position: JournalPosition,
    history_position: HistoryPosition,
    control_revision: ControlRevision,
    paused: bool,
    cancelled: bool,
    disposition: TurnDisposition,
    #[serde(default)]
    input_needed: bool,
    status: Option<OutcomeStatus>,
}

impl From<TurnView> for TurnSummary {
    fn from(turn: TurnView) -> Self {
        Self {
            turn_id: turn.binding.turn,
            model_id: None,
            epoch: turn.binding.epoch,
            journal_position: turn.position,
            history_position: turn.history_position,
            control_revision: turn.controls.revision,
            paused: turn.controls.paused,
            cancelled: turn.controls.cancelled,
            disposition: turn.disposition,
            input_needed: !turn.controls.cancelled
                && crate::host::needs_user_input(
                    &turn.pending_request_schemas,
                    Some(turn.disposition),
                ),
            status: turn.outcome.map(|outcome| outcome.status),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[request(method = "_co.grida/session/stop", response = TurnControlResponse)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Stop {
    session_id: SessionId,
    turn_id: TurnId,
    request_id: ChangeId,
    expected_session_revision: SessionRevision,
    expected_control_revision: ControlRevision,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcResponse)]
#[serde(rename_all = "camelCase")]
struct TurnControlResponse {
    session_id: SessionId,
    turn_id: TurnId,
    request_id: ChangeId,
    session_revision: SessionRevision,
    journal_position: JournalPosition,
}

fn turn_receipt(receipt: ControlReceipt, turn_id: TurnId) -> Result<TurnControlResponse> {
    let turn = receipt
        .turn
        .ok_or_else(|| unavailable("turn_control_receipt_missing"))?;
    Ok(TurnControlResponse {
        session_id: receipt.session,
        turn_id,
        request_id: receipt.request,
        session_revision: receipt.revision,
        journal_position: turn.record().position,
    })
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[request(method = "_co.grida/config/inspect", response = Value)]
#[serde(deny_unknown_fields)]
struct ConfigInspect {}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[request(method = "_co.grida/config/reload", response = Value)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfigReload {
    expected_revision: Option<Fingerprint>,
}

pub(super) fn handlers(
    host: Arc<Host>,
    sessions: Arc<Mutex<ConnectionSessions>>,
    reviewer: bool,
    side_chats: Option<Arc<crate::host::side_chats::SideChats>>,
) -> impl HandleDispatchFrom<Client> {
    let submit_host = host.clone();
    let submit_sessions = sessions.clone();
    let snapshot_host = host.clone();
    let snapshot_sessions = sessions.clone();
    let stop_host = host.clone();
    let stop_sessions = sessions.clone();
    let inspect_host = host.clone();
    let inspect_sessions = sessions.clone();
    let image_intake = reviewer && host.accepts_images();
    let embedded_context = reviewer && host.accepts_files();

    let routes = RequestRoutes::default();
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let routes = {
        use crate::fx_command::{
            AUTHORED_IMAGE_TURN, AuthoredImageTurnReply, CheckAuthoredImageTurn,
        };
        let host = host.clone();
        let sessions = sessions.clone();
        routes.on_supervised_request(
            async move |request: CheckAuthoredImageTurn, responder, _| {
                if let Err(error) =
                    require(&sessions, AUTHORED_IMAGE_TURN, Some(&request.session_id))
                {
                    return responder.respond_with_error(error);
                }
                let current = host.check_authored_image_turn(&request).await;
                responder.respond(AuthoredImageTurnReply { current })
            },
            on_receive_request!(),
        )
    };
    let edit_host = host.clone();
    let edit_sessions = sessions.clone();
    use crate::host::image_generation::edit;
    routes
        .on_supervised_request(
            async move |request: edit::Check, responder, _| {
                if let Err(error) =
                    require(&edit_sessions, edit::CAPABILITY, Some(request.session_id()))
                {
                    return responder.respond_with_error(error);
                }
                responder.respond(edit_host.check_image_edit(request).await)
            },
            on_receive_request!(),
        )
        .extend(lifecycle::handlers(
            host.clone(),
            sessions.clone(),
            image_intake,
            embedded_context,
        ))
        .extend(questions::handlers(host.clone(), sessions.clone()))
        .extend(queue_actions::handlers(host.clone(), sessions.clone()))
        .extend(chats::handlers(host.clone(), sessions.clone()))
        .extend(saved_chats::handlers(
            host.clone(),
            sessions.clone(),
            side_chats.clone(),
        ))
        .extend(approvals::handlers(
            host.clone(),
            sessions.clone(),
            reviewer,
        ))
        .extend(history::handlers(host.clone(), sessions.clone()))
        .extend(hooks::handlers(host.clone(), sessions.clone()))
        .extend(model_change::handlers(host.clone(), sessions.clone()))
        .extend(selection::handlers(host.clone(), sessions.clone()))
        .extend(permission_mode::handlers(host.clone(), sessions.clone()))
        .extend(library::handlers(host.clone(), sessions.clone()))
        .extend(compaction::handlers(host.clone(), sessions.clone()))
        .extend(catalog::handlers(host.clone(), sessions.clone()))
        .extend(deletion::handlers(
            host.clone(),
            sessions.clone(),
            side_chats.clone(),
        ))
        .extend(skills::handlers(host.clone(), sessions.clone()))
        .extend(summaries::handlers(host.clone(), sessions.clone()))
        .extend(prediction::handlers(host.clone(), sessions.clone()))
        .extend(input_images::handlers(host.clone(), sessions.clone()))
        .extend(tool_images::handlers(host.clone(), sessions.clone()))
        .extend(gateway_billing::handlers(host.clone(), sessions.clone()))
        .extend(goals::handlers(
            host.clone(),
            sessions.clone(),
            image_intake,
        ))
        .extend(subagents::handlers(host.clone(), sessions.clone()))
        .extend(subagent_activity::handlers(host.clone(), sessions.clone()))
        .extend(wakeups::handlers(host.clone(), sessions.clone()))
        .extend(processes::handlers(host.clone(), sessions.clone()))
        .extend(side_chats::handlers(
            host.clone(),
            sessions.clone(),
            side_chats,
        ))
        .on_supervised_request(
            async move |request: Submit, responder, _| {
                let result = async {
                    require(&submit_sessions, SUBMIT, Some(&request.session_id))?;
                    if request.allow_wakeups && !wakeups::available(&submit_sessions) {
                        return Err(unavailable("wakeup_capability_required"));
                    }
                    if request.allow_library_selection && !library::available(&submit_sessions) {
                        return Err(unavailable("library_selection_capability_required"));
                    }
                    editor_binding(
                        &submit_sessions,
                        request.editor_endpoint_id.as_ref(),
                        request.editor_presentation,
                        request.editor_browser_tools,
                        request.editor_svg_target_id.as_ref(),
                        request.editor_tool_context_id.as_ref(),
                        request.allow_wakeups,
                    )?;
                    let mut parts = identified_prompt(
                        request.prompt,
                        image_intake || submit_host.has_routes(),
                        embedded_context,
                        request.selected_file,
                        request.selected_image,
                        &submit_sessions,
                        request.allow_wakeups || request.editor_endpoint_id.is_some(),
                    )?;
                    if let Some(items) = request.attachments {
                        attachments::append(
                            &mut parts,
                            items,
                            &submit_sessions,
                            &request.session_id,
                            request.allow_wakeups || request.editor_endpoint_id.is_some(),
                        )?;
                    }
                    append_editor_context(&mut parts, request.editor_context, &submit_sessions)?;
                    append_message_context(&mut parts, request.message_context, &submit_sessions)?;
                    let (questions, question_batches) =
                        questions::support(&submit_sessions, request.meta.as_ref())?;
                    let accepted = submit_host
                        .submit_prompt_with_context(
                            PromptRequest {
                                id: request.input_id,
                                session: request.session_id,
                                parts,
                                questions,
                                question_batches,
                                operating_regime: operating_regime(
                                    &submit_sessions,
                                    request.operating_regime,
                                )?,
                                effort: effort(&submit_sessions, request.effort)?,
                                reasoning: request.reasoning,
                            },
                            SubmissionContext {
                                web_search: selection::web_search(
                                    request.meta.as_ref(),
                                    &submit_sessions,
                                )?,
                                initial_title: initial_title(
                                    &submit_sessions,
                                    request.initial_title,
                                )?,
                                selection_revision: selection::revision(
                                    request.meta.as_ref(),
                                    &submit_sessions,
                                )?,
                                allow_wakeups: request.allow_wakeups,
                                allow_library_selection: request.allow_library_selection,
                                library_references: library::references(&submit_sessions),
                                editor_endpoint: request.editor_endpoint_id,
                                editor_presentation: request.editor_presentation,
                                editor_browser_tools: request.editor_browser_tools,
                                editor_svg_target: request.editor_svg_target_id,
                                editor_tool_context_id: request.editor_tool_context_id,
                            },
                        )
                        .await
                        .map_err(host_error)?;
                    Ok(SubmitResponse::from(accepted))
                }
                .await;
                responder.respond_with_result(result)
            },
            on_receive_request!(),
        )
        .on_receive_request(
            async move |request: Snapshot, responder, _| {
                let result = async {
                    require(&snapshot_sessions, SNAPSHOT, Some(&request.session_id))?;
                    let (
                        snapshot,
                        retry_not_before_ms,
                        provider_retry,
                        idle_queue_resume_available,
                    ) = snapshot_host
                        .inspect_snapshot(request.session_id)
                        .await
                        .map_err(host_error)?;
                    let side = snapshot_host
                        .side_snapshot(&snapshot)
                        .await
                        .map_err(host_error)?;
                    let queue_actions = require(
                        &snapshot_sessions,
                        queue_actions::CAPABILITY,
                        Some(&snapshot.session),
                    )
                    .is_ok();
                    let follow_up = require(
                        &snapshot_sessions,
                        lifecycle::FOLLOW_UP,
                        Some(&snapshot.session),
                    )
                    .is_ok();
                    let actions = if queue_actions || follow_up {
                        Some(
                            snapshot_host
                                .queue_actions(&snapshot)
                                .await
                                .map_err(host_error)?,
                        )
                    } else {
                        None
                    };
                    let queue_checkout = queue_actions
                        .then(|| {
                            snapshot
                                .checkout
                                .as_ref()
                                .and_then(queue_actions::OpenCheckout::project)
                        })
                        .flatten();
                    let steer_target = actions
                        .as_ref()
                        .filter(|_| follow_up)
                        .and_then(|actions| actions.target_images())
                        .zip(snapshot.current.as_ref())
                        .map(|(images, turn)| SteerTarget {
                            turn_id: turn.binding.turn.clone(),
                            images,
                        });
                    let mut current = snapshot.current.map(TurnSummary::from);
                    if let Some(turn) = &mut current {
                        turn.model_id = snapshot_host
                            .captured_turn_model(&snapshot.session, &turn.turn_id)
                            .await
                            .map_err(host_error)?;
                    }
                    let mut latest = snapshot.latest.map(TurnSummary::from);
                    if let Some(turn) = &mut latest {
                        turn.model_id = match current
                            .as_ref()
                            .filter(|active| active.turn_id == turn.turn_id)
                        {
                            Some(active) => active.model_id.clone(),
                            None => snapshot_host
                                .captured_turn_model(&snapshot.session, &turn.turn_id)
                                .await
                                .map_err(host_error)?,
                        };
                    }
                    let previews = require(
                        &snapshot_sessions,
                        input_images::QUEUED,
                        Some(&snapshot.session),
                    )
                    .is_ok();
                    Ok(SnapshotResponse {
                        side,
                        session_id: snapshot.session,
                        session_revision: snapshot.revision,
                        queued_inputs: snapshot.queued.len(),
                        queue: snapshot
                            .queued
                            .iter()
                            .enumerate()
                            .map(|(index, view)| {
                                queued_input(
                                    view,
                                    previews && index < QUEUE_PREVIEW_ROWS,
                                    actions.as_ref().filter(|_| queue_actions),
                                )
                            })
                            .collect::<Result<_>>()?,
                        queue_checkout,
                        steer_target,
                        admission_paused: snapshot.admission_paused,
                        idle_queue_resume_available,
                        current,
                        latest,
                        retry_not_before_ms,
                        provider_retry: provider_retry.map(super::live::ProviderRetry::from),
                    })
                }
                .await;
                responder.respond_with_result(result)
            },
            on_receive_request!(),
        )
        .on_receive_request(
            async move |request: Stop, responder, _| {
                let result = async {
                    require(&stop_sessions, STOP, Some(&request.session_id))?;
                    let receipt = stop_host
                        .stop(
                            request.session_id,
                            request.turn_id.clone(),
                            request.request_id,
                            request.expected_session_revision,
                            request.expected_control_revision,
                        )
                        .await
                        .map_err(host_error)?;
                    turn_receipt(receipt, request.turn_id)
                }
                .await;
                responder.respond_with_result(result)
            },
            on_receive_request!(),
        )
        .on_receive_request(
            async move |_: ConfigInspect, responder, _| {
                let result = async {
                    require(&inspect_sessions, CONFIG_INSPECT, None)?;
                    encode_config(inspect_host.configuration_inspect().await)
                }
                .await;
                responder.respond_with_result(result)
            },
            on_receive_request!(),
        )
        .on_receive_request(
            async move |request: ConfigReload, responder, _| {
                let result = async {
                    require(&sessions, CONFIG_RELOAD, None)?;
                    encode_config(host.configuration_reload(request.expected_revision).await)
                }
                .await;
                responder.respond_with_result(result)
            },
            on_receive_request!(),
        )
}

/// The editor surface a submitted or queued request names, with the
/// capabilities each part needs.
fn editor_binding(
    sessions: &Mutex<ConnectionSessions>,
    endpoint: Option<&BindingId>,
    presentation: bool,
    browser: bool,
    svg_target: Option<&BindingId>,
    tool_context: Option<&BindingId>,
    allow_wakeups: bool,
) -> Result<()> {
    if let Some(endpoint) = endpoint {
        require(sessions, crate::editor_surfaces::CAPABILITY, None)?;
        if uuid::Uuid::parse_str(endpoint.as_str()).is_err() {
            return Err(Error::invalid_params());
        }
    }
    if presentation {
        require(sessions, crate::editor_surfaces::OPEN_CAPABILITY, None)?;
        if endpoint.is_none() {
            return Err(Error::invalid_params());
        }
    }
    if browser {
        require(sessions, crate::browser_tools::CAPABILITY, None)?;
        if endpoint.is_none() {
            return Err(Error::invalid_params());
        }
    }
    if let Some(target) = svg_target {
        require(sessions, crate::editor_surfaces::SVG_TEXT_CAPABILITY, None)?;
        if endpoint.is_none() || allow_wakeups || uuid::Uuid::parse_str(target.as_str()).is_err() {
            return Err(Error::invalid_params());
        }
    }
    if let Some(context) = tool_context {
        require(
            sessions,
            crate::editor_surfaces::mcp::TOOL_CONTEXT_CAPABILITY,
            None,
        )?;
        if endpoint.is_none() || allow_wakeups || uuid::Uuid::parse_str(context.as_str()).is_err() {
            return Err(Error::invalid_params());
        }
    }
    Ok(())
}

fn require(
    sessions: &Mutex<ConnectionSessions>,
    capability: &'static str,
    session: Option<&SessionId>,
) -> Result<()> {
    let sessions = sessions.lock().unwrap();
    if !sessions.negotiated.contains(capability) {
        return Err(Error::method_not_found());
    }
    if let Some(id) = session {
        sessions.ensure_attached(id)?;
    }
    Ok(())
}

fn encode_config(value: agent_kit_core::Result<impl Serialize>) -> Result<Value> {
    serde_json::to_value(value.map_err(host_error)?)
        .map_err(|_| unavailable("configuration_projection_failed"))
}
