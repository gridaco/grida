//! GRIDA-SEC-004 — tool-host authority belongs to the captured endpoints and turn.

use super::{Host, problem};
use crate::editor_surfaces::mcp::GrantKind;
use crate::editor_surfaces::{LIST_OPEN, LegacyToolScope, READ_TEXT, REPLACE_TEXT};
use crate::mcp_client::McpClient;
use crate::surface_tools::{OPEN_SURFACE, headless_surface};
use crate::tool_host::{CapabilityGrant, ToolHost};
use agent_kit_core::authority::{
    AuthorityBinding, AuthorityRequest, AuthorityValidator, GrantSelection,
};
use agent_kit_core::inference::ToolOffer;
use agent_kit_core::tools::Inventory;
use agent_kit_core::turn::TurnBinding;
use agent_kit_core::{
    BindingId, BoxFuture, ErrorKind, Fingerprint, GrantId, PrincipalId, Result, ScopeId, ToolId,
};
use agent_kit_runtime::{AdmissionContext, ToolAdmission, ToolDecision, ToolGate};
use grida_agent_master::presentation;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

const HEADLESS_BINDING: &str = "grida-headless-surface-v1";
const DESKTOP_TOOLS_PRINCIPAL: &str = "desktop-tool-extension";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Capture {
    lease: BindingId,
    catalog: Fingerprint,
}

pub(super) struct HostTools {
    mcp: Option<McpClient>,
    local: Option<ToolHost>,
    capture: Capture,
    grants: BTreeMap<ToolId, CapabilityGrant>,
    recovery_only: BTreeSet<ToolId>,
    principal: &'static str,
    desktop_discovery: bool,
}

impl Host {
    /// Adds the explicitly trusted local MCP client to new headless Act work.
    /// The caller must finish composition before admitting requests.
    pub fn with_mcp_client(self, client: McpClient) -> Result<Self> {
        self.with_tools(Some(client), None)
    }

    /// Offer the built-in headless presentation capability to Act work.
    pub fn with_headless_surface(self) -> Result<Self> {
        self.with_tools(None, Some(headless_surface()?))
    }

    fn with_tools(mut self, mcp: Option<McpClient>, surface: Option<ToolHost>) -> Result<Self> {
        self.execution()?;
        let (previous_mcp, previous_surface) = if let Some(owner) = self.host_tools.take() {
            let owner = Arc::try_unwrap(owner)
                .map_err(|_| problem(ErrorKind::Conflict, "host_tool_owner_already_shared"))?;
            (owner.mcp, owner.local)
        } else {
            (None, None)
        };
        if mcp.is_some() && previous_mcp.is_some() {
            return Err(problem(ErrorKind::Conflict, "mcp_owner_already_configured"));
        }
        if surface.is_some() && previous_surface.is_some() {
            return Err(problem(
                ErrorKind::Conflict,
                "surface_owner_already_configured",
            ));
        }
        self.host_tools = Some(Arc::new(HostTools::new(
            mcp.or(previous_mcp),
            surface.or(previous_surface),
        )?));
        Ok(self)
    }

    pub(super) fn capture_host_tools(&self, allowed: bool) -> Result<Option<Capture>> {
        self.host_tools
            .as_ref()
            .filter(|_| allowed)
            .map(|owner| {
                owner.ensure_open()?;
                Ok(owner.capture.clone())
            })
            .transpose()
    }

    pub(super) fn retained_host_tools(&self, capture: &Capture) -> Result<Arc<HostTools>> {
        let owner = self
            .host_tools
            .as_ref()
            .filter(|owner| &owner.capture == capture)
            .ok_or_else(|| {
                problem(
                    ErrorKind::Unavailable,
                    if capture.lease.as_str() == HEADLESS_BINDING {
                        "retained_surface_definition_unavailable"
                    } else {
                        "retained_mcp_lease_unavailable"
                    },
                )
            })?;
        owner.ensure_open()?;
        Ok(owner.clone())
    }
}

