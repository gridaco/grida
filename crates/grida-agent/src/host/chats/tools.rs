//! GRIDA-SEC-004 — turn-bound grants and the sender's captured review policy.
use super::*;
use crate::permissions::{ApprovalEffect, ApprovalRequest, PermissionMode, confirm_chat_action};
use agent_kit_core::authority::Denial;
use agent_kit_core::messages::{OutcomeStatus, ToolArguments};
use agent_kit_core::tools::{
    InventorySnapshot, Invocation, InvocationContext, InvocationRecovery, Tool, ToolDefinition,
    ToolOutcome,
};
use agent_kit_core::turn::{OperationInput, TurnState};
use agent_kit_core::{GrantId, ToolId};
use agent_kit_runtime::TurnOperations;
use grida_agent_master::questions::{is_answer_contribution, replies_in_context};
use grida_agent_master::threads::Surface;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Offer {
    owner: ConversationOwnerId,
    desktop: bool,
    write: bool,
    // Older turns have manual-only waits and a different tool contract.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    scoped_review: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    product_effort: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    lifecycle: bool,
}

impl Offer {
    fn policy(&self, mode: PermissionMode) -> (Surface, PermissionMode) {
        match (self.scoped_review, self.product_effort, self.desktop) {
            (false, _, _) => (Surface::LegacyManual, PermissionMode::Restricted),
            (true, false, desktop) => (Surface::LegacyScoped { desktop }, mode),
            (true, true, true) => (Surface::Desktop, mode),
            (true, true, false) => (Surface::Terminal, mode),
        }
    }

    pub(in crate::host) fn capture(
        host: &Host,
        config: &SessionConfiguration,
        regime: OperatingRegime,
        child: bool,
    ) -> Result<Option<Self>> {
        let Some(connection) = host.chats.get() else {
            return Ok(None);
        };
        if child
            || config.worker.is_some()
            || config.subagent.is_some()
            || host.inference_only
            || !connection.roots.contains_key(&config.cwd)
        {
            return Ok(None);
        }
        Ok(Some(Self {
            owner: host.chat_workspace(&config.cwd)?.owner,
            desktop: connection.supervisor.is_some(),
            write: regime.is_act() && connection.manual_approval,
            scoped_review: true,
            product_effort: true,
            lifecycle: connection.lifecycle && host.deletion_available(),
        }))
    }
}

pub(crate) struct Access {
    pub(super) host: Host,
    pub(super) workspace: Workspace,
    pub(super) binding: TurnBinding,
    pub(super) parent: Option<SessionId>,
    pub(in crate::host) surface: Surface,
    pub(super) mode: PermissionMode,
    grants: BTreeMap<ToolId, GrantSelection>,
}

impl Access {
    pub(in crate::host) fn is_side(&self) -> bool {
        self.parent.is_some()
    }

    pub(in crate::host) fn bind(
        host: &Host,
        binding: &TurnBinding,
        cwd: &Path,
        offer: &Offer,
        parent: Option<SessionId>,
        mode: PermissionMode,
    ) -> Result<Arc<Self>> {
        let workspace = host.chat_workspace(cwd)?;
        workspace.check_owner(Some(&offer.owner))?;
        if host.chats.get().is_none_or(|c| {
            c.supervisor.is_some() != offer.desktop
                || (offer.write && !c.manual_approval)
                || (offer.lifecycle && !c.lifecycle)
        }) {
            return Err(denied());
        }
        let mut names = vec![LIST, READ, WAIT];
        if offer.write {
            if parent.is_none() {
                names.push(CREATE);
                if offer.lifecycle {
                    names.extend(LIFECYCLE_TOOLS);
                }
            }
            names.push(SEND);
        }
        let authority = AuthorityBinding {
            principal: PrincipalId::new("grida-local")?,
            binding: BindingId::new(format!(
                "chats/{}",
                Fingerprint::of(&(&binding.session, &binding.turn, &offer.owner))?.to_hex()
            ))?,
            scope: ScopeId::new("saved-conversations")?,
        };
        let grants = names
            .into_iter()
            .map(|id| {
                Ok((
                    ToolId::new(id)?,
                    GrantSelection {
                        authority: authority.clone(),
                        grants: vec![GrantId::new(id)?],
                    },
                ))
            })
            .collect::<Result<_>>()?;
        let (surface, mode) = offer.policy(mode);
        Ok(Arc::new(Self {
            host: host.clone(),
            binding: binding.clone(),
            workspace,
            parent,
            surface,
            mode,
            grants,
        }))
    }

