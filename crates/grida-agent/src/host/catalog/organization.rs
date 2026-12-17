use super::*;

#[derive(Serialize)]
pub(crate) enum SavedChatOrganization {
    Rename(Option<String>),
    Archive,
    ArchiveIfIdle,
    Restore,
}

pub use agent_kit_store_sqlite::catalog::CatalogEditFailure as SavedChatOrganizationFailure;
use agent_kit_store_sqlite::catalog::{CatalogEdit, CatalogEditReceipt};

pub struct SavedChatOrganizationOutcome {
    pub record: CatalogRecord,
    pub changed: Vec<SessionId>,
    pub failed: Vec<SavedChatOrganizationFailure>,
}

impl SavedChatOrganizationOutcome {
    fn from_receipt(
        CatalogEditReceipt {
            entry,
            changed,
            failed,
        }: CatalogEditReceipt,
    ) -> Self {
        Self {
            record: CatalogRecord {
                entry,
                read_state: ConversationReadState::default(),
                latest_turn_activity_ms: None,
                last_message_ms: None,
                current_turn_disposition: None,
                pending_request_schemas: BTreeSet::new(),
            },
            changed,
            failed,
        }
    }
}

#[derive(Serialize)]
enum Organization {
    Legacy {
        title: Option<String>,
        archived: bool,
    },
    Intent(SavedChatOrganization),
}

impl Host {
    pub(crate) async fn organize_session(
        &self,
        id: SessionId,
        revision: u64,
        title: Option<String>,
        archived: bool,
    ) -> Result<SavedChatOrganizationOutcome> {
        let configuration =
            decode_session_configuration(&self.store.configuration(id.clone()).await?)?;
        self.organize(
            configuration.cwd,
            id,
            revision,
            Organization::Legacy {
                title: normalize_title(title)?,
                archived,
            },
            None,
        )
        .await
    }

    pub(crate) async fn organize_saved_chat(
        &self,
        cwd: PathBuf,
        id: SessionId,
        revision: u64,
        action: SavedChatOrganization,
    ) -> Result<SavedChatOrganizationOutcome> {
        let cwd = canonical_catalog_workspace(cwd).await?;
        self.organize(cwd, id, revision, Organization::Intent(action), None)
            .await
    }

    /// The operation identity binds the caller's immutable invocation.
    pub(crate) async fn organize_saved_chat_identified(
        &self,
        cwd: PathBuf,
        id: SessionId,
        revision: u64,
        action: SavedChatOrganization,
        request: ChangeId,
    ) -> Result<SavedChatOrganizationOutcome> {
        let cwd = canonical_catalog_workspace(cwd).await?;
        self.organize(
            cwd,
            id,
            revision,
            Organization::Intent(action),
            Some(request),
        )
        .await
    }

    pub(crate) async fn saved_chat_organization_receipt(
        &self,
        cwd: PathBuf,
        id: SessionId,
        request: ChangeId,
    ) -> Result<Option<SavedChatOrganizationOutcome>> {
        let cwd = canonical_catalog_workspace(cwd).await?;
        self.store
            .catalog_edit_receipt(workspace_scope(&cwd)?, id, request, None)
            .await
            .map(|receipt| receipt.map(SavedChatOrganizationOutcome::from_receipt))
    }

