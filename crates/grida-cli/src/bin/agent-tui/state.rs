//! Local drafts and a projection of the host's most recent observation.

use crate::protocol::{
    COMPACT_START, Checkout, Mutation, OptionLabel, ProviderRetry, ProviderRetryUpdate, Question,
    QuestionBody, Questions, Snapshot, SubmittedDraft, TurnSummary, request_id,
};
use agent_client_protocol::v1::schema::ContentBlock;
use serde_json::{Value, json};
use std::collections::VecDeque;

#[derive(Default)]
pub struct State {
    pub approval: Option<crate::approval::Approval>,
    pub snapshot: Option<Snapshot>,
    terminal_summary: Option<TurnSummary>,
    provider_retry_update: Option<ProviderRetryUpdate>,
    pub ordinary: String,
    ordinary_revision: u64,
    other_drafts: VecDeque<String>,
    pub edit: Option<Edit>,
    pub question: Option<QuestionDraft>,
    pub question_focused: bool,
    pub selected: usize,
    pub scroll: u16,
}

pub struct Edit {
    pub checkout: Checkout,
    pub text: String,
    pub attachments: usize,
}

pub struct Observed {
    pub approval: Option<crate::approval::Approval>,
    pub snapshot: Snapshot,
    pub prompt: Option<Vec<ContentBlock>>,
    pub questions: Option<Questions>,
}

impl State {
    /// Returns true when the active turn or its retained activity has changed.
    pub fn observe(&mut self, observed: Observed) -> bool {
        let previous = self
            .snapshot
            .as_ref()
            .and_then(|view| view.current.as_ref());
        let current = observed.snapshot.current.as_ref();
        let mut next = observed
            .approval
            .filter(|a| current.is_some_and(|t| a.matches(t)));
        if let (Some(old), Some(fresh)) = (&self.approval, &mut next)
            && old.wait == fresh.wait
            && old.turn == fresh.turn
        {
            fresh.scroll = old.scroll;
        }
        self.approval = next;
        let changed = previous.map(|turn| &turn.turn_id) != current.map(|turn| &turn.turn_id);
        let journal_changed =
            previous.map(|turn| turn.journal_position) != current.map(|turn| turn.journal_position);
        let selected = self
            .snapshot
            .as_ref()
            .and_then(|view| view.queue.get(self.selected))
            .and_then(|selected| {
                observed
                    .snapshot
                    .queue
                    .iter()
                    .position(|row| row.input_id == selected.input_id)
            });
        self.selected = selected.unwrap_or_else(|| {
            self.selected
                .min(observed.snapshot.queue.len().saturating_sub(1))
        });
        match observed.snapshot.queue_checkout.as_ref() {
            Some(checkout)
                if self
                    .edit
                    .as_ref()
                    .is_none_or(|edit| &edit.checkout != checkout) =>
            {
                self.edit = observed.prompt.map(|prompt| {
                    let mut captions = Vec::new();
                    let mut attachments = 0;
                    for part in prompt {
                        if let ContentBlock::Text(text) = part {
                            captions.push(text.text);
                        } else {
                            attachments += 1;
                        }
                    }
                    Edit {
                        checkout: checkout.clone(),
                        text: captions.join("\n"),
                        attachments,
                    }
                });
            }
            None => self.edit = None,
            _ => {}
        }
        let fresh = observed.questions.and_then(QuestionDraft::from_pending);
        match (fresh, self.question.as_mut()) {
            (Some(fresh), Some(old)) if fresh.wait_id == old.wait_id && fresh.turn == old.turn => {
                old.control_revision = fresh.control_revision;
                old.history_position = fresh.history_position;
            }
            (Some(fresh), _) => {
                self.question = Some(fresh);
                self.question_focused = true;
            }
            (None, _) if changed || current.is_none_or(|turn| !turn.input_needed) => {
                self.question = None;
                self.question_focused = false;
            }
            _ => {}
        }
        if self.terminal_summary.as_ref().is_some_and(|summary| {
            observed
                .snapshot
                .latest_failure()
                .is_none_or(|latest| latest.turn_id != summary.turn_id)
        }) {
            self.terminal_summary = None;
        }
        self.snapshot = Some(observed.snapshot);
        changed || journal_changed
    }

    pub fn note_provider_retry(&mut self, update: ProviderRetryUpdate) {
        if update
            .provider_retry
            .as_ref()
            .is_some_and(|retry| !retry.valid())
            || self.snapshot.as_ref().is_some_and(|view| {
                view.latest
                    .as_ref()
                    .is_some_and(|turn| turn.is_settled() && turn.turn_id == update.turn_id)
                    || view.current.as_ref().is_some_and(|turn| {
                        turn.turn_id != update.turn_id
                            || turn.journal_position >= update.journal_position
                    })
            })
            || self.provider_retry_update.as_ref().is_some_and(|previous| {
                previous.turn_id == update.turn_id
                    && previous.journal_position >= update.journal_position
            })
        {
            return;
        }
        self.provider_retry_update = Some(update);
    }

