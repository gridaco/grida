//! Conditional removal from the owner's saved-session catalog.

use super::*;
use rusqlite::types::ValueRef;

const MAX_DEPENDENTS: usize = 128;

#[derive(Clone, Debug, Serialize)]
pub struct DeleteSession {
    pub session: SessionId,
    pub scope: Fingerprint,
    pub request: ChangeId,
    pub expected_revision: SessionRevision,
    pub expected_catalog_revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dependents: Option<DeleteDependents>,
}

#[derive(Clone, Debug, Serialize)]
pub struct DeleteDependents {
    pub scope: Fingerprint,
    pub basis: Fingerprint,
}

/// The sessions of one owner-defined scope and a basis over their membership
/// and revisions. A dependent deletion names the basis and fails if either
/// changed.
pub struct RetirementDependencies {
    pub sessions: Vec<SessionId>,
    pub basis: Fingerprint,
}

/// Receipt for removal of SQLite-owned records and retirement of their identity.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SessionDeleted {
    pub session: SessionId,
    pub request: ChangeId,
    pub cleanup: Option<[u8; 32]>,
}

impl SqliteStore {
    /// Read the receipt for an exact deletion retry in its original scope.
    pub async fn deletion_receipt(&self, request: DeleteSession) -> Result<Option<SessionDeleted>> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            let fingerprint = deletion_fingerprint(&request)?;
            lookup_receipt(connection, &request, fingerprint)
        })
        .await
    }

    /// Atomically remove an idle, empty-queue session at both observed revisions.
    ///
    /// The owner's pure checks see metadata and all retained turns in the same
    /// transaction. Turns are decoded one at a time within the history scan
    /// bounds. Checks must not do I/O or reenter the store. An exact replay
    /// returns the original receipt without rechecking retired state.
    pub async fn delete_idle(
        &self,
        request: DeleteSession,
        check_session: impl FnOnce(&Envelope, &DriverStateSnapshot) -> Result<()> + Send + 'static,
        check_turn: impl FnMut(&TurnState) -> Result<()> + Send + 'static,
    ) -> Result<SessionDeleted> {
        self.delete_idle_with_cleanup(request, None, check_session, check_turn)
            .await
    }

    /// Atomically retain the owner's cleanup identity with the retirement.
    pub async fn delete_idle_with_cleanup(
        &self,
        request: DeleteSession,
        cleanup: Option<[u8; 32]>,
        check_session: impl FnOnce(&Envelope, &DriverStateSnapshot) -> Result<()> + Send + 'static,
        check_turn: impl FnMut(&TurnState) -> Result<()> + Send + 'static,
    ) -> Result<SessionDeleted> {
        self.delete_idle_with_dependents(
            request,
            cleanup,
            check_session,
            |_, _| {
                Err(error(
                    ErrorKind::Unsupported,
                    "session_deletion_dependencies_unavailable",
                ))
            },
            check_turn,
        )
        .await
    }

    /// Capture the exact membership and revisions of one owner-defined scope.
    pub async fn retirement_dependencies(
        &self,
        scope: Fingerprint,
    ) -> Result<RetirementDependencies> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            retirement_dependencies(connection, scope)
        })
        .await
    }

    /// Retire the reviewed family atomically, under the same idle and history bounds.
    pub async fn delete_idle_with_dependents(
        &self,
        request: DeleteSession,
        cleanup: Option<[u8; 32]>,
        check_session: impl FnOnce(&Envelope, &DriverStateSnapshot) -> Result<()> + Send + 'static,
        mut check_dependent: impl FnMut(&Envelope, &DriverStateSnapshot) -> Result<()> + Send + 'static,
        mut check_turn: impl FnMut(&TurnState) -> Result<()> + Send + 'static,
    ) -> Result<SessionDeleted> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(database_error)?;
            let fingerprint = deletion_fingerprint(&request)?;
            if let Some(receipt) = lookup_receipt(&transaction, &request, fingerprint)? {
                return Ok(receipt);
            }

            let id = &request.session;
            let catalog_revision: i64 = transaction
                .query_row(
                    "SELECT catalog_revision FROM sessions WHERE id=?1 AND scope=?2",
                    params![id.as_str(), request.scope.bytes().as_slice()],
                    |row| row.get(0),
                )
                .optional()
                .map_err(database_error)?
                .ok_or_else(|| error(ErrorKind::InvalidInput, "session_missing"))?;
            if unsigned(catalog_revision)? != request.expected_catalog_revision {
                return Err(error(
                    ErrorKind::Conflict,
                    "session_catalog_revision_changed",
                ));
            }
            let session = load_session(&transaction, id)?;
            require_revision(&session, request.expected_revision)?;
            require_idle(inner, &transaction, id, session.active_turn.is_some())?;
            check_session(&session.configuration, &session.driver_state)?;
            let mut scan = RetirementScan::default();
            scan.check_turns(&transaction, id, &mut check_turn)?;

            if let Some(expected) = &request.dependents {
                let actual = retirement_dependencies(&transaction, expected.scope)?;
                if actual.basis != expected.basis || actual.sessions.contains(id) {
                    return Err(error(
                        ErrorKind::Conflict,
                        "session_deletion_dependencies_changed",
                    ));
                }
                for child in &actual.sessions {
                    let saved = load_session(&transaction, child)?;
                    require_idle(inner, &transaction, child, saved.active_turn.is_some())?;
                    check_dependent(&saved.configuration, &saved.driver_state)?;
                    scan.check_turns(&transaction, child, &mut check_turn)?;
                }
                for child in actual.sessions {
                    let child_fingerprint =
                        Fingerprint::of(&("delete-dependent-session-v1", fingerprint, &child))?;
                    delete_rows(
                        &transaction,
                        &child,
                        expected.scope,
                        child_fingerprint,
                        None,
                    )?;
                }
            }
            delete_rows(&transaction, id, request.scope, fingerprint, cleanup)?;
            commit(inner, transaction)?;
            inner.changed.notify_waiters();
            Ok(receipt(&request, cleanup))
        })
        .await
    }

    /// Remove a temporary session its owner discards, whatever state its
    /// turns and queue are in. The session must still belong to `scope`, and
    /// no live writer in this process may hold one of its turns. The identity
    /// is retired like a deleted session's, with an optional cleanup identity
    /// for owner data outside SQLite.
    pub async fn discard(
        &self,
        session: SessionId,
        scope: Fingerprint,
        cleanup: Option<[u8; 32]>,
    ) -> Result<()> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(database_error)?;
            let scoped: bool = transaction
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1 AND scope=?2)",
                    params![session.as_str(), scope.bytes().as_slice()],
                    |row| row.get(0),
                )
                .map_err(database_error)?;
            if !scoped {
                return Err(error(ErrorKind::InvalidInput, "session_missing"));
            }
            if has_live_session_owner(inner, &session)? {
                return Err(error(ErrorKind::Conflict, "session_discard_requires_idle"));
            }
            let fingerprint = Fingerprint::of(&("discard-session-v1", &session, scope))?;
            delete_rows(&transaction, &session, scope, fingerprint, cleanup)?;
            commit(inner, transaction)?;
            owners(inner).retain(|(owner, _), _| owner != &session);
            inner.changed.notify_waiters();
            Ok(())
        })
        .await
    }

    /// Enumerate a bounded page of retired identities awaiting their owner's cleanup.
    pub async fn pending_retirement_cleanup(
        &self,
        after: Option<SessionId>,
    ) -> Result<Vec<(SessionId, [u8; 32])>> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            let mut statement = connection
                .prepare("SELECT session,cleanup FROM session_retirements WHERE cleanup IS NOT NULL AND session > ?1 ORDER BY session LIMIT 16")
                .map_err(database_error)?;
            let mut rows = statement
                .query([after.as_ref().map(SessionId::as_str).unwrap_or("")])
                .map_err(database_error)?;
            let mut pending = Vec::new();
            while let Some(row) = rows.next().map_err(database_error)? {
                let session: String = row.get(0).map_err(database_error)?;
                let bytes: Vec<u8> = row.get(1).map_err(database_error)?;
                pending.push((SessionId::new(session)?, cleanup_identity(bytes)?));
            }
            Ok(pending)
        })
        .await
    }

    /// Clear only the exact cleanup identity after the owner verifies removal.
    pub async fn finish_retirement_cleanup(
        &self,
        session: SessionId,
        cleanup: [u8; 32],
    ) -> Result<()> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            connection
                .execute(
                    "UPDATE session_retirements SET cleanup=NULL WHERE session=?1 AND cleanup=?2",
                    params![session.as_str(), cleanup.as_slice()],
                )
                .map_err(commit_error)?;
            Ok(())
        })
        .await
    }
}

