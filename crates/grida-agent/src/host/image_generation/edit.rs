//! GRIDA-SEC-004 — one hosted image edit uses an exact current-turn reference.
use super::*;
use agent_kit_core::Fingerprint;
use agent_kit_core::ToolCallId;
use sha2::{Digest, Sha256};
use std::collections::HashMap;

pub(crate) const CAPABILITY: &str = "co.grida/media/edit-image";
pub(crate) const REFERENCE_WORKFLOW_CAPABILITY: &str = "co.grida/media/reference-workflow";
pub(crate) const RECOVERY_CAPABILITY: &str = "co.grida/media/recover-image-edit";
pub(super) const IMAGE_VERSION_OFFSET: u32 = 48;
pub(super) const REFERENCE_WORKFLOW_VERSION_OFFSET: u32 = 56;
pub(super) const WORKSPACE_VERSION_OFFSET: u32 = 8;
pub(super) const WORKSPACE_REFERENCE_WORKFLOW_VERSION_OFFSET: u32 = 10;
const MAX_WITNESSES: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EditScope {
    session_id: SessionId,
    turn_id: TurnId,
    call_id: OperationId,
    tool_call_id: ToolCallId,
    image_binding: BindingId,
}

impl EditScope {
    fn is_active(&self, work: &super::super::Work) -> bool {
        !work.closed
            && work.active.get(&self.session_id).is_some_and(|active| {
                active.admitted && active.turn == self.turn_id && active.pending_stop.is_none()
            })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum SourceKind {
    Attachment,
    Library,
    Workspace,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReferenceIdentity {
    kind: SourceKind,
    id: String,
    sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    original_png: Option<bool>,
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize, JsonRpcRequest)]
#[request(method = "_co.grida/media/check-image-edit", response = CheckReply)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Check {
    scope: EditScope,
    proof: Uuid,
    prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    background: Option<Background>,
    reference: ReferenceIdentity,
}

impl std::fmt::Debug for Check {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CheckImageEdit")
            .field("scope", &self.scope)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, JsonRpcResponse)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CheckReply {
    pub(crate) current: bool,
    #[serde(default)]
    pub(crate) reference_current: bool,
}

#[derive(Clone, Deserialize, Serialize)]
struct Reference {
    #[serde(flatten)]
    identity: ReferenceIdentity,
    png: String,
}

#[derive(Clone, Deserialize, Serialize, JsonRpcRequest)]
#[request(method = "_co.grida/media/edit-image", response = Reply)]
struct Start {
    #[serde(flatten)]
    scope: EditScope,
    proof: Uuid,
    prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    background: Option<Background>,
    reference: Reference,
}

impl std::fmt::Debug for Start {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StartImageEdit")
            .field("scope", &self.scope)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonRpcRequest)]
#[request(method = "_co.grida/media/recover-image-edit", response = Reply)]
#[serde(transparent)]
struct Recover(EditScope);

#[derive(Clone, Default)]
pub(super) struct Witnesses(Arc<Mutex<HashMap<Uuid, Check>>>);

impl Witnesses {
    pub(super) fn clear(&self) {
        self.0.lock().unwrap().clear();
    }

    fn insert(&self, check: Check) -> Option<WitnessLease> {
        let mut retained = self.0.lock().unwrap();
        if retained.len() >= MAX_WITNESSES || retained.contains_key(&check.proof) {
            return None;
        }
        let id = check.proof;
        retained.insert(id, check);
        Some(WitnessLease {
            owner: self.clone(),
            id,
        })
    }

    fn admits(&self, check: &Check) -> bool {
        self.0.lock().unwrap().get(&check.proof) == Some(check)
    }
}

struct WitnessLease {
    owner: Witnesses,
    id: Uuid,
}

impl Drop for WitnessLease {
    fn drop(&mut self) {
        self.owner.0.lock().unwrap().remove(&self.id);
    }
}

impl Check {
    pub(crate) fn session_id(&self) -> &SessionId {
        &self.scope.session_id
    }

