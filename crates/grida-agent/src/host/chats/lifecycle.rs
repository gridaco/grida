//! GRIDA-SEC-004 — turn-bound organization through the admitted native writer.

use super::*;
use crate::host::deletion::SavedChatDeletion;
use crate::host::{SavedChatOrganization, SavedChatOrganizationOutcome};
use crate::permissions::{
    ApprovalDecision, ApprovalEffect, ApprovalRequest, PermissionMode, SavedChatLifecycleAction,
    bound_approval_decision, confirm_chat_action, is_approval, read_approval,
    retained_chat_approval,
};
use agent_kit_core::authority::Denial;
use agent_kit_core::tools::{Invocation, InvocationContext};
use agent_kit_core::turn::TurnState;
use agent_kit_runtime::{AdmissionContext, ToolAdmission, ToolDecision};
use grida_agent_master::threads::{ARCHIVE, DELETE, FORK, RENAME, RESTORE};

const MAX_TITLE_BYTES: usize = 256;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Arguments {
    cwd: Option<PathBuf>,
    thread_id: Option<SessionId>,
    owner_id: Option<ConversationOwnerId>,
    catalog_revision: Option<u64>,
    title: Option<String>,
    if_idle: Option<bool>,
}

#[derive(Debug)]
enum ActionKind {
    Rename(String),
    Archive { if_idle: bool },
    Restore,
    Fork,
    Delete,
}

#[derive(Debug)]
pub(super) struct Intent {
    args: Arguments,
    action: ActionKind,
}

impl Intent {
    pub(super) fn parse(name: &str, args: &Value) -> Result<Self> {
        let mut args: Arguments = serde_json::from_value(args.clone()).map_err(|_| invalid())?;
        check_scope(args.cwd.as_deref())?;
        if args.thread_id.is_none() && !matches!(name, RENAME | FORK)
            || args
                .thread_id
                .as_ref()
                .is_some_and(|id| id.as_str() == "parent")
            || args.title.is_some() && name != RENAME
            || args.if_idle.is_some() && name != ARCHIVE
        {
            return Err(invalid());
        }
        let action = match name {
            RENAME => {
                let title = args.title.take().ok_or_else(invalid)?;
                if title.len() > MAX_TITLE_BYTES {
                    return Err(invalid());
                }
                let title = catalog::normalize_title(Some(title))?.ok_or_else(invalid)?;
                ActionKind::Rename(title)
            }
            ARCHIVE => ActionKind::Archive {
                if_idle: args.if_idle.ok_or_else(invalid)?,
            },
            RESTORE => ActionKind::Restore,
            FORK => ActionKind::Fork,
            DELETE => ActionKind::Delete,
            _ => return Err(invalid()),
        };
        Ok(Self { args, action })
    }

    fn is_delete(&self) -> bool {
        matches!(self.action, ActionKind::Delete)
    }

    fn status(&self) -> &'static str {
        match self.action {
            ActionKind::Rename(_) => "renamed",
            ActionKind::Archive { .. } => "archived",
            ActionKind::Restore => "restored",
            ActionKind::Fork => "forked",
            ActionKind::Delete => "deleted",
        }
    }
}

pub(super) fn definition(
    name: &str,
    cwd: Value,
    thread: Value,
    owner: Value,
) -> Result<(&'static str, Value, Value)> {
    let mut fields = json!({
        "cwd":cwd,"threadId":thread,"ownerId":owner,
        "catalogRevision":{"type":"integer","minimum":0,
            "description":"Revision from the selected catalog entry. Omit for the calling chat or when the person supplied the exact stable ID."}
    });
    let (description, required) = match name {
        RENAME => {
            fields["title"] = json!({"type":"string","description":"New title requested by the person, up to 256 UTF-8 bytes."});
            (
                "Rename a saved chat in its owning workspace on the person's explicit request. Omit threadId to rename this chat.",
                json!(["title"]),
            )
        }
        ARCHIVE => {
            fields["ifIdle"] = json!({"type":"boolean","description":"True when the request depends on the chat being idle. False explicitly stops owned work before archival."});
            (
                "Archive another saved chat and its owned spawned descendants. Use ifIdle=true for a conditional archive. Independent forks remain available.",
                json!(["threadId", "ifIdle"]),
            )
        }
        RESTORE => (
            "Restore a saved chat and its archived spawned descendants. Do not start work or open any of them.",
            json!(["threadId"]),
        ),
        FORK => (
            "Fork a saved chat's completed history to a new chat. Leave its running turn and any queued work alone. Omit threadId to fork this chat.",
            json!([]),
        ),
        DELETE => (
            "Request permanent deletion of another eligible saved chat by stable ID. The host asks the person to confirm the exact target before deleting. A decline ends the request.",
            json!(["threadId"]),
        ),
        _ => return Err(invalid()),
    };
    Ok((description, fields, required))
}

