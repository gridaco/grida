//! GRIDA-SEC-004 — paid image generation stays with the captured Desktop owner.

use super::{
    Execution, Host, PromptPart, StoredPrompt, host_tools::HostTools, problem,
    questions::QuestionAccess, retained_inputs::RetainedInputs,
};
use crate::scratch::AssetRef;
use crate::tool_host::{
    CapabilityCall, CapabilityDefinition, CapabilityEffect, CapabilityExecutor, CapabilityReply,
    ToolHost,
};
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::{Client, JsonRpcRequest, JsonRpcResponse};
use agent_kit_core::authority::GrantSelection;
use agent_kit_core::inference::InputFormat;
use agent_kit_core::messages::{OutcomeStatus, ResultContent};
use agent_kit_core::tools::{InventorySnapshot, RecoveryKind, ToolDefinition, ToolOutcome};
use agent_kit_core::turn::{
    OperationInput, OperationOutcome, OperationState, TurnBinding, TurnState,
};
use agent_kit_core::{
    BindingId, BoxFuture, CancellationToken, ErrorKind, OperationId, Result, SessionId, ToolId,
    TurnId,
};
use agent_kit_runtime::TurnOperations;
use agent_kit_store_sqlite::SqliteStore;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use uuid::Uuid;

pub(crate) mod edit;
mod hosted;
mod placement;
mod reference_command;
mod workspace_reference;
pub(crate) use placement::CAPABILITY as PLACE_CAPABILITY;
pub(crate) use reference_command::{ReferenceWorkflow, has_fx_input, is_reference_command_input};
pub(crate) use workspace_reference::CAPABILITY as WORKSPACE_CAPABILITY;
pub(super) use workspace_reference::unavailable as workspace_reference_unavailable;

pub(crate) const CAPABILITY: &str = "co.grida/media/generate-image";
pub(crate) const ROUTE_CAPABILITY: &str = "co.grida/media/image-route";
pub(crate) const HOSTED_CALLS_CAPABILITY: &str = "co.grida/media/hosted-calls";
pub(crate) const REFERENCE_CAPABILITY: &str = "co.grida/media/image-reference";
pub(crate) const ATTACHMENT_CAPABILITY: &str = "co.grida/media/attachment-reference";
pub(super) const PRINCIPAL: &str = "desktop-image-generation";
const MAX_PROMPT_BYTES: usize = 8 * 1024;
const MAX_MEDIA_BYTES: u64 = 64 * 1024 * 1024;
const MAX_OUTPUT_PATH_BYTES: usize = 4096;
const CHAT_OUTPUT_RESULT_BYTES: usize = MAX_OUTPUT_PATH_BYTES * 6 + 4096;
use hosted::VIDEO_TOOL;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(untagged)]
pub(super) enum Capture {
    Binding(BindingId),
    Hosted(HostedCapture),
}

impl Capture {
    pub(super) fn supports_reference_command(&self) -> bool {
        matches!(self, Self::Hosted(media) if media.command_host && (media.reference_workflow || media.edit))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct HostedCapture {
    binding: BindingId,
    references: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    image: Option<bool>,
    video: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    edit: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    reference_workflow: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    command_host: bool,
}

pub(super) fn attached_image<'a>(
    parts: &'a [PromptPart],
    owner: &SessionId,
) -> Option<&'a AssetRef> {
    let mut attachments = parts.iter().filter_map(|part| match part {
        PromptPart::RetainedImage { asset } => Some(asset),
        // Preserve the existing small, exact PNG transfer contract. Raster
        // perception does not authorize a resized derivative or a new source
        // format to be transferred as an image-generation reference.
        PromptPart::PreparedImage { image }
            if image.mime_type == "image/png"
                && image.original.size() <= super::images::MAX_IMAGE_BYTES as u64
                && image.original.digest() == image.prepared.digest()
                && !image.preparation.first_frame =>
        {
            Some(&image.prepared)
        }
        _ => None,
    });
    let asset = attachments.next()?;
    (attachments.next().is_none()
        && asset.owner() == owner
        && asset.id().as_str().starts_with("input/")
        && asset.name() == super::images::NAME
        && asset.version() == 1
        && (1..=super::images::MAX_IMAGE_BYTES as u64).contains(&asset.size()))
    .then_some(asset)
}

#[derive(PartialEq, Eq)]
enum GenerationReceipt {
    Retained,
    Placeable,
}

fn generation_operation(operation: &OperationState) -> Option<GenerationReceipt> {
    let OperationInput::Tool(invocation) = &operation.record.input else {
        return None;
    };
    if operation.attempts.is_empty() {
        return None;
    }
    reference_command::operation(invocation, &operation.record.grants)
}

