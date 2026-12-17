use super::search;
use super::{
    ItemStatus, ReplayScope, ResponsesEndpoint, Summary, WireContent, WireItem, WirePhase,
};
use crate::wire::{
    Incoming, RateRejectionEvidence, Usage, WireError, WireStream, classify_stream_error,
    json_arguments, short_identity, stream_closed_failure,
};
use crate::{StreamLimits, StreamingTransport, TransportRequest};
use agent_kit_core::inference::usage::{
    CACHED_INPUT_TOKENS, INPUT_TOKENS, OUTPUT_TOKENS, REASONING_OUTPUT_TOKENS,
};
use agent_kit_core::inference::{
    FailureKind, InferenceControl, InferenceFailure, InferenceFailureSource, InferenceOutcome,
    InferenceStatus, InferenceUpdate, ProviderEvent, RetryEligibility,
};
use agent_kit_core::messages::{
    Content, Message, MessagePhase, Provenance, ProvenanceKind, ProviderEvidence, Role, ToolCall,
};
use agent_kit_core::{AttemptId, MessageId, ToolCallId, ToolId};
use futures_core::stream::BoxStream;
use futures_util::stream;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::Arc;

pub(super) fn events(
    transport: Arc<dyn StreamingTransport>,
    request: TransportRequest,
    control: InferenceControl,
    limits: StreamLimits,
    scope: ReplayScope,
    offered: (BTreeMap<String, ToolId>, bool),
    rate_rejection_evidence: RateRejectionEvidence,
) -> BoxStream<'static, ProviderEvent> {
    let state = Response {
        wire: WireStream::new(transport, request, control.clone(), limits)
            .with_rate_rejection_evidence(rate_rejection_evidence),
        attempt: control.attempt,
        limits,
        scope,
        names: offered.0,
        search: offered.1,
        updates: VecDeque::new(),
        items: BTreeMap::new(),
        partial: BTreeMap::new(),
        done_ids: BTreeSet::new(),
        response_id: None,
        usage: Usage::default(),
        finished: false,
    };
    Box::pin(stream::unfold(state, |mut state| async move {
        state.next().await.map(|event| (event, state))
    }))
}

struct Response {
    wire: WireStream,
    attempt: AttemptId,
    limits: StreamLimits,
    scope: ReplayScope,
    names: BTreeMap<String, ToolId>,
    search: bool,
    updates: VecDeque<ProviderEvent>,
    items: BTreeMap<usize, WireItem>,
    partial: BTreeMap<String, PartialItem>,
    done_ids: BTreeSet<String>,
    response_id: Option<String>,
    usage: Usage,
    finished: bool,
}

#[derive(Clone)]
struct PartialItem {
    message: Message,
    ordinal: usize,
    visible: Visible,
    annotations: BTreeMap<(usize, usize), Value>,
    search: Option<Box<search::Call>>,
    message_body_omitted: bool,
}

#[derive(Clone, Default)]
struct Visible {
    text: String,
    reasoning: String,
    refusal: String,
}

enum TerminalEvidence {
    Search(usize, search::Call),
    Citations(usize, Vec<ProviderEvidence>),
}

impl TerminalEvidence {
    fn index(&self) -> usize {
        match self {
            Self::Search(index, _) | Self::Citations(index, _) => *index,
        }
    }
}

#[derive(Clone, Copy)]
enum Channel {
    Text,
    Reasoning,
    Refusal,
}

impl Visible {
    fn select(&mut self, channel: Channel) -> &mut String {
        match channel {
            Channel::Text => &mut self.text,
            Channel::Reasoning => &mut self.reasoning,
            Channel::Refusal => &mut self.refusal,
        }
    }

    fn projection(self) -> Vec<Content> {
        let mut content = Vec::new();
        for (value, channel) in [
            (self.text, Channel::Text),
            (self.reasoning, Channel::Reasoning),
            (self.refusal, Channel::Refusal),
        ] {
            if !value.is_empty() {
                content.push(match channel {
                    Channel::Text | Channel::Refusal => Content::Text(value),
                    Channel::Reasoning => Content::Reasoning(value),
                });
            }
        }
        content
    }
}