fn retirement_dependencies(
    connection: &Connection,
    scope: Fingerprint,
) -> Result<RetirementDependencies> {
    let mut statement = connection
        .prepare(
            "SELECT id,revision,catalog_revision FROM sessions
             WHERE scope=?1 ORDER BY id LIMIT ?2",
        )
        .map_err(database_error)?;
    let mut rows = statement
        .query(params![
            scope.bytes().as_slice(),
            (MAX_DEPENDENTS + 1) as i64
        ])
        .map_err(database_error)?;
    let mut revisions = Vec::new();
    while let Some(row) = rows.next().map_err(database_error)? {
        if revisions.len() == MAX_DEPENDENTS {
            return Err(error(
                ErrorKind::LimitExceeded,
                "session_deletion_dependency_limit",
            ));
        }
        let id = SessionId::new(row.get::<_, String>(0).map_err(database_error)?)?;
        let revision = unsigned(row.get(1).map_err(database_error)?)?;
        let catalog_revision = unsigned(row.get(2).map_err(database_error)?)?;
        revisions.push((id, revision, catalog_revision));
    }
    Ok(RetirementDependencies {
        basis: Fingerprint::of(&(scope, &revisions))?,
        sessions: revisions.into_iter().map(|(id, _, _)| id).collect(),
    })
}

