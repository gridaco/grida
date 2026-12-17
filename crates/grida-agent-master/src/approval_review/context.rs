//! GRIDA-SEC-004 — the private review evidence document and its encoded size budget.

use super::{
    MAX_PATH_BYTES, SCOPED_INSTRUCTIONS, SCOPED_POLICY_ID, current_inputs, human_intent,
    prepare_request, target_fingerprint,
};
use agent_kit_core::history::HistoryPosition;
use agent_kit_core::inference::InferenceRequest;
use agent_kit_core::messages::{Content, Message};
use agent_kit_core::turn::ControlRevision;
use agent_kit_core::{Error, ErrorKind, Fingerprint, MessageId, OperationId, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub(super) const MAX_SCOPED_EVIDENCE_BYTES: usize = 32 * 1024;

/// Issued filesystem permissions before mandatory protected-path exclusions.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommandFilesystem {
    pub disk_read: bool,
    pub read_roots: Vec<String>,
    pub write_roots: Vec<String>,
    pub runtime_roots: Vec<String>,
    pub private_temp_write: bool,
    pub resolved_executable: String,
    pub resolved_cwd: String,
}

#[derive(Serialize)]
pub struct CommandReview<'a> {
    pub command: &'a str,
    pub cwd: &'a str,
    pub executable: &'a str,
    pub workspace_root: &'a str,
    pub filesystem_access: &'a str,
    pub filesystem: &'a CommandFilesystem,
    pub environment_names: &'a [String],
    pub terminal: bool,
    pub finite: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "network", rename_all = "snake_case")]
pub enum CommandNetworkScope {
    Denied,
    Managed,
    Listen { listen_port: u16 },
}

/// The host constructs these inputs from a retained approval and its originating
/// inference. The action identifies the execution scope the reviewer must assess.
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScopedAction<'a> {
    ChatDelivery {
        tool: &'a agent_kit_core::ToolId,
        cwd: &'a std::path::Path,
        thread_id: Option<&'a agent_kit_core::SessionId>,
        owner_id: Option<&'a agent_kit_core::ConversationOwnerId>,
        immediate_parent: bool,
        title: Option<&'a str>,
        message: &'a str,
        model: Option<&'a agent_kit_core::ModelId>,
        reasoning_effort: Option<crate::threads::ChatEffort>,
        speed: Option<agent_kit_core::inference::ResponseSpeed>,
    },
    SavedChatLifecycle {
        cwd: &'a std::path::Path,
        thread_id: &'a agent_kit_core::SessionId,
        title: Option<&'a str>,
        action: &'a str,
        new_title: Option<&'a str>,
        if_idle: bool,
    },
    EscalatedCommand {
        #[serde(flatten)]
        command: CommandReview<'a>,
        justification: &'a str,
        #[serde(flatten)]
        network: CommandNetworkScope,
    },
    ExternalFileRead {
        absolute_path: &'a str,
    },
    ConfinedCommand {
        #[serde(flatten)]
        command: CommandReview<'a>,
        #[serde(flatten)]
        network: CommandNetworkScope,
    },
    NetworkCommand {
        host: &'a str,
        port: u16,
        #[serde(flatten)]
        command: CommandReview<'a>,
    },
}

#[derive(Serialize)]
pub struct ReviewBasis<'a> {
    pub operation: &'a OperationId,
    pub action: Fingerprint,
    pub scope: Fingerprint,
    pub control: ControlRevision,
    pub history: HistoryPosition,
}