#[derive(Deserialize)]
#[serde(tag = "type")]
enum Event {
    #[serde(rename = "response.created")]
    Created { response: Terminal },
    #[serde(rename = "response.output_text.delta")]
    Text { item_id: String, delta: String },
    #[serde(rename = "response.reasoning_summary_text.delta")]
    Reasoning { item_id: String, delta: String },
    #[serde(rename = "response.refusal.delta")]
    Refusal { item_id: String, delta: String },
    #[serde(rename = "response.output_item.added")]
    ItemAdded { item: Value },
    #[serde(
        rename = "response.web_search_call.in_progress",
        alias = "response.web_search_call.searching"
    )]
    SearchStarted { item_id: String },
    #[serde(rename = "response.web_search_call.completed")]
    SearchCompleted { item_id: String },
    #[serde(rename = "response.output_text.annotation.added")]
    Annotation(Value),
    #[serde(rename = "response.output_item.done")]
    ItemDone { output_index: usize, item: WireItem },
    #[serde(rename = "response.completed")]
    Completed { response: Terminal },
    #[serde(rename = "response.incomplete")]
    Incomplete { response: Terminal },
    #[serde(rename = "response.failed")]
    Failed { response: Terminal },
    #[serde(rename = "error")]
    Error {
        error: Option<WireError>,
        code: Option<Value>,
        message: Option<Value>,
    },
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
struct Terminal {
    id: Option<String>,
    status: Option<String>,
    usage: Option<TokenUsage>,
    error: Option<WireError>,
    incomplete_details: Option<Incomplete>,
    output: Option<Vec<Value>>,
}

#[derive(Deserialize)]
struct Incomplete {
    reason: Option<String>,
}

#[derive(Deserialize)]
struct OutputAnnotation {
    item_id: String,
    content_index: usize,
    annotation_index: usize,
    annotation: Value,
}

#[derive(Deserialize)]
struct TokenUsage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    input_tokens_details: Option<TokenDetails>,
    output_tokens_details: Option<TokenDetails>,
}

#[derive(Deserialize)]
struct TokenDetails {
    cached_tokens: Option<u64>,
    reasoning_tokens: Option<u64>,
}

impl Response {
    async fn next(&mut self) -> Option<ProviderEvent> {
        loop {
            if let Some(event) = self.updates.pop_front() {
                return Some(event);
            }
            if self.finished {
                return None;
            }
            match self.wire.next().await {
                Incoming::Receipt(receipt) => return Some(ProviderEvent::Receipt(receipt)),
                Incoming::Frame(frame) => {
                    if let Err(code) = self.event(&frame) {
                        self.protocol_failure(code);
                    }
                }
                Incoming::End => self.finish(
                    InferenceStatus::Interrupted,
                    Some(stream_closed_failure("missing_terminal_event")),
                    None,
                ),
                Incoming::Failure(status, error) => self.finish(status, Some(error), None),
            }
        }
    }

