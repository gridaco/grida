//! GRIDA-SEC-004 — ordinary saved conversations. The private stdio launcher
//! binds workspace membership. Neither an ID nor the text of a tool call can
//! select a writer, identify its sender, or grant permission to deliver.
mod delivery;
mod lifecycle;
mod reader;
mod schema;
mod tools;
mod wait;

use super::*;
use agent_client_protocol::{Client, JsonRpcRequest, v1::ConnectionTo};
use agent_kit_core::messages::DeliveryOrigin;
use agent_kit_core::turn::TurnBinding;
use agent_kit_core::{ConversationOwnerId, DeliveryId};
pub(crate) use delivery::received_text;
pub(super) use delivery::{Creation, Delivered};
pub(crate) use schema::Read as ChatRead;
use schema::*;
pub(crate) use schema::{MAX_MESSAGE_BYTES, Query, Write, output_bytes};
use serde_json::{Value, json};
pub(super) use tools::{Access, Offer};

pub(crate) const CAPABILITY: &str = "co.grida/chat/coordination";
pub(crate) const ROUTES: &str = "co.grida/chat/routes";
pub(crate) const ROOTS: &str = "co.grida/chat/workspaces";
pub(crate) const LIFECYCLE: &str = "co.grida/chat/lifecycle";

pub(crate) fn is_tool(name: &str) -> bool {
    matches!(name, LIST | READ | CREATE | SEND | WAIT) || LIFECYCLE_TOOLS.contains(&name)
}

/// The direct terminal host can admit multiple directories in its one store.
/// A supervised workspace uses a connection-bound router for all other stores.
pub(super) struct Connection {
    roots: BTreeMap<PathBuf, ConversationOwnerId>,
    supervisor: Option<ConnectionTo<Client>>,
    manual_approval: bool,
    lifecycle: bool,
    questions: (bool, bool),
}

fn denied() -> Error {
    problem(ErrorKind::Unavailable, "chat_scope_unavailable")
}
fn stale() -> Error {
    problem(ErrorKind::Conflict, "chat_view_changed_restart")
}
fn invalid_cursor() -> Error {
    problem(ErrorKind::InvalidInput, "invalid_chat_cursor")
}
fn too_large() -> Error {
    problem(ErrorKind::LimitExceeded, "chat_metadata_too_large")
}

#[derive(Clone)]
struct Workspace {
    cwd: PathBuf,
    state_dir: Arc<Path>,
    owner: ConversationOwnerId,
}

impl Workspace {
    fn new(cwd: PathBuf, state_dir: Arc<Path>) -> Result<Self> {
        crate::workspace::validate_absolute(&cwd)?;
        if canonical_workspace(&cwd)?.as_os_str() != cwd.as_os_str()
            || cwd.to_str().is_none_or(|s| s.chars().any(char::is_control))
        {
            return Err(denied());
        }
        let owner = owner_id(&cwd, &state_dir)?;
        Ok(Self {
            cwd,
            state_dir,
            owner,
        })
    }

    fn check_owner(&self, id: Option<&ConversationOwnerId>) -> Result<()> {
        if id.is_some_and(|id| id != &self.owner) {
            return Err(denied());
        }
        Ok(())
    }

    fn recheck(&self) -> Result<()> {
        if canonical_workspace(&self.cwd)? != self.cwd
            || owner_id(&self.cwd, &self.state_dir)? != self.owner
        {
            return Err(denied());
        }
        Ok(())
    }
}

/// A directory or store replaced at the same spelling cannot inherit a
/// connection's admission. A new, empty catalog may not have a database yet.
fn owner_id(cwd: &Path, state_dir: &Path) -> Result<ConversationOwnerId> {
    #[cfg(unix)]
    fn identity(path: &Path) -> Result<Option<Fingerprint>> {
        use std::os::unix::fs::MetadataExt;
        let meta = match std::fs::symlink_metadata(path) {
            Ok(meta) if !meta.is_symlink() => meta,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            _ => return Err(denied()),
        };
        Fingerprint::of(&(meta.dev(), meta.ino(), meta.created().ok())).map(Some)
    }
    let basis = ("workspace-owner-v1", state_dir, cwd);
    #[cfg(unix)]
    let basis = (
        basis,
        identity(cwd)?.ok_or_else(denied)?,
        identity(&state_dir.join(DATABASE_FILE))?,
    );
    ConversationOwnerId::new(Fingerprint::of(&basis)?.to_hex())
}