pub(super) fn summary_note(state: &TurnState) -> Option<&'static str> {
    let mut retained = false;
    let mut unretained = false;
    for operation in state.operations().values() {
        if generation_operation(operation).is_none() {
            continue;
        }
        let outcomes = operation.outcome().into_iter().chain(
            operation
                .attempts
                .iter()
                .flat_map(|attempt| &attempt.prior_outcomes),
        );
        for outcome in outcomes {
            let OperationOutcome::Tool(outcome) = outcome else {
                continue;
            };
            let status = outcome
                .structured
                .as_ref()
                .and_then(|details| details.get("status"))
                .and_then(Value::as_str);
            match (outcome.status, status) {
                (OutcomeStatus::Succeeded, Some("retained")) => retained = true,
                (OutcomeStatus::Uncertain, Some("generated_unretained")) => unretained = true,
                _ => {}
            }
        }
    }
    match (retained, unretained) {
        (true, true) => Some(
            "Desktop saved a generated image with this chat. The provider also generated an image that Desktop could not retain.",
        ),
        (true, false) => Some("Desktop saved a generated image with this chat."),
        (false, true) => {
            Some("The provider generated an image, but Desktop could not retain a usable copy.")
        }
        (false, false) => None,
    }
}

pub(super) async fn reconcile(
    operations: &TurnOperations,
    tools: &InventorySnapshot,
) -> Result<()> {
    let view = operations.view();
    if !view.state.controls().admits_work() {
        return Ok(());
    }
    for operation in view.state.operations().values() {
        let OperationInput::Tool(invocation) = &operation.record.input else {
            continue;
        };
        let video = operation.record.grants.authority.principal.as_str() == PRINCIPAL
            && invocation.definition().id.as_str() == VIDEO_TOOL;
        if (!video && reference_command::operation(invocation, &operation.record.grants).is_none())
            || invocation.definition().recovery != RecoveryKind::Reconcile
            || !(operation.is_running() || operation.is_uncertain())
            || tools.restore(invocation.clone()).is_err()
        {
            continue;
        }
        if let Err(error) = operations
            .reconcile_tool(operation.record.id.clone(), tools.clone())
            .await
        {
            if !operations.view().state.controls().admits_work() {
                return Ok(());
            }
            return Err(error);
        }
    }
    Ok(())
}

#[derive(Clone)]
pub(crate) struct DesktopImageGeneration {
    binding: BindingId,
    connection: ImageConnection,
    references: bool,
    hosted: Option<HostedMedia>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct HostedMedia {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    image: Option<bool>,
    video: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    edit: bool,
    #[serde(
        default,
        skip_serializing_if = "std::ops::Not::not",
        rename = "referenceWorkflow"
    )]
    reference_workflow: bool,
    #[serde(skip)]
    command_host: bool,
}

#[derive(Clone, Default)]
pub(crate) struct ImageConnection(Arc<Mutex<Option<DesktopConnection>>>, edit::Witnesses);

pub(crate) struct DesktopConnection {
    pub(crate) client: ConnectionTo<Client>,
    pub(crate) references: bool,
    pub(crate) placement: bool,
    pub(crate) attachment_references: bool,
    pub(crate) workspace_references: bool,
    pub(crate) hosted_calls: bool,
    pub(crate) command_host: bool,
    pub(crate) authored_image_turn: bool,
    pub(crate) image_edit: bool,
    pub(crate) image_edit_recovery: bool,
}