    pub(in crate::host) fn accepts(&self, grant: &GrantSelection) -> bool {
        self.grants.values().any(|x| x == grant)
    }

    pub(in crate::host) fn insert(
        self: &Arc<Self>,
        operations: TurnOperations,
        inventory: &mut Inventory,
        grants: &mut BTreeMap<ToolId, GrantSelection>,
    ) -> Result<()> {
        for (id, grant) in &self.grants {
            let definition = definition(
                id.as_str(),
                self.surface,
                self.supervisor().is_some(),
                self.parent.is_some(),
            )?;
            // The live call can appear between an inference being recorded
            // and Runtime claiming the tool. Reopening after a pause in that
            // interval must not arm the old wait for the first time.
            let previous_inferences = if id.as_str() == WAIT {
                operations
                    .view()
                    .state
                    .operations()
                    .iter()
                    .filter(|(_, operation)| {
                        matches!(
                            operation.record.input,
                            agent_kit_core::turn::OperationInput::Inference(_)
                        )
                    })
                    .map(|(key, _)| key.clone())
                    .collect()
            } else {
                BTreeSet::new()
            };
            inventory.insert(Arc::new(ChatTool {
                access: self.clone(),
                operations: operations.clone(),
                previous_inferences,
                definition,
            }))?;
            grants.insert(id.clone(), grant.clone());
        }
        Ok(())
    }

    pub(in crate::host) async fn reconcile(
        &self,
        operations: &TurnOperations,
        tools: &InventorySnapshot,
    ) -> Result<()> {
        let view = operations.view();
        for (id, op) in view.state.operations() {
            if self.accepts(&op.record.grants) && (op.is_running() || op.is_uncertain()) {
                operations.reconcile_tool(id.clone(), tools.clone()).await?;
            }
        }
        Ok(())
    }

    fn resolve_parent(&self, id: &mut SessionId) {
        if self.surface != Surface::LegacyManual
            && id.as_str() == "parent"
            && let Some(parent) = &self.parent
        {
            *id = parent.clone();
        }
    }

    /// The proposing inference must have received the direct request and any
    /// clarification. A steer appended while it was running cannot authorize
    /// its response. Never reach past a peer message or into a previous turn.
    pub(super) fn has_direct_request(&self, state: &TurnState, operation: &OperationId) -> bool {
        let inputs = state
            .history()
            .records()
            .iter()
            .rev()
            .map(|HistoryRecord::Message(m)| m)
            .filter(|m| m.role == Role::User && !message_context::is_supplemental(m));
        let Some(OperationInput::Inference(source)) = state
            .operations()
            .get(operation)
            .and_then(|tool| tool.record.origin.as_ref())
            .and_then(|origin| state.operations().get(origin))
            .map(|origin| &origin.record.input)
        else {
            return false;
        };
        let messages = &source.request().messages;
        for input in inputs {
            if !is_answer_contribution(input) {
                return queue_actions::is_authored_input(input) && messages.contains(input);
            }
            if self.surface == Surface::LegacyManual
                || !replies_in_context(state, input, messages)
                    .is_some_and(|replies| replies.iter().all(|reply| !reply.skipped))
            {
                return false;
            }
        }
        false
    }

