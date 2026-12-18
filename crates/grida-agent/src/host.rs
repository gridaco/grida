//! Product composition and ownership for native agent turns.

mod access;
pub(crate) mod activity_order;
mod approval_review;
mod attachment_batch;
mod before_tool;
mod bundled_skills;
mod catalog;
pub(crate) mod chats;
mod clock;
pub(crate) mod command_actions;
pub(crate) mod compaction;
mod completion_checks;
mod delegation;
pub(crate) mod deletion;
mod desktop_instructions;
mod discovery;
pub(crate) mod editor_observation;
mod execution_routes;
mod file_references;
mod follow_up;
pub(crate) use follow_up::FollowUpIntent;
mod goals;
mod history;
mod host_tools;
#[cfg(test)]
mod image_compatibility;
pub(crate) mod image_generation;
pub(crate) mod image_preparation;
mod image_tools;
mod images;
pub(crate) mod library;
mod lifecycle;
mod lifecycle_hooks;
pub(crate) mod live;
pub(crate) mod message_context;
pub(crate) mod model_change;
mod permissions;
pub(crate) mod prediction;
pub mod prompt_preview;
mod questions;
pub(crate) mod queue_actions;
mod queued_text;
mod reconsideration;
mod retained_file;
pub(crate) use attachment_batch::{AttachmentEdit, MAX_ATTACHMENTS, is_attachment};
mod retained_inputs;
mod selected_file;
mod selection;
pub(crate) mod side_chats;
mod skills;
pub use skills::discover_skill_metadata;
mod spending;
mod sponsorship;
pub(crate) mod subagent_activity;
mod subagents;
mod titles;
pub(crate) mod tool_images;
mod wakeups;
pub use access::{PermissionModeReceipt, PermissionModeSnapshot, PermissionModeUpdate};
pub(crate) use catalog::is_archived;
pub(crate) use catalog::{CatalogListing, ListedSession, SavedChatOrganization};
pub use catalog::{
    CatalogOrder, SavedChatOrganizationFailure, SavedChatOrganizationOutcome, SessionCatalog,
    needs_user_input,
};
pub use compaction::{CompactRequest, CompactionReport, CompactionStatus};
pub use goals::{GoalAction, GoalControl, GoalInspection, GoalRequest, GoalView};
pub use grida_agent_master::approval_review::AskReason as ApprovalReviewFailure;
pub(crate) use history::RevisionTarget;
pub use history::{ConversationDerivation, HistoryPage, HistoryQuery};
pub(crate) use history::{
    TranscriptInputFacts, TranscriptOutline, TranscriptPage, read_catalog_outline,
    read_catalog_transcript,
};
pub(crate) use image_tools::{CropArtifact, CropArtifacts};
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) use images::MAX_IMAGE_BYTES;
pub(crate) use images::QueueReadBasis;
pub use images::{ImageSource, ImageUpload, RetainedRaster, SelectedImage};
pub(crate) use images::{is_retained_image, retained_image_size, retained_raster};
pub use lifecycle::{InputInspection, InputSettings, QueueEdit, TurnControl};
pub use lifecycle_hooks::HookInspection;
pub(crate) use permissions::ApprovalReview;
pub use permissions::{Approvals, PendingApproval};
pub(crate) use questions::reply_text as question_reply_text;
pub use questions::{
    PendingQuestion, PendingQuestionBatch, PendingQuestionV2, Questions, QuestionsV2,
};
pub use retained_file::FileUpload;
pub use selection::{
    ChatSelection, LegacySelection, SelectionEffort, SelectionOutcome, SelectionReceipt,
    SelectionSnapshot, SelectionUpdate,
};
pub use spending::SpendingInspection;
pub use subagents::{
    SubagentAssignment, SubagentInspection, SubagentMessage, SubagentMessageReceipt, SubagentWork,
};
pub use wakeups::{ScheduledWakeup, WakeupStatus, Wakeups};

use crate::EffortPreset;
use crate::configuration::{Configuration, ConfigurationInspection, ConfigurationSnapshot};
use crate::gg::{
    GatewayChildBilling, GatewayChildBillingPage, GatewayChildBillingRef, GgConnection,
};
use crate::http::{CompatibleOutputLimitField, HttpTransport, ProviderOptions, ProviderProtocol};
use crate::supervised_provider::SupervisedModel;
use agent_kit_core::authority::{
    AuthorityBinding, AuthorityRequest, AuthorityValidator, GrantSelection,
};
use agent_kit_core::history::{HistoryPosition, HistoryRecord};
use agent_kit_core::inference::{
    Modality, ModelCapabilities, Provider, ProviderBinding, RequestControl, RequestOptions,
    ResponseSpeed,
};
use agent_kit_core::messages::{Content, Message, Provenance, ProvenanceKind, Role};
use agent_kit_core::tools::Inventory;
use agent_kit_core::turn::{
    CommitReceipt, ControlDirective, ControlRevision, JournalPosition, TurnOutcome,
};
use agent_kit_core::{
    BindingId, BoxFuture, ChangeId, Envelope, Error, ErrorKind, Fingerprint, MessageId, ModelId,
    OperationId, PrincipalId, ProviderId, Result, SchemaId, ScopeId, SessionId, TurnId,
};
use agent_kit_providers::{
    Anthropic, Gemini, GeminiProfile, ModelProfile, OpenAiCompatible, OutputLimitField, Responses,
    ResponsesEndpoint, ResponsesProfile, StreamLimits, StreamingTransport,
};
use agent_kit_runtime::{
    AdmissionContext, ExecutionLimits, ExecutionServices, Runtime, ToolAdmission, ToolDecision,
    ToolGate, TurnUpdate,
};
use agent_kit_sessions::{
    Acceptance, ClaimOutcome, ClaimRequest, ControlReceipt, ControlRequest, CreateSession,
    InputDisposition, RecoveryRequest, SessionControl, SessionRevision, SessionStore, SessionView,
    Submission, TurnDisposition, TurnSelection, TurnView,
};
use agent_kit_store_sqlite::turn_links::TurnLinkCursor;
use agent_kit_store_sqlite::{OperationPairReceipt, SqliteStore};
pub use editor_observation::EditorObservation;
use grida_agent_master::effort::Policy as EffortPolicy;
use grida_agent_master::hooks::CompletionChecks;
use grida_agent_master::{Master, MasterAuthority, MasterConfig, MasterOutcome, OperatingRegime};
pub use message_context::MessageContext;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::num::NonZeroU64;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::sync::{Mutex, MutexGuard, Notify, Semaphore, broadcast, oneshot};
use tokio::task::AbortHandle;

/// The session database of a state directory. External runs keep their own
/// database under the same name in their own directories and open it through
/// [`open_store`], so `inspect` reads their receipts like any other session.
pub const DATABASE_FILE: &str = "agent.sqlite";

/// Open a host's session database with the host's catalog and turn-link
/// projections. A database created with them refuses any other opener.
pub fn open_store(database: &Path) -> Result<SqliteStore> {
    SqliteStore::open_with_conversations(
        database,
        catalog::configuration_scope,
        Some(subagents::turn_link),
        catalog::CONVERSATIONS,
    )
}

/// Open the same projected database for catalog observation. Closed legacy
/// stores upgrade with the writer's profile under the store's startup lock.
pub(crate) fn open_catalog(
    database: &Path,
    writable: bool,
) -> Result<Option<agent_kit_store_sqlite::catalog_reader::CatalogReader>> {
    agent_kit_store_sqlite::catalog_reader::CatalogReader::open_with_conversations(
        database,
        writable,
        catalog::configuration_scope,
        Some(subagents::turn_link),
        catalog::CONVERSATIONS,
    )
}

const SESSION_SCHEMA: &str = "grida.agent.native.session";
const INPUT_SCHEMA: &str = "grida.agent.native.input";
/// The one stored version of each envelope this host writes and reads.
const SESSION_VERSION: u32 = 1;
const INPUT_VERSION: u32 = 1;
const MAX_PROMPT_BYTES: usize = 512 * 1024;
pub(crate) const MAX_PROMPT_PARTS: usize = 64;
pub(crate) const RETAINED_IMAGE_LABEL: &str = "\n[Retained PNG image]\n";
const MAX_ACTIVE_RUNS: usize = 8;
const MAX_OWNED_CONTROLS: usize = 32;
const MAX_READY_SESSIONS: usize = 128;
/// A runaway guard, not a product limit: a turn ends when the model answers,
/// the person interrupts, or a budget they set runs out.
const MAX_TURN_STEPS: u32 = 200;
/// Model calls and tool calls one turn may record. A runaway guard, not a
/// product limit (permission policy, "What a program sees"): room for every
/// model call the step guard allows, each followed by several tool calls.
/// Turn storage keeps each message once, so a turn's stored size grows with
/// what it adds.
const MAX_TURN_OPERATIONS: usize = 1024;
/// Preserve the exact bytes used by continuation fingerprints for inputs
/// accepted before host submissions captured their base instructions.
const LEGACY_CORE_INSTRUCTIONS: &str = include_str!("prompts/core-v1.md");
const UPDATE_CAPACITY: usize = 128;
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(8);
/// How long stopping a chat's processes waits for each to end.
const PROCESS_STOP_WAIT: Duration = Duration::from_secs(5);
/// How long a new request waits for a settled turn's worker to finish.
const SETTLING_WORKER_WAIT: Duration = Duration::from_secs(10);
const MODEL_TIMEOUT: Duration = Duration::from_secs(120);
const PROVIDER_LIMITS: StreamLimits = StreamLimits {
    max_request_bytes: 8 * 1024 * 1024,
    max_response_bytes: 4 * 1024 * 1024,
    max_event_bytes: 256 * 1024,
    // Parallel calls in one reply are unbounded: the response byte limit
    // bounds the stream, and the turn's operation guard bounds the work and
    // ends the turn cleanly when reached.
    max_tool_calls: usize::MAX,
    max_tool_argument_bytes: 64 * 1024,
};

#[derive(Clone)]
pub struct Host {
    store: Arc<SqliteStore>,
    chats: Arc<std::sync::OnceLock<chats::Connection>>,
    state_dir: Option<Arc<Path>>,
    execution: Option<Arc<Execution>>,
    routes: Arc<std::sync::OnceLock<execution_routes::Routes>>,
    /// Provider choice inherited by work derived from a routed turn.
    selected_route: Option<execution_routes::Selection>,
    route_id: Option<uuid::Uuid>,
    gg_connection: Option<Arc<GgConnection>>,
    spending: Arc<spending::Store>,
    configuration: Option<Arc<Configuration>>,
    permissions: Option<Arc<crate::permissions::PermissionProfile>>,
    host_tools: Option<Arc<host_tools::HostTools>>,
    pub(crate) editor_surfaces: crate::editor_surfaces::EditorSurfaces,
    pub(crate) desktop_image_generation: Option<image_generation::DesktopImageGeneration>,
    active_image_generation: Option<image_generation::DesktopImageGeneration>,
    pub(crate) library_reader: library::Reader,
    subagents_enabled: bool,
    /// Title an untitled chat from its first request (see `titles`).
    chat_titles: bool,
    sponsorship_enabled: bool,
    goal_sponsorship_enabled: bool,
    effort: EffortPreset,
    operating_regime: OperatingRegime,
    require_completion_text: bool,
    run_deadline: Option<std::time::Instant>,
    /// A temporary host that only makes tool-free model requests (see `titles`).
    inference_only: bool,
    #[cfg(unix)]
    guidance_root: Option<Arc<skills::HeadlessGuidance>>,
    #[cfg(unix)]
    instruction_directory: PathBuf,
    configuration_admission: Arc<Mutex<()>>,
    delegation_controls: Arc<Mutex<()>>,
    controls: Arc<Semaphore>,
    work: Arc<Mutex<Work>>,
    wake_lock: Arc<Mutex<()>>,
    workers: Arc<AtomicUsize>,
    predictions: Arc<prediction::Availability>,
    title_observation: Arc<tokio::sync::RwLock<()>>,
    title_workers: Arc<std::sync::Mutex<BTreeSet<SessionId>>>,
    changed: Arc<Notify>,
    live_updates: broadcast::Sender<live::LiveUpdate>,
    subagent_activity: Arc<subagent_activity::State>,
    pub(crate) activity_order: Arc<activity_order::State>,
    /// The chats' long-running command processes.
    processes: Arc<crate::processes::ProcessSessions>,
}

struct Execution {
    context_window_tokens: Option<NonZeroU64>,
    provider_id: agent_kit_core::ProviderId,
    /// Private catalog selector captured with accepted inputs for exact replay.
    model_binding: Option<SupervisedModel>,
    /// The supervisor offers billing lookup for this Gateway route.
    gateway_billing: bool,
    configuration: Fingerprint,
    owner: Fingerprint,
    runtime: Runtime,
    config: MasterConfig,
    provider: Arc<dyn Provider>,
    /// Preserved text-only subscription profile for work accepted before the
    /// image capability was introduced. Its durable identity is unchanged.
    legacy_subscription_provider: Option<Arc<dyn Provider>>,
    spending_profile: Option<Arc<spending::ProviderProfile>>,
    authority: MasterAuthority,
    authorization: Arc<ExecutionAuthority>,
    questions: Arc<questions::QuestionAccess>,
    accepts_selected_png: bool,
    image_tools: Option<Arc<retained_inputs::RetainedInputs>>,
    /// The connection returns images in tool results, so `view_image` and
    /// Library selection can show the model what they found.
    tool_result_images: bool,
    legacy_tool_result_images: bool,
    retained_inputs: Option<Arc<retained_inputs::RetainedInputs>>,
}

#[derive(Default)]
struct Work {
    closed: bool,
    model_change_prepared: bool,
    unverified: bool,
    active: BTreeMap<SessionId, Active>,
    /// A worker can still own the next queue kick after releasing its active slot.
    queue_dispatch: BTreeMap<SessionId, Weak<()>>,
    retiring: BTreeSet<SessionId>,
    ready: VecDeque<ReadyWork>,
    missed_stops: bool,
    stop_scan_active: bool,
    stop_scan_after: Option<SessionId>,
    stop_scan_turn: bool,
    timers: wakeups::TimerOwners,
}

#[derive(PartialEq, Eq)]
enum ReadyWork {
    Queue(SessionId, Option<SessionRevision>),
    GoalResume(goals::GoalResumeWake),
    Stop(SessionId, TurnId),
    Sponsored(sponsorship::SponsoredWake),
    Answered {
        session: SessionId,
        turn: TurnId,
        position: JournalPosition,
    },
}

impl ReadyWork {
    fn session(&self) -> &SessionId {
        match self {
            Self::Queue(session, _) | Self::Stop(session, _) | Self::Answered { session, .. } => {
                session
            }
            Self::GoalResume(wake) => &wake.binding.session,
            Self::Sponsored(wake) => &wake.binding.session,
        }
    }

    fn wakes_answer(&self, session: &SessionId, turn: &TurnId) -> bool {
        matches!(self, Self::Answered { session: owner, turn: target, .. } if owner == session && target == turn)
    }
}

impl Work {
    /// Keep automatic dispatch observable across worker handoff and ready-queue removal.
    /// Overlapping dispatchers for a session share the same lifetime.
    fn track_queue_dispatch(&mut self, session: &SessionId) -> Arc<()> {
        if let Some(dispatch) = self.queue_dispatch.get(session).and_then(Weak::upgrade) {
            return dispatch;
        }
        self.queue_dispatch
            .retain(|_, entry| entry.strong_count() > 0);
        let dispatch = Arc::new(());
        self.queue_dispatch
            .insert(session.clone(), Arc::downgrade(&dispatch));
        dispatch
    }

    fn owns_queue_dispatch(&self, session: &SessionId) -> bool {
        self.queue_dispatch
            .get(session)
            .is_some_and(|entry| entry.strong_count() > 0)
            || self
                .ready
                .iter()
                .any(|work| matches!(work, ReadyWork::Queue(owner, _) if owner == session))
    }

    fn defer(&mut self, ready: ReadyWork) {
        if self.retiring.contains(ready.session()) && !matches!(&ready, ReadyWork::Stop(..)) {
            return;
        }
        if let ReadyWork::Queue(session, incoming) = &ready
            && let Some(ReadyWork::Queue(_, pending)) = self
                .ready
                .iter_mut()
                .find(|pending| matches!(pending, ReadyWork::Queue(owner, _) if owner == session))
        {
            match (*pending, *incoming) {
                (Some(old), Some(new)) if new.0 > old.0 => *pending = Some(new),
                (Some(_), None) => *pending = None,
                _ => {}
            }
            return;
        }
        if self.ready.contains(&ready) {
            return;
        }
        if self.ready.len() < MAX_READY_SESSIONS {
            if matches!(ready, ReadyWork::Stop(..)) {
                self.ready.push_front(ready);
            } else {
                self.ready.push_back(ready);
            }
        } else if matches!(ready, ReadyWork::Stop(..)) {
            // The durable cancellation remains the authority when this
            // bounded notification queue cannot retain another wake.
            self.missed_stops = true;
        }
    }
}

struct Active {
    turn: TurnId,
    admitted: bool,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    authored_image_turn: Option<Arc<image_generation::AuthoredImageTurn>>,
    queued_steer: Option<queue_actions::QueueSteerTarget>,
    handle: AbortHandle,
    pending_stop: Option<TurnId>,
    missed_stop: bool,
}

struct WorkerLifetime {
    workers: Arc<AtomicUsize>,
    changed: Arc<Notify>,
}

impl Drop for WorkerLifetime {
    fn drop(&mut self) {
        self.workers.fetch_sub(1, Ordering::Release);
        self.changed.notify_waiters();
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum PromptPart {
    Text {
        text: String,
    },
    EditorObservation {
        observation: EditorObservation,
    },
    MessageContext {
        context: MessageContext,
    },
    ResourceLink {
        name: String,
        uri: String,
        mime_type: Option<String>,
    },
    Skill {
        reference: crate::skills::SkillReference,
    },
    #[serde(skip)]
    Image {
        image: ImageUpload,
    },
    #[serde(skip)]
    SelectedImage {
        selection: SelectedImage,
    },
    RetainedImage {
        asset: crate::scratch::AssetRef,
    },
    PreparedImage {
        image: Box<RetainedRaster>,
    },
    #[serde(skip)]
    File {
        file: FileUpload,
    },
    RetainedFile {
        work: crate::scratch::WorkingCopyReceipt,
    },
    /// A local resource named by path. The host records it and never opens or lists it.
    FileReference {
        reference: grida_agent_master::file_reference::FileReference,
    },
}

#[derive(Clone)]
pub struct PromptRequest {
    pub id: ChangeId,
    pub session: SessionId,
    pub parts: Vec<PromptPart>,
    pub questions: bool,
    pub question_batches: bool,
    pub operating_regime: Option<OperatingRegime>,
    pub effort: Option<EffortPreset>,
    /// The person's reasoning level for this request's turn.
    pub reasoning: Option<agent_kit_core::inference::ReasoningEffort>,
}

pub struct AcceptedRun {
    pub session: SessionId,
    pub turn: TurnId,
    pub input: ChangeId,
    pub position: u64,
    pub updates: broadcast::Receiver<TurnUpdate>,
    pub completion: oneshot::Receiver<Result<RunResult>>,
}

#[derive(Clone, Debug)]
pub struct DurableSubmission {
    pub session: SessionId,
    pub input: ChangeId,
    pub position: u64,
    pub disposition: InputDisposition,
}

impl DurableSubmission {
    fn accepted(acceptance: Acceptance, disposition: InputDisposition) -> Self {
        Self {
            session: acceptance.session,
            input: acceptance.input,
            position: acceptance.position,
            disposition,
        }
    }
}

#[derive(Serialize, Deserialize)]
struct StoredPrompt {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    chat_tools: Option<chats::Offer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    delivery: Option<chats::Delivered>,
    /// The last settled turn known when the host accepted this user input.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    preceding_turn: Option<Fingerprint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    initial_instructions: Option<String>,
    /// Older inputs keep the file and process tools admitted before shell exploration.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    shell_exploration: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    question_instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    editor_instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    provider_configuration: Option<Fingerprint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    model_binding: Option<SupervisedModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    inherited_route: Option<execution_routes::Selection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    execution_route: Option<execution_routes::Selection>,
    #[serde(
        default,
        skip_serializing_if = "crate::file_tools::ImageView::is_legacy"
    )]
    image_view: crate::file_tools::ImageView,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    subscription_image_input: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    image_tool_results: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    selection: Option<SelectionSnapshot>,
    #[serde(default, skip_serializing_if = "RequestOptions::is_default")]
    request_options: RequestOptions,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    lifecycle_hooks: Option<grida_agent_master::lifecycle_hooks::LifecycleHooks>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    spending: Option<spending::Selection>,
    parts: Vec<PromptPart>,
    configuration: ConfigurationSnapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    context_limits: Option<grida_agent_master::compaction::ContextLimits>,
    /// Automatic compaction eligibility captured when this input was accepted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    automatic_compaction: Option<bool>,
    max_output_tokens: Option<u64>,
    max_steps: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    effort: Option<EffortPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    delegation: Option<grida_agent_master::delegation::Policy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    worker: Option<delegation::Worker>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning: Option<agent_kit_core::inference::ReasoningEffort>,
    model: Option<agent_kit_core::ModelId>,
    authority: Option<CapturedAuthority>,
    #[serde(default, skip_serializing_if = "OperatingRegime::is_act")]
    operating_regime: OperatingRegime,
    questions: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    question_batches: bool,
    // Keep the tool offer that was available when this input was accepted.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    wait_tools: bool,
    allow_wakeups: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    allow_library_selection: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    library_references: bool,
    // The client requested inline PNG selection and the route cannot return image tool results.
    // Keep the original request distinguishable when replaying its input ID.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    unavailable_library_selection_requested: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    permission_capture: Option<crate::permissions::PermissionCapture>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    allow_reviewer_primary_read: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    host_tools_capture: Option<host_tools::Capture>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    desktop_image_generation: Option<image_generation::Capture>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    chat_image_output: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    allow_image_reference: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    allow_attachment_reference: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    allow_workspace_reference: bool,
    /// Preserve the accepted inventory on resume, including turns using the earlier tools.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    fx_reference_command: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    retire_image_tools: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    allow_image_placement: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    editor_endpoint: Option<BindingId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    editor_tool_catalog: Option<crate::editor_surfaces::DesktopToolCatalog>,
    // Accepted inputs keep their model-facing names and argument schemas on replay.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    workbench_tools: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    desktop_context: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    editor_presentation: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    editor_browser_tools: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    editor_svg_target: Option<BindingId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    editor_tool_context_id: Option<BindingId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    guidance: Option<crate::skills::CapturedGuidance>,
    /// Skills the model may read and follow without an explicit selection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    skills: Option<crate::skills::SkillListing>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    goal: Option<goals::GoalInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    subagent: Option<grida_agent_master::subagents::Assignment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    completion_checks: Option<CompletionChecks>,
}

#[derive(Serialize, Deserialize)]
struct CapturedAuthority {
    principal: PrincipalId,
    scope: ScopeId,
}