    fn committed_current(&self, state: &TurnState) -> CheckReply {
        let scope = &self.scope;
        let reference_current = state.binding().session == scope.session_id
            && state.binding().turn == scope.turn_id
            && state.controls().admits_work()
            && !state.is_suspended()
            && state.outcome().is_none()
            && state
                .operations()
                .get(&scope.call_id)
                .is_some_and(OperationState::is_running)
            && eligible(state, &scope.call_id, &scope.image_binding).as_ref()
                == Some(&scope.tool_call_id);
        let current = reference_current
            && super::super::queue_actions::direct_image_request(state, &scope.call_id)
            && (state.binding().epoch == 1
                || (self.reference.kind == SourceKind::Library
                    && super::super::library::picker_authorizes_reference(
                        state,
                        &self.reference.id,
                    )));
        CheckReply {
            current,
            reference_current,
        }
    }
}

impl Host {
    pub(crate) async fn check_image_edit(&self, check: Check) -> CheckReply {
        let Some(connection) = self.image_connection() else {
            return CheckReply::default();
        };
        if !connection.1.admits(&check) || !self.image_edit_active(&check.scope).await {
            return CheckReply::default();
        }
        let committed = check.clone();
        let inspected = self
            .store
            .inspect_with_current(check.scope.session_id.clone(), move |state| {
                Ok(state.map_or_else(CheckReply::default, |state| {
                    committed.committed_current(state)
                }))
            })
            .await;
        let Ok((_, current)) = inspected else {
            return CheckReply::default();
        };
        if current.reference_current
            && self.image_edit_active(&check.scope).await
            && connection.1.admits(&check)
        {
            current
        } else {
            CheckReply::default()
        }
    }

    async fn image_edit_active(&self, scope: &EditScope) -> bool {
        let work = self.work.lock().await;
        scope.is_active(&work)
    }
}

fn eligible(
    state: &TurnState,
    call_id: &OperationId,
    image_binding: &BindingId,
) -> Option<ToolCallId> {
    let operation = state.operations().get(call_id)?;
    let OperationInput::Tool(invocation) = &operation.record.input else {
        return None;
    };
    let name = invocation.definition().id.as_str();
    let version = invocation.definition().version;
    let legacy = matches!((name, version), (TOOL, 49..=64) | (WORKSPACE_TOOL, 11..=14))
        && operation.record.grants.authority.binding == *image_binding;
    let fx = reference_command::operation(invocation, &operation.record.grants).is_some();
    if (!legacy && !fx) || generation_operation(state, operation).is_none() {
        return None;
    }
    operation.record.source_call.clone()
}

impl DispatchImage {
    pub(super) fn edit_enabled(&self) -> bool {
        self.use_command
            && self.hosted.is_some()
            && self.owner.hosted_media().is_some_and(|media| media.edit)
    }

    pub(super) fn reference_workflow_enabled(&self) -> bool {
        self.hosted.is_some()
            && self
                .owner
                .hosted_media()
                .is_some_and(|media| media.reference_workflow)
    }

    fn edit_client(&self, recover: bool) -> Option<ConnectionTo<Client>> {
        self.owner
            .connection
            .0
            .lock()
            .unwrap()
            .as_ref()
            .filter(|connection| {
                if recover {
                    connection.image_edit_recovery
                } else {
                    connection.image_edit
                }
            })
            .map(|connection| connection.client.clone())
    }

    async fn edit_scope(&self, call: &CapabilityCall) -> Option<EditScope> {
        let hosted = self.hosted.as_ref()?;
        let operation = call.operation.clone()?;
        let session = self.session.clone();
        let turn = hosted.turn.clone();
        let image = self.owner.binding.clone();
        hosted
            .host
            .store
            .inspect_turn_with(session.clone(), turn.clone(), move |state| {
                Ok(eligible(state, &operation, &image).map(|tool| EditScope {
                    session_id: session,
                    turn_id: turn,
                    call_id: operation,
                    tool_call_id: tool,
                    image_binding: image,
                }))
            })
            .await
            .ok()
            .flatten()
    }

