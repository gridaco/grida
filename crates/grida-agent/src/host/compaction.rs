//! Owned context compaction over the ordinary runtime inference boundary.
//! GRIDA-SEC-006 preserves the captured provider principal and scope on recovery.

use super::*;
use agent_kit_core::history::HistoryRecord;
use agent_kit_core::inference::{
    FailureKind, InferenceFailure, InferenceOutcome, InferenceRequest, InferenceStatus,
    PreparedRequest,
};
use agent_kit_core::messages::OutcomeStatus;
use agent_kit_core::turn::{OperationInput, OperationOutcome, TurnState};
use agent_kit_runtime::{
    CompletionDraft, FinishOutcome, OpenedTurn, OperationKey, SuspendOutcome, SuspensionDraft,
};
use agent_kit_store_sqlite::context::{
    ContextInstall, ContextPrefix, ModelContextSelection, TurnContextInstall, UnpromptedClaim,
};
use agent_kit_store_sqlite::history::{HistoryBasis, HistorySeed, RetainedHistory};
use grida_agent_master::compaction::{
    CompactionAccount, CompactionActivityStatus, CompactionFailure, CompactionProgress, Coverage,
    HistoricalSuffix, HistoryWindow, SummaryFocus, SummaryRequest, compaction_progress,
    foreground_pressure, reclaimable_history, same_context_scope, select_history, summary_request,
};
use grida_agent_master::read_account;
use grida_agent_master::usage::InferenceUsage;

const PLAN_SCHEMA: &str = "grida.agent.native.compaction.plan";
const MAX_PRE_DISPATCH_IDENTITIES: usize = 4;
const AUTOMATIC_TURN_PREFIX: &str = "automatic-compact/";
const AUTOMATIC_SOURCE_BYTES: usize = 96 * 1024;

/// Automatic compaction has a host-owned turn identity that survives recovery.
pub(crate) fn is_automatic_turn(turn: &TurnId) -> bool {
    turn.as_str().starts_with(AUTOMATIC_TURN_PREFIX)
}

pub(crate) fn is_compaction_turn(turn: &TurnId) -> bool {
    turn.as_str().starts_with("compact/") || is_automatic_turn(turn)
}

#[derive(Clone)]
pub struct CompactRequest {
    pub session: SessionId,
    pub request: ChangeId,
    pub recover: bool,
    pub instructions: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompactionStatus {
    Running,
    Suspended,
    Interrupted,
    Installed,
    Stale,
    Failed,
    Stopped,
    Uncertain,
    NoChange,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactionReport {
    pub turn_id: Option<TurnId>,
    pub status: CompactionStatus,
    pub covered_records: Option<usize>,
    pub failure: Option<CompactionFailure>,
    pub provider_failure: Option<agent_kit_core::inference::InferenceFailure>,
    pub inference_usage: Option<InferenceUsage>,
}

impl CompactionReport {
    fn state(turn_id: Option<TurnId>, status: CompactionStatus) -> Self {
        Self {
            turn_id,
            status,
            covered_records: None,
            failure: None,
            provider_failure: None,
            inference_usage: None,
        }
    }
}

#[derive(Serialize, Deserialize)]
pub(super) struct CompactionPlan {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) route: Option<super::execution_routes::Selection>,
    source: HistoryBasis,
    request: PreparedRequest,
    coverage: Coverage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    covered_through: Option<TurnId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    focus: Option<Fingerprint>,
}

impl CompactionPlan {
    fn prepare(
        route: Option<super::execution_routes::Selection>,
        execution: &Execution,
        source: HistoryBasis,
        summary: SummaryRequest,
        focus: Option<&SummaryFocus>,
    ) -> Result<Self> {
        Ok(Self {
            route,
            source,
            request: execution.provider.prepare(summary.inference)?,
            coverage: summary.coverage,
            covered_through: summary.covered_through,
            focus: focus_fingerprint(focus)?,
        })
    }

    fn checkpoint(&self) -> Result<Envelope> {
        encode(PLAN_SCHEMA, if self.focus.is_some() { 2 } else { 1 }, self)
    }
}

pub(super) struct AutomaticCompaction {
    head: ChangeId,
    expected_revision: SessionRevision,
    plan: CompactionPlan,
}

impl StoredPrompt {
    pub(super) fn allows_automatic_compaction(&self) -> bool {
        self.goal.is_none()
            && self.subagent.is_none()
            // Older inputs captured limits even when their Ultra turn disabled compaction.
            && self.automatic_compaction.unwrap_or(self.effort.is_none())
    }
}

enum ManualCompaction {
    NoChange,
    Existing(Box<RecordedCompaction>),
    Started(Box<StartedCompaction>),
}

struct RecordedCompaction {
    view: TurnView,
    plan: CompactionPlan,
}

struct StartedCompaction {
    host: Host,
    turn: TurnId,
    completion: oneshot::Receiver<Result<RunResult>>,
}

impl Host {
    pub(crate) async fn running_standalone_compaction(
        &self,
        session: &SessionId,
    ) -> Option<TurnId> {
        if !self
            .work
            .lock()
            .await
            .active
            .get(session)
            .is_some_and(|active| active.admitted)
        {
            return None;
        }
        let current = self.store.inspect(session.clone()).await.ok()?.current?;
        (is_compaction_turn(&current.binding.turn)
            && current.disposition == agent_kit_sessions::TurnDisposition::Running
            && current.controls.admits_work())
        .then_some(current.binding.turn)
    }