impl Access {
    pub(super) async fn admit_lifecycle(
        &self,
        admission: ToolAdmission,
        context: AdmissionContext,
        intent: Intent,
    ) -> Result<ToolDecision> {
        let view = context.operations.view();
        let invocation = &admission.invocation;
        if !self.has_direct_request(&view.state, invocation.id()) {
            return Ok(ToolDecision::Deny(Denial {
                reason: problem(ErrorKind::Unavailable, "chat_direct_request_required"),
            }));
        }
        let request = match self.lifecycle_approval(&view.state, invocation)? {
            Some((request, _)) => request,
            None => {
                let effect = self.prepare_lifecycle(invocation, &intent).await?;
                if intent.is_delete() && self.declined_deletion(&view.state, &effect)? {
                    return Ok(ToolDecision::Deny(Denial {
                        reason: problem(ErrorKind::Unavailable, "permission_declined"),
                    }));
                }
                ApprovalRequest {
                    launch_scope: None,
                    session: self.binding.session.clone(),
                    turn: self.binding.turn.clone(),
                    operation: admission.operation,
                    action: invocation.fingerprint(),
                    scope: Fingerprint::of(&(&admission.grants, &effect))?,
                    directory: admission.grants.authority.binding,
                    root: self.workspace.cwd.clone(),
                    effect,
                }
            }
        };
        confirm_chat_action(
            request,
            context,
            if intent.is_delete() {
                PermissionMode::Restricted
            } else {
                self.mode
            },
        )
        .await
    }

