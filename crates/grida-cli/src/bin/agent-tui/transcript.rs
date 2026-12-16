//! Render live and replayed activity in the same transcript by protocol identity.

pub(crate) use crate::chat_activity::chat_status;
use crate::message_view::Document;
use crate::protocol::{COMPACTION, LIVE, WINDOW};
use crate::transcript_links::{Link, Links};
use agent_client_protocol::v1::schema::{
    ContentBlock, SessionNotification, SessionUpdate, ToolCallStatus,
};
use agent_kit_core::messages::DeliveryOrigin;
use serde_json::Value;
use std::collections::BTreeSet;

const MAX_BUFFERED_EVENTS: usize = 1024;

#[derive(Default)]
pub struct Transcript {
    turns: Vec<Turn>,
    replay: Option<Replay>,
}

#[derive(Clone, Default)]
struct Turn {
    id: Option<String>,
    items: Vec<Item>,
    reviews: Vec<Review>,
}

#[derive(Clone)]
struct Item {
    id: ItemId,
    order: Option<u64>,
    body: Body,
}

#[derive(Clone, PartialEq, Eq)]
enum ItemId {
    Message(String),
    Compaction(String),
    Tool(String),
}

#[derive(Clone, PartialEq, Eq)]
struct Sender {
    label: String,
    link: Option<Link>,
}

#[derive(Clone)]
enum Body {
    Message {
        by_user: bool,
        sender: Option<Sender>,
        text: String,
    },
    Compaction(String),
    Tool {
        activity: ToolActivity,
        outcome: ToolOutcome,
    },
}

#[derive(Clone)]
enum ToolActivity {
    Chat(crate::chat_activity::Activity),
    Command(String),
    WaitForAgents,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ToolOutcome {
    Pending,
    Succeeded,
    Failed,
    Cancelled,
    Uncertain,
}

#[derive(Clone)]
struct Review {
    call: Option<String>,
    action: String,
    status: ReviewStatus,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReviewStatus {
    Reviewing,
    Declined,
    TimedOut,
    Failed,
}

struct Replay {
    id: String,
    observations: Vec<Observation>,
    live: Vec<Observation>,
    interrupted: bool,
}

#[derive(Clone)]
enum Observation {
    Text {
        turn: Option<String>,
        id: String,
        by_user: bool,
        sender: Option<Sender>,
        order: Option<u64>,
        text: String,
        offset: Option<usize>,
        replace: bool,
    },
    Compaction {
        turn: String,
        id: String,
        order: Option<u64>,
        status: String,
    },
    Tool {
        turn: String,
        id: String,
        order: Option<u64>,
        activity: ToolActivity,
        outcome: ToolOutcome,
    },
}

impl Transcript {
    pub fn begin(&mut self, request_id: String) {
        self.replay = Some(Replay {
            id: request_id,
            observations: Vec::new(),
            live: Vec::new(),
            interrupted: false,
        });
    }

    /// Returns true when the client needs a fresh transcript window.
    pub fn note(&mut self, notification: &SessionNotification) -> bool {
        let Some(meta) = notification.meta.as_ref() else {
            return false;
        };
        if let Some(window) = meta.get(WINDOW) {
            if let Some(replay) = self.replay.as_mut()
                && window["requestId"] == replay.id
                && let Some(event) = activity(notification, window, false)
            {
                replay.observations.push(event);
            }
            return false;
        }
        let event = if let Some(live) = meta.get(LIVE) {
            if live["resyncRequired"] == true {
                if let Some(replay) = self.replay.as_mut() {
                    replay.interrupted = true;
                    return false;
                }
                return true;
            }
            activity(notification, live, true)
        } else {
            meta.get(COMPACTION)
                .and_then(|entry| compaction(&entry["turnId"], &entry["item"]))
        };
        let Some(event) = event else {
            return false;
        };
        if let Some(replay) = self.replay.as_mut() {
            if replay.live.len() == MAX_BUFFERED_EVENTS {
                replay.interrupted = true;
            } else {
                replay.live.push(event.clone());
            }
            // Also display live updates immediately while reading the window.
            self.apply(Some(event), false);
            false
        } else {
            self.apply(Some(event), false)
        }
    }

