//! GRIDA-SEC-004 — resolve an exact same-turn capture before asking Desktop to transfer it.

use super::*;
use crate::file_tools::{
    CAPTURE_IMAGE_REFERENCE, WORKSPACE_IMAGE_REFERENCE_SCHEMA, workspace_reference_path,
};
use crate::host::{images, retained_inputs::WORKSPACE_REFERENCE};
use agent_kit_core::messages::{MediaRef, ToolArguments};
use agent_kit_core::{CancellationToken, OperationId};

pub(crate) const CAPABILITY: &str = "co.grida/media/workspace-reference";
pub(in crate::host) fn unavailable() -> agent_kit_core::Error {
    problem(
        ErrorKind::Unavailable,
        "workspace_image_reference_unavailable",
    )
}

#[derive(Clone)]
pub(super) struct Scope {
    store: Arc<SqliteStore>,
    turn: TurnBinding,
    storage: Arc<RetainedInputs>,
    grant: GrantSelection,
}

impl Scope {
    pub(super) fn new(
        store: Arc<SqliteStore>,
        turn: TurnBinding,
        storage: Arc<RetainedInputs>,
        grant: GrantSelection,
    ) -> Self {
        Self {
            store,
            turn,
            storage,
            grant,
        }
    }

    pub(super) async fn resolve(
        &self,
        id: OperationId,
        cancellation: &CancellationToken,
    ) -> Result<ImageReference> {
        tokio::select! {
            biased;
            () = cancellation.cancelled() => Err(unavailable()),
            result = self.read(id) => result,
        }
    }

    async fn read(&self, id: OperationId) -> Result<ImageReference> {
        let reference = id.as_str().to_owned();
        let turn = self.turn.clone();
        let grant = self.grant.clone();
        let (path, media) = self
            .store
            .inspect_turn_with(turn.session.clone(), turn.turn.clone(), move |state| {
                if state.binding() != &turn
                    || state.outcome().is_some()
                    || !state.controls().admits_work()
                {
                    return Err(unavailable());
                }
                let operation = state.operations().get(&id).ok_or_else(unavailable)?;
                source(operation, &id, &turn.session, &grant).ok_or_else(unavailable)
            })
            .await?;
        let png = read_png(self.storage.clone(), media).await?;
        Ok(ImageReference {
            kind: edit::SourceKind::Workspace,
            id: reference,
            png,
            path: Some(path),
            original_png: true,
        })
    }
}

fn source(
    operation: &OperationState,
    id: &OperationId,
    session: &SessionId,
    grant: &GrantSelection,
) -> Option<(String, MediaRef)> {
    let OperationInput::Tool(invocation) = &operation.record.input else {
        return None;
    };
    if operation.record.id != *id
        || invocation.id() != id
        || invocation.definition().id.as_str() != CAPTURE_IMAGE_REFERENCE
        || invocation.definition().version != 1
        || operation.record.grants != *grant
        || operation.attempts.is_empty()
    {
        return None;
    }
    let OperationOutcome::Tool(outcome) = operation.outcome()? else {
        return None;
    };
    if outcome.status != OutcomeStatus::Succeeded || outcome.truncated {
        return None;
    }
    let ToolArguments::Json(arguments) = invocation.arguments() else {
        return None;
    };
    let arguments = arguments.as_object()?;
    let path = arguments.get("path")?.as_str()?;
    let details = outcome.structured.as_ref()?.as_object()?;
    if arguments.len() != 1
        || !workspace_reference_path(path)
        || details.len() != 2
        || details.get("path")?.as_str()? != path
        || details.get("reference_id")?.as_str()? != id.as_str()
    {
        return None;
    }
    let receipt = outcome.receipt.as_ref()?;
    if receipt.schema().as_str() != WORKSPACE_IMAGE_REFERENCE_SCHEMA
        || receipt.version() != 1
        || receipt.bytes().len() > 2048
    {
        return None;
    }
    let media: MediaRef = serde_json::from_slice(receipt.bytes()).ok()?;
    let asset = images::asset_ref(&media).ok()?;
    (asset.owner() == session
        && asset.id().as_str().starts_with(WORKSPACE_REFERENCE)
        && (1..=images::MAX_IMAGE_BYTES as u64).contains(&asset.size()))
    .then(|| (path.to_owned(), media))
}

