//! GRIDA-SEC-004 — private workspace-owner operations on saved chat IDs.
use super::*;
use crate::acp::observation::{Observation, Retirement};
use crate::host::chats::{CAPABILITY, ChatRead, LIFECYCLE, Query};
use crate::host::{SavedChatOrganization, deletion::SavedChatDeletion, side_chats::SideChats};
use agent_kit_core::ConversationOwnerId;
use agent_kit_store_sqlite::catalog::CatalogEntry;
use serde_json::json;
use std::path::PathBuf;

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[request(method = "_co.grida/chat/lifecycle", response = Value)]
#[serde(rename_all = "camelCase")]
struct Request {
    cwd: PathBuf,
    owner_id: ConversationOwnerId,
    thread_id: SessionId,
    #[serde(flatten)]
    action: Action,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    Inspect,
    Rename {
        catalog_revision: u64,
        request_id: Option<ChangeId>,
        #[serde(deserialize_with = "Deserialize::deserialize")]
        title: Option<String>,
    },
    Archive {
        catalog_revision: u64,
        request_id: Option<ChangeId>,
    },
    ArchiveIfIdle {
        catalog_revision: u64,
        request_id: Option<ChangeId>,
    },
    Restore {
        catalog_revision: u64,
        request_id: Option<ChangeId>,
    },
    Fork {
        catalog_revision: u64,
        request_id: ChangeId,
    },
    PreviewDelete {
        catalog_revision: u64,
    },
    Delete {
        request_id: ChangeId,
        expected_session_revision: SessionRevision,
        expected_catalog_revision: u64,
        expected_owned_children: Fingerprint,
    },
}

impl Request {
    async fn scoped_entry(&self, host: &Host, thread_id: SessionId) -> Result<CatalogEntry> {
        host.query_chat(
            self.cwd.clone(),
            Query::Read(ChatRead {
                cwd: None,
                thread_id: thread_id.clone(),
                owner_id: Some(self.owner_id.clone()),
                metadata_only: true,
                include_catalog_revision: false,
                turn_limit: None,
                turn_cursor: None,
                item_limit: None,
                item_cursor: None,
                include_outputs: false,
                output_limit: None,
            }),
        )
        .await
        .map_err(host_error)?;
        let (record, _) = host.catalog_entry(thread_id).await.map_err(host_error)?;
        Ok(record.entry)
    }

    async fn run(
        self,
        host: Arc<Host>,
        sessions: Arc<Mutex<ConnectionSessions>>,
        sides: Option<Arc<SideChats>>,
    ) -> Result<Value> {
        require(&sessions, CAPABILITY, None)?;
        require(&sessions, LIFECYCLE, None)?;
        host.verify_chat_owner(&self.cwd, &self.owner_id)
            .map_err(host_error)?;
        let id = &self.thread_id;
        let mut response = json!({"cwd":self.cwd,"ownerId":self.owner_id,"threadId":id});
        let (revision, action, request) = match &self.action {
            Action::Inspect => {
                let _observation = Observation::begin(&sessions, Some(id))?;
                set_entry(&mut response, self.scoped_entry(&host, id.clone()).await?);
                return Ok(response);
            }
            Action::PreviewDelete { catalog_revision } => {
                require(&sessions, deletion::DELETE, None)?;
                require(&sessions, deletion::PREVIEW, None)?;
                let _observation = Observation::begin(&sessions, Some(id))?;
                let entry = self.scoped_entry(&host, id.clone()).await?;
                if entry.revision != *catalog_revision {
                    return Err(unavailable("session_catalog_revision_changed"));
                }
                let view = host.inspect(id.clone()).await.map_err(host_error)?;
                if view.current.is_some() || !view.queued.is_empty() || view.checkout.is_some() {
                    return Err(unavailable("session_deletion_requires_idle"));
                }
                let (children, basis) = host
                    .preview_saved_chat_deletion(id.clone(), self.cwd.clone())
                    .await
                    .map_err(host_error)?;
                set_entry(&mut response, entry);
                response["sessionRevision"] = json!(view.revision);
                response["ownedChildren"] = json!(children);
                response["ownedChildrenBasis"] = json!(basis);
                return Ok(response);
            }
            Action::Delete {
                request_id,
                expected_session_revision,
                expected_catalog_revision,
                expected_owned_children,
            } => {
                require(&sessions, deletion::DELETE, None)?;
                require(&sessions, deletion::PREVIEW, None)?;
                let sides = sides.ok_or_else(Error::method_not_found)?;
                let fence = Retirement::begin_detached(&sessions, id)?;
                let request = SavedChatDeletion {
                    session: id.clone(),
                    cwd: self.cwd.clone(),
                    request: request_id.clone(),
                    expected_revision: *expected_session_revision,
                    expected_catalog_revision: *expected_catalog_revision,
                    expected_owned_children: Some(*expected_owned_children),
                };
                let deleted = deletion::retire(host, sessions, sides, fence, request).await?;
                response["requestId"] = json!(deleted.request);
                return Ok(response);
            }
            Action::Fork {
                catalog_revision,
                request_id,
            } => {
                let _observation = Observation::begin(&sessions, Some(id))?;
                self.scoped_entry(&host, id.clone()).await?;
                let fork = host
                    .fork_latest_checked(id.clone(), request_id.clone(), Some(*catalog_revision))
                    .await
                    .map_err(host_error)?;
                self.scoped_entry(&host, fork.clone()).await?;
                response["requestId"] = json!(request_id);
                response["forkedThreadId"] = json!(fork);
                return Ok(response);
            }
            Action::Rename {
                catalog_revision,
                title,
                request_id,
            } => (
                *catalog_revision,
                SavedChatOrganization::Rename(title.clone()),
                request_id,
            ),
            Action::Archive {
                catalog_revision,
                request_id,
            } => (
                *catalog_revision,
                SavedChatOrganization::Archive,
                request_id,
            ),
            Action::ArchiveIfIdle {
                catalog_revision,
                request_id,
            } => (
                *catalog_revision,
                SavedChatOrganization::ArchiveIfIdle,
                request_id,
            ),
            Action::Restore {
                catalog_revision,
                request_id,
            } => (
                *catalog_revision,
                SavedChatOrganization::Restore,
                request_id,
            ),
        };
        let _observation = Observation::begin(&sessions, Some(id))?;
        let outcome = match request {
            Some(request) => {
                host.organize_saved_chat_identified(
                    self.cwd.clone(),
                    id.clone(),
                    revision,
                    action,
                    request.clone(),
                )
                .await
            }
            None => {
                host.organize_saved_chat(self.cwd.clone(), id.clone(), revision, action)
                    .await
            }
        }
        .map_err(host_error)?;
        if let Some(request) = request {
            response["requestId"] = json!(request);
        }
        set_entry(&mut response, outcome.record.entry);
        response["changed"] = json!(outcome.changed);
        response["failed"] = json!(outcome.failed);
        Ok(response)
    }
}

fn set_entry(response: &mut Value, entry: CatalogEntry) {
    response["archived"] = json!(crate::host::is_archived(&entry));
    response["title"] = json!(entry.label);
    response["catalogRevision"] = json!(entry.revision);
}

pub(super) fn handlers(
    host: Arc<Host>,
    sessions: Arc<Mutex<ConnectionSessions>>,
    sides: Option<Arc<SideChats>>,
) -> RequestRoutes {
    RequestRoutes::default().on_supervised_request(
        async move |request: Request, responder, _| {
            let result = request
                .run(host.clone(), sessions.clone(), sides.clone())
                .await;
            responder.respond_with_result(result)
        },
        on_receive_request!(),
    )
}
