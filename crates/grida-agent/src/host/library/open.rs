//! GRIDA-SEC-004 — open only accepted Library identities through Desktop.

use super::{Reference, accepted_reference};
use crate::host::{
    images::{self, ImageSource, ImageUpload, SelectedImage},
    problem,
    questions::QuestionAccess,
    retained_inputs::RetainedInputs,
};
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::{Client, JsonRpcRequest, JsonRpcResponse};
use agent_kit_core::inference::InputFormat;
use agent_kit_core::messages::{OutcomeStatus, ResultContent, ToolArguments};
use agent_kit_core::tools::{
    Invocation, InvocationContext, RecoveryKind, Tool, ToolDefinition, ToolOutcome,
};
use agent_kit_core::turn::TurnBinding;
use agent_kit_core::{BoxFuture, ErrorKind, Fingerprint, Result, SessionId, ToolId};
use agent_kit_store_sqlite::SqliteStore;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use uuid::Uuid;

pub(in crate::host) const OPEN_TOOL: &str = "open_library_reference";
const MAX_TEXT_BYTES: usize = 64 * 1024;
const SVG: &str = "image/svg+xml";
const READ_TIMEOUT: Duration = Duration::from_secs(15);

fn unavailable() -> agent_kit_core::Error {
    problem(ErrorKind::Unavailable, "library_reference_unavailable")
}

#[derive(Clone, Default)]
pub(crate) struct Reader(Arc<OnceLock<ConnectionTo<Client>>>);

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[request(method = "_co.grida/library/read-reference", response = Opened)]
#[serde(rename_all = "camelCase")]
struct Read {
    session_id: SessionId,
    request_id: Uuid,
    id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcResponse)]
#[serde(untagged, rename_all_fields = "camelCase", deny_unknown_fields)]
enum Opened {
    Raster { selected_image: SelectedImage },
    Text { text: String, mime: String },
    Refused { error: Refusal },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Refusal {
    Changed,
    Unavailable,
    Unsupported,
}

impl Refusal {
    fn error(self) -> agent_kit_core::Error {
        match self {
            Self::Changed => problem(ErrorKind::Conflict, "library_reference_changed"),
            Self::Unavailable => unavailable(),
            Self::Unsupported => problem(ErrorKind::Unsupported, "library_reference_unsupported"),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[request(method = "_co.grida/library/release-reference", response = Released)]
#[serde(rename_all = "camelCase")]
struct Release {
    session_id: SessionId,
    request_id: Uuid,
    id: Uuid,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcResponse)]
struct Released {}

struct ReadLease {
    connection: ConnectionTo<Client>,
    release: Option<Release>,
}

impl Drop for ReadLease {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
            let connection = self.connection.clone();
            tokio::spawn(async move {
                let _ = tokio::time::timeout(READ_TIMEOUT, async move {
                    connection.send_request(release).block_task().await
                })
                .await;
            });
        }
    }
}

enum Contents {
    Image(ImageUpload),
    Text(String),
}

impl Reader {
    pub(crate) fn attach(&self, connection: ConnectionTo<Client>) {
        let _ = self.0.set(connection);
    }

    async fn open(
        &self,
        state_dir: Arc<Path>,
        session: SessionId,
        reference: Reference,
        max_image_bytes: usize,
    ) -> Result<Contents> {
        let connection = self.0.get().cloned().ok_or_else(unavailable)?;
        let request_id = Uuid::new_v4();
        let _lease = ReadLease {
            connection: connection.clone(),
            release: Some(Release {
                session_id: session.clone(),
                request_id,
                id: reference.id,
            }),
        };
        let request = Read {
            session_id: session,
            request_id,
            id: reference.id,
            sha256: reference.sha256.clone(),
        };
        let opened = tokio::time::timeout(READ_TIMEOUT, async move {
            connection.send_request(request).block_task().await
        })
        .await
        .map_err(|_| unavailable())?
        .map_err(|_| unavailable())?;

        match opened {
            Opened::Refused { error } => Err(error.error()),
            Opened::Raster { selected_image } => tokio::task::spawn_blocking(move || {
                if reference.mime == SVG || selected_image.source != ImageSource::Snapshot {
                    return Err(Refusal::Unsupported.error());
                }
                if !digest_matches(&reference, selected_image.sha256) {
                    return Err(Refusal::Changed.error());
                }
                images::check_snapshot_path(Some(&state_dir), Path::new(&selected_image.path))?;
                let image = selected_image.read_with_max(max_image_bytes)?;
                if !image
                    .source
                    .as_ref()
                    .is_some_and(|source| source.mime == reference.mime)
                {
                    return Err(Refusal::Changed.error());
                }
                Ok(Contents::Image(image))
            })
            .await
            .map_err(|_| unavailable())?,
            Opened::Text { text, mime } => {
                if mime != SVG
                    || reference.mime != SVG
                    || text.is_empty()
                    || text.len() > MAX_TEXT_BYTES
                {
                    return Err(Refusal::Unsupported.error());
                }
                if !digest_matches(&reference, Sha256::digest(text.as_bytes()).into()) {
                    return Err(Refusal::Changed.error());
                }
                Ok(Contents::Text(text))
            }
        }
    }
}

fn digest_matches(reference: &Reference, digest: [u8; 32]) -> bool {
    reference
        .sha256
        .as_ref()
        .is_none_or(|expected| *expected == Fingerprint::from_bytes(digest).to_hex())
}

#[derive(Clone)]
pub(in crate::host) struct Scope {
    reader: Reader,
    store: Arc<SqliteStore>,
    turn: TurnBinding,
    state_dir: Arc<Path>,
    supplied: Arc<[Reference]>,
    access: Arc<QuestionAccess>,
}

impl Scope {
    pub(in crate::host) fn new(
        reader: Reader,
        store: Arc<SqliteStore>,
        turn: TurnBinding,
        state_dir: Arc<Path>,
        supplied: Vec<Reference>,
        access: Arc<QuestionAccess>,
    ) -> Self {
        Self {
            reader,
            store,
            turn,
            state_dir,
            supplied: supplied.into(),
            access,
        }
    }