    fn event(&mut self, frame: &[u8]) -> Result<(), &'static str> {
        match serde_json::from_slice(frame).map_err(|_| "invalid_responses_event")? {
            Event::Created { response } => self.response_identity(response.id)?,
            Event::Text { item_id, delta } => self.delta(&item_id, Channel::Text, &delta)?,
            Event::Reasoning { item_id, delta } => {
                self.delta(&item_id, Channel::Reasoning, &delta)?;
            }
            Event::Refusal { item_id, delta } => self.delta(&item_id, Channel::Refusal, &delta)?,
            Event::ItemAdded { item } if item["type"] == "web_search_call" => {
                let id = item["id"]
                    .as_str()
                    .ok_or("invalid_output_item_identity")?
                    .to_owned();
                let mut call = search::Call::progress("in_progress");
                call.merge(serde_json::from_value(item).map_err(|_| "invalid_responses_event")?);
                self.search_update(&id, call)?;
            }
            Event::ItemAdded { .. } => {}
            Event::SearchStarted { item_id } => {
                self.search_update(&item_id, search::Call::progress("in_progress"))?
            }
            Event::SearchCompleted { item_id } => {
                self.search_update(&item_id, search::Call::progress("completed"))?
            }
            Event::Annotation(fields) => {
                // Optional source metadata must not invalidate the assistant's answer.
                if self.search
                    && let Ok(OutputAnnotation {
                        item_id,
                        content_index,
                        annotation_index,
                        annotation,
                    }) = serde_json::from_value(fields)
                    && valid_item_id(&item_id)
                    && !self.done_ids.contains(&item_id)
                    && annotation["type"] == "url_citation"
                {
                    let part = self.partial_item(&item_id)?;
                    if part.annotations.len() < search::MAX_CITATIONS {
                        if content_index == 0 {
                            let citation =
                                search::citation(&annotation, part.visible.text.chars().count(), 0);
                            if let Some(citation) = citation {
                                self.evidence(&item_id, citation)?;
                            }
                        }
                        self.partial_item(&item_id)?
                            .annotations
                            .insert((content_index, annotation_index), annotation);
                    }
                }
            }
            Event::ItemDone { output_index, item } => self.complete_item(output_index, item)?,
            Event::Completed { response } => {
                if response
                    .status
                    .as_deref()
                    .is_some_and(|status| status != "completed")
                    || response.error.is_some()
                    || response.incomplete_details.is_some()
                {
                    return Err("inconsistent_terminal_status");
                }
                self.terminal_metadata(response.id, response.usage)?;
                let messages = self.reconcile_terminal(response.output.as_deref(), true)?;
                let status = if messages.is_some() {
                    InferenceStatus::Completed
                } else {
                    InferenceStatus::Refused
                };
                self.finish(status, None, messages);
            }
            Event::Incomplete { response } => {
                let details = response
                    .incomplete_details
                    .as_ref()
                    .and_then(|details| details.reason.as_deref());
                let (status, mut failure) = match details {
                    Some("max_output_tokens") => (
                        InferenceStatus::Limited,
                        Some(failure(FailureKind::OutputLimit, "output_limit")),
                    ),
                    Some("content_filter") => (InferenceStatus::Refused, None),
                    _ => (
                        InferenceStatus::Interrupted,
                        Some(failure(FailureKind::Transient, "response_incomplete")),
                    ),
                };
                if let Some(failure) = &mut failure {
                    failure.source = Some(InferenceFailureSource::StreamError);
                }
                self.terminal_metadata(response.id, response.usage)?;
                self.retain_partial_evidence(response.output.as_deref());
                self.finish(status, failure, None);
            }
            Event::Failed { response } => {
                if response
                    .status
                    .as_deref()
                    .is_some_and(|status| status != "failed")
                {
                    return Err("inconsistent_terminal_status");
                }
                let (status, failure) = provider_error(None, response.error.as_ref(), None);
                self.terminal_metadata(response.id, response.usage)?;
                self.retain_partial_evidence(response.output.as_deref());
                let status = if self.response_id.is_some() {
                    status
                } else {
                    InferenceStatus::Interrupted
                };
                self.finish(status, failure, None);
            }
            Event::Error {
                error,
                code,
                message,
            } => {
                let (status, failure) = provider_error(
                    code.as_ref().and_then(Value::as_str),
                    error.as_ref(),
                    message.as_ref().and_then(Value::as_str),
                );
                // A stream-level error does not establish a failed response's
                // identity or final usage.
                let status = if status == InferenceStatus::Refused {
                    status
                } else {
                    InferenceStatus::Interrupted
                };
                self.finish(status, failure, None);
            }
            // Finalized items contain the full arguments and encrypted state.
            // Raw reasoning and provider-specific telemetry are outside this profile.
            Event::Other => {}
        }
        Ok(())
    }

    fn evidence(&mut self, id: &str, evidence: ProviderEvidence) -> Result<(), &'static str> {
        let message = &mut self.partial_item(id)?.message;
        if matches!(&evidence, ProviderEvidence::UrlCitation(_))
            && message.content.len() >= search::MAX_CITATIONS
        {
            return Ok(());
        }
        if evidence.record(&mut message.content) {
            let update = InferenceUpdate::ProviderEvidence {
                message: message.id.clone(),
                evidence,
            };
            self.updates.push_back(ProviderEvent::Update(update));
        }
        Ok(())
    }

    fn search_update(&mut self, id: &str, report: search::Call) -> Result<(), &'static str> {
        if !self.search {
            return Err("unoffered_hosted_search");
        }
        if self.done_ids.contains(id) {
            return Ok(());
        }
        let part = self.partial_item(id)?;
        if !part.visible.text.is_empty()
            || !part.visible.reasoning.is_empty()
            || !part.visible.refusal.is_empty()
        {
            return Err("output_item_type_changed");
        }
        let call = part.search.get_or_insert_default();
        call.merge(report);
        let next = call.evidence();
        self.evidence(id, next)
    }

    fn retain_partial_evidence(&mut self, output: Option<&[Value]>) {
        // An unsuccessful terminal already declares its outcome. Reconciliation
        // discards conflicting snapshot evidence without replacing that outcome.
        let _ = self.reconcile_terminal(output, false);
    }

    /// Check the terminal inventory before publishing terminal text or evidence.
    fn reconcile_terminal(
        &mut self,
        output: Option<&[Value]>,
        completed: bool,
    ) -> Result<Option<Vec<Message>>, &'static str> {
        if !completed && !self.search {
            return Ok(None);
        }
        let mut additions = BTreeMap::new();
        let mut evidence = Vec::new();
        let mut ids = BTreeSet::new();
        for (index, value) in output.unwrap_or_default().iter().enumerate() {
            let id = value["id"].as_str().filter(|id| valid_item_id(id));
            let Some(item) = self.items.get(&index) else {
                if self.search
                    && (value["type"] == "web_search_call"
                        || value["type"] == "message" && value["content"].is_array())
                {
                    let id = id.ok_or("invalid_output_item_identity")?;
                    if !ids.insert(id) || self.done_ids.contains(id) {
                        return Err("terminal_output_changed");
                    }
                    additions.insert(index, parse_terminal_item(value)?);
                } else if completed && !self.items.is_empty() {
                    return Err("terminal_output_changed");
                }
                continue;
            };
            if value["id"] != item.id() || value["type"] != item.kind() {
                return Err("terminal_output_changed");
            }
            if !ids.insert(item.id()) {
                return Err("terminal_output_changed");
            }
            match item {
                WireItem::WebSearchCall { call, .. } => {
                    let terminal = serde_json::from_value(value.clone())
                        .map_err(|_| "invalid_responses_event")?;
                    evidence.push(TerminalEvidence::Search(index, call.reconcile(terminal)?));
                }
                WireItem::Message {
                    role,
                    status,
                    phase,
                    content,
                    ..
                } => {
                    if !agrees_optional(value, "role", role)
                        || !agrees_optional(value, "phase", phase)
                        || !agrees_optional(
                            value,
                            "status",
                            &status.or(Some(ItemStatus::Completed)),
                        )
                    {
                        return Err("terminal_output_changed");
                    }
                    if let Some(parts) = value.get("content").filter(|parts| !parts.is_null()) {
                        let parts = parts.as_array().ok_or("terminal_output_changed")?;
                        let original = content.as_deref().unwrap_or_default();
                        if self.search
                            && original.is_empty()
                            && self.partial[item.id()].message_body_omitted
                            && !parts.is_empty()
                        {
                            // This endpoint can report the message body in the
                            // terminal snapshot. The done frame supplied no body.
                            let mut replacement = item.clone();
                            let WireItem::Message { content, .. } = &mut replacement else {
                                unreachable!();
                            };
                            *content = Some(parse_terminal_content(parts)?);
                            additions.insert(index, replacement);
                        } else {
                            let citations =
                                search::reconcile_content(original, parts, self.search)?;
                            if !citations.is_empty() {
                                evidence.push(TerminalEvidence::Citations(index, citations));
                            }
                        }
                    }
                }
                WireItem::Reasoning {
                    summary,
                    encrypted_content,
                    ..
                } => {
                    if !agrees(value, "summary", summary)
                        || !agrees_optional(value, "encrypted_content", encrypted_content)
                    {
                        return Err("terminal_output_changed");
                    }
                }
                WireItem::FunctionCall {
                    call_id,
                    name,
                    arguments,
                    namespace,
                    encrypted_function_args,
                    status,
                    ..
                } => {
                    if !agrees(value, "call_id", call_id)
                        || !agrees(value, "name", name)
                        || !agrees(value, "arguments", arguments)
                        || !agrees_optional(value, "namespace", namespace)
                        || !agrees_optional(
                            value,
                            "encrypted_function_args",
                            encrypted_function_args,
                        )
                        || !agrees_optional(
                            value,
                            "status",
                            &status.or(Some(ItemStatus::Completed)),
                        )
                    {
                        return Err("terminal_output_changed");
                    }
                }
            }
        }
        if completed {
            self.validate_completion(output, &additions)?;
        }
        // Final message materialization can still fail, for example on an
        // unoffered function. Keep the streamed state until the batch settles.
        let queued = self.updates.len();
        let previous: Vec<_> = additions
            .iter()
            .map(|(&index, item)| (index, item.id()))
            .chain(evidence.iter().map(|update| {
                let index = update.index();
                (index, self.items[&index].id())
            }))
            .map(|(index, id)| {
                (
                    index,
                    id.to_owned(),
                    self.items.get(&index).cloned(),
                    self.partial.get(id).cloned(),
                )
            })
            .collect();
        let result = self.publish_terminal(additions, evidence, completed);
        if result.is_err() {
            self.updates.truncate(queued);
            for (index, id, item, partial) in previous {
                self.items.remove(&index);
                self.partial.remove(&id);
                self.done_ids.remove(&id);
                if let Some(item) = item {
                    self.items.insert(index, item);
                    self.done_ids.insert(id.clone());
                }
                if let Some(partial) = partial {
                    self.partial.insert(id, partial);
                }
            }
        }
        result
    }

    fn publish_terminal(
        &mut self,
        additions: BTreeMap<usize, WireItem>,
        evidence: Vec<TerminalEvidence>,
        completed: bool,
    ) -> Result<Option<Vec<Message>>, &'static str> {
        for (index, item) in additions {
            if let Some(previous) = self.items.remove(&index) {
                self.done_ids.remove(previous.id());
            }
            self.complete_item(index, item)?;
        }
        for update in evidence {
            match update {
                TerminalEvidence::Search(index, report) => {
                    let WireItem::WebSearchCall { id, call } =
                        self.items.get_mut(&index).expect("reconciled search item")
                    else {
                        unreachable!();
                    };
                    let id = id.clone();
                    *call = report;
                    let observation = call.evidence();
                    self.evidence(&id, observation)?;
                }
                TerminalEvidence::Citations(index, citations) => {
                    let id = self.items[&index].id().to_owned();
                    for citation in citations {
                        self.evidence(&id, citation)?;
                    }
                }
            }
        }
        if completed
            && self
                .partial
                .values()
                .all(|item| item.visible.refusal.is_empty())
        {
            return self.completed_messages().map(Some);
        }
        Ok(None)
    }

    fn response_identity(&mut self, id: Option<String>) -> Result<(), &'static str> {
        if let Some(id) = id {
            if !valid_item_id(&id)
                || self
                    .response_id
                    .as_ref()
                    .is_some_and(|previous| previous != &id)
            {
                return Err("response_identity_changed");
            }
            self.response_id = Some(id);
        }
        Ok(())
    }

    fn terminal_metadata(
        &mut self,
        id: Option<String>,
        usage: Option<TokenUsage>,
    ) -> Result<(), &'static str> {
        self.response_identity(id)?;
        if let Some(usage) = usage {
            self.usage.observe(
                &self.attempt,
                self.scope.producer.as_str(),
                [
                    (INPUT_TOKENS, usage.input_tokens),
                    (OUTPUT_TOKENS, usage.output_tokens),
                    (
                        CACHED_INPUT_TOKENS,
                        usage.input_tokens_details.and_then(|d| d.cached_tokens),
                    ),
                    (
                        REASONING_OUTPUT_TOKENS,
                        usage.output_tokens_details.and_then(|d| d.reasoning_tokens),
                    ),
                ],
                true,
                &mut self.updates,
            );
        }
        Ok(())
    }

    fn partial_item(&mut self, id: &str) -> Result<&mut PartialItem, &'static str> {
        let ordinal = self.partial.len();
        match self.partial.entry(id.into()) {
            std::collections::btree_map::Entry::Occupied(entry) => Ok(entry.into_mut()),
            std::collections::btree_map::Entry::Vacant(entry) => {
                if !valid_item_id(id) {
                    return Err("invalid_output_item_identity");
                }
                let message = short_identity("message", &(&self.attempt, id))
                    .and_then(MessageId::new)
                    .map_err(|_| "output_item_identity_failed")?;
                Ok(entry.insert(PartialItem {
                    message: Message {
                        id: message,
                        role: Role::Assistant,
                        phase: None,
                        content: Vec::new(),
                        provenance: Provenance {
                            source: self.scope.producer.to_string(),
                            kind: ProvenanceKind::Generated,
                            fingerprint: None,
                        },
                    },
                    ordinal,
                    visible: Visible::default(),
                    annotations: BTreeMap::new(),
                    search: None,
                    message_body_omitted: false,
                }))
            }
        }
    }

    fn delta(&mut self, id: &str, channel: Channel, delta: &str) -> Result<(), &'static str> {
        if self.done_ids.contains(id) {
            return Err("output_item_already_completed");
        }
        let partial = self.partial_item(id)?;
        partial.visible.select(channel).push_str(delta);
        let message = partial.message.id.clone();
        self.emit(message, channel, delta);
        Ok(())
    }

    fn emit(&mut self, message: MessageId, channel: Channel, delta: &str) {
        if delta.is_empty() {
            return;
        }
        let text = delta.into();
        let update = match channel {
            Channel::Text | Channel::Refusal => InferenceUpdate::TextDelta { message, text },
            Channel::Reasoning => InferenceUpdate::ReasoningDelta { message, text },
        };
        self.updates.push_back(ProviderEvent::Update(update));
    }

    fn complete_item(&mut self, index: usize, mut item: WireItem) -> Result<(), &'static str> {
        let id = item.id().to_owned();
        if self.items.contains_key(&index) || self.done_ids.contains(&id) {
            return Err("output_item_identity_reused");
        }
        match &mut item {
            WireItem::Message { .. } | WireItem::Reasoning { .. }
                if self.partial.get(&id).is_some_and(|part| {
                    part.message.content.iter().any(|content| {
                        matches!(
                            content,
                            Content::ProviderEvidence(ProviderEvidence::WebSearch { .. })
                        )
                    })
                }) =>
            {
                return Err("output_item_type_changed");
            }
            WireItem::Message {
                role,
                phase,
                content,
                ..
            } => {
                if role.as_deref().is_some_and(|role| role != "assistant") {
                    return Err("invalid_output_message_role");
                }
                let partial = self.partial_item(&id)?;
                partial.message.phase = phase.map(Into::into);
                if partial.visible.reasoning.is_empty() {
                    partial.message_body_omitted = content.is_none();
                    let content = content.get_or_insert_with(|| {
                        let mut parts = Vec::new();
                        if !partial.visible.text.is_empty() {
                            parts.push(WireContent::OutputText {
                                text: partial.visible.text.clone(),
                                annotations: Vec::new(),
                            });
                        }
                        if !partial.visible.refusal.is_empty() {
                            parts.push(WireContent::Refusal {
                                refusal: partial.visible.refusal.clone(),
                            });
                        }
                        parts
                    });
                    let mut final_text = String::new();
                    let mut refusal = String::new();
                    let pending = std::mem::take(&mut partial.annotations);
                    let mut offset = 0;
                    let mut citations = Vec::new();
                    for (part_index, part) in content.iter_mut().enumerate() {
                        match part {
                            WireContent::OutputText { text, annotations } => {
                                let count = text.chars().count();
                                if self.search {
                                    for annotation in annotations
                                        .iter()
                                        .chain(
                                            pending
                                                .range((part_index, 0)..=(part_index, usize::MAX))
                                                .map(|(_, v)| v),
                                        )
                                        .take(search::MAX_CITATIONS)
                                    {
                                        if let Some(citation) =
                                            search::citation(annotation, count, offset)
                                        {
                                            citations.push(citation);
                                        }
                                    }
                                }
                                annotations.clear();
                                final_text.push_str(text);
                                offset += count;
                            }
                            WireContent::Refusal { refusal: text } => refusal.push_str(text),
                        }
                    }
                    self.sync_text(&id, Channel::Text, &final_text)?;
                    self.sync_text(&id, Channel::Refusal, &refusal)?;
                    for citation in citations {
                        self.evidence(&id, citation)?;
                    }
                    *role = Some("assistant".into());
                } else {
                    return Err("output_item_type_changed");
                }
            }
            WireItem::Reasoning { summary, .. } => {
                let partial = self.partial_item(&id)?;
                if !partial.visible.text.is_empty() || !partial.visible.refusal.is_empty() {
                    return Err("output_item_type_changed");
                }
                let text: String = summary
                    .iter()
                    .map(|Summary::SummaryText { text }| text.as_str())
                    .collect();
                self.sync_text(&id, Channel::Reasoning, &text)?;
            }
            WireItem::WebSearchCall { call, .. } => {
                self.search_update(&id, std::mem::take(call))?;
                *call = *self
                    .partial_item(&id)?
                    .search
                    .take()
                    .ok_or("output_items_incomplete")?;
            }
            WireItem::FunctionCall { .. } if self.partial.contains_key(&id) => {
                return Err("output_item_type_changed");
            }
            WireItem::FunctionCall { .. } => {
                self.partial_item(&id)?;
            }
        }
        self.done_ids.insert(id);
        self.items.insert(index, item);
        Ok(())
    }

    fn sync_text(&mut self, id: &str, channel: Channel, text: &str) -> Result<(), &'static str> {
        let partial = self.partial_item(id)?;
        let previous = partial.visible.select(channel);
        let suffix = text
            .strip_prefix(previous.as_str())
            .ok_or("output_item_content_changed")?;
        self.delta(id, channel, suffix)
    }

    fn validate_completion(
        &self,
        output: Option<&[Value]>,
        additions: &BTreeMap<usize, WireItem>,
    ) -> Result<(), &'static str> {
        let count = self.items.len()
            + additions
                .keys()
                .filter(|index| !self.items.contains_key(index))
                .count();
        let partial_count = self.partial.len()
            + additions
                .values()
                .filter(|item| !self.partial.contains_key(item.id()))
                .count();
        if count == 0 || count != partial_count {
            return Err("output_items_incomplete");
        }
        if self
            .items
            .keys()
            .chain(additions.keys())
            .any(|&index| index >= count)
        {
            return Err("output_item_order_incomplete");
        }
        if let Some(output) = output
            && count != output.len()
        {
            // Restricted completions may leave the finalized items to the
            // stream. A nonempty abbreviated snapshot can only complete
            // passive output. Every position it supplies matched the stream.
            let passive_output = output.is_empty()
                || self.items.values().chain(additions.values()).all(|item| {
                    matches!(item, WireItem::Message { .. } | WireItem::Reasoning { .. })
                });
            let has_result = self
                .items
                .iter()
                .map(|(index, item)| additions.get(index).unwrap_or(item))
                .chain(additions.values())
                .any(decisive_item);
            if self.scope.endpoint == ResponsesEndpoint::Api
                || count < output.len()
                || !passive_output
                || !has_result
            {
                return Err("terminal_output_changed");
            }
        }
        Ok(())
    }

    fn completed_messages(&self) -> Result<Vec<Message>, &'static str> {
        let mut calls = BTreeSet::new();
        let mut messages = Vec::with_capacity(self.items.len());
        for item in self.items.values() {
            let mut message = self.partial[item.id()].message.clone();
            message.content = match item {
                WireItem::Message {
                    content: Some(content),
                    status,
                    ..
                } => {
                    if status.is_some_and(|status| status != ItemStatus::Completed) {
                        return Err("output_items_incomplete");
                    }
                    content
                        .iter()
                        .map(|part| match part {
                            WireContent::OutputText { text, .. } => Content::Text(text.clone()),
                            WireContent::Refusal { refusal } => Content::Text(refusal.clone()),
                        })
                        .collect()
                }
                WireItem::Message { content: None, .. } => return Err("output_items_incomplete"),
                WireItem::Reasoning { summary, .. } => summary
                    .iter()
                    .map(|Summary::SummaryText { text }| Content::Reasoning(text.clone()))
                    .collect(),
                WireItem::WebSearchCall { .. } => Vec::new(),
                WireItem::FunctionCall {
                    call_id,
                    name,
                    arguments,
                    namespace,
                    encrypted_function_args,
                    status,
                    ..
                } => {
                    if status.is_some_and(|status| status != ItemStatus::Completed) {
                        return Err("output_items_incomplete");
                    }
                    if calls.len() >= self.limits.max_tool_calls {
                        return Err("tool_call_limit");
                    }
                    if !calls.insert(call_id) {
                        return Err("invalid_tool_call_identity");
                    }
                    if namespace.is_some() || encrypted_function_args.is_some() {
                        return Err("unsupported_function_call");
                    }
                    let tool = self.names.get(name).cloned().ok_or("unoffered_tool_call")?;
                    if arguments.len() > self.limits.max_tool_argument_bytes {
                        return Err("tool_argument_limit");
                    }
                    let arguments = json_arguments(arguments);
                    let id = short_identity("call", &(&self.attempt, call_id))
                        .and_then(ToolCallId::new)
                        .map_err(|_| "tool_call_identity_failed")?;
                    vec![Content::ToolCall(ToolCall {
                        id,
                        tool,
                        arguments,
                    })]
                }
            };
            message
                .content
                .extend(self.partial[item.id()].message.content.iter().cloned());
            let state = self
                .scope
                .state(&message, item)
                .map_err(|_| "provider_state_limit")?;
            message.content.push(Content::ProviderState(state));
            messages.push(message);
        }
        Ok(messages)
    }

    fn protocol_failure(&mut self, code: &'static str) {
        let (status, kind) = match code {
            "provider_state_limit" | "tool_call_limit" | "tool_argument_limit" => {
                (InferenceStatus::Limited, FailureKind::OutputLimit)
            }
            _ => (InferenceStatus::Interrupted, FailureKind::Protocol),
        };
        for partial in self.partial.values_mut() {
            partial.message.phase = Some(MessagePhase::Progress);
        }
        self.finish(status, Some(failure(kind, code)), None);
    }

    fn finish(
        &mut self,
        status: InferenceStatus,
        mut failure: Option<InferenceFailure>,
        messages: Option<Vec<Message>>,
    ) {
        self.finished = true;
        self.wire.close();
        if let Some(failure) = &mut failure
            && self
                .partial
                .values()
                .any(|item| !item.visible.refusal.is_empty())
        {
            failure.retry = None;
        }
        let messages = messages.unwrap_or_else(|| {
            let mut partial: Vec<_> = std::mem::take(&mut self.partial).into_values().collect();
            partial.sort_by_key(|item| item.ordinal);
            partial
                .into_iter()
                .filter_map(|mut item| {
                    let mut visible = item.visible.projection();
                    visible.append(&mut item.message.content);
                    item.message.content = visible;
                    (!item.message.content.is_empty()).then_some(item.message)
                })
                .collect()
        });
        self.updates
            .push_back(ProviderEvent::Finished(InferenceOutcome {
                status,
                messages,
                usage: self.usage.finish(false),
                failure,
                receipt: None,
                terminal_receipt: None,
            }));
    }
}