/// The model and inference authority an input was captured under.
#[derive(Deserialize)]
struct CapturedRoute {
    #[serde(default)]
    model_binding: Option<SupervisedModel>,
    #[serde(default)]
    provider_configuration: Option<Fingerprint>,
    #[serde(default)]
    model: Option<agent_kit_core::ModelId>,
    #[serde(default)]
    authority: Option<CapturedAuthority>,
}

impl CapturedRoute {
    /// Whether a retained input would run under this execution, by the same
    /// model and authority rules that admission applies to it.
    fn admits(input: &Submission, execution: &Execution, legacy_execution: Fingerprint) -> bool {
        if !is_stored_input(&input.payload) {
            return false;
        }
        let live = &execution.authority.inference.authority;
        decode_input::<Self>(input).is_ok_and(|route| {
            execution.matches_model_binding(route.model_binding.as_ref())
                && route
                    .provider_configuration
                    .is_none_or(|captured| captured == execution.configuration)
                && route
                    .model
                    .map_or(legacy_execution == execution.configuration, |model| {
                        model == execution.config.model
                    })
                && route.authority.is_some_and(|captured| {
                    captured.principal == live.principal && captured.scope == live.scope
                })
        })
    }
}

struct SubmissionPolicy {
    request_options: RequestOptions,
    selection_revision: Option<u64>,
    selection_goal: bool,
    questions: bool,
    question_batches: bool,
    allow_wakeups: bool,
    allow_library_selection: bool,
    library_references: bool,
    allow_host_tools: bool,
    desktop_image_generation: Option<image_generation::Capture>,
    allow_image_placement: bool,
    editor_endpoint: Option<BindingId>,
    editor_presentation: bool,
    editor_browser_tools: bool,
    editor_svg_target: Option<BindingId>,
    editor_tool_context_id: Option<BindingId>,
    operating_regime: OperatingRegime,
    subagent: Option<grida_agent_master::subagents::Assignment>,
    effort: Option<EffortPolicy>,
    reasoning: Option<agent_kit_core::inference::ReasoningEffort>,
    /// The Goal spending selection the input runs under, carried by the
    /// Goal's own inputs and the assignments and replacements they create.
    spending: Option<spending::Selection>,
}

enum InputAuthority {
    RequireCaptured,
    CancellationOnly,
}

impl InputAuthority {
    fn validate(self, captured: Option<&CapturedAuthority>, live: &AuthorityBinding) -> Result<()> {
        if matches!(self, Self::CancellationOnly) {
            return Ok(());
        }
        let captured = captured
            .ok_or_else(|| problem(ErrorKind::Unavailable, "retained_authority_unavailable"))?;
        if captured.principal != live.principal || captured.scope != live.scope {
            return Err(problem(ErrorKind::Conflict, "retained_authority_changed"));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PromptAdmission {
    Immediate,
    Identified,
    Headless,
}

enum Launch {
    /// An independently authored delivery must be claimed atomically. It
    /// cannot survive a race with activity as a runnable human queue entry.
    Direct {
        input: Submission,
        revision: SessionRevision,
    },
    Prompt {
        initial_title: Option<String>,
        id: ChangeId,
        parts: Vec<PromptPart>,
        policy: SubmissionPolicy,
        publish_text: bool,
    },
    Identified {
        headless: bool,
        initial_title: Option<String>,
        id: ChangeId,
        parts: Vec<PromptPart>,
        policy: SubmissionPolicy,
    },
    /// An optional revision limits recovery to an unchanged accepted Resume.
    Queued(Option<Acceptance>, Option<SessionRevision>),
    Sponsored(Box<sponsorship::SponsoredClaim>),
    Delegated(Box<agent_kit_store_sqlite::OperationClaim>),
    Compact {
        request: ChangeId,
        revision: Option<u64>,
        focus: Option<grida_agent_master::compaction::SummaryFocus>,
    },
    RecoverCompaction(RecoveryRequest),
    Resume(ClaimRequest),
    ResumeSponsored(sponsorship::SponsoredWake),
    ResumeAnswered(JournalPosition),
    RecoverStopped(RecoveryRequest),
}

enum WorkerClaim {
    Select(ClaimRequest),
    Recover(RecoveryRequest),
}

struct LaunchTicket {
    admission: oneshot::Receiver<Result<Option<DurableSubmission>>>,
    updates: broadcast::Receiver<TurnUpdate>,
    completion: oneshot::Receiver<Result<RunResult>>,
}

async fn prompt_acceptance(
    admission: oneshot::Receiver<Result<Option<DurableSubmission>>>,
) -> Result<DurableSubmission> {
    admission
        .await
        .map_err(|_| problem(ErrorKind::Uncertain, "admission_worker_interrupted"))??
        .ok_or_else(|| problem(ErrorKind::Uncertain, "prompt_acceptance_missing"))
}

struct Admitted {
    opened: agent_kit_runtime::OpenedTurn,
    work: TurnWork,
    acceptance: Option<DurableSubmission>,
}

enum TurnWork {
    Conversation {
        master: Box<Master>,
        input: Vec<Message>,
        command: Option<Arc<crate::command::CommandSupervisor>>,
        activity_parent: Option<activity_order::Parent>,
    },
    Compaction(Box<compaction::CompactionPlan>),
}

struct PreparedInput {
    chat_tools: Option<chats::Offer>,
    shell_exploration: bool,
    image_view: crate::file_tools::ImageView,
    subscription_image_input: bool,
    image_tool_results: bool,
    lifecycle_hooks: Option<grida_agent_master::lifecycle_hooks::LifecycleHooks>,
    spending: Option<spending::Selection>,
    config: MasterConfig,
    effort: Option<EffortPolicy>,
    delegation: Option<grida_agent_master::delegation::Policy>,
    worker: bool,
    subagent: bool,
    operating_regime: OperatingRegime,
    messages: Vec<Message>,
    retained_files: Vec<crate::scratch::WorkingCopyReceipt>,
    context_limits: grida_agent_master::compaction::ContextLimits,
    automatic_compaction: bool,
    questions: bool,
    question_batches: bool,
    wait_tools: bool,
    allow_wakeups: bool,
    allow_library_selection: bool,
    library_references: bool,
    composer_references: Vec<library::Reference>,
    permission_capture: Option<crate::permissions::PermissionCapture>,
    host_tools: Vec<Arc<host_tools::HostTools>>,
    desktop_context: bool,
    workbench_tools: bool,
    desktop_tool_sources: Option<discovery::Sources>,
    image_generation: Option<image_generation::Prepared>,
    guidance: Option<Message>,
    project_instructions: Option<String>,
    skill_input: Option<live::SkillInput>,
    skills: Option<crate::skills::SkillListing>,
    goal: Option<goals::GoalInput>,
    completion_checks: Option<CompletionChecks>,
    completion_authorized: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct PendingInteractions {
    #[serde(flatten)]
    pub questions: QuestionsV2,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub approvals: Vec<PendingApproval>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) library_selections: Vec<library::PendingSelection>,
}

#[derive(Default)]
pub(crate) struct SubmissionContext {
    pub web_search: bool,
    pub initial_title: Option<String>,
    pub selection_revision: Option<u64>,
    pub allow_wakeups: bool,
    pub allow_library_selection: bool,
    pub library_references: bool,
    pub editor_endpoint: Option<BindingId>,
    pub editor_presentation: bool,
    pub editor_browser_tools: bool,
    pub editor_svg_target: Option<BindingId>,
    pub editor_tool_context_id: Option<BindingId>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "disposition", content = "outcome", rename_all = "snake_case")]
pub enum RunResult {
    Settled(TurnOutcome),
    Suspended,
    InputRequired(PendingInteractions),
}

#[derive(Serialize, Deserialize)]
struct SessionConfiguration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    creation: Option<chats::Creation>,
    /// A child or side chat inherits the choice made when it was opened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    inherited_route: Option<execution_routes::Selection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    extension_id: Option<String>,
    cwd: PathBuf,
    execution: Fingerprint,
    /// Credential-owner provenance at creation; accepted work captures its own authority.
    owner: Fingerprint,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    subagent: Option<grida_agent_master::subagents::Profile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    worker: Option<delegation::Worker>,
    /// Present on a temporary side chat (see `side_chats`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    side: Option<side_chats::SideSession>,
}

impl SessionConfiguration {
    fn ordinary(cwd: PathBuf, execution: &Execution, extension_id: Option<String>) -> Result<Self> {
        if extension_id
            .as_deref()
            .is_some_and(|id| crate::builtin_extensions::system_instructions(id).is_none())
        {
            return Err(problem(
                ErrorKind::InvalidInput,
                "extension_system_instructions_unknown",
            ));
        }
        Ok(Self {
            inherited_route: None,
            creation: None,
            extension_id,
            cwd,
            execution: execution.configuration,
            owner: execution.owner,
            subagent: None,
            worker: None,
            side: None,
        })
    }
}

/// The selected model and explicit output allowance for the scoped GG host.
pub struct GgOptions {
    pub model: ModelId,
    pub max_output_tokens: u64,
}

impl GgOptions {
    fn validate(&self) -> Result<()> {
        if !(1..=65_536).contains(&self.max_output_tokens) {
            return Err(problem(
                ErrorKind::InvalidInput,
                "invalid_output_token_limit",
            ));
        }
        Ok(())
    }
}

impl Host {
    pub fn open(state_dir: &Path, provider: Option<ProviderOptions>) -> Result<Self> {
        Self::open_with(
            state_dir,
            provider.map(|options| {
                |retained_inputs| Execution::new(state_dir, options, None, retained_inputs)
            }),
        )
    }

    pub fn open_supervised(
        state_dir: &Path,
        provider: ProviderOptions,
        supervisor: crate::SupervisedProvider,
    ) -> Result<Self> {
        Self::open_with(
            state_dir,
            Some(|retained_inputs| {
                Execution::new(state_dir, provider, Some(supervisor), retained_inputs)
            }),
        )
    }

    // GRIDA-SEC-006 — the Desktop supervisor owns the scoped bearer.
    pub fn open_supervised_gateway(
        state_dir: &Path,
        options: GgOptions,
        endpoint: &str,
        scope: &str,
        supervisor: crate::SupervisedProvider,
    ) -> Result<Self> {
        options.validate()?;
        let connection = Arc::new(crate::gg::SupervisedGg::new(endpoint, scope, supervisor)?);
        Self::open_with(
            state_dir,
            Some(|retained_inputs| {
                Execution::new_gg(
                    options,
                    connection.scope,
                    connection.binding.clone(),
                    connection.clone(),
                    Credential::SupervisedGg(connection),
                    retained_inputs,
                )
            }),
        )
    }

    // GRIDA-SEC-008 — OAuth is owned by the attached Desktop supervisor.
    pub fn open_supervised_chatgpt(
        state_dir: &Path,
        endpoint: &str,
        model: ModelId,
        scope: &str,
        supervisor: crate::SupervisedProvider,
    ) -> Result<Self> {
        let connection = Arc::new(crate::chatgpt_subscription::SupervisedChatGpt::new(
            endpoint, &model, scope, supervisor,
        )?);
        Self::open_with(
            state_dir,
            Some(|images| Execution::new_chatgpt(model, connection, images)),
        )
    }

    // GRIDA-SEC-006 / GRIDA-GG: provider — bind execution to the admitted scope.
    /// Embed a host with a current, invocation-owned grant and its approved
    /// transport. The transport receives no account credentials.
    pub fn open_gg(
        state_dir: &Path,
        options: GgOptions,
        connection: Arc<GgConnection>,
        transport: Arc<dyn StreamingTransport>,
    ) -> Result<Self> {
        connection.validate()?;
        options.validate()?;
        let mut host = Self::open_with(
            state_dir,
            Some(|retained_inputs| {
                Execution::new_gg(
                    options,
                    connection.scope_fingerprint(),
                    connection.binding().clone(),
                    transport,
                    Credential::Gg(connection.clone()),
                    retained_inputs,
                )
            }),
        )?;
        host.gg_connection = Some(connection);
        Ok(host)
    }

    fn open_with(
        state_dir: &Path,
        execution: Option<
            impl FnOnce(Option<Arc<retained_inputs::RetainedInputs>>) -> Result<Execution>,
        >,
    ) -> Result<Self> {
        let database = state_dir.join(DATABASE_FILE);
        if execution.is_some() {
            prepare_state_dir(state_dir)?;
        } else if !database.is_file() {
            return Err(problem(ErrorKind::Unavailable, "agent_state_unavailable"));
        }
        let store = Arc::new(open_store(&database)?);
        let configuration = execution
            .as_ref()
            .map(|_| Configuration::open_global())
            .transpose()?
            .map(Arc::new);
        let execution = execution
            .map(|open| {
                let retained_inputs = cfg!(any(target_os = "macos", target_os = "linux"))
                    .then(|| retained_inputs::RetainedInputs::open(state_dir).map(Arc::new))
                    .transpose()?;
                let mut execution = open(retained_inputs.clone())?;
                execution.retained_inputs = retained_inputs;
                Ok::<_, agent_kit_core::Error>(Arc::new(execution))
            })
            .transpose()?;
        let state_dir = state_dir
            .canonicalize()
            .map_err(|_| problem(ErrorKind::Unavailable, "state_directory_unavailable"))?;
        let live_updates = broadcast::channel(UPDATE_CAPACITY).0;
        Ok(Self {
            activity_order: Arc::new(activity_order::State::new(
                Some(state_dir.clone()),
                store.clone(),
            )),
            spending: Arc::new(spending::Store::new(&state_dir, store.clone())),
            store,
            state_dir: Some(state_dir.into()),
            chats: Default::default(),
            execution,
            routes: Default::default(),
            selected_route: None,
            route_id: None,
            gg_connection: None,
            configuration,
            permissions: None,
            host_tools: None,
            editor_surfaces: Default::default(),
            library_reader: Default::default(),
            desktop_image_generation: None,
            active_image_generation: None,
            subagents_enabled: false,
            chat_titles: false,
            sponsorship_enabled: true,
            goal_sponsorship_enabled: true,
            effort: EffortPreset::Standard,
            operating_regime: OperatingRegime::default(),
            require_completion_text: false,
            run_deadline: None,
            inference_only: false,
            #[cfg(unix)]
            guidance_root: None,
            #[cfg(unix)]
            instruction_directory: PathBuf::new(),
            configuration_admission: Arc::default(),
            delegation_controls: Arc::default(),
            controls: Arc::new(Semaphore::new(MAX_OWNED_CONTROLS)),
            work: Arc::default(),
            wake_lock: Arc::default(),
            workers: Arc::default(),
            predictions: Arc::default(),
            title_observation: Arc::default(),
            title_workers: Arc::default(),
            changed: Arc::default(),
            processes: Arc::new(crate::processes::ProcessSessions::with_live(
                live_updates.clone(),
            )),
            live_updates,
            subagent_activity: Arc::default(),
        })
    }

    pub(crate) fn observe_live(&self) -> broadcast::Receiver<live::LiveUpdate> {
        self.live_updates.subscribe()
    }

    pub(crate) fn process_sessions(&self) -> Arc<crate::processes::ProcessSessions> {
        self.processes.clone()
    }

    /// The chat's long-running processes: running ones first, then ended
    /// ones the model has not read yet.
    pub fn processes(&self, session: &SessionId) -> Vec<crate::processes::ProcessEntry> {
        self.processes.list(session)
    }

    /// Stop the chat's named processes, or all of them, waiting a bounded
    /// time for each to end. Returns those that ended.
    pub async fn stop_processes(&self, session: &SessionId, ids: Option<&[u64]>) -> Vec<u64> {
        self.processes
            .stop(session, ids, std::time::Instant::now() + PROCESS_STOP_WAIT)
            .await
    }

    /// Select the allowed regime for new work without widening retained work.
    pub fn with_operating_regime(mut self, regime: OperatingRegime) -> Self {
        self.operating_regime = regime;
        self
    }

    pub(crate) fn supports_editor_tools(&self) -> bool {
        self.operating_regime.is_act()
            && self
                .host_tools
                .as_ref()
                .is_none_or(|tools| !tools.has_local_surface())
    }

    pub async fn new_session(&self, cwd: PathBuf) -> Result<SessionId> {
        self.new_session_with_extension_system_instructions(cwd, None)
            .await
    }

    pub(crate) async fn new_session_with_extension_system_instructions(
        &self,
        cwd: PathBuf,
        extension_id: Option<String>,
    ) -> Result<SessionId> {
        if self.work.lock().await.closed {
            return Err(problem(ErrorKind::Unavailable, "host_shutting_down"));
        }
        let execution = self.execution()?;
        let configuration =
            SessionConfiguration::ordinary(canonical_workspace(&cwd)?, execution, extension_id)?;
        let session = SessionId::new(uuid())?;
        self.store
            .create(CreateSession {
                id: session.clone(),
                request: change_id()?,
                configuration: encode(SESSION_SCHEMA, SESSION_VERSION, &configuration)?,
            })
            .await?;
        Ok(session)
    }

    pub(crate) async fn validate_session_workspace(
        &self,
        id: SessionId,
        cwd: PathBuf,
    ) -> Result<()> {
        let session = self.store.inspect(id.clone()).await?;
        let configuration = session_configuration(&session)?;
        if configuration.subagent.is_some() {
            return Err(problem(ErrorKind::Unavailable, "session_missing"));
        }
        if configuration.cwd != canonical_workspace(&cwd)? {
            return Err(problem(ErrorKind::Conflict, "session_workspace_mismatch"));
        }
        Ok(())
    }

    pub(crate) async fn open_history_replay(
        &self,
        id: SessionId,
        cwd: PathBuf,
    ) -> Result<agent_kit_store_sqlite::history::HistoryReplay> {
        self.validate_session_workspace(id.clone(), cwd).await?;
        let start = self.transcript_seed_start(&id).await?;
        self.store
            .open_history_replay(id, grida_agent_master::questions::transcript, start)
            .await
    }

    pub async fn inspect(&self, id: SessionId) -> Result<SessionView> {
        self.store.inspect(id).await
    }

    fn supervised_gateway(&self) -> Option<&Arc<crate::gg::SupervisedGg>> {
        let Credential::SupervisedGg(gateway) = &self.execution.as_ref()?.authorization.credential
        else {
            return None;
        };
        Some(gateway)
    }

    pub(crate) fn supports_gateway_billing_status(&self) -> bool {
        self.supervised_gateway().is_some()
            && self
                .execution
                .as_ref()
                .is_some_and(|execution| execution.gateway_billing)
    }

    pub(crate) async fn gateway_billing_request_id(
        &self,
        session: SessionId,
        turn: TurnId,
        operation: OperationId,
        attempt: agent_kit_core::AttemptId,
        child: Option<GatewayChildBillingRef>,
    ) -> Option<String> {
        if !self.supports_gateway_billing_status() {
            return None;
        }
        let gateway = self.supervised_gateway()?.clone();
        gateway.validate().ok()?;
        if let Some(child) = child {
            self.require_gateway_billing_parent(&session).await.ok()?;
            let child_view = self.store.inspect(child.child_id.clone()).await.ok()?;
            self.check_execution(&child_view).await.ok()?;
            subagents::child_profile(&session, &child_view.configuration)
                .ok()?
                .require_authority(&gateway.binding.authority)
                .ok()?;
            return self
                .store
                .inspect_turn_link_with(session, turn, child.into(), move |state| {
                    Ok(gateway
                        .retained_attempt_request_id(state, &operation, &attempt)
                        .flatten())
                })
                .await
                .ok()
                .flatten()
                .flatten();
        }
        let parent_gateway = gateway.clone();
        let parent_operation = operation.clone();
        let parent_attempt = attempt.clone();
        let (parent, review_operations) = self
            .store
            .inspect_turn_with(session.clone(), turn.clone(), move |state| {
                Ok((
                    parent_gateway.retained_attempt_request_id(
                        state,
                        &parent_operation,
                        &parent_attempt,
                    ),
                    if parent_gateway.owns_retained_turn(state) {
                        sponsorship::retained_review_operations(state).unwrap_or_default()
                    } else {
                        vec![]
                    },
                ))
            })
            .await
            .ok()?;
        let review = match self
            .store
            .inspect_operation_claim_with(session, turn, review_operations, move |state| {
                Ok(gateway.retained_attempt_request_id(state, &operation, &attempt))
            })
            .await
        {
            Ok(review) => review.flatten(),
            Err(error) if error.code == "operation_claim_ambiguous" => return None,
            Err(_) => None,
        };
        match (parent, review) {
            (Some(id), None) | (None, Some(id)) => id,
            _ => None,
        }
    }

    pub(crate) async fn settled_summary(
        &self,
        session: SessionId,
        turn: TurnId,
        include_artifacts: bool,
        include_gateway_billing: bool,
        include_child_billing: bool,
        child_billing_after: Option<GatewayChildBillingRef>,
    ) -> Result<(
        TurnOutcome,
        Option<CropArtifacts>,
        Option<&'static str>,
        Option<crate::gg::GatewayTurnBilling>,
    )> {
        let host = if include_gateway_billing && self.has_routes() {
            self.for_turn(&session, &turn).await.ok()
        } else {
            Some(self.clone())
        };
        let gateway = host
            .as_ref()
            .and_then(Self::supervised_gateway)
            .filter(|owner| include_gateway_billing && owner.validate().is_ok())
            .cloned();
        let parent_gateway = gateway.clone();
        let (outcome, artifacts, image_generation, direct) = self
            .store
            .inspect_turn_with(session.clone(), turn.clone(), move |state| {
                let outcome = state
                    .outcome()
                    .cloned()
                    .ok_or_else(|| problem(ErrorKind::Unavailable, "turn_summary_unavailable"))?;
                Ok((
                    outcome,
                    include_artifacts.then(|| image_tools::artifacts(state)),
                    image_generation::summary_note(state),
                    parent_gateway
                        .as_ref()
                        .and_then(|owner| owner.retained_billing(state))
                        .map(|direct| {
                            (
                                direct,
                                sponsorship::retained_review_operations(state).unwrap_or_default(),
                            )
                        }),
                ))
            })
            .await?;
        let children = match gateway.as_ref().filter(|_| include_child_billing) {
            Some(gateway) => {
                let after = child_billing_after.is_some();
                let page = host
                    .as_ref()
                    .expect("gateway resolved")
                    .gateway_child_billing(
                        session.clone(),
                        turn.clone(),
                        child_billing_after,
                        gateway.clone(),
                    )
                    .await;
                GatewayChildBillingPage::with_read_coverage(page, after)?
            }
            None => None,
        };
        let billing = if let (Some(gateway), Some((direct, review_operations))) = (gateway, direct)
        {
            let review = self
                .store
                .inspect_operation_claim_with(session, turn, review_operations, move |state| {
                    Ok(gateway.retained_billing(state))
                })
                .await
                .ok()
                .flatten()
                .flatten();
            Some(crate::gg::GatewayTurnBilling::new(direct, review).with_children(children))
        } else {
            children.map(|children| {
                crate::gg::GatewayTurnBilling::new(Default::default(), None)
                    .with_children(Some(children))
            })
        };
        Ok((outcome, artifacts, image_generation, billing))
    }

    async fn require_gateway_billing_parent(&self, session: &SessionId) -> Result<()> {
        let view = self.store.inspect(session.clone()).await?;
        // A resolved historical turn has already proved its captured authority.
        // Concurrent inputs in the same chat can belong to another provider.
        if !self.has_routes() || self.selected_route.is_none() {
            self.check_execution(&view).await?;
        }
        if session_configuration(&view)?.subagent.is_some() {
            return Err(problem(
                ErrorKind::Unavailable,
                "gateway_child_billing_unavailable",
            ));
        }
        Ok(())
    }