    async fn destination(&self, write: &mut Write) -> Result<PathBuf> {
        let cwd = self.resolve(write.cwd())?;
        match write {
            Write::Create(args)
                if self.parent.is_some()
                    || (args.speed.is_some() && self.supervisor().is_none()) =>
            {
                return Err(denied());
            }
            Write::Send(args) => {
                if let Some(parent) = &self.parent {
                    if args.thread_id.as_str() != "parent"
                        && &args.thread_id != parent
                        && !self
                            .host
                            .names_parent_source(&self.workspace, parent, &args.thread_id)
                            .await?
                    {
                        return Err(denied());
                    }
                    // Both the review and the mutation must name Main itself.
                    args.thread_id = parent.clone();
                }
                if args.thread_id == self.binding.session && cwd == self.workspace.cwd {
                    return Err(denied());
                }
                // Pin a locally bound destination in the reviewed action even
                // when the model supplied only a chat ID. A remote owner is
                // validated independently at the trusted supervisor.
                if cwd == self.workspace.cwd || self.supervisor().is_none() {
                    let workspace = self.host.chat_workspace(&cwd)?;
                    workspace.check_owner(args.owner_id.as_ref())?;
                    args.owner_id = Some(workspace.owner);
                }
            }
            _ => {}
        }
        Ok(cwd)
    }

    async fn mutation(&self, operation: &OperationId, mut write: Write) -> Result<Mutation> {
        let cwd = self.destination(&mut write).await?;
        let identity = Fingerprint::of(&(
            "delivery-v1",
            &self.workspace.owner,
            &self.binding.session,
            &self.binding.turn,
            operation,
        ))?
        .to_hex();
        // A side title may quote a private question. Only its parent can
        // resolve the live tab, so never put that title in a saved record.
        let label = if self.parent.is_some() {
            None
        } else {
            let source = self
                .host
                .store
                .catalog_entry(self.binding.session.clone())
                .await?;
            source.label.filter(|s| {
                !s.trim().is_empty()
                    && s.len() <= DeliveryOrigin::MAX_LABEL_BYTES
                    && !s.chars().any(char::is_control)
            })
        };
        let origin = DeliveryOrigin::new(
            self.workspace.owner.clone(),
            self.workspace.cwd.to_str().ok_or_else(denied)?,
            self.binding.session.clone(),
            DeliveryId::new(identity.clone())?,
            label,
            self.parent.is_some(),
        )?;
        Ok(Mutation {
            cwd,
            request_id: ChangeId::new(identity)?,
            origin: Some(origin),
            write,
            default_selection: None,
        })
    }
}

impl ToolGate for Access {
    fn decide(
        &self,
        admission: ToolAdmission,
        context: AdmissionContext,
    ) -> BoxFuture<'_, Result<ToolDecision>> {
        Box::pin(async move {
            let id = &admission.invocation.definition().id;
            if self.grants.get(id) != Some(&admission.grants)
                || admission.operation != *admission.invocation.id()
                || *admission.invocation.definition()
                    != definition(
                        id.as_str(),
                        self.surface,
                        self.supervisor().is_some(),
                        self.parent.is_some(),
                    )?
                || context.operations.view().state.binding() != &self.binding
            {
                return Err(denied());
            }
            self.require_caller().await?;
            let mut write =
                match Action::parse(id.as_str(), admission.invocation.arguments(), self.surface)? {
                    Action::Lifecycle(intent) => {
                        return self.admit_lifecycle(admission, context, intent).await;
                    }
                    Action::Write(write) => write,
                    _ => return Ok(ToolDecision::Permit),
                };
            if !self.has_direct_request(&context.operations.view().state, &admission.operation) {
                return Ok(ToolDecision::Deny(Denial {
                    reason: problem(ErrorKind::Unavailable, "chat_direct_request_required"),
                }));
            }
            let cwd = self.destination(&mut write).await?;
            let effect = match write {
                Write::Create(x) => ApprovalEffect::ChatDelivery {
                    tool: id.clone(),
                    cwd,
                    thread_id: None,
                    owner_id: None,
                    title: x.title,
                    message: x.message,
                    model: x.model,
                    reasoning_effort: x.reasoning_effort,
                    speed: x.speed,
                },
                Write::Send(x) => ApprovalEffect::ChatDelivery {
                    tool: id.clone(),
                    cwd,
                    thread_id: Some(x.thread_id),
                    owner_id: x.owner_id,
                    title: None,
                    message: x.message,
                    model: x.model,
                    reasoning_effort: x.reasoning_effort,
                    speed: None,
                },
            };
            let request = ApprovalRequest {
                launch_scope: None,
                session: self.binding.session.clone(),
                turn: self.binding.turn.clone(),
                operation: admission.operation,
                action: admission.invocation.fingerprint(),
                scope: Fingerprint::of(&(&admission.grants, &effect))?,
                directory: admission.grants.authority.binding,
                root: self.workspace.cwd.clone(),
                effect,
            };
            confirm_chat_action(request, context, self.mode).await
        })
    }
}