impl Host {
    pub(crate) fn attach_chat_scope(
        &self,
        roots: Vec<PathBuf>,
        supervisor: Option<ConnectionTo<Client>>,
        manual_approval: bool,
        questions: (bool, bool),
        lifecycle: bool,
    ) -> Result<()> {
        if roots.is_empty() || roots.len() > 256 || (supervisor.is_some() && roots.len() != 1) {
            return Err(denied());
        }
        let state = self.state_dir.clone().ok_or_else(denied)?;
        let mut checked = BTreeMap::new();
        for root in roots {
            let space = Workspace::new(root, state.clone())?;
            if checked.insert(space.cwd, space.owner).is_some() {
                return Err(denied());
            }
        }
        self.chats
            .set(Connection {
                roots: checked,
                supervisor,
                manual_approval,
                lifecycle,
                questions,
            })
            .map_err(|_| denied())
    }

    fn chat_workspace(&self, cwd: &Path) -> Result<Workspace> {
        let connection = self.chats.get().ok_or_else(denied)?;
        let owner = connection.roots.get(cwd).ok_or_else(denied)?;
        let space = Workspace::new(cwd.to_owned(), self.state_dir.clone().ok_or_else(denied)?)?;
        space.check_owner(Some(owner))?;
        Ok(space)
    }

    pub(crate) fn verify_chat_owner(&self, cwd: &Path, owner: &ConversationOwnerId) -> Result<()> {
        self.chat_workspace(cwd)?.check_owner(Some(owner))
    }

    pub(crate) async fn query_chat(&self, cwd: PathBuf, query: Query) -> Result<Value> {
        let workspace = self.chat_workspace(&cwd)?;
        let result = inspect_workspace(workspace, query).await?;
        self.chat_workspace(&cwd)?;
        Ok(result)
    }

    /// A local title helps match a named destination to the retained ID. Use
    /// the ordinary read boundary and never look in a different owner's store.
    pub(super) async fn delivery_review_title(
        &self,
        cwd: &Path,
        thread: Option<&SessionId>,
        owner: Option<&ConversationOwnerId>,
    ) -> Option<String> {
        let read = Read {
            thread_id: thread?.clone(),
            owner_id: Some(owner?.clone()),
            metadata_only: true,
            include_catalog_revision: false,
            cwd: None,
            turn_limit: None,
            turn_cursor: None,
            item_limit: None,
            item_cursor: None,
            include_outputs: false,
            output_limit: None,
        };
        let row = self
            .query_chat(cwd.to_owned(), Query::Read(read))
            .await
            .ok()?;
        row["title"].as_str().map(str::to_owned)
    }
}

pub(crate) async fn query_catalog(cwd: PathBuf, state_dir: PathBuf, query: Query) -> Result<Value> {
    inspect_workspace(Workspace::new(cwd, state_dir.into())?, query).await
}

pub(crate) fn catalog_receipt(state_dir: &Path, mutation: Mutation) -> Result<Value> {
    let space = Workspace::new(mutation.cwd.clone(), state_dir.into())?;
    let reply = mutation.catalog_receipt(&space)?;
    space.recheck()?;
    Ok(reply)
}

async fn inspect_workspace(workspace: Workspace, query: Query) -> Result<Value> {
    query.validate()?;
    if query.cwd().is_some_and(|cwd| cwd != workspace.cwd) {
        return Err(denied());
    }
    tokio::task::spawn_blocking(move || {
        let result = reader::query(&workspace, query)?;
        workspace.recheck()?;
        Ok(result)
    })
    .await
    .map_err(|_| denied())?
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Mutation {
    pub cwd: PathBuf,
    pub request_id: ChangeId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<DeliveryOrigin>,
    pub write: Write,
    /// Supplied by the destination's trusted supervisor for new chats only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_selection: Option<ChatSelection>,
}

impl std::fmt::Debug for Mutation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChatMutation")
            .field("request_id", &self.request_id)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Caller {
    cwd: PathBuf,
    session_id: SessionId,
    turn_id: TurnId,
    operation_id: OperationId,
}

#[derive(Clone, Serialize, Deserialize, JsonRpcRequest)]
#[request(method="_co.grida/chat/route",response=Value)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Route {
    caller: Caller,
    cwd: PathBuf,
    request: RouteRequest,
}

impl std::fmt::Debug for Route {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ChatRoute")
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum RouteRequest {
    Query { query: Query },
    Deliver { mutation: Mutation },
    Receipt { mutation: Mutation },
}

impl RouteRequest {
    /// Check a supervisor's reply against the request retained by the turn.
    /// A mismatched write reply is a lost acknowledgement, never a retry.
    fn matches_reply(&self, cwd: &Path, value: &Value) -> Result<bool> {
        if value["cwd"] != json!(cwd) || !value["ownerId"].as_str().is_some_and(|s| !s.is_empty()) {
            return Ok(false);
        }
        let addressed = |owner: &Option<ConversationOwnerId>, id: &SessionId| {
            value["threadId"] == json!(id)
                && owner.as_ref().is_none_or(|o| value["ownerId"] == json!(o))
        };
        Ok(match self {
            Self::Query { query } => match query {
                Query::List(q) => value["archived"] == q.archived && value["threads"].is_array(),
                Query::Read(q) => addressed(&q.owner_id, &q.thread_id),
                Query::Status(q) => {
                    addressed(&q.owner_id, &q.thread_id)
                        && value["inputId"] == json!(q.input_id)
                        && value["cursor"].is_string()
                }
            },
            Self::Deliver { mutation } | Self::Receipt { mutation } => {
                let selected = match &mutation.write {
                    Write::Send(q) => addressed(&q.owner_id, &q.thread_id),
                    Write::Create(_) => true,
                };
                selected && mutation.matches_reply(value)?
            }
        })
    }
}

impl Access {
    async fn require_caller(&self) -> Result<TurnView> {
        let turn = self.bound_caller().await?;
        if !turn.controls.admits_work() {
            return Err(problem(ErrorKind::InvalidState, "chat_caller_interrupted"));
        }
        Ok(turn)
    }

