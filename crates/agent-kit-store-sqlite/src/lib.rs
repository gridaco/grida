//! SQLite persistence for session admission and the bound execution journal.

mod annotation;
pub mod catalog;
pub mod catalog_reader;
pub mod checkpoint;
pub mod context;
mod control_pair;
pub mod deletion;
pub mod driver;
mod follow_up;
pub mod history;
mod queue_actions;
mod resume;
mod schema;
mod turn_layout;
pub mod turn_links;

pub use control_pair::{OperationPairControl, OperationPairReceipt, OperationRelatedControl};
pub use follow_up::{FollowUp, FollowUpOutcome, FollowUpReceipt};
pub use resume::{ResumeClaimOutcome, ResumeClaimReceipt, ResumeCompanion};

use agent_kit_core::driver_state::{DriverStateChange, DriverStateSnapshot};
use agent_kit_core::history::HistoryRecord;
use agent_kit_core::turn::{
    CommitReceipt, ControlDirective, ControlReader, ControlRevision, ControlSnapshot,
    JournalAction, JournalChange, JournalPosition, OperationInput, TurnBinding, TurnJournal,
    TurnState, bind_lease,
};
use agent_kit_core::{
    AttemptId, BoxFuture, ChangeId, Envelope, Error, ErrorKind, Fingerprint, OperationId, Result,
    SessionId, TurnId,
};
use agent_kit_sessions::{
    Acceptance, ClaimOutcome, ClaimRequest, ClaimedTurn, ControlReceipt, ControlRequest,
    CreateSession, InputDisposition, InputView, RecoveryRequest, SessionControl, SessionCreated,
    SessionRevision, SessionStore, SessionView, Submission, TurnDisposition, TurnSelection,
    TurnView,
};
use rusqlite::{
    Connection, OptionalExtension, Transaction, TransactionBehavior, params, types::ValueRef,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::Duration;
use tokio::sync::Notify;

const MAX_PENDING_INPUTS: i64 = 256;
const MAX_PENDING_BYTES: i64 = 32 * 1024 * 1024;
const MAX_STORED_TURN_BYTES: usize = 64 * 1024 * 1024;
const MAX_HISTORY_TURNS: i64 = 4_096;
const MAX_HISTORY_RECORDS: usize = 4_096;
const MAX_HISTORY_BYTES: usize = 8 * 1024 * 1024;
const MAX_HISTORY_SCAN_BYTES: usize = 128 * 1024 * 1024;
const SESSION_PAGE_SIZE: usize = 32;
const ACTIVE_TURN_PAGE_SIZE: usize = 32;
const OPERATION_CLAIM: &str = "operation-claim";

/// The exact running tool attempt allowed to create one independent turn.
#[derive(Clone, Debug, Serialize)]
pub struct OperationClaimSource {
    pub binding: TurnBinding,
    pub control: ControlRevision,
    pub operation: OperationId,
    pub attempt: AttemptId,
    pub action: Fingerprint,
}

/// A session's observed active turn identity. It does not grant a lease.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveTurnIdentity {
    pub session: SessionId,
    pub turn: TurnId,
}

/// One bounded, observational page in ascending session identity order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveTurnPage {
    pub entries: Vec<ActiveTurnIdentity>,
    pub next_after: Option<SessionId>,
}

/// Stored session identities, across all catalog scopes and buckets.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionPage {
    pub entries: Vec<SessionId>,
    /// The last returned identity when another page exists.
    pub next_after: Option<SessionId>,
}

/// Create a fresh session and claim its first input from a running operation.
/// The caller selects the destination identities and the opaque driver state.
#[derive(Clone, Debug, Serialize)]
pub struct OperationClaim {
    pub source: OperationClaimSource,
    pub create: CreateSession,
    pub claim: ClaimRequest,
    pub input: Submission,
    pub driver_state: DriverStateChange,
}

/// Claim one new input in an existing idle session from a live operation.
#[derive(Clone, Debug, Serialize)]
pub struct ExistingOperationClaim {
    pub source: OperationClaimSource,
    pub claim: ClaimRequest,
    pub input: Submission,
    pub driver_state: DriverStateChange,
}

/// One opened database authority. Clones share its connection and ownership lock.
#[derive(Clone)]
pub struct SqliteStore {
    inner: Arc<Inner>,
}

/// An input and its associated turn read from the same committed state.
pub struct InputObservation {
    pub input: InputView,
    pub turn: Option<TurnView>,
}

struct Inner {
    connection: Mutex<Connection>,
    /// Unsettled turns as this store last wrote or read them.
    turns: Mutex<turn_layout::TurnCache>,
    owners: Mutex<BTreeMap<(SessionId, TurnId), Weak<catalog_reader::TurnOwner>>>,
    private_contexts: Mutex<checkpoint::Reservations>,
    changed: Notify,
    catalog: Option<catalog::ScopeProjection>,
    conversations: Option<catalog::ConversationProjection>,
    turn_links: Option<turn_links::TurnLinkProjection>,
    // Drop SQLite before releasing the writer lock.
    catalog_marker: Option<catalog_reader::Marker>,
    _lock: Option<WriterLock>,
}

struct WriterLock {
    file: File,
    database: PathBuf,
}

impl WriterLock {
    fn acquire(database: &Path) -> Result<Self> {
        let file = open_private_file(&lock_path(database))?;
        file.try_lock()
            .map_err(|_| error(ErrorKind::Unavailable, "store_already_owned"))?;
        use std::io::Write;
        file.set_len(0)
            .and_then(|()| writeln!(&file, "{}", std::process::id()))
            .map_err(|_| error(ErrorKind::Unavailable, "store_writer_identity_unavailable"))?;
        Ok(Self {
            file,
            database: database.to_owned(),
        })
    }
}

impl Drop for WriterLock {
    fn drop(&mut self) {
        // A process between fork and exec can still hold the same file
        // description. Release the lock even if that descriptor stays open.
        let _ = self.file.set_len(0);
        let _ = self.file.unlock();
    }
}

struct SessionRecord {
    configuration: Envelope,
    driver_state: DriverStateSnapshot,
    revision: SessionRevision,
    paused: bool,
    active_turn: Option<TurnId>,
    next_input: u64,
}

#[derive(Serialize, Deserialize)]
struct ClaimRecord {
    turn: TurnId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    resume: Option<resume::ResumeRecord>,
}

impl ClaimRecord {
    fn new(turn: TurnId) -> Self {
        Self { turn, resume: None }
    }
}

#[derive(Deserialize, Serialize)]
struct OperationClaimRecord {
    session: SessionId,
    turn: TurnId,
}

struct Acquired {
    binding: TurnBinding,
    configuration: Envelope,
    inputs: Vec<Submission>,
    owner: Arc<catalog_reader::TurnOwner>,
}

enum PreparedClaim {
    Acquired(Acquired),
    Existing(TurnView),
}

impl SqliteStore {
    /// Use the same session and turn journal without a database file.
    /// Its state lives only while this store or a bound journal is retained.
    pub fn open_in_memory() -> Result<Self> {
        let connection = Connection::open_in_memory().map_err(database_error)?;
        connection
            .pragma_update(None, "temp_store", "MEMORY")
            .map_err(database_error)?;
        Self::initialize(None, connection, None, None, None)
    }

