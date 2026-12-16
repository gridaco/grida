//! GRIDA-SEC-004 — project only bounded, correlated observations and receipts.
//! Private extensions and server diagnostics must never reach the terminal.
use super::{Error, Output, Result, incompatible, unconfirmed};
use crate::ChatDestination;
use agent_kit_core::{ChangeId, ConversationOwnerId, SessionId, ToolCallId, ToolId, TurnId};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeSet;

fn valid_cursor(s: &str) -> bool {
    !s.is_empty() && s.len() <= 4096 && s.bytes().all(|c| c.is_ascii_graphic())
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all(deserialize = "camelCase", serialize = "snake_case"))]
enum Status {
    Idle,
    Running,
    Stopping,
    Paused,
    Interrupted,
    NeedsApproval,
    NeedsAnswer,
    Completed,
    Stopped,
    Failed,
    Uncertain,
    Inactive,
    Queued,
    InputUnavailable,
    #[serde(other)]
    Unknown,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all(deserialize = "camelCase"))]
struct Summary {
    #[serde(rename(deserialize = "threadId"))]
    session_id: SessionId,
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<String>,
    archived: bool,
    last_message_at_ms: Option<u64>,
    status: Status,
    #[serde(default)]
    truncated: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all(deserialize = "camelCase"))]
pub(super) struct Page {
    cwd: String,
    owner_id: ConversationOwnerId,
    archived: bool,
    #[serde(rename(deserialize = "threads"))]
    chats: Vec<Summary>,
    next_cursor: Option<String>,
    #[serde(default)]
    truncated: bool,
}

impl Page {
    pub(super) fn output(self, cwd: &str, archived: bool, limit: u8) -> Result<Output> {
        let mut sessions = BTreeSet::new();
        if self.cwd != cwd
            || self.archived != archived
            || self.chats.len() > usize::from(limit)
            || self
                .next_cursor
                .as_deref()
                .is_some_and(|s| !valid_cursor(s))
            || self.chats.iter().any(|item| {
                item.archived != archived
                    || !sessions.insert(&item.session_id)
                    || item
                        .title
                        .iter()
                        .chain(&item.preview)
                        .any(|s| s.chars().count() > 160)
            })
        {
            return Err(incompatible());
        }
        let mut lines = vec![format!("Owner: {}", self.owner_id)];
        for chat in &self.chats {
            lines.push(format!(
                "{}  {}  {}",
                chat.session_id,
                json!(chat.status).as_str().unwrap_or("unknown"),
                chat.title.as_deref().unwrap_or("Untitled")
            ));
        }
        if self.chats.is_empty() {
            lines.push("No saved chats in this view.".into());
        }
        if let Some(cursor) = &self.next_cursor {
            lines.push(format!("Next cursor: {cursor}"));
        }
        Ok(Output::new(json!(self), lines))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all(deserialize = "camelCase", serialize = "snake_case"))]
enum WakeReason {
    InactiveStatus,
    ActionableStatus,
    TurnCompleted,
    #[serde(other)]
    Unknown,
}

#[derive(Deserialize, Serialize)]
struct LastTool {
    id: ToolCallId,
    tool: ToolId,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all(deserialize = "camelCase"))]
pub(super) struct Observation {
    cwd: String,
    owner_id: ConversationOwnerId,
    #[serde(rename(deserialize = "threadId"))]
    session_id: SessionId,
    turn_id: Option<TurnId>,
    cursor: String,
    changed: bool,
    revision: u64,
    position: Option<u64>,
    status: Status,
    wake_reason: Option<WakeReason>,
    stale: bool,
    cursor_reset: bool,
    admission_paused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_id: Option<ChangeId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_matched: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_position: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_assistant_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_tool: Option<LastTool>,
    #[serde(default)]
    truncated: bool,
}

impl Observation {
    /// A correction held behind approval belongs to the live turn, but its
    /// receipt alone cannot identify any of that turn's output as a reply.
    fn held_input(&self) -> bool {
        self.turn_id.is_some()
            && self.position.is_some()
            && self.input_position.is_some()
            && self.stale == self.cursor_reset
            && matches!(
                self.status,
                Status::NeedsApproval
                    | Status::NeedsAnswer
                    | Status::Running
                    | Status::Paused
                    | Status::Interrupted
            )
    }