fn agrees(value: &Value, field: &str, stream: &impl Serialize) -> bool {
    value.get(field).is_none_or(|supplied| {
        serde_json::to_value(stream).is_ok_and(|expected| supplied == &expected)
    })
}

fn agrees_optional(value: &Value, field: &str, stream: &impl Serialize) -> bool {
    value[field].is_null() || agrees(value, field, stream)
}

fn parse_terminal_item(value: &Value) -> Result<WireItem, &'static str> {
    WireItem::deserialize(value).map_err(|_| "invalid_responses_event")
}

fn parse_terminal_content(parts: &[Value]) -> Result<Vec<WireContent>, &'static str> {
    parts
        .iter()
        .map(|part| WireContent::deserialize(part).map_err(|_| "invalid_responses_event"))
        .collect()
}

fn decisive_item(item: &WireItem) -> bool {
    match item {
        WireItem::FunctionCall { .. } => true,
        WireItem::Message {
            content: Some(parts),
            phase,
            ..
        } => parts.iter().any(|part| match part {
            WireContent::OutputText { text, .. } => {
                matches!(phase, None | Some(WirePhase::FinalAnswer)) && !text.trim().is_empty()
            }
            WireContent::Refusal { refusal } => !refusal.trim().is_empty(),
        }),
        _ => false,
    }
}