    // A stop closes admission immediately. The same running operation can
    // still account for an input it already dispatched during settlement.
    async fn bound_caller(&self) -> Result<TurnView> {
        let host = &self.host;
        self.workspace.recheck()?;
        let current = host.store.inspect(self.binding.session.clone()).await?;
        let config = session_configuration(&current)?;
        let Some(turn) = current.current.filter(|turn| {
            turn.binding == self.binding && turn.disposition == TurnDisposition::Running
        }) else {
            return Err(problem(ErrorKind::InvalidState, "chat_caller_interrupted"));
        };
        if config.cwd != self.workspace.cwd
            || config.subagent.is_some()
            || config.worker.is_some()
            || config.side.as_ref().map(|s| &s.parent) != self.parent.as_ref()
        {
            return Err(denied());
        }
        if self.parent.is_none()
            && host.store.catalog_entry(current.session).await?.bucket == catalog::ARCHIVED
        {
            return Err(denied());
        }
        Ok(turn)
    }

    fn resolve(&self, requested: Option<&Path>) -> Result<PathBuf> {
        let cwd = requested.unwrap_or(&self.workspace.cwd);
        if self.parent.is_some() && cwd != self.workspace.cwd {
            return Err(denied());
        }
        if self.supervisor().is_none() {
            self.host.chat_workspace(cwd)?;
        }
        Ok(cwd.to_owned())
    }

    fn supervisor(&self) -> Option<&ConnectionTo<Client>> {
        self.host.chats.get()?.supervisor.as_ref()
    }

    async fn route(
        &self,
        operation: &OperationId,
        cwd: PathBuf,
        request: RouteRequest,
        context: &agent_kit_core::tools::InvocationContext,
    ) -> Result<Value> {
        let unconfirmed = |_| problem(ErrorKind::Uncertain, "chat_delivery_unconfirmed");
        let query = matches!(request, RouteRequest::Query { .. });
        if matches!(request, RouteRequest::Receipt { .. }) {
            self.bound_caller().await.map_err(unconfirmed)?;
        } else {
            self.require_caller().await?;
            if context.cancellation.is_cancelled() {
                return Ok(json!({"status":"cancelled"}));
            }
        }
        let result = if let Some(supervisor) = self.supervisor() {
            let caller = Caller {
                cwd: self.workspace.cwd.clone(),
                session_id: self.binding.session.clone(),
                turn_id: self.binding.turn.clone(),
                operation_id: operation.clone(),
            };
            // Leave time inside the operation budget to reconcile one lost
            // acknowledgement, even if the initial request used all its time.
            let timeout = if matches!(request, RouteRequest::Deliver { .. }) {
                60
            } else {
                10
            };
            tokio::time::timeout(Duration::from_secs(timeout), async {
                supervisor
                    .send_request(Route {
                        caller,
                        cwd: cwd.clone(),
                        request: request.clone(),
                    })
                    .block_task()
                    .await
            })
            .await
            .ok()
            .and_then(std::result::Result::ok)
            .filter(|value| request.matches_reply(&cwd, value).unwrap_or(false))
            .ok_or_else(|| {
                if !matches!(request, RouteRequest::Query { .. }) {
                    problem(ErrorKind::Uncertain, "chat_delivery_unconfirmed")
                } else {
                    denied()
                }
            })?
        } else {
            match request {
                RouteRequest::Query { query } => self.host.query_chat(cwd, query).await?,
                RouteRequest::Deliver { mutation } => {
                    let prepared = self.host.prepare_chat(&mutation).await?;
                    let session = mutation.destination()?;
                    if prepared.get("status") != Some(&json!("prepared")) {
                        prepared
                    } else {
                        self.host.commit_chat(mutation, session).await?
                    }
                }
                RouteRequest::Receipt { mutation } => self.host.chat_receipt(&mutation).await?,
            }
        };
        if query {
            self.require_caller().await?;
        } else {
            self.bound_caller().await.map_err(unconfirmed)?;
        }
        Ok(result)
    }
}