    pub async fn compact(&self, request: CompactRequest) -> Result<CompactionReport> {
        self.compact_observed(request, None).await
    }

    /// Admit manual compaction and leave execution with the registered worker.
    pub(crate) async fn start_compaction(&self, request: CompactRequest) -> Result<Option<TurnId>> {
        self.owned_control(move |host| async move {
            match host.admit_manual_compaction(request).await? {
                ManualCompaction::NoChange => Ok(None),
                ManualCompaction::Existing(record) => Ok(Some(record.view.binding.turn)),
                ManualCompaction::Started(started) => Ok(Some(started.turn)),
            }
        })
        .await
    }

    pub(crate) async fn compact_observed(
        &self,
        request: CompactRequest,
        accepted: Option<oneshot::Sender<TurnId>>,
    ) -> Result<CompactionReport> {
        self.owned_control(move |host| async move {
            let session = request.session.clone();
            let StartedCompaction {
                host,
                turn,
                completion,
            } = match host.admit_manual_compaction(request).await? {
                ManualCompaction::NoChange => {
                    return Ok(CompactionReport::state(None, CompactionStatus::NoChange));
                }
                ManualCompaction::Existing(record) => {
                    return host.read_compaction_report(&session, *record).await;
                }
                ManualCompaction::Started(started) => *started,
            };
            if let Some(accepted) = accepted {
                let _ = accepted.send(turn.clone());
            }
            match completion
                .await
                .map_err(|_| problem(ErrorKind::Uncertain, "compaction_worker_interrupted"))??
            {
                RunResult::Settled(outcome) => {
                    let plan = host
                        .compaction_plan(session.clone(), turn.clone())
                        .await?
                        .ok_or_else(|| {
                            problem(ErrorKind::InvalidState, "compaction_plan_missing")
                        })?;
                    host.report_compaction(&session, &turn, &plan, &outcome)
                        .await
                }
                RunResult::Suspended => Ok(CompactionReport::state(
                    Some(turn),
                    CompactionStatus::Suspended,
                )),
                RunResult::InputRequired(_) => Err(problem(
                    ErrorKind::InvalidState,
                    "unexpected_compaction_input",
                )),
            }
        })
        .await
    }

    async fn admit_manual_compaction(&self, request: CompactRequest) -> Result<ManualCompaction> {
        let CompactRequest {
            session,
            request,
            recover,
            instructions,
        } = request;
        self.refuse_in_side_chat(&session, side_chats::Refusal::Compaction)
            .await?;
        let focus = instructions
            .as_deref()
            .map(SummaryFocus::new)
            .transpose()?
            .flatten();
        let expected_focus = focus_fingerprint(focus.as_ref())?;
        let fingerprint = Fingerprint::of(&(&session, &request))?;
        let turn = TurnId::new(format!(
            "compact/{:x}",
            uuid::Uuid::from_bytes(
                fingerprint.bytes()[..16]
                    .try_into()
                    .expect("fingerprint prefix")
            )
        ))?;
        let inspected = self
            .recorded_compaction(&session, &turn, expected_focus)
            .await?;
        let (host, launch) = match inspected {
            Some(record) if recover && record.view.disposition == TurnDisposition::Interrupted => (
                self.clone(),
                Launch::RecoverCompaction(RecoveryRequest {
                    id: change_id()?,
                    session: session.clone(),
                    turn: turn.clone(),
                    expected_epoch: record.view.binding.epoch,
                }),
            ),
            Some(record) => return Ok(ManualCompaction::Existing(record)),
            None if recover => return Err(problem(ErrorKind::InvalidInput, "turn_missing")),
            None => {
                let (host, revision) = self.for_derived_session(&session).await?;
                (
                    host,
                    Launch::Compact {
                        request,
                        revision,
                        focus,
                    },
                )
            }
        };
        let ticket = {
            let mut work = host.settled_work(&session).await?;
            if !recover {
                // A matching turn may commit after the first lookup. Recheck
                // before this request can register another worker.
                if let Some(record) = host
                    .recorded_compaction(&session, &turn, expected_focus)
                    .await?
                {
                    return Ok(ManualCompaction::Existing(record));
                }
                if work
                    .active
                    .get(&session)
                    .is_some_and(|worker| worker.turn == turn)
                {
                    return Err(problem(
                        ErrorKind::Uncertain,
                        "compaction_admission_pending",
                    ));
                }
            }
            host.register(&mut work, session, turn.clone(), launch)?
        };
        match ticket
            .admission
            .await
            .map_err(|_| problem(ErrorKind::Uncertain, "compaction_admission_interrupted"))?
        {
            Ok(_) => Ok(ManualCompaction::Started(Box::new(StartedCompaction {
                host,
                turn,
                completion: ticket.completion,
            }))),
            Err(error) if error.code == "compaction_nothing_to_do" => {
                Ok(ManualCompaction::NoChange)
            }
            Err(error) => Err(error),
        }
    }