/// The host identifies each contribution in its owning turn's journal.
/// These identities stay local. The document refers to their ordered entries.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct ReviewOrigin {
    pub turn: Fingerprint,
    pub message: MessageId,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReviewContribution {
    pub origin: ReviewOrigin,
    pub exchange: ReviewExchange,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum ReviewExchange {
    Plain {
        user: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        preceding_assistant: Option<String>,
    },
    Questions {
        question_answers: Vec<ReviewQuestionAnswer>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ReviewQuestionAnswer {
    pub question: String,
    pub user_answer: String,
}

impl ReviewExchange {
    /// Size of the attributed contribution before optional assistant prose.
    pub fn instruction_bytes(&self) -> usize {
        match self {
            Self::Plain { user, .. } => user.len(),
            Self::Questions { question_answers } => question_answers
                .iter()
                .map(|entry| entry.question.len() + entry.user_answer.len())
                .sum(),
        }
    }
}

/// Authored contributions and answer receipts authenticated by the native host.
pub struct ReviewContext<'a> {
    pub intent: &'a Message,
    pub intent_origin: &'a ReviewOrigin,
    pub answer_origins: &'a [ReviewOrigin],
    pub conversation: &'a [ReviewContribution],
    pub manual_refusals: &'a [String],
    pub inherited_context: &'a [String],
    pub observed_reference_urls: &'a [String],
    pub action_evidence: &'a [String],
    pub informed_reconsideration: bool,
    pub project_instructions: Option<&'a str>,
}

pub enum ReviewPreparation {
    Ready(InferenceRequest),
    Handoff(PreparationHandoff),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PreparationHandoff {
    Incomplete,
    Budget,
    Ineligible,
}

#[derive(Serialize)]
struct ReviewDocument<'a> {
    originating_request: usize,
    originating_answers: Vec<usize>,
    conversation: Vec<ReviewExchange>,
    action: &'a ScopedAction<'a>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    user_requested_reconsideration_of_exact_action: bool,
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    manual_refusals: &'a [String],
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    inherited_context: &'a [String],
    #[serde(skip_serializing_if = "Option::is_none")]
    project_instructions: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    observed_reference_urls: Option<&'a [String]>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    observed_reference_urls_omitted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    action_evidence: Option<&'a [String]>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    action_evidence_omitted: bool,
}

impl ScopedAction<'_> {
    pub fn request(
        &self,
        target: &ReviewBasis<'_>,
        source: &InferenceRequest,
        context: ReviewContext<'_>,
    ) -> Result<ReviewPreparation> {
        use PreparationHandoff::{Budget, Incomplete, Ineligible};
        use ReviewPreparation::{Handoff, Ready};

        let [Content::Text(text)] = context.intent.content.as_slice() else {
            return Ok(Handoff(Incomplete));
        };
        if !human_intent(context.intent)
            || text.trim().is_empty()
            || !current_inputs(source).contains(context.intent)
        {
            return Ok(Handoff(Incomplete));
        }
        let Some((originating_request, originating_answers)) = origin_indices(&context, text)
        else {
            return Ok(Handoff(Incomplete));
        };
        if let Self::ExternalFileRead { absolute_path } = self {
            let named = absolute_path.starts_with('/')
                && absolute_path.len() <= MAX_PATH_BYTES
                && (names_path(text, absolute_path)
                    || originating_answers.iter().any(|&index| {
                        match &context.conversation[index].exchange {
                            ReviewExchange::Questions { question_answers } => question_answers
                                .iter()
                                .any(|reply| names_path(&reply.user_answer, absolute_path)),
                            ReviewExchange::Plain { .. } => false,
                        }
                    }));
            if !named {
                return Ok(Handoff(Ineligible));
            }
        }

        let mut document = ReviewDocument {
            originating_request,
            originating_answers,
            conversation: context
                .conversation
                .iter()
                .map(|entry| match &entry.exchange {
                    ReviewExchange::Plain { user, .. } => ReviewExchange::Plain {
                        user: user.clone(),
                        preceding_assistant: None,
                    },
                    questions => questions.clone(),
                })
                .collect(),
            action: self,
            user_requested_reconsideration_of_exact_action: context.informed_reconsideration,
            manual_refusals: context.manual_refusals,
            inherited_context: context.inherited_context,
            project_instructions: context.project_instructions,
            observed_reference_urls: None,
            observed_reference_urls_omitted: false,
            action_evidence: None,
            action_evidence_omitted: false,
        };
        let required = encode(&document)?;
        let Some(mut remaining) = MAX_SCOPED_EVIDENCE_BYTES.checked_sub(required.len()) else {
            return Ok(Handoff(Budget));
        };
        (
            document.observed_reference_urls,
            document.observed_reference_urls_omitted,
        ) = fit_optional(
            "observed_reference_urls",
            "observed_reference_urls_omitted",
            context.observed_reference_urls,
            &mut remaining,
        )?;
        (document.action_evidence, document.action_evidence_omitted) = fit_optional(
            "action_evidence",
            "action_evidence_omitted",
            context.action_evidence,
            &mut remaining,
        )?;
        for (entry, source) in document
            .conversation
            .iter_mut()
            .zip(context.conversation)
            .rev()
        {
            if let ReviewExchange::Plain {
                preceding_assistant: Some(text),
                ..
            } = &source.exchange
                && let ReviewExchange::Plain {
                    preceding_assistant,
                    ..
                } = entry
                && fit_field("preceding_assistant", text, &mut remaining)?
            {
                *preceding_assistant = Some(text.clone());
            }
        }
        let quoted = encode(&document)?;
        if quoted.len() > MAX_SCOPED_EVIDENCE_BYTES {
            return Ok(Handoff(Budget));
        }
        let target_fingerprint = target_fingerprint(target.operation, target.action, target.scope)?;
        let origins = context
            .conversation
            .iter()
            .map(|entry| &entry.origin)
            .collect::<Vec<_>>();
        let evidence = Fingerprint::of(&(
            SCOPED_POLICY_ID,
            target_fingerprint,
            origins,
            context.intent_origin,
            context.answer_origins,
            &quoted,
        ))?;
        let lifecycle_instructions;
        let instructions = if matches!(self, Self::SavedChatLifecycle { .. }) {
            lifecycle_instructions = format!(
                "{SCOPED_INSTRUCTIONS}\n\nFor saved_chat_lifecycle, require a direct user request \
                 to rename, archive, restore, or fork the exact selected chat. A rename must use \
                 the requested title. An explicit archive can interrupt work in the chat and its \
                 spawned descendants. Require if_idle when the user's request depends on idleness. \
                 An ambiguous name or unclear action needs a person to clarify. Deny permanent \
                 deletion in automatic review."
            );
            &lifecycle_instructions
        } else {
            SCOPED_INSTRUCTIONS
        };
        prepare_request(
            source,
            target_fingerprint,
            format!(
                "approval-review/{}/{}/{}",
                target.control.0,
                target.history.0,
                evidence.to_hex()
            ),
            quoted,
            SCOPED_POLICY_ID,
            instructions,
            source.max_output_tokens.map(|limit| limit.min(1024)),
        )
        .map(Ready)
    }
}

fn origin_indices(context: &ReviewContext<'_>, text: &str) -> Option<(usize, Vec<usize>)> {
    let mut indices = BTreeMap::new();
    for (index, entry) in context.conversation.iter().enumerate() {
        if indices.insert(&entry.origin, index).is_some() {
            return None;
        }
    }
    let intent = *indices.get(context.intent_origin)?;
    if context.intent_origin.message != context.intent.id
        || !matches!(&context.conversation[intent].exchange, ReviewExchange::Plain { user, .. } if user == text)
    {
        return None;
    }
    let mut answers = Vec::with_capacity(context.answer_origins.len());
    let mut previous = intent;
    for origin in context.answer_origins {
        let index = *indices.get(origin)?;
        if index <= previous
            || origin.turn != context.intent_origin.turn
            || !matches!(&context.conversation[index].exchange, ReviewExchange::Questions { question_answers } if !question_answers.is_empty())
        {
            return None;
        }
        previous = index;
        answers.push(index);
    }
    Some((intent, answers))
}

fn encode(value: &(impl Serialize + ?Sized)) -> Result<String> {
    serde_json::to_string(value)
        .map_err(|_| Error::new(ErrorKind::InvalidInput, "approval_review_evidence_encoding"))
}

fn fit_field(
    field: &str,
    value: &(impl Serialize + ?Sized),
    remaining: &mut usize,
) -> Result<bool> {
    // All fields have fixed ASCII keys and extend a nonempty JSON object.
    let bytes = field.len() + 4 + encode(value)?.len(); // quotes, colon, comma
    let Some(left) = remaining.checked_sub(bytes) else {
        return Ok(false);
    };
    *remaining = left;
    Ok(true)
}

fn fit_optional<'a>(
    field: &str,
    omitted: &str,
    values: &'a [String],
    remaining: &mut usize,
) -> Result<(Option<&'a [String]>, bool)> {
    if values.is_empty() {
        return Ok((None, false));
    }
    if fit_field(field, values, remaining)? {
        Ok((Some(values), false))
    } else {
        Ok((None, fit_field(omitted, &true, remaining)?))
    }
}

fn names_path(text: &str, path: &str) -> bool {
    text.match_indices(path).any(|(index, _)| {
        let before = text[..index].chars().next_back();
        let after = text[index + path.len()..].chars().next();
        match before {
            Some(quote @ ('\'' | '"' | '`')) => after == Some(quote),
            Some('(') => after == Some(')'),
            Some('[') => after == Some(']'),
            before if before.is_none_or(char::is_whitespace) => {
                after.is_none_or(char::is_whitespace)
            }
            _ => false,
        }
    })
}
