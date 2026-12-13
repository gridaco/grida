//! The harness observes one native session through the ACP v1 SDK.

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::{
    ClientCapabilities, ContentBlock, InitializeRequest, LoadSessionRequest, NewSessionRequest,
};
use agent_client_protocol::{Agent, Error, Result, UntypedMessage};
use grida_agent::host::{SelectionEffort, SelectionSnapshot};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::time::Duration;
use uuid::Uuid;

pub const WINDOW: &str = "co.grida/session/transcript-window";
pub const LIVE: &str = "co.grida/session/updates";
pub const COMPACTION: &str = "co.grida/session/compaction-items";
pub const LIFECYCLE: &str = "co.grida/session/lifecycle";
pub const COMPACT_START: &str = "compact/start";
const TURN_SUMMARY: &str = "co.grida/session/turn-summary";
const FOLLOW_UP: &str = "co.grida/session/follow-up";
const INPUT: &str = "co.grida/session/input";
const SELECTION: &str = "co.grida/session/selection";
const EFFORT: &str = "co.grida/session/effort";
const MAX_SUMMARY_BYTES: usize = 8 * 1024;

const CAPABILITIES: &[&str] = &[
    WINDOW,
    LIVE,
    COMPACTION,
    LIFECYCLE,
    "co.grida/session/activity-order",
    "co.grida/session/snapshot",
    "co.grida/session/submit",
    "co.grida/session/enqueue",
    "co.grida/session/resume-queue",
    "co.grida/session/compact/start",
    "co.grida/session/queue-actions",
    "co.grida/session/queued-input-image-chunks",
    "co.grida/session/questions-v2",
    "co.grida/session/answer-question-v2",
];
const TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone)]
pub struct Session {
    connection: ConnectionTo<Agent>,
    pub id: String,
    workspace: PathBuf,
    turn_summary: bool,
    follow_up: bool,
    selection: bool,
    effort: bool,
}

impl Session {
    pub fn workspace(&self) -> &Path {
        &self.workspace
    }

    pub async fn attach(
        connection: ConnectionTo<Agent>,
        workspace: PathBuf,
        id: Option<String>,
    ) -> Result<Self> {
        let capabilities = ClientCapabilities::new().meta(
            CAPABILITIES
                .iter()
                .chain([&TURN_SUMMARY, &FOLLOW_UP, &INPUT, &SELECTION, &EFFORT])
                .map(|capability| (capability.to_string(), json!(1)))
                .collect::<Map<_, _>>(),
        );
        let initialized = bounded(
            connection
                .send_request(
                    InitializeRequest::new(ProtocolVersion::V1).client_capabilities(capabilities),
                )
                .block_task(),
        )
        .await?;
        if initialized.protocol_version != ProtocolVersion::V1 {
            return Err(failure("The host does not speak ACP v1"));
        }
        let supports = |capability: &str| {
            initialized
                .agent_capabilities
                .meta
                .as_ref()
                .and_then(|meta| meta.get(capability))
                .and_then(Value::as_u64)
                == Some(1)
        };
        for capability in CAPABILITIES {
            if !supports(capability) {
                return Err(failure(format!("The host does not offer {capability} v1")));
            }
        }
        let id = if let Some(id) = id {
            bounded(
                connection
                    .send_request(
                        LoadSessionRequest::new(id.clone(), workspace.clone())
                            .meta(Map::from_iter([(WINDOW.into(), json!({"kind":"attach"}))])),
                    )
                    .block_task(),
            )
            .await?;
            id
        } else {
            bounded(
                connection
                    .send_request(NewSessionRequest::new(workspace.clone()))
                    .block_task(),
            )
            .await?
            .session_id
            .0
            .to_string()
        };
        Ok(Self {
            connection,
            id,
            workspace,
            turn_summary: supports(TURN_SUMMARY),
            follow_up: supports(FOLLOW_UP) && supports(INPUT),
            selection: supports(SELECTION),
            effort: supports(EFFORT),
        })
    }

    pub async fn input_settings(&self) -> Result<InputSettings> {
        if !self.selection {
            return Ok(InputSettings::Launch);
        }
        let saved = self
            .request(
                "selection",
                &json!({"cwd":self.workspace,"sessionId":self.id}),
            )
            .await?;
        InputSettings::for_session(&self.id, saved, self.effort)
    }

    pub async fn closed(&self) {
        self.connection.incoming_closed().await;
    }