/// This authority lives only with an admitted foreground turn. A shell can
/// outlive its turn, so Main rechecks the exact command before spending.
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) struct AuthoredImageTurn {
    pub(crate) image_binding: BindingId,
    pub(crate) operations: agent_kit_runtime::WeakTurnOperations,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
impl AuthoredImageTurn {
    pub(crate) fn admits(
        &self,
        operation: &OperationId,
        tool_call: &agent_kit_core::ToolCallId,
    ) -> bool {
        let Some(operations) = self.operations.upgrade() else {
            return false;
        };
        Self::admits_state(&operations.view().state, operation, tool_call)
    }

    pub(super) fn admits_state(
        state: &TurnState,
        operation: &OperationId,
        tool_call: &agent_kit_core::ToolCallId,
    ) -> bool {
        state.binding().epoch == 1
            && state.controls().admits_work()
            && !state.is_suspended()
            && state.outcome().is_none()
            && state.operations().get(operation).is_some_and(|op| {
                !op.attempts.is_empty()
                    && op.record.source_call.as_ref() == Some(tool_call)
                    && matches!(&op.record.input, OperationInput::Tool(invocation)
                        if invocation.definition().id.as_str() == crate::processes::EXEC_COMMAND)
            })
            && super::queue_actions::direct_request(state, operation, true).is_some_and(|input| {
                input.content.iter().any(|part| {
                    matches!(part, agent_kit_core::messages::Content::Text(text) if !text.trim().is_empty())
                })
            })
    }
}

pub(super) struct Prepared {
    pub(super) use_command: bool,
    pub(super) use_reference_command: bool,
    owner: DesktopImageGeneration,
    references: bool,
    placement: bool,
    attachment: Option<AssetRef>,
    workspace_reference: bool,
    output_directory: Option<PathBuf>,
}

impl Prepared {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub(super) fn command_host(
        &self,
        turn: &TurnBinding,
    ) -> Result<Option<(crate::fx_command::CommandHost, Option<&'static str>, bool)>> {
        let Some(media) = self
            .owner
            .hosted_media()
            .filter(|media| media.command_host && self.output_directory.is_some())
        else {
            return Ok(None);
        };
        let requests = match (media.image != Some(false), media.video) {
            (true, true) => Some("an image or video"),
            (true, false) => Some("an image"),
            (false, true) => Some("a video"),
            (false, false) if media.edit => None,
            (false, false) => return Ok(None),
        };
        let connection = self.owner.connection.0.lock().unwrap();
        let desktop = connection
            .as_ref()
            .ok_or_else(|| problem(ErrorKind::Unavailable, "fx_command_host_unavailable"))?;
        // The saved flag is part of the turn's binding. A reconnect can still
        // recover hosted calls while no longer offering the command broker.
        if !desktop.command_host {
            return Ok(None);
        }
        Ok(Some((
            crate::fx_command::CommandHost::new(
                desktop.client.clone(),
                self.owner.binding.clone(),
                turn.session.clone(),
                turn.turn.clone(),
            ),
            requests,
            desktop.authored_image_turn,
        )))
    }

    pub(super) fn has_attachment(&self) -> bool {
        self.attachment.is_some()
    }

    pub(super) fn workspace_reference(&self) -> bool {
        self.workspace_reference
    }

    pub(super) fn select_reference_command(&mut self) {
        self.use_reference_command &= self.use_command;
    }

    pub(super) fn bind(
        self,
        host: &Host,
        execution: &Execution,
        turn: &TurnBinding,
        workspace_capture: Option<&GrantSelection>,
        library_scope: Option<super::library::Scope>,
    ) -> Result<(Arc<HostTools>, Option<Arc<ReferenceWorkflow>>)> {
        let dispatch = self.dispatch(host, turn);
        let store = host.store.clone();
        let workflow = if self.use_reference_command {
            let storage = || execution.retained_inputs.clone();
            let library = if self.references {
                Some(ReferenceScope {
                    store: store.clone(),
                    turn: turn.clone(),
                    storage: storage().ok_or_else(reference_unavailable)?,
                    access: execution.questions.clone(),
                    library_scope,
                })
            } else {
                None
            };
            let attachment = self
                .attachment
                .map(|asset| {
                    if asset.owner() != &turn.session {
                        return Err(attachment_unavailable());
                    }
                    Ok(AttachmentScope {
                        asset,
                        storage: storage().ok_or_else(attachment_unavailable)?,
                    })
                })
                .transpose()?;
            let workspace = if self.workspace_reference {
                Some(workspace_reference::Scope::new(
                    store.clone(),
                    turn.clone(),
                    storage().ok_or_else(workspace_reference_unavailable)?,
                    workspace_capture
                        .cloned()
                        .ok_or_else(workspace_reference_unavailable)?,
                ))
            } else {
                None
            };
            ReferenceWorkflow::new(
                dispatch.clone(),
                Sources {
                    library,
                    attachment,
                    workspace,
                },
            )?
        } else {
            None
        };
        let tool = self
            .owner
            .tool_host(turn, self.placement.then_some(store), dispatch)?;
        Ok((
            Arc::new(HostTools::image_generation(tool, self.owner.binding)?),
            workflow,
        ))
    }

    fn dispatch(&self, host: &Host, turn: &TurnBinding) -> DispatchImage {
        let hosted = self.owner.hosted_media().is_some() && self.output_directory.is_some();
        DispatchImage {
            use_command: self.use_command || self.use_reference_command,
            use_reference_command: self.use_reference_command,
            session: turn.session.clone(),
            owner: self.owner.clone(),
            placement_turn: self.placement.then(|| turn.turn.clone()),
            output_directory: self.output_directory.clone(),
            hosted: hosted.then(|| HostedTurn {
                host: host.clone(),
                turn: turn.turn.clone(),
            }),
        }
    }
}

impl StoredPrompt {
    pub(super) fn clear_image_generation(&mut self) {
        self.desktop_image_generation = None;
        self.chat_image_output = false;
        self.allow_image_reference = false;
        self.allow_attachment_reference = false;
        self.allow_workspace_reference = false;
        self.fx_reference_command = false;
        self.allow_image_placement = false;
    }
}

impl Host {
    pub(super) fn generated_output_directory(&self, session: &SessionId) -> Option<PathBuf> {
        self.permissions
            .as_ref()?
            .generated_output_directory(session)
    }

    pub(super) fn command_readable_generated_output_directory(
        &self,
        session: &SessionId,
    ) -> Option<PathBuf> {
        self.permissions
            .as_ref()
            .filter(|profile| profile.supports_generated_output_paths())?
            .generated_output_directory(session)
    }

    pub(super) fn image_owner(&self, capture: &Capture) -> Option<&DesktopImageGeneration> {
        self.active_image_generation
            .as_ref()
            .filter(|owner| owner.capture().as_ref() == Some(capture))
    }

    pub(super) async fn for_fresh_image(
        mut self,
        request: &super::PromptRequest,
        allow_wakeups: bool,
        authored: bool,
    ) -> Self {
        self.active_image_generation = None;
        if !self.inference_only
            && !allow_wakeups
            && request
                .operating_regime
                .unwrap_or(self.operating_regime)
                .is_act()
            && let Some(connection) = self.image_connection()
        {
            let authored = authored
                && request.parts.iter().any(
                    |part| matches!(part, PromptPart::Text { text } if !text.trim().is_empty()),
                );
            self.active_image_generation =
                connection.resolve(&request.session, None, authored).await;
        }
        self
    }

    pub(super) async fn load_retained_image(
        &mut self,
        session: &SessionId,
        input: &agent_kit_sessions::Submission,
    ) -> Result<()> {
        self.active_image_generation = None;
        if super::is_stored_input(&input.payload)
            && let Some(connection) = self.image_connection()
        {
            #[derive(Deserialize)]
            struct InputCapture {
                desktop_image_generation: Option<Capture>,
            }
            if let Some(capture) =
                super::decode_input::<InputCapture>(input)?.desktop_image_generation
            {
                self.active_image_generation = match capture {
                    Capture::Hosted(capture) => connection.restore(capture),
                    Capture::Binding(binding) => {
                        connection.resolve(session, Some(&binding), false).await
                    }
                };
            }
        }
        Ok(())
    }

    fn permits_workspace_image_reference(&self) -> bool {
        self.accepts_files()
            && self
                .permissions
                .as_ref()
                .is_some_and(|profile| profile.supports_workspace_image_reference())
    }
}

impl ImageConnection {
    pub(crate) fn attach(&self, connection: DesktopConnection) {
        *self.0.lock().unwrap() = Some(connection);
    }

    pub(crate) fn detach(&self) {
        self.0.lock().unwrap().take();
        self.1.clear();
    }

    async fn resolve(
        &self,
        session: &SessionId,
        binding: Option<&BindingId>,
        authored: bool,
    ) -> Option<DesktopImageGeneration> {
        let (client, hosted_calls, command_host, authored_image_turn, image_edit) = {
            let guard = self.0.lock().unwrap();
            let connection = guard.as_ref()?;
            (
                connection.client.clone(),
                connection.hosted_calls,
                connection.command_host,
                connection.authored_image_turn,
                connection.image_edit,
            )
        };
        let reply = tokio::time::timeout(
            Duration::from_secs(15),
            client
                .send_request(ResolveImageRoute {
                    session_id: session.clone(),
                    binding: binding.cloned(),
                    authored: authored && authored_image_turn && binding.is_none(),
                })
                .block_task(),
        )
        .await
        .ok()?
        .ok()?
        .0?;
        if !valid_binding(reply.binding.as_str())
            || binding.is_some_and(|binding| *binding != reply.binding)
            || reply.media.is_some_and(|media| {
                media.image == Some(false)
                    && (!hosted_calls
                        || binding.is_some()
                        || (!media.video && !(media.edit && image_edit))
                        || (reply.references && !(media.edit && image_edit)))
            })
        {
            return None;
        }
        Some(DesktopImageGeneration {
            binding: reply.binding,
            connection: self.clone(),
            references: reply.references,
            hosted: reply
                .media
                .filter(|_| hosted_calls && binding.is_none())
                .map(|mut media| {
                    media.command_host = command_host;
                    media.edit &= image_edit;
                    media.reference_workflow &= image_edit;
                    media
                }),
        })
    }

    fn restore(&self, capture: HostedCapture) -> Option<DesktopImageGeneration> {
        let live = self.0.lock().unwrap();
        let connection = live.as_ref()?;
        if !valid_binding(capture.binding.as_str()) || !connection.hosted_calls {
            return None;
        }
        Some(DesktopImageGeneration {
            binding: capture.binding,
            connection: self.clone(),
            references: capture.references,
            hosted: Some(HostedMedia {
                image: capture.image,
                video: capture.video,
                command_host: capture.command_host,
                // Preserve the original tool definition for receipt recovery
                // even after the server stops offering new edits.
                edit: capture.edit,
                reference_workflow: capture.reference_workflow,
            }),
        })
    }
}

fn valid_binding(binding: &str) -> bool {
    binding.len() == 64
        && binding
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

impl DesktopImageGeneration {
    pub(super) fn supports_attachment(&self, host: &Host) -> bool {
        self.references && host.accepts_images()
    }

    pub(super) fn supports_workspace(&self, host: &Host) -> bool {
        self.supports_attachment(host) && host.permits_workspace_image_reference()
    }

    pub(super) fn capture(&self) -> Option<Capture> {
        self.connection.0.lock().unwrap().as_ref()?;
        Some(match self.hosted {
            Some(media) => Capture::Hosted(HostedCapture {
                binding: self.binding.clone(),
                references: self.references,
                image: media.image,
                video: media.video,
                command_host: media.command_host,
                edit: media.edit,
                reference_workflow: media.reference_workflow,
            }),
            None => Capture::Binding(self.binding.clone()),
        })
    }

    fn hosted_media(&self) -> Option<HostedMedia> {
        self.hosted
    }

    pub(super) fn references(&self) -> bool {
        self.references
            && self
                .connection
                .0
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|connection| connection.references)
    }

    pub(super) fn placement(&self) -> bool {
        self.connection
            .0
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|connection| connection.placement)
    }

    pub(super) fn attachment_references(&self) -> bool {
        self.references
            && self
                .connection
                .0
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|connection| connection.attachment_references)
    }

    pub(super) fn workspace_references(&self) -> bool {
        self.references
            && self
                .connection
                .0
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|connection| connection.workspace_references)
    }

    pub(super) fn prepare(
        &self,
        references: bool,
        placement: bool,
        attachment: Option<AssetRef>,
        workspace_reference: bool,
        output_directory: Option<PathBuf>,
    ) -> Result<Prepared> {
        if references && !self.references() {
            return Err(reference_unavailable());
        }
        if placement && !self.placement() {
            return Err(problem(
                ErrorKind::Unavailable,
                "retained_image_placement_unavailable",
            ));
        }
        if attachment.is_some() && !self.attachment_references() {
            return Err(attachment_unavailable());
        }
        if workspace_reference && !self.workspace_references() {
            return Err(workspace_reference_unavailable());
        }
        Ok(Prepared {
            use_command: false,
            use_reference_command: false,
            owner: self.clone(),
            references,
            placement,
            attachment,
            workspace_reference,
            output_directory,
        })
    }

    fn tool_host(
        &self,
        turn: &TurnBinding,
        placement_store: Option<Arc<SqliteStore>>,
        dispatch: DispatchImage,
    ) -> Result<ToolHost> {
        let mut tools = Vec::new();
        if !dispatch.use_command
            && dispatch.output_directory.is_some()
            && let Some(media) = self.hosted_media()
        {
            tools.push(hosted::routes_tool(dispatch.clone())?);
            if media.video {
                tools.push(hosted::video_tool(dispatch.clone())?);
            }
        }
        if let Some(store) = placement_store {
            tools.push(placement::tool(self.clone(), store, turn.clone())?);
        }
        ToolHost::new(tools)
    }
}