    async fn recorded_compaction(
        &self,
        session: &SessionId,
        turn: &TurnId,
        expected_focus: Option<Fingerprint>,
    ) -> Result<Option<Box<RecordedCompaction>>> {
        let view = match self.store.inspect_turn(session.clone(), turn.clone()).await {
            Ok(view) => view,
            Err(error) if error.code == "turn_missing" => return Ok(None),
            Err(error) => return Err(error),
        };
        let plan = self
            .compaction_plan(session.clone(), turn.clone())
            .await?
            .ok_or_else(|| problem(ErrorKind::Conflict, "compaction_identity_reused"))?;
        if plan.focus != expected_focus {
            return Err(problem(ErrorKind::Conflict, "compaction_identity_reused"));
        }
        Ok(Some(Box::new(RecordedCompaction { view, plan })))
    }

    async fn read_compaction_report(
        &self,
        session: &SessionId,
        record: RecordedCompaction,
    ) -> Result<CompactionReport> {
        let turn = record.view.binding.turn;
        let status = match record.view.disposition {
            TurnDisposition::Settled => {
                let outcome = record.view.outcome.ok_or_else(|| {
                    problem(ErrorKind::InvalidState, "compaction_outcome_missing")
                })?;
                return self
                    .report_compaction(session, &turn, &record.plan, &outcome)
                    .await;
            }
            TurnDisposition::Running => CompactionStatus::Running,
            TurnDisposition::Suspended => CompactionStatus::Suspended,
            TurnDisposition::Interrupted => CompactionStatus::Interrupted,
        };
        Ok(CompactionReport::state(Some(turn), status))
    }

    pub(super) async fn compaction_plan(
        &self,
        session: SessionId,
        turn: TurnId,
    ) -> Result<Option<CompactionPlan>> {
        self.store
            .inspect_turn_with(session, turn, read_compaction_plan)
            .await
    }

    pub(super) async fn admit_compaction(
        &self,
        session: &SessionId,
        turn: &TurnId,
        request: ChangeId,
        revision: Option<u64>,
        focus: Option<&SummaryFocus>,
    ) -> Result<Option<Admitted>> {
        let _admission = self.configuration_admission.lock().await;
        let execution = self.execution()?;
        let view = self.store.inspect(session.clone()).await?;
        if let Some(revision) = revision {
            self.selection_at_revision(&view, revision)?;
        }
        self.check_new_submission(&view).await?;
        require_idle(&view)?;
        if !view.queued.is_empty() {
            return Err(problem(ErrorKind::Conflict, "session_queue_waiting"));
        }
        let prefix = self
            .compaction_prefix(session, &execution.config.model)
            .await?;
        let expected_revision = prefix.history.session_revision;
        let source = prefix.history.basis.clone();
        let has_unprojected_suffix = prefix.unprojected_suffix_after.is_some();
        let (messages, window) = self.compaction_history(session, prefix.history).await?;
        let summary = select_history(
            execution.config.model.clone(),
            execution.config.max_output_tokens,
            &messages,
            &window,
            has_unprojected_suffix,
            HistoricalSuffix::NoAdditionalTurn,
            focus,
        )?
        .ok_or_else(|| problem(ErrorKind::InvalidInput, "compaction_nothing_to_do"))?;
        let plan = CompactionPlan::prepare(
            self.selected_route.clone(),
            execution,
            source,
            summary,
            focus,
        )?;
        let claim = self
            .store
            .claim_unprompted(UnpromptedClaim {
                session: session.clone(),
                turn: turn.clone(),
                request,
                expected_revision,
                expected_context: plan.source.clone(),
                checkpoint: plan.checkpoint()?,
            })
            .await?;
        self.open_compaction(session, turn, claim, plan).await
    }

    async fn compaction_prefix(
        &self,
        session: &SessionId,
        model: &ModelId,
    ) -> Result<ContextPrefix> {
        self.store
            .model_context_with(
                session.clone(),
                ModelContextSelection::Prefix,
                compaction_projection(self.execution()?, model)?,
            )
            .await
    }

    async fn compaction_history(
        &self,
        session: &SessionId,
        context: RetainedHistory,
    ) -> Result<(Vec<Message>, HistoryWindow)> {
        let mut window = self.history_window(session, None, &context).await?;
        let (messages, omissions, _) = super::history::context_material(context)?;
        window.omissions = omissions;
        Ok((messages, window))
    }

    pub(super) async fn select_queued_compaction(
        &self,
        session: &SessionId,
        reserved: &TurnId,
        direct: Option<&ChangeId>,
        recovery: Option<SessionRevision>,
    ) -> Option<(TurnId, AutomaticCompaction)> {
        let view = self.store.inspect(session.clone()).await.ok()?;
        if view.current.is_some()
            || view.admission_paused
            || recovery.is_some_and(|revision| revision != view.revision)
            || direct
                .is_some_and(|input| view.queued.first().map(|head| &head.input.id) != Some(input))
        {
            return None;
        }
        let head = &view.queued.first()?.input;
        let (turn, plan) = self
            .prepare_automatic_compaction(&view, head)
            .await
            .ok()??;
        let mut work = self.work.lock().await;
        if work.closed {
            return None;
        }
        let active = work.active.get_mut(session)?;
        if active.admitted || &active.turn != reserved {
            return None;
        }
        // The ordinary queue slot is already owned, but has no journal yet.
        active.turn = turn.clone();
        Some((turn, plan))
    }