    pub async fn replay(&self, request: &str) -> Result<Value> {
        let response = bounded(
            self.connection
                .send_request(
                    LoadSessionRequest::new(self.id.clone(), self.workspace.clone()).meta(
                        Map::from_iter([(
                            WINDOW.into(),
                            json!({"kind":"read","requestId": request}),
                        )]),
                    ),
                )
                .block_task(),
        )
        .await?;
        response
            .meta
            .and_then(|mut meta| meta.remove(WINDOW))
            .filter(|meta| meta["requestId"] == request)
            .ok_or_else(|| failure("The host returned an unrelated transcript window"))
    }

    pub async fn snapshot(&self) -> Result<Snapshot> {
        let mut snapshot: Snapshot = self
            .request("snapshot", &json!({"sessionId":self.id}))
            .await?;
        if snapshot.session_id != self.id {
            return Err(failure("The host returned an unrelated session snapshot"));
        }
        if !self.follow_up {
            snapshot.steer_target = None;
        }
        Ok(snapshot)
    }

    pub async fn turn_summary(&self, expected: &SettledTurn) -> Result<Option<TurnSummary>> {
        if !self.turn_summary {
            return Ok(None);
        }
        let summary: TurnSummary = self
            .request(
                "turn-summary",
                &json!({"sessionId":self.id,"turnId":expected.turn_id}),
            )
            .await?;
        if summary.turn_id != expected.turn_id
            || Some(summary.status.as_str()) != expected.status.as_deref()
            || summary.text.len() > MAX_SUMMARY_BYTES
        {
            return Err(failure("The host returned an invalid turn summary"));
        }
        Ok(Some(summary))
    }

    pub async fn checkout_prompt(&self, checkout: &Checkout) -> Result<Vec<ContentBlock>> {
        let message: CheckoutPrompt = self
            .request("queued-message", &json!({
                "sessionId":self.id,"inputId":checkout.input_id,"checkoutId":checkout.checkout_id,
            }))
            .await?;
        if message.input_id != checkout.input_id {
            return Err(failure("The host returned an unrelated checked-out input"));
        }
        Ok(message.prompt)
    }

    pub async fn questions(&self, turn: &Turn) -> Result<Questions> {
        let questions: Questions = self
            .request(
                "questions-v2",
                &json!({"sessionId":self.id,"turnId":turn.turn_id}),
            )
            .await?;
        if questions.session_id != self.id || questions.turn_id != turn.turn_id {
            return Err(failure("The host returned questions for an unrelated turn"));
        }
        Ok(questions)
    }

    pub async fn receipt(&self, request: &str) -> Result<Option<Receipt>> {
        let found: ReceiptLookup = self
            .request(
                "queue-action-receipt",
                &json!({"sessionId":self.id,"requestId":request}),
            )
            .await?;
        if let Some(receipt) = &found.receipt
            && (receipt.session_id != self.id || receipt.request_id != request)
        {
            return Err(failure("The host returned an unrelated queue receipt"));
        }
        Ok(found.receipt)
    }

    pub async fn act(&self, request: &Mutation, retry: bool) -> Result<MutationOutcome> {
        let result: Value = if retry && request.queue_action.is_some() {
            let receipt = self
                .receipt(&request.id)
                .await
                .map_err(|error| failure(format!("Could not read the queue receipt: {error}")))?;
            if let Some(receipt) = receipt {
                serde_json::to_value(receipt).map_err(|error| failure(error.to_string()))?
            } else {
                self.request(request.method, &request.params).await?
            }
        } else if retry && request.params.get("destination").is_some() {
            let inspected = self
                .request::<Value>("input", &json!({"sessionId":self.id,"inputId":request.id}))
                .await;
            match inspected {
                Ok(input) => return request.outcome(&self.id, &input["receipt"]),
                Err(error)
                    if error.data.as_ref().and_then(Value::as_str) == Some("input_unavailable") =>
                {
                    self.request(request.method, &request.params).await?
                }
                Err(error) => {
                    return Err(failure(format!(
                        "Could not read the input receipt: {error}"
                    )));
                }
            }
        } else {
            self.request(request.method, &request.params).await?
        };
        request.outcome(&self.id, &result)
    }

    async fn request<T: DeserializeOwned>(&self, method: &str, params: &Value) -> Result<T> {
        let message = UntypedMessage::new(&format!("_co.grida/session/{method}"), params)?;
        let response = bounded(self.connection.send_request(message).block_task()).await?;
        serde_json::from_value(response).map_err(|error| failure(error.to_string()))
    }
}