fn image_properties() -> Value {
    json!({
        "prompt": {"type": "string", "minLength": 1, "maxLength": MAX_PROMPT_BYTES},
        "background": {"enum": ["auto", "opaque", "transparent"]}
    })
}

fn reference_model_property() -> Value {
    json!({
        "type":"string", "minLength":1, "maxLength":256,
        "description":"Select a requested provider or exact edit model route. Omit to use the captured Desktop preference."
    })
}

fn library_reference_property() -> Value {
    json!({"type":"string", "format":"uuid", "description":"The catalog ID of one Library image the user selected earlier in this turn."})
}

fn attachment_reference_property() -> Value {
    json!({"type":"boolean", "const":true, "description":"Use the image attached to this submission. Desktop asks before sending it to the image provider."})
}

fn generation_output_schema(can_decline: bool, placement: bool) -> Value {
    let mut statuses = vec!["retained", "generated_unretained"];
    if can_decline {
        statuses.push("reference_declined");
    }
    let mut properties = json!({
        "status": {"enum": statuses},
        "id": {"type": "string"},
        "media_type": {"type": "string"},
        "bytes": {"type": "integer"},
        "path": {"type": "string", "maxLength": MAX_OUTPUT_PATH_BYTES},
        "sha256": {"type": "string", "minLength": 64, "maxLength": 64}
    });
    if placement {
        properties["source_turn_id"] = json!({"type": "string"});
    }
    json!({
        "type": "object",
        "properties": properties,
        "required": ["status"],
        "additionalProperties": false
    })
}