fn require_idle(
    inner: &Inner,
    connection: &Connection,
    id: &SessionId,
    active: bool,
) -> Result<()> {
    if active || has_live_session_owner(inner, id)? {
        return Err(error(ErrorKind::Conflict, "session_deletion_requires_idle"));
    }
    let queued: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM submissions WHERE session=?1 AND queue_order IS NOT NULL)",
            [id.as_str()],
            |row| row.get(0),
        )
        .map_err(database_error)?;
    if queued {
        return Err(error(
            ErrorKind::Conflict,
            "session_deletion_requires_empty_queue",
        ));
    }
    Ok(())
}

/// Retire the identity and remove the session. Every row the session owns,
/// and every link from another session to one of its turns, follows it.
/// Only unsettled turns are kept in memory, and a removed session has none.
fn delete_rows(
    connection: &Connection,
    id: &SessionId,
    scope: Fingerprint,
    fingerprint: Fingerprint,
    cleanup: Option<[u8; 32]>,
) -> Result<()> {
    connection.execute(
        "INSERT INTO session_retirements(session,scope,fingerprint,cleanup) VALUES(?1,?2,?3,?4)",
        params![id.as_str(), scope.bytes().as_slice(), fingerprint.bytes().as_slice(), cleanup.as_ref().map(|value| value.as_slice())],
    ).map_err(database_error)?;
    connection
        .execute("DELETE FROM sessions WHERE id=?1", [id.as_str()])
        .map_err(database_error)?;
    Ok(())
}

pub(super) fn require_unretired(connection: &Connection, id: &SessionId) -> Result<()> {
    let retired: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM session_retirements WHERE session=?1)",
            [id.as_str()],
            |row| row.get(0),
        )
        .map_err(database_error)?;
    if retired {
        return Err(error(ErrorKind::Conflict, "session_identity_retired"));
    }
    Ok(())
}

#[derive(Default)]
struct RetirementScan {
    turns: i64,
    bytes: usize,
}

impl RetirementScan {
    fn check_turns(
        &mut self,
        connection: &Connection,
        session: &SessionId,
        mut check: impl FnMut(&TurnState) -> Result<()>,
    ) -> Result<()> {
        let mut statement = connection
            .prepare(
                "SELECT id,head,stored_bytes FROM turns WHERE session=?1 ORDER BY ordinal LIMIT ?2",
            )
            .map_err(database_error)?;
        let mut rows = statement
            .query(params![session.as_str(), MAX_HISTORY_TURNS + 1])
            .map_err(database_error)?;
        while let Some(row) = rows.next().map_err(database_error)? {
            let ValueRef::Blob(head) = row.get_ref(1).map_err(database_error)? else {
                return Err(error(ErrorKind::InvalidState, "stored_data_invalid"));
            };
            self.turns += 1;
            self.bytes += super::history::stored_bytes(row.get(2).map_err(database_error)?)?;
            if self.turns > MAX_HISTORY_TURNS || self.bytes > MAX_HISTORY_SCAN_BYTES {
                return Err(error(
                    ErrorKind::LimitExceeded,
                    "session_deletion_scan_limit",
                ));
            }
            let turn = TurnId::new(row.get::<_, String>(0).map_err(database_error)?)?;
            let state = decode_turn(connection, head, session, &turn)?;
            if state.outcome().is_none() {
                return Err(error(ErrorKind::Conflict, "session_deletion_requires_idle"));
            }
            check(&state)?;
        }
        Ok(())
    }
}

fn deletion_fingerprint(request: &DeleteSession) -> Result<Fingerprint> {
    Fingerprint::of(&("delete-saved-session-v1", request))
}

fn lookup_receipt(
    connection: &Connection,
    request: &DeleteSession,
    fingerprint: Fingerprint,
) -> Result<Option<SessionDeleted>> {
    let stored: Option<(Vec<u8>, Option<Vec<u8>>)> = connection
        .query_row(
            "SELECT fingerprint,cleanup FROM session_retirements WHERE session=?1 AND scope=?2",
            params![request.session.as_str(), request.scope.bytes().as_slice()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(database_error)?;
    match stored {
        Some((stored, cleanup)) if stored.as_slice() == fingerprint.bytes() => Ok(Some(receipt(
            request,
            cleanup.map(cleanup_identity).transpose()?,
        ))),
        Some(_) => Err(error(ErrorKind::Conflict, "request_identity_reused")),
        None => Ok(None),
    }
}

fn cleanup_identity(bytes: Vec<u8>) -> Result<[u8; 32]> {
    bytes
        .try_into()
        .map_err(|_| error(ErrorKind::InvalidState, "stored_data_invalid"))
}

fn receipt(request: &DeleteSession, cleanup: Option<[u8; 32]>) -> SessionDeleted {
    SessionDeleted {
        session: request.session.clone(),
        request: request.request.clone(),
        cleanup,
    }
}