    async fn gateway_child_billing(
        &self,
        session: SessionId,
        turn: TurnId,
        after: Option<GatewayChildBillingRef>,
        gateway: Arc<crate::gg::SupervisedGg>,
    ) -> Result<Option<GatewayChildBillingPage>> {
        if let Err(error) = self.require_gateway_billing_parent(&session).await {
            return match error.code.as_str() {
                "session_execution_configuration_changed"
                | "session_active_route_changed"
                | "session_queued_route_changed"
                | "session_goal_route_changed"
                | "session_delegated_route_changed"
                | "gateway_child_billing_unavailable" => Ok(None),
                _ => Err(error),
            };
        }
        let parent = session.clone();
        let authority = gateway.binding.authority.clone();
        let page = self
            .store
            .turn_links(session, turn, after.map(Into::into), move |state| {
                Ok(gateway.retained_billing(state))
            })
            .await?;
        let mut coverage_incomplete = false;
        let mut assignments = Vec::new();
        let mut owned_page = true;
        for entry in page.entries {
            let profile = subagents::child_profile(&parent, &entry.configuration).ok();
            let Some(profile) =
                profile.filter(|profile| profile.require_authority(&authority).is_ok())
            else {
                coverage_incomplete = true;
                owned_page = false;
                continue;
            };
            assignments.push(GatewayChildBilling {
                child_id: entry.cursor.session,
                input_id: entry.cursor.input,
                name: profile.name().to_owned(),
                disposition: entry.disposition,
                billing: entry.turn.and_then(|(_, billing)| billing),
            });
        }
        Ok(Some(GatewayChildBillingPage {
            assignments,
            next_after: page.next_after.filter(|_| owned_page).map(Into::into),
            coverage_incomplete,
        }))
    }

    pub(crate) async fn headless_gateway_billing(
        &self,
        session: SessionId,
        turn: TurnId,
    ) -> Option<crate::gg::GatewayBillingProjection> {
        let gateway = self.gg_connection.clone()?;
        self.store
            .inspect_turn_with(session, turn, move |state| {
                Ok(state
                    .outcome()
                    .and_then(|_| gateway.retained_billing(state)))
            })
            .await
            .ok()
            .flatten()
    }

    pub(crate) async fn read_crop_artifact(
        &self,
        session: SessionId,
        turn: TurnId,
        id: OperationId,
    ) -> Result<Vec<u8>> {
        let unavailable = || problem(ErrorKind::Unavailable, "artifact_unavailable");
        let proof = self
            .store
            .inspect_turn_with(session.clone(), turn, move |state| {
                image_tools::artifact_proof(state, &id).ok_or_else(unavailable)
            })
            .await
            .map_err(|_| unavailable())?;
        let state_dir = self.state_dir.clone().ok_or_else(unavailable)?;
        let images = self
            .execution
            .as_ref()
            .and_then(|execution| execution.retained_inputs.clone());
        tokio::task::spawn_blocking(move || {
            let images = match images {
                Some(images) => images,
                None => Arc::new(retained_inputs::RetainedInputs::open(&state_dir)?),
            };
            images.read_working(session, &proof)
        })
        .await
        .map_err(|_| unavailable())?
        .map_err(|_| unavailable())
    }

    pub async fn start_prompt(&self, request: PromptRequest) -> Result<AcceptedRun> {
        self.start_prompt_with_initial_title(request, None).await
    }

    /// Start a direct prompt with an optional first-submission catalog label.
    pub async fn start_prompt_with_initial_title(
        &self,
        request: PromptRequest,
        initial_title: Option<String>,
    ) -> Result<AcceptedRun> {
        self.start_accepted_prompt(request, initial_title, PromptAdmission::Immediate)
            .await
    }

    /// Start a one-shot prompt, awaiting any preceding maintenance before returning
    /// the foreground turn's receipt.
    pub(crate) async fn start_headless_prompt(
        &self,
        request: PromptRequest,
        initial_title: Option<String>,
    ) -> Result<AcceptedRun> {
        self.start_accepted_prompt(request, initial_title, PromptAdmission::Headless)
            .await
    }

    async fn start_accepted_prompt(
        &self,
        request: PromptRequest,
        initial_title: Option<String>,
        mode: PromptAdmission,
    ) -> Result<AcceptedRun> {
        let host = self
            .clone()
            .for_fresh_image(&request, false, mode != PromptAdmission::Headless)
            .await;
        let policy = host.submission_policy(&request, false)?;
        let mut ticket = host
            .register_prompt(request, mode, policy, initial_title)
            .await?;
        let mut acceptance = prompt_acceptance(ticket.admission).await?;
        if mode == PromptAdmission::Headless && acceptance.disposition == InputDisposition::Queued {
            // This run owns the handoff. Await the maintenance worker so the next
            // ticket describes the original input's execution and completion.
            match ticket
                .completion
                .await
                .map_err(|_| problem(ErrorKind::Uncertain, "run_worker_disconnected"))??
            {
                RunResult::Settled(_) => {}
                _ => {
                    return Err(problem(
                        ErrorKind::Unavailable,
                        "run_compaction_interrupted",
                    ));
                }
            }
            let session = acceptance.session.clone();
            let queued = Acceptance {
                session: session.clone(),
                input: acceptance.input,
                position: acceptance.position,
            };
            let mut work = self.settled_work(&session).await?;
            ticket = self.register(
                &mut work,
                session,
                TurnId::new(uuid())?,
                Launch::Queued(Some(queued), None),
            )?;
            drop(work);
            acceptance = prompt_acceptance(ticket.admission).await?;
        }

        let InputDisposition::Claimed { turn } = acceptance.disposition else {
            return Err(problem(ErrorKind::Uncertain, "prompt_claim_missing"));
        };
        Ok(AcceptedRun {
            session: acceptance.session,
            turn,
            input: acceptance.input,
            position: acceptance.position,
            updates: ticket.updates,
            completion: ticket.completion,
        })
    }

    async fn register_prompt(
        &self,
        request: PromptRequest,
        mode: PromptAdmission,
        policy: SubmissionPolicy,
        initial_title: Option<String>,
    ) -> Result<LaunchTicket> {
        self.execution()?;
        let PromptRequest {
            id, session, parts, ..
        } = request;
        validate_prompt_parts(&parts)?;
        let launch = if mode != PromptAdmission::Immediate && compaction::plain_text(&parts) {
            Launch::Identified {
                headless: mode == PromptAdmission::Headless,
                id,
                parts,
                policy,
                initial_title,
            }
        } else {
            Launch::Prompt {
                id,
                parts,
                policy,
                publish_text: mode == PromptAdmission::Identified,
                initial_title,
            }
        };
        let mut work = self.settled_work(&session).await?;
        self.register(&mut work, session, TurnId::new(uuid())?, launch)
    }

    /// The work table, once a session's settled turn has released its worker.
    /// A turn is recorded as settled before its worker finishes, so a request,
    /// compaction, revision or deletion sent right after the answer could
    /// otherwise find the session still running. Each caller still refuses a
    /// session whose turn has not settled.
    async fn settled_work(&self, session: &SessionId) -> Result<MutexGuard<'_, Work>> {
        let deadline = tokio::time::Instant::now() + SETTLING_WORKER_WAIT;
        loop {
            let released = self.changed.notified();
            tokio::pin!(released);
            released.as_mut().enable();
            let work = self.work.lock().await;
            if !work.active.contains_key(session) {
                return Ok(work);
            }
            drop(work);
            if self.store.inspect(session.clone()).await?.current.is_some()
                || tokio::time::timeout_at(deadline, released).await.is_err()
            {
                return Ok(self.work.lock().await);
            }
        }
    }

    fn register(
        &self,
        work: &mut Work,
        session: SessionId,
        turn: TurnId,
        launch: Launch,
    ) -> Result<LaunchTicket> {
        if work.closed {
            return Err(problem(ErrorKind::Unavailable, "host_shutting_down"));
        }
        if work.retiring.contains(&session) && !matches!(&launch, Launch::RecoverStopped(_)) {
            return Err(problem(ErrorKind::Conflict, "session_deletion_in_progress"));
        }
        if work.active.len() >= MAX_ACTIVE_RUNS {
            return Err(problem(ErrorKind::LimitExceeded, "active_run_limit"));
        }
        if work.active.contains_key(&session) {
            return Err(problem(ErrorKind::Conflict, "session_prompt_in_progress"));
        }
        let (admission_tx, admission) = oneshot::channel();
        let (updates_tx, updates) = broadcast::channel(UPDATE_CAPACITY);
        let (completion_tx, completion) = oneshot::channel();
        let host = self.clone();
        let worker_session = session.clone();
        let worker_turn = turn.clone();
        let queue_dispatch = work.track_queue_dispatch(&session);
        // Pin the worker before wrapping its lifetime so launch does not copy
        // the long-lived future through the request thread's stack.
        let task = Box::pin(async move {
            let _queue_dispatch = queue_dispatch;
            // The worker checks the same lock used for registration before
            // any durable claim, even when its requesting client disappears.
            let answered = match &launch {
                Launch::ResumeAnswered(position) => Some((&worker_turn, *position)),
                _ => None,
            };
            let sponsored = match &launch {
                Launch::ResumeSponsored(wake) => Some(wake.clone()),
                _ => None,
            };
            let explicit_resume = matches!(
                &launch,
                Launch::Resume(ClaimRequest {
                    selection: TurnSelection::ResumePaused { .. },
                    ..
                })
            );
            let live = match &launch {
                Launch::Prompt { publish_text, .. } => *publish_text,
                Launch::Identified { headless: true, .. } => false,
                _ => true,
            }
            .then(|| host.live_updates.clone());
            let identified = matches!(&launch, Launch::Identified { .. });
            let headless = matches!(&launch, Launch::Identified { headless: true, .. });
            let queue_recovery = match &launch {
                Launch::Queued(_, revision) => *revision,
                _ => None,
            };
            let queue_admission = identified || matches!(&launch, Launch::Queued(..));
            let (host, result) = match host
                .for_launch(&worker_session, &worker_turn, &launch)
                .await
            {
                Ok((routed, route_basis)) => {
                    let result = routed
                        .admit(&worker_session, &worker_turn, launch, route_basis)
                        .await;
                    (routed, result)
                }
                Err(error) => (host, Err(error)),
            };
            let admitted = match result {
                Ok(Some(run)) => run,
                Ok(None) => {
                    host.finish_work(&worker_session, false, answered, sponsored.as_ref())
                        .await;
                    let _ = admission_tx.send(Ok(None));
                    host.wake_ready().await;
                    if identified {
                        host.kick_queue(worker_session).await;
                    }
                    return;
                }
                Err(error) => {
                    let queue_waiting = error.code == "session_queue_waiting";
                    let basis_changed = matches!(
                        error.code.as_str(),
                        "stale_session_revision" | "suspension_mismatch"
                    );
                    let retry_queue = queue_recovery.is_none()
                        && (queue_waiting
                            || (queue_admission
                                && (basis_changed || error.code == "history_basis_changed")));
                    host.finish_work(
                        &worker_session,
                        error.kind == ErrorKind::Uncertain,
                        answered.filter(|_| !basis_changed),
                        sponsored.as_ref().filter(|_| !basis_changed),
                    )
                    .await;
                    let _ = admission_tx.send(Err(error));
                    host.wake_ready().await;
                    if retry_queue {
                        host.kick_queue(worker_session).await;
                    }
                    return;
                }
            };
            let worker_turn = admitted.opened.turn.view().state.binding().turn.clone();
            let _ = admission_tx.send(Ok(admitted.acceptance));
            if explicit_resume {
                host.wake_ready().await;
            }
            let mut completion_tx = Some(completion_tx);
            let conversation = matches!(&admitted.work, TurnWork::Conversation { .. });
            let automatic_compaction = matches!(&admitted.work, TurnWork::Compaction(_))
                && compaction::is_automatic_turn(&worker_turn);
            let mut result = match admitted.work {
                TurnWork::Conversation {
                    master,
                    input,
                    command,
                    activity_parent,
                } => {
                    let result = drive(
                        host.store.clone(),
                        *master,
                        admitted.opened,
                        input,
                        updates_tx,
                        live,
                        host.subagent_activity.clone(),
                        host.activity_order.clone(),
                        activity_parent,
                    )
                    .await;
                    if let Some(command) = command {
                        match permissions::finish_commands(command, &mut completion_tx).await {
                            Ok(()) => result,
                            Err(error) => {
                                // Leave queued inputs retained without automatically
                                // admitting more work after uncertain native cleanup.
                                let mut work = host.work.lock().await;
                                work.release_timer(&worker_session, &worker_turn);
                                work.ready.retain(|work| work.session() != &worker_session);
                                Err(error)
                            }
                        }
                    } else {
                        result
                    }
                }
                TurnWork::Compaction(plan) => {
                    let binding = admitted.opened.turn.view().state.binding().clone();
                    let result = host.drive_compaction(admitted.opened, *plan).await;
                    if result.is_err() {
                        live::publish_compaction(
                            &host.live_updates,
                            &binding,
                            live::CompactionItem::standalone(
                                &binding.turn,
                                grida_agent_master::compaction::CompactionActivityStatus::Failed,
                            ),
                        );
                    }
                    result
                }
            };
            let settled = matches!(&result, Ok(RunResult::Settled(_)));
            if conversation
                && settled
                && let Err(error) = host
                    .publish_conversation_context(&worker_session, &worker_turn)
                    .await
            {
                // A subsequent admission will finish the same durable handoff.
                eprintln!(
                    "[agent] settled context publication deferred ({})",
                    error.code
                );
            }
            if settled || result.is_err() {
                if let Err(error) = host
                    .finish_worker_resources(&worker_session, &mut completion_tx)
                    .await
                {
                    result = Err(error);
                }
                // A terminal parent cannot silently leave owned workers running.
                if host
                    .stop_workers_after_turn(&worker_session, &worker_turn)
                    .await
                    .is_err()
                {
                    host.work.lock().await.missed_stops = true;
                }
                host.release_timer(&worker_session, &worker_turn).await;
            }
            let suspended = matches!(
                &result,
                Ok(RunResult::Suspended | RunResult::InputRequired(_))
            );
            host.finish_work(
                &worker_session,
                result.is_err(),
                settled.then_some((&worker_turn, JournalPosition(u64::MAX))),
                sponsored.as_ref(),
            )
            .await;
            if let Ok(outcome) = &result {
                live::publish_lifecycle(
                    &host.live_updates,
                    &worker_session,
                    &worker_turn,
                    outcome,
                    automatic_compaction,
                );
            }
            if let Some(completion_tx) = completion_tx {
                let _ = completion_tx.send(result);
            }
            host.wake_ready().await;
            if settled && !(headless && automatic_compaction) {
                host.kick_queue(worker_session).await;
            } else if suspended {
                host.kick_stopped(worker_session, worker_turn).await;
            }
        });
        self.workers.fetch_add(1, Ordering::Relaxed);
        let lifetime = WorkerLifetime {
            workers: self.workers.clone(),
            changed: self.changed.clone(),
        };
        let handle = tokio::spawn(async move {
            // Release the worker's Host clone before acknowledging shutdown.
            let _lifetime = lifetime;
            task.await;
        });
        work.ready.retain(|waiting| {
            waiting.session() != &session
                || matches!(
                    waiting,
                    ReadyWork::Answered { .. } | ReadyWork::Sponsored(_) | ReadyWork::Stop(..)
                )
        });
        work.active.insert(
            session,
            Active {
                turn,
                admitted: false,
                #[cfg(any(target_os = "macos", target_os = "linux"))]
                authored_image_turn: None,
                queued_steer: None,
                handle: handle.abort_handle(),
                pending_stop: None,
                missed_stop: false,
            },
        );
        Ok(LaunchTicket {
            admission,
            updates,
            completion,
        })
    }

