//! GRIDA-SEC-004 — manual actions use the selected, verified saved identity.
use crate::protocol::{Session, failure};
use agent_client_protocol::Result;
use agent_kit_core::SessionId;
use grida_agent::host::SavedChatOrganizationFailure;
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::PathBuf;

pub const CHAT_LIFECYCLE: &str = "co.grida/chat/lifecycle";
pub const DELETE_CHAT: &str = "co.grida/session/delete";
pub const PREVIEW_DELETE: &str = "co.grida/session/delete-preview";
const METHOD: &str = "_co.grida/chat/lifecycle";

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Target {
    pub cwd: PathBuf,
    pub owner: String,
    pub id: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub title: Option<String>,
    pub catalog_revision: u64,
    pub archived: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteReview {
    #[serde(flatten)]
    pub entry: Entry,
    pub session_revision: u64,
    pub owned_children: usize,
    owned_children_basis: String,
}

#[derive(Clone)]
pub enum Action {
    Rename(String),
    Archive,
    Restore,
    Fork,
    Delete(DeleteReview),
}

impl Action {
    pub fn verb(&self) -> &'static str {
        match self {
            Self::Rename(_) => "rename",
            Self::Archive => "archive",
            Self::Restore => "restore",
            Self::Fork => "fork",
            Self::Delete(_) => "delete",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Placement {
    #[serde(flatten)]
    pub entry: Entry,
    pub changed: Vec<SessionId>,
    pub failed: Vec<SavedChatOrganizationFailure>,
}

pub enum Outcome {
    Organized(Placement),
    Forked(String),
    Deleted,
}

impl Session {
    async fn lifecycle_request(&self, target: &Target, mut params: Value) -> Result<Value> {
        if !self.chat_lifecycle || !self.roots.contains(&target.cwd) {
            return Err(failure("This chat directory is unavailable"));
        }
        params["cwd"] = json!(target.cwd);
        params["ownerId"] = json!(target.owner);
        params["threadId"] = json!(target.id);
        let response: Value = self.extension(METHOD, &params).await?;
        if response["cwd"] != params["cwd"]
            || response["ownerId"] != params["ownerId"]
            || response["threadId"] != params["threadId"]
        {
            return Err(failure(
                "The host returned a different chat or workspace owner",
            ));
        }
        Ok(response)
    }

    pub async fn inspect_saved(&self, target: &Target) -> Result<Entry> {
        let entry = self
            .lifecycle_request(target, json!({"action":"inspect"}))
            .await?;
        serde_json::from_value(entry).map_err(|_| failure("Invalid saved chat details"))
    }

    pub async fn review_deletion(&self, target: &Target, entry: &Entry) -> Result<DeleteReview> {
        if !self.delete_chat {
            return Err(failure("This host does not offer permanent deletion"));
        }
        let response = self
            .lifecycle_request(
                target,
                json!({
                    "action":"previewDelete","catalogRevision":entry.catalog_revision,
                }),
            )
            .await?;
        let review: DeleteReview =
            serde_json::from_value(response).map_err(|_| failure("Invalid deletion preview"))?;
        if review.entry.catalog_revision != entry.catalog_revision
            || review.entry.title != entry.title
            || review.entry.archived != entry.archived
            || review.owned_children_basis.len() != 64
            || !review
                .owned_children_basis
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return Err(failure("The saved chat changed. Review the current entry."));
        }
        Ok(review)
    }

    pub async fn change_saved(
        &self,
        target: &Target,
        entry: &Entry,
        action: &Action,
        request: &str,
    ) -> Result<Outcome> {
        let mut params = json!({"action":action.verb(),"catalogRevision": entry.catalog_revision, "requestId":request});
        match action {
            Action::Rename(title) => params["title"] = json!(title),
            Action::Delete(review) => {
                if !self.delete_chat {
                    return Err(failure("This host does not offer permanent deletion"));
                }
                params = json!({
                    "action":"delete", "requestId":request,
                    "expectedCatalogRevision":review.entry.catalog_revision,
                    "expectedSessionRevision":review.session_revision,
                    "expectedOwnedChildren":review.owned_children_basis,
                });
            }
            _ => {}
        }
        let result = self.lifecycle_request(target, params).await?;
        if result["requestId"] != request {
            return Err(failure("Invalid saved chat receipt"));
        }
        match action {
            Action::Fork => {
                let id = result["forkedThreadId"]
                    .as_str()
                    .filter(|id| *id != target.id && SessionId::new(*id).is_ok())
                    .ok_or_else(|| failure("Invalid chat fork receipt"))?;
                Ok(Outcome::Forked(id.into()))
            }
            Action::Delete(_) => Ok(Outcome::Deleted),
            _ => serde_json::from_value(result)
                .map(Outcome::Organized)
                .map_err(|_| failure("Invalid chat organizer result")),
        }
    }
}