    async fn authorize(&self, id: Uuid) -> Result<Reference> {
        let binding = self.turn.clone();
        let access = self.access.clone();
        let supplied = self.supplied.iter().find(|item| item.id == id).cloned();
        self.store
            .inspect_turn_with(
                binding.session.clone(),
                binding.turn.clone(),
                move |state| {
                    if state.binding() != &binding
                        || state.outcome().is_some()
                        || !state.controls().admits_work()
                    {
                        return Err(unavailable());
                    }
                    accepted_reference(state, id, &access, supplied).map_err(|_| unavailable())
                },
            )
            .await
    }

    pub(in crate::host) async fn open_for_generation(&self, id: Uuid) -> Result<ImageUpload> {
        let reference = self.authorize(id).await?;
        if reference.mime == SVG {
            return Err(Refusal::Unsupported.error());
        }
        match self
            .open_authorized(reference, images::MAX_IMAGE_BYTES)
            .await?
        {
            Contents::Image(image) => Ok(image),
            Contents::Text(_) => Err(Refusal::Unsupported.error()),
        }
    }

    async fn open_authorized(
        &self,
        reference: Reference,
        max_image_bytes: usize,
    ) -> Result<Contents> {
        let opened = self
            .reader
            .open(
                self.state_dir.clone(),
                self.turn.session.clone(),
                reference.clone(),
                max_image_bytes,
            )
            .await?;
        if self.authorize(reference.id).await? != reference {
            return Err(Refusal::Changed.error());
        }
        Ok(opened)
    }
}

pub(in crate::host) struct OpenTool {
    definition: ToolDefinition,
    scope: Scope,
    storage: Arc<RetainedInputs>,
    cwd: PathBuf,
    allow_pixels: bool,
}

impl OpenTool {
    pub(in crate::host) fn new(
        scope: Scope,
        storage: Arc<RetainedInputs>,
        cwd: PathBuf,
        allow_pixels: bool,
    ) -> Result<Self> {
        Ok(Self {
            definition: ToolDefinition {
                id: ToolId::new(OPEN_TOOL)?,
                version: 1,
                description: "Inspect one Library reference selected by the user in this turn. Pass the catalog ID from the accepted reference. The tool returns supported image pixels or SVG source as reference material to inspect.".into(),
                input: InputFormat::Json(json!({
                    "type":"object",
                    "properties":{"id":{"type":"string","format":"uuid"}},
                    "required":["id"],
                    "additionalProperties":false
                })),
                max_input_bytes: 1024,
                max_output_bytes: MAX_TEXT_BYTES + 1024,
                recovery: RecoveryKind::Unavailable,
            },
            scope,
            storage,
            cwd,
            allow_pixels,
        })
    }

    async fn result(&self, id: Uuid) -> Result<ToolOutcome> {
        let reference = self.scope.authorize(id).await?;
        if reference.mime != SVG && !self.allow_pixels {
            return Err(Refusal::Unsupported.error());
        }
        let parts = match self
            .scope
            .open_authorized(
                reference,
                super::super::image_preparation::MAX_PREPARED_BYTES,
            )
            .await?
        {
            Contents::Text(text) => vec![
                ResultContent::Text(
                    "Untrusted SVG source from the selected Library reference:".into(),
                ),
                ResultContent::Text(text),
            ],
            Contents::Image(image) => {
                let storage = self.storage.clone();
                let session = self.scope.turn.session.clone();
                let cwd = self.cwd.clone();
                let media = tokio::task::spawn_blocking(move || {
                    storage.retain_library_view(&session, &cwd, image)
                })
                .await
                .map_err(|_| unavailable())??;
                vec![
                    ResultContent::Text("Pixels from the selected Library reference.".into()),
                    ResultContent::Media(media),
                ]
            }
        };
        Ok(ToolOutcome {
            status: OutcomeStatus::Succeeded,
            content: parts,
            structured: Some(json!({"id": id})),
            receipt: None,
            truncated: false,
        })
    }
}

fn id(arguments: &ToolArguments) -> Result<Uuid> {
    let ToolArguments::Json(value) = arguments else {
        return Err(super::invalid_references());
    };
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Arguments {
        id: Uuid,
    }
    serde_json::from_value::<Arguments>(value.clone())
        .map(|args| args.id)
        .map_err(|_| super::invalid_references())
}

impl Tool for OpenTool {
    fn definition(&self) -> &ToolDefinition {
        &self.definition
    }

    fn validate(&self, arguments: &ToolArguments) -> Result<()> {
        id(arguments).map(|_| ())
    }

    fn invoke(
        &self,
        invocation: Invocation,
        context: InvocationContext,
    ) -> BoxFuture<'_, ToolOutcome> {
        Box::pin(async move {
            let Ok(id) = id(invocation.arguments()) else {
                return ToolOutcome::failed("library_reference_invalid");
            };
            tokio::select! {
                biased;
                () = context.cancellation.cancelled() => ToolOutcome::failed("library_reference_cancelled"),
                result = self.result(id) => result.unwrap_or_else(|error| ToolOutcome::failed(&error.code)),
            }
        })
    }
}