    async fn admit(
        &self,
        session: &SessionId,
        turn: &TurnId,
        launch: Launch,
        route_basis: Option<SessionRevision>,
    ) -> Result<Option<Admitted>> {
        if self.work.lock().await.closed {
            return Err(problem(ErrorKind::Unavailable, "host_shutting_down"));
        }
        // Sponsored and delegated admission verify the retained parent. A
        // stopped turn may acquire a lease solely to finalize cancellation.
        if !matches!(
            &launch,
            Launch::Sponsored(_) | Launch::Delegated(_) | Launch::RecoverStopped(_)
        ) {
            self.require_chat_admission(session).await?;
        }
        if matches!(
            &launch,
            Launch::Prompt { .. }
                | Launch::Direct { .. }
                | Launch::Identified { .. }
                | Launch::Queued(..)
                | Launch::Compact { .. }
        ) {
            self.restore_compaction_context(session).await?;
        }
        let mut identified_history = None;
        let launch = match launch {
            Launch::Sponsored(request) => return self.admit_sponsored(*request).await,
            Launch::Delegated(request) => return self.admit_delegated(*request).await,
            Launch::Identified {
                id,
                parts,
                policy,
                initial_title,
                ..
            } => {
                let _admission = self.configuration_admission.lock().await;
                self.require_chat_admission(session).await?;
                let view = self.store.inspect(session.clone()).await?;
                self.check_execution(&view).await?;
                require_idle(&view)?;
                if !view.queued.is_empty() {
                    return Err(problem(ErrorKind::Conflict, "session_queue_waiting"));
                }
                let title = self.title_candidate(&view, &parts, initial_title)?;
                let input = self.capture_input(&view, id, parts, policy).await?;
                let side = session_configuration(&view)?.side.is_some();
                match self.provider_history(session.clone(), None, side).await {
                    Ok(history) => identified_history = Some(history),
                    // A bounded maintenance read can succeed even when the
                    // full foreground context cannot be projected yet.
                    Err(error)
                        if error.code == "history_projection_limit"
                            && self
                                .prepare_automatic_compaction(&view, &input)
                                .await?
                                .is_some() => {}
                    Err(error) => return Err(error),
                }
                let accepted = self
                    .accept_with_title(session.clone(), input, Some(view.revision), title)
                    .await?
                    .start_title();
                Launch::Queued(Some(accepted), None)
            }
            other => other,
        };
        if let Launch::Queued(direct, recovery) = &launch
            && let Some((maintenance, candidate)) = self
                .select_queued_compaction(
                    session,
                    turn,
                    direct.as_ref().map(|acceptance| &acceptance.input),
                    recovery.or(route_basis),
                )
                .await
        {
            let mut admitted = self
                .admit_automatic_compaction(session, &maintenance, candidate)
                .await?;
            if let Some(admitted) = &mut admitted {
                admitted.acceptance = direct.clone().map(|accepted| {
                    DurableSubmission::accepted(accepted, InputDisposition::Queued)
                });
            }
            return Ok(admitted);
        }
        let maintenance_claim = match &launch {
            Launch::Compact {
                request,
                revision,
                focus,
            } => {
                return self
                    .admit_compaction(session, turn, request.clone(), *revision, focus.as_ref())
                    .await;
            }
            Launch::Resume(request) => Some(WorkerClaim::Select(request.clone())),
            Launch::RecoverStopped(request) | Launch::RecoverCompaction(request) => {
                Some(WorkerClaim::Recover(request.clone()))
            }
            _ => None,
        };
        if let Some(claim) = maintenance_claim
            && let Some(plan) = self.compaction_plan(session.clone(), turn.clone()).await?
        {
            return self
                .admit_retained_compaction(session, turn, claim, plan)
                .await;
        }
        let execution = self.execution()?;
        let configuration_admission = if matches!(
            &launch,
            Launch::Prompt { .. } | Launch::Queued(..) | Launch::Direct { .. }
        ) {
            Some(self.configuration_admission.lock().await)
        } else {
            None
        };
        if !matches!(&launch, Launch::RecoverStopped(_)) {
            self.require_chat_admission(session).await?;
        }
        let view = self.store.inspect(session.clone()).await?;
        if let Launch::Queued(_, Some(revision)) = &launch
            && revision != &view.revision
        {
            return Ok(None);
        }
        if route_basis.is_some_and(|basis| basis != view.revision) {
            return Err(problem(ErrorKind::Conflict, "stale_session_revision"));
        }
        // Only an already-cancelled retained turn may cross execution routes
        // for local finalization. Its recovery cannot dispatch new work.
        let cancellation_only = matches!(&launch, Launch::RecoverStopped(_))
            && view
                .current
                .as_ref()
                .is_some_and(|current| current.binding.turn == *turn && current.controls.cancelled);
        if !cancellation_only {
            self.check_execution(&view).await?;
        }
        let SessionConfiguration {
            cwd,
            subagent,
            side,
            ..
        } = session_configuration(&view)?;
        let side = side.is_some();
        let direct = matches!(&launch, Launch::Direct { .. });
        let (claim_request, input, mut acceptance, history) = match launch {
            Launch::Direct { input, revision } => {
                require_idle(&view)?;
                if view.revision != revision {
                    return Err(problem(ErrorKind::Conflict, "stale_session_revision"));
                }
                if !queue_actions::main_chat(&view)? {
                    return Err(problem(ErrorKind::Unavailable, "chat_scope_unavailable"));
                }
                self.require_unarchived_delivery(session).await?;
                let stored: StoredPrompt = decode_input(&input)?;
                self.selection_at_revision(
                    &view,
                    stored.selection.as_ref().map_or(0, |s| s.revision),
                )?;
                let history = self.provider_history(session.clone(), None, false).await?;
                let claim = new_claim(
                    session.clone(),
                    turn.clone(),
                    revision,
                    vec![input.id.clone()],
                )?;
                (WorkerClaim::Select(claim), Some(input), None, history)
            }
            Launch::Prompt {
                id,
                parts,
                policy,
                initial_title,
                ..
            } => {
                require_idle(&view)?;
                if !view.queued.is_empty() {
                    return Err(problem(ErrorKind::Conflict, "session_queue_waiting"));
                }
                let history = self.provider_history(session.clone(), None, side).await?;
                let title = self.title_candidate(&view, &parts, initial_title)?;
                let input = self.capture_input(&view, id, parts, policy).await?;
                let acceptance = self
                    .accept_with_title(session.clone(), input.clone(), None, title)
                    .await?
                    .start_title();
                let view = self.store.inspect(session.clone()).await?;
                if view.queued.first().map(|head| &head.input.id) != Some(&input.id) {
                    return Err(problem(ErrorKind::Conflict, "session_queue_waiting"));
                }
                let claim = new_claim(
                    session.clone(),
                    turn.clone(),
                    view.revision,
                    vec![input.id.clone()],
                )?;
                (
                    WorkerClaim::Select(claim),
                    Some(input),
                    Some(acceptance),
                    history,
                )
            }
            Launch::Queued(direct, _) => {
                require_idle(&view)?;
                if let Some(accepted) = &direct
                    && view.queued.first().map(|head| &head.input.id) != Some(&accepted.input)
                {
                    return Err(problem(ErrorKind::Conflict, "session_queue_waiting"));
                }
                let next = match subagents::queued_work(&view) {
                    Some(next) => next.clone(),
                    None => {
                        let Some(next) = self.goal_continuation(&view).await? else {
                            return Ok(None);
                        };
                        next
                    }
                };
                let history = match identified_history {
                    Some(history)
                        if history.basis.as_ref()
                            == Some(&self.store.context_basis(session.clone(), None).await?) =>
                    {
                        history
                    }
                    _ => self.provider_history(session.clone(), None, side).await?,
                };
                let mut selected = Vec::new();
                if subagent.is_some() {
                    selected.extend(
                        view.queued
                            .iter()
                            .filter(|input| subagents::is_message(&input.input))
                            .map(|input| input.input.id.clone()),
                    );
                }
                selected.push(next.id.clone());
                let claim = new_claim(session.clone(), turn.clone(), view.revision, selected)?;
                (WorkerClaim::Select(claim), Some(next), direct, history)
            }
            resume @ (Launch::Resume(_)
            | Launch::ResumeAnswered(_)
            | Launch::ResumeSponsored(_)) => {
                let request = match resume {
                    Launch::Resume(request) => request,
                    Launch::ResumeAnswered(_) => {
                        let Some(request) = self.answered_claim(session, turn, &view).await? else {
                            return Ok(None);
                        };
                        request
                    }
                    Launch::ResumeSponsored(wake) => {
                        let Some(request) = wake.claim(&view)? else {
                            return Ok(None);
                        };
                        request
                    }
                    _ => unreachable!("resume launch selected"),
                };
                let inputs = self
                    .store
                    .turn_submissions(session.clone(), turn.clone())
                    .await?;
                let input = subagents::assignment_input(&inputs, subagent.is_some())?;
                #[derive(Deserialize)]
                struct CapturedSettings {
                    configuration: ConfigurationSnapshot,
                }
                if is_stored_input(&input.payload)
                    && decode_input::<CapturedSettings>(input)?
                        .configuration
                        .captured_retired_input_cap()
                    && self
                        .store
                        .inspect_turn_with(session.clone(), turn.clone(), |state| {
                            Ok(grida_agent_master::has_legacy_conversation_checkpoint(
                                state,
                            ))
                        })
                        .await?
                {
                    return Err(problem(
                        ErrorKind::Conflict,
                        "retired_input_cap_requires_restart",
                    ));
                }
                let history = self
                    .provider_history(session.clone(), Some(turn.clone()), side)
                    .await?;
                (
                    WorkerClaim::Select(request),
                    Some(input.clone()),
                    None,
                    history,
                )
            }
            Launch::RecoverStopped(request) => {
                let history = self
                    .provider_history(session.clone(), Some(turn.clone()), side)
                    .await?;
                (WorkerClaim::Recover(request), None, None, history)
            }
            Launch::Compact { .. } | Launch::RecoverCompaction(_) => {
                return Err(problem(ErrorKind::InvalidState, "compaction_plan_missing"));
            }
            Launch::Sponsored(_) | Launch::Delegated(_) | Launch::Identified { .. } => {
                unreachable!("launch handled before session lookup")
            }
        };
        let prepared = input
            .as_ref()
            .map(|input| {
                self.prepare_input(
                    execution,
                    session,
                    &cwd,
                    input,
                    subagent.as_ref(),
                    side,
                    InputAuthority::RequireCaptured,
                )
            })
            .transpose()?;
        if prepared
            .as_ref()
            .is_some_and(|input| input.subagent != subagent.is_some())
        {
            return Err(problem(
                ErrorKind::InvalidState,
                "subagent_assignment_mismatch",
            ));
        }
        if prepared.as_ref().is_some_and(|prepared| prepared.worker) {
            let input = input
                .as_ref()
                .ok_or_else(|| problem(ErrorKind::InvalidState, "worker_input_missing"))?;
            self.require_worker_origin(session, turn, input).await?;
            if !self.reconcile_worker_owner(input).await? {
                return Ok(None);
            }
        }
        let mut sponsored_permissions = None;
        if prepared.is_some()
            && let Some(profile) = &subagent
        {
            profile.require_authority(&execution.authority.inference.authority)?;
            if let Some(sponsor) = profile.sponsorship() {
                self.require_sponsored_origin(profile.parent(), &sponsor.parent_turn)
                    .await?;
            }
            if let Some((input, capture)) = input.as_ref().zip(
                prepared
                    .as_ref()
                    .and_then(|input| input.permission_capture.as_ref()),
            ) && !prepared.as_ref().is_some_and(|prepared| prepared.worker)
            {
                self.require_committed_primary_reviewer(profile, session, turn)
                    .await?;
                self.require_sponsored_primary_read(profile, &cwd, &input.id, capture)
                    .await?;
                sponsored_permissions =
                    Some(self.prepare_sponsored_primary_read(capture, session, turn)?);
            }
        }
        let claimed = match claim_request {
            WorkerClaim::Select(request) => {
                if !matches!(&request.selection, TurnSelection::New { .. })
                    && prepared.as_ref().is_some_and(|input| input.goal.is_some())
                {
                    goals::require_resumable(&view, turn)?;
                }
                let change = match (input.as_ref(), prepared.as_ref(), &request.selection) {
                    (Some(input), Some(prepared), TurnSelection::New { .. }) => prepared
                        .goal
                        .as_ref()
                        .map(|goal| {
                            goals::claim_update(
                                &view,
                                &input.id,
                                turn,
                                goal,
                                prepared.config.max_steps,
                                prepared.effort.as_ref(),
                            )
                        })
                        .transpose()?,
                    _ => None,
                };
                let reservation = if matches!(&request.selection, TurnSelection::New { .. }) {
                    subagent
                        .as_ref()
                        .map(|profile| profile.reserve(&view.driver_state))
                        .transpose()?
                } else {
                    None
                };
                match (change.or(reservation), input.as_ref(), prepared.as_ref()) {
                    (None, Some(input), Some(_)) if direct => {
                        let outcome = self
                            .store
                            .submit_and_claim_preserving_driver_state(request, input.clone())
                            .await?;
                        let stored = self
                            .store
                            .input(session.clone(), input.id.clone())
                            .await?
                            .ok_or_else(|| {
                                problem(ErrorKind::Uncertain, "chat_delivery_unconfirmed")
                            })?;
                        acceptance = Some(Acceptance {
                            session: session.clone(),
                            input: input.id.clone(),
                            position: stored.position,
                        });
                        outcome
                    }
                    (Some(change), Some(input), Some(prepared))
                        if matches!(prepared.goal, Some(goals::GoalInput::Continue(_))) =>
                    {
                        self.store
                            .submit_and_claim(request, input.clone(), change)
                            .await?
                    }
                    (Some(change), _, _) => {
                        self.store.claim_with_driver_state(request, change).await?
                    }
                    (None, _, _) => match (&request.selection, subagent.as_ref()) {
                        (TurnSelection::ResumePaused { .. }, Some(profile))
                            if profile.funded_turn(&view.driver_state, turn)? =>
                        {
                            self.claim_sponsored_resume(request, &view, profile).await?
                        }
                        (TurnSelection::ResumePaused { .. }, None) => {
                            self.claim_parent_resume(request, turn).await?
                        }
                        _ => self.store.claim(request).await?,
                    },
                }
            }
            WorkerClaim::Recover(request) => self.store.recover(request).await?,
        };
        drop(configuration_admission);
        let claim = match claimed {
            ClaimOutcome::Acquired(claim) => claim,
            ClaimOutcome::Existing(_) => return Ok(None),
        };
        let cancellation_only = prepared.is_none();
        let mut prepared = match prepared {
            Some(prepared) => prepared,
            None => {
                let input = subagents::assignment_input(&claim.inputs, subagent.is_some())
                    .map_err(|_| {
                        problem(ErrorKind::Uncertain, "retained_input_selection_invalid")
                    })?;
                self.prepare_input(
                    execution,
                    session,
                    &cwd,
                    input,
                    subagent.as_ref(),
                    side,
                    InputAuthority::CancellationOnly,
                )
                .map_err(|_| problem(ErrorKind::Uncertain, "retained_input_unavailable"))?
            }
        };
        if let Some(profile) = &subagent {
            let mut messages = subagents::selected_messages(profile, &claim.inputs)?;
            messages.append(&mut prepared.messages);
            prepared.messages = messages;
        }
        self.compose_admitted(
            execution,
            session,
            turn,
            cwd,
            claim,
            prepared,
            history,
            sponsored_permissions,
            cancellation_only,
            acceptance,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn compose_admitted(
        &self,
        execution: &Execution,
        session: &SessionId,
        turn: &TurnId,
        cwd: PathBuf,
        claim: agent_kit_sessions::ClaimedTurn,
        mut prepared: PreparedInput,
        history: history::PriorContext,
        sponsored_permissions: Option<Arc<crate::permissions::TurnPermissions>>,
        cancellation_only: bool,
        acceptance: Option<Acceptance>,
    ) -> Result<Option<Admitted>> {
        let fresh = claim.lease.binding().epoch == 1;
        let activity_parent = self.order_admission(&claim, &prepared.messages).await;
        let permission_scope = if let Some(permissions) = sponsored_permissions {
            permissions.bind_claim(claim.lease.binding().clone())?;
            Some(permissions)
        } else {
            prepared
                .permission_capture
                .as_ref()
                .map(|capture| {
                    let binding = claim.lease.binding().clone();
                    (if prepared.worker {
                        self.bind_worker_permissions(capture, binding)
                    } else {
                        self.bind_permissions(capture, binding)
                    })
                    .map_err(|_| problem(ErrorKind::Uncertain, "admitted_permission_unavailable"))
                })
                .transpose()?
        };
        let image = execution
            .image_tools
            .as_ref()
            .filter(|_| {
                prepared.operating_regime.is_act()
                    && !prepared.subagent
                    && (execution.legacy_subscription_provider.is_none()
                        || prepared.subscription_image_input)
                    && (execution.spending_profile.is_none() || prepared.image_tool_results)
            })
            .map(|images| {
                image_tools::TurnImage::bind(
                    images.clone(),
                    claim.lease.binding(),
                    &history.messages,
                    &prepared.messages,
                )
            })
            .transpose()?
            .flatten();
        let fixed_image_binding = image.is_some()
            || prepared
                .image_generation
                .as_ref()
                .is_some_and(image_generation::Prepared::has_attachment);
        let file = (!prepared.retained_files.is_empty())
            .then(|| {
                let storage = execution.retained_inputs.clone().ok_or_else(|| {
                    problem(ErrorKind::Unsupported, "file_attachment_unavailable")
                })?;
                retained_file::TurnFile::bind(
                    storage,
                    claim.lease.binding(),
                    std::mem::take(&mut prepared.retained_files),
                )
            })
            .transpose()?;
        let skill_reader = prepared
            .skills
            .as_ref()
            .filter(|_| {
                !cancellation_only
                    && (!prepared.subagent || prepared.worker)
                    && !self.inference_only
            })
            .map(|listing| bundled_skills::TurnSkills::bind(listing, claim.lease.binding()))
            .transpose()?
            .flatten();
        let wakeups = prepared
            .allow_wakeups
            .then(|| wakeups::WakeupAccess::bind(self.clone(), claim.lease.binding()))
            .transpose()?;
        let clock = (prepared.wait_tools
            && !cancellation_only
            && !self.inference_only
            && (!prepared.subagent || prepared.worker))
            .then(|| clock::Access::bind(claim.lease.binding()))
            .transpose()?;
        let chats = if let Some(offer) = prepared.chat_tools.as_ref().filter(|_| {
            !cancellation_only
                && !prepared.subagent
                && !prepared.worker
                && !self.inference_only
                && prepared.goal.is_none()
        }) {
            Some(chats::Access::bind(
                self,
                claim.lease.binding(),
                &cwd,
                offer,
                self.side_parent(session).await?,
                prepared
                    .permission_capture
                    .as_ref()
                    .map(|capture| capture.mode())
                    .unwrap_or_default(),
            )?)
        } else {
            None
        };
        let mut authority = execution.authority.clone();
        let mut inventory = Inventory::new();
        let capture_image = execution
            .image_tools
            .as_ref()
            .filter(|_| prepared.image_tool_results && !prepared.subagent)
            .map(|images| {
                images.workspace_image_capture(claim.lease.binding().session.clone(), cwd.clone())
            });
        if permission_scope.is_some()
            && prepared.operating_regime.is_act()
            && (!prepared.subagent || prepared.worker)
        {
            let chat = &claim.lease.binding().session;
            if self.processes.needs_number_floor(chat) {
                let floor = self.process_number_floor(chat).await?;
                self.processes.raise_number_floor(chat, floor);
            }
        }
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        let fx_command_host = if prepared.operating_regime.is_act()
            && !prepared.subagent
            && !cancellation_only
            && let Some(permissions) = &permission_scope
            && let Some(generation) = prepared.image_generation.as_mut()
            && permissions.allows_fx_commands()?
            && let Some((owner, requests, authored_image_turn)) =
                generation.command_host(claim.lease.binding())?
        {
            generation.use_command = true;
            if let Some(requests) = requests
                && prepared.skills.as_ref().is_some_and(|listing| {
                    listing
                        .bundled()
                        .any(|skill| skill == "desktop-fx/generate-media")
                })
            {
                prepared.config.instructions.push_str(&format!(
                    "\n\nDesktop media generation is ready through exec_command. For {requests}, read desktop-fx/generate-media directly with read_skill, then run its command. The executable and media provider are configured. The inline chat preview presents the result. Place a copy in the workspace or open another viewer only when the user asks."
                ));
            }
            if generation.offers_edit()
                && !generation.use_reference_command
                && !generation.retire_image_tools
            {
                prepared.config.instructions.push_str(
                    "\n\nFor an image edit, use the available reference image tool with the exact attached, Library-selected, or captured workspace PNG. Use the text-only FX command for new artwork without a reference.",
                );
            }
            Some((permissions.clone(), owner, authored_image_turn))
        } else {
            None
        };
        let command_tools = prepared.shell_exploration
            || (prepared.operating_regime.is_act() && (!prepared.subagent || prepared.worker));
        if let Some(image) = &mut prepared.image_generation {
            image.select_reference_command();
        }
        let capture_reference = prepared
            .image_generation
            .as_ref()
            .filter(|image| image.workspace_reference())
            .and(execution.retained_inputs.as_ref())
            .map(|images| {
                images
                    .workspace_reference_capture(claim.lease.binding().session.clone(), cwd.clone())
            });
        if let Some(permissions) = &permission_scope {
            if command_tools {
                let include_discovery = if prepared.shell_exploration {
                    permissions.workspace_tool_discovery(prepared.operating_regime)?
                } else {
                    true
                };
                permissions.insert_file_tools_with_images(
                    &mut inventory,
                    &mut authority.tools,
                    capture_image,
                    capture_reference,
                    prepared.image_view,
                    include_discovery,
                    prepared
                        .image_generation
                        .as_ref()
                        .is_some_and(|image| image.use_reference_command),
                )?;
            } else {
                // Plan without shell exploration uses only the bounded read tools.
                permissions.insert_file_tools(
                    &mut inventory,
                    &mut authority.tools,
                    capture_image,
                    prepared.operating_regime.is_act(),
                    prepared.image_view,
                )?;
            }
        }
        let library_scope = (!cancellation_only
            && (prepared.library_references || !prepared.composer_references.is_empty()))
        .then(|| {
            Ok::<_, Error>(library::Scope::new(
                self.library_reader.clone(),
                self.store.clone(),
                claim.lease.binding().clone(),
                self.state_dir
                    .clone()
                    .ok_or_else(images::retained_unavailable)?,
                std::mem::take(&mut prepared.composer_references),
                execution.questions.clone(),
            ))
        })
        .transpose()?;
        let mut reference_workflow = None;
        if let Some(image_generation) = prepared.image_generation.take() {
            let workspace_capture = authority.tools.get(&agent_kit_core::ToolId::new(
                crate::file_tools::CAPTURE_IMAGE_REFERENCE,
            )?);
            let (image_tools, workflow) = image_generation.bind(
                self,
                execution,
                claim.lease.binding(),
                workspace_capture,
                library_scope.clone(),
            )?;
            if workflow.is_some() {
                prepared.config.instructions.push_str(
                    "\n\nFor a reference image, use the bundled image-reference workflow on exec_command. Read desktop-fx/generate-media for the source arguments.",
                );
            }
            reference_workflow = workflow;
            prepared.host_tools.push(image_tools);
        }
        let command = permission_scope
            .as_ref()
            .filter(|_| command_tools)
            .map(|permissions| {
                permissions.insert_command_tools(
                    &mut inventory,
                    &mut authority.tools,
                    &self.processes,
                    reference_workflow,
                )
            })
            .transpose()?
            .flatten();

        let command = match command {
            Some(command) => Some(command),
            None => permission_scope
                .as_ref()
                .map(|scope| scope.hook_supervisor())
                .transpose()?
                .flatten(),
        };
        let lifecycle_hooks = if cancellation_only || prepared.lifecycle_hooks.is_none() {
            None
        } else {
            lifecycle_hooks::LifecycleAccess::bind(
                claim.lease.binding(),
                permission_scope.as_ref(),
                command.as_ref(),
            )?
        };
        let completion = prepared
            .completion_authorized
            .then(|| {
                completion_checks::CompletionAccess::bind(
                    self,
                    claim.lease.binding(),
                    prepared.operating_regime,
                    permission_scope.as_ref(),
                    command.as_ref(),
                    prepared.worker,
                )
            })
            .transpose()?;
        let before_tool = if prepared.operating_regime.is_act()
            && (!prepared.subagent || prepared.worker)
            && !cancellation_only
        {
            before_tool::BeforeToolCheck::bind(
                claim.lease.binding(),
                permission_scope.as_ref(),
                command.as_ref(),
            )?
        } else {
            None
        };
        let mut host_tools = prepared
            .host_tools
            .into_iter()
            .map(|owner| owner.bind(claim.lease.binding()))
            .collect::<Result<Vec<_>>>()?;
        let discovery = if prepared.desktop_context && prepared.goal.is_none() && !cancellation_only
        {
            discovery::bind(
                &host_tools,
                prepared.skills.as_ref().filter(|_| skill_reader.is_some()),
                claim.lease.binding(),
                prepared.workbench_tools,
                prepared.desktop_tool_sources.as_ref(),
            )?
        } else {
            None
        };
        let discovery = discovery.map(|(catalog, owner)| {
            host_tools.push(owner);
            catalog
        });
        let delegation = (!cancellation_only && prepared.effort.is_some())
            .then(|| sponsorship::DelegationAccess::bind(self, claim.lease.binding()))
            .transpose()?;
        let workers = prepared
            .delegation
            .as_ref()
            .filter(|_| !cancellation_only)
            .map(|policy| {
                delegation::Access::bind(
                    self,
                    claim.lease.binding(),
                    policy.clone(),
                    prepared.wait_tools,
                )
            })
            .transpose()?;
        let tool_authority = permissions::ToolAuthority::bind(
            execution.authorization.clone(),
            permission_scope.clone(),
            permissions::MaterialTools {
                image: image.clone(),
                file: file.clone(),
                skills: skill_reader.clone(),
            },
            permissions::WaitTools {
                chats: chats.clone(),
                scheduled: wakeups.clone(),
                clock: clock.clone(),
            },
            permissions::HookTools {
                completion: completion.clone(),
                before_tool: before_tool.clone(),
                lifecycle: lifecycle_hooks.clone(),
            },
            host_tools.clone(),
            permissions::DelegationTools {
                review: delegation.clone(),
                workers: workers.clone(),
            },
        );
        let goal_authority = if prepared.goal.is_some() {
            let (validator, gate): (Arc<dyn AuthorityValidator>, Arc<dyn ToolGate>) =
                match &tool_authority {
                    Some(authorization) => (authorization.clone(), authorization.clone()),
                    None => (
                        execution.authorization.clone(),
                        execution.authorization.clone(),
                    ),
                };
            Some(
                goals::GoalAuthority::bind(
                    &claim,
                    validator,
                    gate,
                    before_tool.clone(),
                    lifecycle_hooks.clone(),
                )
                .await
                .map_err(|_| {
                    problem(ErrorKind::Uncertain, "admitted_goal_authority_unavailable")
                })?,
            )
        } else {
            None
        };
        let captured_provider =
            execution.subscription_provider_for_capture(prepared.subscription_image_input);
        let legacy_subscription = captured_provider.is_some();
        let provider = if let Some(provider) = captured_provider {
            provider
        } else {
            self.spending_provider(
                execution,
                prepared.spending.as_ref().filter(|_| !cancellation_only),
            )?
        };
        let raster_steer = if !fixed_image_binding
            && provider
                .capabilities(&prepared.config.model)
                .is_ok_and(|capabilities| capabilities.input_modalities.contains(&Modality::Image))
        {
            execution.retained_inputs.clone()
        } else {
            None
        };
        let spending_runtime = (legacy_subscription
            || (!cancellation_only && prepared.spending.is_some()))
        .then(|| {
            execution.runtime.with_provider(
                ProviderId::new(if legacy_subscription { "chatgpt" } else { "gg" })?,
                provider.clone(),
            )
        })
        .transpose()?;
        let base_runtime = spending_runtime.as_ref().unwrap_or(&execution.runtime);
        let runtime = self
            .inference_only
            .then(|| {
                let authority = Arc::new(titles::ToolFree::new(execution));
                base_runtime.with_authorization(authority.clone(), authority)
            })
            .or_else(|| {
                goal_authority
                    .as_ref()
                    .map(|goal| base_runtime.with_authorization(goal.clone(), goal.clone()))
            })
            .or_else(|| {
                tool_authority.as_ref().map(|authorization| {
                    base_runtime.with_authorization(authorization.clone(), authorization.clone())
                })
            });
        let (opened, closing) = self
            .open_owned_turn_with_runtime(
                session,
                turn,
                claim.lease,
                runtime.as_ref().unwrap_or(base_runtime),
            )
            .await?;
        let operations = opened.turn.operations();
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        if let Some((permissions, mut owner, authored_image_turn)) = fx_command_host {
            if authored_image_turn
                && fresh
                && !closing
                && !prepared.worker
                && !prepared.allow_wakeups
                && prepared.goal.is_none()
            {
                let authority = owner.bind_authored_image_turn(&operations);
                if let Some(active) = self.work.lock().await.active.get_mut(session) {
                    active.authored_image_turn = Some(authority);
                }
            }
            permissions.attach_fx_commands(owner)?;
        }
        if !closing {
            approval_review::withdraw_orphaned_network_waits(&operations).await?;
        }
        if let Some(image) = image {
            image.insert(&mut inventory, &mut authority.tools)?;
        }
        if let Some(file) = &file {
            file.insert(&mut inventory, &mut authority.tools)?;
        }
        if let Some(skills) = &skill_reader {
            skills.insert(&mut inventory, &mut authority.tools)?;
        }
        if prepared.questions {
            execution.questions.insert(
                operations.clone(),
                &mut inventory,
                &mut authority.tools,
                prepared.question_batches,
            )?;
        }
        if prepared.allow_library_selection {
            execution.questions.insert_library(
                operations.clone(),
                &mut inventory,
                &mut authority.tools,
                prepared.library_references,
            )?;
        }
        if let Some(scope) = library_scope {
            let storage = execution
                .retained_inputs
                .clone()
                .ok_or_else(images::retained_unavailable)?;
            execution.questions.insert_library_open(
                library::OpenTool::new(scope, storage, cwd, prepared.image_tool_results)?,
                &mut inventory,
                &mut authority.tools,
            )?;
        }
        if let Some(wakeups) = &wakeups {
            wakeups.insert(operations.clone(), &mut inventory, &mut authority.tools)?;
        }
        if let Some(clock) = &clock {
            clock.insert(&mut inventory, &mut authority.tools)?;
        }
        if let Some(chats) = &chats {
            chats.insert(operations.clone(), &mut inventory, &mut authority.tools)?;
            grida_agent_master::threads::apply(
                &mut prepared.config.instructions,
                authority.tools.keys(),
                chats.is_side(),
                chats.surface,
            );
        }
        let mut retired_inventory = Inventory::new();
        let mut retired_tools = Vec::new();
        for host_tools in host_tools {
            host_tools.insert(&mut inventory, &mut authority.tools)?;
            host_tools.insert_for_recovery(&mut retired_inventory, &mut retired_tools)?;
        }
        if let Some(goal) = goal_authority {
            goal.insert(&mut inventory, &mut authority.tools)?;
        }
        if let Some(delegation) = &delegation {
            delegation.insert(operations.clone(), &mut inventory, &mut authority.tools)?;
        }
        if let Some(workers) = &workers {
            workers.insert(operations.clone(), &mut inventory, &mut authority.tools)?;
        }
        if prepared.worker
            && authority.tools.contains_key(&agent_kit_core::ToolId::new(
                crate::processes::EXEC_COMMAND,
            )?)
        {
            self.processes.track_attempts(session)?;
        }
        let selected = authority.tools.keys().cloned().collect::<Vec<_>>();
        if self.inference_only && !selected.is_empty() {
            return Err(problem(ErrorKind::InvalidState, "title_tools_unavailable"));
        }
        let tools = inventory.snapshot(&selected)?;
        if !closing && let Some(delegation) = &delegation {
            delegation.reconcile(&operations, &tools).await?;
        }
        if !closing && let Some(workers) = &workers {
            workers.reconcile(&operations, &tools).await?;
        }
        if !closing && (prepared.questions || prepared.allow_library_selection) {
            execution.questions.reconcile(&operations, &tools).await?;
        }
        if !closing && let Some(wakeups) = &wakeups {
            wakeups.reconcile(&operations, &tools).await?;
        }
        if !closing && let Some(clock) = &clock {
            clock.reconcile(&operations, &tools).await?;
        }
        if !closing && let Some(chats) = &chats {
            chats.reconcile(&operations, &tools).await?;
        }
        if !closing && !cancellation_only {
            let retired = retired_inventory.snapshot(&retired_tools)?;
            image_generation::reconcile(&operations, &tools, &retired).await?;
        }
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        if !fresh
            && !closing
            && !cancellation_only
            && let Some(permissions) = &permission_scope
        {
            prepared
                .messages
                .extend(permissions.recover_fx_commands(&operations).await?);
        }
        if let Some(disclosure) = history.disclosure {
            if !prepared.config.instructions.is_empty() {
                prepared.config.instructions.push_str("\n\n");
            }
            prepared.config.instructions.push_str(&disclosure);
        }
        let mut prior = history.messages;
        prior.extend(prepared.guidance);
        let mut master = Master::new(prepared.config, provider.clone(), tools, authority)?
            .with_retired_tools(
                image_generation::RETIRED_TOOLS
                    .into_iter()
                    .map(agent_kit_core::ToolId::new)
                    .collect::<Result<_>>()?,
            )
            .with_history(prior)
            .with_auto_compaction(
                prepared
                    .context_limits
                    .auto_compact
                    .filter(|_| prepared.automatic_compaction),
            )
            .with_context_window(prepared.context_limits, history.window)
            .with_compaction_progress(history.progress);
        if self.inference_only {
            master = master.without_provider_recovery();
        }
        if let Some(catalog) = discovery {
            master = master.with_discovery(catalog);
        }
        if let Some(file) = file {
            master = master.with_retained_file_check(move || file.check());
        }
        let reviewer = if !cancellation_only
            && prepared.goal.is_none()
            && !prepared.subagent
            && permission_scope.is_some()
        {
            let policy = match prepared.permission_capture.as_ref() {
                Some(capture)
                    if capture.mode() == crate::permissions::PermissionMode::ApproveForMe =>
                {
                    Some(approval_review::ReviewPolicy::ApproveForMe {
                        external_file_read: capture.external_file_read(),
                    })
                }
                _ => self
                    .permissions
                    .as_ref()
                    .and_then(|profile| profile.automatic_read_review().cloned())
                    .map(approval_review::ReviewPolicy::ConfiguredRead),
            };
            policy.map(|policy| {
                Arc::new(approval_review::AutomaticReview::new(
                    self,
                    policy,
                    execution,
                    provider,
                    prepared.project_instructions,
                    permission_scope
                        .as_ref()
                        .map(Arc::downgrade)
                        .unwrap_or_default(),
                ))
            })
        } else {
            None
        };
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        if let Some(permissions) = &permission_scope {
            let operations = operations.downgrade();
            let reviewer = reviewer.clone();
            let updates = self.live_updates.clone();
            permissions.bind_network_review(move |request, stop| {
                let operations = operations.upgrade();
                let reviewer = reviewer.clone();
                let updates = updates.clone();
                Box::pin(async move {
                    let Some(operations) = operations else {
                        return false;
                    };
                    // The pending wait belongs to this command. Its cleanup
                    // must run even if the broker closes its client streams.
                    tokio::spawn(approval_review::authorize_network(
                        operations, updates, reviewer, request, stop,
                    ))
                    .await
                    .unwrap_or(false)
                })
            });
        }
        if let Some(reviewer) = reviewer {
            master = master.with_approval_reviewer(reviewer);
        }
        if let Some(effort) = prepared.effort {
            master = master
                .with_effort(effort)?
                .with_goal_child_work(Arc::new(sponsorship::GoalChildWork(self.store.clone())));
        }
        if let Some(policy) = prepared.delegation {
            master = master.with_delegation(policy)?;
        }

        if prepared.goal.is_some()
            && let Some(permissions) = &permission_scope
            && let Some(verifier) = permissions.goal_read_verifier()
        {
            master = master.with_goal_verifier(verifier);
        }
        if let Some(checks) = prepared.completion_checks {
            let (inventory, grants) = match completion {
                Some(completion) => (completion.inventory()?, completion.grants()),
                None => (Inventory::new().snapshot(&[])?, BTreeMap::new()),
            };
            master = master.with_completion_checks(checks, inventory, grants);
        }
        if let Some(check) = before_tool {
            master = master.with_required_admission_check(check.grant());
        }
        if let Some(selected) = prepared.lifecycle_hooks {
            let (inventory, grants) = match lifecycle_hooks {
                Some(hooks) => (hooks.inventory()?, hooks.grants()),
                None => (Inventory::new().snapshot(&[])?, BTreeMap::new()),
            };
            master = master.with_lifecycle_hooks(selected, inventory, grants);
        }
        let (master, releasing) = if !fresh && !closing && !cancellation_only && !prepared.subagent
        {
            self.resume_deliveries(master, &opened.turn.view().state)
                .await?
        } else {
            (master, None)
        };
        if !closing
            && !cancellation_only
            && !prepared.subagent
            && let Some(active) = self.work.lock().await.active.get_mut(session)
            && &active.turn == turn
        {
            let mut target = queue_actions::QueueSteerTarget::with_raster(raster_steer);
            target.releasing = releasing;
            active.queued_steer = Some(target);
        }
        if fresh
            && !closing
            && !cancellation_only
            && let Some(skill) = prepared.skill_input
        {
            skill.publish(&self.live_updates, session, turn);
        }
        if fresh
            && !closing
            && !cancellation_only
            && let Some(accepted) = &acceptance
        {
            for message in &prepared.messages {
                if message.provenance.delivery_origin().is_some() {
                    self.publish_delivery(session, turn, &accepted.input, message);
                }
            }
        }
        Ok(Some(Admitted {
            opened,
            work: TurnWork::Conversation {
                master: Box::new(master),
                input: prepared.messages,
                command,
                activity_parent,
            },
            acceptance: acceptance.map(|accepted| {
                DurableSubmission::accepted(
                    accepted,
                    InputDisposition::Claimed { turn: turn.clone() },
                )
            }),
        }))
    }

    pub(crate) fn set_run_deadline(&mut self, deadline: std::time::Instant) {
        self.run_deadline = Some(deadline);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub(crate) async fn check_authored_image_turn(
        &self,
        request: &crate::fx_command::CheckAuthoredImageTurn,
    ) -> bool {
        let authority = {
            let work = self.work.lock().await;
            if work.closed {
                return false;
            }
            work.active
                .get(&request.session_id)
                .filter(|active| {
                    active.admitted
                        && active.turn == request.turn_id
                        && active.pending_stop.is_none()
                })
                .and_then(|active| active.authored_image_turn.clone())
        };
        let Some(authority) = authority.filter(|turn| turn.image_binding == request.image_binding)
        else {
            return false;
        };
        let operation = request.call_id.clone();
        let tool_call = request.tool_call_id.clone();
        let turn = request.turn_id.clone();
        // A steering input can commit before the operation owner's view
        // advances. Read the current journal for the final dispatch check.
        self.store
            .inspect_with_current(request.session_id.clone(), move |state| {
                Ok(state.is_some_and(|state| {
                    state.binding().turn == turn
                        && image_generation::AuthoredImageTurn::admits_state(
                            state, &operation, &tool_call,
                        )
                }))
            })
            .await
            .is_ok_and(|(_, current)| current && authority.operations.upgrade().is_some())
    }

    async fn open_owned_turn_with_runtime(
        &self,
        session: &SessionId,
        turn: &TurnId,
        lease: agent_kit_core::turn::TurnLease,
        runtime: &Runtime,
    ) -> Result<(agent_kit_runtime::OpenedTurn, bool)> {
        let opened = runtime
            .open_with_wait_deadline(lease, self.run_deadline)
            .await
            .map_err(|_| problem(ErrorKind::Uncertain, "admitted_turn_open_failed"))?;
        let closing = {
            let mut work = self.work.lock().await;
            let active = work
                .active
                .get_mut(session)
                .expect("registered admission worker");
            active.admitted = true;
            work.closed
        };
        if closing {
            control(self, session.clone(), turn.clone(), ControlDirective::Pause)
                .await
                .map_err(|_| problem(ErrorKind::Uncertain, "admitted_turn_pause_failed"))?;
        }
        Ok((opened, closing))
    }

    /// Accepted work owns its route; creation configuration is provenance.
    /// A fixed-profile host must be able to serve its outstanding work. A
    /// routing supervisor resolves only the current turn or next queue head.
    async fn check_execution(&self, view: &SessionView) -> Result<()> {
        let execution = self.execution()?;
        let configuration = session_configuration(view)?;
        if configuration.subagent.is_some() && configuration.execution != execution.configuration {
            return Err(problem(
                ErrorKind::Conflict,
                "session_delegated_route_changed",
            ));
        }
        if let Some(current) = &view.current {
            let inputs = self
                .store
                .turn_submissions(view.session.clone(), current.binding.turn.clone())
                .await?;
            let matches = if inputs.is_empty() {
                // Unprompted maintenance captures a prepared provider request.
                match self
                    .compaction_plan(view.session.clone(), current.binding.turn.clone())
                    .await?
                {
                    Some(plan) => self.compaction_matches_execution(&plan),
                    None => false,
                }
            } else {
                let routes = inputs
                    .iter()
                    .filter(|input| {
                        !(configuration.subagent.is_some() && subagents::is_message(input))
                    })
                    .collect::<Vec<_>>();
                !routes.is_empty()
                    && routes.into_iter().all(|input| {
                        CapturedRoute::admits(input, execution, configuration.execution)
                    })
            };
            if !matches {
                return Err(problem(ErrorKind::Conflict, "session_active_route_changed"));
            }
        }
        let mut queued = view
            .queued
            .iter()
            .map(|queued| &queued.input)
            .filter(|input| !(configuration.subagent.is_some() && subagents::is_message(input)));
        if view.current.is_none()
            && queued
                .by_ref()
                .take(if self.has_routes() { 1 } else { usize::MAX })
                .any(|input| !CapturedRoute::admits(input, execution, configuration.execution))
        {
            return Err(problem(ErrorKind::Conflict, "session_queued_route_changed"));
        }
        if configuration.subagent.is_none()
            && goals::require_resolved_goal(&view.driver_state).is_err()
            && (!self.has_routes() || (view.current.is_none() && view.queued.is_empty()))
            && !self.goal_matches_execution(view).await?
        {
            return Err(problem(ErrorKind::Conflict, "session_goal_route_changed"));
        }
        Ok(())
    }

    fn submission_policy(
        &self,
        request: &PromptRequest,
        allow_wakeups: bool,
    ) -> Result<SubmissionPolicy> {
        let operating_regime = request.operating_regime.unwrap_or(self.operating_regime);
        if operating_regime.is_act() && !self.operating_regime.is_act() {
            return Err(problem(
                ErrorKind::Unsupported,
                "act_unavailable_on_plan_host",
            ));
        }
        let image_owner = if self.has_image_routes() {
            self.active_image_generation.as_ref()
        } else {
            self.desktop_image_generation.as_ref()
        }
        .filter(|_| operating_regime.is_act() && !allow_wakeups);
        Ok(SubmissionPolicy {
            request_options: RequestOptions::default(),
            selection_revision: None,
            selection_goal: false,
            questions: request.questions,
            question_batches: request.questions && request.question_batches,
            allow_wakeups,
            allow_library_selection: false,
            library_references: false,
            allow_host_tools: true,
            desktop_image_generation: image_owner
                .and_then(image_generation::DesktopImageGeneration::capture),
            allow_image_placement: image_owner
                .is_some_and(image_generation::DesktopImageGeneration::placement),
            editor_endpoint: None,
            editor_presentation: false,
            editor_browser_tools: false,
            editor_svg_target: None,
            editor_tool_context_id: None,
            operating_regime,
            subagent: None,
            effort: self.capture_effort(request.effort.unwrap_or(self.effort))?,
            reasoning: request.reasoning,
            spending: None,
        })
    }

    async fn capture_input(
        &self,
        session: &SessionView,
        id: ChangeId,
        parts: Vec<PromptPart>,
        policy: SubmissionPolicy,
    ) -> Result<Submission> {
        self.capture_input_with_predecessor(
            session,
            id,
            parts,
            policy,
            settled_predecessor(session)?,
            None,
        )
        .await
    }

    async fn capture_input_with_predecessor(
        &self,
        session: &SessionView,
        id: ChangeId,
        parts: Vec<PromptPart>,
        policy: SubmissionPolicy,
        preceding_turn: Option<Fingerprint>,
        retained_chat_image_output: Option<bool>,
    ) -> Result<Submission> {
        let SubmissionPolicy {
            request_options,
            selection_revision,
            selection_goal,
            questions,
            question_batches,
            allow_wakeups,
            allow_library_selection,
            library_references,
            allow_host_tools,
            desktop_image_generation,
            allow_image_placement,
            editor_endpoint,
            editor_presentation,
            editor_browser_tools,
            editor_svg_target,
            editor_tool_context_id,
            operating_regime,
            subagent,
            effort,
            reasoning,
            spending,
        } = policy;
        if !operating_regime.is_act() && allow_wakeups {
            return Err(problem(ErrorKind::Unsupported, "plan_wakeups_unavailable"));
        }
        validate_prompt_parts(&parts)?;
        let session_config = session_configuration(session)?;
        let extension_id = session_config.extension_id.as_deref();
        let mut initial_instructions = grida_agent_master::CORE_INSTRUCTIONS.to_owned();
        if let Some(id) = extension_id {
            let instructions =
                crate::builtin_extensions::system_instructions(id).ok_or_else(|| {
                    problem(
                        ErrorKind::Unavailable,
                        "extension_system_instructions_unavailable",
                    )
                })?;
            initial_instructions.push_str("\n\n");
            initial_instructions.push_str(instructions);
        }
        let cwd = session_config.cwd.clone();
        self.check_attachment_paths(&parts, &cwd)?;
        let execution = self.execution()?;
        let selection = self.capture_chat_selection(
            session,
            selection_revision,
            effort.as_ref(),
            reasoning,
            selection_goal,
        )?;
        let configuration = self.with_configuration(Configuration::snapshot).await?;
        let context_limits = execution.context_limits(&configuration);
        let child_work = subagent.is_some();
        let library_references = allow_library_selection && library_references;
        let has_composer_references = !message_context::library_references(&parts).is_empty();
        let unavailable_library_selection_requested =
            allow_library_selection && !library_references && !execution.tool_result_images;
        if (allow_library_selection && child_work)
            || (unavailable_library_selection_requested && !self.has_routes())
            || ((library_references || has_composer_references)
                && execution.retained_inputs.is_none())
        {
            return Err(problem(
                ErrorKind::Unsupported,
                "library_selection_unavailable",
            ));
        }
        let allow_library_selection =
            allow_library_selection && (library_references || execution.tool_result_images);
        if session_config.side.is_some() {
            if allow_wakeups {
                return Err(side_chats::Refusal::Wakeups.error());
            }
            if effort.is_some() {
                return Err(side_chats::Refusal::Delegation.error());
            }
        }
        if child_work != session_config.subagent.is_some() {
            return Err(problem(
                ErrorKind::Unsupported,
                "subagent_assignment_required",
            ));
        }
        let permission_capture = if child_work {
            None
        } else {
            self.capture_workspace_permissions(session, &id, operating_regime)?
        };
        let allow_reviewer_primary_read = effort.is_some()
            && permission_capture.is_some()
            && self
                .permissions
                .as_ref()
                .is_some_and(|profile| profile.allows_primary_review());
        let host_tools_capture =
            self.capture_host_tools(!child_work && allow_host_tools && operating_regime.is_act())?;
        let desktop_context = !child_work && self.editor_surfaces.desktop_tools_negotiated();
        let browser_mcp = editor_browser_tools && self.editor_surfaces.browser_mcp_negotiated();
        let tool_sources = self.editor_surfaces.tool_sources_negotiated()
            && (!editor_browser_tools || browser_mcp);
        let editor_tool_catalog = match &editor_endpoint {
            Some(endpoint) => self
                .editor_surfaces
                .discover_tools(
                    &session.session,
                    endpoint,
                    crate::editor_surfaces::mcp::Scope {
                        presentation: editor_presentation && (!editor_browser_tools || browser_mcp),
                        svg_target_id: editor_svg_target.clone(),
                        context_id: editor_tool_context_id.clone(),
                        browser: browser_mcp,
                        sources: tool_sources,
                        workbench_paths: tool_sources
                            && self.editor_surfaces.workbench_paths_negotiated(),
                    },
                )
                .await
                .map(|catalog| {
                    if editor_browser_tools && !browser_mcp {
                        catalog.without_workbench_compatibility()
                    } else {
                        catalog
                    }
                }),
            _ => None,
        };
        let workbench_tools = editor_tool_catalog.is_some();
        let mut optional_skills = self.session_bundled_skills(extension_id);
        if editor_tool_catalog
            .as_ref()
            .is_some_and(crate::editor_surfaces::DesktopToolCatalog::has_browser_tools)
        {
            optional_skills.push(crate::skills::BROWSER_EXTENSION.to_owned());
        }
        let image_owner = desktop_image_generation
            .as_ref()
            .and_then(|binding| self.image_owner(binding));
        let chat_image_output = retained_chat_image_output.unwrap_or_else(|| {
            image_owner.is_some()
                && permission_capture.is_some()
                && self
                    .command_readable_generated_output_directory(&session.session)
                    .is_some()
        });
        if chat_image_output && (desktop_image_generation.is_none() || permission_capture.is_none())
        {
            return Err(image_generation::output_unavailable());
        }
        let allow_image_placement = allow_image_placement && desktop_image_generation.is_some();
        let allow_image_reference = (allow_library_selection || has_composer_references)
            && desktop_image_generation.is_some()
            && image_owner.is_some_and(image_generation::DesktopImageGeneration::references);
        let guidance = if child_work || self.inference_only {
            None
        } else {
            let root = self.guidance_scope(session)?;
            if root.is_some() {
                initial_instructions.push_str("\n\n");
                initial_instructions
                    .push_str(grida_agent_master::conversation_seed::PROJECT_INSTRUCTIONS_POLICY);
            }
            skills::capture_guidance(
                root,
                self.instruction_directory().to_path_buf(),
                &parts,
                optional_skills.clone(),
            )
            .await?
        };
        // A turn with workspace tools lists the skills it may read and follow
        // on its own. Funded Goal work keeps its reviewed tool scope.
        let skills = if child_work
            || self.inference_only
            || spending.is_some()
            || permission_capture.is_none()
        {
            None
        } else {
            Some(skills::capture_listing(self.guidance_scope(session)?, optional_skills).await?)
        };
        let parts = self
            .retain_prompt_attachments(&session.session, &cwd, &id, parts)
            .await?;
        let allow_attachment_reference = desktop_image_generation.is_some()
            && image_owner.is_some_and(|owner| {
                owner.supports_attachment(self) && owner.attachment_references()
            })
            && image_generation::attached_image(&parts, &session.session).is_some();
        let allow_workspace_reference = desktop_image_generation.is_some()
            && permission_capture.is_some()
            && image_owner.is_some_and(|owner| {
                owner.supports_workspace(self) && owner.workspace_references()
            });
        let fx_reference_command = chat_image_output
            && desktop_image_generation
                .as_ref()
                .is_some_and(image_generation::Capture::supports_reference_command);
        let retire_image_tools = desktop_image_generation.is_some();
        let lifecycle_hooks = if permission_capture.is_some() {
            self.capture_lifecycle_hooks()?
        } else {
            None
        };
        let delegation = self.capture_delegation(
            operating_regime,
            child_work,
            selection_goal,
            session_config.side.is_some(),
        )?;
        Ok(Submission {
            id,
            payload: StoredPrompt {
                chat_tools: chats::Offer::capture(
                    self,
                    &session_config,
                    operating_regime,
                    child_work,
                )?,
                delivery: None,
                preceding_turn: preceding_turn.filter(|_| !child_work),
                initial_instructions: Some(initial_instructions),
                shell_exploration: !child_work,
                editor_instructions: None,
                question_instructions: (questions && !child_work)
                    .then(|| operating_regime.question_instructions().to_owned()),
                model_binding: execution.model_binding.clone(),
                provider_configuration: self
                    .selected_route
                    .as_ref()
                    .map(|_| execution.configuration),
                inherited_route: selection
                    .is_none()
                    .then(|| self.selected_route.clone())
                    .flatten(),
                execution_route: self.captured_selection_route(selection.as_ref()),
                image_view: crate::file_tools::ImageView::Raster,
                subscription_image_input: execution.legacy_subscription_provider.is_some()
                    && execution.accepts_selected_png,
                image_tool_results: Some(execution.tool_result_images),
                selection,
                request_options,
                lifecycle_hooks,
                spending,
                parts,
                configuration,
                context_limits: Some(context_limits),
                automatic_compaction: Some(!self.inference_only && !selection_goal && !child_work),
                max_output_tokens: execution.config.max_output_tokens,
                max_steps: Some(if child_work {
                    grida_agent_master::subagents::INFERENCE_STEPS_PER_ASSIGNMENT
                } else {
                    execution.config.max_steps
                }),
                delegation,
                worker: None,
                effort,
                reasoning,
                model: Some(execution.config.model.clone()),
                authority: Some(CapturedAuthority {
                    principal: execution.authority.inference.authority.principal.clone(),
                    scope: execution.authority.inference.authority.scope.clone(),
                }),
                operating_regime,
                questions,
                question_batches,
                wait_tools: true,
                allow_wakeups,
                allow_library_selection,
                library_references,
                unavailable_library_selection_requested,
                permission_capture,
                allow_reviewer_primary_read,
                host_tools_capture,
                desktop_image_generation,
                chat_image_output,
                allow_image_reference,
                allow_attachment_reference,
                allow_workspace_reference,
                fx_reference_command,
                retire_image_tools,
                allow_image_placement,
                editor_endpoint,
                editor_tool_catalog,
                workbench_tools,
                desktop_context,
                editor_presentation,
                editor_browser_tools,
                editor_svg_target,
                editor_tool_context_id,
                guidance,
                skills,
                goal: None,
                subagent,
                completion_checks: if child_work {
                    None
                } else {
                    self.capture_completion_checks(operating_regime)?
                },
            }
            .encode_for_acceptance()?,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn prepare_input(
        &self,
        execution: &Execution,
        session: &SessionId,
        cwd: &Path,
        input: &Submission,
        subagent_profile: Option<&grida_agent_master::subagents::Profile>,
        side: bool,
        authority: InputAuthority,
    ) -> Result<PreparedInput> {
        let mut config = execution.config.clone();
        let chat_tools;
        let subscription_image_input;
        let image_tool_results;
        let image_view;
        let shell_exploration;
        let automatic_compaction;
        let lifecycle_hooks;
        let spending;
        let cancellation_only = matches!(authority, InputAuthority::CancellationOnly);
        let mut host_tools = Vec::new();
        let desktop_context;
        let workbench_tools;
        let desktop_tool_sources;
        let mut image_generation = None;
        let subagent;
        let effort;
        let delegation;
        let worker;
        let mut retained_files = Vec::new();
        let skills;
        let project_instructions;
        let skill_input;
        let (
            messages,
            operating_regime,
            context_limits,
            questions,
            question_batches,
            wait_tools,
            allow_wakeups,
            allow_library_selection,
            library_references,
            composer_references,
            permission_capture,
            guidance,
            goal,
            completion_checks,
        ) = match input.payload.version() {
            INPUT_VERSION if input.payload.schema().as_str() == INPUT_SCHEMA => {
                let stored: StoredPrompt = decode_input(input)?;
                chat_tools = stored.chat_tools.clone();
                automatic_compaction = !self.inference_only && stored.allows_automatic_compaction();
                if stored.workbench_tools && stored.editor_tool_catalog.is_none() {
                    return Err(problem(
                        ErrorKind::InvalidState,
                        "workbench_tools_require_captured_catalog",
                    ));
                }
                desktop_context = stored.desktop_context || stored.editor_tool_catalog.is_some();
                workbench_tools = stored.workbench_tools;
                desktop_tool_sources = stored
                    .editor_tool_catalog
                    .as_ref()
                    .filter(|catalog| catalog.uses_tool_sources())
                    .map(|catalog| {
                        catalog
                            .source_summaries(workbench_tools)
                            .into_iter()
                            .map(|(tool, (name, summary))| {
                                (tool, (name.to_owned(), summary.to_owned()))
                            })
                            .collect()
                    });
                config.instructions = stored
                    .initial_instructions
                    .clone()
                    .unwrap_or_else(|| LEGACY_CORE_INSTRUCTIONS.trim().to_owned());
                // Derived workers retain the parent's accepted policy but have no question tools.
                if stored.questions
                    && let Some(guidance) = &stored.question_instructions
                {
                    config.instructions.push_str("\n\n");
                    config.instructions.push_str(guidance);
                }
                if !cancellation_only
                    && (stored
                        .provider_configuration
                        .is_some_and(|captured| captured != execution.configuration)
                        || !execution.matches_model_binding(stored.model_binding.as_ref()))
                {
                    return Err(problem(ErrorKind::Conflict, "chat_selection_route_changed"));
                }
                image_view = stored.image_view;
                shell_exploration = stored.shell_exploration
                    && (stored.subagent.is_none() || stored.worker.is_some());
                subscription_image_input = stored.subscription_image_input;
                image_tool_results = stored
                    .image_tool_results
                    .unwrap_or(execution.legacy_tool_result_images);
                lifecycle_hooks = stored.lifecycle_hooks.clone();
                spending = stored.spending.clone();
                if !cancellation_only
                    && spending.is_some()
                    && (stored.host_tools_capture.is_some()
                        || stored.desktop_image_generation.is_some()
                        || stored.editor_endpoint.is_some()
                        || stored.allow_library_selection)
                {
                    return Err(problem(
                        ErrorKind::Unsupported,
                        "goal_spending_tool_scope_unavailable",
                    ));
                }
                if !cancellation_only {
                    retained_files = stored
                        .parts
                        .iter()
                        .filter_map(|part| match part {
                            PromptPart::RetainedFile { work } => Some(work.clone()),
                            _ => None,
                        })
                        .collect();
                    if !retained_files.is_empty() && subagent_profile.is_some() {
                        return Err(problem(
                            ErrorKind::InvalidState,
                            "retained_file_scope_mismatch",
                        ));
                    }
                }
                effort = stored.effort.clone();
                delegation = stored.delegation.clone();
                worker = stored.worker.is_some();
                if !cancellation_only && stored.delegation.is_some() {
                    if stored.subagent.is_some()
                        || stored.goal.is_some()
                        || side
                        || !stored.operating_regime.is_act()
                    {
                        return Err(problem(ErrorKind::InvalidState, "invalid_delegation_scope"));
                    }
                    if self
                        .capture_delegation(stored.operating_regime, false, false, false)?
                        .is_none()
                    {
                        return Err(problem(
                            ErrorKind::Unavailable,
                            "worker_delegation_unavailable",
                        ));
                    }
                }
                if !cancellation_only
                    && side
                    && (stored.allow_wakeups
                        || effort.is_some()
                        || stored.goal.is_some()
                        || stored.subagent.is_some())
                {
                    return Err(problem(ErrorKind::InvalidState, "invalid_side_chat_input"));
                }
                if !cancellation_only && effort.is_some() && !self.sponsorship_available() {
                    return Err(problem(ErrorKind::Unsupported, "delegation_unavailable"));
                }
                if !cancellation_only
                    && effort.is_some()
                    && stored.goal.is_some()
                    && !self.goal_sponsorship_available()
                {
                    return Err(goals::funded_review_unavailable());
                }
                subagent = stored.subagent.is_some();
                if let Some(assignment) = &stored.subagent {
                    let profile = subagent_profile.ok_or_else(|| {
                        problem(ErrorKind::InvalidState, "subagent_assignment_mismatch")
                    })?;
                    profile.require_assignment(assignment, !stored.operating_regime.is_act())?;
                    if !cancellation_only
                        && assignment.named_sponsorship.is_some()
                        && !self.goal_sponsorship_available()
                    {
                        return Err(goals::funded_review_unavailable());
                    }
                    if !cancellation_only
                        && !(if worker {
                            self.subagents_available()
                        } else if profile.sponsorship().is_some()
                            || assignment.named_sponsorship.is_some()
                        {
                            self.sponsorship_available()
                        } else {
                            self.subagents_available()
                        })
                    {
                        return Err(problem(ErrorKind::Unsupported, "subagents_unavailable"));
                    }
                    if !worker
                        && (stored.questions
                            || stored.allow_wakeups
                            || stored.allow_library_selection
                            || stored.allow_reviewer_primary_read
                            || (stored.permission_capture.is_some()
                                && profile.sponsorship().is_none())
                            || stored.host_tools_capture.is_some()
                            || stored.desktop_image_generation.is_some()
                            || stored.allow_image_reference
                            || stored.allow_attachment_reference
                            || stored.allow_workspace_reference
                            || stored.allow_image_placement
                            || stored.editor_endpoint.is_some()
                            || stored.editor_tool_catalog.is_some()
                            || stored.workbench_tools
                            || stored.desktop_context
                            || stored.editor_instructions.is_some()
                            || stored.editor_presentation
                            || stored.editor_browser_tools
                            || stored.editor_svg_target.is_some()
                            || stored.editor_tool_context_id.is_some()
                            || stored.guidance.is_some()
                            || stored.skills.is_some()
                            || stored.goal.is_some()
                            || stored.effort.is_some()
                            || stored.completion_checks.is_some()
                            || !matches!(
                            stored.max_steps,
                            Some(1..=grida_agent_master::subagents::INFERENCE_STEPS_PER_ASSIGNMENT)
                        ) || !matches!(stored.parts.as_slice(), [PromptPart::Text { .. }]))
                    {
                        return Err(problem(
                            ErrorKind::InvalidState,
                            "invalid_subagent_authority",
                        ));
                    }
                    if worker {
                        delegation::validate_worker_shape(&stored)?;
                        config.instructions.push_str("\n\n");
                        config
                            .instructions
                            .push_str(grida_agent_master::delegation::WORKER_INSTRUCTIONS);
                    } else {
                        config.instructions.push_str("\n\n");
                        config
                            .instructions
                            .push_str(grida_agent_master::subagents::INSTRUCTIONS);
                    }
                }
                if !cancellation_only
                    && stored.allow_library_selection
                    && !stored.library_references
                    && !execution.tool_result_images
                {
                    return Err(problem(
                        ErrorKind::Unsupported,
                        "library_selection_unavailable",
                    ));
                }
                if !cancellation_only
                    && !self.operating_regime.is_act()
                    && stored.operating_regime.is_act()
                {
                    return Err(problem(ErrorKind::Conflict, "retained_act_requires_act"));
                }
                stored.operating_regime.apply(&mut config);
                if desktop_context {
                    config.instructions.push_str("\n\n");
                    config
                        .instructions
                        .push_str(grida_agent_master::presentation::DESKTOP_CONTEXT);
                }
                let browser_mcp = stored
                    .editor_tool_catalog
                    .as_ref()
                    .is_some_and(crate::editor_surfaces::DesktopToolCatalog::uses_browser_mcp);
                stored.append_editor_instructions(&mut config.instructions, image_tool_results);
                if !cancellation_only
                    && stored.editor_svg_target.is_some()
                    && (stored.editor_endpoint.is_none() || stored.allow_wakeups)
                {
                    return Err(problem(ErrorKind::InvalidState, "invalid_svg_text_scope"));
                }
                if !cancellation_only
                    && stored.editor_tool_context_id.is_some()
                    && (stored.editor_endpoint.is_none() || stored.allow_wakeups)
                {
                    return Err(problem(
                        ErrorKind::InvalidState,
                        "invalid_editor_tool_context_scope",
                    ));
                }
                if !cancellation_only
                    && stored.operating_regime.is_act()
                    && let Some(capture) = &stored.host_tools_capture
                {
                    host_tools.push(self.retained_host_tools(capture)?);
                }
                if !cancellation_only && let Some(endpoint) = &stored.editor_endpoint {
                    if !stored.operating_regime.is_act()
                        || stored.goal.is_some()
                        || subagent
                        || host_tools.iter().any(|tools| tools.has_local_surface())
                    {
                        return Err(problem(
                            ErrorKind::InvalidState,
                            "invalid_editor_surface_scope",
                        ));
                    }
                    let captures_images = stored.editor_browser_tools
                        || stored.editor_tool_catalog.as_ref().is_some_and(
                            crate::editor_surfaces::DesktopToolCatalog::has_image_results,
                        );
                    let tool_image_capture = if captures_images && image_tool_results {
                        execution.retained_inputs.as_ref().map(|images| {
                            images.desktop_tool_image_capture(session.clone(), cwd.to_owned())
                        })
                    } else {
                        None
                    };
                    if let Some(catalog) = &stored.editor_tool_catalog {
                        use crate::editor_surfaces::mcp::GrantKind;
                        for kind in [GrantKind::Extension, GrantKind::Presentation] {
                            if let Some(host) = self.editor_surfaces.captured_tools(
                                session,
                                endpoint,
                                catalog,
                                kind,
                                workbench_tools,
                                tool_image_capture.clone(),
                            )? {
                                host_tools.push(Arc::new(host_tools::HostTools::desktop(
                                    host,
                                    catalog.source(),
                                    endpoint,
                                    kind,
                                    &catalog.names(kind, workbench_tools),
                                )?));
                            }
                        }
                    }
                    let legacy = stored.editor_tool_catalog.is_none()
                        && stored.editor_tool_context_id.is_none();
                    let scope = crate::editor_surfaces::LegacyToolScope {
                        inventory: legacy,
                        presentation: legacy && stored.editor_presentation,
                        svg_target: stored.editor_svg_target.clone().filter(|_| legacy),
                        browser: stored.editor_browser_tools && !browser_mcp,
                        workbench_tools,
                    };
                    if scope.inventory
                        || scope.presentation
                        || scope.svg_target.is_some()
                        || scope.browser
                    {
                        host_tools.push(Arc::new(host_tools::HostTools::editor(
                            self.editor_surfaces.tool_host(
                                session.clone(),
                                endpoint.clone(),
                                &scope,
                                tool_image_capture,
                            )?,
                            endpoint.clone(),
                            &scope,
                            scope.browser && !legacy,
                        )?));
                    }
                }
                authority.validate(
                    stored.authority.as_ref(),
                    &execution.authority.inference.authority,
                )?;
                if !cancellation_only && let Some(binding) = &stored.desktop_image_generation {
                    if !stored.operating_regime.is_act()
                        || stored.allow_wakeups
                        || stored.goal.is_some()
                        || subagent
                        || (stored.allow_image_reference
                            && !stored.allow_library_selection
                            && message_context::library_references(&stored.parts).is_empty())
                    {
                        return Err(problem(
                            ErrorKind::InvalidState,
                            "invalid_image_generation_scope",
                        ));
                    }
                    let owner = self.image_owner(binding).ok_or_else(|| {
                        problem(
                            ErrorKind::Unavailable,
                            "retained_image_generation_binding_unavailable",
                        )
                    })?;
                    let output_directory = stored
                        .chat_image_output
                        .then(|| {
                            self.command_readable_generated_output_directory(session)
                                .filter(|_| stored.permission_capture.is_some())
                                .ok_or_else(image_generation::output_unavailable)
                        })
                        .transpose()?;
                    let attachment = stored
                        .allow_attachment_reference
                        .then(|| {
                            image_generation::attached_image(&stored.parts, session)
                                .cloned()
                                .ok_or_else(|| {
                                    problem(
                                        ErrorKind::InvalidState,
                                        "invalid_attachment_reference_scope",
                                    )
                                })
                        })
                        .transpose()?;
                    let mut image = owner.prepare(
                        stored.allow_image_reference,
                        stored.allow_image_placement,
                        attachment,
                        stored.allow_workspace_reference,
                        output_directory,
                    )?;
                    image.use_reference_command = stored.fx_reference_command;
                    image.retire_image_tools = stored.retire_image_tools;
                    image_generation = Some(image);
                    if stored.allow_workspace_reference
                        && (stored.permission_capture.is_none() || !owner.supports_workspace(self))
                    {
                        return Err(image_generation::workspace_reference_unavailable());
                    }
                } else if !cancellation_only
                    && (stored.chat_image_output
                        || stored.allow_image_reference
                        || stored.allow_image_placement
                        || stored.allow_attachment_reference
                        || stored.allow_workspace_reference)
                {
                    return Err(problem(
                        ErrorKind::InvalidState,
                        "invalid_image_generation_scope",
                    ));
                }
                if !cancellation_only
                    && stored
                        .model
                        .as_ref()
                        .is_some_and(|model| *model != config.model)
                {
                    return Err(problem(ErrorKind::Conflict, "retained_model_changed"));
                }
                if let Some(permission) = &stored.permission_capture {
                    config.instructions.push_str(permission.context());
                    if let Some(instructions) = permission.shell_instructions() {
                        config.instructions.push_str(instructions);
                    }
                }
                if stored.allow_reviewer_primary_read {
                    config.instructions.push('\n');
                    config
                        .instructions
                        .push_str(grida_agent_master::effort::PRIMARY_READ_REVIEW_INSTRUCTIONS);
                }
                project_instructions = stored
                    .guidance
                    .as_ref()
                    .and_then(|g| g.project_instructions())
                    .map(std::borrow::Cow::into_owned);
                let guidance = stored
                    .guidance
                    .as_ref()
                    .map(|guidance| guidance.message(&input.id))
                    .transpose()?;
                let selected = stored
                    .guidance
                    .as_ref()
                    .map(crate::skills::CapturedGuidance::selected)
                    .unwrap_or_default();
                // Attachment links arrive with transcript replay. Publishing a
                // text-only update first would replace the complete client preview.
                skill_input = if selected.is_empty()
                    || stored.parts.iter().any(attachment_batch::is_attachment)
                {
                    None
                } else {
                    Some(live::SkillInput {
                        input: input.id.clone(),
                        message: prompt_message_id(&input.id)?,
                        text: message_context::skill_input_text(&stored.parts),
                        display_parts: message_context::display_parts(&stored.parts, &selected),
                    })
                };
                if guidance.is_some() {
                    config.instructions.push_str("\n\n");
                    config.instructions.push_str(crate::skills::GUIDANCE_POLICY);
                }
                // The listing stays in the instructions a retained decision
                // was made under; only an admitted turn binds its reader.
                skills = stored.skills.clone();
                if let Some(listing) = &skills {
                    config.instructions.push_str("\n\n");
                    config
                        .instructions
                        .push_str(&listing.instructions_with_discovery(
                            desktop_context && stored.goal.is_none() && !cancellation_only,
                        ));
                }
                if stored.goal.is_some() {
                    config.instructions.push_str("\n\n");
                    config
                        .instructions
                        .push_str(grida_agent_master::goals::INSTRUCTIONS);
                }
                config.max_steps = stored.max_steps.unwrap_or(1);
                config.max_output_tokens = stored.max_output_tokens.or(config.max_output_tokens);
                config.request_options = stored.request_options;
                // A level the current model cannot take falls back to its default.
                config.reasoning = stored
                    .reasoning
                    .filter(|level| execution.supports_reasoning(*level));
                let messages = if matches!(&stored.goal, Some(goals::GoalInput::Continue(_))) {
                    if !stored.parts.is_empty() {
                        return Err(problem(
                            ErrorKind::InvalidState,
                            "invalid_goal_continuation",
                        ));
                    }
                    Vec::new()
                } else {
                    // A child assignment can inherit the parent's captured settings,
                    // but its instructions were written by the parent agent.
                    let preceding_turn =
                        stored.preceding_turn.filter(|_| stored.subagent.is_none());
                    let mut messages =
                        prompt_input_with_predecessor(&input.id, &stored.parts, preceding_turn)?;
                    if let Some(delivery) = &stored.delivery {
                        delivery.attribute(&mut messages[0])?;
                    }
                    messages
                };
                (
                    messages,
                    stored.operating_regime,
                    if side {
                        Default::default()
                    } else {
                        stored.context_limits.unwrap_or_default()
                    },
                    stored.questions,
                    stored.question_batches,
                    stored.wait_tools,
                    !cancellation_only && stored.operating_regime.is_act() && stored.allow_wakeups,
                    !cancellation_only && stored.allow_library_selection,
                    !cancellation_only
                        && stored.allow_library_selection
                        && stored.library_references,
                    if cancellation_only {
                        Vec::new()
                    } else {
                        message_context::library_references(&stored.parts).to_vec()
                    },
                    if cancellation_only {
                        None
                    } else {
                        stored.permission_capture
                    },
                    guidance,
                    if cancellation_only { None } else { stored.goal },
                    stored.completion_checks,
                )
            }
            _ => {
                return Err(problem(
                    ErrorKind::Unsupported,
                    "unsupported_submission_schema",
                ));
            }
        };
        if !cancellation_only && lifecycle_hooks.is_some() && permission_capture.is_none() {
            return Err(problem(
                ErrorKind::Unavailable,
                "lifecycle_hook_scope_unavailable",
            ));
        }
        if !cancellation_only
            && lifecycle_hooks.is_some()
            && lifecycle_hooks != self.capture_lifecycle_hooks()?
        {
            return Err(problem(
                ErrorKind::Unavailable,
                "lifecycle_hook_profile_unavailable",
            ));
        }
        if let Some(capture) = &permission_capture {
            let permissions = self
                .permissions
                .as_ref()
                .ok_or_else(|| problem(ErrorKind::Unavailable, "permission_profile_unavailable"))?;
            if subagent && !worker {
                permissions.validate_primary_review(capture)?;
            } else {
                permissions.validate_capture(capture)?;
            }
        }
        if config.max_steps == 0 || config.max_output_tokens == Some(0) {
            return Err(problem(ErrorKind::InvalidInput, "invalid_master_limits"));
        }
        if side {
            grida_agent_master::side_chat::apply(&mut config.instructions);
        }
        let completion_authorized = completion_checks.is_some() && !cancellation_only;
        let expected_completion = if worker {
            Some(completion_checks::worker_checks(
                self.capture_completion_checks(operating_regime)?,
            )?)
        } else {
            self.capture_completion_checks(operating_regime)?
        };
        if completion_authorized && completion_checks != expected_completion {
            return Err(problem(
                ErrorKind::Unavailable,
                "completion_check_profile_unavailable",
            ));
        }
        Ok(PreparedInput {
            chat_tools,
            shell_exploration,
            image_view,
            subscription_image_input,
            image_tool_results,
            lifecycle_hooks,
            spending,
            config,
            effort,
            delegation,
            worker,
            subagent,
            operating_regime,
            messages,
            retained_files,
            context_limits,
            automatic_compaction,
            questions,
            question_batches,
            wait_tools,
            allow_wakeups,
            allow_library_selection,
            library_references,
            composer_references,
            permission_capture,
            host_tools,
            desktop_context,
            workbench_tools,
            desktop_tool_sources,
            image_generation,
            guidance,
            project_instructions,
            skill_input,
            skills,
            goal,
            completion_checks,
            completion_authorized,
        })
    }

    async fn kick_queue(&self, session: SessionId) {
        self.kick_queue_at(session, None).await;
    }

    async fn kick_queue_at(&self, session: SessionId, recovery: Option<SessionRevision>) {
        if self.work.lock().await.closed {
            return;
        }
        if self.require_chat_admission(&session).await.is_err() {
            return;
        }
        let Ok(view) = self.store.inspect(session.clone()).await else {
            return;
        };
        if view.admission_paused || recovery.is_some_and(|revision| revision != view.revision) {
            return;
        }
        if view.current.is_some() {
            if recovery.is_none() {
                self.kick_resumed_goal(&view, None).await;
            }
            return;
        }
        if subagents::queued_work(&view).is_none()
            && self.goal_continuation(&view).await.ok().flatten().is_none()
        {
            return;
        }
        let Ok(turn) = TurnId::new(uuid()) else {
            return;
        };
        let mut work = self.work.lock().await;
        if work.closed {
            return;
        }
        if work.active.contains_key(&session) || work.active.len() >= MAX_ACTIVE_RUNS {
            work.defer(ReadyWork::Queue(session, recovery));
            return;
        }
        // Dropping the automatic continuation ticket detaches its result
        // channels. The registered worker still owns the selected turn.
        let _ = self.register(&mut work, session, turn, Launch::Queued(None, recovery));
    }

    async fn wake_ready(&self) {
        let _wake = self.wake_lock.lock().await;
        loop {
            let scan_next = {
                let mut work = self.work.lock().await;
                if work.closed || work.active.len() >= MAX_ACTIVE_RUNS {
                    return;
                }
                let has_ready = work
                    .ready
                    .iter()
                    .any(|ready| !work.active.contains_key(ready.session()));
                let scan = (work.stop_scan_active || work.missed_stops)
                    && (work.stop_scan_turn || !has_ready);
                if scan {
                    work.stop_scan_turn = false;
                }
                scan
            };
            if scan_next {
                self.scan_missed_stops().await;
                continue;
            }
            let (next, _queue_dispatch) = {
                let mut work = self.work.lock().await;
                if work.closed || work.active.len() >= MAX_ACTIVE_RUNS {
                    return;
                }
                let Some(index) = work
                    .ready
                    .iter()
                    .position(|ready| !work.active.contains_key(ready.session()))
                else {
                    return;
                };
                work.stop_scan_turn = true;
                if let ReadyWork::Answered {
                    session,
                    turn,
                    position,
                } = &work.ready[index]
                {
                    let (session, turn, position) = (session.clone(), turn.clone(), *position);
                    // Keep the wake reserved until its worker determines the
                    // disposition. A stale claim leaves it for the next drain.
                    if self
                        .register(&mut work, session, turn, Launch::ResumeAnswered(position))
                        .is_err()
                    {
                        work.ready.remove(index);
                    }
                    continue;
                }
                if let ReadyWork::Sponsored(wake) = &work.ready[index] {
                    let wake = wake.clone();
                    // An intervening message may stale the claim during
                    // preflight. Keep this readiness until its worker checks it.
                    if self
                        .register(
                            &mut work,
                            wake.binding.session.clone(),
                            wake.binding.turn.clone(),
                            Launch::ResumeSponsored(wake),
                        )
                        .is_err()
                    {
                        work.ready.remove(index);
                    }
                    continue;
                }
                let next = work.ready.remove(index);
                let dispatch = match &next {
                    Some(ReadyWork::Queue(session, _)) => Some(work.track_queue_dispatch(session)),
                    _ => None,
                };
                (next, dispatch)
            };
            match next {
                Some(ReadyWork::Queue(session, recovery)) => {
                    self.kick_queue_at(session, recovery).await
                }
                Some(ReadyWork::GoalResume(wake)) => self.kick_goal_resume(wake).await,
                Some(ReadyWork::Stop(session, turn)) => self.kick_stopped(session, turn).await,
                Some(ReadyWork::Answered { .. }) => unreachable!("answered wake registered above"),
                Some(ReadyWork::Sponsored(_)) => unreachable!("sponsored wake registered above"),
                None => return,
            }
        }
    }

    async fn finish_work(
        &self,
        session: &SessionId,
        unverified: bool,
        remove_answered: Option<(&TurnId, JournalPosition)>,
        remove_sponsored: Option<&sponsorship::SponsoredWake>,
    ) {
        {
            let mut work = self.work.lock().await;
            work.unverified |= unverified;
            if let Some(active) = work.active.remove(session)
                && !work.closed
            {
                if let Some(turn) = active.pending_stop {
                    work.defer(ReadyWork::Stop(session.clone(), turn));
                }
                work.missed_stops |= active.missed_stop;
            }
            if let Some((turn, through)) = remove_answered {
                work.ready.retain(|ready| {
                    !(ready.wakes_answer(session, turn) && matches!(ready, ReadyWork::Answered { position, .. } if *position <= through))
                });
            }
            if let Some(wake) = remove_sponsored {
                work.ready.retain(
                    |ready| !matches!(ready, ReadyWork::Sponsored(pending) if pending == wake),
                );
            }
        }
        self.changed.notify_waiters();
    }

    pub async fn submit_prompt(&self, request: PromptRequest) -> Result<DurableSubmission> {
        self.submit_prompt_with_context(request, SubmissionContext::default())
            .await
    }

    pub(crate) async fn submit_prompt_with_context(
        &self,
        request: PromptRequest,
        context: SubmissionContext,
    ) -> Result<DurableSubmission> {
        validate_prompt_parts(&request.parts)?;
        if let Some(accepted) = self.existing_submission(&request, &context).await? {
            return Ok(accepted);
        }
        let (host, options) = self.for_foreground(&request.session, &context).await?;
        let host = host
            .for_fresh_image(&request, context.allow_wakeups, true)
            .await;
        let mut policy = host.submission_policy(&request, context.allow_wakeups)?;
        policy.selection_revision = context.selection_revision;
        policy.request_options = options;
        host.bind_editor(&mut policy, &request, &context)?;
        policy.allow_library_selection = context.allow_library_selection;
        policy.library_references = context.library_references;
        let result = async {
            let ticket = host
                .register_prompt(
                    request.clone(),
                    PromptAdmission::Identified,
                    policy,
                    context.initial_title.clone(),
                )
                .await?;
            prompt_acceptance(ticket.admission).await
        }
        .await;
        match result {
            Ok(accepted) => Ok(accepted),
            // An acceptance may have committed before the claim or response
            // failed. Re-read its identity and leave unclaimed input queued.
            Err(error) => self
                .existing_submission(&request, &context)
                .await?
                .ok_or(error),
        }
    }

    /// Bind the request to the editor surface the client named, under the
    /// same rules for a submitted and a queued request.
    fn bind_editor(
        &self,
        policy: &mut SubmissionPolicy,
        request: &PromptRequest,
        context: &SubmissionContext,
    ) -> Result<()> {
        let editor_endpoint = context.editor_endpoint.clone();
        let editor_svg_target = context.editor_svg_target.clone();
        if editor_svg_target.is_some() && (editor_endpoint.is_none() || context.allow_wakeups) {
            return Err(problem(
                ErrorKind::Unsupported,
                "svg_text_requires_attached_act",
            ));
        }
        if editor_endpoint.is_some()
            && (!policy.operating_regime.is_act()
                || !self.supports_editor_tools()
                || !(request.parts.iter().all(editor_observation::is_editor_text)
                    || (editor_svg_target.is_none()
                        && context.editor_tool_context_id.is_none()
                        && editor_observation::is_text_with_skills(&request.parts))))
        {
            return Err(problem(
                ErrorKind::Unsupported,
                "editor_surface_requires_workspace_act_text",
            ));
        }
        if context.editor_tool_context_id.is_some()
            && (editor_endpoint.is_none()
                || context.allow_wakeups
                || !request.parts.iter().any(
                    |part| matches!(part, PromptPart::Text { text } if !text.trim().is_empty()),
                )
                || !request
                    .parts
                    .iter()
                    .all(|part| matches!(part, PromptPart::Text { .. })))
        {
            return Err(problem(
                ErrorKind::Unsupported,
                "editor_tool_context_requires_attached_act_text",
            ));
        }
        if context.editor_browser_tools
            && (editor_endpoint.is_none() || !self.editor_surfaces.browser_tools_available())
        {
            return Err(problem(
                ErrorKind::Unsupported,
                "browser_tools_require_attached_act",
            ));
        }
        policy.editor_endpoint = editor_endpoint;
        policy.editor_presentation = context.editor_presentation;
        policy.editor_svg_target = editor_svg_target;
        policy.editor_tool_context_id = context.editor_tool_context_id.clone();
        policy.editor_browser_tools = context.editor_browser_tools;
        Ok(())
    }

    async fn existing_submission(
        &self,
        request: &PromptRequest,
        context: &SubmissionContext,
    ) -> Result<Option<DurableSubmission>> {
        let Some((view, follow_up)) = self
            .store
            .input_with_follow_up(request.session.clone(), request.id.clone())
            .await?
        else {
            return Ok(None);
        };
        if follow_up.is_some() {
            return Err(problem(ErrorKind::Conflict, "submission_input_changed"));
        }
        let StoredPrompt {
            request_options,
            allow_library_selection,
            unavailable_library_selection_requested,
            editor_browser_tools,
            editor_tool_context_id,
            ..
        } = lifecycle::check_input(&view.input, &request.parts)?;
        let settings = InputSettings::for_input(&view.input)?;
        settings.require_effort(request.effort, request.reasoning)?;
        if request_options.web_search != context.web_search {
            return Err(problem(
                ErrorKind::Conflict,
                "submission_web_search_changed",
            ));
        }
        if request
            .operating_regime
            .is_some_and(|regime| regime != settings.operating_regime)
        {
            return Err(problem(
                ErrorKind::Conflict,
                "submission_operating_regime_changed",
            ));
        }
        if settings.allow_wakeups != context.allow_wakeups {
            return Err(problem(
                ErrorKind::Conflict,
                "submission_wakeup_permission_changed",
            ));
        }
        if (allow_library_selection || unavailable_library_selection_requested)
            != context.allow_library_selection
        {
            return Err(problem(
                ErrorKind::Conflict,
                "submission_library_selection_changed",
            ));
        }
        if editor_tool_context_id != context.editor_tool_context_id {
            return Err(problem(
                ErrorKind::Conflict,
                "submission_editor_tool_context_changed",
            ));
        }
        // A matching context recovers the accepted input and its catalog even
        // if the current attachment no longer has the same browser lease.
        if editor_tool_context_id.is_none() && editor_browser_tools != context.editor_browser_tools
        {
            return Err(problem(
                ErrorKind::Conflict,
                "submission_browser_tools_changed",
            ));
        }
        Ok(Some(DurableSubmission {
            session: request.session.clone(),
            input: request.id.clone(),
            position: view.position,
            disposition: view.disposition,
        }))
    }

    pub async fn stop(
        &self,
        session: SessionId,
        turn: TurnId,
        request: ChangeId,
        expected_session: SessionRevision,
        expected_control: ControlRevision,
    ) -> Result<ControlReceipt> {
        self.owned_control(move |host| async move {
            let receipt = host
                .control_sponsorship(ControlRequest {
                    id: request,
                    session: session.clone(),
                    expected_revision: expected_session,
                    action: SessionControl::PauseAndCancel {
                        turn: turn.clone(),
                        expected: expected_control,
                    },
                })
                .await?;
            host.release_timer(&session, &turn).await;
            host.kick_stopped(session, turn).await;
            host.kick_sponsored_stop(&receipt).await;
            Ok(receipt.source)
        })
        .await
    }

    pub async fn configuration_inspect(&self) -> Result<ConfigurationInspection> {
        self.with_configuration(Configuration::inspect).await
    }

    pub async fn configuration_reload(
        &self,
        expected: Option<Fingerprint>,
    ) -> Result<ConfigurationSnapshot> {
        self.owned_control(move |host| async move {
            let admission = host.configuration_admission.clone().lock_owned().await;
            host.with_configuration(move |configuration| {
                let _admission = admission;
                configuration.reload(expected)
            })
            .await
        })
        .await
    }

    async fn with_configuration<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&Configuration) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let configuration = self
            .configuration
            .clone()
            .ok_or_else(|| problem(ErrorKind::Unavailable, "configuration_unavailable"))?;
        tokio::task::spawn_blocking(move || operation(&configuration))
            .await
            .map_err(|_| problem(ErrorKind::Uncertain, "configuration_worker_interrupted"))?
    }

    pub async fn cancel(&self, session: SessionId, turn: TurnId) -> Result<()> {
        let receipt = control(
            self,
            session.clone(),
            turn.clone(),
            ControlDirective::Cancel,
        )
        .await?;
        self.release_timer(&session, &turn).await;
        if let Some(receipt) = &receipt {
            self.kick_sponsored_stop(receipt).await;
        }
        Ok(())
    }

    pub async fn shutdown(&self) -> Result<()> {
        let deadline = tokio::time::Instant::now() + SHUTDOWN_TIMEOUT;
        let active = {
            let mut work = tokio::time::timeout_at(deadline, self.work.lock())
                .await
                .map_err(|_| problem(ErrorKind::Uncertain, "host_shutdown_timeout"))?;
            work.closed = true;
            self.predictions.close();
            if let Some(host_tools) = &self.host_tools {
                host_tools.close();
            }
            for timer in work.timers.values() {
                timer.cancel();
            }
            self.controls.close();
            work.active
                .iter()
                .map(|(session, run)| {
                    (
                        session.clone(),
                        run.turn.clone(),
                        run.admitted,
                        run.handle.clone(),
                    )
                })
                .collect::<Vec<_>>()
        };
        // Every chat process is stopped alongside the turns and waited for
        // within the same deadline.
        let processes = self.processes.shutdown(deadline.into_std());
        let turns = tokio::time::timeout_at(deadline, async {
            for (session, turn, admitted, _) in &active {
                if *admitted {
                    control(self, session.clone(), turn.clone(), ControlDirective::Pause).await?;
                }
            }
            if let Some(gg) = &self.gg_connection {
                gg.close();
            }
            loop {
                // notify_waiters wakes an existing Notified before its first poll.
                let changed = self.changed.notified();
                {
                    let work = self.work.lock().await;
                    if work.active.is_empty()
                        && self.workers.load(Ordering::Acquire) == 0
                        && self.controls.available_permits() == MAX_OWNED_CONTROLS
                    {
                        return if work.unverified {
                            Err(problem(ErrorKind::Uncertain, "host_turn_unverified"))
                        } else {
                            Ok(())
                        };
                    }
                }
                changed.await;
            }
        });
        let (result, processes) = tokio::join!(turns, processes);
        let renewal = if let Some(gg) = &self.gg_connection {
            gg.shutdown(deadline).await
        } else {
            Ok(())
        };
        match result {
            Ok(Ok(())) => processes.and(renewal),
            Ok(Err(error)) if error.kind == ErrorKind::Uncertain => Err(error),
            failure => {
                for (_, _, _, handle) in &active {
                    handle.abort();
                }
                let code = if failure.is_err() {
                    "host_shutdown_timeout"
                } else {
                    "host_shutdown_unverified"
                };
                Err(problem(ErrorKind::Uncertain, code))
            }
        }
    }

    fn execution(&self) -> Result<&Execution> {
        self.execution
            .as_deref()
            .ok_or_else(|| problem(ErrorKind::Unavailable, "provider_configuration_required"))
    }

    pub(crate) fn accepts_images(&self) -> bool {
        self.execution
            .as_ref()
            .is_some_and(|execution| execution.accepts_selected_png)
    }

    pub(crate) fn accepts_files(&self) -> bool {
        self.execution
            .as_ref()
            .is_some_and(|execution| execution.retained_inputs.is_some())
    }
}

impl From<GatewayChildBillingRef> for TurnLinkCursor {
    fn from(reference: GatewayChildBillingRef) -> Self {
        Self {
            session: reference.child_id,
            input: reference.input_id,
        }
    }
}

impl From<TurnLinkCursor> for GatewayChildBillingRef {
    fn from(cursor: TurnLinkCursor) -> Self {
        Self {
            child_id: cursor.session,
            input_id: cursor.input,
        }
    }
}

impl Execution {
    fn context_limits(
        &self,
        configuration: &ConfigurationSnapshot,
    ) -> grida_agent_master::compaction::ContextLimits {
        let model_window =
            self.context_window_tokens
                .or_else(|| match &self.authorization.credential {
                    Credential::Http(transport) => {
                        transport.verified_context_window(&self.config.model)
                    }
                    _ => None,
                });
        grida_agent_master::compaction::ContextLimits::resolve(
            &configuration.defaults(),
            model_window,
        )
    }

    /// A retained receipt without a selector predates runtime model bindings.
    /// Compare it with the historical mapping of the same connection type.
    fn matches_model_binding(&self, captured: Option<&SupervisedModel>) -> bool {
        let legacy = |wire: &ModelId| match &self.authorization.credential {
            Credential::SupervisedChatGpt(_) => {
                crate::chatgpt_subscription::legacy_subscription_selector(&self.config.model)
                    .as_ref()
                    == Some(wire)
            }
            _ => &self.config.model == wire,
        };
        match (&self.model_binding, captured) {
            (Some(actual), Some(captured)) => actual == captured,
            (Some(binding), None) => legacy(&binding.selector),
            (None, Some(binding)) => {
                legacy(&binding.selector) && self.accepts_selected_png == binding.image_input
            }
            (None, None) => true,
        }
    }

    fn subscription_provider_for_capture(&self, image_input: bool) -> Option<Arc<dyn Provider>> {
        if image_input {
            None
        } else {
            self.legacy_subscription_provider.clone()
        }
    }

    fn subscription_provider_for_request(
        &self,
        request: &agent_kit_core::inference::PreparedRequest,
    ) -> Option<Arc<dyn Provider>> {
        self.legacy_subscription_provider
            .as_ref()
            .filter(|provider| {
                provider
                    .capabilities(&request.request().model)
                    .is_ok_and(|capabilities| &capabilities == request.capabilities())
            })
            .cloned()
    }

    fn supports_reasoning(&self, level: agent_kit_core::inference::ReasoningEffort) -> bool {
        self.provider
            .capabilities(&self.config.model)
            .is_ok_and(|capabilities| capabilities.reasoning.contains(&level))
    }

    fn new(
        state_dir: &Path,
        options: ProviderOptions,
        supervised: Option<crate::SupervisedProvider>,
        retained_inputs: Option<Arc<retained_inputs::RetainedInputs>>,
    ) -> Result<Self> {
        Self::with_transport(state_dir, options, supervised, retained_inputs, |http| http)
    }

    fn with_transport(
        state_dir: &Path,
        options: ProviderOptions,
        supervised: Option<crate::SupervisedProvider>,
        retained_inputs: Option<Arc<retained_inputs::RetainedInputs>>,
        bind: impl FnOnce(Arc<HttpTransport>) -> Arc<dyn StreamingTransport>,
    ) -> Result<Self> {
        let model_binding = supervised
            .as_ref()
            .and_then(|supervisor| supervisor.model_binding.clone());
        let transport = Arc::new(HttpTransport::new(state_dir, &options, supervised)?);
        let dispatch = bind(transport.clone());
        let wire_model = model_binding
            .as_ref()
            .map(|binding| binding.selector.clone());
        let configuration = match &wire_model {
            Some(wire) if wire != &options.model => {
                Fingerprint::of(&(transport.selection(), "wire-model-v1", wire))?
            }
            _ => transport.selection(),
        };
        let binding = transport.binding().clone();
        let mut capabilities = text_capabilities(options.protocol.as_str())?;
        if options.reasoning {
            capabilities.reasoning = agent_kit_core::inference::ReasoningEffort::ALL
                .into_iter()
                .collect();
        }
        let compatible_png = model_binding.as_ref().map_or_else(
            || transport.accepts_compatible_png(&options.model),
            |binding| binding.image_input && transport.supports_openrouter_png(),
        );
        let gemini_flash = transport.is_reviewed_gemini_flash();
        let responses_png =
            model_binding.is_none() && transport.accepts_responses_png(&options.model);
        let image_profile = if responses_png {
            Some("responses-image-tools-v1")
        } else if compatible_png {
            Some("openrouter-png-tools-v1")
        } else if gemini_flash {
            Some("gemini-flash-png-v1")
        } else {
            None
        };
        let images = if let Some(profile) = image_profile.filter(|_| retained_inputs.is_some()) {
            capabilities.revision = BindingId::new(profile)?;
            capabilities.input_modalities.insert(Modality::Image);
            retained_inputs.clone()
        } else {
            None
        };
        // Tool results carry images on Responses and on compatible routes
        // that resolve retained PNG tool results.
        let tool_result_images = images.is_some() && (responses_png || compatible_png);
        let compatible_tool_images = compatible_png && images.is_some();
        let image_resolver = images.as_ref().map(|images| {
            let images = images.clone();
            Arc::new(move |media: &agent_kit_core::messages::MediaRef, maximum| {
                images.resolve(media, maximum)
            }) as Arc<agent_kit_providers::InputImageResolver>
        });
        let provider: Arc<dyn Provider> = match options.protocol {
            ProviderProtocol::OpenAiCompatible => {
                let provider = OpenAiCompatible::with_image_resolver(
                    binding.clone(),
                    BTreeMap::from([(
                        options.model.clone(),
                        ModelProfile {
                            wire_model: wire_model.clone(),
                            capabilities,
                            output_limit: match options.compatible_output_limit_field {
                                Some(CompatibleOutputLimitField::MaxTokens) => {
                                    OutputLimitField::Tokens
                                }
                                Some(CompatibleOutputLimitField::MaxCompletionTokens) | None => {
                                    OutputLimitField::CompletionTokens
                                }
                            },
                            include_usage: true,
                            reasoning_field: if transport.reasoning_object() {
                                agent_kit_providers::ReasoningField::Object
                            } else {
                                agent_kit_providers::ReasoningField::Effort
                            },
                        },
                    )]),
                    dispatch,
                    PROVIDER_LIMITS,
                    image_resolver,
                )?;
                Arc::new(if compatible_tool_images {
                    provider.with_retained_png_tool_results()
                } else {
                    provider
                })
            }
            ProviderProtocol::Anthropic => Arc::new(Anthropic::new(
                binding.clone(),
                BTreeMap::from([(options.model.clone(), capabilities)]),
                dispatch,
                PROVIDER_LIMITS,
            )?),
            ProviderProtocol::Responses => Arc::new(Responses::with_image_resolver(
                binding.clone(),
                transport.replay_binding().cloned().ok_or_else(|| {
                    problem(ErrorKind::InvalidState, "provider_replay_binding_missing")
                })?,
                ResponsesEndpoint::Api,
                BTreeMap::from([(
                    options.model.clone(),
                    ResponsesProfile {
                        capabilities,
                        wire_model: wire_model.unwrap_or_else(|| options.model.clone()),
                        reasoning_effort: None,
                    },
                )]),
                dispatch,
                PROVIDER_LIMITS,
                image_resolver,
            )?),
            ProviderProtocol::Gemini => Arc::new(Gemini::with_image_resolver(
                binding.clone(),
                transport.replay_binding().cloned().ok_or_else(|| {
                    problem(ErrorKind::InvalidState, "provider_replay_binding_missing")
                })?,
                BTreeMap::from([(
                    options.model.clone(),
                    GeminiProfile {
                        capabilities,
                        requires_tool_signatures: gemini_flash,
                    },
                )]),
                dispatch,
                PROVIDER_LIMITS,
                image_resolver,
            )?),
        };
        let mut execution = Self::compose(
            configuration,
            options.model,
            Some(options.max_output_tokens),
            provider,
            binding,
            Credential::Http(transport),
        )?;
        execution.model_binding = model_binding;
        execution.accepts_selected_png = images.is_some();
        execution.image_tools = images;
        execution.tool_result_images = tool_result_images;
        execution.legacy_tool_result_images = tool_result_images;
        Ok(execution)
    }

    fn new_gg(
        options: GgOptions,
        scope: Fingerprint,
        binding: ProviderBinding,
        transport: Arc<dyn StreamingTransport>,
        credential: Credential,
        retained_inputs: Option<Arc<retained_inputs::RetainedInputs>>,
    ) -> Result<Self> {
        let configuration = Fingerprint::of(&("gg-chat-selection-v1", scope, &options.model))?;
        let images = retained_inputs.filter(|_| match &credential {
            Credential::Gg(connection) => connection.accepts_retained_png(&options.model),
            Credential::SupervisedGg(connection) => connection.accepts_retained_png(&options.model),
            _ => false,
        });
        let mut capabilities = text_capabilities("gg")?;
        let image_resolver = images.as_ref().map(|images| {
            let images = images.clone();
            Arc::new(move |media: &agent_kit_core::messages::MediaRef, maximum| {
                images.resolve(media, maximum)
            }) as Arc<agent_kit_providers::InputImageResolver>
        });
        if image_resolver.is_some() {
            capabilities.revision = BindingId::new("gg-selected-png-v1")?;
            capabilities.input_modalities.insert(Modality::Image);
        }
        let profile = ModelProfile {
            wire_model: None,
            capabilities,
            output_limit: OutputLimitField::CompletionTokens,
            include_usage: true,
            reasoning_field: Default::default(),
        };
        let spending_profile = Arc::new(spending::ProviderProfile {
            binding: binding.clone(),
            model: options.model.clone(),
            profile: profile.clone(),
            images: image_resolver.clone(),
        });
        let provider = OpenAiCompatible::with_image_resolver(
            binding.clone(),
            BTreeMap::from([(options.model.clone(), profile)]),
            transport,
            PROVIDER_LIMITS,
            image_resolver,
        )?
        .with_retained_png_tool_results()
        // The first-party chat route uses this typed rejection only for
        // its pre-dispatch throttle. Downstream 429s have a different type.
        .with_admission_rate_limit_evidence();
        let mut execution = Self::compose(
            configuration,
            options.model,
            Some(options.max_output_tokens),
            Arc::new(provider),
            binding,
            credential,
        )?;
        execution.accepts_selected_png = images.is_some();
        execution.tool_result_images = images.is_some();
        execution.image_tools = images;
        execution.spending_profile = Some(spending_profile);
        Ok(execution)
    }

    fn new_chatgpt(
        model: ModelId,
        connection: Arc<crate::chatgpt_subscription::SupervisedChatGpt>,
        images: Option<Arc<retained_inputs::RetainedInputs>>,
    ) -> Result<Self> {
        let configuration = Fingerprint::of(&(
            "chatgpt-subscription-selection-v1",
            &connection.replay_binding,
            &model,
        ))?;
        // Existing inputs captured the canonical selection and the compiled selector.
        // Preserve their fingerprint only when the exact historical mapping agrees.
        let model_binding = connection.model_binding().cloned();
        let wire_model = model_binding.as_ref().map(|binding| &binding.selector);
        let configuration = if wire_model.is_some()
            && crate::chatgpt_subscription::legacy_subscription_selector(&model).as_ref()
                != wire_model
        {
            Fingerprint::of(&(configuration, "wire-model-v1", &wire_model))?
        } else {
            configuration
        };
        let images = images.filter(|_| {
            model_binding
                .as_ref()
                .is_none_or(|binding| binding.image_input)
        });
        let binding = connection.binding.clone();
        let legacy_profile = ResponsesProfile {
            capabilities: ModelCapabilities {
                reasoning: agent_kit_core::inference::ReasoningEffort::ALL
                    .into_iter()
                    .collect(),
                ..text_capabilities("chatgpt-subscription")?
            },
            wire_model: connection.wire_model.clone(),
            reasoning_effort: Some(agent_kit_providers::ResponsesReasoningEffort::Medium),
        };
        let legacy = Arc::new(Responses::new(
            binding.clone(),
            connection.replay_binding.clone(),
            ResponsesEndpoint::Restricted,
            BTreeMap::from([(model.clone(), legacy_profile.clone())]),
            connection.clone(),
            PROVIDER_LIMITS,
        )?);
        let provider: Arc<dyn Provider> = if let Some(images) = &images {
            let mut profile = legacy_profile;
            profile.capabilities.revision = BindingId::new("chatgpt-subscription-image-tools-v1")?;
            profile
                .capabilities
                .input_modalities
                .insert(Modality::Image);
            let images = images.clone();
            Arc::new(Responses::with_image_resolver(
                binding.clone(),
                connection.replay_binding.clone(),
                ResponsesEndpoint::RestrictedImages,
                BTreeMap::from([(model.clone(), profile)]),
                connection.clone(),
                PROVIDER_LIMITS,
                Some(Arc::new(move |media, maximum| {
                    images.resolve(media, maximum)
                })),
            )?)
        } else {
            legacy.clone()
        };
        let mut execution = Self::compose(
            configuration,
            model,
            None,
            provider,
            binding,
            Credential::SupervisedChatGpt(connection),
        )?;
        execution.model_binding = model_binding;
        execution.legacy_subscription_provider =
            images.as_ref().map(|_| legacy as Arc<dyn Provider>);
        execution.accepts_selected_png = images.is_some();
        execution.tool_result_images = images.is_some();
        execution.image_tools = images;
        Ok(execution)
    }

    fn compose(
        configuration: Fingerprint,
        model: ModelId,
        max_output_tokens: Option<u64>,
        provider: Arc<dyn Provider>,
        binding: ProviderBinding,
        credential: Credential,
    ) -> Result<Self> {
        let inference = GrantSelection {
            authority: binding.authority,
            grants: Vec::new(),
        };
        let owner = match &credential {
            Credential::Http(_) => Fingerprint::of(&"local-credential-owner-v1")?,
            Credential::Gg(connection) => Fingerprint::of(&("gg-owner-v1", connection.scope))?,
            Credential::SupervisedGg(connection) => {
                Fingerprint::of(&("gg-owner-v1", connection.scope))?
            }
            Credential::SupervisedChatGpt(connection) => {
                Fingerprint::of(&("chatgpt-owner-v1", &connection.replay_binding))?
            }
        };
        let questions = Arc::new(questions::QuestionAccess::new()?);
        let provider_id = binding.provider.clone();
        let authorization = Arc::new(ExecutionAuthority {
            inference: inference.clone(),
            questions: questions.clone(),
            credential,
        });
        let runtime = Runtime::new(ExecutionServices {
            providers: BTreeMap::from([(binding.provider, provider.clone())]),
            tools: Inventory::new().snapshot(&[])?,
            authority: authorization.clone(),
            gate: authorization.clone(),
            limits: ExecutionLimits {
                max_operations: MAX_TURN_OPERATIONS,
                max_concurrent_inferences: MAX_ACTIVE_RUNS,
                // An observing parent must not monopolize the only tool slot
                // while independently owned children need tools to finish.
                max_concurrent_tools: MAX_ACTIVE_RUNS,
                max_output_bytes: 512 * 1024,
                operation_timeout: MODEL_TIMEOUT,
                observer_capacity: UPDATE_CAPACITY,
            },
        })?;
        Ok(Self {
            configuration,
            model_binding: None,
            context_window_tokens: None,
            provider_id,
            owner,
            runtime,
            gateway_billing: true,
            config: MasterConfig {
                model,
                instructions: grida_agent_master::CORE_INSTRUCTIONS.to_owned(),
                max_steps: MAX_TURN_STEPS,
                max_output_tokens,
                reasoning: Default::default(),
                request_options: Default::default(),
            },
            provider,
            legacy_subscription_provider: None,
            spending_profile: None,
            authority: MasterAuthority {
                inference,
                tools: BTreeMap::new(),
            },
            authorization,
            questions,
            accepts_selected_png: false,
            image_tools: None,
            tool_result_images: false,
            legacy_tool_result_images: false,
            retained_inputs: None,
        })
    }
}

fn text_capabilities(protocol: &str) -> Result<ModelCapabilities> {
    Ok(ModelCapabilities {
        revision: BindingId::new(format!("{protocol}-text-tools-v1"))?,
        input_modalities: [Modality::Text].into_iter().collect(),
        json_tools: true,
        text_tools: false,
        max_output_tokens: None,
        reasoning: Default::default(),
    })
}

enum Credential {
    Http(Arc<HttpTransport>),
    Gg(Arc<GgConnection>),
    SupervisedGg(Arc<crate::gg::SupervisedGg>),
    SupervisedChatGpt(Arc<crate::chatgpt_subscription::SupervisedChatGpt>),
}

struct ExecutionAuthority {
    inference: GrantSelection,
    questions: Arc<questions::QuestionAccess>,
    credential: Credential,
}

impl AuthorityValidator for ExecutionAuthority {
    fn validate(&self, request: AuthorityRequest) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            if self.questions.accepts(&request.selection) {
                return Ok(());
            }
            if request.selection != self.inference {
                return Err(problem(
                    ErrorKind::Unavailable,
                    "provider_authority_unavailable",
                ));
            }
            match &self.credential {
                Credential::Http(transport) => transport.validate_credential().await,
                Credential::Gg(connection) => connection.ensure_current().await,
                Credential::SupervisedGg(connection) => connection.validate(),
                Credential::SupervisedChatGpt(connection) => connection.validate(),
            }
        })
    }
}

impl ToolGate for ExecutionAuthority {
    fn decide(
        &self,
        admission: ToolAdmission,
        context: AdmissionContext,
    ) -> BoxFuture<'_, Result<ToolDecision>> {
        self.questions.decide(admission, context)
    }
}