impl HostTools {
    pub(super) fn has_mcp(&self) -> bool {
        self.mcp.is_some()
    }

    pub(super) fn has_local_surface(&self) -> bool {
        self.grants
            .keys()
            .any(|id| matches!(id.as_str(), OPEN_SURFACE | LIST_OPEN))
    }

    fn new(mcp: Option<McpClient>, surface: Option<ToolHost>) -> Result<Self> {
        let lease = mcp
            .as_ref()
            .map(|client| Ok(client.lease().clone()))
            .unwrap_or_else(|| BindingId::new(HEADLESS_BINDING))?;
        let principal = if mcp.is_some() {
            "local-mcp"
        } else {
            "local-headless"
        };
        Self::with_local(mcp, surface, &[OPEN_SURFACE], lease, principal)
    }

    pub(super) fn editor(
        surface: ToolHost,
        lease: BindingId,
        scope: &LegacyToolScope,
        desktop_discovery: bool,
    ) -> Result<Self> {
        let mut capabilities = if scope.browser {
            crate::browser_tools::names(scope.workbench_tools).to_vec()
        } else {
            let mut capabilities = Vec::new();
            if scope.inventory {
                capabilities.push(LIST_OPEN);
            }
            if scope.presentation {
                capabilities.push(presentation::OPEN);
            }
            capabilities
        };
        if scope.svg_target.is_some() {
            capabilities.extend([READ_TEXT, REPLACE_TEXT]);
        }
        let mut owner = Self::local(surface, lease, presentation::PRINCIPAL, &capabilities)?;
        owner.desktop_discovery = desktop_discovery;
        Ok(owner)
    }

    pub(super) fn desktop(
        host: ToolHost,
        source: &BindingId,
        endpoint: &BindingId,
        kind: GrantKind,
        ids: &[&str],
    ) -> Result<Self> {
        let identity = Fingerprint::of(&(source, endpoint))?.to_hex();
        let lease = BindingId::new(format!("desktop-tools/{identity}"))?;
        let principal = match kind {
            GrantKind::Extension => DESKTOP_TOOLS_PRINCIPAL,
            GrantKind::Presentation => presentation::PRINCIPAL,
        };
        let mut owner = Self::local(host, lease, principal, ids)?;
        owner.desktop_discovery = true;
        Ok(owner)
    }

    pub(super) fn local(
        host: ToolHost,
        lease: BindingId,
        principal: &'static str,
        ids: &[&str],
    ) -> Result<Self> {
        Self::with_local(None, Some(host), ids, lease, principal)
    }

    pub(super) fn image_generation(host: ToolHost, lease: BindingId) -> Result<Self> {
        let ids = host.offered_ids();
        let names = ids.iter().map(ToolId::as_str).collect::<Vec<_>>();
        let mut owner = Self::local(host, lease, super::image_generation::PRINCIPAL, &names)?;
        owner.recovery_only = ids
            .into_iter()
            .filter(super::image_generation::is_retired_tool)
            .collect();
        Ok(owner)
    }

    fn with_local(
        mcp: Option<McpClient>,
        local: Option<ToolHost>,
        local_ids: &[&str],
        lease: BindingId,
        principal: &'static str,
    ) -> Result<Self> {
        let mut grants = BTreeMap::new();
        let mut definitions = BTreeMap::new();
        let selected = mcp
            .as_ref()
            .map(McpClient::selected_grants)
            .transpose()?
            .unwrap_or_default();
        let local_grants = local.iter().flat_map(|host| {
            local_ids
                .iter()
                .map(move |id| host.grant(&ToolId::new(*id)?))
        });
        for grant in selected.into_iter().map(Ok).chain(local_grants) {
            let grant = grant?;
            let definition = grant.describe()?;
            let id = definition.tool.id.clone();
            if definitions
                .insert(id.clone(), Fingerprint::of(definition)?)
                .is_some()
            {
                return Err(problem(ErrorKind::Conflict, "duplicate_host_tool"));
            }
            grants.insert(id, grant);
        }
        let capture = Capture {
            lease,
            catalog: Fingerprint::of(&definitions)?,
        };
        Ok(Self {
            mcp,
            local,
            capture,
            grants,
            recovery_only: BTreeSet::new(),
            principal,
            desktop_discovery: false,
        })
    }