    pub(super) fn output(
        self,
        cwd: &str,
        session: &SessionId,
        owner_id: Option<&ConversationOwnerId>,
        input_id: Option<&ChangeId>,
    ) -> Result<Output> {
        if self.cwd != cwd
            || self.session_id != *session
            || owner_id.is_some_and(|id| *id != self.owner_id)
            || self.input_id.as_ref() != input_id
            || self.input_matched.is_some() != input_id.is_some()
            || !valid_cursor(&self.cursor)
            || self
                .last_assistant_message
                .as_ref()
                .is_some_and(|s| s.chars().count() > 2000)
            || (self.input_matched == Some(false)
                && !self.held_input()
                && !matches!(
                    self.status,
                    Status::Queued | Status::InputUnavailable | Status::Unknown
                ))
            || ((self.input_matched == Some(false) || self.cursor_reset)
                && (self.last_assistant_message.is_some()
                    || self.last_tool.is_some()
                    || self.wake_reason.is_some()))
        {
            return Err(incompatible());
        }
        let value = json!(self);
        let mut lines = vec![
            format!("Session: {}", self.session_id),
            format!("Owner: {}", self.owner_id),
            format!("Status: {}", value["status"].as_str().unwrap_or("unknown")),
        ];
        if let Some(input) = &self.input_id {
            lines.push(format!("Input: {input}"));
        }
        if self.stale || self.cursor_reset {
            lines.push("The previous observation is stale. Check the current chat before relying on this status.".into());
        }
        if self.admission_paused {
            lines.push("The queue is on hold.".into());
        }
        lines.push(format!("Cursor: {}", self.cursor));
        Ok(Output::new(value, lines))
    }
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Delivery {
    Accepted,
    Prepared,
    Missing,
    Failed,
    Unconfirmed,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Settings {
    Applied,
    Unchanged,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Disposition {
    Queued,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Resume {
    Requested,
    Held,
    Unavailable,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all(deserialize = "camelCase"))]
pub(super) struct Receipt {
    cwd: String,
    owner_id: ConversationOwnerId,
    #[serde(rename(deserialize = "threadId"))]
    session_id: SessionId,
    request_id: ChangeId,
    created: bool,
    settings: Settings,
    status: Delivery,
    input_id: Option<ChangeId>,
    turn_id: Option<TurnId>,
    disposition: Option<Disposition>,
    #[serde(skip_serializing_if = "Option::is_none")]
    position: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resume: Option<Resume>,
}

impl Receipt {
    pub(super) fn output(
        self,
        cwd: &str,
        destination: &ChatDestination,
        request_id: &ChangeId,
    ) -> Result<Output> {
        if self.cwd != cwd
            || self.request_id != *request_id
            || matches!(destination, ChatDestination::Existing { session, owner_id }
                if *session != self.session_id || self.created || owner_id.as_ref().is_some_and(|id| *id != self.owner_id))
        {
            return Err(unconfirmed());
        }
        if self.status != Delivery::Accepted {
            let mut error = match self.status {
                Delivery::Failed => Error::new(
                    "chat_delivery_failed",
                    "The owner could not accept the message.",
                ),
                _ => unconfirmed(),
            };
            // A failed first send may still have created a chat. Preserve that
            // evidence without publishing an unconfirmed input as accepted.
            error.value["owner_id"] = json!(self.owner_id);
            error.value["session_id"] = json!(self.session_id);
            error.value["created"] = json!(self.created);
            error.value["settings"] = json!(self.settings);
            error.value["status"] = json!(self.status);
            return Err(error);
        }
        let input = self.input_id.as_ref().ok_or_else(unconfirmed)?;
        if self.disposition.is_none()
            || self.resume.is_none()
            || self.created != matches!(destination, ChatDestination::New { .. })
        {
            return Err(unconfirmed());
        }
        let mut lines = vec![
            "Message accepted in the queue.".into(),
            format!("Session: {}", self.session_id),
            format!("Owner: {}", self.owner_id),
            format!("Request: {}", self.request_id),
            format!("Input: {input}"),
        ];
        if let Some(turn) = &self.turn_id {
            lines.push(format!("Turn: {turn}"));
        }
        match self.resume {
            Some(Resume::Held) => {
                lines.push("The queue is on hold. Use Resume in Desktop when ready.".into())
            }
            Some(Resume::Unavailable) => lines.push(
                "The owner could not resume the queue. Check status before taking action.".into(),
            ),
            Some(Resume::Requested) => {
                lines.push("Queue resume requested. Use status to check progress.".into())
            }
            None => {}
        }
        Ok(Output::new(json!(self), lines))
    }
}