fn valid_item_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 256
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn failure(kind: FailureKind, code: &str) -> InferenceFailure {
    InferenceFailure {
        kind,
        code: code.into(),
        retry_after_ms: None,
        dispatch: None,
        source: None,
        retry: None,
    }
}

fn provider_error(
    event_code: Option<&str>,
    error: Option<&WireError>,
    message: Option<&str>,
) -> (InferenceStatus, Option<InferenceFailure>) {
    let explicit_code = error
        .and_then(WireError::normalized_code)
        .or_else(|| error.and_then(WireError::explicit_code))
        .or(event_code);
    let code = explicit_code.or_else(|| error.and_then(WireError::code));
    if matches!(
        code,
        Some(
            "content_filter"
                | "cyber_policy"
                | "bio_policy"
                | "refusal"
                | "content_policy_violation"
                | "image_content_policy_violation"
        )
    ) {
        return (InferenceStatus::Refused, None);
    }
    let rate_limited = matches!(explicit_code, Some("rate_limit_exceeded" | "slow_down"));
    let advice = error.and_then(WireError::retry_after_ms).or_else(|| {
        if rate_limited {
            parse_rate_limit_delay(error.and_then(WireError::message).or(message)?)
        } else {
            None
        }
    });
    let sampling = match explicit_code {
        Some("server_is_overloaded" | "policy_capacity_unavailable") => {
            Some(RetryEligibility::ServerDirected)
        }
        Some("rate_limit_exceeded" | "slow_down" | "server_error") => {
            Some(RetryEligibility::Backoff)
        }
        _ => None,
    };
    let mut failure = classify_stream_error(code, advice, sampling);
    if rate_limited {
        failure.code = "provider_stream_rate_limit".into();
    }
    let status = if failure.kind == FailureKind::ContextLimit {
        InferenceStatus::Limited
    } else {
        InferenceStatus::Failed
    };
    (status, Some(failure))
}

/// Responses rate-limit diagnostics sometimes include a delay without headers.
/// Accept only a short, explicit numeric value and units after the provider's
/// fixed phrase; do not retain the surrounding message.
fn parse_rate_limit_delay(message: &str) -> Option<u64> {
    if message.len() > 4096 {
        return None;
    }
    let message = message.to_ascii_lowercase();
    let value = message.split_once("try again in")?.1.trim_start();
    let end = value.find(|character: char| !character.is_ascii_digit() && character != '.')?;
    let (number, rest) = value.split_at(end);
    if !number.as_bytes().first()?.is_ascii_digit() {
        return None;
    }
    let suffix = rest.trim_start();
    let unit = suffix
        .split(|character: char| !character.is_ascii_alphabetic())
        .next()?;
    let number = number.parse::<f64>().ok()?;
    let millis = match unit {
        "ms" => number,
        "s" | "second" | "seconds" => number * 1000.0,
        _ => return None,
    };
    Some(millis.ceil() as u64)
}