    pub(super) fn close(&self) {
        if let Some(mcp) = &self.mcp {
            mcp.close();
        }
        if let Some(local) = &self.local {
            local.close();
        }
    }

    fn ensure_open(&self) -> Result<()> {
        if let Some(mcp) = &self.mcp {
            mcp.ensure_open()?;
        }
        self.grants
            .values()
            .try_for_each(|grant| grant.describe().map(|_| ()))
    }

    pub(super) fn bind(self: Arc<Self>, turn: &TurnBinding) -> Result<Arc<TurnTools>> {
        let authority = AuthorityBinding {
            principal: PrincipalId::new(self.principal)?,
            binding: self.capture.lease.clone(),
            // A resumed turn can still use the exact same live owner.
            scope: ScopeId::new(turn.turn.as_str())?,
        };
        let selections = self
            .grants
            .keys()
            .map(|id| {
                Ok((
                    id.clone(),
                    GrantSelection {
                        authority: authority.clone(),
                        grants: vec![GrantId::new(id.as_str())?],
                    },
                ))
            })
            .collect::<Result<_>>()?;
        Ok(Arc::new(TurnTools {
            owner: self,
            turn: turn.clone(),
            selections,
        }))
    }
}

pub(super) struct TurnTools {
    owner: Arc<HostTools>,
    turn: TurnBinding,
    selections: BTreeMap<ToolId, GrantSelection>,
}

impl TurnTools {
    pub(super) fn handles(&self, selection: &GrantSelection) -> bool {
        self.selections.values().any(|entry| entry == selection)
    }

    pub(super) fn desktop_discovery_offers(&self) -> Result<Vec<ToolOffer>> {
        if !self.owner.desktop_discovery {
            return Ok(Vec::new());
        }
        self.owner
            .grants
            .iter()
            .filter(|(id, _)| !self.owner.recovery_only.contains(*id))
            .map(|(_, grant)| grant.describe()?.tool.offer())
            .collect()
    }

    pub(super) fn insert(
        &self,
        inventory: &mut Inventory,
        selections: &mut BTreeMap<ToolId, GrantSelection>,
    ) -> Result<()> {
        for (id, selection) in &self.selections {
            if self.owner.recovery_only.contains(id) {
                continue;
            }
            inventory.insert(Arc::new(self.owner.grants[id].clone()))?;
            selections.insert(id.clone(), selection.clone());
        }
        Ok(())
    }

    pub(super) fn insert_for_recovery(
        &self,
        inventory: &mut Inventory,
        selected: &mut Vec<ToolId>,
    ) -> Result<()> {
        for id in &self.owner.recovery_only {
            inventory.insert(Arc::new(self.owner.grants[id].clone()))?;
            selected.push(id.clone());
        }
        Ok(())
    }
}

impl AuthorityValidator for TurnTools {
    fn validate(&self, request: AuthorityRequest) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            if !self.handles(&request.selection) {
                return Err(problem(
                    ErrorKind::Unavailable,
                    "host_tool_authority_unavailable",
                ));
            }
            self.owner.ensure_open()
        })
    }
}

