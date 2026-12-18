//! GRIDA-SEC-004 — paid image generation stays with the captured Desktop owner.

use super::{
    Credential, Execution, Host, PromptPart, StoredPrompt, host_tools::HostTools, problem,
    questions::QuestionAccess, retained_inputs::RetainedInputs,
};
use crate::http::HttpTransport;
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
    BindingId, BoxFuture, ErrorKind, OperationId, Result, SessionId, ToolId, TurnId,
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
pub(super) use workspace_reference::{
    TOOL as WORKSPACE_TOOL, unavailable as workspace_reference_unavailable,
};

pub(crate) const CAPABILITY: &str = "co.grida/media/generate-image";
pub(crate) const ROUTE_CAPABILITY: &str = "co.grida/media/image-route";
pub(crate) const HOSTED_CALLS_CAPABILITY: &str = "co.grida/media/hosted-calls";
pub(crate) const REFERENCE_CAPABILITY: &str = "co.grida/media/image-reference";
pub(crate) const ATTACHMENT_CAPABILITY: &str = "co.grida/media/attachment-reference";
pub(super) const TOOL: &str = "generate_image";
pub(super) const RETIRED_TOOLS: [&str; 2] = [TOOL, WORKSPACE_TOOL];
pub(super) const PRINCIPAL: &str = "desktop-image-generation";
const MAX_PROMPT_BYTES: usize = 8 * 1024;
const MAX_MEDIA_BYTES: u64 = 64 * 1024 * 1024;
const MAX_OUTPUT_PATH_BYTES: usize = 4096;
const CHAT_OUTPUT_RESULT_BYTES: usize = MAX_OUTPUT_PATH_BYTES * 6 + 4096;
const TEXT_VERSION: u32 = 1;
const REFERENCE_VERSION: u32 = 2;
const PLACEABLE_TEXT_VERSION: u32 = 3;
const PLACEABLE_REFERENCE_VERSION: u32 = 4;
const ATTACHMENT_VERSION: u32 = 5;
const BOTH_REFERENCES_VERSION: u32 = 6;
const PLACEABLE_ATTACHMENT_VERSION: u32 = 7;
const PLACEABLE_BOTH_REFERENCES_VERSION: u32 = 8;
const CHAT_OUTPUT_VERSION_OFFSET: u32 = 8;
const HOSTED_VERSION_OFFSET: u32 = 16;
const COMMAND_REFERENCE_VERSION_OFFSET: u32 = 32;

use hosted::VIDEO_TOOL;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(untagged)]
pub(super) enum Capture {
    Legacy(BindingId),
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

fn generation_operation(
    state: &TurnState,
    operation: &OperationState,
) -> Option<GenerationReceipt> {
    let OperationInput::Tool(invocation) = &operation.record.input else {
        return None;
    };
    let grants = &operation.record.grants;
    if operation.attempts.is_empty() {
        return None;
    }
    if let Some(receipt) = reference_command::operation(invocation, grants) {
        return Some(receipt);
    }
    let tool = invocation.definition().id.as_str();
    if grants.authority.principal.as_str() != PRINCIPAL
        || grants.authority.scope.as_str() != state.binding().turn.as_str()
        || !matches!(grants.grants.as_slice(), [grant] if grant.as_str() == tool)
    {
        return None;
    }
    let version = invocation.definition().version;
    let version = match tool {
        TOOL if (57..=64).contains(&version) => version - edit::REFERENCE_WORKFLOW_VERSION_OFFSET,
        TOOL if (49..=56).contains(&version) => version - edit::IMAGE_VERSION_OFFSET,
        TOOL if (33..=40).contains(&version) => version - COMMAND_REFERENCE_VERSION_OFFSET,
        TOOL if (25..=32).contains(&version) => {
            version - CHAT_OUTPUT_VERSION_OFFSET - HOSTED_VERSION_OFFSET
        }
        TOOL if (9..=16).contains(&version) => version - CHAT_OUTPUT_VERSION_OFFSET,
        WORKSPACE_TOOL if (3..=4).contains(&version) => {
            version - workspace_reference::CHAT_OUTPUT_VERSION_OFFSET
        }
        WORKSPACE_TOOL if (11..=12).contains(&version) => {
            version
                - workspace_reference::CHAT_OUTPUT_VERSION_OFFSET
                - edit::WORKSPACE_VERSION_OFFSET
        }
        WORKSPACE_TOOL if (13..=14).contains(&version) => {
            version
                - workspace_reference::CHAT_OUTPUT_VERSION_OFFSET
                - edit::WORKSPACE_REFERENCE_WORKFLOW_VERSION_OFFSET
        }
        _ => version,
    };
    match (tool, version) {
        (TOOL, TEXT_VERSION | REFERENCE_VERSION | ATTACHMENT_VERSION | BOTH_REFERENCES_VERSION)
        | (WORKSPACE_TOOL, workspace_reference::VERSION) => Some(GenerationReceipt::Retained),
        (
            TOOL,
            PLACEABLE_TEXT_VERSION
            | PLACEABLE_REFERENCE_VERSION
            | PLACEABLE_ATTACHMENT_VERSION
            | PLACEABLE_BOTH_REFERENCES_VERSION,
        )
        | (WORKSPACE_TOOL, workspace_reference::PLACEABLE_VERSION) => {
            Some(GenerationReceipt::Placeable)
        }
        _ => None,
    }
}

pub(super) fn summary_note(state: &TurnState) -> Option<&'static str> {
    let mut retained = false;
    let mut chat_output = false;
    let mut unretained = false;
    for operation in state.operations().values() {
        if generation_operation(state, operation).is_none() {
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
                (OutcomeStatus::Succeeded, Some("retained")) => {
                    retained = true;
                    chat_output |= outcome
                        .structured
                        .as_ref()
                        .is_some_and(|details| details["path"].is_string());
                }
                (OutcomeStatus::Uncertain, Some("generated_unretained")) => unretained = true,
                _ => {}
            }
        }
    }
    match (retained, unretained) {
        (true, true) if chat_output => Some(
            "Desktop saved a generated image with this chat. The provider also generated an image that Desktop could not retain.",
        ),
        (true, false) if chat_output => Some("Desktop saved a generated image with this chat."),
        (true, true) => Some(
            "Desktop retained a generated image in Recents. The provider also generated an image that Desktop could not retain.",
        ),
        (true, false) => Some("Desktop retained a generated image in Recents."),
        (false, true) => {
            Some("The provider generated an image, but Desktop could not retain a usable copy.")
        }
        (false, false) => None,
    }
}