    pub fn finish(&mut self, response: &Value) -> bool {
        let Some(replay) = self.replay.take() else {
            return false;
        };
        if response["requestId"] != replay.id {
            return true;
        }
        let mut result = Self::default();
        if replay
            .observations
            .iter()
            .any(|event| matches!(event, Observation::Text { turn: None, .. }))
        {
            result.turn(None);
        }
        let mut settled = BTreeSet::new();
        let mut active = BTreeSet::new();
        if let Some(turns) = response["turns"].as_array() {
            for turn in turns {
                let Some(id) = turn["turnId"].as_str() else {
                    continue;
                };
                let recorded = result.turn(Some(id.to_owned()));
                let is_active = turn["status"].is_null();
                if is_active {
                    active.insert(id);
                } else {
                    settled.insert(id);
                }
                if let Some(reviews) = turn["approvalReviews"].as_array() {
                    recorded.reviews = reviews
                        .iter()
                        .filter_map(Review::read)
                        .filter(|review| is_active || review.status != ReviewStatus::Reviewing)
                        .collect();
                }
                if let Some(items) = turn["compactions"].as_array() {
                    for item in items {
                        result.apply(compaction(&turn["turnId"], item), false);
                    }
                }
            }
        }
        for event in replay.observations {
            result.apply(Some(event), false);
        }
        // The window may not contain an in-flight stream that was already
        // visible before the request. Retain only the known active turn's
        // newer compatible text and activity.
        for prior in &self.turns {
            if prior.id.as_deref().is_some_and(|id| active.contains(id)) {
                result.turn(prior.id.clone()).merge_active(prior);
            }
        }
        let mut stale = replay.interrupted;
        for event in replay.live {
            if !event.turn_id().is_some_and(|id| settled.contains(id)) {
                stale |= result.apply(Some(event), true);
            }
        }
        self.turns = result.turns;
        stale
    }

    pub fn abort_replay(&mut self) {
        self.replay = None;
    }

    pub fn reviewing(&self, turn: Option<&str>) -> impl Iterator<Item = &str> + Clone {
        turn.and_then(|id| {
            self.turns
                .iter()
                .find(|turn| turn.id.as_deref() == Some(id))
        })
        .into_iter()
        .flat_map(|turn| turn.reviews.iter())
        .filter(|review| review.status == ReviewStatus::Reviewing)
        .map(|review| review.action.as_str())
    }

    #[cfg(test)]
    pub fn lines(&self) -> Vec<String> {
        self.document(u16::MAX, &Links::default())
            .lines
            .iter()
            .map(ToString::to_string)
            .collect()
    }

    pub fn links(&self, roots: &[std::path::PathBuf], current: &str) -> Links {
        let mut observed = Vec::new();
        for item in self
            .turns
            .iter()
            .rev()
            .flat_map(|turn| turn.items.iter().rev())
        {
            match &item.body {
                Body::Message {
                    sender: Some(sender),
                    ..
                } => observed.extend(&sender.link),
                Body::Tool {
                    activity: ToolActivity::Chat(activity),
                    ..
                } => observed.extend(activity.links.values()),
                _ => {}
            }
        }
        Links::collect(observed.into_iter(), roots, current)
    }

    pub fn document<'a>(&self, width: u16, links: &'a Links) -> Document<'a> {
        let mut lines = Document::new(width, links);
        for turn in &self.turns {
            let mut items: Vec<_> = turn.items.iter().collect();
            items.sort_by_key(|item| item.order.unwrap_or(u64::MAX));
            let mut placed = BTreeSet::new();
            for item in items {
                match &item.body {
                    Body::Message {
                        sender: Some(sender),
                        text,
                        ..
                    } => {
                        if !lines.lines.is_empty() {
                            lines.push(String::new());
                        }
                        lines.attribution(&sender.label, sender.link.as_ref());
                        lines.markdown(text, true);
                        lines.push(String::new());
                    }
                    Body::Message {
                        by_user: false,
                        text,
                        ..
                    } if text.contains("grida://threads/") => {
                        lines.markdown(text, false);
                    }
                    Body::Message { by_user, text, .. } => {
                        let (prefix, text) = if *by_user {
                            ("You:", crate::file_picker::project_paths(text))
                        } else {
                            ("Agent:", std::borrow::Cow::Borrowed(text.as_str()))
                        };
                        lines.message(prefix, &text);
                    }
                    Body::Compaction(status) => lines.push(
                        match status.as_str() {
                            "running" => "Context compacting…",
                            "succeeded" => "Context compacted",
                            "failed" => "Context compaction failed",
                            _ => "Context compaction",
                        }
                        .into(),
                    ),
                    Body::Tool { activity, outcome } => {
                        let suffix = match outcome {
                            ToolOutcome::Pending | ToolOutcome::Succeeded => "",
                            ToolOutcome::Failed => " · Failed",
                            ToolOutcome::Cancelled => " · Stopped",
                            ToolOutcome::Uncertain => " · Outcome unknown",
                        };
                        match (activity, outcome) {
                            (ToolActivity::Chat(activity), _) => {
                                for (index, row) in activity.lines.iter().enumerate() {
                                    lines.linked(row, activity.links.get(&index), 2);
                                }
                            }
                            (ToolActivity::Command(text), _) => {
                                lines.push(format!("Command: {text}{suffix}"))
                            }
                            (ToolActivity::WaitForAgents, ToolOutcome::Pending) => {
                                lines.push("Waiting for agents".into())
                            }
                            (ToolActivity::WaitForAgents, _) => {
                                lines.push(format!("Finished waiting{suffix}"))
                            }
                        }
                        if let ItemId::Tool(call) = &item.id {
                            placed.insert(call.as_str());
                            lines.extend(
                                turn.reviews
                                    .iter()
                                    .filter(|review| review.call.as_ref() == Some(call))
                                    .filter_map(Review::result),
                            );
                        }
                    }
                }
            }
            lines.extend(
                turn.reviews
                    .iter()
                    .filter(|review| {
                        review
                            .call
                            .as_deref()
                            .is_none_or(|call| !placed.contains(call))
                    })
                    .filter_map(Review::result),
            );
        }
        lines
    }

