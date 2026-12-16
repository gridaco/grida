use crate::{
    ArtifactId, BindingId, ConversationOwnerId, DeliveryId, Envelope, Error, ErrorKind,
    Fingerprint, MessageId, ProviderId, Result, SessionId, ToolCallId, ToolId,
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Message {
    pub id: MessageId,
    pub role: Role,
    pub phase: Option<MessagePhase>,
    pub content: Vec<Content>,
    pub provenance: Provenance,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    System,
    User,
    Assistant,
    Tool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessagePhase {
    Progress,
    Answer,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum Content {
    Text(String),
    Reasoning(String),
    Media(MediaRef),
    ToolCall(ToolCall),
    ToolResult(ToolResult),
    ProviderState(ProviderState),
    /// An observation of work performed inside the model provider's inference.
    ProviderEvidence(ProviderEvidence),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum ProviderEvidence {
    WebSearch {
        status: SearchStatus,
        action: Option<SearchAction>,
    },
    UrlCitation(UrlCitation),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchStatus {
    InProgress,
    Completed,
    Failed,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SearchAction {
    Search {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        queries: Vec<String>,
    },
    OpenPage {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
    },
    FindInPage {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pattern: Option<String>,
    },
}

/// End-exclusive character offsets in the assistant message's visible text.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UrlCitation {
    pub url: String,
    pub title: String,
    pub start_index: usize,
    pub end_index: usize,
}

impl ProviderEvidence {
    /// A hosted search has one current state per output item. Citations are
    /// additive and may be reported in both progress and final output.
    pub fn record(&self, content: &mut Vec<Content>) -> bool {
        for part in content.iter_mut() {
            let Content::ProviderEvidence(previous) = part else {
                continue;
            };
            if previous == self {
                return false;
            }
            if matches!(
                (&*previous, self),
                (Self::WebSearch { .. }, Self::WebSearch { .. })
            ) {
                *previous = self.clone();
                return true;
            }
        }
        content.push(Content::ProviderEvidence(self.clone()));
        true
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Provenance {
    pub source: String,
    pub kind: ProvenanceKind,
    pub fingerprint: Option<Fingerprint>,
}

impl Provenance {
    /// Attribute an input to a delivery from another conversation.
    pub fn delivered(origin: DeliveryOrigin) -> Self {
        Self {
            source: "delivery".into(),
            kind: ProvenanceKind::Delivered(Box::new(origin)),
            fingerprint: None,
        }
    }

    /// Only explicit delivery metadata identifies the sender. Message text,
    /// role and the free-form source string cannot establish this attribution.
    pub fn delivery_origin(&self) -> Option<&DeliveryOrigin> {
        match &self.kind {
            ProvenanceKind::Delivered(origin) => Some(origin),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProvenanceKind {
    Supplied,
    Observed,
    Generated,
    Transformed,
    Synthetic,
    /// A message delivered from another conversation carries no authority.
    Delivered(Box<DeliveryOrigin>),
}

/// Source captured at delivery time. The owner, workspace and session identify
/// the conversation. The label and temporary status describe it at capture.
/// The caller authenticates the source independently of this record.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DeliveryOrigin {
    owner: ConversationOwnerId,
    workspace: String,
    session: SessionId,
    delivery: DeliveryId,
    label: Option<String>,
    temporary: bool,
}

impl DeliveryOrigin {
    pub const MAX_WORKSPACE_BYTES: usize = 4096;
    pub const MAX_LABEL_BYTES: usize = 256;

    /// The workspace is an opaque identity supplied in its canonical form.
    /// Preserve both strings exactly, rejecting blank or control-bearing values.
    pub fn new(
        owner: ConversationOwnerId,
        workspace: impl Into<String>,
        session: SessionId,
        delivery: DeliveryId,
        label: Option<String>,
        temporary: bool,
    ) -> Result<Self> {
        let workspace = workspace.into();
        if workspace.len() > Self::MAX_WORKSPACE_BYTES
            || label
                .as_ref()
                .is_some_and(|s| s.len() > Self::MAX_LABEL_BYTES)
        {
            return Err(Error::new(
                ErrorKind::LimitExceeded,
                "delivery_origin_too_large",
            ));
        }
        let invalid = |s: &str| s.trim().is_empty() || s.chars().any(char::is_control);
        if invalid(&workspace) || label.as_deref().is_some_and(invalid) {
            return Err(Error::new(
                ErrorKind::InvalidInput,
                "invalid_delivery_origin",
            ));
        }
        Ok(Self {
            owner,
            workspace,
            session,
            delivery,
            label,
            temporary,
        })
    }

    pub fn owner(&self) -> &ConversationOwnerId {
        &self.owner
    }

    pub fn workspace(&self) -> &str {
        &self.workspace
    }

    pub fn session(&self) -> &SessionId {
        &self.session
    }

    pub fn delivery(&self) -> &DeliveryId {
        &self.delivery
    }

    pub fn label(&self) -> Option<&str> {
        self.label.as_deref()
    }

    pub fn temporary(&self) -> bool {
        self.temporary
    }
}

impl<'de> Deserialize<'de> for DeliveryOrigin {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Data {
            owner: ConversationOwnerId,
            workspace: String,
            session: SessionId,
            delivery: DeliveryId,
            label: Option<String>,
            temporary: bool,
        }
        let data = Data::deserialize(deserializer)?;
        Self::new(
            data.owner,
            data.workspace,
            data.session,
            data.delivery,
            data.label,
            data.temporary,
        )
        .map_err(serde::de::Error::custom)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaRef {
    pub id: ArtifactId,
    pub media_type: String,
    pub locator: String,
    pub access_scope: BindingId,
    pub retention: Retention,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum Retention {
    Ephemeral,
    Retained,
    Until(u64),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: ToolCallId,
    pub tool: ToolId,
    pub arguments: ToolArguments,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum ToolArguments {
    Json(serde_json::Value),
    Text(String),
    /// The provider's text for a call to a JSON tool that is not a JSON
    /// object. No tool accepts it: the call receives a failed result the
    /// model can correct from, and the text is returned to the provider as
    /// the model wrote it where its wire format allows.
    Malformed(String),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolResult {
    pub call: ToolCallId,
    pub status: OutcomeStatus,
    pub content: Vec<ResultContent>,
    pub structured: Option<serde_json::Value>,
    pub truncated: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutcomeStatus {
    Succeeded,
    Failed,
    Cancelled,
    Uncertain,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum ResultContent {
    Text(String),
    Media(MediaRef),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderState {
    pub producer: ProviderId,
    pub binding: BindingId,
    pub validity: Fingerprint,
    pub payload: Envelope,
}