    /// Open a private application database with synchronous WAL commits.
    ///
    /// The parent directory must exist. One process owns this database while
    /// any store or bound journal handle remains alive.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::open_inner(path.as_ref(), None, None, None)
    }

    /// Open with a stable, owner-defined scope projection for read-only
    /// catalog queries. The projection uses only immutable session metadata.
    pub fn open_cataloged(
        path: impl AsRef<Path>,
        project: catalog::ScopeProjection,
    ) -> Result<Self> {
        Self::open_inner(path.as_ref(), Some(project), None, None)
    }

    /// Open with owner-defined session scopes and immutable submission links.
    pub fn open_cataloged_with_turn_links(
        path: impl AsRef<Path>,
        catalog: catalog::ScopeProjection,
        project: turn_links::TurnLinkProjection,
    ) -> Result<Self> {
        Self::open_inner(path.as_ref(), Some(catalog), Some(project), None)
    }

    /// Track the owner's public conversation catalog in the same transactions
    /// that accept submissions and publish history records.
    pub fn open_with_conversations(
        path: impl AsRef<Path>,
        scope: catalog::ScopeProjection,
        links: Option<turn_links::TurnLinkProjection>,
        conversations: catalog::ConversationProjection,
    ) -> Result<Self> {
        Self::open_inner(path.as_ref(), Some(scope), links, Some(conversations))
    }

    fn open_inner(
        path: &Path,
        catalog: Option<catalog::ScopeProjection>,
        turn_links: Option<turn_links::TurnLinkProjection>,
        conversations: Option<catalog::ConversationProjection>,
    ) -> Result<Self> {
        with_store_opening(path, |path| {
            Self::open_writer(path, catalog, turn_links, conversations)
        })
    }

    fn open_writer(
        path: &Path,
        catalog: Option<catalog::ScopeProjection>,
        turn_links: Option<turn_links::TurnLinkProjection>,
        conversations: Option<catalog::ConversationProjection>,
    ) -> Result<Self> {
        let lock = WriterLock::acquire(path)?;
        let database = open_private_file(path)?;
        drop(database);
        let connection = Connection::open(path).map_err(database_error)?;
        Self::initialize(Some(lock), connection, catalog, turn_links, conversations)
    }

    fn initialize(
        // Parameters drop in reverse order on an initialization failure.
        lock: Option<WriterLock>,
        mut connection: Connection,
        catalog: Option<catalog::ScopeProjection>,
        turn_links: Option<turn_links::TurnLinkProjection>,
        conversations: Option<catalog::ConversationProjection>,
    ) -> Result<Self> {
        connection
            .busy_timeout(Duration::from_secs(5))
            .map_err(database_error)?;
        connection
            .pragma_update(None, "foreign_keys", true)
            .map_err(database_error)?;
        schema::prepare(
            &mut connection,
            schema::Profile {
                catalog: catalog.is_some(),
                turn_links: turn_links.is_some(),
            },
            conversations,
        )?;
        if lock.is_some() {
            connection
                .pragma_update(None, "journal_mode", "WAL")
                .map_err(database_error)?;
            connection
                .pragma_update(None, "synchronous", "FULL")
                .map_err(database_error)?;
        }
        let catalog_marker = lock
            .as_ref()
            .filter(|_| conversations.is_some())
            .map(|writer| catalog_reader::Marker::open_for_writer(&writer.database))
            .transpose()?;
        if catalog_marker.is_some() {
            catalog_reader::Marker::track(&connection)?;
        }
        Ok(Self {
            inner: Arc::new(Inner {
                connection: Mutex::new(connection),
                turns: Mutex::new(turn_layout::TurnCache::default()),
                owners: Mutex::new(BTreeMap::new()),
                private_contexts: Mutex::default(),
                changed: Notify::new(),
                catalog,
                conversations,
                turn_links,
                catalog_marker,
                _lock: lock,
            }),
        })
    }

    /// List at most 32 stored session identities in ascending identity order,
    /// including sessions outside the catalog. Reads no session state or leases.
    /// Pages are not a snapshot: recheck before acting and restart a pass to
    /// observe insertions behind the cursor. A removed cursor remains valid.
    pub async fn session_page(&self, after: Option<SessionId>) -> Result<SessionPage> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            let query = if after.is_some() {
                "SELECT id FROM sessions WHERE id>?1 ORDER BY id LIMIT ?2"
            } else {
                "SELECT id FROM sessions WHERE ?1 IS NULL ORDER BY id LIMIT ?2"
            };
            let mut statement = connection.prepare_cached(query).map_err(database_error)?;
            let mut rows = statement
                .query(params![
                    after.as_ref().map(SessionId::as_str),
                    (SESSION_PAGE_SIZE + 1) as i64
                ])
                .map_err(database_error)?;
            let mut entries = Vec::with_capacity(SESSION_PAGE_SIZE);
            while let Some(row) = rows.next().map_err(database_error)? {
                let identity = match row.get_ref(0).map_err(database_error)? {
                    ValueRef::Text(bytes) if bytes.len() <= 256 => std::str::from_utf8(bytes)
                        .map_err(|_| error(ErrorKind::InvalidState, "stored_data_invalid"))?,
                    _ => return Err(error(ErrorKind::InvalidState, "stored_data_invalid")),
                };
                let session = SessionId::new(identity)
                    .map_err(|_| error(ErrorKind::InvalidState, "stored_data_invalid"))?;
                if entries.len() == SESSION_PAGE_SIZE {
                    return Ok(SessionPage {
                        next_after: entries.last().cloned(),
                        entries,
                    });
                }
                entries.push(session);
            }
            Ok(SessionPage {
                entries,
                next_after: None,
            })
        })
        .await
    }

    /// List a bounded page of active identities without reading turn snapshots
    /// or acquiring leases. Pages are not a snapshot: concurrent changes may
    /// require a new pass. The cursor remains valid if its session is removed.
    pub async fn active_turn_page(&self, after: Option<SessionId>) -> Result<ActiveTurnPage> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            let query = if after.is_some() {
                "SELECT id,active_turn FROM sessions INDEXED BY sessions_active_turn_scan WHERE active_turn IS NOT NULL AND id>?1 ORDER BY id LIMIT ?2"
            } else {
                "SELECT id,active_turn FROM sessions INDEXED BY sessions_active_turn_scan WHERE active_turn IS NOT NULL AND ?1 IS NULL ORDER BY id LIMIT ?2"
            };
            let mut statement = connection.prepare_cached(query).map_err(database_error)?;
            let mut rows = statement
                .query(params![after.as_ref().map(SessionId::as_str), (ACTIVE_TURN_PAGE_SIZE + 1) as i64])
                .map_err(database_error)?;
            let mut entries = Vec::with_capacity(ACTIVE_TURN_PAGE_SIZE);
            while let Some(row) = rows.next().map_err(database_error)? {
                if entries.len() == ACTIVE_TURN_PAGE_SIZE {
                    return Ok(ActiveTurnPage {
                        next_after: entries.last().map(|entry: &ActiveTurnIdentity| entry.session.clone()),
                        entries,
                    });
                }
                let identity = |index| match row.get_ref(index).map_err(database_error)? {
                    ValueRef::Text(bytes) if bytes.len() <= 256 => std::str::from_utf8(bytes)
                        .map_err(|_| error(ErrorKind::InvalidState, "stored_data_invalid")),
                    _ => Err(error(ErrorKind::InvalidState, "stored_data_invalid")),
                };
                let session = identity(0)?;
                let turn = identity(1)?;
                let session = SessionId::new(session)
                    .map_err(|_| error(ErrorKind::InvalidState, "stored_data_invalid"))?;
                let turn = TurnId::new(turn)
                    .map_err(|_| error(ErrorKind::InvalidState, "stored_data_invalid"))?;
                entries.push(ActiveTurnIdentity { session, turn });
            }
            Ok(ActiveTurnPage { entries, next_after: None })
        })
        .await
    }

    /// Read the immutable configuration without observing execution or queued inputs.
    pub async fn configuration(&self, session: SessionId) -> Result<Envelope> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            load_configuration(connection, &session)
        })
        .await
    }

    /// Observe a submission's retained payload and disposition in its session.
    pub async fn input(&self, session: SessionId, input: ChangeId) -> Result<Option<InputView>> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            load_session(connection, &session)?;
            find_input(connection, &session, &input)
        })
        .await
    }

    /// Observe a session and optionally one input and its turn under the same lock.
    pub async fn inspect_with_input(
        &self,
        session: SessionId,
        input: ChangeId,
    ) -> Result<(SessionView, Option<InputObservation>)> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let input = find_input(connection, &session, &input)?
                .map(|input| {
                    let turn = match &input.disposition {
                        InputDisposition::Claimed { turn }
                        | InputDisposition::Completed { turn } => {
                            Some(view_turn(inner, connection, &session, turn)?)
                        }
                        _ => None,
                    };
                    Ok(InputObservation { input, turn })
                })
                .transpose()?;
            Ok((session_view(inner, connection, session)?, input))
        })
        .await
    }

    /// Project the current turn from the same state used for the session view.
    /// The projection runs under the store lock and must be a pure in-memory transform.
    pub async fn inspect_with_current<T: Send + 'static>(
        &self,
        session: SessionId,
        project: impl FnOnce(Option<&TurnState>) -> Result<T> + Send + 'static,
    ) -> Result<(SessionView, T)> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            session_view_with(inner, connection, session, LatestTurn::Physical, project)
        })
        .await
    }

    /// Observe a transcript's latest visible turn together with its session revision,
    /// queue, and a projection of the current turn.
    pub async fn inspect_transcript_with_current<T: Send + 'static>(
        &self,
        session: SessionId,
        project: impl FnOnce(Option<&TurnState>) -> Result<T> + Send + 'static,
    ) -> Result<(SessionView, T)> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            session_view_with(inner, connection, session, LatestTurn::Transcript, project)
        })
        .await
    }

    /// Observe the current turn view associated with an exactly repeated claim.
    /// This issues no lease and never starts or resumes execution.
    pub async fn claim_receipt(&self, request: ClaimRequest) -> Result<Option<TurnView>> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let receipt = lookup_request::<ClaimRecord>(
                connection,
                &request.session,
                "claim",
                &request.id,
                Fingerprint::of(&request)?,
            )?;
            receipt
                .map(|receipt| view_turn(inner, connection, &request.session, &receipt.turn))
                .transpose()
        })
        .await
    }

    /// Read the original receipt of an exact recorded control without applying it.
    pub async fn control_receipt(&self, request: ControlRequest) -> Result<Option<ControlReceipt>> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            lookup_request(
                connection,
                &request.session,
                "control",
                &request.id,
                queue_actions::control_fingerprint(&request)?,
            )
        })
        .await
    }

    /// Read the immutable submissions selected by a turn without issuing a lease.
    pub async fn turn_submissions(
        &self,
        session: SessionId,
        turn: TurnId,
    ) -> Result<Vec<Submission>> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            load_turn(inner, connection, &session, &turn)?;
            turn_inputs(connection, &session, &turn)
        })
        .await
    }

    /// Read the selected submission of a turn with exactly one input.
    /// Observers need only the submission and can leave the journal unloaded.
    pub async fn sole_turn_submission(
        &self,
        session: SessionId,
        turn: TurnId,
    ) -> Result<Option<Submission>> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            let mut statement = connection
                .prepare(
                    "SELECT s.id FROM turns t
                     LEFT JOIN submissions s ON s.session=t.session AND s.turn=t.id
                     WHERE t.session=?1 AND t.id=?2 LIMIT 2",
                )
                .map_err(database_error)?;
            let mut rows = statement
                .query(params![session.as_str(), turn.as_str()])
                .map_err(database_error)?;
            let id: Option<String> = rows
                .next()
                .map_err(database_error)?
                .ok_or_else(|| error(ErrorKind::InvalidInput, "turn_missing"))?
                .get(0)
                .map_err(database_error)?;
            if rows.next().map_err(database_error)?.is_some() {
                return Ok(None);
            }
            id.map(|id| Ok(load_input(connection, &session, &ChangeId::new(id)?)?.input))
                .transpose()
        })
        .await
    }

    /// Read a caller-owned view from one committed turn snapshot without a lease.
    /// The projection runs under the store lock and must be a pure in-memory transform.
    pub async fn inspect_turn_with<T: Send + 'static>(
        &self,
        session: SessionId,
        turn: TurnId,
        project: impl FnOnce(&TurnState) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            project(&load_turn(inner, connection, &session, &turn)?)
        })
        .await
    }

    /// Read the exact turn claimed by one of the caller-authorized source operations.
    /// Multiple committed claims are ambiguous. The projection issues no lease.
    pub async fn inspect_operation_claim_with<T: Send + 'static>(
        &self,
        session: SessionId,
        turn: TurnId,
        operations: Vec<OperationId>,
        project: impl FnOnce(&TurnState) -> Result<T> + Send + 'static,
    ) -> Result<Option<T>> {
        if operations.is_empty() {
            return Ok(None);
        }
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let mut destination = None;
            for operation in operations {
                if let Some(claim) =
                    control_pair::retained_operation_claim(connection, &session, &turn, &operation)?
                    && destination.replace(claim).is_some()
                {
                    return Err(error(ErrorKind::Conflict, "operation_claim_ambiguous"));
                }
            }
            let Some(claim) = destination else {
                return Ok(None);
            };
            match load_turn(inner, connection, &claim.session, &claim.turn) {
                Ok(state) => project(&state).map(Some),
                Err(error) if error.code == "turn_missing" => Ok(None),
                Err(error) => Err(error),
            }
        })
        .await
    }

    /// Read the selected view's seed and committed local history in append order.
    ///
    /// A `before_turn` cut uses the view that owned that turn and excludes the
    /// turn itself. Without a cut this reads the current view. Projection is bounded
    /// and returns `history_projection_limit` if a full result would exceed it.
    pub async fn history(
        &self,
        session: SessionId,
        before_turn: Option<TurnId>,
    ) -> Result<Vec<HistoryRecord>> {
        self.history_with(session, before_turn, |state| {
            state.history().records().to_vec()
        })
        .await
    }

    /// Apply a caller-owned per-turn projection within the same bounded read.
    /// The projection runs under the store lock and must be a pure in-memory transform.
    pub async fn history_with(
        &self,
        session: SessionId,
        before_turn: Option<TurnId>,
        project: impl Fn(&TurnState) -> Vec<HistoryRecord> + Send + 'static,
    ) -> Result<Vec<HistoryRecord>> {
        let selection = before_turn.map_or(
            history::HistorySelection::Current,
            history::HistorySelection::BeforeTurn,
        );
        Ok(self
            .retained_history_with(session, selection, project)
            .await?
            .into_records())
    }

    /// Accept an ordinary submission only at the observed session revision.
    /// A previously accepted identical input retains its receipt across revisions.
    pub async fn submit_at_revision(
        &self,
        session: SessionId,
        input: Submission,
        expected: SessionRevision,
    ) -> Result<Acceptance> {
        Ok(self
            .submit_with_initial_label(session, input, Some(expected), None)
            .await?
            .0)
    }

    /// Claim new work and conditionally change the session driver's state in the
    /// same transaction. Repeat both arguments to resolve a lost acknowledgment.
    pub async fn claim_with_driver_state(
        &self,
        request: ClaimRequest,
        change: DriverStateChange,
    ) -> Result<ClaimOutcome> {
        if !matches!(request.selection, TurnSelection::New { .. }) {
            return Err(error(
                ErrorKind::InvalidInput,
                "driver_state_claim_requires_new_turn",
            ));
        }
        self.acquire(request, Some(change), None).await
    }

    /// Accept and claim a new submission with no active turn or runnable queue,
    /// with the driver state update in the same transaction as both receipts.
    pub async fn submit_and_claim(
        &self,
        request: ClaimRequest,
        input: Submission,
        change: DriverStateChange,
    ) -> Result<ClaimOutcome> {
        self.acquire(request, Some(change), Some((input, ClaimQueue::NoRunnable)))
            .await
    }

    /// Accept exactly one new input and issue its turn lease in the same
    /// transaction, carrying forward the driver's snapshot and revision.
    /// Admission must be open, with no active turn, queued input or checkout.
    /// Repeat both arguments unchanged to observe a prior claim without a lease.
    pub async fn submit_and_claim_preserving_driver_state(
        &self,
        request: ClaimRequest,
        input: Submission,
    ) -> Result<ClaimOutcome> {
        self.acquire(request, None, Some((input, ClaimQueue::Empty)))
            .await
    }

    /// Atomically create and claim one independent turn from a live tool
    /// operation. The destination must be absent, and each source operation
    /// records at most one destination, including across writer epochs.
    /// Repeat the exact request to inspect a committed claim without another
    /// lease. Any further execution requires a separate explicit recovery.
    pub async fn claim_from_operation(&self, request: OperationClaim) -> Result<ClaimOutcome> {
        if request.create.id != request.claim.session
            || request.create.id == request.source.binding.session
            || request.claim.expected_revision != SessionRevision(0)
            || !matches!(&request.claim.selection, TurnSelection::New { inputs, .. } if inputs == std::slice::from_ref(&request.input.id))
        {
            return Err(error(ErrorKind::InvalidInput, "invalid_operation_claim"));
        }
        let fingerprint = Fingerprint::of(&request)?;
        self.claim_operation(
            request.source,
            Some(request.create),
            request.claim,
            request.input,
            request.driver_state,
            fingerprint,
        )
        .await
    }

    /// Accept one input into an existing idle session and claim its turn from
    /// a live tool operation, with the same source checks and one-destination
    /// rule as `claim_from_operation`. Repeat the exact request to inspect the
    /// committed claim without another lease.
    pub async fn claim_existing_from_operation(
        &self,
        request: ExistingOperationClaim,
    ) -> Result<ClaimOutcome> {
        if request.claim.session == request.source.binding.session
            || !matches!(&request.claim.selection, TurnSelection::New { inputs, .. } if inputs == std::slice::from_ref(&request.input.id))
        {
            return Err(error(ErrorKind::InvalidInput, "invalid_operation_claim"));
        }
        let fingerprint = Fingerprint::of(&request)?;
        self.claim_operation(
            request.source,
            None,
            request.claim,
            request.input,
            request.driver_state,
            fingerprint,
        )
        .await
    }

    async fn claim_operation(
        &self,
        source: OperationClaimSource,
        create: Option<CreateSession>,
        claim: ClaimRequest,
        input: Submission,
        driver_state: DriverStateChange,
        fingerprint: Fingerprint,
    ) -> Result<ClaimOutcome> {
        let inner = Arc::clone(&self.inner);
        let prepared = execute(Arc::clone(&inner), move |inner, connection| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(database_error)?;
            let source_key = operation_claim_key(&source.binding.turn, &source.operation)?;
            let source_session = &source.binding.session;
            if let Some(receipt) = lookup_request::<OperationClaimRecord>(
                &transaction,
                source_session,
                OPERATION_CLAIM,
                &source_key,
                fingerprint,
            )? {
                let state = load_turn(inner, &transaction, &receipt.session, &receipt.turn)?;
                return Ok(PreparedClaim::Existing(turn_view(inner, &state)?));
            }
            let _source_owner = require_operation_owner(inner, &transaction, &source)?;
            if let Some(create) = create {
                record_creation(&transaction, &create, inner, Fingerprint::of(&create)?)?;
            }
            let prepared = prepare_claim(
                inner,
                &transaction,
                claim,
                Some(driver_state),
                Some((input, ClaimQueue::NoRunnable)),
            )?;
            let PreparedClaim::Acquired(claim) = &prepared else {
                return Err(error(
                    ErrorKind::Conflict,
                    "operation_claim_destination_exists",
                ));
            };
            save_request(
                &transaction,
                source_session,
                OPERATION_CLAIM,
                &source_key,
                fingerprint,
                &OperationClaimRecord {
                    session: claim.binding.session.clone(),
                    turn: claim.binding.turn.clone(),
                },
            )?;
            commit(inner, transaction)?;
            Ok(prepared)
        })
        .await?;
        finish_claim(inner, prepared)
    }

    /// Accept the input and, on its first insertion at position zero, initialize
    /// an untouched catalog label in the same transaction. The returned catalog
    /// revision authorizes a later suggestion; replay never creates a new basis.
    pub fn submit_with_initial_label(
        &self,
        session_id: SessionId,
        input: Submission,
        expected: Option<SessionRevision>,
        initial_label: Option<catalog::InitialLabel>,
    ) -> BoxFuture<'_, Result<(Acceptance, Option<u64>)>> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(database_error)?;
            let mut session = load_session(&transaction, &session_id)?;
            if let Some(receipt) = accepted(&transaction, &session_id, &input)? {
                return Ok((receipt, None));
            }
            if let Some(expected) = expected {
                require_revision(&session, expected)?;
            }
            let receipt =
                insert_input(inner, &transaction, &session_id, &mut session, &input, None)?;
            let label_basis = if let Some(initial) = initial_label.filter(|_| receipt.position == 0)
            {
                catalog::initial_label(&transaction, &session_id, initial)?
            } else {
                None
            };
            bump_revision(&mut session)?;
            save_session(&transaction, &session_id, &session)?;
            commit(inner, transaction)?;
            Ok((receipt, label_basis))
        })
    }

    fn acquire(
        &self,
        request: ClaimRequest,
        state_change: Option<DriverStateChange>,
        submission: Option<(Submission, ClaimQueue)>,
    ) -> BoxFuture<'_, Result<ClaimOutcome>> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            if let Some((input, _)) = &submission
                && !matches!(&request.selection, TurnSelection::New { inputs, .. } if inputs == std::slice::from_ref(&input.id))
            {
                return Err(error(ErrorKind::InvalidInput, "claim_submission_mismatch"));
            }
            let prepared = execute(Arc::clone(&inner), move |inner, connection| {
                let transaction = connection
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(database_error)?;
                let prepared =
                    prepare_claim(inner, &transaction, request, state_change, submission)?;
                if matches!(&prepared, PreparedClaim::Acquired(_)) {
                    commit(inner, transaction)?;
                }
                Ok(prepared)
            })
            .await?;
            finish_claim(inner, prepared)
        })
    }
}