    pub fn provider_retry(&self) -> Option<&ProviderRetry> {
        let snapshot = self.snapshot.as_ref()?;
        let turn = snapshot.current.as_ref()?;
        if turn.disposition != "running" || turn.paused || turn.cancelled {
            return None;
        }
        let retry = match self.provider_retry_update.as_ref() {
            Some(update)
                if update.turn_id == turn.turn_id
                    && update.journal_position > turn.journal_position =>
            {
                update.provider_retry.as_ref()
            }
            _ => snapshot.provider_retry.as_ref(),
        };
        retry.filter(|retry| retry.valid())
    }

    pub fn note_terminal_summary(&mut self, summary: TurnSummary) {
        if self
            .snapshot
            .as_ref()
            .and_then(Snapshot::latest_failure)
            .is_some_and(|turn| turn.turn_id == summary.turn_id)
        {
            self.terminal_summary = Some(summary);
        }
    }

    pub fn terminal_failure_text(&self) -> Option<&str> {
        let latest = self.snapshot.as_ref()?.latest_failure()?;
        let summary = self.terminal_summary.as_ref()?;
        (summary.turn_id == latest.turn_id).then_some(summary.text.as_str())
    }

    pub fn completion_draft(&self) -> Option<&str> {
        if self.question_focused {
            return None;
        }
        if let Some(edit) = &self.edit {
            return Some(&edit.text);
        }
        if self
            .snapshot
            .as_ref()
            .is_some_and(|view| view.queue_checkout.is_some())
        {
            return None;
        }
        Some(&self.ordinary)
    }

    pub fn input(&mut self) -> &mut String {
        match (
            self.question_focused,
            self.question.as_mut(),
            self.edit.as_mut(),
        ) {
            (true, Some(question), _) => &mut question.text,
            (_, _, Some(edit)) => &mut edit.text,
            _ => {
                self.ordinary_revision = self.ordinary_revision.wrapping_add(1);
                &mut self.ordinary
            }
        }
    }

    pub fn enter(&mut self, session: &str) -> Option<Mutation> {
        let snapshot = self.snapshot.as_ref()?;
        if self.question_focused
            && let Some(question) = self.question.as_mut()
        {
            let text = question.text.trim();
            if text.is_empty() {
                return None;
            }
            let selected = text
                .parse::<usize>()
                .ok()
                .and_then(|number| number.checked_sub(1));
            let answer = if let Some(index) =
                selected.filter(|index| *index < question.current().options.len())
            {
                json!({"kind":"choice","index":index})
            } else {
                json!({"kind":"text","text":text})
            };
            return question.answer(session, snapshot.session_revision, answer);
        }
        if let Some(edit) = &self.edit {
            if edit.text.trim().is_empty() && edit.attachments == 0 {
                return None;
            }
            return self.reinsert(session, Some(edit.text.clone()));
        }
        if self.ordinary.trim() == "/compact" {
            if snapshot.busy() || snapshot.queue_checkout.is_some() {
                return None;
            }
            let id = request_id();
            return Some(Mutation {
                params: json!({"sessionId":session,"requestId":id}),
                id,
                method: COMPACT_START,
                queue_action: None,
                draft: Some(self.take_draft()),
            });
        }
        self.message(session, snapshot.steer_target().map(str::to_owned))
    }

    pub fn queue(&mut self, session: &str) -> Option<Mutation> {
        self.message(session, None)
    }

    fn message(&mut self, session: &str, target: Option<String>) -> Option<Mutation> {
        let snapshot = self.snapshot.as_ref()?;
        if snapshot.queue_checkout.is_some() || matches!(self.ordinary.trim(), "" | "/compact") {
            return None;
        }
        let id = request_id();
        let mut params = json!({
            "sessionId":session,"inputId":id,"prompt":[{"type":"text","text":self.ordinary}]
        });
        if let Some(turn) = target {
            params["destination"] = json!({"kind":"steer","expectedTurnId":turn});
        }
        Some(Mutation {
            params,
            id,
            method: if snapshot.busy() { "enqueue" } else { "submit" },
            queue_action: None,
            draft: Some(self.take_draft()),
        })
    }

    fn take_draft(&mut self) -> SubmittedDraft {
        self.ordinary_revision = self.ordinary_revision.wrapping_add(1);
        SubmittedDraft {
            revision: self.ordinary_revision,
            text: std::mem::take(&mut self.ordinary),
        }
    }

    pub fn committed(&mut self, action: &Mutation) {
        if action.method == "answer-approval"
            && self
                .approval
                .as_ref()
                .is_some_and(|a| action.params["waitId"] == a.wait)
        {
            self.approval = None;
        }
        if action.queue_action == Some("reinsert") {
            self.edit = None;
            if let Some(snapshot) = self.snapshot.as_mut() {
                snapshot.queue_checkout = None;
            }
        }
    }

    pub fn refused(&mut self, action: Mutation) {
        let Some(SubmittedDraft { revision, text }) = action.draft else {
            return;
        };
        if action.method == COMPACT_START && revision != self.ordinary_revision {
            return;
        }
        if self.ordinary.is_empty() {
            self.ordinary_revision = self.ordinary_revision.wrapping_add(1);
            self.ordinary = text;
        } else {
            self.other_drafts.push_front(text);
        }
    }