pub(super) fn reference_property() -> Value {
    json!({"type": "string", "minLength": 1, "maxLength": 256})
}

pub(super) fn model_property() -> Value {
    json!({
        "type": "string", "minLength": 1, "maxLength": 256,
        "description": "A requested edit provider or exact model route. Omit to use the captured Desktop preference."
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_kit_core::authority::AuthorityBinding;
    use agent_kit_core::tools::Invocation;
    use agent_kit_core::turn::{AttemptRecord, OperationRecord};
    use agent_kit_core::{AttemptId, Fingerprint, GrantId, PrincipalId, ScopeId};

    #[test]
    fn source_requires_the_successful_capture_grant_and_exact_path() {
        let id = OperationId::new("capture").unwrap();
        let session = SessionId::new("session").unwrap();
        let grant = GrantSelection {
            authority: AuthorityBinding {
                principal: PrincipalId::new("grida-local").unwrap(),
                binding: BindingId::new("native-permissions/fixture").unwrap(),
                scope: ScopeId::new("fixture-input").unwrap(),
            },
            grants: vec![GrantId::new("workspace-file-read").unwrap()],
        };
        let path = "assets/reference.png";
        let asset = serde_json::from_value::<AssetRef>(json!({
            "owner": session, "id": "workspace-reference/fixture", "name": images::NAME,
            "version": 1, "size": 128, "digest": ([7_u8; 32]),
        }))
        .unwrap();
        let media = images::media(&asset).unwrap();
        let definition = ToolDefinition {
            id: ToolId::new(CAPTURE_IMAGE_REFERENCE).unwrap(),
            version: 1,
            description: "Capture a reference".into(),
            input: InputFormat::Json(json!({"type":"object"})),
            max_input_bytes: 4096,
            max_output_bytes: 4096,
            recovery: RecoveryKind::Unavailable,
        };
        let arguments = ToolArguments::Json(json!({"path": path}));
        let fingerprint = Fingerprint::of(&(&definition, &arguments)).unwrap();
        let invocation: Invocation = serde_json::from_value(json!({
            "id": id, "definition": definition, "arguments": arguments, "fingerprint": fingerprint,
        }))
        .unwrap();
        let mut outcome = ToolOutcome {
            status: OutcomeStatus::Succeeded,
            content: vec![],
            structured: Some(json!({"reference_id":id,"path":path})),
            receipt: Some(
                crate::host::encode(WORKSPACE_IMAGE_REFERENCE_SCHEMA, 1, &media).unwrap(),
            ),
            truncated: false,
        };
        let operation = |outcome| OperationState {
            record: OperationRecord {
                id: id.clone(),
                input: OperationInput::Tool(invocation.clone()),
                origin: None,
                source_call: None,
                grants: grant.clone(),
            },
            attempts: vec![AttemptRecord {
                id: AttemptId::new("capture-attempt").unwrap(),
                outcome: Some(OperationOutcome::Tool(outcome)),
                prior_outcomes: vec![],
            }],
            rejection: None,
        };
        assert_eq!(
            source(&operation(outcome.clone()), &id, &session, &grant),
            Some((path.into(), media))
        );
        let foreign = SessionId::new("foreign").unwrap();
        assert!(source(&operation(outcome.clone()), &id, &foreign, &grant).is_none());
        let mut other_grant = grant.clone();
        other_grant.authority.scope = ScopeId::new("other-input").unwrap();
        assert!(source(&operation(outcome.clone()), &id, &session, &other_grant).is_none());
        outcome.structured.as_mut().unwrap()["path"] = json!("assets/other.png");
        assert!(source(&operation(outcome), &id, &session, &grant).is_none());
    }

    #[test]
    fn declined_workspace_edit_preserves_the_reference_specific_result() {
        let decline =
            Reply::ReferenceDeclined.outcome(None, Some(ReferenceOrigin::Workspace), None);
        assert_eq!(decline.status, OutcomeStatus::Failed);
        assert_eq!(
            decline.structured,
            Some(json!({"status":"reference_declined"}))
        );
    }
}