    fn turn(&mut self, id: Option<String>) -> &mut Turn {
        let index = if let Some(index) = self.turns.iter().position(|turn| turn.id == id) {
            index
        } else {
            self.turns.push(Turn {
                id,
                ..Turn::default()
            });
            self.turns.len() - 1
        };
        &mut self.turns[index]
    }

    fn apply(&mut self, event: Option<Observation>, merging: bool) -> bool {
        let Some(event) = event else {
            return false;
        };
        match event {
            Observation::Text {
                turn,
                id,
                by_user,
                sender,
                order,
                text,
                offset,
                replace,
            } => {
                let item = self
                    .turn(turn)
                    .item(ItemId::Message(id), order, || Body::Message {
                        by_user,
                        sender: sender.clone(),
                        text: String::new(),
                    });
                let Body::Message {
                    text: current,
                    by_user: user,
                    sender: prior,
                } = &mut item.body
                else {
                    return true;
                };
                if *user != by_user || *prior != sender {
                    return true;
                }
                let offset = offset.unwrap_or(current.len());
                if replace {
                    if offset != 0 {
                        return true;
                    }
                    if !merging || !current.starts_with(&text) {
                        *current = text;
                    }
                    return false;
                }
                let Some(overlap) = current.get(offset..) else {
                    return true;
                };
                if let Some(suffix) = text.strip_prefix(overlap) {
                    current.push_str(suffix);
                    false
                } else {
                    !overlap.starts_with(&text)
                }
            }
            Observation::Compaction {
                turn,
                id,
                order,
                status,
            } => {
                let item = self
                    .turn(Some(turn))
                    .item(ItemId::Compaction(id), order, || {
                        Body::Compaction(status.clone())
                    });
                if let Body::Compaction(current) = &mut item.body
                    && (*current == "running" || status != "running")
                {
                    *current = status;
                }
                false
            }
            Observation::Tool {
                turn,
                id,
                order,
                activity,
                outcome,
            } => {
                let item = self
                    .turn(Some(turn))
                    .item(ItemId::Tool(id), order, || Body::Tool {
                        activity: activity.clone(),
                        outcome,
                    });
                if let Body::Tool { outcome: prior, .. } = &item.body
                    && (*prior == ToolOutcome::Pending || outcome != ToolOutcome::Pending)
                {
                    item.body = Body::Tool { activity, outcome };
                }
                false
            }
        }
    }
}

impl Turn {
    fn merge_active(&mut self, prior: &Self) {
        for item in &prior.items {
            let Some(current) = self.items.iter_mut().find(|current| current.id == item.id) else {
                self.items.push(item.clone());
                continue;
            };
            match (&mut current.body, &item.body) {
                (
                    Body::Message {
                        text: current,
                        sender: now,
                        by_user: user,
                    },
                    Body::Message {
                        text: prior,
                        sender: before,
                        by_user: old,
                    },
                ) if now == before && user == old && prior.starts_with(current.as_str()) => {
                    current.clone_from(prior)
                }
                (Body::Compaction(current), Body::Compaction(prior)) if current == "running" => {
                    current.clone_from(prior);
                }
                (
                    Body::Tool {
                        outcome: ToolOutcome::Pending,
                        ..
                    },
                    Body::Tool { outcome, .. },
                ) if *outcome != ToolOutcome::Pending => current.body.clone_from(&item.body),
                _ => {}
            }
        }
    }

    fn item(&mut self, id: ItemId, order: Option<u64>, body: impl FnOnce() -> Body) -> &mut Item {
        let index = if let Some(index) = self.items.iter().position(|item| item.id == id) {
            index
        } else {
            self.items.push(Item {
                id,
                order,
                body: body(),
            });
            self.items.len() - 1
        };
        self.items[index].order = self.items[index].order.or(order);
        &mut self.items[index]
    }
}