enum ClaimQueue {
    /// A checked-out input keeps its place while other work runs.
    NoRunnable,
    /// Every queue slot must be free, including any reserved for editing.
    Empty,
}

fn prepare_claim(
    inner: &Inner,
    transaction: &Transaction<'_>,
    request: ClaimRequest,
    state_change: Option<DriverStateChange>,
    submission: Option<(Submission, ClaimQueue)>,
) -> Result<PreparedClaim> {
    let fingerprint = match (&state_change, &submission) {
        (change, Some((input, _))) => Fingerprint::of(&(&request, change, input))?,
        (Some(change), None) => Fingerprint::of(&(&request, change))?,
        (None, None) => Fingerprint::of(&request)?,
    };
    if let Some(receipt) = lookup_request::<ClaimRecord>(
        transaction,
        &request.session,
        "claim",
        &request.id,
        fingerprint,
    )? {
        return Ok(PreparedClaim::Existing(view_turn(
            inner,
            transaction,
            &request.session,
            &receipt.turn,
        )?));
    }
    Ok(PreparedClaim::Acquired(prepare_pending_claim(
        inner,
        transaction,
        request,
        state_change,
        submission,
        fingerprint,
        None,
    )?))
}

fn prepare_pending_claim(
    inner: &Inner,
    transaction: &Transaction<'_>,
    request: ClaimRequest,
    state_change: Option<DriverStateChange>,
    submission: Option<(Submission, ClaimQueue)>,
    fingerprint: Fingerprint,
    resume: Option<resume::ResumeRecord>,
) -> Result<Acquired> {
    let mut session = load_session(transaction, &request.session)?;
    require_revision(&session, request.expected_revision)?;
    if session.paused {
        return Err(error(ErrorKind::InvalidState, "session_admission_paused"));
    }
    let (state, inputs) = match &request.selection {
        TurnSelection::New { turn, inputs } => {
            if session.active_turn.is_some() {
                return Err(error(ErrorKind::Conflict, "session_turn_active"));
            }
            if inputs.is_empty() || inputs.len() > MAX_PENDING_INPUTS as usize {
                return Err(error(ErrorKind::InvalidInput, "invalid_input_selection"));
            }
            let unique: BTreeSet<_> = inputs.iter().collect();
            if unique.len() != inputs.len() {
                return Err(error(ErrorKind::InvalidInput, "duplicate_input_selection"));
            }
            require_new_turn(transaction, &request.session, turn)?;
            if let Some(change) = state_change {
                session.driver_state.apply(change)?;
            }
            if let Some((input, queue)) = submission {
                let query = match queue {
                    ClaimQueue::NoRunnable => {
                        "SELECT EXISTS(SELECT 1 FROM runnable_queue WHERE session=?1)"
                    }
                    ClaimQueue::Empty => {
                        "SELECT EXISTS(SELECT 1 FROM submissions WHERE session=?1 AND queue_order IS NOT NULL)"
                    }
                };
                let waiting: bool = transaction
                    .query_row(query, [request.session.as_str()], |row| row.get(0))
                    .map_err(database_error)?;
                if waiting {
                    return Err(error(ErrorKind::Conflict, "session_queue_waiting"));
                }
                insert_input(
                    inner,
                    transaction,
                    &request.session,
                    &mut session,
                    &input,
                    None,
                )?;
            }
            let state = TurnState::with_driver_state(
                TurnBinding {
                    session: request.session.clone(),
                    turn: turn.clone(),
                    epoch: 1,
                },
                session.driver_state.clone(),
            )?;
            let mut selected = Vec::with_capacity(inputs.len());
            for id in inputs {
                let input = load_input(transaction, &request.session, id)?;
                match input.disposition {
                    InputDisposition::Queued => {}
                    InputDisposition::Claimed { .. } | InputDisposition::Completed { .. } => {
                        return Err(error(ErrorKind::Conflict, "input_already_claimed"));
                    }
                    InputDisposition::Superseded { .. }
                    | InputDisposition::Withdrawn
                    | InputDisposition::CheckedOut { .. }
                    | InputDisposition::Transferred { .. } => {
                        return Err(error(ErrorKind::Conflict, "input_not_queued"));
                    }
                }
                selected.push(input.input);
            }
            turn_layout::write(&inner.turns, transaction, &state, true)?;
            for (order, id) in inputs.iter().enumerate() {
                transaction.execute(
                    "UPDATE submissions SET state='claimed',turn=?3,turn_order=?4,queue_order=NULL WHERE session=?1 AND id=?2",
                    params![request.session.as_str(), id.as_str(), turn.as_str(), order as i64],
                ).map_err(database_error)?;
            }
            (state, selected)
        }
        TurnSelection::Resume {
            turn,
            epoch,
            position,
        }
        | TurnSelection::ResumePaused {
            turn,
            epoch,
            position,
            ..
        } => {
            if session.active_turn.as_ref() != Some(turn) {
                return Err(error(ErrorKind::Conflict, "active_turn_mismatch"));
            }
            let mut state = load_turn(inner, transaction, &request.session, turn)?;
            if !state.is_suspended()
                || state.position() != *position
                || state.binding().epoch != *epoch
            {
                return Err(error(ErrorKind::Conflict, "suspension_mismatch"));
            }
            require_released(inner, state.binding())?;
            if let TurnSelection::ResumePaused {
                control_revision, ..
            } = &request.selection
            {
                if state.controls().revision != *control_revision
                    || !state.controls().paused
                    || state.controls().cancelled
                {
                    return Err(error(ErrorKind::Conflict, "pause_state_changed"));
                }
                let mut actions = Vec::new();
                let updates_state = state_change.is_some();
                if let Some(change) = state_change {
                    if state.driver_state() != &session.driver_state {
                        return Err(error(ErrorKind::Conflict, "driver_state_snapshot_mismatch"));
                    }
                    actions.push(JournalAction::SetDriverState(change));
                }
                actions.push(JournalAction::Control(ControlDirective::Resume));
                state.apply(JournalChange::new(
                    fingerprint_change_id(&("resume-control", &request.id))?,
                    state.binding().clone(),
                    state.position(),
                    *control_revision,
                    actions,
                )?)?;
                if updates_state {
                    session.driver_state = state.driver_state().clone();
                }
            }
            if !state.controls().admits_work() {
                return Err(error(ErrorKind::InvalidState, "turn_admission_closed"));
            }
            rebind(&mut state)?;
            save_turn(inner, transaction, &state)?;
            let inputs = turn_inputs(transaction, &request.session, turn)?;
            (state, inputs)
        }
    };
    let owner = register_owner(inner, transaction, &state)?;
    session.active_turn = Some(state.binding().turn.clone());
    bump_revision(&mut session)?;
    save_session(transaction, &request.session, &session)?;
    save_request(
        transaction,
        &request.session,
        "claim",
        &request.id,
        fingerprint,
        &ClaimRecord {
            turn: state.binding().turn.clone(),
            resume,
        },
    )?;
    Ok(Acquired {
        binding: state.binding().clone(),
        configuration: session.configuration,
        inputs,
        owner,
    })
}