#[allow(clippy::too_many_arguments)]
async fn drive(
    store: Arc<SqliteStore>,
    master: Master,
    opened: agent_kit_runtime::OpenedTurn,
    input: Vec<Message>,
    updates: broadcast::Sender<TurnUpdate>,
    live: Option<broadcast::Sender<live::LiveUpdate>>,
    activity: Arc<subagent_activity::State>,
    ordering: Arc<activity_order::State>,
    parent: Option<activity_order::Parent>,
) -> Result<RunResult> {
    let agent_kit_runtime::OpenedTurn { turn, mut observer } = opened;
    let initial = observer.snapshot();
    let binding = initial.state.binding().clone();
    let activity_order = ordering.clone();
    let mut ordering =
        activity_order::Publisher::new(ordering, binding.clone(), parent, &initial.state);
    let mut live = live.map(|sender| live::Publisher::new(sender, &initial.state));
    drop(initial);
    let mut publish = |update, observer: &agent_kit_runtime::TurnObserver| {
        if let TurnUpdate::Inference { operation, .. } | TurnUpdate::Operation { operation, .. } =
            &update
            && !observer.inspect_operation(operation, |record| {
                live::publishes_operation(&record.record.input)
            })
        {
            return;
        }
        activity.update(&binding, &update);
        ordering.update(&update);
        if let Some(live) = &mut live {
            live.update(&update);
            if let TurnUpdate::Snapshot(view) = &update {
                live.compactions(&view.state, &activity_order);
            }
        }
        let _ = updates.send(update);
    };
    let mut observer_open = true;
    let outcome = {
        let run = master.run(turn, input);
        tokio::pin!(run);
        loop {
            tokio::select! {
                outcome = &mut run => break outcome,
                update = observer.next(), if observer_open => match update {
                    Some(update) => publish(update, &observer),
                    None => observer_open = false,
                }
            }
        }
    };
    // Turn-bound tools retain the publisher while they are offered by Master.
    drop(master);
    // The turn controller releases its publishers on return. Forward their
    // buffered updates before publishing the terminal result to the client.
    if observer_open {
        while let Some(update) = observer.next().await {
            publish(update, &observer);
        }
    }
    match outcome? {
        MasterOutcome::Settled(receipt) => {
            if receipt.record.binding != binding {
                return Err(problem(
                    ErrorKind::Conflict,
                    "driver_receipt_binding_mismatch",
                ));
            }
            let outcome = receipt.outcome.clone();
            store.verify(CommitReceipt::Settled(receipt)).await?;
            Ok(RunResult::Settled(outcome))
        }
        MasterOutcome::Suspended(receipt) => {
            if receipt.record.binding != binding {
                return Err(problem(
                    ErrorKind::Conflict,
                    "driver_receipt_binding_mismatch",
                ));
            }
            store.verify(CommitReceipt::Suspended(receipt)).await?;
            let state = observer.snapshot().state;
            if state.controls().admits_work() {
                let questions = questions::pending(&state)?;
                let approvals: Vec<_> = permissions::pending_approvals(&state)?
                    .approvals
                    .into_iter()
                    .filter(|approval| !approval.reviewing)
                    .collect();
                let library_selections = library::pending(&state)?.selections;
                if !questions.questions.is_empty()
                    || !approvals.is_empty()
                    || !library_selections.is_empty()
                {
                    return Ok(RunResult::InputRequired(PendingInteractions {
                        questions,
                        approvals,
                        library_selections,
                    }));
                }
            }
            Ok(RunResult::Suspended)
        }
    }
}