fn valid_prompt(prompt: &str) -> bool {
    !prompt.trim().is_empty() && prompt.len() <= MAX_PROMPT_BYTES
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Background {
    Auto,
    Opaque,
    Transparent,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[request(method = "_co.grida/media/image-route", response = ResolvedImageRoute)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResolveImageRoute {
    session_id: SessionId,
    #[serde(skip_serializing_if = "Option::is_none")]
    binding: Option<BindingId>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    authored: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcResponse)]
#[serde(transparent)]
struct ResolvedImageRoute(Option<ImageRoute>);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ImageRoute {
    binding: BindingId,
    references: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    media: Option<HostedMedia>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum ReferenceOrigin {
    Attachment,
    Workspace,
}

struct ImageReference {
    kind: edit::SourceKind,
    id: String,
    png: String,
    path: Option<String>,
    original_png: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonRpcResponse)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Reply {
    Retained {
        id: String,
        media_type: String,
        bytes: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sha256: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
    },
    Unavailable,
    ChatOutputUnavailable,
    GeneratedUnretained,
    ReferenceDeclined,
    Failed {
        reason: String,
    },
    Pending {
        #[serde(default)]
        reason: Option<String>,
    },
    Uncertain,
}

impl Reply {
    fn outcome(
        self,
        placement_turn: Option<&TurnId>,
        reference: Option<ReferenceOrigin>,
        output_directory: Option<&Path>,
    ) -> ToolOutcome {
        self.outcome_for(
            placement_turn,
            reference,
            output_directory,
            hosted::MediaCapability::Image,
        )
    }

    fn outcome_for(
        self,
        placement_turn: Option<&TurnId>,
        reference: Option<ReferenceOrigin>,
        output_directory: Option<&Path>,
        capability: hosted::MediaCapability,
    ) -> ToolOutcome {
        let noun = capability.noun();
        match self {
            Self::Retained {
                id,
                media_type,
                bytes,
                sha256,
                path,
            } if Uuid::parse_str(&id).is_ok_and(|parsed| parsed.to_string() == id)
                && capability.extension(&media_type).is_some()
                && (1..=MAX_MEDIA_BYTES).contains(&bytes) =>
            {
                let (Some(directory), Some(path), Some(sha256)) = (output_directory, path, sha256)
                else {
                    return ToolOutcome::uncertain();
                };
                if !output_path(directory, &path, &id, capability.extension(&media_type))
                    || !placement::valid_digest(&sha256)
                {
                    return ToolOutcome::uncertain();
                }
                let mut structured = json!({"status":"retained", "id":id, "media_type":media_type, "bytes":bytes, "path":path, "sha256":sha256});
                let message = format!("Generated {} {noun} at {path:?} (media item {id}).", capability.article());
                let receipt = if let Some(turn) = placement_turn {
                    let Ok(receipt) = placement::Artifact::new(id, media_type, bytes, sha256)
                        .and_then(|artifact| artifact.receipt()) else {
                        return ToolOutcome::uncertain();
                    };
                    structured["source_turn_id"] = json!(turn);
                    Some(receipt)
                } else {
                    None
                };
                ToolOutcome {
                    status: OutcomeStatus::Succeeded,
                    content: vec![ResultContent::Text(message)],
                    structured: Some(structured),
                    receipt,
                    truncated: false,
                }
            }
            Self::GeneratedUnretained => ToolOutcome {
                status: OutcomeStatus::Uncertain,
                content: vec![ResultContent::Text(format!("The provider generated {} {noun}, but Desktop could not retain a usable copy. Do not repeat this generation automatically.", capability.article()))],
                structured: Some(json!({"status":"generated_unretained"})),
                receipt: None,
                truncated: false,
            },
            Self::ReferenceDeclined if let Some(reference) = reference => {
                let source = match reference {
                    ReferenceOrigin::Attachment => "attached image",
                    ReferenceOrigin::Workspace => "captured workspace image",
                };
                let mut outcome = ToolOutcome::failed(&format!("The user declined sending the {source} to the image provider. Ask before attempting generation again or generating without it."));
                outcome.structured = Some(json!({"status":"reference_declined"}));
                outcome
            }
            Self::Unavailable => ToolOutcome::failed(capability.unavailable()),
            Self::ChatOutputUnavailable => ToolOutcome::failed("Desktop could not reserve space for the generated file in this chat. No generation was submitted. Check chat storage before trying again."),
            Self::Failed { reason } if !reason.is_empty() && reason.len() <= 512 && !reason.chars().any(char::is_control) => ToolOutcome::failed(&reason),
            Self::Pending { reason } => ToolOutcome {
                status: OutcomeStatus::Uncertain,
                content: vec![ResultContent::Text(match reason.filter(|reason| !reason.is_empty() && reason.len() <= 512 && !reason.chars().any(char::is_control)) {
                    Some(reason) => format!("{reason} Continue the original work to check it. Do not submit a duplicate generation."),
                    None => "The provider accepted the generation and the result is pending. Continue the original work to check it. Do not submit a duplicate generation.".into(),
                })],
                structured: None,
                receipt: None,
                truncated: false,
            },
            Self::Uncertain | Self::ReferenceDeclined | Self::Failed { .. } | Self::Retained { .. } => ToolOutcome::uncertain(),
        }
    }
}

fn image_extension(media_type: &str) -> Option<&'static str> {
    match media_type {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/webp" => Some("webp"),
        "image/gif" => Some("gif"),
        _ => None,
    }
}

fn output_path(directory: &Path, path: &str, id: &str, extension: Option<&str>) -> bool {
    directory.is_absolute()
        && path.len() <= MAX_OUTPUT_PATH_BYTES
        && !path.chars().any(char::is_control)
        && extension.is_some_and(|extension| {
            Path::new(path).as_os_str() == directory.join(format!("{id}.{extension}")).as_os_str()
        })
}

pub(super) fn output_unavailable() -> agent_kit_core::Error {
    problem(ErrorKind::Unavailable, "generated_output_unavailable")
}

#[derive(Clone)]
struct DispatchImage {
    use_command: bool,
    use_reference_command: bool,
    session: SessionId,
    owner: DesktopImageGeneration,
    placement_turn: Option<TurnId>,
    output_directory: Option<PathBuf>,
    hosted: Option<HostedTurn>,
}

#[derive(Clone)]
struct HostedTurn {
    host: Host,
    turn: TurnId,
}

#[derive(Default)]
struct Sources {
    library: Option<ReferenceScope>,
    attachment: Option<AttachmentScope>,
    workspace: Option<workspace_reference::Scope>,
}

#[derive(Clone)]
struct ReferenceScope {
    store: Arc<SqliteStore>,
    turn: TurnBinding,
    storage: Arc<RetainedInputs>,
    access: Arc<QuestionAccess>,
    library_scope: Option<super::library::Scope>,
}

#[derive(Clone)]
struct AttachmentScope {
    asset: AssetRef,
    storage: Arc<RetainedInputs>,
}

fn attachment_unavailable() -> agent_kit_core::Error {
    problem(
        ErrorKind::Unavailable,
        "image_generation_attachment_unavailable",
    )
}

impl AttachmentScope {
    async fn read(&self) -> Result<String> {
        read_png(self.storage.clone(), super::images::media(&self.asset)?).await
    }

    async fn resolve(&self, cancellation: &CancellationToken) -> Result<ImageReference> {
        let png = tokio::select! {
            biased;
            () = cancellation.cancelled() => Err(attachment_unavailable()),
            result = self.read() => result.map_err(|_| attachment_unavailable()),
        }?;
        Ok(ImageReference {
            kind: edit::SourceKind::Attachment,
            id: self.asset.id().as_str().to_owned(),
            png,
            path: None,
            original_png: true,
        })
    }
}

async fn read_png(
    storage: Arc<RetainedInputs>,
    media: agent_kit_core::messages::MediaRef,
) -> Result<String> {
    let bytes = tokio::task::spawn_blocking(move || {
        storage.resolve(&media, super::images::MAX_IMAGE_BYTES)
    })
    .await
    .map_err(|_| reference_unavailable())??;
    Ok(STANDARD.encode(bytes))
}

fn reference_unavailable() -> agent_kit_core::Error {
    problem(
        ErrorKind::Unavailable,
        "image_generation_reference_unavailable",
    )
}

impl ReferenceScope {
    async fn resolve(
        &self,
        id: String,
        cancellation: &CancellationToken,
    ) -> Result<ImageReference> {
        let (png, original_png) = tokio::select! {
            biased;
            () = cancellation.cancelled() => Err(reference_unavailable()),
            result = self.read(id.clone()) => result.map_err(|error| {
                if error.code == "library_reference_unsupported" { error } else { reference_unavailable() }
            }),
        }?;
        Ok(ImageReference {
            kind: edit::SourceKind::Library,
            id,
            png,
            path: None,
            original_png,
        })
    }

    async fn read(&self, id: String) -> Result<(String, bool)> {
        if let Some(scope) = &self.library_scope {
            let id = Uuid::parse_str(&id).map_err(|_| reference_unavailable())?;
            let image = scope.open_for_generation(id).await?;
            let original = image
                .source
                .as_ref()
                .is_some_and(|source| source.mime == "image/png" && source.bytes == image.bytes);
            return Ok((STANDARD.encode(image.bytes), original));
        }
        let binding = self.turn.clone();
        let access = self.access.clone();
        let media = self
            .store
            .inspect_turn_with(
                binding.session.clone(),
                binding.turn.clone(),
                move |state| {
                    if state.binding() != &binding
                        || state.outcome().is_some()
                        || !state.controls().admits_work()
                    {
                        return Err(reference_unavailable());
                    }
                    super::library::generation_reference(state, &id, &access)
                },
            )
            .await?;
        Ok((read_png(self.storage.clone(), media).await?, false))
    }
}

impl DispatchImage {
    fn selects_reference_model(&self) -> bool {
        self.edit_enabled() || (self.use_reference_command && self.reference_workflow_enabled())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_generation_and_retention_as_separate_outcomes() {
        let id = "d365c5fb-5833-48e9-a081-ae6d52c9b49c";
        let directory = std::env::temp_dir().join("chat-outputs").join("owner");
        let path = directory.join(format!("{id}.png"));
        let digest = "b".repeat(64);
        let accepted = serde_json::from_value::<Reply>(
            json!({"kind":"retained", "id":id, "mediaType":"image/png", "bytes":128, "path":path, "sha256":digest}),
        )
        .unwrap()
        .outcome(None, None, Some(&directory));
        assert_eq!(accepted.status, OutcomeStatus::Succeeded);
        assert_eq!(
            accepted.structured,
            Some(
                json!({"status":"retained", "id":id, "media_type":"image/png", "bytes":128, "path":path, "sha256":digest})
            )
        );
        let unretained = serde_json::from_value::<Reply>(json!({"kind":"generated_unretained"}))
            .unwrap()
            .outcome(None, None, None);
        assert_eq!(unretained.status, OutcomeStatus::Uncertain);
        assert_eq!(
            unretained.structured,
            Some(json!({"status":"generated_unretained"}))
        );
        for reply in [
            json!({"kind":"retained", "id":"not-a-receipt", "mediaType":"image/png", "bytes":128}),
            json!({"kind":"retained", "id":id, "mediaType":"text/plain", "bytes":128}),
            json!({"kind":"retained", "id":id, "mediaType":"image/png", "bytes":MAX_MEDIA_BYTES + 1}),
            json!({"kind":"uncertain"}),
        ] {
            assert_eq!(
                serde_json::from_value::<Reply>(reply)
                    .unwrap()
                    .outcome(None, None, None)
                    .status,
                OutcomeStatus::Uncertain
            );
        }
    }

    #[test]
    fn returns_only_the_verified_chat_output_path_to_the_model() {
        let id = "d365c5fb-5833-48e9-a081-ae6d52c9b49c";
        let root = std::env::temp_dir().join("chat-outputs");
        let directory = root.join("owner");
        let file_name = format!("{id}.png");
        let path = directory.join(&file_name);
        let separator = std::path::MAIN_SEPARATOR;
        let dotted_path = format!("{}{separator}.{separator}{file_name}", directory.display());
        let digest = "1".repeat(64);
        let receipt = |path: Option<&Path>, digest: Option<&str>| Reply::Retained {
            id: id.to_owned(),
            media_type: "image/png".to_owned(),
            bytes: 128,
            sha256: digest.map(str::to_owned),
            path: path.map(|path| path.to_str().unwrap().to_owned()),
        };

        let outcome = receipt(Some(&path), Some(&digest)).outcome(None, None, Some(&directory));
        assert_eq!(outcome.status, OutcomeStatus::Succeeded);
        assert_eq!(
            outcome.structured,
            Some(json!({
                "status": "retained", "id": id, "media_type": "image/png", "bytes": 128,
                "path": path, "sha256": digest,
            }))
        );
        let quoted_path = format!("{:?}", path.to_str().unwrap());
        assert!(
            matches!(&outcome.content[..], [ResultContent::Text(text)] if text.contains(&quoted_path))
        );

        for reply in [
            receipt(None, Some(&digest)),
            receipt(Some(&path), None),
            receipt(Some(&path), Some("bad digest")),
            receipt(Some(&root.join("other").join(&file_name)), Some(&digest)),
            receipt(Some(Path::new(&dotted_path)), Some(&digest)),
            receipt(Some(&directory.join(format!("{id}.jpg"))), Some(&digest)),
        ] {
            let rejected = reply.outcome(None, None, Some(&directory));
            assert_eq!(rejected.status, OutcomeStatus::Uncertain);
            assert!(rejected.structured.is_none());
        }
        assert_eq!(
            receipt(Some(&path), Some(&digest))
                .outcome(None, None, None)
                .status,
            OutcomeStatus::Uncertain
        );
    }
}