impl SessionStore for SqliteStore {
    fn create(&self, request: CreateSession) -> BoxFuture<'_, Result<SessionCreated>> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(database_error)?;
            let fingerprint = Fingerprint::of(&request)?;
            if let Some(receipt) = lookup_request(
                &transaction,
                &request.id,
                "create",
                &request.request,
                fingerprint,
            )? {
                return Ok(receipt);
            }
            let receipt = record_creation(&transaction, &request, inner, fingerprint)?;
            commit(inner, transaction)?;
            Ok(receipt)
        })
    }

    fn submit(
        &self,
        session_id: SessionId,
        input: Submission,
    ) -> BoxFuture<'_, Result<Acceptance>> {
        Box::pin(async move {
            Ok(self
                .submit_with_initial_label(session_id, input, None, None)
                .await?
                .0)
        })
    }

    fn claim(&self, request: ClaimRequest) -> BoxFuture<'_, Result<ClaimOutcome>> {
        self.acquire(request, None, None)
    }

    fn recover(&self, request: RecoveryRequest) -> BoxFuture<'_, Result<ClaimOutcome>> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            let prepared = execute(Arc::clone(&inner), move |inner, connection| {
                let transaction = connection
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(database_error)?;
                let fingerprint = Fingerprint::of(&request)?;
                if let Some(receipt) = lookup_request::<ClaimRecord>(
                    &transaction,
                    &request.session,
                    "recover",
                    &request.id,
                    fingerprint,
                )? {
                    return Ok(PreparedClaim::Existing(turn_view(
                        inner,
                        &load_turn(inner, &transaction, &request.session, &receipt.turn)?,
                    )?));
                }
                let mut session = load_session(&transaction, &request.session)?;
                if session.active_turn.as_ref() != Some(&request.turn) {
                    return Err(error(ErrorKind::Conflict, "active_turn_mismatch"));
                }
                let mut state = load_turn(inner, &transaction, &request.session, &request.turn)?;
                if state.binding().epoch != request.expected_epoch
                    || (state.is_suspended() && !state.controls().cancelled)
                    || state.outcome().is_some()
                {
                    return Err(error(ErrorKind::Conflict, "recovery_state_mismatch"));
                }
                require_released(inner, state.binding())?;
                rebind(&mut state)?;
                save_turn(inner, &transaction, &state)?;
                let owner = register_owner(inner, &transaction, &state)?;
                bump_revision(&mut session)?;
                save_session(&transaction, &request.session, &session)?;
                save_request(
                    &transaction,
                    &request.session,
                    "recover",
                    &request.id,
                    fingerprint,
                    &ClaimRecord::new(request.turn.clone()),
                )?;
                let inputs = turn_inputs(&transaction, &request.session, &request.turn)?;
                commit(inner, transaction)?;
                Ok(PreparedClaim::Acquired(Acquired {
                    binding: state.binding().clone(),
                    configuration: session.configuration,
                    inputs,
                    owner,
                }))
            })
            .await?;
            finish_claim(inner, prepared)
        })
    }

    fn control(&self, request: ControlRequest) -> BoxFuture<'_, Result<ControlReceipt>> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(database_error)?;
            let fingerprint = queue_actions::control_fingerprint(&request)?;
            if let Some(receipt) = lookup_request(
                &transaction,
                &request.session,
                "control",
                &request.id,
                fingerprint,
            )? {
                return Ok(receipt);
            }
            let receipt = record_control(inner, &transaction, &request, fingerprint, None)?;
            commit(inner, transaction)?;
            inner.changed.notify_waiters();
            Ok(receipt)
        })
    }

    fn inspect(&self, session_id: SessionId) -> BoxFuture<'_, Result<SessionView>> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            session_view(inner, connection, session_id)
        })
    }

    fn inspect_turn(&self, session: SessionId, turn: TurnId) -> BoxFuture<'_, Result<TurnView>> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            turn_view(inner, &load_turn(inner, connection, &session, &turn)?)
        })
    }

    fn verify(&self, receipt: CommitReceipt) -> BoxFuture<'_, Result<()>> {
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let record = receipt.record();
            let state = load_turn(
                inner,
                connection,
                &record.binding.session,
                &record.binding.turn,
            )?;
            if state.receipt(&record.change) != Some(&receipt) {
                return Err(error(ErrorKind::Conflict, "receipt_not_committed"));
            }
            Ok(())
        })
    }
}

struct SqliteJournal {
    // Release the turn lease before the last store handle can release the writer.
    owner: Arc<catalog_reader::TurnOwner>,
    inner: Arc<Inner>,
    binding: TurnBinding,
}

struct SqliteControls {
    inner: Arc<Inner>,
    binding: TurnBinding,
}

impl TurnJournal for SqliteJournal {
    fn binding(&self) -> &TurnBinding {
        &self.binding
    }

    fn load(&self) -> BoxFuture<'_, Result<TurnState>> {
        let binding = self.binding.clone();
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let state = load_turn(inner, connection, &binding.session, &binding.turn)?;
            require_binding(&state, &binding)?;
            Ok(state)
        })
    }

    fn commit(&self, change: JournalChange) -> BoxFuture<'_, Result<CommitReceipt>> {
        let binding = self.binding.clone();
        execute(Arc::clone(&self.inner), move |inner, connection| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(database_error)?;
            let mut state = load_turn(inner, &transaction, &binding.session, &binding.turn)?;
            require_binding(&state, &binding)?;
            let before = change
                .actions()
                .iter()
                .any(|action| matches!(action, JournalAction::SetDriverState(_)))
                .then(|| state.driver_state().clone());
            let receipt = apply_turn_change(inner, &transaction, &mut state, change)?;
            save_turn(inner, &transaction, &state)?;
            let previous = before.filter(|snapshot| snapshot != state.driver_state());
            let settled = state.outcome().is_some();
            if settled || previous.is_some() {
                let mut session = load_session(&transaction, &binding.session)?;
                if session.active_turn.as_ref() == Some(&binding.turn) {
                    if let Some(previous) = previous {
                        if previous != session.driver_state {
                            return Err(error(
                                ErrorKind::Conflict,
                                "driver_state_snapshot_mismatch",
                            ));
                        }
                        session.driver_state = state.driver_state().clone();
                    }
                    if settled {
                        session.active_turn = None;
                        transaction.execute(
                            "UPDATE submissions SET state='completed' WHERE session=?1 AND turn=?2",
                            params![binding.session.as_str(), binding.turn.as_str()],
                        ).map_err(database_error)?;
                    }
                    bump_revision(&mut session)?;
                    save_session(&transaction, &binding.session, &session)?;
                } else if previous.is_some() {
                    return Err(error(ErrorKind::Conflict, "active_turn_mismatch"));
                }
            }
            commit(inner, transaction)?;
            inner.changed.notify_waiters();
            Ok(receipt)
        })
    }

    fn input_activity_after(&self, after: JournalPosition) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            self.owner
                .input_activity
                .subscribe()
                .wait_for(|position| *position > after)
                .await
                .map_err(|_| error(ErrorKind::Unavailable, "journal_closed"))?;
            Ok(())
        })
    }

    fn lookup(&self, change: ChangeId) -> BoxFuture<'_, Result<Option<CommitReceipt>>> {
        let binding = self.binding.clone();
        execute(Arc::clone(&self.inner), move |inner, connection| {
            Ok(
                load_turn(inner, connection, &binding.session, &binding.turn)?
                    .receipt(&change)
                    .cloned(),
            )
        })
    }
}

impl ControlReader for SqliteControls {
    fn binding(&self) -> &TurnBinding {
        &self.binding
    }

    fn read(&self) -> BoxFuture<'_, Result<ControlSnapshot>> {
        let binding = self.binding.clone();
        execute(Arc::clone(&self.inner), move |_, connection| {
            // Watchers read controls after every commit in the store. The
            // head holds them, so the turn's operations and messages are not read.
            let (stored, controls) =
                turn_layout::read_controls(connection, &binding.session, &binding.turn)?;
            if stored != binding {
                return Err(error(ErrorKind::Conflict, "stale_writer_epoch"));
            }
            Ok(controls)
        })
    }

    fn changed(&self, after: ControlRevision) -> BoxFuture<'_, Result<ControlSnapshot>> {
        Box::pin(async move {
            loop {
                let notification = self.inner.changed.notified();
                tokio::pin!(notification);
                notification.as_mut().enable();
                let snapshot = self.read().await?;
                if snapshot.revision != after {
                    return Ok(snapshot);
                }
                notification.await;
            }
        })
    }
}