    pub(super) async fn prepare_automatic_compaction(
        &self,
        view: &SessionView,
        head: &Submission,
    ) -> Result<Option<(TurnId, AutomaticCompaction)>> {
        let configuration = session_configuration(view)?;
        let side = configuration.side.is_some();
        if self.inference_only
            || configuration.subagent.is_some()
            || !is_stored_input(&head.payload)
        {
            return Ok(None);
        }
        let stored: StoredPrompt = decode_input(head)?;
        if !stored.allows_automatic_compaction() || !plain_text(&stored.parts) {
            return Ok(None);
        }
        let latest = self.store.latest_history_turn(view.session.clone()).await?;
        // A revision can inherit an automatic turn from before its edited
        // input. Only maintenance at the physical tip can preempt this input.
        if let Some(latest) = latest.as_ref().filter(|turn| is_automatic_turn(turn))
            && view
                .latest
                .as_ref()
                .is_some_and(|physical| &physical.binding.turn == latest)
        {
            return Ok(None);
        }
        let fingerprint = Fingerprint::of(&(&view.session, &head.id, 1_u8))?;
        let turn = TurnId::new(format!(
            "{AUTOMATIC_TURN_PREFIX}{:x}",
            uuid::Uuid::from_bytes(
                fingerprint.bytes()[..16]
                    .try_into()
                    .expect("fingerprint prefix")
            )
        ))?;
        match self
            .store
            .inspect_turn(view.session.clone(), turn.clone())
            .await
        {
            Ok(_) => return Ok(None),
            Err(error) if error.code == "turn_missing" => {}
            Err(error) => return Err(error),
        }
        let execution = self.execution()?;
        self.check_execution(view).await?;
        let input = self.prepare_input(
            execution,
            &view.session,
            &super::session_configuration(view)?.cwd,
            head,
            None,
            side,
            InputAuthority::RequireCaptured,
        )?;
        let prefix = self
            .compaction_prefix(&view.session, &input.config.model)
            .await?;
        let has_unprojected_suffix = prefix.unprojected_suffix_after.is_some();
        let context = prefix.history;
        if context.session_revision != view.revision {
            return Ok(None);
        }
        if side {
            // Only the inherited history can be summarized, and only while
            // the side chat has no turn of its own to fold into the summary.
            if has_unprojected_suffix || !context.records.is_empty() || latest.is_some() {
                return Ok(None);
            }
            let Some(plan) = inherited_compaction_plan(
                self.selected_route.clone(),
                execution,
                &input.config,
                context,
            )?
            else {
                return Ok(None);
            };
            return Ok(Some((
                turn,
                AutomaticCompaction {
                    head: head.id.clone(),
                    expected_revision: view.revision,
                    plan,
                },
            )));
        }
        let source = context.basis.clone();
        let (messages, window) = self.compaction_history(&view.session, context).await?;
        let Some(summary) = select_history(
            input.config.model.clone(),
            input.config.max_output_tokens,
            &messages,
            &window,
            has_unprojected_suffix,
            HistoricalSuffix::KeepLatestCompleteTurn,
            None,
        )?
        else {
            return Ok(None);
        };
        if has_unprojected_suffix {
            // This plan can admit input whose current context is unreadable.
            // The proposed cut must also leave room for the installed summary.
            let Some(boundary) = summary.covered_through.clone() else {
                return Ok(None);
            };
            let (records, provenance) = summary.replacement_bound(source.fingerprint)?;
            match self
                .store
                .verify_context_replacement_projection_with(
                    view.session.clone(),
                    source.clone(),
                    boundary,
                    HistorySeed {
                        records,
                        provenance,
                    },
                    compaction_projection(execution, &input.config.model)?,
                )
                .await
            {
                Ok(()) => {}
                Err(error) if error.code == "history_projection_limit" => return Ok(None),
                Err(error) => return Err(error),
            }
        } else if !self
            .compaction_pressure(
                &input,
                messages,
                &window,
                &summary,
                latest.as_ref().map(|turn| (&view.session, turn)),
            )
            .await?
        {
            return Ok(None);
        }
        let plan = CompactionPlan::prepare(
            self.selected_route.clone(),
            execution,
            source,
            summary,
            None,
        )?;
        Ok(Some((
            turn,
            AutomaticCompaction {
                head: head.id.clone(),
                expected_revision: view.revision,
                plan,
            },
        )))
    }