impl ToolGate for TurnTools {
    fn decide(
        &self,
        admission: ToolAdmission,
        context: AdmissionContext,
    ) -> BoxFuture<'_, Result<ToolDecision>> {
        Box::pin(async move {
            let definition = admission.invocation.definition();
            if self.owner.recovery_only.contains(&definition.id)
                || self.selections.get(&definition.id) != Some(&admission.grants)
                || context.operations.view().state.binding() != &self.turn
                || admission.invocation.id() != &admission.operation
                || &self.owner.grants[&definition.id].describe()?.tool != definition
            {
                return Err(problem(
                    ErrorKind::Unavailable,
                    "host_tool_authority_unavailable",
                ));
            }
            self.owner.ensure_open()?;
            Ok(ToolDecision::Permit)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tool_host::{
        CapabilityCall, CapabilityDefinition, CapabilityEffect, CapabilityExecutor, CapabilityReply,
    };
    use agent_kit_core::inference::InputFormat;
    use agent_kit_core::messages::{OutcomeStatus, ToolArguments};
    use agent_kit_core::tools::{RecoveryKind, ToolDefinition, ToolOutcome};
    use agent_kit_core::turn::{
        JournalAction, JournalChange, OperationInput, OperationOutcome, OperationRecord,
    };
    use agent_kit_core::{AttemptId, ChangeId, Envelope, OperationId, SchemaId, SessionId, TurnId};
    use agent_kit_runtime::{ExecutionLimits, ExecutionServices, Runtime};
    use agent_kit_sessions::{
        ClaimOutcome, ClaimRequest, CreateSession, RecoveryRequest, SessionStore, Submission,
        TurnSelection,
    };
    use agent_kit_store_sqlite::SqliteStore;
    use serde_json::json;

    struct AcceptedImage(OperationId);

    impl CapabilityExecutor for AcceptedImage {
        fn validate(&self, _: &serde_json::Value) -> Result<()> {
            Ok(())
        }

        fn recovery_kind(&self) -> RecoveryKind {
            RecoveryKind::Reconcile
        }

        fn invoke(&self, _: CapabilityCall) -> BoxFuture<'_, CapabilityReply> {
            panic!("a retired operation must never dispatch again")
        }

        fn recover(&self, call: CapabilityCall) -> BoxFuture<'_, CapabilityReply> {
            assert_eq!(call.operation.as_ref(), Some(&self.0));
            assert_eq!(call.arguments, json!({"prompt":"original request"}));
            Box::pin(async move {
                CapabilityReply {
                    binding: call.binding,
                    outcome: ToolOutcome {
                        status: OutcomeStatus::Succeeded,
                        content: Vec::new(),
                        structured: Some(json!({"status":"retained", "id":"original-image"})),
                        receipt: None,
                        truncated: false,
                    },
                }
            })
        }
    }