fn finish_claim(inner: Arc<Inner>, prepared: PreparedClaim) -> Result<ClaimOutcome> {
    match prepared {
        PreparedClaim::Existing(view) => Ok(ClaimOutcome::Existing(view)),
        PreparedClaim::Acquired(claim) => {
            let journal = SqliteJournal {
                inner: Arc::clone(&inner),
                binding: claim.binding.clone(),
                owner: claim.owner,
            };
            let controls = SqliteControls {
                inner,
                binding: claim.binding.clone(),
            };
            let lease = bind_lease(claim.binding, Box::new(journal), Arc::new(controls))?;
            Ok(ClaimOutcome::Acquired(ClaimedTurn {
                configuration: claim.configuration,
                inputs: claim.inputs,
                lease,
            }))
        }
    }
}

fn execute<T: Send + 'static>(
    inner: Arc<Inner>,
    operation: impl FnOnce(&Inner, &mut Connection) -> Result<T> + Send + 'static,
) -> BoxFuture<'static, Result<T>> {
    Box::pin(async move {
        tokio::task::spawn_blocking(move || {
            // A panic inside an earlier operation unwinds its open
            // transaction, which rolls back on drop, so the connection is
            // consistent and the store stays usable.
            let result = {
                let mut connection = inner
                    .connection
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                // Turns an earlier operation staged without committing, as
                // after a panic, describe no stored state.
                turn_layout::lock(&inner.turns).discard();
                let result = operation(&inner, &mut connection);
                turn_layout::lock(&inner.turns).discard();
                result
            };
            // Release transient ownership before publishing the blocking task's
            // result. An awaited operation must not retain the database lock
            // until the scheduler later drops its completed task.
            drop(inner);
            result
        })
        .await
        .map_err(|_| error(ErrorKind::Uncertain, "store_task_interrupted"))?
    })
}

/// Create a session with its catalog placement and its first history view,
/// which holds the seed of a seeded session.
fn insert_session(
    transaction: &Transaction<'_>,
    request: &CreateSession,
    inner: &Inner,
    seed: Option<&history::HistorySeed>,
) -> Result<SessionCreated> {
    deletion::require_unretired(transaction, &request.id)?;
    let scope = inner
        .catalog
        .and_then(|project| project(&request.configuration));
    let group = inner
        .conversations
        .and_then(|project| (project.group)(&request.configuration));
    let inserted = transaction
        .execute(
            "INSERT INTO sessions(id,configuration,revision,paused,next_input,scope,conversation_group)
             VALUES(?1,?2,0,0,0,?3,?4)
         ON CONFLICT(id) DO NOTHING",
            params![
                request.id.as_str(),
                encode(&request.configuration)?,
                scope.as_ref().map(|scope| scope.bytes().as_slice()), group
            ],
        )
        .map_err(database_error)?;
    if inserted == 0 {
        return Err(error(ErrorKind::Conflict, "session_exists"));
    }
    history::insert_view(transaction, &request.id, SessionRevision(0), seed, 0)?;
    Ok(SessionCreated {
        session: request.id.clone(),
        revision: SessionRevision(0),
    })
}

fn record_creation(
    transaction: &Transaction<'_>,
    request: &CreateSession,
    inner: &Inner,
    fingerprint: Fingerprint,
) -> Result<SessionCreated> {
    let receipt = insert_session(transaction, request, inner, None)?;
    save_request(
        transaction,
        &request.id,
        "create",
        &request.request,
        fingerprint,
        &receipt,
    )?;
    Ok(receipt)
}

fn operation_claim_key(turn: &TurnId, operation: &OperationId) -> Result<ChangeId> {
    fingerprint_change_id(&(turn, operation))
}

/// A change identity derived from a value: its fingerprint in hexadecimal.
/// Stored request keys depend on this exact derivation.
fn fingerprint_change_id(value: &impl Serialize) -> Result<ChangeId> {
    ChangeId::new(Fingerprint::of(value)?.to_hex())
}

fn require_operation_owner(
    inner: &Inner,
    transaction: &Transaction<'_>,
    source: &OperationClaimSource,
) -> Result<Arc<catalog_reader::TurnOwner>> {
    let binding = &source.binding;
    let session = load_session(transaction, &binding.session)?;
    if session.active_turn.as_ref() != Some(&binding.turn) {
        return Err(error(ErrorKind::Conflict, "active_turn_mismatch"));
    }
    let state = load_turn(inner, transaction, &binding.session, &binding.turn)?;
    require_binding(&state, binding)?;
    if state.controls().revision != source.control {
        return Err(error(ErrorKind::Conflict, "stale_control_revision"));
    }
    if state.is_suspended() || !state.controls().admits_work() {
        return Err(error(
            ErrorKind::InvalidState,
            "operation_claim_source_closed",
        ));
    }
    let matches = state
        .operations()
        .get(&source.operation)
        .is_some_and(|operation| {
            matches!(&operation.record.input, OperationInput::Tool(invocation) if invocation.fingerprint() == source.action)
                && operation.attempts.last().is_some_and(|attempt| {
                    attempt.id == source.attempt && attempt.outcome.is_none()
                })
        });
    if !matches {
        return Err(error(
            ErrorKind::Conflict,
            "operation_claim_source_mismatch",
        ));
    }
    // Keep the exact owner's liveness through this transaction, including
    // the interval between checking the source and publishing the claim.
    live_owner(inner, binding)?
        .ok_or_else(|| error(ErrorKind::Conflict, "operation_claim_source_not_owned"))
}

fn load_configuration(connection: &Connection, session: &SessionId) -> Result<Envelope> {
    let bytes: Vec<u8> = connection
        .prepare_cached("SELECT configuration FROM sessions WHERE id=?1")
        .map_err(database_error)?
        .query_row([session.as_str()], |row| row.get(0))
        .optional()
        .map_err(database_error)?
        .ok_or_else(|| error(ErrorKind::InvalidInput, "session_missing"))?;
    decode(&bytes)
}

fn load_session(connection: &Connection, id: &SessionId) -> Result<SessionRecord> {
    let row = connection
        .query_row(
            "SELECT configuration,revision,paused,active_turn,next_input,driver_state FROM sessions WHERE id=?1",
            [id.as_str()],
            |row| {
                Ok((
                    row.get::<_, Vec<u8>>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, bool>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, Option<Vec<u8>>>(5)?,
                ))
            },
        )
        .optional()
        .map_err(database_error)?
        .ok_or_else(|| error(ErrorKind::InvalidInput, "session_missing"))?;
    Ok(SessionRecord {
        configuration: decode(&row.0)?,
        driver_state: row
            .5
            .as_deref()
            .map(decode)
            .transpose()?
            .unwrap_or_default(),
        revision: SessionRevision(unsigned(row.1)?),
        paused: row.2,
        active_turn: row.3.map(TurnId::new).transpose()?,
        next_input: unsigned(row.4)?,
    })
}

fn save_session(
    transaction: &Transaction<'_>,
    id: &SessionId,
    session: &SessionRecord,
) -> Result<()> {
    let driver_state = (!session.driver_state.is_initial())
        .then(|| encode(&session.driver_state))
        .transpose()?;
    transaction
        .execute(
            "UPDATE sessions SET revision=?2,paused=?3,active_turn=?4,next_input=?5,driver_state=?6 WHERE id=?1",
            params![
                id.as_str(),
                sql_number(session.revision.0)?,
                session.paused,
                session.active_turn.as_ref().map(TurnId::as_str),
                sql_number(session.next_input)?,
                driver_state,
            ],
        )
        .map_err(database_error)?;
    Ok(())
}