    async fn compaction_pressure(
        &self,
        input: &PreparedInput,
        mut messages: Vec<Message>,
        window: &HistoryWindow,
        summary: &SummaryRequest,
        latest: Option<(&SessionId, &TurnId)>,
    ) -> Result<bool> {
        let limits = input.context_limits;
        let Some(limit) = limits.auto_compact else {
            return Ok(summary.coverage.input_bytes >= AUTOMATIC_SOURCE_BYTES);
        };
        let reclaimable = summary
            .covered_through
            .as_ref()
            .map_or(0, |turn| reclaimable_history(&messages, window, turn));
        let tail = window.turns.last().and_then(|(turn, end)| {
            let (session, latest) = latest?;
            if latest != turn {
                return None;
            }
            let start = window.turns.iter().rev().nth(1).map_or(0, |(_, end)| *end);
            Some((session, turn, messages[start..*end].to_vec()))
        });
        messages.extend(input.guidance.iter().cloned());
        messages.extend(input.messages.iter().cloned());
        if let Some(instructions) = input.config.instruction_message()? {
            messages.insert(0, instructions);
        }
        let mut forecast = InferenceRequest {
            model: input.config.model.clone(),
            messages,
            tools: Vec::new(),
            max_output_tokens: input.config.max_output_tokens,
            extension: input.config.request_options.extension()?,
            reasoning: input.config.reasoning,
        };
        let Some((session, turn, tail)) = tail else {
            return Ok(foreground_pressure(&forecast, None, None).tokens >= limit.get());
        };
        let execution = self.execution()?;
        let authority = execution.authority.inference.authority.clone();
        let provider = execution.provider_id.clone();
        let covered_through = summary.covered_through.clone();
        self.store
            .inspect_turn_with(session.clone(), turn.clone(), move |state| {
                let compatible = |request: &PreparedRequest| {
                    same_context_scope(request, &forecast.model, &provider, &authority)
                        && request.request().extension == forecast.extension
                };
                let rejected = previous_context_rejection(state, compatible);
                let prior = state
                    .latest_published_inference(&tail)
                    .filter(|(request, _)| compatible(request));
                let last_request = rejected.or(prior.map(|(request, _)| request));
                if let Some(request) = last_request {
                    forecast.tools.clone_from(&request.request().tools);
                }
                let comparable = prior.filter(|_| rejected.is_none());
                let mut pressure = foreground_pressure(
                    &forecast,
                    None,
                    comparable.map(|(request, outcome)| (request.request(), outcome)),
                );
                if rejected.is_some() {
                    pressure.tokens = pressure.tokens.max(limit.get());
                } else if pressure.tokens < limit.get() {
                    return Ok(false);
                }
                if let (Some(request), Some(progress)) = (last_request, compaction_progress(state)?)
                {
                    return Ok(progress.permits(
                        request,
                        limit,
                        pressure,
                        comparable.is_some_and(|(prior, outcome)| {
                            limits.reported_recovery(prior.request(), outcome)
                        }),
                        covered_through.as_ref(),
                        reclaimable,
                    ));
                }
                Ok(true)
            })
            .await
    }

    pub(super) async fn admit_automatic_compaction(
        &self,
        session: &SessionId,
        turn: &TurnId,
        automatic: AutomaticCompaction,
    ) -> Result<Option<Admitted>> {
        let _admission = self.configuration_admission.lock().await;
        self.require_chat_admission(session).await?;
        let AutomaticCompaction {
            head,
            expected_revision,
            plan,
        } = automatic;
        let claim = self
            .store
            .claim_unprompted_before_input(
                UnpromptedClaim {
                    session: session.clone(),
                    turn: turn.clone(),
                    request: ChangeId::new(turn.as_str())?,
                    expected_revision,
                    expected_context: plan.source.clone(),
                    checkpoint: plan.checkpoint()?,
                },
                head,
            )
            .await?;
        self.open_compaction(session, turn, claim, plan).await
    }

    pub(super) async fn restore_compaction_context(&self, session: &SessionId) -> Result<()> {
        let view = self.store.inspect(session.clone()).await?;
        if view.current.is_some() {
            return Ok(());
        }
        let Some(latest) = view.latest else {
            return Ok(());
        };
        let turn = &latest.binding.turn;
        let Some(outcome) = latest.outcome.as_ref() else {
            return Ok(());
        };
        if !is_compaction_turn(turn) {
            return self.publish_conversation_context(session, turn).await;
        }
        if !is_automatic_turn(turn)
            || outcome.status != OutcomeStatus::Succeeded
            || self
                .store
                .latest_history_turn(session.clone())
                .await?
                .as_ref()
                != Some(turn)
        {
            return Ok(());
        }
        let Some(plan) = self.compaction_plan(session.clone(), turn.clone()).await? else {
            return Err(problem(ErrorKind::InvalidState, "compaction_plan_missing"));
        };
        self.report_compaction(session, turn, &plan, outcome)
            .await?;
        Ok(())
    }

    /// Carry a live window forward only after its owner has durably settled.
    /// BeforeTurn excludes its own replacement, including on exact retry.
    pub(super) async fn publish_conversation_context(
        &self,
        session: &SessionId,
        turn: &TurnId,
    ) -> Result<()> {
        let candidate = self
            .store
            .inspect_turn_with(session.clone(), turn.clone(), |state| {
                grida_agent_master::compaction::historical_replacement(state)?
                    .zip(state.checkpoint())
                    .map(|(candidate, checkpoint)| Ok((candidate, Fingerprint::of(checkpoint)?)))
                    .transpose()
            })
            .await?;
        let Some((candidate, expected_checkpoint)) = candidate else {
            return Ok(());
        };
        let source = self
            .store
            .context_basis(session.clone(), Some(turn.clone()))
            .await?;
        if Fingerprint::of(&source)? != candidate.source {
            return Ok(());
        }
        let (records, provenance) = candidate.replacement()?;
        match self
            .store
            .install_settled_turn_context(TurnContextInstall {
                session: session.clone(),
                turn: turn.clone(),
                expected_context: source,
                expected_checkpoint,
                replacement: HistorySeed {
                    records,
                    provenance,
                },
                covered_through: candidate.covered_through,
            })
            .await
        {
            Ok(()) => Ok(()),
            Err(error)
                if matches!(
                    error.code.as_str(),
                    "context_install_basis_changed" | "history_basis_changed"
                ) =>
            {
                Ok(())
            }
            Err(error) => Err(error),
        }
    }