    pub fn can_switch_drafts(&self) -> bool {
        !self.other_drafts.is_empty() && self.edit.is_none() && self.completion_draft().is_some()
    }

    pub fn switch_drafts(&mut self) {
        if self.can_switch_drafts()
            && let Some(draft) = self.other_drafts.pop_front()
        {
            let previous = std::mem::replace(self.input(), draft);
            if !previous.is_empty() {
                self.other_drafts.push_back(previous);
            }
        }
    }

    pub fn skip(&mut self, session: &str) -> Option<Mutation> {
        if !self.question_focused {
            return None;
        }
        let snapshot = self.snapshot.as_ref()?;
        self.question.as_mut()?.answer(
            session,
            snapshot.session_revision,
            json!({"kind":"skipped"}),
        )
    }

    pub fn checkout(&self, session: &str) -> Option<Mutation> {
        let snapshot = self.snapshot.as_ref()?;
        let queued = snapshot
            .queue
            .get(self.selected)
            .filter(|row| row.checkoutable)?;
        if snapshot.queue_checkout.is_some() {
            return None;
        }
        let id = request_id();
        Some(Mutation {
            params: json!({"sessionId":session,"requestId":id,
                "expectedSessionRevision":snapshot.session_revision,"inputId":queued.input_id}),
            id,
            method: "queue-checkout",
            queue_action: Some("checkout"),
            draft: None,
        })
    }

    pub fn reinsert(&self, session: &str, text: Option<String>) -> Option<Mutation> {
        let checkout = self.snapshot.as_ref()?.queue_checkout.as_ref()?;
        let id = request_id();
        let mut params =
            json!({"sessionId":session,"requestId":id,"checkoutId":checkout.checkout_id});
        if let Some(text) = text {
            params["text"] = json!(text);
        }
        Some(Mutation {
            id,
            method: "queue-reinsert",
            params,
            queue_action: Some("reinsert"),
            draft: None,
        })
    }

    pub fn steer(&self, session: &str) -> Option<Mutation> {
        let snapshot = self.snapshot.as_ref()?;
        let queued = snapshot
            .queue
            .get(self.selected)
            .filter(|row| row.steerable)?;
        let turn = snapshot.current.as_ref()?;
        let id = request_id();
        Some(Mutation {
            params: json!({"inputId":queued.input_id,"task":{
                "sessionId":session,"requestId":id,"turnId":turn.turn_id,
                "expectedSessionRevision":snapshot.session_revision,"expectedControlRevision":turn.control_revision,
            }}),
            id,
            method: "steer-queued",
            queue_action: Some("steer"),
            draft: None,
        })
    }

    pub fn resume(&self, session: &str) -> Option<Mutation> {
        let snapshot = self
            .snapshot
            .as_ref()
            .filter(|view| view.can_resume_queue())?;
        let id = request_id();
        Some(Mutation {
            params: json!({"sessionId":session,"requestId":id,"expectedSessionRevision":snapshot.session_revision}),
            id,
            method: "resume-queue",
            queue_action: None,
            draft: None,
        })
    }
}

pub struct QuestionDraft {
    pub wait_id: String,
    turn: String,
    control_revision: u64,
    history_position: u64,
    pub items: Vec<Question>,
    pub index: usize,
    answers: Vec<Value>,
    pub text: String,
}

impl QuestionDraft {
    fn from_pending(questions: Questions) -> Option<Self> {
        let wait = questions
            .questions
            .into_iter()
            .find(|wait| wait.style == "answer_dependent")?;
        let items = match wait.body {
            QuestionBody::Batch { questions } => questions,
            QuestionBody::Legacy { question, options } => vec![Question {
                id: "question".into(),
                question,
                options: options
                    .into_iter()
                    .map(|label| OptionLabel { label })
                    .collect(),
            }],
        };
        if items.is_empty() {
            return None;
        }
        Some(Self {
            wait_id: wait.wait_id,
            turn: questions.turn_id,
            control_revision: questions.control_revision,
            history_position: questions.history_position,
            items,
            index: 0,
            answers: Vec::new(),
            text: String::new(),
        })
    }

    pub fn current(&self) -> &Question {
        &self.items[self.index]
    }

    fn answer(&mut self, session: &str, revision: u64, answer: Value) -> Option<Mutation> {
        self.answers.truncate(self.index);
        self.answers
            .push(json!({"id":self.current().id,"answer":answer}));
        if self.index + 1 < self.items.len() {
            self.index += 1;
            self.text.clear();
            return None;
        }
        let id = request_id();
        Some(Mutation {
            params: json!({"sessionId":session,"turnId":self.turn,"requestId":id,"expectedSessionRevision":revision,
               "expectedControlRevision":self.control_revision,"expectedHistoryPosition":self.history_position,
               "waitId":self.wait_id,"answers":self.answers}),
            id,
            method: "answer-question-v2",
            queue_action: None,
            draft: None,
        })
    }
}