struct ChatTool {
    access: Arc<Access>,
    definition: ToolDefinition,
    operations: TurnOperations,
    previous_inferences: BTreeSet<OperationId>,
}

impl ChatTool {
    async fn act(
        &self,
        invocation: Invocation,
        context: &InvocationContext,
        recovery: bool,
    ) -> Result<Value> {
        let access = &self.access;
        let state = self.operations.view();
        if state.state.binding() != &access.binding {
            return Err(denied());
        }
        if !recovery && context.cancellation.is_cancelled() {
            return Ok(json!({"status":"cancelled"}));
        }
        let op = invocation.id();
        let action = Action::parse(
            self.definition.id.as_str(),
            invocation.arguments(),
            self.access.surface,
        )?;
        match action {
            Action::Lifecycle(intent) => {
                access
                    .apply_lifecycle(invocation, intent, &state.state, context, recovery)
                    .await
            }
            Action::Write(write) => {
                let mutation = access.mutation(op, write).await?;
                let cwd = mutation.cwd.clone();
                if recovery {
                    return access
                        .route(op, cwd, RouteRequest::Receipt { mutation }, context)
                        .await;
                }
                match access
                    .route(
                        op,
                        cwd.clone(),
                        RouteRequest::Deliver {
                            mutation: mutation.clone(),
                        },
                        context,
                    )
                    .await
                {
                    Err(error) if error.kind == ErrorKind::Uncertain => {
                        access
                            .route(op, cwd, RouteRequest::Receipt { mutation }, context)
                            .await
                    }
                    result => result,
                }
            }
            _ if recovery => Ok(json!({"status":"cancelled","observing":false})),
            Action::Query(mut query) => {
                let cwd = access.resolve(query.cwd())?;
                query.include_catalog_revision(
                    access
                        .grants
                        .keys()
                        .any(|tool| LIFECYCLE_TOOLS.contains(&tool.as_str())),
                );
                if let Query::Read(read) = &mut query {
                    access.resolve_parent(&mut read.thread_id);
                    if cwd == access.workspace.cwd && read.thread_id == access.binding.session {
                        return Err(problem(ErrorKind::InvalidInput, "use_current_chat_history"));
                    }
                    // Desktop starts with a short page. When the caller asks for
                    // more of that turn, fill the available response budget.
                    if access.supervisor().is_some()
                        && !read.metadata_only
                        && read.item_limit.is_none()
                    {
                        read.item_limit = Some(if read.item_cursor.is_some() {
                            MAX_READ_ITEMS
                        } else {
                            32
                        });
                    }
                }
                access
                    .route(op, cwd, RouteRequest::Query { query }, context)
                    .await
            }
            Action::Wait(_)
                if state
                    .operation(op)
                    .and_then(|operation| operation.record.origin.as_ref())
                    .is_some_and(|origin| self.previous_inferences.contains(origin)) =>
            {
                Ok(json!({"status":"cancelled","observing":false}))
            }
            Action::Wait(mut wait) => {
                for target in &mut wait.targets {
                    access.resolve_parent(&mut target.thread_id);
                }
                match access.wait(op, wait, context).await {
                    Err(error)
                        if error.code == "chat_caller_interrupted"
                            || context.cancellation.is_cancelled() =>
                    {
                        Ok(json!({"status":"cancelled","observing":false}))
                    }
                    other => other,
                }
            }
        }
    }
}