pub(super) async fn reconcile(
    operations: &TurnOperations,
    tools: &InventorySnapshot,
    retired: &InventorySnapshot,
) -> Result<()> {
    let view = operations.view();
    if !view.state.controls().admits_work() {
        return Ok(());
    }
    for operation in view.state.operations().values() {
        let OperationInput::Tool(invocation) = &operation.record.input else {
            continue;
        };
        let legacy = operation.record.grants.authority.principal.as_str() == PRINCIPAL
            && matches!(
                invocation.definition().id.as_str(),
                TOOL | WORKSPACE_TOOL | VIDEO_TOOL
            );
        let tools = if legacy && is_retired_tool(&invocation.definition().id) {
            if operation.outcome().is_none() && operation.attempts.is_empty() {
                // Never start a retired proposal that had not reached dispatch.
                operations
                    .cancel_prepared(operation.record.id.clone())
                    .await?;
                continue;
            }
            retired
        } else {
            tools
        };
        if (!legacy && reference_command::operation(invocation, &operation.record.grants).is_none())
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

pub(super) fn is_retired_tool(id: &ToolId) -> bool {
    RETIRED_TOOLS.contains(&id.as_str())
}

#[derive(Clone)]
pub(crate) struct DesktopImageGeneration {
    binding: BindingId,
    pub(super) connection: ImageConnection,
    source: ImageSource,
}

#[derive(Clone)]
enum ImageSource {
    Legacy {
        route_id: Option<Uuid>,
        transport: Arc<HttpTransport>,
    },
    Independent {
        references: bool,
        hosted: Option<HostedMedia>,
    },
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
    pub(super) retire_image_tools: bool,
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
            .filter(|desktop| desktop.command_host)
            .ok_or_else(|| problem(ErrorKind::Unavailable, "fx_command_host_unavailable"))?;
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
        if self.retire_image_tools && !self.use_reference_command {
            self.workspace_reference = false;
        }
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub(super) fn offers_edit(&self) -> bool {
        self.output_directory.is_some() && self.owner.hosted_media().is_some_and(|media| media.edit)
    }

    pub(super) fn bind(
        self,
        host: &Host,
        execution: &Execution,
        turn: &TurnBinding,
        workspace_capture: Option<&GrantSelection>,
        library_scope: Option<super::library::Scope>,
    ) -> Result<(Arc<HostTools>, Option<Arc<ReferenceWorkflow>>)> {
        let store = host.store.clone();
        let dispatch = self.dispatch(host, turn);
        let reference = if self.references {
            Some(ReferenceScope {
                store: store.clone(),
                turn: turn.clone(),
                storage: execution
                    .retained_inputs
                    .clone()
                    .ok_or_else(reference_unavailable)?,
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
                    storage: execution
                        .retained_inputs
                        .clone()
                        .ok_or_else(attachment_unavailable)?,
                })
            })
            .transpose()?;
        let workspace = if self.workspace_reference {
            Some(workspace_reference::Scope::new(
                store.clone(),
                turn.clone(),
                execution
                    .retained_inputs
                    .clone()
                    .ok_or_else(workspace_reference_unavailable)?,
                workspace_capture
                    .cloned()
                    .ok_or_else(workspace_reference_unavailable)?,
            ))
        } else {
            None
        };
        let tool = self.owner.tool_host(
            turn,
            reference,
            attachment,
            workspace,
            self.placement.then_some(store),
            dispatch,
        )?;
        let workflow = if self.use_reference_command {
            ReferenceWorkflow::from_host(&tool, self.placement)?
        } else {
            None
        };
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
        self.retire_image_tools = false;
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

    pub(crate) fn supports_attachment_reference(&self) -> bool {
        self.desktop_image_generation
            .as_ref()
            .is_some_and(|owner| owner.supports_attachment(self))
    }

    pub(crate) fn supports_workspace_image_reference(&self) -> bool {
        self.desktop_image_generation
            .as_ref()
            .is_some_and(|owner| owner.supports_workspace(self))
    }

    pub(super) fn image_owner(&self, capture: &Capture) -> Option<&DesktopImageGeneration> {
        [
            self.desktop_image_generation.as_ref(),
            self.active_image_generation.as_ref(),
        ]
        .into_iter()
        .flatten()
        .find(|owner| owner.capture().as_ref() == Some(capture))
    }

    pub(super) async fn for_fresh_image(
        mut self,
        request: &super::PromptRequest,
        allow_wakeups: bool,
        authored: bool,
    ) -> Self {
        self.active_image_generation = None;
        if self.has_image_routes()
            && !self.inference_only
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
        if self.has_image_routes()
            && super::is_stored_input(&input.payload)
            && let Some(connection) = self.image_connection()
        {
            #[derive(Deserialize)]
            struct InputCapture {
                desktop_image_generation: Option<Capture>,
            }
            if let Some(capture) =
                super::decode_input::<InputCapture>(input)?.desktop_image_generation
                && self.image_owner(&capture).is_none()
            {
                self.active_image_generation = match capture {
                    Capture::Hosted(capture) => connection.restore(capture),
                    Capture::Legacy(binding) => {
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

    /// Bind image generation to the trusted supervisor's exact media profile.
    pub fn with_desktop_image_generation(mut self, binding: &str) -> Result<Self> {
        let Credential::Http(transport) = &self.execution()?.authorization.credential else {
            return Err(problem(
                ErrorKind::InvalidInput,
                "desktop_image_generation_provider_invalid",
            ));
        };
        if self.desktop_image_generation.is_some() {
            return Err(problem(
                ErrorKind::InvalidInput,
                "desktop_image_generation_binding_invalid",
            ));
        }
        self.desktop_image_generation = Some(DesktopImageGeneration::new(
            binding,
            None,
            transport.clone(),
            Default::default(),
        )?);
        Ok(self)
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
            source: ImageSource::Independent {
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
            },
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
            source: ImageSource::Independent {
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
            },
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
    pub(super) fn new(
        binding: &str,
        route_id: Option<Uuid>,
        transport: Arc<HttpTransport>,
        connection: ImageConnection,
    ) -> Result<Self> {
        if !valid_binding(binding) {
            return Err(problem(
                ErrorKind::InvalidInput,
                "desktop_image_generation_binding_invalid",
            ));
        }
        Ok(Self {
            binding: BindingId::new(binding)?,
            connection,
            source: ImageSource::Legacy {
                route_id,
                transport,
            },
        })
    }

    pub(super) fn supports_attachment(&self, host: &Host) -> bool {
        match &self.source {
            ImageSource::Legacy { transport, .. } => host
                .execution()
                .is_ok_and(|execution| transport.accepts_compatible_png(&execution.config.model)),
            ImageSource::Independent { references, .. } => *references && host.accepts_images(),
        }
    }

    pub(super) fn supports_workspace(&self, host: &Host) -> bool {
        self.supports_attachment(host) && host.permits_workspace_image_reference()
    }

    fn reference_route(&self) -> bool {
        !matches!(
            self.source,
            ImageSource::Independent {
                references: false,
                ..
            }
        )
    }

    pub(super) fn capture(&self) -> Option<Capture> {
        self.connection.0.lock().unwrap().as_ref()?;
        Some(match self.source {
            ImageSource::Independent {
                references,
                hosted: Some(media),
            } => Capture::Hosted(HostedCapture {
                binding: self.binding.clone(),
                references,
                image: media.image,
                video: media.video,
                command_host: media.command_host,
                edit: media.edit,
                reference_workflow: media.reference_workflow,
            }),
            _ => Capture::Legacy(self.binding.clone()),
        })
    }

    fn hosted_media(&self) -> Option<HostedMedia> {
        match self.source {
            ImageSource::Independent { hosted, .. } => hosted,
            ImageSource::Legacy { .. } => None,
        }
    }

    pub(super) fn references(&self) -> bool {
        self.reference_route()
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
        self.reference_route()
            && self
                .connection
                .0
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|connection| connection.attachment_references)
    }

    pub(super) fn workspace_references(&self) -> bool {
        self.reference_route()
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
            retire_image_tools: true,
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
        reference: Option<ReferenceScope>,
        attachment: Option<AttachmentScope>,
        workspace: Option<workspace_reference::Scope>,
        placement_store: Option<Arc<SqliteStore>>,
        dispatch: DispatchImage,
    ) -> Result<ToolHost> {
        let mut properties = json!({
            "prompt": {"type": "string", "minLength": 1, "maxLength": MAX_PROMPT_BYTES},
            "background": {"enum": ["auto", "opaque", "transparent"]}
        });
        let reference_only = dispatch.use_command;
        let edit = dispatch.edit_enabled() && (reference.is_some() || attachment.is_some());
        let reference_workflow =
            dispatch.reference_workflow_enabled() && (reference.is_some() || attachment.is_some());
        let mut description = if reference_only {
            "Generate one image using a captured reference and the saved Desktop image connection."
                .to_owned()
        } else {
            "Generate one image from a text prompt using the saved Desktop image connection. Optional background intent is auto, opaque or transparent.".to_owned()
        };
        let chat_output = dispatch.output_directory.is_some();
        let hosted = self.hosted_media().filter(|_| chat_output);
        description.push_str(result_description(chat_output));
        if hosted.is_some() && !reference_only {
            properties["model"] = hosted::model_property();
            properties["output_format"] = json!({"enum":["png", "gif"], "description":"Requested image format for this call. Choose GIF only on a route that supports it."});
            description.push_str(" When asked for a specific model or GIF, use list_media_routes to check the authorized routes. Model and format apply only to this request.");
        }
        if dispatch.selects_reference_model() {
            properties["model"] = json!({
                "type":"string", "minLength":1, "maxLength":256,
                "description":"Select a requested provider or exact edit model route. Omit to use the captured Desktop preference."
            });
            description.push_str(" For an explicitly requested ChatGPT Subscription edit with a PNG, choose gpt-image-2@chatgpt-subscription. Otherwise leave model unset unless the user requested an eligible provider or model.");
        }
        if reference.is_some() {
            properties["library_reference_id"] = json!({"type":"string", "format":"uuid", "description":"The catalog ID of one Library image the user selected earlier in this turn."});
            description.push_str(" Use library_reference_id only for a Library image the user selected in this turn.");
        }
        if attachment.is_some() {
            properties["attached_image"] = json!({"type":"boolean", "const":true, "description":"Use the image attached to this submission. Desktop asks before sending it to the image provider."});
            description.push_str(" Set attached_image to true to request generation using the image attached to this submission. If the user declines, ask before another attempt or generating without it.");
            if reference.is_some() {
                description.push_str(" Choose attached_image or library_reference_id, never both.");
            }
        }
        let placement = placement_store.is_some();
        if placement {
            description.push_str(" To place a retained image in the workspace, use place_generated_image with its media ID and source turn.");
        }
        let mut input_schema = json!({
            "type": "object",
            "properties": properties,
            "required": ["prompt"],
            "additionalProperties": false
        });
        if reference_only {
            match (reference.is_some(), attachment.is_some()) {
                (true, true) => {
                    input_schema["oneOf"] = json!([{"required":["attached_image"]},{"required":["library_reference_id"]}])
                }
                (true, false) => {
                    input_schema["required"] = json!(["prompt", "library_reference_id"])
                }
                (false, true) => input_schema["required"] = json!(["prompt", "attached_image"]),
                (false, false) => {}
            }
        } else if reference.is_some() && attachment.is_some() {
            input_schema["not"] = json!({"required":["attached_image", "library_reference_id"]});
        }
        let offer_image = edit
            || self
                .hosted_media()
                .is_none_or(|media| media.image != Some(false))
                && (!reference_only || reference.is_some() || attachment.is_some());
        let definition = CapabilityDefinition {
            tool: ToolDefinition {
                id: ToolId::new(TOOL)?,
                version: match (reference.is_some(), placement, attachment.is_some()) {
                    (false, false, false) => TEXT_VERSION,
                    (true, false, false) => REFERENCE_VERSION,
                    (false, true, false) => PLACEABLE_TEXT_VERSION,
                    (true, true, false) => PLACEABLE_REFERENCE_VERSION,
                    (false, false, true) => ATTACHMENT_VERSION,
                    (true, false, true) => BOTH_REFERENCES_VERSION,
                    (false, true, true) => PLACEABLE_ATTACHMENT_VERSION,
                    (true, true, true) => PLACEABLE_BOTH_REFERENCES_VERSION,
                } + if reference_workflow {
                    edit::REFERENCE_WORKFLOW_VERSION_OFFSET
                } else if edit {
                    edit::IMAGE_VERSION_OFFSET
                } else if reference_only {
                    COMMAND_REFERENCE_VERSION_OFFSET
                } else if hosted.is_some() {
                    CHAT_OUTPUT_VERSION_OFFSET + HOSTED_VERSION_OFFSET
                } else if chat_output {
                    CHAT_OUTPUT_VERSION_OFFSET
                } else {
                    0
                },
                description,
                input: InputFormat::Json(input_schema),
                max_input_bytes: MAX_PROMPT_BYTES * 6
                    + if attachment.is_some() { 256 } else { 128 }
                    + if hosted.is_some() { 2048 } else { 0 },
                max_output_bytes: generation_result_limit(chat_output, placement),
                recovery: dispatch.image_recovery(reference_workflow),
            },
            output_schema: generation_output_schema(attachment.is_some(), chat_output, placement),
            effect: CapabilityEffect::Mutation,
        };
        let executor = Arc::new(GenerateImage {
            dispatch: dispatch.clone(),
            reference,
            attachment,
        }) as Arc<dyn CapabilityExecutor>;
        let mut tools = Vec::new();
        if offer_image {
            tools.push((definition, executor));
        }
        if let Some(media) = hosted.filter(|_| !reference_only) {
            tools.push(hosted::routes_tool(dispatch.clone())?);
            if media.video {
                tools.push(hosted::video_tool(dispatch.clone())?);
            }
        }
        if let Some(workspace) = workspace {
            tools.push(workspace_reference::tool(workspace, dispatch)?);
        }
        if let Some(store) = placement_store {
            tools.push(placement::tool(self.clone(), store, turn.clone())?);
        }
        ToolHost::new(tools)
    }
}

fn result_description(chat_output: bool) -> &'static str {
    if chat_output {
        " Desktop saves the image with this chat and returns a path readable by workspace commands. Do not repeat a request whose generation or save is unconfirmed."
    } else {
        " A retained result is available in Desktop Recents. Do not repeat a request whose generation or retention is unconfirmed."
    }
}

fn generation_result_limit(chat_output: bool, placement: bool) -> usize {
    if chat_output {
        CHAT_OUTPUT_RESULT_BYTES
    } else if placement {
        4096
    } else {
        1024
    }
}

fn generation_output_schema(can_decline: bool, chat_output: bool, placement: bool) -> Value {
    let mut statuses = vec!["retained", "generated_unretained"];
    if can_decline {
        statuses.push("reference_declined");
    }
    let mut properties = json!({
        "status": {"enum": statuses},
        "id": {"type": "string"},
        "media_type": {"type": "string"},
        "bytes": {"type": "integer"}
    });
    if chat_output {
        properties["path"] = json!({"type": "string", "maxLength": MAX_OUTPUT_PATH_BYTES});
        properties["sha256"] = json!({"type": "string", "minLength": 64, "maxLength": 64});
        if placement {
            properties["source_turn_id"] = json!({"type": "string"});
        }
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

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum ImageFormat {
    Png,
    Gif,
}

#[derive(Default)]
struct ImageOverrides {
    model: Option<String>,
    format: Option<ImageFormat>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Arguments {
    prompt: String,
    background: Option<Background>,
    library_reference_id: Option<String>,
    attached_image: Option<bool>,
    model: Option<String>,
    output_format: Option<ImageFormat>,
}

impl Arguments {
    fn require_reference(self) -> Result<Self> {
        if self.attached_image.is_none() && self.library_reference_id.is_none() {
            return Err(problem(
                ErrorKind::InvalidInput,
                "image_generation_reference_required",
            ));
        }
        Ok(self)
    }

    fn parse(
        value: &Value,
        references: bool,
        attachment: bool,
        hosted: bool,
        edit: bool,
    ) -> Result<Self> {
        let invalid = || {
            problem(
                ErrorKind::InvalidInput,
                "invalid_image_generation_arguments",
            )
        };
        let args: Self = serde_json::from_value(value.clone()).map_err(|_| invalid())?;
        let uses_reference = args.attached_image.is_some() || args.library_reference_id.is_some();
        if !valid_prompt(&args.prompt)
            || (value.get("model").is_some()
                && (!(if uses_reference { edit } else { hosted })
                    || !args.model.as_deref().is_some_and(hosted::valid_model)))
            || (value.get("output_format").is_some()
                && (!hosted || uses_reference || args.output_format.is_none()))
            || (value.get("library_reference_id").is_some()
                && (!references
                    || !args.library_reference_id.as_ref().is_some_and(|id| {
                        Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == *id)
                    })))
            || (value.get("attached_image").is_some()
                && (!attachment
                    || args.attached_image != Some(true)
                    || args.library_reference_id.is_some()))
        {
            return Err(invalid());
        }
        Ok(args)
    }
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

#[derive(Clone, Deserialize, Serialize, JsonRpcRequest)]
#[request(method = "_co.grida/media/generate-image", response = Reply)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    route_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image_binding: Option<BindingId>,
    session_id: SessionId,
    call_id: BindingId,
    prompt: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    hosted_call: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_format: Option<ImageFormat>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    chat_output: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    background: Option<Background>,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential: Option<CredentialWitness>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reference_png: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reference_origin: Option<ReferenceOrigin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reference_path: Option<String>,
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

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CredentialWitness {
    nonce: String,
    proof: String,
}

impl std::fmt::Debug for Request {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("DesktopImageGenerationRequest")
    }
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
                let mut structured = json!({"status":"retained", "id":id, "media_type":media_type, "bytes":bytes});
                let (source, message) = match (output_directory, path.as_deref()) {
                    (None, None) if capability == hosted::MediaCapability::Image => (
                        placement::ArtifactSource::Recents,
                        format!("Generated an image and retained it in Desktop Recents (media item {id})."),
                    ),
                    (Some(directory), Some(path))
                        if output_path(directory, path, &id, capability.extension(&media_type))
                            && sha256.as_deref().is_some_and(placement::valid_digest) =>
                    {
                        structured["path"] = json!(path);
                        structured["sha256"] = json!(sha256);
                        (
                            placement::ArtifactSource::Chat,
                            format!("Generated {} {noun} at {path:?} (media item {id}).", capability.article()),
                        )
                    }
                    _ => return ToolOutcome::uncertain(),
                };
                let receipt = if let Some(turn) = placement_turn {
                    let Some(receipt) = sha256.and_then(|sha256| placement::Artifact::new(id, media_type, bytes, sha256, source).and_then(|artifact| artifact.receipt()).ok()) else {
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

struct GenerateImage {
    dispatch: DispatchImage,
    reference: Option<ReferenceScope>,
    attachment: Option<AttachmentScope>,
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

struct ReferenceScope {
    store: Arc<SqliteStore>,
    turn: TurnBinding,
    storage: Arc<RetainedInputs>,
    access: Arc<QuestionAccess>,
    library_scope: Option<super::library::Scope>,
}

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

impl CapabilityExecutor for GenerateImage {
    fn validate(&self, arguments: &Value) -> Result<()> {
        self.parse(arguments).map(|_| ())
    }

    fn recovery_kind(&self) -> RecoveryKind {
        self.dispatch.image_recovery(
            self.dispatch.reference_workflow_enabled()
                && (self.reference.is_some() || self.attachment.is_some()),
        )
    }

    fn invoke(&self, call: CapabilityCall) -> BoxFuture<'_, CapabilityReply> {
        Box::pin(async move {
            let outcome = match self.parse(&call.arguments) {
                Ok(arguments) => self.generate(&call, arguments).await,
                Err(error) => ToolOutcome::failed(&error.code),
            };
            CapabilityReply {
                binding: call.binding,
                outcome,
            }
        })
    }

    fn recover(&self, call: CapabilityCall) -> BoxFuture<'_, CapabilityReply> {
        Box::pin(async move {
            let outcome = match self.parse(&call.arguments) {
                Ok(arguments)
                    if (self.dispatch.edit_enabled()
                        || self.dispatch.reference_workflow_enabled())
                        && (arguments.attached_image.is_some()
                            || arguments.library_reference_id.is_some()) =>
                {
                    let origin = arguments
                        .attached_image
                        .map(|_| ReferenceOrigin::Attachment);
                    self.dispatch.recover_edit(&call, origin).await
                }
                Ok(arguments)
                    if arguments.attached_image.is_none()
                        && arguments.library_reference_id.is_none() =>
                {
                    self.dispatch
                        .recover(&call, hosted::MediaCapability::Image)
                        .await
                }
                _ => ToolOutcome::uncertain(),
            };
            CapabilityReply {
                binding: call.binding,
                outcome,
            }
        })
    }
}

impl GenerateImage {
    fn parse(&self, value: &Value) -> Result<Arguments> {
        let args = Arguments::parse(
            value,
            self.reference.is_some(),
            self.attachment.is_some(),
            self.dispatch.hosted.is_some() && !self.dispatch.use_command,
            self.dispatch.selects_reference_model(),
        )?;
        if self.dispatch.use_command {
            args.require_reference()
        } else {
            Ok(args)
        }
    }

    async fn generate(&self, call: &CapabilityCall, arguments: Arguments) -> ToolOutcome {
        let reference = if arguments.attached_image == Some(true) {
            let Some(scope) = &self.attachment else {
                return ToolOutcome::failed("image_generation_attachment_unavailable");
            };
            let resolved = tokio::select! {
                biased;
                () = call.cancellation.cancelled() => Err(attachment_unavailable()),
                result = scope.read() => result,
            };
            match resolved {
                Ok(png) => Some(ImageReference {
                    kind: edit::SourceKind::Attachment,
                    id: scope.asset.id().as_str().to_owned(),
                    png,
                    path: None,
                    original_png: true,
                }),
                Err(_) => return ToolOutcome::failed("image_generation_attachment_unavailable"),
            }
        } else if let Some(id) = arguments.library_reference_id {
            let Some(scope) = &self.reference else {
                return ToolOutcome::failed("image_generation_reference_unavailable");
            };
            let resolved = tokio::select! {
                biased;
                () = call.cancellation.cancelled() => Err(reference_unavailable()),
                result = scope.read(id.clone()) => result,
            };
            match resolved {
                Ok((png, original_png)) => Some(ImageReference {
                    kind: edit::SourceKind::Library,
                    id,
                    png,
                    path: None,
                    original_png,
                }),
                Err(error) if error.code == "library_reference_unsupported" => {
                    return ToolOutcome::failed(&error.code);
                }
                Err(_) => return ToolOutcome::failed("image_generation_reference_unavailable"),
            }
        } else {
            None
        };
        self.dispatch
            .generate(
                call,
                arguments.prompt,
                arguments.background,
                reference,
                ImageOverrides {
                    model: arguments.model,
                    format: arguments.output_format,
                },
            )
            .await
    }
}

impl DispatchImage {
    fn selects_reference_model(&self) -> bool {
        self.edit_enabled() || (self.use_reference_command && self.reference_workflow_enabled())
    }

    fn image_recovery(&self, reference_workflow: bool) -> RecoveryKind {
        if reference_workflow || self.edit_enabled() || (self.hosted.is_some() && !self.use_command)
        {
            RecoveryKind::Reconcile
        } else {
            RecoveryKind::Unavailable
        }
    }

    async fn generate(
        &self,
        call: &CapabilityCall,
        prompt: String,
        background: Option<Background>,
        reference: Option<ImageReference>,
        overrides: ImageOverrides,
    ) -> ToolOutcome {
        let reference = match reference {
            Some(reference) if self.edit_enabled() || self.reference_workflow_enabled() => {
                return self
                    .edit(call, prompt, overrides.model, background, reference)
                    .await;
            }
            other => other,
        };
        let (route_id, image_binding, credential) = match &self.owner.source {
            ImageSource::Independent { .. } => (None, Some(self.owner.binding.clone()), None),
            ImageSource::Legacy {
                route_id,
                transport,
            } => {
                let nonce = Uuid::new_v4().simple().to_string();
                let proof = tokio::select! {
                    biased;
                    () = call.cancellation.cancelled() => None,
                    result = transport.desktop_image_credential_proof(&nonce) => result.ok(),
                };
                let Some(proof) = proof else {
                    return ToolOutcome::failed("desktop_image_generation_unavailable");
                };
                (*route_id, None, Some(CredentialWitness { nonce, proof }))
            }
        };
        if call.cancellation.is_cancelled() || call.deadline <= Instant::now() {
            return ToolOutcome::failed("desktop_image_generation_unavailable");
        };
        let client = self
            .owner
            .connection
            .0
            .lock()
            .unwrap()
            .as_ref()
            .filter(|connection| {
                let allowed = match reference.as_ref().map(|reference| reference.kind) {
                    Some(edit::SourceKind::Library) => connection.references,
                    Some(edit::SourceKind::Attachment) => connection.attachment_references,
                    Some(edit::SourceKind::Workspace) => connection.workspace_references,
                    None => true,
                };
                allowed && (self.placement_turn.is_none() || connection.placement)
            })
            .map(|connection| connection.client.clone());
        let Some(connection) = client else {
            return ToolOutcome::failed("desktop_image_generation_unavailable");
        };
        let (reference_png, reference_origin, reference_path) =
            reference.map_or((None, None, None), |reference| {
                let origin = match reference.kind {
                    edit::SourceKind::Library => None,
                    edit::SourceKind::Attachment => Some(ReferenceOrigin::Attachment),
                    edit::SourceKind::Workspace => Some(ReferenceOrigin::Workspace),
                };
                (Some(reference.png), origin, reference.path)
            });
        let hosted_call = self.hosted.is_some() && reference_png.is_none();
        let call_id = if hosted_call {
            let Some(operation) = &call.operation else {
                return ToolOutcome::failed("desktop_image_generation_unavailable");
            };
            let Ok(id) = BindingId::new(operation.as_str()) else {
                return ToolOutcome::failed("desktop_image_generation_unavailable");
            };
            id
        } else {
            call.binding.id.clone()
        };
        let request = Request {
            route_id,
            image_binding,
            session_id: self.session.clone(),
            call_id,
            prompt,
            hosted_call,
            model: overrides.model,
            output_format: overrides.format,
            chat_output: self.output_directory.is_some(),
            background,
            credential,
            reference_png,
            reference_origin,
            reference_path,
        };
        let dispatch = async { connection.send_request(request).block_task().await };
        let reply = if hosted_call {
            self.hosted_reply(call, false, dispatch).await
        } else {
            tokio::select! {
            biased;
                () = call.cancellation.cancelled() => Reply::Uncertain,
                reply = dispatch => reply.unwrap_or(Reply::Uncertain),
            }
        };
        reply.outcome(
            self.placement_turn.as_ref(),
            reference_origin,
            self.output_directory.as_deref(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn accepted_images_keep_their_legacy_offer_when_chat_outputs_are_configured() {
        use crate::{
            ProviderOptions, ProviderProtocol, launch_permissions::load_permission_profile,
        };
        use agent_client_protocol::{Agent, Channel};
        use agent_kit_core::{ChangeId, ModelId};
        use agent_kit_sessions::{SessionStore, Submission};
        use sha2::{Digest, Sha256};
        use std::fs;
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

        async fn capture(host: &Host, session: &SessionId, id: &str) -> Submission {
            let request = super::super::PromptRequest {
                id: ChangeId::new(id).unwrap(),
                session: session.clone(),
                parts: vec![PromptPart::Text {
                    text: "Generate an image.".into(),
                }],
                questions: false,
                question_batches: false,
                operating_regime: None,
                effort: None,
                reasoning: None,
            };
            let view = host.store.inspect(session.clone()).await.unwrap();
            let policy = host.submission_policy(&request, false).unwrap();
            host.capture_input(&view, request.id, request.parts, policy)
                .await
                .unwrap()
        }

        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        let cwd = root.join("project");
        let state = root.join("state");
        let temporary = root.join("commands");
        let outputs = root.join("outputs");
        let private = root.join("private");
        for path in [&cwd, &state, &temporary, &outputs, &private] {
            fs::DirBuilder::new().mode(0o700).create(path).unwrap();
        }
        let executable = Path::new("/usr/bin/true").canonicalize().unwrap();
        let launcher = json!({"path": executable, "sha256": Sha256::digest(fs::read(&executable).unwrap()).as_slice()});
        let mut command =
            json!({"helper": launcher, "runtimePaths": [], "temporaryParent": temporary});
        if cfg!(target_os = "linux") {
            command["bubblewrap"] = launcher;
        }
        let profile_file = private.join("profile.json");
        fs::write(
            &profile_file,
            json!({
                "version": 1, "workspace": "work", "revision": "selected", "primary": "project",
                "directories": [{"id": "project", "name": "Project", "path": cwd,
                    "generation": "original", "read": "allow", "commandRead": "allow"}],
                "command": command,
            })
            .to_string(),
        )
        .unwrap();
        fs::set_permissions(&profile_file, fs::Permissions::from_mode(0o600)).unwrap();
        let profile = load_permission_profile(&profile_file, &state, None).unwrap();
        let (transport, _peer) = Channel::duplex();
        Agent
            .v1()
            .connect_with(transport, async |client| {
                let mut host = Host::open(
                    &state,
                    Some(ProviderOptions {
                        endpoint: "http://127.0.0.1:9/v1".into(),
                        protocol: ProviderProtocol::OpenAiCompatible,
                        model: ModelId::new("fixture-text").unwrap(),
                        credential_env: None,
                        credential_home: None,
                        max_output_tokens: 1024,
                        compatible_output_limit_field: None,
                        llama_cpp_input_count: false,
                        reasoning: false,
                    }),
                )
                .unwrap()
                .with_permission_profile(profile.clone());
                let owner = DesktopImageGeneration {
                    binding: BindingId::new("original-image-route").unwrap(),
                    connection: ImageConnection::default(),
                    source: ImageSource::Independent {
                        references: false,
                        hosted: None,
                    },
                };
                owner.connection.attach(DesktopConnection {
                    client,
                    references: false,
                    placement: false,
                    attachment_references: false,
                    workspace_references: false,
                    hosted_calls: false,
                    command_host: false,
                    authored_image_turn: false,
                    image_edit: false,
                    image_edit_recovery: false,
                });
                host.desktop_image_generation = Some(owner);
                let session = host.new_session(cwd.clone()).await.unwrap();
                let legacy = capture(&host, &session, "legacy").await;
                assert!(
                    serde_json::from_slice::<Value>(legacy.payload.bytes())
                        .unwrap()
                        .get("chat_image_output")
                        .is_none()
                );
                let binding = TurnBinding {
                    session: session.clone(),
                    turn: TurnId::new("fixture-turn").unwrap(),
                    epoch: 1,
                };
                let prepare = |host: &Host, input: &Submission| -> Result<Prepared> {
                    Ok(host
                        .prepare_input(
                            host.execution().unwrap(),
                            &session,
                            &cwd,
                            input,
                            None,
                            false,
                            super::super::InputAuthority::RequireCaptured,
                        )?
                        .image_generation
                        .unwrap())
                };
                let offer = |host: &Host, input: &Submission| {
                    let prepared = prepare(host, input)?;
                    let image = prepared.owner.tool_host(
                        &binding,
                        None,
                        None,
                        None,
                        None,
                        prepared.dispatch(host, &binding),
                    )?;
                    image.grant(&ToolId::new(TOOL)?)?.describe()?.tool.offer()
                };
                let old_offer = offer(&host, &legacy).unwrap();
                assert_eq!(old_offer.version, TEXT_VERSION);
                let upgraded = host.clone().with_permission_profile(Arc::new(
                    (*profile)
                        .clone()
                        .with_generated_output_root(outputs)
                        .unwrap(),
                ));
                assert_eq!(offer(&upgraded, &legacy).unwrap(), old_offer);
                let current = capture(&upgraded, &session, "current").await;
                assert_eq!(
                    offer(&upgraded, &current).unwrap().version,
                    TEXT_VERSION + CHAT_OUTPUT_VERSION_OFFSET
                );
                let mut prepared = prepare(&upgraded, &current).unwrap();
                prepared.owner.source = ImageSource::Independent {
                    references: true,
                    hosted: Some(HostedMedia {
                        image: None,
                        video: false,
                        command_host: true,
                        edit: false,
                        reference_workflow: false,
                    }),
                };
                assert_eq!(
                    prepared.command_host(&binding).err().unwrap().code,
                    "fx_command_host_unavailable"
                );
                for (command, recovery) in [
                    (false, RecoveryKind::Reconcile),
                    (true, RecoveryKind::Unavailable),
                ] {
                    prepared.use_command = command;
                    let reference = ReferenceScope {
                        store: upgraded.store.clone(),
                        turn: binding.clone(),
                        storage: Arc::new(RetainedInputs::open(&state).unwrap()),
                        access: upgraded.execution().unwrap().questions.clone(),
                        library_scope: None,
                    };
                    let tools = prepared
                        .owner
                        .tool_host(
                            &binding,
                            Some(reference),
                            None,
                            None,
                            None,
                            prepared.dispatch(&upgraded, &binding),
                        )
                        .unwrap();
                    let grant = tools.grant(&ToolId::new(TOOL).unwrap()).unwrap();
                    assert_eq!(grant.describe().unwrap().tool.recovery, recovery);
                }
                assert_eq!(
                    offer(&host, &current).unwrap_err().code,
                    "generated_output_unavailable"
                );

                let mut editing = upgraded.clone();
                editing.desktop_image_generation = None;
                for (input, expected) in [(legacy, false), (current, true)] {
                    upgraded
                        .store
                        .submit(session.clone(), input.clone())
                        .await
                        .unwrap();
                    let view = editing.store.inspect(session.clone()).await.unwrap();
                    let old =
                        super::super::decode_input::<super::super::StoredPrompt>(&input).unwrap();
                    let replacement = ChangeId::new(format!("edited-{}", input.id)).unwrap();
                    editing
                        .edit_queue(
                            session.clone(),
                            ChangeId::new(format!("replace-{}", input.id)).unwrap(),
                            view.revision,
                            super::super::QueueEdit::Replace {
                                input: input.id,
                                replacement: replacement.clone(),
                                parts: vec![PromptPart::Text {
                                    text: "Generate another image.".into(),
                                }],
                                questions: false,
                                question_batches: false,
                            },
                        )
                        .await
                        .unwrap();
                    let edited = upgraded
                        .store
                        .input(session.clone(), replacement)
                        .await
                        .unwrap()
                        .unwrap();
                    let captured =
                        super::super::decode_input::<super::super::StoredPrompt>(&edited.input)
                            .unwrap();
                    assert_eq!(
                        captured.desktop_image_generation,
                        old.desktop_image_generation
                    );
                    assert_eq!(captured.chat_image_output, expected);
                    assert_eq!(
                        offer(&upgraded, &edited.input).unwrap().version,
                        TEXT_VERSION
                            + if expected {
                                CHAT_OUTPUT_VERSION_OFFSET
                            } else {
                                0
                            }
                    );
                }
                Ok(())
            })
            .await
            .unwrap();
    }

    #[test]
    fn accepts_only_bounded_prompt_and_background_intent() {
        let accepted = Arguments::parse(
            &json!({"prompt":"Build a tile", "background":"transparent"}),
            false,
            false,
            false,
            false,
        )
        .unwrap();
        let request = Request {
            route_id: None,
            image_binding: None,
            session_id: SessionId::new("fixture-session").unwrap(),
            call_id: BindingId::new("fixture-call").unwrap(),
            prompt: accepted.prompt,
            hosted_call: false,
            model: None,
            output_format: None,
            chat_output: false,
            background: accepted.background,
            credential: Some(CredentialWitness {
                nonce: "a".repeat(32),
                proof: "b".repeat(64),
            }),
            reference_png: None,
            reference_origin: None,
            reference_path: None,
        };
        assert_eq!(
            serde_json::to_value(request).unwrap(),
            json!({"sessionId":"fixture-session", "callId":"fixture-call", "prompt":"Build a tile", "background":"transparent", "credential":{"nonce":"a".repeat(32),"proof":"b".repeat(64)}})
        );
        for input in [
            json!({"prompt":"  "}),
            json!({"prompt":"é".repeat(MAX_PROMPT_BYTES / 2 + 1)}),
            json!({"prompt":"Build a tile", "background":"inherit"}),
            json!({"prompt":"Build a tile", "model":"other"}),
            json!({"prompt":"Build a tile", "references":["/tmp/reference.png"]}),
        ] {
            assert!(Arguments::parse(&input, false, false, false, false).is_err());
        }
    }

    #[test]
    fn command_hosted_reference_tool_requires_exactly_one_available_reference() {
        let parse =
            |value: Value| Arguments::parse(&value, true, true, false, false)?.require_reference();
        let text = json!({"prompt":"Draw a map"});
        assert!(parse(text.clone()).is_err());
        let mut attached = text.clone();
        attached["attached_image"] = true.into();
        assert!(parse(attached.clone()).is_ok());
        let mut selected = text;
        selected["library_reference_id"] = json!("d365c5fb-5833-48e9-a081-ae6d52c9b49c");
        assert!(parse(selected.clone()).is_ok());
        attached["library_reference_id"] = selected["library_reference_id"].clone();
        assert!(parse(attached).is_err());
        selected["model"] = "another-model".into();
        assert!(parse(selected).is_err());
    }

    #[test]
    fn reference_requires_negotiated_authority_and_a_canonical_catalog_id() {
        let id = "d365c5fb-5833-48e9-a081-ae6d52c9b49c";
        let args = json!({"prompt":"Use this selected image", "library_reference_id":id});
        assert!(Arguments::parse(&args, false, false, false, false).is_err());
        assert_eq!(
            Arguments::parse(&args, true, false, false, false)
                .unwrap()
                .library_reference_id
                .as_deref(),
            Some(id)
        );
        for invalid in [
            json!(null),
            json!(id.to_uppercase()),
            json!("https://example.com/image.png"),
            json!("/workspace/image.png"),
        ] {
            let args = json!({"prompt":"Use this selected image", "library_reference_id":invalid});
            assert!(Arguments::parse(&args, true, false, false, false).is_err());
        }
    }

    #[test]
    fn attachment_reference_requires_the_exact_current_input_and_explicit_source_choice() {
        let session = SessionId::new("fixture-session").unwrap();
        let asset: AssetRef = serde_json::from_value(json!({
            "owner":session, "id":"input/fixture", "name":super::super::images::NAME,
            "version":1, "size":128, "digest":([7_u8;32]),
        }))
        .unwrap();
        let part = || PromptPart::RetainedImage {
            asset: asset.clone(),
        };
        assert_eq!(attached_image(&[part()], &session), Some(&asset));
        assert!(attached_image(&[part(), part()], &session).is_none());
        assert!(attached_image(&[part()], &SessionId::new("foreign").unwrap()).is_none());
        let use_attachment = json!({"prompt":"Use this attached image", "attached_image":true});
        assert!(Arguments::parse(&use_attachment, false, true, false, false).is_ok());
        assert!(Arguments::parse(&use_attachment, true, false, false, false).is_err());
        for extra in [
            json!({"attached_image":false}),
            json!({"attached_image":null}),
            json!({"attached_image":true, "library_reference_id":"d365c5fb-5833-48e9-a081-ae6d52c9b49c"}),
        ] {
            let mut args = json!({"prompt":"Use this attached image"});
            args.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            assert!(Arguments::parse(&args, true, true, false, false).is_err());
        }
        let denial =
            Reply::ReferenceDeclined.outcome(None, Some(ReferenceOrigin::Attachment), None);
        assert_eq!(denial.status, OutcomeStatus::Failed);
        assert_eq!(
            denial.structured,
            Some(json!({"status":"reference_declined"}))
        );
        assert_eq!(
            Reply::ReferenceDeclined.outcome(None, None, None).status,
            OutcomeStatus::Uncertain
        );
    }

    #[test]
    fn preserves_generation_and_retention_as_separate_outcomes() {
        let id = "d365c5fb-5833-48e9-a081-ae6d52c9b49c";
        let accepted = serde_json::from_value::<Reply>(
            json!({"kind":"retained", "id":id, "mediaType":"image/png", "bytes":128}),
        )
        .unwrap()
        .outcome(None, None, None);
        assert_eq!(accepted.status, OutcomeStatus::Succeeded);
        assert_eq!(
            accepted.structured,
            Some(json!({"status":"retained", "id":id, "media_type":"image/png", "bytes":128}))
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
