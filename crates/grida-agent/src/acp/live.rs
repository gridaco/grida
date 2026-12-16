//! GRIDA-SEC-004 — detached observation for already attached sessions.

use super::projection::{Outcome, activity_update, question_replies_metadata};
use super::{ConnectionSessions, Delivery};
use crate::host::live::{LifecycleFact, LiveTextKind, LiveUpdate};
use crate::processes::ProcessSessions;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::{ContentChunk, SessionNotification, SessionUpdate};
use agent_client_protocol::{Client, Result};
use grida_agent_master::ProviderRetryProgress;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast::{Receiver, error::RecvError};

pub(super) const CAPABILITY: &str = "co.grida/session/updates";
pub(super) const LIFECYCLE: &str = "co.grida/session/lifecycle";
const CHUNK_BYTES: usize = 8 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProviderRetry {
    not_before_ms: u64,
    attempt: u32,
    max_attempts: u32,
}

impl From<ProviderRetryProgress> for ProviderRetry {
    fn from(progress: ProviderRetryProgress) -> Self {
        Self {
            not_before_ms: progress.not_before_ms,
            attempt: progress.attempt,
            max_attempts: progress.max_attempts,
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn forward(
    connection: ConnectionTo<Client>,
    delivery: Arc<Delivery>,
    sessions: Arc<Mutex<ConnectionSessions>>,
    mut updates: Receiver<LiveUpdate>,
    text_enabled: bool,
    lifecycle_enabled: bool,
    processes: Option<Arc<ProcessSessions>>,
    ordering: Arc<crate::host::activity_order::State>,
) -> Result<()> {
    let stream = async {
        loop {
            match updates.recv().await {
                Ok(LiveUpdate::Text(update)) => {
                    if !text_enabled {
                        continue;
                    }
                    let visible = {
                        let state = sessions.lock().unwrap();
                        state.can_deliver(&update.session)
                            && match &update.kind {
                                LiveTextKind::Assistant(_) => true,
                                LiveTextKind::Delivery { .. } => {
                                    state.negotiated.contains(crate::host::chats::CAPABILITY)
                                }
                                LiveTextKind::QuestionReply(_) => state
                                    .negotiated
                                    .contains(super::extensions::QUESTION_BATCH_LIST),
                                LiveTextKind::SkillInput { .. } => state
                                    .negotiated
                                    .contains(super::extensions::MESSAGE_CONTEXT),
                            }
                    };
                    if !visible {
                        continue;
                    }
                    let mut offset = update.offset;
                    let mut replace = update.replace;
                    let mut text = update.text.as_ref();
                    while !text.is_empty()
                        || (replace && matches!(&update.kind, LiveTextKind::SkillInput { .. }))
                    {
                        let end = text.floor_char_boundary(text.len().min(CHUNK_BYTES));
                        let (part, remaining) = text.split_at(end);
                        let chunk = ContentChunk::new(part.to_owned().into())
                            .message_id(update.message.as_str());
                        let mut metadata = json!({
                            "turnId": update.turn,
                            "offsetBytes": offset,
                            "replace": replace,
                        });
                        let event = match &update.kind {
                            LiveTextKind::Delivery { input, origin } => {
                                metadata["inputId"] = json!(input);
                                metadata["delivery"] = json!(origin);
                                SessionUpdate::UserMessageChunk(chunk)
                            }
                            LiveTextKind::Assistant(citations) => {
                                if replace && !citations.is_empty() {
                                    metadata["citations"] =
                                        super::projection::citation_metadata(citations);
                                }
                                SessionUpdate::AgentMessageChunk(chunk)
                            }
                            LiveTextKind::QuestionReply(replies) => {
                                if replace {
                                    metadata["questionReplies"] =
                                        question_replies_metadata(replies);
                                }
                                SessionUpdate::UserMessageChunk(chunk)
                            }
                            LiveTextKind::SkillInput {
                                input,
                                display_parts,
                            } => {
                                metadata["inputId"] = json!(input);
                                if replace {
                                    metadata["displayParts"] = json!(display_parts);
                                }
                                SessionUpdate::UserMessageChunk(chunk)
                            }
                        };
                        if sessions
                            .lock()
                            .unwrap()
                            .negotiated
                            .contains(super::projection::ACTIVITY_ORDER)
                        {
                            metadata.as_object_mut().unwrap().extend(
                                crate::host::activity_order::metadata(ordering.message(
                                    &update.session,
                                    &update.turn,
                                    &update.message,
                                ))
                                .as_object()
                                .unwrap()
                                .clone(),
                            );
                        }
                        send_update(
                            &connection,
                            &delivery,
                            &sessions,
                            &update.session,
                            event,
                            CAPABILITY,
                            metadata,
                        )
                        .await?;
                        offset += end;
                        replace = false;
                        text = remaining;
                    }
                }
                Ok(LiveUpdate::HostedSearch {
                    session,
                    turn,
                    message,
                    status,
                    action,
                    settled,
                }) => {
                    if !text_enabled || !sessions.lock().unwrap().can_deliver(&session) {
                        continue;
                    }
                    let (update, mut metadata) = super::projection::hosted_activity(
                        &message,
                        status,
                        action.as_ref(),
                        settled,
                        json!({"turnId":turn}),
                    );
                    if sessions
                        .lock()
                        .unwrap()
                        .negotiated
                        .contains(super::projection::ACTIVITY_ORDER)
                    {
                        metadata.as_object_mut().unwrap().extend(
                            crate::host::activity_order::metadata(
                                ordering.message(&session, &turn, &message),
                            )
                            .as_object()
                            .unwrap()
                            .clone(),
                        );
                    }
                    send_update(
                        &connection,
                        &delivery,
                        &sessions,
                        &session,
                        update,
                        CAPABILITY,
                        metadata,
                    )
                    .await?;
                }
                Ok(LiveUpdate::Activity(update)) => {
                    if !text_enabled || !sessions.lock().unwrap().can_deliver(&update.session) {
                        continue;
                    }
                    let outcome = update
                        .result
                        .as_ref()
                        .map_or(Outcome::Running, |result| Outcome::Finished(result.status));
                    let (notification, mut metadata) = activity_update(
                        &update.message,
                        &update.call,
                        outcome,
                        update.result.as_deref(),
                        json!({"turnId": update.turn}),
                        sessions
                            .lock()
                            .unwrap()
                            .negotiated
                            .contains(super::extensions::tool_images::CAPABILITY)
                            .then_some(&update.session),
                        update.library_picks.as_deref(),
                    );
                    if sessions
                        .lock()
                        .unwrap()
                        .negotiated
                        .contains(super::projection::ACTIVITY_ORDER)
                    {
                        metadata.as_object_mut().unwrap().extend(
                            crate::host::activity_order::metadata(ordering.call(
                                &update.session,
                                &update.turn,
                                &update.call.id,
                            ))
                            .as_object()
                            .unwrap()
                            .clone(),
                        );
                    }
                    send_update(
                        &connection,
                        &delivery,
                        &sessions,
                        &update.session,
                        notification,
                        CAPABILITY,
                        metadata,
                    )
                    .await?;
                }
                Ok(LiveUpdate::Compaction(update)) => {
                    if !sessions
                        .lock()
                        .unwrap()
                        .negotiated
                        .contains(super::extensions::compaction::ITEMS)
                    {
                        continue;
                    }
                    send(
                        &connection,
                        &delivery,
                        &sessions,
                        &update.session,
                        ContentChunk::new("".to_owned().into()),
                        super::extensions::compaction::ITEMS,
                        json!({"turnId": update.turn, "item": update.item}),
                    )
                    .await?;
                }
                Ok(LiveUpdate::Lifecycle(update)) => {
                    if !lifecycle_enabled {
                        continue;
                    }
                    let metadata = match update.fact {
                        LifecycleFact::Settled(status) => {
                            json!({"kind": "settled", "turnId": update.turn, "status": status})
                        }
                        LifecycleFact::AutomaticCompactionSettled(status) => {
                            json!({"kind": "automatic_compaction_settled", "turnId": update.turn, "status": status})
                        }
                        LifecycleFact::ApprovalRequired(wait) => {
                            json!({"kind": "approval_required", "turnId": update.turn, "waitId": wait})
                        }
                        LifecycleFact::QuestionAsked(wait) => {
                            json!({"kind": "question_asked", "turnId": update.turn, "waitId": wait})
                        }
                        LifecycleFact::ProviderRetry { position, progress } => json!({
                            "kind": "provider_retry",
                            "turnId": update.turn,
                            "journalPosition": position,
                            "providerRetry": progress.map(ProviderRetry::from),
                        }),
                    };
                    send(
                        &connection,
                        &delivery,
                        &sessions,
                        &update.session,
                        ContentChunk::new("".to_owned().into()),
                        LIFECYCLE,
                        metadata,
                    )
                    .await?;
                }
                Ok(LiveUpdate::Processes(update)) => {
                    if processes.is_none() {
                        continue;
                    }
                    send(
                        &connection,
                        &delivery,
                        &sessions,
                        &update.session,
                        ContentChunk::new("".to_owned().into()),
                        super::extensions::PROCESSES,
                        json!({"processes": update.processes}),
                    )
                    .await?;
                }
                Err(RecvError::Lagged(_)) => {
                    let attached = sessions.lock().unwrap().attached.clone();
                    if let Some(processes) = &processes {
                        // A missed change is replaced by the current list.
                        for session in &attached {
                            send(
                                &connection,
                                &delivery,
                                &sessions,
                                session,
                                ContentChunk::new("".to_owned().into()),
                                super::extensions::PROCESSES,
                                json!({"processes": processes.list(session)}),
                            )
                            .await?;
                        }
                    }
                    let resync_capability = if text_enabled {
                        CAPABILITY
                    } else if lifecycle_enabled {
                        LIFECYCLE
                    } else {
                        continue;
                    };
                    for session in attached {
                        send(
                            &connection,
                            &delivery,
                            &sessions,
                            &session,
                            ContentChunk::new("".to_owned().into()),
                            resync_capability,
                            json!({"resyncRequired": true}),
                        )
                        .await?;
                    }
                }
                Err(RecvError::Closed) => return Ok(()),
            }
        }
    };
    tokio::select! {
        _ = connection.incoming_closed() => Ok(()),
        result = stream => result,
    }
}

async fn send(
    connection: &ConnectionTo<Client>,
    delivery: &Delivery,
    sessions: &Mutex<ConnectionSessions>,
    session: &agent_kit_core::SessionId,
    chunk: ContentChunk,
    capability: &'static str,
    metadata: Value,
) -> Result<()> {
    send_update(
        connection,
        delivery,
        sessions,
        session,
        SessionUpdate::AgentMessageChunk(chunk),
        capability,
        metadata,
    )
    .await
}

async fn send_update(
    connection: &ConnectionTo<Client>,
    delivery: &Delivery,
    sessions: &Mutex<ConnectionSessions>,
    session: &agent_kit_core::SessionId,
    update: SessionUpdate,
    capability: &'static str,
    metadata: Value,
) -> Result<()> {
    delivery
        .send_if(|| {
            let state = sessions.lock().unwrap();
            if !state.can_deliver(session) {
                return Ok(false);
            }
            let mut meta = [(capability.into(), metadata.clone())]
                .into_iter()
                .collect::<agent_client_protocol::v1::schema::Meta>();
            if metadata.get("activityOrder").is_some()
                || metadata.get("activityOrderIncomplete").is_some()
            {
                meta.insert(super::projection::ACTIVITY_ORDER.into(), metadata);
            }
            connection.send_notification(
                SessionNotification::new(session.as_str().to_owned(), update.clone()).meta(meta),
            )?;
            Ok(true)
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::live::{Lifecycle, LiveProcesses};
    use crate::host::{DATABASE_FILE, Host, open_store};
    use agent_client_protocol::{Agent, Channel, RawJsonRpcMessage, TransportFrame};
    use agent_kit_core::turn::JournalPosition;
    use agent_kit_core::{SessionId, TurnId};
    use futures_util::StreamExt;
    use std::time::Duration;
    use tokio::sync::broadcast;

    #[tokio::test]
    async fn lifecycle_only_connection_reloads_after_lag_drops_a_retry_clear() {
        let root = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(root.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        open_store(&root.path().join(DATABASE_FILE)).unwrap();
        let ordering = Host::open(root.path(), None).unwrap().activity_order;
        let session = SessionId::new("observed-chat").unwrap();
        let sessions = Arc::new(Mutex::new(ConnectionSessions {
            attached: [session.clone()].into(),
            ..Default::default()
        }));
        let (publisher, updates) = broadcast::channel(1);
        assert!(
            publisher
                .send(LiveUpdate::Lifecycle(Lifecycle {
                    session: session.clone(),
                    turn: TurnId::new("active-turn").unwrap(),
                    fact: LifecycleFact::ProviderRetry {
                        position: JournalPosition(2),
                        progress: None
                    },
                }))
                .is_ok()
        );
        assert!(
            publisher
                .send(LiveUpdate::Processes(LiveProcesses {
                    session: session.clone(),
                    processes: Vec::new(),
                }))
                .is_ok()
        );
        drop(publisher);

        let (transport, mut peer) = Channel::duplex();
        let run = Agent.v1().connect_with(transport, async |connection| {
            forward(
                connection,
                Arc::new(Delivery::new()),
                sessions,
                updates,
                false,
                true,
                None,
                ordering,
            )
            .await
        });
        let read = async {
            let frame = tokio::time::timeout(Duration::from_secs(2), peer.rx.next())
                .await
                .unwrap()
                .unwrap();
            let TransportFrame::Single(RawJsonRpcMessage::Notification(notification)) = frame
            else {
                panic!("expected session/update after the missed lifecycle fact");
            };
            assert_eq!(notification.method.as_ref(), "session/update");
            let params = serde_json::to_value(notification).unwrap()["params"].clone();
            assert_eq!(params["sessionId"], session.as_str());
            assert_eq!(params["update"]["content"]["text"], "");
            assert_eq!(params["_meta"][LIFECYCLE], json!({"resyncRequired": true}));
            assert!(params["_meta"].get(CAPABILITY).is_none());
        };
        let (result, ()) = tokio::join!(run, read);
        result.unwrap();
    }
}