    pub(super) async fn edit(
        &self,
        call: &CapabilityCall,
        prompt: String,
        model: Option<String>,
        background: Option<Background>,
        input: ImageReference,
    ) -> ToolOutcome {
        let unavailable = || ToolOutcome::failed("desktop_image_edit_unavailable");
        let (Some(scope), Some(client)) = (self.edit_scope(call).await, self.edit_client(false))
        else {
            return unavailable();
        };
        let ImageReference {
            kind,
            id,
            png,
            path,
            original_png,
        } = input;
        let Ok(bytes) = STANDARD.decode(&png) else {
            return unavailable();
        };
        let sha256 = Fingerprint::from_bytes(Sha256::digest(bytes).into()).to_hex();
        let reference = ReferenceIdentity {
            kind,
            id,
            sha256,
            path,
            original_png: (!original_png).then_some(false),
        };
        let proof = Uuid::new_v4();
        let Some(_lease) = self.owner.connection.1.insert(Check {
            scope: scope.clone(),
            proof,
            prompt: prompt.clone(),
            model: model.clone(),
            background,
            reference: reference.clone(),
        }) else {
            return unavailable();
        };
        let request = Start {
            scope,
            proof,
            prompt,
            model,
            background,
            reference: Reference {
                identity: reference,
                png,
            },
        };
        let reply = self
            .hosted_reply(call, false, async {
                client.send_request(request).block_task().await
            })
            .await;
        reply.outcome(
            self.placement_turn.as_ref(),
            match kind {
                SourceKind::Library => None,
                SourceKind::Attachment => Some(ReferenceOrigin::Attachment),
                SourceKind::Workspace => Some(ReferenceOrigin::Workspace),
            },
            self.output_directory.as_deref(),
        )
    }

    pub(super) async fn recover_edit(
        &self,
        call: &CapabilityCall,
        origin: Option<ReferenceOrigin>,
    ) -> ToolOutcome {
        let (Some(scope), Some(client)) = (self.edit_scope(call).await, self.edit_client(true))
        else {
            return ToolOutcome::uncertain();
        };
        let reply = self
            .hosted_reply(call, true, async {
                client.send_request(Recover(scope)).block_task().await
            })
            .await;
        reply.outcome(
            self.placement_turn.as_ref(),
            origin,
            self.output_directory.as_deref(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope() -> EditScope {
        EditScope {
            session_id: SessionId::new("chat").unwrap(),
            turn_id: TurnId::new("turn").unwrap(),
            call_id: OperationId::new("operation").unwrap(),
            tool_call_id: ToolCallId::new("tool-call").unwrap(),
            image_binding: BindingId::new("a".repeat(64)).unwrap(),
        }
    }

    #[test]
    fn older_check_reply_grants_no_reference_dispatch_authority() {
        let previous: CheckReply = serde_json::from_value(json!({"current": true})).unwrap();
        assert!(previous.current);
        assert!(!previous.reference_current);
        assert_eq!(
            serde_json::to_value(CheckReply::default()).unwrap(),
            json!({"current": false, "referenceCurrent": false})
        );
    }

    #[test]
    fn witness_pins_the_selected_bytes_route_and_lifetime() {
        let witnesses = Witnesses::default();
        let check = Check {
            scope: scope(),
            proof: Uuid::new_v4(),
            prompt: "Make the teal circle magenta.".into(),
            model: Some("gpt-image-2@chatgpt-subscription".into()),
            background: Some(Background::Opaque),
            reference: ReferenceIdentity {
                kind: SourceKind::Library,
                id: Uuid::new_v4().to_string(),
                path: None,
                sha256: "b".repeat(64),
                original_png: None,
            },
        };
        let lease = witnesses.insert(check.clone()).unwrap();
        assert!(witnesses.admits(&check));
        let mut different = check.clone();
        different.reference.sha256 = "c".repeat(64);
        assert!(!witnesses.admits(&different));
        different = check.clone();
        different.reference.original_png = Some(false);
        assert!(!witnesses.admits(&different));
        different = check.clone();
        different.model = Some("openrouter".into());
        assert!(!witnesses.admits(&different));
        drop(lease);
        assert!(!witnesses.admits(&check));
    }

    #[tokio::test]
    async fn pending_stop_and_subsequent_turn_revoke_live_edit_authority() {
        let mut work = super::super::super::Work::default();
        let scope = scope();
        let worker = tokio::spawn(std::future::pending::<()>());
        work.active.insert(
            scope.session_id.clone(),
            super::super::super::Active {
                turn: scope.turn_id.clone(),
                admitted: true,
                #[cfg(any(target_os = "macos", target_os = "linux"))]
                authored_image_turn: None,
                queued_steer: None,
                handle: worker.abort_handle(),
                pending_stop: None,
                missed_stop: false,
            },
        );
        assert!(scope.is_active(&work));
        work.active.get_mut(&scope.session_id).unwrap().pending_stop = Some(scope.turn_id.clone());
        assert!(!scope.is_active(&work));
        {
            let active = work.active.get_mut(&scope.session_id).unwrap();
            active.turn = TurnId::new("later").unwrap();
            active.pending_stop = None;
        }
        assert!(!scope.is_active(&work));
        worker.abort();
    }
}