async fn control(
    host: &Host,
    session: SessionId,
    turn: TurnId,
    directive: ControlDirective,
) -> Result<Option<OperationPairReceipt>> {
    for _ in 0..4 {
        let session_view = host.store.inspect(session.clone()).await?;
        let turn_view = host
            .store
            .inspect_turn(session.clone(), turn.clone())
            .await?;
        // A worker can still be releasing its lease after durable suspension.
        // Host shutdown preserves the recorded pause state of that waiting task.
        if matches!(turn_view.disposition, TurnDisposition::Settled)
            || (directive == ControlDirective::Cancel && turn_view.controls.cancelled)
            || (directive == ControlDirective::Pause
                && (turn_view.disposition == TurnDisposition::Suspended
                    || turn_view.controls.paused
                    || turn_view.controls.cancelled))
        {
            return Ok(None);
        }
        if session_view
            .current
            .as_ref()
            .map(|current| &current.binding.turn)
            != Some(&turn)
        {
            return Err(problem(ErrorKind::Conflict, "control_turn_changed"));
        }
        let result = host
            .control_sponsorship(agent_kit_sessions::ControlRequest {
                id: change_id()?,
                session: session.clone(),
                expected_revision: session_view.revision,
                action: SessionControl::Turn {
                    turn: turn.clone(),
                    expected: turn_view.controls.revision,
                    directive,
                },
            })
            .await;
        match result {
            Ok(receipt) => return Ok(Some(receipt)),
            Err(error) if error.kind == ErrorKind::Conflict => continue,
            Err(error) => return Err(error),
        }
    }
    Err(problem(ErrorKind::Conflict, "control_revision_changed"))
}