impl Observation {
    fn turn_id(&self) -> Option<&str> {
        match self {
            Self::Text { turn, .. } => turn.as_deref(),
            Self::Compaction { turn, .. } | Self::Tool { turn, .. } => Some(turn),
        }
    }
}

impl Review {
    fn read(value: &Value) -> Option<Self> {
        let status = match (value["decision"].as_str()?, value["failure"].as_str()) {
            ("reviewing", _) => ReviewStatus::Reviewing,
            ("declined", Some("timed_out")) => ReviewStatus::TimedOut,
            ("declined", Some("unavailable" | "invalid_reply")) => ReviewStatus::Failed,
            ("declined", None) => ReviewStatus::Declined,
            _ => return None,
        };
        Some(Self {
            call: value["toolCallId"].as_str().map(str::to_owned),
            action: one_line(value["action"].as_str()?),
            status,
        })
    }

    fn result(&self) -> Option<String> {
        let label = match self.status {
            ReviewStatus::Reviewing => return None,
            ReviewStatus::Declined => "Approval denied",
            ReviewStatus::TimedOut => "Approval review timed out",
            ReviewStatus::Failed => "Approval review failed",
        };
        Some(format!("{label}: {}", self.action))
    }
}

fn activity(notification: &SessionNotification, meta: &Value, live: bool) -> Option<Observation> {
    if let SessionUpdate::ToolCall(call) = &notification.update {
        let outcome = match (meta["outcome"].as_str(), call.status) {
            (Some("cancelled"), _) => ToolOutcome::Cancelled,
            (Some("uncertain"), _) => ToolOutcome::Uncertain,
            (_, ToolCallStatus::Completed) => ToolOutcome::Succeeded,
            (_, ToolCallStatus::Failed) => ToolOutcome::Failed,
            _ => ToolOutcome::Pending,
        };
        let activity = match call.title.as_str() {
            "exec_command" => ToolActivity::Command(one_line(
                call.raw_input
                    .as_ref()
                    .and_then(|input| input["cmd"].as_str())
                    .unwrap_or("Shell command"),
            )),
            "wait_agent" => ToolActivity::WaitForAgents,
            name => ToolActivity::Chat(crate::chat_activity::activity(
                name,
                call.raw_input.as_ref().unwrap_or(&Value::Null),
                call.raw_output.as_ref().unwrap_or(&Value::Null),
                outcome,
            )?),
        };
        return Some(Observation::Tool {
            turn: meta["turnId"].as_str()?.into(),
            id: call.tool_call_id.to_string(),
            order: meta["activityOrder"].as_u64(),
            activity,
            outcome,
        });
    }
    text(notification, meta, live)
}

pub(crate) fn one_line(text: &str) -> String {
    let mut preview = String::with_capacity(text.len());
    for character in text.chars() {
        match character {
            '\n' => preview.push_str("\\n"),
            '\r' => preview.push_str("\\r"),
            '\t' => preview.push_str("\\t"),
            '\u{061c}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{2028}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}' => {
                preview.extend(character.escape_unicode());
            }
            character if !character.is_control() => preview.push(character),
            _ => {}
        }
    }
    preview
}

fn text(notification: &SessionNotification, meta: &Value, live: bool) -> Option<Observation> {
    let (chunk, by_user) = match &notification.update {
        SessionUpdate::UserMessageChunk(chunk) => (chunk, true),
        SessionUpdate::AgentMessageChunk(chunk) => (chunk, false),
        _ => return None,
    };
    let ContentBlock::Text(content) = &chunk.content else {
        return None;
    };
    Some(Observation::Text {
        turn: meta["turnId"].as_str().map(str::to_owned),
        id: chunk.message_id.as_ref()?.to_string(),
        by_user,
        sender: if by_user {
            meta.get("delivery").map(|raw| {
                let Ok(origin) = serde_json::from_value::<DeliveryOrigin>(raw.clone()) else {
                    return Sender {
                        label: "an unavailable chat".into(),
                        link: None,
                    };
                };
                let label = if origin.temporary() {
                    "Side chat"
                } else {
                    origin.label().unwrap_or("another chat")
                };
                Sender {
                    label: format!("{} [{}]", one_line(label), origin.session().as_str()),
                    link: Link::sender(&origin),
                }
            })
        } else {
            None
        },
        order: meta["activityOrder"].as_u64(),
        text: content.text.clone(),
        offset: if live {
            Some(meta["offsetBytes"].as_u64()?.try_into().ok()?)
        } else {
            None
        },
        replace: live && meta["replace"] == true,
    })
}

fn compaction(turn: &Value, item: &Value) -> Option<Observation> {
    Some(Observation::Compaction {
        turn: turn.as_str()?.to_owned(),
        id: item["id"].as_str()?.to_owned(),
        order: item["activityOrder"].as_u64(),
        status: item["status"].as_str()?.to_owned(),
    })
}