async fn bounded<T>(request: impl Future<Output = Result<T>>) -> Result<T> {
    tokio::time::timeout(TIMEOUT, request)
        .await
        .map_err(|_| failure("The host did not acknowledge the request in time"))?
}

pub fn failure(message: impl Into<String>) -> Error {
    Error::new(-32603, message)
}

pub fn request_id() -> String {
    Uuid::new_v4().to_string()
}

#[derive(Default)]
pub enum InputSettings {
    #[default]
    Loading,
    Launch,
    Saved {
        revision: u64,
        effort: SelectionEffort,
    },
    Unavailable,
}

impl InputSettings {
    pub fn for_session(session: &str, saved: SelectionSnapshot, ultra: bool) -> Result<Self> {
        if saved.session_id.as_str() != session {
            return Err(failure("The host returned an unrelated chat selection"));
        }
        match (saved.revision, saved.selection) {
            (0, None) => Ok(Self::Launch),
            (0, Some(_)) | (_, None) => Err(failure("Invalid chat selection revision")),
            (revision, Some(selection)) => {
                // The direct host only has the launch provider. A positive revision
                // makes it verify the exact saved model and effort at admission.
                if selection.connection_id.is_some()
                    || !selection.speed.is_standard()
                    || (selection.effort == SelectionEffort::Ultra && !ultra)
                {
                    return Ok(Self::Unavailable);
                }
                Ok(Self::Saved {
                    revision,
                    effort: selection.effort,
                })
            }
        }
    }