fn require_idle(view: &SessionView) -> Result<()> {
    if view.admission_paused {
        return Err(problem(ErrorKind::InvalidState, "session_admission_paused"));
    }
    if view.current.is_some() {
        return Err(problem(
            ErrorKind::InvalidState,
            "session_turn_requires_recovery",
        ));
    }
    Ok(())
}

fn new_claim(
    session: SessionId,
    turn: TurnId,
    revision: SessionRevision,
    inputs: Vec<ChangeId>,
) -> Result<ClaimRequest> {
    Ok(ClaimRequest {
        id: change_id()?,
        session,
        expected_revision: revision,
        selection: TurnSelection::New { turn, inputs },
    })
}

fn encode_stored_prompt(prompt: &StoredPrompt) -> Result<Envelope> {
    encode(INPUT_SCHEMA, INPUT_VERSION, prompt)
}

/// Whether a payload is an input this host stored.
fn is_stored_input(payload: &Envelope) -> bool {
    payload.schema().as_str() == INPUT_SCHEMA && payload.version() == INPUT_VERSION
}

fn decode_input<T: serde::de::DeserializeOwned>(input: &Submission) -> Result<T> {
    serde_json::from_slice(input.payload.bytes())
        .map_err(|_| problem(ErrorKind::InvalidState, "invalid_submission"))
}