    async fn organize(
        &self,
        cwd: PathBuf,
        id: SessionId,
        revision: u64,
        action: Organization,
        request: Option<ChangeId>,
    ) -> Result<SavedChatOrganizationOutcome> {
        self.owned_control(move |host| async move {
            let admission = host.configuration_admission.lock().await;
            let config =
                decode_session_configuration(&host.store.configuration(id.clone()).await?)?;
            if config.side.is_some() {
                return Err(side_chats::Refusal::Catalog.error());
            }
            let scope = workspace_scope(&cwd)?;
            let current = host.store.scoped_catalog_entry(scope, id.clone()).await?;
            if config.cwd != cwd || config.subagent.is_some() || config.worker.is_some() {
                return Err(problem(ErrorKind::InvalidInput, "session_missing"));
            }
            let request = request
                .map(|request| {
                    let basis = Fingerprint::of(&(revision, &action))?;
                    Ok::<_, Error>((request, basis))
                })
                .transpose()?;
            if let Some((request, basis)) = &request
                && let Some(receipt) = host
                    .store
                    .catalog_edit_receipt(scope, id.clone(), request.clone(), Some(*basis))
                    .await?
            {
                return Ok(SavedChatOrganizationOutcome::from_receipt(receipt));
            }
            host.require_not_retiring(&id).await?;
            let intent = matches!(action, Organization::Intent(_));
            let rename = matches!(
                action,
                Organization::Intent(SavedChatOrganization::Rename(_))
            );
            let (target, title, idle_only) = match action {
                Organization::Legacy { title, archived } => (bucket(archived), title, false),
                Organization::Intent(SavedChatOrganization::Rename(title)) => {
                    (current.bucket, normalize_title(title)?, false)
                }
                Organization::Intent(action) => (
                    bucket(!matches!(action, SavedChatOrganization::Restore)),
                    current.label.clone(),
                    matches!(action, SavedChatOrganization::ArchiveIfIdle),
                ),
            };
            if current.bucket == target && (rename || !intent) {
                let receipt = host
                    .store
                    .edit_catalog(
                        scope,
                        id.clone(),
                        request,
                        CatalogEdit::Replace(CatalogEntry {
                            session: id,
                            bucket: target,
                            label: title,
                            revision,
                        }),
                    )
                    .await?;
                return Ok(SavedChatOrganizationOutcome::from_receipt(receipt));
            }
            if current.revision != revision {
                // Legacy clients have no operation identity. Permit only the
                // represented no-op of a move whose reply may have been lost.
                if request.is_none()
                    && current.bucket == target
                    && revision.checked_add(1) == Some(current.revision)
                {
                    return Ok(SavedChatOrganizationOutcome::from_receipt(
                        CatalogEditReceipt {
                            entry: current,
                            changed: Vec::new(),
                            failed: Vec::new(),
                        },
                    ));
                }
                return Err(problem(
                    ErrorKind::Conflict,
                    "session_catalog_revision_changed",
                ));
            }
            if current.bucket == target && idle_only {
                let receipt = host
                    .store
                    .edit_catalog(
                        scope,
                        id,
                        request,
                        CatalogEdit::Place {
                            bucket: target,
                            children: Vec::new(),
                            unavailable: Vec::new(),
                        },
                    )
                    .await?;
                return Ok(SavedChatOrganizationOutcome::from_receipt(receipt));
            }
            let (children, mut failed) = host.saved_spawn_children(&cwd, &id, idle_only).await?;
            let sides = if target == ARCHIVED {
                host.side_chat_ids_of(&id).await?
            } else {
                Vec::new()
            };
            let family = std::iter::once(id.clone())
                .chain(children.iter().cloned())
                .chain(sides.iter().cloned())
                .collect::<Vec<_>>();
            host.fence_organization(&family, idle_only, target == ARCHIVED)
                .await?;
            // Worker claims and settlement may need admission. Keep the family
            // fenced while letting those workers release their leases.
            drop(admission);
            let result = async {
                let mut eligible = Vec::new();
                if target == ARCHIVED && !idle_only {
                    host.stop_for_archive(&id).await?;
                    for side in sides {
                        host.stop_for_archive(&side).await?;
                    }
                    for child in children {
                        match host.stop_for_archive(&child).await {
                            Ok(()) => eligible.push(child),
                            Err(error) => failed.push(failure(child, error)),
                        }
                    }
                } else {
                    eligible = children;
                }
                let _admission = host.configuration_admission.lock().await;
                let legacy_title = !intent && title != current.label;
                if legacy_title {
                    // The original organizer supported a combined title and
                    // placement edit. Separate intents preserve generated titles.
                    let latest = host.store.catalog_entry(id.clone()).await?;
                    host.store
                        .replace_catalog_entry(CatalogEntry {
                            bucket: target,
                            label: title,
                            ..latest
                        })
                        .await?;
                }
                let child_scope = child_scope(&id)?;
                let mut receipt = host
                    .store
                    .edit_catalog(
                        scope,
                        id.clone(),
                        request,
                        CatalogEdit::Place {
                            bucket: target,
                            children: eligible
                                .into_iter()
                                .map(|child| (child_scope, child))
                                .collect(),
                            unavailable: failed,
                        },
                    )
                    .await?;
                if legacy_title {
                    receipt.changed.insert(0, id);
                }
                Ok(SavedChatOrganizationOutcome::from_receipt(receipt))
            }
            .await;
            let mut work = host.work.lock().await;
            for member in &family {
                work.retiring.remove(member);
                if target == ARCHIVED && !idle_only {
                    host.processes.release(member);
                }
            }
            result
        })
        .await
    }

    /// The persisted scope contains named children. Their profiles admit one
    /// spawn level. Independent forks remain in the workspace scope.
    async fn saved_spawn_children(
        &self,
        cwd: &Path,
        id: &SessionId,
        idle_only: bool,
    ) -> Result<(Vec<SessionId>, Vec<SavedChatOrganizationFailure>)> {
        let children = self
            .store
            .retirement_dependencies(child_scope(id)?)
            .await?
            .sessions;
        let mut admitted = Vec::new();
        let mut failed = Vec::new();
        for child in children {
            let result = async {
                let config =
                    decode_session_configuration(&self.store.configuration(child.clone()).await?)?;
                if config.cwd != cwd
                    || !config
                        .subagent
                        .as_ref()
                        .is_some_and(|profile| profile.parent() == id)
                {
                    return Err(problem(ErrorKind::Conflict, "session_spawn_owner_changed"));
                }
                Ok(())
            }
            .await;
            match result {
                Ok(()) => admitted.push(child),
                Err(error) if idle_only => return Err(error),
                Err(error) => failed.push(failure(child, error)),
            }
        }
        Ok((admitted, failed))
    }