    pub fn apply(&self, request: &mut Mutation) -> Result<()> {
        if !matches!(request.method, "submit" | "enqueue") {
            return Ok(());
        }
        match self {
            Self::Launch => {}
            Self::Loading | Self::Unavailable => {
                return Err(failure(
                    "This host cannot use the chat’s saved provider or settings",
                ));
            }
            Self::Saved { revision, effort } => {
                request.params["_meta"] = json!({"co.grida/selectionRevision":revision});
                if *effort == SelectionEffort::Ultra {
                    request.params["effort"] = json!("ultra");
                } else {
                    request.params["reasoning"] = json!(effort);
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    session_id: String,
    pub session_revision: u64,
    pub queue: Vec<Queued>,
    pub queue_checkout: Option<Checkout>,
    pub current: Option<Turn>,
    steer_target: Option<SteerTarget>,
    pub latest: Option<SettledTurn>,
    pub provider_retry: Option<ProviderRetry>,
    pub idle_queue_resume_available: bool,
    pub admission_paused: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SteerTarget {
    turn_id: String,
}

impl Snapshot {
    pub fn steer_target(&self) -> Option<&str> {
        let target = self.steer_target.as_ref()?;
        let turn = self.current.as_ref()?;
        (!self.admission_paused
            && !turn.input_needed
            && !turn.paused
            && !turn.cancelled
            && turn.disposition == "running"
            && turn.turn_id == target.turn_id
            && !target.turn_id.is_empty())
        .then_some(target.turn_id.as_str())
    }

    pub fn busy(&self) -> bool {
        self.current.is_some() || !self.queue.is_empty() || self.admission_paused
    }

    pub fn can_resume_queue(&self) -> bool {
        self.current.is_none() && (self.admission_paused || self.idle_queue_resume_available)
    }

    pub fn latest_failure(&self) -> Option<&SettledTurn> {
        self.latest.as_ref().filter(|turn| {
            self.current.is_none() && matches!(turn.status.as_deref(), Some("failed" | "uncertain"))
        })
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettledTurn {
    pub turn_id: String,
    status: Option<String>,
}

impl SettledTurn {
    pub fn is_settled(&self) -> bool {
        self.status.is_some()
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnSummary {
    pub turn_id: String,
    status: String,
    pub text: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRetry {
    not_before_ms: u64,
    pub attempt: u32,
    pub max_attempts: u32,
}

impl ProviderRetry {
    pub fn valid(&self) -> bool {
        self.not_before_ms > 0 && self.attempt > 0 && self.attempt <= self.max_attempts
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRetryUpdate {
    pub turn_id: String,
    pub journal_position: u64,
    pub provider_retry: Option<ProviderRetry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Queued {
    pub input_id: String,
    pub preview: Option<String>,
    pub checkoutable: bool,
    pub steerable: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkout {
    pub input_id: String,
    pub checkout_id: String,
}

#[derive(Debug, Deserialize)]
struct CheckoutPrompt {
    #[serde(rename = "inputId")]
    input_id: String,
    prompt: Vec<ContentBlock>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub turn_id: String,
    pub disposition: String,
    #[serde(default)]
    pub journal_position: u64,
    pub control_revision: u64,
    pub input_needed: bool,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub cancelled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Questions {
    session_id: String,
    pub turn_id: String,
    pub history_position: u64,
    pub control_revision: u64,
    pub questions: Vec<Wait>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Wait {
    pub wait_id: String,
    pub style: String,
    #[serde(flatten)]
    pub body: QuestionBody,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum QuestionBody {
    Batch {
        questions: Vec<Question>,
    },
    Legacy {
        question: String,
        options: Vec<String>,
    },
}

#[derive(Clone, Debug, Deserialize)]
pub struct Question {
    pub id: String,
    pub question: String,
    pub options: Vec<OptionLabel>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct OptionLabel {
    pub label: String,
}

#[derive(Deserialize)]
struct ReceiptLookup {
    receipt: Option<Receipt>,
}

#[derive(Debug, serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    session_id: String,
    pub request_id: String,
    pub action: String,
    pub input_id: String,
    session_revision: u64,
    pub checkout_id: Option<String>,
    pub turn_id: Option<String>,
}

#[derive(Clone)]
pub struct Mutation {
    pub id: String,
    pub method: &'static str,
    pub params: Value,
    pub queue_action: Option<&'static str>,
    pub draft: Option<SubmittedDraft>,
}

impl Mutation {
    pub fn outcome(&self, session: &str, result: &Value) -> Result<MutationOutcome> {
        if self.method == COMPACT_START {
            return MutationOutcome::compaction_start(&self.id, result);
        }
        let identity = if matches!(self.method, "submit" | "enqueue") {
            "inputId"
        } else {
            "requestId"
        };
        if result["sessionId"] != session
            || result[identity] != self.id
            || self
                .queue_action
                .is_some_and(|action| result["action"] != action)
            || self.queue_action == Some("checkout") && result["inputId"] != self.params["inputId"]
            || self.queue_action == Some("reinsert")
                && result["checkoutId"] != self.params["checkoutId"]
            || self.queue_action == Some("steer")
                && (result["inputId"] != self.params["inputId"]
                    || result["turnId"] != self.params["task"]["turnId"])
        {
            return Err(failure("The host returned an unrelated mutation receipt"));
        }
        // A later checkout, transfer or claim can change the disposition. Only
        // the original outcome tells us where the addressed send landed.
        if let Some(target) = self.params["destination"]["expectedTurnId"].as_str() {
            let outcome = &result["outcome"];
            if outcome == &json!({"kind":"steered","turnId":target}) {
                return Ok(MutationOutcome::Steered);
            }
            if outcome == &json!({"kind":"queued","reason":"target_unavailable"}) {
                return Ok(MutationOutcome::TargetUnavailable);
            }
            if outcome == &json!({"kind":"queued","reason":"attachment_unsupported"}) {
                return Ok(MutationOutcome::AttachmentUnsupported);
            }
            return Err(failure(
                "The host did not confirm the follow-up destination",
            ));
        }
        Ok(MutationOutcome::Committed)
    }

    pub fn confirms_refusal(error: &Error) -> bool {
        error
            .data
            .as_ref()
            .and_then(Value::as_str)
            .is_some_and(|code| {
                !matches!(
                    code,
                    "admission_worker_interrupted"
                        | "prompt_acceptance_missing"
                        | "compaction_admission_pending"
                        | "compaction_admission_interrupted"
                        | "control_worker_interrupted"
                        | "sqlite_commit_unconfirmed"
                        | "store_task_interrupted"
                )
            })
    }
}

#[derive(Clone)]
pub struct SubmittedDraft {
    pub revision: u64,
    pub text: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum MutationOutcome {
    Committed,
    Steered,
    TargetUnavailable,
    AttachmentUnsupported,
    CompactionAdmitted,
    CompactionNoChange,
}

impl MutationOutcome {
    pub fn compaction_start(request: &str, response: &Value) -> Result<Self> {
        if response["requestId"] == request {
            match (response["status"].as_str(), response.get("turnId")) {
                (Some("admitted"), Some(Value::String(turn))) if !turn.trim().is_empty() => {
                    return Ok(Self::CompactionAdmitted);
                }
                (Some("no_change"), Some(Value::Null)) => return Ok(Self::CompactionNoChange),
                _ => {}
            }
        }
        Err(failure("The host did not confirm compaction admission"))
    }
}
