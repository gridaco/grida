//! Collect existing FX operations when the user continues their native turn.
use super::*;

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[request(method = "_co.grida/fx/recover-command", response = RecoveryReply)]
#[serde(rename_all = "camelCase")]
struct Recover {
    #[serde(flatten)]
    id: CommandId,
    tool_call_id: ToolCallId,
    image_binding: BindingId,
    action: RecoveryAction,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum RecoveryAction {
    Collect,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcResponse)]
struct RecoveryReply {
    operations: Vec<Activity>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Activity {
    id: String,
    kind: Kind,
    status: Status,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    placement: Option<Placement>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    outputs: Vec<Output>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Placement {
    Pending,
    Unavailable,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Call,
    Workflow,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Authorized,
    Accepted,
    Pending,
    Recoverable,
    Uncertain,
    Ok,
    Failed,
    Cancelled,
    Waiting,
    Paused,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Output {
    name: String,
    path: PathBuf,
    media_type: String,
}

impl CommandHost {
    pub(crate) async fn collect(
        &self,
        operation: &OperationId,
        tool_call_id: &ToolCallId,
    ) -> Result<Option<agent_kit_core::messages::Message>> {
        let request = Recover {
            id: CommandId {
                session_id: self.session_id.clone(),
                turn_id: self.turn_id.clone(),
                call_id: operation.clone(),
            },
            tool_call_id: tool_call_id.clone(),
            image_binding: self.image_binding.clone(),
            action: RecoveryAction::Collect,
        };
        // Desktop owns the collection deadline for each accepted job. A turn
        // interruption drops this ACP request and cancels collection on Main.
        let reply = self
            .client
            .send_request(request)
            .block_task()
            .await
            .map_err(|_| Error::new(ErrorKind::Unavailable, "fx_command_recovery_unavailable"))?;
        reply.observation(tool_call_id)
    }
}

impl RecoveryReply {
    fn observation(&self, call: &ToolCallId) -> Result<Option<agent_kit_core::messages::Message>> {
        use agent_kit_core::messages::{Content, Message, Provenance, ProvenanceKind, Role};
        if self.operations.is_empty() {
            return Ok(None);
        }
        let invalid = || Error::new(ErrorKind::InvalidInput, "invalid_fx_command_receipt");
        let valid = self.operations.iter().all(|entry| {
            entry.id.len() == 32
                && entry.id.bytes().all(|b| b.is_ascii_hexdigit())
                && entry.outputs.iter().all(|out| {
                    out.path.is_absolute() && !out.name.is_empty() && !out.media_type.is_empty()
                })
        });
        if !valid {
            return Err(invalid());
        }
        let details = serde_json::to_string(&self.operations).map_err(|_| invalid())?;
        if details.len() > 64 * 1024 {
            return Err(invalid());
        }
        let workflow_note = if self.operations.iter().any(|entry| {
            matches!(entry.kind, Kind::Workflow)
                && !matches!(
                    entry.status,
                    Status::Ok | Status::Cancelled | Status::Failed
                )
        }) {
            " Continue can retry delivery of completed workflow outputs. If workflow steps are unfinished, a new Desktop shell command cannot resume them under the original authorization. Report the recorded state without starting another run."
        } else {
            ""
        };
        let fingerprint = agent_kit_core::Fingerprint::of(&(call, &self.operations))?;
        Ok(Some(Message {
            id: agent_kit_core::MessageId::new(format!(
                "desktop-fx-recovery/{}",
                fingerprint.to_hex()
            ))?,
            role: Role::User,
            phase: None,
            content: vec![Content::Text(format!(
                "Desktop recovered these FX operation records for command tool call {}. The shell exit status is recorded separately.{workflow_note}\n{details}",
                call.as_str()
            ))],
            provenance: Provenance {
                source: "desktop-fx-recovery".into(),
                kind: ProvenanceKind::Observed,
                fingerprint: Some(fingerprint),
            },
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn recovery_waits_for_desktop_and_cancels_an_interrupted_request() {
        use agent_client_protocol::{Agent, Channel, TransportFrame};
        use futures_util::StreamExt;
        use serde_json::{Value, json};

        let (worker, mut desktop) = Channel::duplex();
        let (cancelled, confirmation) = tokio::sync::oneshot::channel();
        let native = Agent.v1().connect_with(worker, async move |client| {
            let host = CommandHost::new(
                client,
                BindingId::new("binding").unwrap(),
                SessionId::new("session").unwrap(),
                TurnId::new("turn").unwrap(),
            );
            let operation = OperationId::new("operation").unwrap();
            let tool = ToolCallId::new("tool").unwrap();
            assert!(host.collect(&operation, &tool).await.unwrap().is_some());
            // Dropping the future is how a turn interruption stops collection.
            assert!(
                tokio::time::timeout(Duration::from_secs(1), host.collect(&operation, &tool))
                    .await
                    .is_err()
            );
            confirmation.await.unwrap();
            Ok(())
        });
        let supervisor = async {
            let request = desktop.rx.next().await.unwrap().to_json().unwrap();
            let request: Value = serde_json::from_str(&request).unwrap();
            assert_eq!(request["method"], "_co.grida/fx/recover-command");
            tokio::time::sleep(Duration::from_secs(180)).await;
            let reply = json!({"jsonrpc":"2.0","id":request["id"],"result":{"operations":[
                {"id":"a".repeat(32),"kind":"call","status":"ok"}
            ]}});
            desktop
                .tx
                .unbounded_send(TransportFrame::parse_json(&reply.to_string()))
                .unwrap();
            let request = desktop.rx.next().await.unwrap().to_json().unwrap();
            let request: Value = serde_json::from_str(&request).unwrap();
            let cancel = desktop.rx.next().await.unwrap().to_json().unwrap();
            let cancel: Value = serde_json::from_str(&cancel).unwrap();
            assert_eq!(cancel["method"], "$/cancel_request");
            assert_eq!(cancel["params"]["requestId"], request["id"]);
            cancelled.send(()).unwrap();
        };
        let (result, ()) = tokio::join!(native, supervisor);
        result.unwrap();
    }

    #[test]
    fn authenticated_outputs_form_one_repeatable_observation_for_their_command() {
        let call = ToolCallId::new("tool-1").unwrap();
        let mut reply: RecoveryReply = serde_json::from_value(serde_json::json!({"operations":[
            {"id":"a".repeat(32), "kind":"call", "status":"recoverable", "placement":"pending", "outputs":[{"name":"image","path":"/chat/generated/study.png","mediaType":"image/png"}]},
            {"id":"b".repeat(32), "kind":"workflow", "status":"recoverable"}
        ]})).unwrap();
        let message = reply.observation(&call).unwrap().unwrap();
        assert!(crate::host::message_context::is_supplemental(&message));
        assert_eq!(reply.observation(&call).unwrap().unwrap(), message);
        assert_ne!(
            reply
                .observation(&ToolCallId::new("other").unwrap())
                .unwrap()
                .unwrap()
                .id,
            message.id
        );
        let agent_kit_core::messages::Content::Text(text) = &message.content[0] else {
            panic!()
        };
        assert!(
            text.contains("/chat/generated/study.png") && text.contains(r#""placement":"pending""#)
        );
        assert!(text.contains("retry delivery of completed workflow outputs"));
        assert!(text.contains("If workflow steps are unfinished"));
        reply.operations[0].status = Status::Ok;
        reply.operations[0].placement = None;
        reply.operations[1].status = Status::Ok;
        let completed = reply.observation(&call).unwrap().unwrap();
        let agent_kit_core::messages::Content::Text(text) = &completed.content[0] else {
            panic!()
        };
        assert!(!text.contains("unfinished") && text.contains("/chat/generated/study.png"));
        assert!(!text.contains("placement"));
        reply.operations[0].outputs[0].path = PathBuf::from("relative.png");
        assert!(reply.observation(&call).is_err());
        assert!(
            RecoveryReply {
                operations: Vec::new()
            }
            .observation(&call)
            .unwrap()
            .is_none()
        );
    }
}