    async fn fence_organization(
        &self,
        family: &[SessionId],
        idle_only: bool,
        archived: bool,
    ) -> Result<()> {
        if idle_only {
            for id in family {
                let view = self.store.inspect(id.clone()).await?;
                if view.current.is_some() || view.checkout.is_some() || !view.queued.is_empty() {
                    return Err(archive_busy());
                }
                goals::require_resolved_goal(&view.driver_state).map_err(|_| archive_busy())?;
                if let Some(turn) = view.latest {
                    self.store
                        .inspect_turn_with(
                            id.clone(),
                            turn.binding.turn,
                            deletion::require_resolved_work,
                        )
                        .await
                        .map_err(|_| archive_busy())?;
                }
            }
        }
        let mut work = self.work.lock().await;
        if work.closed {
            return Err(problem(ErrorKind::Unavailable, "host_shutting_down"));
        }
        if family.iter().any(|id| work.retiring.contains(id)) {
            return Err(problem(
                ErrorKind::Conflict,
                "session_retirement_in_progress",
            ));
        }
        if idle_only
            && family.iter().any(|id| {
                work.active.contains_key(id)
                    || work.owns_queue_dispatch(id)
                    || work.ready.iter().any(|ready| ready.session() == id)
                    || work.timers.keys().any(|(owner, _)| owner == id)
                    || !self.processes.archive_idle(id)
            })
        {
            return Err(archive_busy());
        }
        if archived {
            for id in family {
                if !work.active.contains_key(id)
                    && self.store.session_has_live_owner(id.clone()).await?
                {
                    return Err(problem(
                        ErrorKind::Conflict,
                        "session_archive_writer_not_owned",
                    ));
                }
            }
        }
        work.retiring.extend(family.iter().cloned());
        if archived {
            work.ready.retain(|ready| !family.contains(ready.session()));
        }
        Ok(())
    }

    async fn stop_for_archive(&self, id: &SessionId) -> Result<()> {
        let deadline = tokio::time::Instant::now() + SHUTDOWN_TIMEOUT;
        tokio::time::timeout_at(deadline, async {
            loop {
                let changed = self.changed.notified();
                tokio::pin!(changed);
                changed.as_mut().enable();
                let view = self.store.inspect(id.clone()).await?;
                if let Some(current) = view.current {
                    let turn = current.binding.turn;
                    if !current.controls.cancelled {
                        self.cancel(id.clone(), turn.clone()).await?;
                    }
                    // A waiting or interrupted turn needs a local finalizer
                    // when there is no live worker to observe cancellation.
                    self.kick_stopped(id.clone(), turn).await;
                } else if !self.work.lock().await.active.contains_key(id)
                    && !self.store.session_has_live_owner(id.clone()).await?
                {
                    break;
                }
                changed.await;
            }
            self.processes.retire(id, deadline.into_std()).await
        })
        .await
        .map_err(|_| problem(ErrorKind::Uncertain, "session_archive_shutdown_unverified"))?
    }

    pub(in crate::host) async fn require_not_retiring(&self, id: &SessionId) -> Result<()> {
        if self.work.lock().await.retiring.contains(id) {
            return Err(problem(
                ErrorKind::Conflict,
                "session_retirement_in_progress",
            ));
        }
        Ok(())
    }

    pub(in crate::host) async fn require_chat_admission(&self, id: &SessionId) -> Result<()> {
        self.require_not_retiring(id).await?;
        let config = decode_session_configuration(&self.store.configuration(id.clone()).await?)?;
        let parent = config
            .side
            .map(|side| side.parent)
            .or_else(|| config.subagent.map(|profile| profile.parent().clone()));
        if let Some(parent) = &parent {
            self.require_not_retiring(parent).await?;
        }
        let owner = parent.as_ref().unwrap_or(id);
        if is_archived(&self.store.catalog_entry(id.clone()).await?)
            || (owner != id && is_archived(&self.store.catalog_entry(owner.clone()).await?))
        {
            return Err(problem(
                ErrorKind::Conflict,
                "chat_archived_restore_required",
            ));
        }
        Ok(())
    }
}

async fn canonical_catalog_workspace(cwd: PathBuf) -> Result<PathBuf> {
    tokio::task::spawn_blocking(move || canonical_workspace(&cwd))
        .await
        .map_err(|_| problem(ErrorKind::Unavailable, "workspace_unavailable"))?
}

fn archive_busy() -> Error {
    problem(ErrorKind::Conflict, "session_archive_requires_idle")
}

fn failure(session_id: SessionId, error: Error) -> SavedChatOrganizationFailure {
    SavedChatOrganizationFailure {
        session_id,
        code: error.code,
    }
}