fn outcome(result: Result<Value>, name: &str) -> ToolOutcome {
    match result {
        Ok(value) => {
            if reader::size(&value) > output_bytes(name) {
                return ToolOutcome::failed("chat_metadata_too_large");
            }
            let status = match value["status"].as_str() {
                // A read of an interrupted chat is still a successful read.
                Some("cancelled") => OutcomeStatus::Cancelled,
                Some("unconfirmed") => OutcomeStatus::Uncertain,
                Some("rejected" | "failed" | "missing") => OutcomeStatus::Failed,
                _ => OutcomeStatus::Succeeded,
            };
            ToolOutcome {
                status,
                content: Vec::new(),
                truncated: value["truncated"] == true,
                structured: Some(value),
                receipt: None,
            }
        }
        Err(error) if error.kind == ErrorKind::Uncertain => ToolOutcome {
            structured: Some(json!({"status":"unconfirmed","error":error.code})),
            ..ToolOutcome::uncertain()
        },
        Err(error) => ToolOutcome::failed(&error.code),
    }
}

impl Tool for ChatTool {
    fn definition(&self) -> &ToolDefinition {
        &self.definition
    }
    fn validate(&self, args: &ToolArguments) -> Result<()> {
        let action = Action::parse(self.definition.id.as_str(), args, self.access.surface)?;
        if let Action::Write(Write::Create(args)) = action
            && args.speed.is_some()
            && self.access.supervisor().is_none()
        {
            return Err(problem(ErrorKind::Unsupported, "chat_speed_unavailable"));
        }
        Ok(())
    }
    fn wait_timeout(&self, args: &ToolArguments) -> Option<Duration> {
        if self.definition.id.as_str() != WAIT {
            return None;
        }
        let Action::Wait(wait) = Action::parse(WAIT, args, self.access.surface).ok()? else {
            return None;
        };
        Some(crate::waiting::execution_timeout(Duration::from_millis(
            wait.timeout_ms.unwrap_or(MAX_WAIT_MS),
        )))
    }
    fn invoke(
        &self,
        invocation: Invocation,
        context: InvocationContext,
    ) -> BoxFuture<'_, ToolOutcome> {
        Box::pin(async move {
            outcome(
                self.act(invocation, &context, false).await,
                self.definition.id.as_str(),
            )
        })
    }
    fn recover(
        &self,
        recovery: InvocationRecovery,
        context: InvocationContext,
    ) -> BoxFuture<'_, ToolOutcome> {
        Box::pin(async move {
            outcome(
                self.act(recovery.invocation, &context, true).await,
                self.definition.id.as_str(),
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resuming_an_older_turn_keeps_its_manual_contract_and_original_fingerprint() {
        for desktop in [true, false] {
            let original = json!({"owner":"a".repeat(64),"desktop":desktop,"write":true});
            let offer: Offer = serde_json::from_value(original.clone()).unwrap();
            assert_eq!(serde_json::to_value(&offer).unwrap(), original);
            for mode in [PermissionMode::ApproveForMe, PermissionMode::FullAccess] {
                assert_eq!(
                    offer.policy(mode),
                    (Surface::LegacyManual, PermissionMode::Restricted)
                );
            }
        }
    }

    #[test]
    fn earlier_scoped_offers_retain_their_settings_and_review_mode() {
        for desktop in [true, false] {
            let original =
                json!({"owner":"a".repeat(64),"desktop":desktop,"write":true,"scoped_review":true});
            let offer: Offer = serde_json::from_value(original.clone()).unwrap();
            assert_eq!(serde_json::to_value(&offer).unwrap(), original);
            assert_eq!(
                offer.policy(PermissionMode::ApproveForMe),
                (
                    Surface::LegacyScoped { desktop },
                    PermissionMode::ApproveForMe
                )
            );
        }
    }
}