    fn declined_deletion(&self, state: &TurnState, effect: &ApprovalEffect) -> Result<bool> {
        let ApprovalEffect::SavedChatLifecycle {
            cwd,
            thread_id,
            owner_id,
            ..
        } = effect
        else {
            return Err(denied());
        };
        for wait in state
            .waits()
            .values()
            .filter(|wait| is_approval(wait) && wait.answer.is_some())
        {
            let prior = read_approval(wait)?;
            if matches!(&prior.effect, ApprovalEffect::SavedChatLifecycle {
                cwd: previous_cwd,
                thread_id: previous_thread,
                owner_id: previous_owner,
                action: SavedChatLifecycleAction::Delete { .. }, ..
            } if previous_cwd == cwd && previous_thread == thread_id && previous_owner == owner_id)
                && matches!(
                    bound_approval_decision(wait, &prior)?,
                    Some((ApprovalDecision::Decline, None))
                )
                && self.has_direct_request(state, &prior.operation)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn lifecycle_approval<'a>(
        &self,
        state: &'a TurnState,
        invocation: &Invocation,
    ) -> Result<Option<(ApprovalRequest, &'a agent_kit_core::turn::WaitRecord)>> {
        let Some(wait) = retained_chat_approval(state.waits(), invocation.id())? else {
            return Ok(None);
        };
        let request = read_approval(wait)?;
        if request.session != self.binding.session
            || request.turn != self.binding.turn
            || request.operation != *invocation.id()
            || request.action != invocation.fingerprint()
            || !matches!(request.effect, ApprovalEffect::SavedChatLifecycle { .. })
        {
            return Err(denied());
        }
        Ok(Some((request, wait)))
    }

    async fn prepare_lifecycle(
        &self,
        invocation: &Invocation,
        intent: &Intent,
    ) -> Result<ApprovalEffect> {
        let args = &intent.args;
        let cwd = self.resolve(args.cwd.as_deref())?;
        // The admitted store must already own this directory. A supervisor
        // used for reads and delivery does not delegate organizer authority.
        let workspace = self.host.chat_workspace(&cwd)?;
        workspace.check_owner(args.owner_id.as_ref())?;
        let session = args.thread_id.as_ref().unwrap_or(&self.binding.session);
        if self.parent.is_some() {
            return Err(denied());
        }
        if session == &self.binding.session {
            match intent.action {
                ActionKind::Archive { .. } => {
                    return Err(problem(ErrorKind::InvalidInput, "chat_archive_self"));
                }
                ActionKind::Delete => {
                    return Err(problem(ErrorKind::InvalidInput, "chat_delete_self"));
                }
                _ => {}
            }
        }
        let entry = self
            .host
            .store
            .scoped_catalog_entry(catalog::workspace_scope(&cwd)?, session.clone())
            .await?;
        let view = self.host.store.inspect(session.clone()).await?;
        let config = session_configuration(&view)?;
        if config.cwd != cwd
            || config.side.is_some()
            || config.subagent.is_some()
            || config.worker.is_some()
        {
            return Err(denied());
        }
        let revision = args.catalog_revision.unwrap_or(entry.revision);
        if revision != entry.revision && !matches!(intent.action, ActionKind::Rename(_)) {
            return Err(problem(
                ErrorKind::Conflict,
                "session_catalog_revision_changed",
            ));
        }
        let action = match &intent.action {
            ActionKind::Rename(title) => SavedChatLifecycleAction::Rename {
                title: title.clone(),
            },
            ActionKind::Archive { if_idle } => {
                SavedChatLifecycleAction::Archive { if_idle: *if_idle }
            }
            ActionKind::Restore => SavedChatLifecycleAction::Restore,
            ActionKind::Fork => SavedChatLifecycleAction::Fork,
            ActionKind::Delete => {
                if view.current.is_some() || !view.queued.is_empty() || view.checkout.is_some() {
                    return Err(problem(
                        ErrorKind::Conflict,
                        "session_deletion_requires_idle",
                    ));
                }
                let (owned_children, owned_children_basis) = self
                    .host
                    .preview_saved_chat_deletion(session.clone(), cwd.clone())
                    .await?;
                SavedChatLifecycleAction::Delete {
                    session_revision: view.revision,
                    owned_children,
                    owned_children_basis,
                }
            }
        };
        workspace.recheck()?;
        Ok(ApprovalEffect::SavedChatLifecycle {
            tool: invocation.definition().id.clone(),
            cwd,
            thread_id: session.clone(),
            owner_id: workspace.owner,
            title: entry.label,
            catalog_revision: revision,
            action,
        })
    }

    pub(super) async fn apply_lifecycle(
        &self,
        invocation: Invocation,
        intent: Intent,
        state: &TurnState,
        context: &InvocationContext,
        recovery: bool,
    ) -> Result<Value> {
        let request_id = ChangeId::new(
            Fingerprint::of(&(
                "saved-chat-lifecycle-v1",
                &self.binding.session,
                &self.binding.turn,
                invocation.id(),
                invocation.fingerprint(),
            ))?
            .to_hex(),
        )?;
        if recovery && !intent.is_delete() {
            return self.recover_organization(&intent, request_id).await;
        }
        let effect = match self.lifecycle_approval(state, &invocation)? {
            Some((request, wait))
                if matches!(
                    bound_approval_decision(wait, &request)?,
                    Some((ApprovalDecision::ApproveOnce, review)) if !intent.is_delete() || review.is_none()
                ) =>
            {
                request.effect
            }
            None if !recovery && !intent.is_delete() && self.mode == PermissionMode::FullAccess => {
                self.prepare_lifecycle(&invocation, &intent).await?
            }
            None if recovery => return Err(unconfirmed()),
            _ => return Err(denied()),
        };
        let ApprovalEffect::SavedChatLifecycle {
            cwd,
            thread_id,
            owner_id,
            title,
            catalog_revision,
            action,
            ..
        } = effect
        else {
            return Err(denied());
        };
        if !recovery {
            self.require_caller().await?;
            if context.cancellation.is_cancelled() {
                return Ok(json!({"status":"cancelled"}));
            }
        }
        let space = self.host.chat_workspace(&cwd)?;
        space.check_owner(Some(&owner_id))?;
        let organization = match action {
            SavedChatLifecycleAction::Rename { title } => {
                SavedChatOrganization::Rename(Some(title))
            }
            SavedChatLifecycleAction::Archive { if_idle: false } => SavedChatOrganization::Archive,
            SavedChatLifecycleAction::Archive { if_idle: true } => {
                SavedChatOrganization::ArchiveIfIdle
            }
            SavedChatLifecycleAction::Restore => SavedChatOrganization::Restore,
            SavedChatLifecycleAction::Fork => {
                let forked = self
                    .host
                    .fork_latest_checked(thread_id.clone(), request_id, Some(catalog_revision))
                    .await?;
                return Ok(fork_reference(&cwd, &owner_id, &thread_id, &forked));
            }
            SavedChatLifecycleAction::Delete {
                session_revision,
                owned_children_basis,
                owned_children,
            } => {
                if thread_id == self.binding.session {
                    return Err(problem(ErrorKind::InvalidInput, "chat_delete_self"));
                }
                let deletion = SavedChatDeletion {
                    cwd,
                    session: thread_id.clone(),
                    request: request_id,
                    expected_revision: session_revision,
                    expected_catalog_revision: catalog_revision,
                    expected_owned_children: Some(owned_children_basis),
                };
                if recovery {
                    self.host
                        .saved_chat_deletion_receipt(deletion)
                        .await?
                        .ok_or_else(unconfirmed)?;
                } else {
                    self.host.delete_saved_chat(deletion).await?;
                }
                return Ok(
                    json!({"status":"deleted","threadId":thread_id,"title":title,"ownedChildren":owned_children}),
                );
            }
        };
        let outcome = self
            .host
            .organize_saved_chat_identified(
                cwd.clone(),
                thread_id,
                catalog_revision,
                organization,
                request_id,
            )
            .await?;
        Ok(organization_reference(
            &cwd,
            &owner_id,
            intent.status(),
            &outcome,
        ))
    }

    async fn recover_organization(&self, intent: &Intent, request: ChangeId) -> Result<Value> {
        let cwd = self.resolve(intent.args.cwd.as_deref())?;
        let space = self.host.chat_workspace(&cwd)?;
        space.check_owner(intent.args.owner_id.as_ref())?;
        let id = intent
            .args
            .thread_id
            .as_ref()
            .unwrap_or(&self.binding.session);
        if matches!(intent.action, ActionKind::Fork) {
            let fork = self
                .host
                .fork_latest_receipt(id, &request)
                .await?
                .ok_or_else(unconfirmed)?;
            return Ok(fork_reference(&cwd, &space.owner, id, &fork));
        }
        let outcome = self
            .host
            .saved_chat_organization_receipt(cwd.clone(), id.clone(), request)
            .await?
            .ok_or_else(unconfirmed)?;
        Ok(organization_reference(
            &cwd,
            &space.owner,
            intent.status(),
            &outcome,
        ))
    }
}

fn unconfirmed() -> Error {
    problem(ErrorKind::Uncertain, "chat_lifecycle_unconfirmed")
}

fn organization_reference(
    cwd: &Path,
    owner: &ConversationOwnerId,
    status: &str,
    outcome: &SavedChatOrganizationOutcome,
) -> Value {
    let mut result = reference(
        cwd,
        owner,
        &outcome.record.entry.session,
        outcome.record.entry.label.as_deref(),
        status,
    );
    result["catalogRevision"] = json!(outcome.record.entry.revision);
    result["changedCount"] = json!(outcome.changed.len());
    if !outcome.failed.is_empty() {
        result["status"] = json!("partial");
        result["targetStatus"] = json!(status);
        result["failedCount"] = json!(outcome.failed.len());
        result["failures"] = json!([]);
        let mut bytes = reader::size(&result);
        result["truncated"] = json!(true);
        let marker_bytes = reader::size(&result) - bytes;
        let mut failures = Vec::new();
        for (index, failure) in outcome.failed.iter().enumerate() {
            let detail = json!({
                "threadId": failure.session_id,
                "url": thread_url(&failure.session_id),
                "error": failure.code,
            });
            let detail_bytes = reader::size(&detail) + usize::from(index != 0);
            let marker = if index + 1 == outcome.failed.len() {
                0
            } else {
                marker_bytes
            };
            if bytes + detail_bytes + marker > LIFECYCLE_OUTPUT_BYTES {
                break;
            }
            bytes += detail_bytes;
            failures.push(detail);
        }
        if failures.len() == outcome.failed.len() {
            result.as_object_mut().unwrap().remove("truncated");
        }
        result["failures"] = Value::Array(failures);
    }
    result
}

fn fork_reference(
    cwd: &Path,
    owner: &ConversationOwnerId,
    source: &SessionId,
    fork: &SessionId,
) -> Value {
    let mut result = reference(cwd, owner, fork, None, "forked");
    result["sourceThreadId"] = json!(source);
    result
}

fn thread_url(id: &SessionId) -> String {
    format!("grida://threads/{id}")
}

fn reference(
    cwd: &Path,
    owner: &ConversationOwnerId,
    id: &SessionId,
    title: Option<&str>,
    status: &str,
) -> Value {
    json!({"status":status,"cwd":cwd,"ownerId":owner,"threadId":id,"title":title,"url":thread_url(id)})
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::SavedChatOrganizationFailure;
    use agent_kit_store_sqlite::catalog::{CatalogEntry, CatalogRecord, ConversationReadState};

    #[test]
    fn requires_exact_arguments_and_bounds_rename_bytes() {
        let maximum = "é".repeat(128);
        assert!(Intent::parse(RENAME, &json!({"title":maximum})).is_ok());
        assert!(Intent::parse(RENAME, &json!({"title":format!("{maximum}a")})).is_err());
        assert!(Intent::parse(ARCHIVE, &json!({"threadId":"id"})).is_err());
        assert!(Intent::parse(DELETE, &json!({"title":"Duplicate"})).is_err());
        assert!(Intent::parse(DELETE, &json!({"threadId":"id","approved":true})).is_err());
    }

    #[test]
    fn partial_tool_projection_bounds_failure_details() {
        let parent = SessionId::new("parent").unwrap();
        let mut outcome = SavedChatOrganizationOutcome {
            record: CatalogRecord {
                entry: CatalogEntry {
                    session: parent.clone(),
                    bucket: 1,
                    label: None,
                    revision: 1,
                },
                read_state: ConversationReadState::default(),
                latest_turn_activity_ms: None,
                last_message_ms: None,
                current_turn_disposition: None,
                pending_request_schemas: BTreeSet::new(),
            },
            changed: vec![parent],
            failed: (0..129)
                .map(|index| SavedChatOrganizationFailure {
                    session_id: SessionId::new(format!("child-{index:03}-{}", "x".repeat(246)))
                        .unwrap(),
                    code: "sqlite_operation_failed".into(),
                })
                .collect(),
        };
        let cwd = Path::new("/workspace");
        let owner = ConversationOwnerId::new("workspace-owner").unwrap();
        let result = organization_reference(cwd, &owner, "archived", &outcome);
        assert_eq!(result["status"], "partial");
        assert_eq!(result["targetStatus"], "archived");
        assert_eq!(result["changedCount"], 1);
        assert_eq!(result["failedCount"], 129);
        assert_eq!(result["truncated"], true);
        assert!(reader::size(&result) <= output_bytes(ARCHIVE));
        let details = result["failures"].as_array().unwrap();
        assert!(!details.is_empty() && details.len() < outcome.failed.len());
        for (detail, failure) in details.iter().zip(&outcome.failed) {
            assert_eq!(detail["threadId"], failure.session_id.as_str());
            assert_eq!(detail["error"], failure.code);
        }

        outcome.failed.truncate(1);
        let result = organization_reference(cwd, &owner, "archived", &outcome);
        assert_eq!(result["failedCount"], 1);
        assert_eq!(result["failures"].as_array().unwrap().len(), 1);
        assert!(result.get("truncated").is_none());
    }
}