pub(crate) fn validate_prompt_parts(parts: &[PromptPart]) -> Result<()> {
    attachment_batch::check_count(parts)?;
    message_context::validate_client_display_parts(parts)?;
    for part in parts {
        match part {
            PromptPart::SelectedImage { selection } => {
                selection.validate()?;
            }
            PromptPart::FileReference { reference } => {
                reference
                    .validate()
                    .map_err(|code| problem(ErrorKind::InvalidInput, code))?;
            }
            PromptPart::RetainedImage { .. } | PromptPart::PreparedImage { .. } => {
                return Err(problem(
                    ErrorKind::InvalidInput,
                    "retained_image_not_supplied",
                ));
            }
            PromptPart::RetainedFile { .. } => {
                return Err(problem(
                    ErrorKind::InvalidInput,
                    "retained_file_not_supplied",
                ));
            }
            _ => {}
        }
    }
    validate_prompt_record(parts)
}

fn validate_prompt_record(parts: &[PromptPart]) -> Result<()> {
    if parts.is_empty() || parts.len() > MAX_PROMPT_PARTS {
        return Err(problem(ErrorKind::InvalidInput, "invalid_prompt_parts"));
    }
    editor_observation::validate_parts(parts)?;
    message_context::validate_parts(parts)?;
    let metadata: Vec<_> = parts
        .iter()
        .filter(|part| {
            !matches!(
                part,
                PromptPart::Image { .. }
                    | PromptPart::SelectedImage { .. }
                    | PromptPart::File { .. }
            )
        })
        .collect();
    let bytes = serde_json::to_vec(&metadata)
        .map_err(|_| problem(ErrorKind::InvalidInput, "prompt_encoding_failed"))?;
    if bytes.len() > MAX_PROMPT_BYTES {
        return Err(problem(ErrorKind::LimitExceeded, "prompt_too_large"));
    }
    Ok(())
}

fn prompt_message_id(id: &ChangeId) -> Result<MessageId> {
    MessageId::new(format!(
        "{}/{:x}",
        grida_agent_master::conversation_seed::AUTHORED_INPUT_PREFIX,
        uuid::Uuid::from_bytes(
            Fingerprint::of(id)?.bytes()[..16]
                .try_into()
                .expect("fingerprint prefix"),
        )
    ))
}

fn prompt_input(id: &ChangeId, parts: &[PromptPart]) -> Result<Vec<Message>> {
    prompt_input_with_predecessor(id, parts, None)
}

pub(super) fn preceding_turn_fingerprint(
    session: &SessionId,
    turn: &TurnId,
) -> Result<Fingerprint> {
    Fingerprint::of(&("preceding-settled-turn", session, turn))
}

fn settled_predecessor(view: &SessionView) -> Result<Option<Fingerprint>> {
    if view.current.is_some() || !view.queued.is_empty() {
        return Ok(None);
    }
    view.latest
        .as_ref()
        .filter(|turn| turn.disposition == TurnDisposition::Settled)
        .map(|turn| preceding_turn_fingerprint(&view.session, &turn.binding.turn))
        .transpose()
}

fn prompt_input_with_predecessor(
    id: &ChangeId,
    parts: &[PromptPart],
    preceding_turn: Option<Fingerprint>,
) -> Result<Vec<Message>> {
    validate_prompt_record(parts)?;
    let content = parts
        .iter()
        .filter(|part| {
            !matches!(
                part,
                PromptPart::EditorObservation { .. } | PromptPart::MessageContext { .. }
            )
        })
        .map(|part| {
            Ok(match part {
                PromptPart::Text { text } => Content::Text(text.clone()),
                PromptPart::EditorObservation { .. } => unreachable!("separate observation"),
                PromptPart::MessageContext { .. } => unreachable!("separate context contribution"),
                reference @ PromptPart::ResourceLink { .. } => {
                    // A reference is context supplied by the user. It is neither
                    // imported nor granted filesystem or network authority here.
                    Content::Text(serde_json::to_string(reference).expect("serializable reference"))
                }
                PromptPart::Skill { reference } => {
                    Content::Text(format!("\n\nSelected skill {}.", reference.name()))
                }
                PromptPart::Image { .. } | PromptPart::SelectedImage { .. } => {
                    return Err(problem(
                        ErrorKind::InvalidInput,
                        "image_input_requires_acceptance",
                    ));
                }
                PromptPart::RetainedImage { asset } => Content::Media(images::media(asset)?),
                PromptPart::PreparedImage { image } => Content::Media(images::raster_media(image)?),
                PromptPart::File { .. } => {
                    return Err(problem(
                        ErrorKind::InvalidInput,
                        "file_input_requires_acceptance",
                    ));
                }
                PromptPart::RetainedFile { work } => {
                    Content::Media(retained_file::media(work.asset())?)
                }
                PromptPart::FileReference { reference } => {
                    Content::Media(file_references::media(reference)?)
                }
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let supplied_context = message_context::context(parts);
    let mut messages = vec![Message {
        id: prompt_message_id(id)?,
        role: Role::User,
        phase: None,
        content,
        provenance: Provenance {
            source: supplied_context
                .map_or("native-client", |_| message_context::SUPPLIED_SOURCE)
                .into(),
            kind: ProvenanceKind::Supplied,
            fingerprint: preceding_turn,
        },
    }];
    if let Some(context) = supplied_context {
        messages.push(context.model_message(&messages[0].id)?);
    }
    if let Some(observation) = parts.iter().find_map(|part| match part {
        PromptPart::EditorObservation { observation } => Some(observation),
        _ => None,
    }) {
        messages.push(observation.message(id)?);
    }
    Ok(messages)
}

fn session_configuration(view: &SessionView) -> Result<SessionConfiguration> {
    decode_session_configuration(&view.configuration)
}

fn decode_session_configuration(config: &Envelope) -> Result<SessionConfiguration> {
    if config.schema().as_str() != SESSION_SCHEMA || config.version() != SESSION_VERSION {
        return Err(problem(
            ErrorKind::Unsupported,
            "unsupported_session_configuration",
        ));
    }
    let configuration: SessionConfiguration = serde_json::from_slice(config.bytes())
        .map_err(|_| problem(ErrorKind::InvalidState, "invalid_session_configuration"))?;
    if let Some(subagent) = &configuration.subagent {
        subagent.validate()?;
    }
    if configuration.subagent.is_some() && configuration.side.is_some() {
        return Err(problem(
            ErrorKind::InvalidState,
            "invalid_session_configuration",
        ));
    }
    Ok(configuration)
}

fn canonical_workspace(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() {
        return Err(problem(
            ErrorKind::InvalidInput,
            "workspace_must_be_absolute",
        ));
    }
    let canonical = path
        .canonicalize()
        .map_err(|_| problem(ErrorKind::Unavailable, "workspace_unavailable"))?;
    if !canonical.is_dir() {
        return Err(problem(
            ErrorKind::InvalidInput,
            "workspace_must_be_directory",
        ));
    }
    Ok(canonical)
}

fn prepare_state_dir(path: &Path) -> Result<()> {
    let mut directory = std::fs::DirBuilder::new();
    directory.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory
        .create(path)
        .map_err(|_| problem(ErrorKind::Unavailable, "state_directory_unavailable"))
}

fn encode(schema: &str, version: u32, value: &(impl Serialize + ?Sized)) -> Result<Envelope> {
    Envelope::new(
        SchemaId::new(schema)?,
        version,
        serde_json::to_vec(value)
            .map_err(|_| problem(ErrorKind::InvalidInput, "host_record_encoding_failed"))?,
    )
}

pub fn change_id() -> Result<ChangeId> {
    ChangeId::new(uuid())
}

fn uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn problem(kind: ErrorKind, code: &'static str) -> Error {
    Error::new(kind, code)
}