fn apply_control(
    inner: &Inner,
    transaction: &Transaction<'_>,
    request: &ControlRequest,
    mut session: SessionRecord,
    mut active: Option<TurnState>,
) -> Result<ControlReceipt> {
    let state_revision = session.driver_state.revision();
    let mut queue_action = None;
    let action = match &request.action {
        SessionControl::PauseAdmission => {
            session.paused = true;
            None
        }
        SessionControl::ResumeAdmission => {
            session.paused = false;
            None
        }
        SessionControl::ReplaceQueued { input, replacement } => {
            let order = queued_order(transaction, &request.session, input)?;
            if find_input(transaction, &request.session, &replacement.id)?.is_some() {
                return Err(error(ErrorKind::Conflict, "input_identity_reused"));
            }
            transaction.execute(
                "UPDATE submissions SET state='superseded',queue_order=NULL,replacement=?3 WHERE session=?1 AND id=?2",
                params![request.session.as_str(), input.as_str(), replacement.id.as_str()],
            ).map_err(database_error)?;
            insert_input(
                inner,
                transaction,
                &request.session,
                &mut session,
                replacement,
                Some(order),
            )?;
            None
        }
        SessionControl::WithdrawQueued { input } => {
            queued_order(transaction, &request.session, input)?;
            transaction.execute(
                "UPDATE submissions SET state='withdrawn',queue_order=NULL WHERE session=?1 AND id=?2",
                params![request.session.as_str(), input.as_str()],
            ).map_err(database_error)?;
            None
        }
        SessionControl::ReorderQueued { inputs } => {
            reorder_queue(transaction, &request.session, inputs)?;
            None
        }
        SessionControl::CheckoutQueued { input } => {
            queue_action = Some(queue_actions::checkout(
                transaction,
                &request.session,
                input,
                &request.id,
            )?);
            None
        }
        SessionControl::ReinsertQueued {
            checkout,
            replacement,
        } => {
            queue_action = Some(queue_actions::reinsert(
                inner,
                transaction,
                &request.session,
                &mut session,
                checkout,
                replacement.as_ref(),
            )?);
            None
        }
        SessionControl::TransferQueued {
            input,
            turn,
            expected,
            records,
        } => {
            if session.active_turn.as_ref() != Some(turn) {
                return Err(error(ErrorKind::Conflict, "active_turn_mismatch"));
            }
            let state = loaded_turn(inner, &mut active, transaction, &request.session, turn)?;
            if !is_running(inner, state)? {
                return Err(error(ErrorKind::Conflict, "turn_not_running"));
            }
            if records.is_empty() {
                return Err(error(ErrorKind::InvalidInput, "empty_history_contribution"));
            }
            queue_action = Some(queue_actions::transfer(
                transaction,
                &request.session,
                input,
                turn,
            )?);
            Some((
                turn,
                *expected,
                vec![JournalAction::AppendHistory(records.clone())],
            ))
        }
        SessionControl::AppendHistory {
            turn,
            expected,
            expected_history,
            records,
        } => {
            let state = loaded_turn(inner, &mut active, transaction, &request.session, turn)?;
            if state.history().position() != *expected_history {
                return Err(error(ErrorKind::Conflict, "history_position_changed"));
            }
            if records.is_empty() {
                return Err(error(ErrorKind::InvalidInput, "empty_history_contribution"));
            }
            Some((
                turn,
                *expected,
                vec![JournalAction::AppendHistory(records.clone())],
            ))
        }
        SessionControl::Turn {
            turn,
            expected,
            directive,
        } => Some((turn, *expected, vec![JournalAction::Control(*directive)])),
        SessionControl::Resolve {
            turn,
            expected,
            wait,
            answer,
        } => Some((
            turn,
            *expected,
            vec![JournalAction::ResolveWait {
                wait: wait.clone(),
                answer: answer.clone(),
            }],
        )),
        SessionControl::ResolveAndAppend {
            turn,
            expected,
            expected_history,
            wait,
            answer,
            records,
        } => {
            let state = loaded_turn(inner, &mut active, transaction, &request.session, turn)?;
            if state.history().position() != *expected_history {
                return Err(error(ErrorKind::Conflict, "history_position_changed"));
            }
            if records.is_empty() {
                return Err(error(ErrorKind::InvalidInput, "empty_history_contribution"));
            }
            Some((
                turn,
                *expected,
                vec![
                    JournalAction::ResolveWait {
                        wait: wait.clone(),
                        answer: answer.clone(),
                    },
                    JournalAction::AppendHistory(records.clone()),
                ],
            ))
        }
        SessionControl::PauseAndCancel { turn, expected } => {
            session.paused = true;
            Some((
                turn,
                *expected,
                vec![JournalAction::Control(ControlDirective::Cancel)],
            ))
        }
        SessionControl::DriverState {
            change,
            turn: Some(control),
        } => Some((
            &control.turn,
            control.expected,
            vec![
                JournalAction::SetDriverState(change.clone()),
                JournalAction::Control(control.directive),
            ],
        )),
        SessionControl::DriverState { change, turn: None } => {
            if session.active_turn.is_some() {
                return Err(error(
                    ErrorKind::Conflict,
                    "driver_state_requires_turn_control",
                ));
            }
            session.driver_state.apply(change.clone())?;
            None
        }
    };
    let turn_receipt = if let Some((turn, expected, actions)) = action {
        if session.active_turn.as_ref() != Some(turn) {
            return Err(error(ErrorKind::Conflict, "active_turn_mismatch"));
        }
        loaded_turn(inner, &mut active, transaction, &request.session, turn)?;
        let mut state = active
            .take()
            .ok_or_else(|| error(ErrorKind::InvalidState, "turn_missing"))?;
        if state.driver_state() != &session.driver_state {
            return Err(error(ErrorKind::Conflict, "driver_state_snapshot_mismatch"));
        }
        if state.controls().cancelled
            && actions.iter().any(|action| {
                matches!(
                    action,
                    JournalAction::AppendHistory(_) | JournalAction::ResolveWait { .. }
                )
            })
        {
            return Err(error(ErrorKind::InvalidState, "turn_cancelled"));
        }
        let change = JournalChange::new(
            request.id.clone(),
            state.binding().clone(),
            state.position(),
            expected,
            actions,
        )?;
        let receipt = apply_turn_change(inner, transaction, &mut state, change)?;
        session.driver_state = state.driver_state().clone();
        save_turn(inner, transaction, &state)?;
        Some(receipt)
    } else {
        None
    };
    bump_revision(&mut session)?;
    save_session(transaction, &request.session, &session)?;
    let receipt = ControlReceipt {
        session: request.session.clone(),
        request: request.id.clone(),
        revision: session.revision,
        turn: turn_receipt,
        queue_action,
        driver_state_revision: (state_revision != session.driver_state.revision())
            .then_some(session.driver_state.revision()),
    };
    Ok(receipt)
}

/// The turn a control acts on, loaded once and kept for the rest of the control.
fn loaded_turn<'a>(
    inner: &Inner,
    slot: &'a mut Option<TurnState>,
    connection: &Connection,
    session: &SessionId,
    turn: &TurnId,
) -> Result<&'a TurnState> {
    if slot
        .as_ref()
        .is_none_or(|state| &state.binding().turn != turn)
    {
        *slot = Some(load_turn(inner, connection, session, turn)?);
    }
    slot.as_ref()
        .ok_or_else(|| error(ErrorKind::InvalidState, "turn_missing"))
}

fn record_control(
    inner: &Inner,
    transaction: &Transaction<'_>,
    request: &ControlRequest,
    fingerprint: Fingerprint,
    active: Option<TurnState>,
) -> Result<ControlReceipt> {
    let session = load_session(transaction, &request.session)?;
    if !matches!(request.action, SessionControl::ReinsertQueued { .. }) {
        require_revision(&session, request.expected_revision)?;
    }
    let receipt = apply_control(inner, transaction, request, session, active)?;
    save_request(
        transaction,
        &request.session,
        "control",
        &request.id,
        fingerprint,
        &receipt,
    )?;
    Ok(receipt)
}

fn insert_input(
    inner: &Inner,
    transaction: &Transaction<'_>,
    session_id: &SessionId,
    session: &mut SessionRecord,
    input: &Submission,
    order: Option<u64>,
) -> Result<Acceptance> {
    if find_input(transaction, session_id, &input.id)?.is_some() {
        return Err(error(ErrorKind::Conflict, "input_identity_reused"));
    }
    accept_input(
        inner,
        transaction,
        session_id,
        session,
        input,
        InputPlacement::Queued(order),
    )
}

enum InputPlacement<'a> {
    Queued(Option<u64>),
    Transferred(&'a TurnId),
}

/// The caller resolves input identity and retries before choosing placement.
fn accept_input(
    inner: &Inner,
    transaction: &Transaction<'_>,
    session_id: &SessionId,
    session: &mut SessionRecord,
    input: &Submission,
    placement: InputPlacement<'_>,
) -> Result<Acceptance> {
    let payload = encode(&input.payload)?;
    let (state, order) = match placement {
        InputPlacement::Queued(order) => {
            let (count, bytes): (i64, i64) = transaction.query_row(
                "SELECT COUNT(*),COALESCE(SUM(length(payload)),0) FROM submissions WHERE session=?1 AND queue_order IS NOT NULL",
                [session_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            ).map_err(database_error)?;
            if count >= MAX_PENDING_INPUTS
                || bytes.saturating_add(payload.len() as i64) > MAX_PENDING_BYTES
            {
                return Err(error(ErrorKind::LimitExceeded, "session_queue_full"));
            }
            (
                "queued",
                Some(sql_number(order.unwrap_or(session.next_input))?),
            )
        }
        InputPlacement::Transferred(_) => ("withdrawn", None),
    };
    let receipt = Acceptance {
        session: session_id.clone(),
        input: input.id.clone(),
        position: session.next_input,
    };
    transaction.execute(
        "INSERT INTO submissions(session,id,position,payload,fingerprint,state,queue_order) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![session_id.as_str(), input.id.as_str(), sql_number(receipt.position)?,
            payload, Fingerprint::of(input)?.bytes().as_slice(), state, order],
    ).map_err(database_error)?;
    if let InputPlacement::Transferred(turn) = placement {
        queue_actions::link_transfer(transaction, session_id, &input.id, turn)?;
    }
    if inner
        .conversations
        .is_some_and(|project| (project.input)(input))
    {
        record_message_time(transaction, session_id)?;
    }
    if let Some(project) = inner.turn_links {
        turn_links::project_input(
            transaction,
            session_id,
            &session.configuration,
            input,
            project,
        )?;
    }
    session.next_input = session
        .next_input
        .checked_add(1)
        .ok_or_else(|| error(ErrorKind::LimitExceeded, "input_position_overflow"))?;
    Ok(receipt)
}

fn queued_order(connection: &Connection, session: &SessionId, input: &ChangeId) -> Result<u64> {
    if load_input(connection, session, input)?.disposition != InputDisposition::Queued {
        return Err(error(ErrorKind::Conflict, "input_not_queued"));
    }
    let order = connection
        .query_row(
            "SELECT queue_order FROM submissions WHERE session=?1 AND id=?2",
            params![session.as_str(), input.as_str()],
            |row| row.get::<_, i64>(0),
        )
        .map_err(database_error)?;
    unsigned(order)
}

fn reorder_queue(
    transaction: &Transaction<'_>,
    session: &SessionId,
    inputs: &[ChangeId],
) -> Result<()> {
    if inputs.len() > MAX_PENDING_INPUTS as usize {
        return Err(error(ErrorKind::LimitExceeded, "session_queue_full"));
    }
    let mut statement = transaction
        .prepare("SELECT id,queue_order FROM runnable_queue WHERE session=?1 ORDER BY queue_order")
        .map_err(database_error)?;
    let pending = statement
        .query_map([session.as_str()], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })
        .map_err(database_error)?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(database_error)?;
    let selected: BTreeSet<_> = inputs.iter().map(ChangeId::as_str).collect();
    let expected: BTreeSet<_> = pending.iter().map(|(id, _)| id.as_str()).collect();
    if selected.len() != inputs.len() || selected != expected {
        return Err(error(ErrorKind::Conflict, "queue_order_mismatch"));
    }
    // Move every queued order above the current ones first, so each row keeps
    // an order and no two rows share one at any step.
    let maximum: i64 = transaction
        .query_row(
            "SELECT COALESCE(MAX(queue_order),0) FROM submissions WHERE session=?1",
            [session.as_str()],
            |row| row.get(0),
        )
        .map_err(database_error)?;
    let shift = maximum
        .checked_add(1)
        .filter(|shift| maximum.checked_add(*shift).is_some())
        .ok_or_else(|| error(ErrorKind::LimitExceeded, "input_position_overflow"))?;
    transaction
        .execute(
            "UPDATE submissions SET queue_order=queue_order+?2 WHERE session=?1
             AND id IN (SELECT id FROM runnable_queue WHERE session=?1)",
            params![session.as_str(), shift],
        )
        .map_err(database_error)?;
    for (input, (_, order)) in inputs.iter().zip(pending) {
        transaction
            .execute(
                "UPDATE submissions SET queue_order=?3 WHERE session=?1 AND id=?2",
                params![session.as_str(), input.as_str(), order],
            )
            .map_err(database_error)?;
    }
    Ok(())
}

fn session_view(
    inner: &Inner,
    connection: &Connection,
    session_id: SessionId,
) -> Result<SessionView> {
    let session = load_session(connection, &session_id)?;
    let current = session
        .active_turn
        .as_ref()
        .map(|turn| view_turn(inner, connection, &session_id, turn))
        .transpose()?;
    session_view_from(
        inner,
        connection,
        session_id,
        session,
        current,
        LatestTurn::Physical,
    )
}

enum LatestTurn {
    Physical,
    Transcript,
}

fn session_view_with<T>(
    inner: &Inner,
    connection: &Connection,
    session_id: SessionId,
    latest_turn: LatestTurn,
    project: impl FnOnce(Option<&TurnState>) -> Result<T>,
) -> Result<(SessionView, T)> {
    let session = load_session(connection, &session_id)?;
    let state = session
        .active_turn
        .as_ref()
        .map(|id| load_turn(inner, connection, &session_id, id))
        .transpose()?;
    let projection = project(state.as_ref())?;
    let current = state
        .as_ref()
        .map(|state| turn_view(inner, state))
        .transpose()?;
    let view = session_view_from(inner, connection, session_id, session, current, latest_turn)?;
    Ok((view, projection))
}