    #[tokio::test]
    async fn an_interrupted_legacy_image_collects_without_a_model_offer() {
        let directory = tempfile::tempdir().unwrap();
        let state = directory.path().join("state");
        super::super::prepare_state_dir(&state).unwrap();
        let store = SqliteStore::open(state.join("sessions.sqlite")).unwrap();
        let session = SessionId::new("image-chat").unwrap();
        let input = ChangeId::new("input").unwrap();
        let envelope =
            || Envelope::new(SchemaId::new("test.input").unwrap(), 1, Vec::new()).unwrap();
        store
            .create(CreateSession {
                id: session.clone(),
                request: ChangeId::new("create").unwrap(),
                configuration: envelope(),
            })
            .await
            .unwrap();
        store
            .submit(
                session.clone(),
                Submission {
                    id: input.clone(),
                    payload: envelope(),
                },
            )
            .await
            .unwrap();
        let ClaimOutcome::Acquired(claim) = store
            .claim(ClaimRequest {
                id: ChangeId::new("claim").unwrap(),
                expected_revision: store.inspect(session.clone()).await.unwrap().revision,
                session,
                selection: TurnSelection::New {
                    turn: TurnId::new("old-image-turn").unwrap(),
                    inputs: vec![input],
                },
            })
            .await
            .unwrap()
        else {
            panic!("expected execution ownership")
        };
        let binding = claim.lease.binding().clone();
        let operation = OperationId::new("accepted-image").unwrap();
        let tool = ToolId::new(super::super::image_generation::TOOL).unwrap();
        let definition = ToolDefinition {
            id: tool.clone(),
            version: 25,
            description: "Generate a retained image".into(),
            input: InputFormat::Json(json!({"type":"object"})),
            max_input_bytes: 1024,
            max_output_bytes: 1024,
            recovery: RecoveryKind::Reconcile,
        };
        let host = ToolHost::new(vec![(
            CapabilityDefinition {
                tool: definition,
                output_schema: json!({"type":"object"}),
                effect: CapabilityEffect::Mutation,
            },
            Arc::new(AcceptedImage(operation.clone())) as Arc<dyn CapabilityExecutor>,
        )])
        .unwrap();
        let owner = Arc::new(
            HostTools::image_generation(host, BindingId::new("retained-image-route").unwrap())
                .unwrap(),
        );
        let accepted = owner.clone().bind(&binding).unwrap();
        let mut original = Inventory::new();
        original
            .insert(Arc::new(accepted.owner.grants[&tool].clone()))
            .unwrap();
        let prepared = original
            .snapshot(std::slice::from_ref(&tool))
            .unwrap()
            .prepare(
                operation.clone(),
                &tool,
                ToolArguments::Json(json!({"prompt":"original request"})),
            )
            .unwrap();
        let state = claim.lease.journal().load().await.unwrap();
        claim
            .lease
            .journal()
            .commit(
                JournalChange::new(
                    ChangeId::new("original-image-dispatched").unwrap(),
                    binding.clone(),
                    state.position(),
                    state.controls().revision,
                    vec![
                        JournalAction::prepare(OperationRecord {
                            id: operation.clone(),
                            input: OperationInput::Tool(prepared.invocation().clone()),
                            grants: accepted.selections[&tool].clone(),
                            origin: None,
                            source_call: None,
                        }),
                        JournalAction::StartAttempt {
                            operation: operation.clone(),
                            attempt: AttemptId::new("original-attempt").unwrap(),
                        },
                    ],
                )
                .unwrap(),
            )
            .await
            .unwrap();
        drop(claim);
        let ClaimOutcome::Acquired(resumed) = store
            .recover(RecoveryRequest {
                id: ChangeId::new("resume").unwrap(),
                session: binding.session,
                turn: binding.turn,
                expected_epoch: binding.epoch,
            })
            .await
            .unwrap()
        else {
            panic!("expected a resumed owner")
        };
        let owner = owner.bind(resumed.lease.binding()).unwrap();
        let mut offered = Inventory::new();
        let mut grants = BTreeMap::new();
        owner.insert(&mut offered, &mut grants).unwrap();
        assert!(grants.is_empty());
        let offered = offered.snapshot(&[]).unwrap();
        assert!(offered.offers().unwrap().is_empty());

        let mut retired = Inventory::new();
        let mut selected = Vec::new();
        owner
            .insert_for_recovery(&mut retired, &mut selected)
            .unwrap();
        let retired = retired.snapshot(&selected).unwrap();

        let runtime = Runtime::new(ExecutionServices {
            providers: BTreeMap::new(),
            tools: offered.clone(),
            authority: owner.clone(),
            gate: owner,
            limits: ExecutionLimits {
                max_operations: 16,
                max_concurrent_inferences: 1,
                max_concurrent_tools: 1,
                max_output_bytes: 1024,
                operation_timeout: std::time::Duration::from_secs(5),
                observer_capacity: 16,
            },
        })
        .unwrap();
        let opened = runtime.open(resumed.lease).await.unwrap();
        let operations = opened.turn.operations();
        super::super::image_generation::reconcile(&operations, &offered, &retired)
            .await
            .unwrap();
        let view = operations.view();
        let recorded = view.state.operations().get(&operation).unwrap();
        assert_eq!(recorded.attempts.len(), 1);
        assert!(
            matches!(recorded.outcome(), Some(OperationOutcome::Tool(outcome)) if outcome.status == OutcomeStatus::Succeeded && outcome.structured.as_ref().is_some_and(|result| result["id"] == "original-image"))
        );
    }
}