    pub(super) async fn admit_retained_compaction(
        &self,
        session: &SessionId,
        turn: &TurnId,
        claim: WorkerClaim,
        plan: CompactionPlan,
    ) -> Result<Option<Admitted>> {
        let view = self.store.inspect(session.clone()).await?;
        let cancelling = matches!(&claim, WorkerClaim::Recover(_))
            && view
                .current
                .as_ref()
                .is_some_and(|current| current.binding.turn == *turn && current.controls.cancelled);
        if !cancelling {
            self.check_execution(&view).await?;
        }
        let claim = match claim {
            WorkerClaim::Select(request) => self.store.claim(request).await?,
            WorkerClaim::Recover(request) => self.store.recover(request).await?,
        };
        self.open_compaction(session, turn, claim, plan).await
    }

    async fn open_compaction(
        &self,
        session: &SessionId,
        turn: &TurnId,
        claim: ClaimOutcome,
        plan: CompactionPlan,
    ) -> Result<Option<Admitted>> {
        let ClaimOutcome::Acquired(claim) = claim else {
            return Ok(None);
        };
        let execution = self.execution()?;
        let runtime = execution
            .subscription_provider_for_request(&plan.request)
            .map(|provider| {
                execution
                    .runtime
                    .with_provider(ProviderId::new("chatgpt")?, provider)
            })
            .transpose()?;
        let (opened, _) = self
            .open_owned_turn_with_runtime(
                session,
                turn,
                claim.lease,
                runtime.as_ref().unwrap_or(&execution.runtime),
            )
            .await?;
        Ok(Some(Admitted {
            opened,
            work: TurnWork::Compaction(Box::new(plan)),
            acceptance: None,
        }))
    }

    pub(super) async fn drive_compaction(
        &self,
        opened: OpenedTurn,
        plan: CompactionPlan,
    ) -> Result<RunResult> {
        let mut turn = opened.turn;
        let operations = turn.operations();
        let binding = turn.view().state.binding().clone();
        let key = OperationKey::new(format!("compact/summary/{}", binding.epoch))?;
        let current_operation = operations.operation_id(&key)?;
        let mut started_at = None;
        for (id, operation) in turn.view().state.operations() {
            if operation.is_running() {
                operations.record_interruption(id.clone()).await?;
            }
        }
        for _ in 0..8 {
            let view = turn.view();
            let state = &view.state;
            let controls = state.controls();
            if controls.paused && !controls.cancelled {
                match turn
                    .try_suspend(SuspensionDraft {
                        expected_control: controls.revision,
                        expected_history: state.history().position(),
                        checkpoint: None,
                    })
                    .await?
                {
                    SuspendOutcome::Suspended(receipt) => {
                        self.store.verify(CommitReceipt::Suspended(receipt)).await?;
                        return Ok(RunResult::Suspended);
                    }
                    SuspendOutcome::Continue(error) if error.code == "stale_completion_basis" => {
                        continue;
                    }
                    SuspendOutcome::Continue(error) => return Err(error),
                }
            }
            // A replacement operation is allowed only before any dispatch.
            // Cancel old prepared identities before settling or opening a new epoch.
            let mut retired = false;
            for (id, operation) in state.operations() {
                if operation.outcome().is_none() && (id != &current_operation || controls.cancelled)
                {
                    operations.cancel_prepared(id.clone()).await?;
                    retired = true;
                }
            }
            if retired {
                continue;
            }
            let attempted = attempted_summary(state)?;
            let existing = state
                .operations()
                .get(&current_operation)
                .and_then(|operation| operation.outcome());
            let usage = InferenceUsage::from_turn(state)?;
            let (status, account) = if controls.cancelled {
                let uncertain = attempted.is_some_and(|outcome| {
                    outcome.status == agent_kit_core::inference::InferenceStatus::Interrupted
                });
                let (status, failure) = if uncertain {
                    (OutcomeStatus::Uncertain, CompactionFailure::Uncertain)
                } else {
                    (OutcomeStatus::Cancelled, CompactionFailure::Stopped)
                };
                let mut account = CompactionAccount::failed(plan.coverage.clone(), failure, usage);
                account.provider_failure = attempted.and_then(|outcome| outcome.failure.clone());
                (status, account)
            } else if let Some(outcome) = attempted.or(existing.and_then(inference_outcome)) {
                CompactionAccount::from_inference(plan.coverage.clone(), outcome, usage)
            } else if state.operations().len() >= MAX_PRE_DISPATCH_IDENTITIES
                && !state.operations().contains_key(&current_operation)
            {
                (
                    OutcomeStatus::Failed,
                    CompactionAccount::failed(
                        plan.coverage.clone(),
                        CompactionFailure::RecoveryLimit,
                        usage,
                    ),
                )
            } else {
                let account = match self.current_compaction_request(&plan) {
                    Ok(Some(prepared)) => {
                        let grant = self.execution()?.authority.inference.clone();
                        if started_at.is_none() {
                            started_at = grida_agent_master::compaction::now_ms();
                            let mut item = live::CompactionItem::standalone(
                                &binding.turn,
                                CompactionActivityStatus::Running,
                            );
                            item.started_at_ms = started_at;
                            live::publish_compaction(&self.live_updates, &binding, item);
                        }
                        match operations.infer(key.clone(), prepared, grant).await {
                            Ok(_) => continue,
                            Err(error) if error.code == "admission_closed" => continue,
                            Err(error) => return Err(error),
                        }
                    }
                    Ok(None) => CompactionAccount::failed(
                        plan.coverage.clone(),
                        CompactionFailure::AuthorityChanged,
                        usage,
                    ),
                    Err(error) => {
                        let mut account = CompactionAccount::failed(
                            plan.coverage.clone(),
                            CompactionFailure::Provider,
                            usage,
                        );
                        account.provider_failure = Some(InferenceFailure {
                            kind: FailureKind::Configuration,
                            code: error.code,
                            retry_after_ms: None,
                            dispatch: None,
                            source: None,
                            retry: None,
                        });
                        account
                    }
                };
                (OutcomeStatus::Failed, account)
            };
            if state
                .operations()
                .get(&current_operation)
                .is_some_and(|op| op.outcome().is_none())
            {
                operations
                    .cancel_prepared(current_operation.clone())
                    .await?;
            }
            let outcome = TurnOutcome {
                status,
                account: Some(account.to_envelope()?),
                evidence: state.operations().keys().cloned().collect(),
            };
            match turn
                .try_finish(CompletionDraft {
                    expected_control: controls.revision,
                    expected_history: state.history().position(),
                    outcome: outcome.clone(),
                })
                .await?
            {
                FinishOutcome::Settled(receipt) => {
                    self.store.verify(CommitReceipt::Settled(*receipt)).await?;
                    let report = self
                        .report_compaction(&binding.session, &binding.turn, &plan, &outcome)
                        .await?;
                    let mut item = live::CompactionItem::standalone(
                        &binding.turn,
                        if report.status == CompactionStatus::Installed {
                            CompactionActivityStatus::Succeeded
                        } else {
                            CompactionActivityStatus::Failed
                        },
                    );
                    item.started_at_ms = started_at;
                    item.finished_at_ms = grida_agent_master::compaction::now_ms()
                        .map(|time| time.max(started_at.unwrap_or(0)));
                    if item.status == CompactionActivityStatus::Succeeded {
                        item.summary = outcome
                            .account
                            .as_ref()
                            .and_then(|account| CompactionAccount::from_envelope(account).ok())
                            .and_then(|account| account.summary().map(str::to_owned));
                    }
                    live::publish_compaction(&self.live_updates, &binding, item);
                    return Ok(RunResult::Settled(outcome));
                }
                FinishOutcome::Continue(error) if error.code == "stale_completion_basis" => {
                    continue;
                }
                FinishOutcome::Continue(error) => return Err(error),
            }
        }
        Err(problem(ErrorKind::Conflict, "compaction_control_changed"))
    }