/// Complete a session view around its current turn's view. The latest turn
/// is the current one while a turn is active; otherwise its view comes from
/// its head, so an idle session does not assemble its last turn.
fn session_view_from(
    inner: &Inner,
    connection: &Connection,
    session_id: SessionId,
    session: SessionRecord,
    current: Option<TurnView>,
    latest_turn: LatestTurn,
) -> Result<SessionView> {
    let mut statement = connection
        .prepare("SELECT id FROM runnable_queue WHERE session=?1 ORDER BY queue_order")
        .map_err(database_error)?;
    let ids = statement
        .query_map([session_id.as_str()], |row| row.get::<_, String>(0))
        .map_err(database_error)?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(database_error)?;
    let queued = ids
        .into_iter()
        .map(|id| load_input(connection, &session_id, &ChangeId::new(id)?))
        .collect::<Result<Vec<_>>>()?;
    let latest_id = match latest_turn {
        LatestTurn::Physical => {
            let id: Option<String> = connection
                .query_row(
                    "SELECT id FROM turns WHERE session=?1 ORDER BY ordinal DESC LIMIT 1",
                    [session_id.as_str()],
                    |row| row.get(0),
                )
                .optional()
                .map_err(database_error)?;
            id.map(TurnId::new).transpose()?
        }
        LatestTurn::Transcript => match &current {
            Some(active) => Some(active.binding.turn.clone()),
            None => history::latest_history_turn_in(connection, &session_id)?,
        },
    };
    let latest = match (latest_id, &current) {
        (Some(id), Some(current)) if current.binding.turn == id => Some(current.clone()),
        (Some(id), _) => Some(view_turn(inner, connection, &session_id, &id)?),
        (None, _) => None,
    };
    let checkout = queue_actions::open_checkout(connection, &session_id)?;
    Ok(SessionView {
        session: session_id,
        revision: session.revision,
        configuration: session.configuration,
        driver_state: session.driver_state,
        admission_paused: session.paused,
        queued,
        checkout,
        current,
        latest,
    })
}

/// The receipt of an identical earlier submission. A submission's identity
/// with different content is a reused request identity.
fn accepted(
    connection: &Connection,
    session: &SessionId,
    input: &Submission,
) -> Result<Option<Acceptance>> {
    let stored: Option<(i64, Vec<u8>, bool)> = connection
        .query_row(
            "SELECT position,fingerprint,
                    EXISTS(SELECT 1 FROM requests WHERE session=?1 AND id=?2 AND kind=?3)
             FROM submissions WHERE session=?1 AND id=?2",
            params![session.as_str(), input.id.as_str(), follow_up::KIND],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(database_error)?;
    let Some((position, fingerprint, follow_up)) = stored else {
        return Ok(None);
    };
    if follow_up || fingerprint.as_slice() != Fingerprint::of(input)?.bytes() {
        return Err(error(ErrorKind::Conflict, "request_identity_reused"));
    }
    Ok(Some(Acceptance {
        session: session.clone(),
        input: input.id.clone(),
        position: unsigned(position)?,
    }))
}

fn load_input(connection: &Connection, session: &SessionId, id: &ChangeId) -> Result<InputView> {
    find_input(connection, session, id)?
        .ok_or_else(|| error(ErrorKind::InvalidInput, "submission_missing"))
}

fn find_input(
    connection: &Connection,
    session: &SessionId,
    id: &ChangeId,
) -> Result<Option<InputView>> {
    let Some((position, bytes, fingerprint, state, turn, replacement, checkout, transfer)) = connection
        .query_row(
            "SELECT s.position,s.payload,s.fingerprint,s.state,s.turn,s.replacement,c.checkout,t.turn
             FROM submissions AS s
             LEFT JOIN queue_checkouts AS c ON c.session=s.session AND c.input=s.id
             LEFT JOIN queue_transfers AS t ON t.session=s.session AND t.input=s.id
             WHERE s.session=?1 AND s.id=?2",
            params![session.as_str(), id.as_str()],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Vec<u8>>(1)?,
                    row.get::<_, Vec<u8>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<String>>(7)?,
                ))
            },
        )
        .optional()
        .map_err(database_error)? else {
            return Ok(None);
        };
    let disposition = input_disposition(&state, turn, replacement, checkout, transfer)?;
    let input = Submission {
        id: id.clone(),
        payload: decode(&bytes)?,
    };
    if fingerprint.as_slice() != Fingerprint::of(&input)?.bytes() {
        return Err(error(
            ErrorKind::InvalidState,
            "stored_input_fingerprint_mismatch",
        ));
    }
    Ok(Some(InputView {
        input,
        position: unsigned(position)?,
        disposition,
    }))
}

fn input_disposition(
    state: &str,
    turn: Option<String>,
    replacement: Option<String>,
    checkout: Option<String>,
    transfer: Option<String>,
) -> Result<InputDisposition> {
    Ok(match (state, turn, replacement, checkout, transfer) {
        ("queued", None, None, None, None) => InputDisposition::Queued,
        ("queued", None, None, Some(checkout), None) => InputDisposition::CheckedOut {
            checkout: ChangeId::new(checkout)?,
        },
        ("claimed", Some(turn), None, None, None) => InputDisposition::Claimed {
            turn: TurnId::new(turn)?,
        },
        ("completed", Some(turn), None, None, None) => InputDisposition::Completed {
            turn: TurnId::new(turn)?,
        },
        ("superseded", None, Some(replacement), None, None) => InputDisposition::Superseded {
            replacement: ChangeId::new(replacement)?,
        },
        ("withdrawn", None, None, None, None) => InputDisposition::Withdrawn,
        ("withdrawn", None, None, None, Some(turn)) => InputDisposition::Transferred {
            turn: TurnId::new(turn)?,
        },
        _ => {
            return Err(error(
                ErrorKind::InvalidState,
                "stored_input_disposition_invalid",
            ));
        }
    })
}

fn turn_inputs(
    connection: &Connection,
    session: &SessionId,
    turn: &TurnId,
) -> Result<Vec<Submission>> {
    let mut statement = connection
        .prepare("SELECT id FROM submissions WHERE session=?1 AND turn=?2 ORDER BY turn_order")
        .map_err(database_error)?;
    let ids = statement
        .query_map(params![session.as_str(), turn.as_str()], |row| {
            row.get::<_, String>(0)
        })
        .map_err(database_error)?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(database_error)?;
    ids.into_iter()
        .map(|id| Ok(load_input(connection, session, &ChangeId::new(id)?)?.input))
        .collect()
}

fn load_turn(
    inner: &Inner,
    connection: &Connection,
    session: &SessionId,
    turn: &TurnId,
) -> Result<TurnState> {
    turn_layout::load(&inner.turns, connection, session, turn)
}

/// Assemble a turn from its `turns.head` row; see `turn_layout`.
fn decode_turn(
    connection: &Connection,
    head: &[u8],
    session: &SessionId,
    turn: &TurnId,
) -> Result<TurnState> {
    turn_layout::read(connection, head, session, turn)
}

fn save_turn(inner: &Inner, transaction: &Transaction<'_>, state: &TurnState) -> Result<()> {
    turn_layout::write(&inner.turns, transaction, state, false)
}

fn apply_turn_change(
    inner: &Inner,
    tx: &Transaction<'_>,
    state: &mut TurnState,
    change: JournalChange,
) -> Result<CommitReceipt> {
    let previous = state.history().records().len();
    let was_settled = state.outcome().is_some();
    // Checkpoint, attempt and driver updates are private execution details.
    // Only these transitions can change the catalog's view of a live head.
    let changes_activity = inner.catalog_marker.is_some()
        && change.actions().iter().any(|action| {
            matches!(
                action,
                JournalAction::OpenWait(_)
                    | JournalAction::ResolveWait { .. }
                    | JournalAction::WithdrawWait(_)
                    | JournalAction::Control(ControlDirective::Cancel)
                    | JournalAction::Suspend
            )
        });
    let activity = |state: &TurnState| {
        let requests: BTreeSet<_> = state
            .waits()
            .values()
            .filter(|wait| !state.controls().cancelled && wait.is_pending())
            .map(|wait| wait.request.schema().clone())
            .collect();
        (state.is_suspended(), requests)
    };
    let previous_activity = changes_activity.then(|| activity(state));
    checkpoint::release_answered(tx, state.binding(), change.actions())?;
    let input_activity = state.input_activity();
    let receipt = state.apply(change)?;
    if state.input_activity() > input_activity {
        turn_layout::lock(&inner.turns).stage_input_activity(state);
    }
    if previous_activity.is_some_and(|previous| previous != activity(state)) {
        catalog_reader::Marker::stage_turn(tx, &state.binding().session)?;
    }
    if let Some(project) = inner.conversations
        && state.history().records()[previous..]
            .iter()
            .any(|HistoryRecord::Message(message)| (project.message)(message))
    {
        record_message_time(tx, &state.binding().session)?;
    }
    if !was_settled
        && state.outcome().is_some()
        && let Some(project) = inner.conversations
        && let Some(reply) = (project.final_reply)(state)
    {
        tx.execute(
            "UPDATE sessions SET reply_id=?2, unread=1, read_revision=read_revision+1
             WHERE id=?1 AND conversation_group IS NOT NULL",
            params![state.binding().session.as_str(), reply.as_str()],
        )
        .map_err(database_error)?;
    }
    Ok(receipt)
}

fn record_message_time(tx: &Transaction<'_>, session: &SessionId) -> Result<()> {
    tx.execute(
        "UPDATE sessions SET last_message_ms=max(coalesce(last_message_ms,0),?2)
         WHERE id=?1 AND conversation_group IS NOT NULL",
        params![session.as_str(), now_ms()],
    )
    .map_err(database_error)?;
    Ok(())
}

/// Refuse a new turn whose identity its session already holds.
fn require_new_turn(connection: &Connection, session: &SessionId, turn: &TurnId) -> Result<()> {
    let exists: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM turns WHERE session=?1 AND id=?2)",
            params![session.as_str(), turn.as_str()],
            |row| row.get(0),
        )
        .map_err(database_error)?;
    if exists {
        return Err(error(ErrorKind::Conflict, "turn_exists"));
    }
    Ok(())
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX)
        })
}