    pub(super) fn compaction_matches_execution(&self, plan: &CompactionPlan) -> bool {
        self.execution().is_ok_and(|execution| {
            plan.request.request().model == execution.config.model
                && plan.request.binding().authority.principal
                    == execution.authority.inference.authority.principal
                && plan.request.binding().authority.scope
                    == execution.authority.inference.authority.scope
        })
    }

    fn current_compaction_request(&self, plan: &CompactionPlan) -> Result<Option<PreparedRequest>> {
        let execution = self.execution()?;
        let old = plan.request.binding();
        let authority = &execution.authority.inference.authority;
        if old.authority.principal != authority.principal || old.authority.scope != authority.scope
        {
            return Ok(None);
        }
        let provider = execution
            .subscription_provider_for_request(&plan.request)
            .unwrap_or_else(|| execution.provider.clone());
        let prepared = provider.prepare(plan.request.request().clone())?;
        if prepared.binding().provider != old.provider || &prepared.binding().authority != authority
        {
            return Ok(None);
        }
        Ok(Some(prepared))
    }

    async fn report_compaction(
        &self,
        session: &SessionId,
        turn: &TurnId,
        plan: &CompactionPlan,
        outcome: &TurnOutcome,
    ) -> Result<CompactionReport> {
        let account = CompactionAccount::from_envelope(
            outcome
                .account
                .as_ref()
                .ok_or_else(|| problem(ErrorKind::InvalidState, "compaction_account_missing"))?,
        )?;
        let status = match outcome.status {
            OutcomeStatus::Succeeded => {
                let (records, provenance) = account.replacement(plan.source.fingerprint)?;
                let view = self.store.inspect(session.clone()).await?;
                self.check_execution(&view).await?;
                match self
                    .store
                    .install_context(ContextInstall {
                        session: session.clone(),
                        turn: turn.clone(),
                        expected_context: plan.source.clone(),
                        expected_outcome: Fingerprint::of(outcome)?,
                        replacement: HistorySeed {
                            records,
                            provenance,
                        },
                        covered_through: plan.covered_through.clone(),
                    })
                    .await
                {
                    Ok(()) => CompactionStatus::Installed,
                    Err(error)
                        if matches!(
                            error.code.as_str(),
                            "context_install_basis_changed"
                                | "history_basis_changed"
                                | "context_coverage_boundary_changed"
                        ) =>
                    {
                        CompactionStatus::Stale
                    }
                    Err(error) => return Err(error),
                }
            }
            OutcomeStatus::Failed => CompactionStatus::Failed,
            OutcomeStatus::Cancelled => CompactionStatus::Stopped,
            OutcomeStatus::Uncertain => CompactionStatus::Uncertain,
        };
        Ok(CompactionReport {
            turn_id: Some(turn.clone()),
            status,
            covered_records: Some(account.coverage.records),
            failure: account.failure,
            provider_failure: account.provider_failure,
            inference_usage: Some(account.inference_usage),
        })
    }
}

fn compaction_projection(
    execution: &Execution,
    model: &ModelId,
) -> Result<impl Fn(&TurnState) -> Vec<HistoryRecord> + Send + use<>> {
    let capabilities = execution.provider.capabilities(model)?;
    let authority = execution.authority.inference.authority.clone();
    let model = model.clone();
    Ok(move |state: &TurnState| {
        super::history::model_context_for_route(state, &model, &capabilities, &authority)
    })
}

fn read_compaction_plan(state: &TurnState) -> Result<Option<CompactionPlan>> {
    let Some(checkpoint) = state
        .checkpoint()
        .filter(|value| value.schema().as_str() == PLAN_SCHEMA)
    else {
        return Ok(None);
    };
    if !matches!(checkpoint.version(), 1 | 2) {
        return Err(problem(
            ErrorKind::Unsupported,
            "unsupported_compaction_plan",
        ));
    }
    serde_json::from_slice(checkpoint.bytes())
        .map(Some)
        .map_err(|_| problem(ErrorKind::InvalidState, "invalid_compaction_plan"))
}

pub(super) fn failed_maintenance_progress(
    state: &TurnState,
    view: SessionRevision,
    messages: &[Message],
    window: &HistoryWindow,
) -> Result<Option<CompactionProgress>> {
    if !is_automatic_turn(&state.binding().turn)
        || !state
            .outcome()
            .is_some_and(|outcome| outcome.status == OutcomeStatus::Failed)
        || attempted_summary(state)?.is_none()
    {
        return Ok(None);
    }
    let Some(plan) = read_compaction_plan(state)?.filter(|plan| plan.source.view == view) else {
        return Ok(None);
    };
    let reclaimable = plan
        .covered_through
        .as_ref()
        .map_or(0, |turn| reclaimable_history(messages, window, turn));
    CompactionProgress::after_failed_maintenance(
        state,
        &plan.request,
        plan.covered_through,
        reclaimable,
    )
    .map(Some)
}

pub(super) fn plain_text(parts: &[PromptPart]) -> bool {
    parts
        .iter()
        .all(|part| matches!(part, PromptPart::Text { .. }))
}

fn focus_fingerprint(focus: Option<&SummaryFocus>) -> Result<Option<Fingerprint>> {
    focus
        .map(|focus| Fingerprint::of(&focus.as_str()))
        .transpose()
}

/// A side chat only compacts inherited context before its first turn.
fn inherited_compaction_plan(
    route: Option<super::execution_routes::Selection>,
    execution: &Execution,
    configuration: &MasterConfig,
    context: RetainedHistory,
) -> Result<Option<CompactionPlan>> {
    let source = context.basis.clone();
    if !context.records.is_empty() {
        return Ok(None);
    }
    let (seed, omissions, compacted) = super::history::context_material(context)?;
    if compacted {
        return Ok(None);
    }
    let Some(summary) = summary_request(
        configuration.model.clone(),
        configuration.max_output_tokens,
        seed,
        Vec::new(),
        omissions,
    )?
    else {
        return Ok(None);
    };
    if summary.coverage.input_bytes < AUTOMATIC_SOURCE_BYTES
        || summary.coverage.omissions.media != 0
        || summary.coverage.omissions.tool_results_with_media != 0
    {
        return Ok(None);
    }
    CompactionPlan::prepare(route, execution, source, summary, None).map(Some)
}

fn previous_context_rejection(
    state: &TurnState,
    compatible: impl Fn(&PreparedRequest) -> bool,
) -> Option<&PreparedRequest> {
    let rejection = state
        .outcome()
        .filter(|outcome| outcome.status == OutcomeStatus::Failed)
        .and_then(|outcome| outcome.account.as_ref())
        .and_then(|account| read_account(account).ok())
        .and_then(|account| account.inference_failure)
        .filter(|failure| {
            failure.kind == FailureKind::ContextLimit && failure.code == "context_limit"
        })?;
    let user = state.history().records().iter().rev().find_map(|record| {
        let HistoryRecord::Message(message) = record;
        (message.role == Role::User).then_some(message)
    })?;
    state.operations().values().find_map(|operation| {
        match (&operation.record.input, operation.outcome()) {
            (OperationInput::Inference(request), Some(OperationOutcome::Inference(outcome)))
                if compatible(request)
                    && request.request().messages.contains(user)
                    && outcome.status == InferenceStatus::Limited
                    && outcome.failure.as_ref() == Some(&rejection) =>
            {
                Some(request)
            }
            _ => None,
        }
    })
}

fn attempted_summary(state: &TurnState) -> Result<Option<&InferenceOutcome>> {
    let mut attempts = state
        .operations()
        .values()
        .filter(|operation| !operation.attempts.is_empty());
    let Some(operation) = attempts.next() else {
        return Ok(None);
    };
    if attempts.next().is_some() {
        return Err(problem(
            ErrorKind::InvalidState,
            "multiple_compaction_attempts",
        ));
    }
    operation
        .outcome()
        .and_then(inference_outcome)
        .map(Some)
        .ok_or_else(|| problem(ErrorKind::Uncertain, "compaction_attempt_unsettled"))
}

fn inference_outcome(outcome: &OperationOutcome) -> Option<&InferenceOutcome> {
    match outcome {
        OperationOutcome::Inference(outcome) => Some(outcome),
        OperationOutcome::Tool(_) => None,
    }
}