fn lookup_request<T: DeserializeOwned>(
    connection: &Connection,
    session: &SessionId,
    kind: &str,
    id: &ChangeId,
    fingerprint: Fingerprint,
) -> Result<Option<T>> {
    let row: Option<(Vec<u8>, Vec<u8>)> = connection
        .query_row(
            "SELECT fingerprint,receipt FROM requests WHERE session=?1 AND kind=?2 AND id=?3",
            params![session.as_str(), kind, id.as_str()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(database_error)?;
    row.map(|(stored, receipt)| {
        if stored.as_slice() != fingerprint.bytes() {
            return Err(error(ErrorKind::Conflict, "request_identity_reused"));
        }
        decode(&receipt)
    })
    .transpose()
}

fn retained_request<T: DeserializeOwned>(
    connection: &Connection,
    session: &SessionId,
    kind: &str,
    id: &ChangeId,
) -> Result<Option<T>> {
    let bytes: Option<Vec<u8>> = connection
        .query_row(
            "SELECT receipt FROM requests WHERE session=?1 AND kind=?2 AND id=?3",
            params![session.as_str(), kind, id.as_str()],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;
    bytes.as_deref().map(decode).transpose()
}

fn save_request(
    transaction: &Transaction<'_>,
    session: &SessionId,
    kind: &str,
    id: &ChangeId,
    fingerprint: Fingerprint,
    receipt: &impl Serialize,
) -> Result<()> {
    transaction
        .execute(
            "INSERT INTO requests(session,kind,id,fingerprint,receipt) VALUES(?1,?2,?3,?4,?5)",
            params![
                session.as_str(),
                kind,
                id.as_str(),
                fingerprint.bytes().as_slice(),
                encode(receipt)?
            ],
        )
        .map_err(database_error)?;
    Ok(())
}

fn turn_view(inner: &Inner, state: &TurnState) -> Result<TurnView> {
    view_from(
        inner,
        turn_layout::HeadFacts {
            binding: state.binding().clone(),
            position: state.position(),
            history_position: state.history().position(),
            controls: state.controls().clone(),
            suspended: state.is_suspended(),
            outcome: state.outcome().cloned(),
            pending_request_schemas: state
                .waits()
                .values()
                .filter(|wait| wait.is_pending())
                .map(|wait| wait.request.schema().clone())
                .collect(),
        },
    )
}

/// A stored turn's view from its head, without assembling the turn.
fn view_turn(
    inner: &Inner,
    connection: &Connection,
    session: &SessionId,
    turn: &TurnId,
) -> Result<TurnView> {
    view_from(inner, turn_layout::read_facts(connection, session, turn)?)
}

fn view_from(inner: &Inner, facts: turn_layout::HeadFacts) -> Result<TurnView> {
    let owned = has_owner(inner, &facts.binding)?;
    Ok(view_with_owner(facts, owned))
}

fn view_with_owner(facts: turn_layout::HeadFacts, owned: bool) -> TurnView {
    let disposition = if facts.outcome.is_some() {
        TurnDisposition::Settled
    } else if facts.suspended {
        TurnDisposition::Suspended
    } else if owned {
        TurnDisposition::Running
    } else {
        TurnDisposition::Interrupted
    };
    TurnView {
        binding: facts.binding,
        position: facts.position,
        history_position: facts.history_position,
        controls: facts.controls,
        disposition,
        pending_request_schemas: facts.pending_request_schemas,
        outcome: facts.outcome,
    }
}

/// The live turn owners. Every update leaves the map consistent, so a panic
/// elsewhere while it was held does not invalidate it.
fn owners(
    inner: &Inner,
) -> MutexGuard<'_, BTreeMap<(SessionId, TurnId), Weak<catalog_reader::TurnOwner>>> {
    inner.owners.lock().unwrap_or_else(PoisonError::into_inner)
}

fn is_running(inner: &Inner, state: &TurnState) -> Result<bool> {
    Ok(state.outcome().is_none()
        && !state.is_suspended()
        && state.controls().admits_work()
        && has_owner(inner, state.binding())?)
}

fn has_owner(inner: &Inner, binding: &TurnBinding) -> Result<bool> {
    Ok(live_owner(inner, binding)?.is_some())
}

fn live_owner(
    inner: &Inner,
    binding: &TurnBinding,
) -> Result<Option<Arc<catalog_reader::TurnOwner>>> {
    let owners = owners(inner);
    Ok(owners
        .get(&(binding.session.clone(), binding.turn.clone()))
        .and_then(Weak::upgrade))
}

fn require_released(inner: &Inner, binding: &TurnBinding) -> Result<()> {
    if has_owner(inner, binding)? {
        return Err(error(ErrorKind::Conflict, "turn_still_owned"));
    }
    Ok(())
}

fn register_owner(
    inner: &Inner,
    tx: &Transaction<'_>,
    state: &TurnState,
) -> Result<Arc<catalog_reader::TurnOwner>> {
    let binding = state.binding();
    let mut owners = owners(inner);
    owners.retain(|_, owner| owner.strong_count() > 0);
    let key = (binding.session.clone(), binding.turn.clone());
    if owners.contains_key(&key) {
        return Err(error(ErrorKind::Conflict, "turn_still_owned"));
    }
    let owner = Arc::new(catalog_reader::TurnOwner::acquire(inner, tx, state)?);
    owners.insert(key, Arc::downgrade(&owner));
    Ok(owner)
}

fn require_revision(session: &SessionRecord, revision: SessionRevision) -> Result<()> {
    if session.revision != revision {
        return Err(error(ErrorKind::Conflict, "stale_session_revision"));
    }
    Ok(())
}

impl SqliteStore {
    /// Check for a live lease, including one whose turn is durably suspended.
    pub async fn session_has_live_owner(&self, session: SessionId) -> Result<bool> {
        execute(Arc::clone(&self.inner), move |inner, _| {
            has_live_session_owner(inner, &session)
        })
        .await
    }
}

fn has_live_session_owner(inner: &Inner, session: &SessionId) -> Result<bool> {
    Ok(owners(inner)
        .iter()
        .any(|((owner_session, _), owner)| owner_session == session && owner.strong_count() > 0))
}

fn require_binding(state: &TurnState, binding: &TurnBinding) -> Result<()> {
    if state.binding() != binding {
        return Err(error(ErrorKind::Conflict, "stale_writer_epoch"));
    }
    Ok(())
}

fn rebind(state: &mut TurnState) -> Result<()> {
    let mut binding = state.binding().clone();
    binding.epoch = binding
        .epoch
        .checked_add(1)
        .ok_or_else(|| error(ErrorKind::LimitExceeded, "writer_epoch_overflow"))?;
    state.rebind(binding)
}

fn bump_revision(session: &mut SessionRecord) -> Result<()> {
    session.revision.0 = session
        .revision
        .0
        .checked_add(1)
        .ok_or_else(|| error(ErrorKind::LimitExceeded, "session_revision_overflow"))?;
    sql_number(session.revision.0)?;
    Ok(())
}

fn unsigned(value: i64) -> Result<u64> {
    u64::try_from(value).map_err(|_| error(ErrorKind::InvalidState, "negative_stored_position"))
}
fn sql_number(value: u64) -> Result<i64> {
    i64::try_from(value).map_err(|_| error(ErrorKind::LimitExceeded, "sqlite_integer_overflow"))
}
fn encode(value: &impl Serialize) -> Result<Vec<u8>> {
    serde_json::to_vec(value).map_err(|_| error(ErrorKind::InvalidInput, "store_encoding_failed"))
}
fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    serde_json::from_slice(bytes).map_err(|_| error(ErrorKind::InvalidState, "stored_data_invalid"))
}
fn error(kind: ErrorKind, code: &str) -> Error {
    Error::new(kind, code)
}
fn database_error(_: rusqlite::Error) -> Error {
    error(ErrorKind::Unavailable, "sqlite_operation_failed")
}
fn commit_error(_: rusqlite::Error) -> Error {
    error(ErrorKind::Uncertain, "sqlite_commit_unconfirmed")
}

/// Commit a store transaction, then remember the turns it wrote. Nothing is
/// remembered unless the commit succeeded.
fn commit(inner: &Inner, transaction: Transaction<'_>) -> Result<()> {
    let publish = if let Some(marker) = &inner.catalog_marker {
        catalog_reader::Marker::take_change(&transaction)?.then_some(marker)
    } else {
        None
    };
    transaction.commit().map_err(commit_error)?;
    let activity = turn_layout::lock(&inner.turns).publish();
    if !activity.is_empty() {
        let owners = owners(inner);
        for (binding, position) in activity {
            if let Some(owner) = owners
                .get(&(binding.session, binding.turn))
                .and_then(Weak::upgrade)
            {
                owner.input_activity.send_replace(position);
            }
        }
    }
    if let Some(marker) = publish {
        marker.changed();
    }
    Ok(())
}
/// Serialize writer *startup* with a catalog's one-time upgrade. The separate
/// lifetime writer lock still rejects a second execution host immediately.
fn with_store_opening<T>(path: &Path, open: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
    if path.file_name().is_none() || !path.parent().is_some_and(Path::is_dir) {
        return Err(error(ErrorKind::InvalidInput, "store_directory_missing"));
    }
    let parent = path
        .parent()
        .ok_or_else(|| error(ErrorKind::InvalidInput, "store_directory_missing"))?;
    require_private_directory(parent)?;
    let path = parent
        .canonicalize()
        .map_err(|_| error(ErrorKind::Unavailable, "store_directory_unavailable"))?
        .join(
            path.file_name()
                .ok_or_else(|| error(ErrorKind::InvalidInput, "store_filename_missing"))?,
        );
    let mut name = path.as_os_str().to_owned();
    name.push(".opening");
    let gate = open_private_file(Path::new(&name))?;
    gate.lock()
        .map_err(|_| error(ErrorKind::Unavailable, "store_opening_unavailable"))?;
    open(&path)
}

fn lock_path(path: &Path) -> PathBuf {
    let mut value = path.as_os_str().to_os_string();
    value.push(".lock");
    PathBuf::from(value)
}
fn open_private_file(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    if let Ok(metadata) = std::fs::symlink_metadata(path)
        && !metadata.is_file()
    {
        return Err(error(ErrorKind::InvalidInput, "store_file_not_regular"));
    }
    let file = options
        .open(path)
        .map_err(|_| error(ErrorKind::Unavailable, "store_file_unavailable"))?;
    let metadata = file
        .metadata()
        .map_err(|_| error(ErrorKind::Unavailable, "store_file_unavailable"))?;
    if !metadata.is_file() {
        return Err(error(ErrorKind::InvalidInput, "store_file_not_regular"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.mode() & 0o077 != 0 || metadata.nlink() != 1 {
            return Err(error(ErrorKind::InvalidInput, "store_file_not_private"));
        }
    }
    Ok(file)
}

fn require_private_directory(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let metadata = std::fs::metadata(path)
            .map_err(|_| error(ErrorKind::Unavailable, "store_directory_unavailable"))?;
        if metadata.permissions().mode() & 0o077 != 0 {
            return Err(error(
                ErrorKind::InvalidInput,
                "store_directory_not_private",
            ));
        }
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn closing_the_store_releases_a_duplicated_writer_lock() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::set_permissions(directory.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let path = directory.path().join("sessions.sqlite");
        let store = SqliteStore::open(&path).unwrap();
        // A pre-exec child retains another reference to the same flock.
        let inherited = store
            .inner
            ._lock
            .as_ref()
            .unwrap()
            .file
            .try_clone()
            .unwrap();
        assert_eq!(
            SqliteStore::open(&path).err().unwrap().code,
            "store_already_owned",
        );
        drop(store);

        let reopened = SqliteStore::open(&path).unwrap();
        drop(inherited);
        assert_eq!(
            SqliteStore::open(&path).err().unwrap().code,
            "store_already_owned",
        );
        drop(reopened);
    }
}
