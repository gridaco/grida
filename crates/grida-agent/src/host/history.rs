//! Attached conversation history controls and portable context capture.
//! GRIDA-SEC-004 / GRIDA-SEC-008 separate retained context from execution authority.

use super::*;
use agent_kit_core::messages::ResultContent;
use agent_kit_core::turn::{OperationInput, OperationOutcome, TurnState};
use agent_kit_store_sqlite::catalog_reader::CatalogReader;
use agent_kit_store_sqlite::context::ModelContextSelection;
use agent_kit_store_sqlite::history::{
    HistoryBasis, HistoryRevised, HistoryRevision, HistorySeed, HistorySelection, ReplayCursor,
    ReplayTurnSource, ReplayWindow, RetainedHistory, SeededSession,
};
use grida_agent_master::conversation_seed::{
    AUTHORED_INPUT_PREFIX, ConversationAnchor, ConversationCut, ConversationSeed,
    ConversationSource, EDITOR_OBSERVATION_SOURCE, SeedEntry, SeedOmissions, SeedProvenance,
    is_editable_user,
};
use grida_agent_master::history::{
    excluded_inputs, excluded_inputs_with_hooks, model_context, project,
};
use grida_agent_master::lifecycle_hooks::LifecycleHooks;
use grida_agent_master::side_chat::inherited_records;
use std::borrow::Cow;

mod outline;
pub(crate) use outline::{TranscriptOutline, read_catalog_outline};

const HISTORY_PAGE: usize = 128;

pub(super) fn captured_checks(inputs: &[Submission]) -> Result<Option<LifecycleHooks>> {
    for input in inputs.iter().filter(|i| is_stored_input(&i.payload)) {
        let stored: StoredPrompt = decode_input(input)?;
        if stored.lifecycle_hooks.is_some() {
            return Ok(stored.lifecycle_hooks);
        }
    }
    Ok(None)
}

impl Host {
    /// A side or fork can open before the first check has reached the journal.
    /// Consult the submitted selection. A concurrent new turn is outside the
    /// captured scope and cannot supply unchecked content to this seed.
    pub(super) async fn seed_projection(
        &self,
        session: &SessionId,
    ) -> Result<impl Fn(&TurnState) -> Vec<HistoryRecord> + Clone + Send + use<>> {
        let active = if let Some(turn) = self.store.inspect(session.clone()).await?.current {
            let id = turn.binding.turn;
            let inputs = self
                .store
                .turn_submissions(session.clone(), id.clone())
                .await?;
            Some((id, captured_checks(&inputs)?))
        } else {
            None
        };
        Ok(move |state: &TurnState| {
            let excluded = if state.outcome().is_some() {
                excluded_inputs(state)
            } else {
                match &active {
                    Some((id, checks)) if *id == state.binding().turn => {
                        checks.as_ref().map_or_else(
                            || excluded_inputs(state),
                            |hooks| excluded_inputs_with_hooks(state, hooks),
                        )
                    }
                    _ => return Vec::new(),
                }
            };
            let mut records = project(state);
            if !excluded.is_empty() {
                records.retain(|HistoryRecord::Message(m)| !excluded.contains(&m.id));
            }
            records
        })
    }
}

/// Keep a non-authoritative gap for private review and stable paging.
/// No rejected text, provenance or media crosses the boundary.
pub(super) fn redact_input(message: &mut Message) {
    message.content.clear();
    message.provenance = redacted_provenance();
}

pub(super) fn is_redacted_input(message: &Message) -> bool {
    message.role == Role::User
        && message.content.is_empty()
        && message.provenance == redacted_provenance()
}

fn redacted_provenance() -> Provenance {
    Provenance {
        kind: ProvenanceKind::Synthetic,
        source: "excluded-input".into(),
        fingerprint: None,
    }
}

const HISTORY_PREVIEW_BYTES: usize = 256;
const MAX_HISTORY_OFFSET: usize = 4096;
/// Forked chats followed back when numbering a chat's processes.
const MAX_PROCESS_NUMBER_ANCESTRY: usize = 16;

pub struct HistoryQuery {
    pub session: SessionId,
    pub view: Option<SessionRevision>,
    pub offset: usize,
    pub expected_history: Option<HistoryBasis>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPage {
    pub session_revision: SessionRevision,
    pub basis: HistoryBasis,
    pub messages: Vec<HistoryMessage>,
    pub next_offset: Option<usize>,
    pub latest_anchor: Option<ConversationAnchor>,
    pub seed: Option<HistoryLineage>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryMessage {
    pub anchor: ConversationAnchor,
    pub role: Role,
    pub editable: bool,
    pub preview: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryLineage {
    pub source: ConversationSource,
    pub cut: ConversationCut,
    pub omissions: SeedOmissions,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RevisionTarget {
    session_revision: SessionRevision,
    basis: HistoryBasis,
    anchor: ConversationAnchor,
    text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    effort: Option<EffortPreset>,
    /// The reasoning level the original message was sent with. A revision
    /// sends it again so the edited message keeps its original effort.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning: Option<agent_kit_core::inference::ReasoningEffort>,
    subsequent_messages: usize,
}

enum RevisionOrigin<'a> {
    Inherited(&'a SeedEntry),
    Turn(&'a TurnId),
}

struct RetainedRevisionTarget {
    target: RevisionTarget,
    context: Option<PromptPart>,
}

pub struct ConversationDerivation {
    pub request: ChangeId,
    pub basis: HistoryBasis,
    pub anchor: ConversationAnchor,
}

#[derive(Default)]
pub(super) struct PriorContext {
    pub(super) basis: Option<HistoryBasis>,
    pub(super) messages: Vec<Message>,
    pub(super) disclosure: Option<String>,
    pub(super) window: Option<grida_agent_master::compaction::HistoryWindow>,
    pub(super) progress: Option<grida_agent_master::compaction::CompactionProgress>,
}

#[derive(Default)]
pub(crate) struct TranscriptInputFacts {
    pub(crate) goal_starts: BTreeSet<TurnId>,
    pub(crate) models: BTreeMap<TurnId, ModelId>,
    pub(crate) context_windows: BTreeMap<TurnId, NonZeroU64>,
    pub(crate) compaction_summaries: BTreeMap<TurnId, String>,
    pub(crate) compaction_items: BTreeMap<TurnId, Vec<super::live::CompactionItem>>,
    pub(crate) authored_inputs: BTreeMap<MessageId, (TurnId, ChangeId)>,
    pub(crate) approval_reviews: BTreeMap<TurnId, Vec<ApprovalReview>>,
    pub(crate) svg_text_selections: BTreeSet<MessageId>,
    pub(crate) editor_tool_contexts: BTreeSet<MessageId>,
    pub(crate) display_parts: BTreeMap<MessageId, Vec<message_context::DisplayPart>>,
    pub(crate) skill_message_text: BTreeMap<MessageId, String>,
    pub(crate) library_choices: BTreeMap<TurnId, Vec<library::PublishedChoice>>,
}

pub(crate) struct TranscriptPage {
    pub(crate) window: ReplayWindow,
    pub(crate) input_facts: TranscriptInputFacts,
}

/// Read the committed transcript of an admitted catalog conversation without opening
/// an execution host or acquiring the database's writer lock.
pub(crate) fn read_catalog_transcript(
    state_dir: &Path,
    cwd: &Path,
    session: SessionId,
    before: Option<ReplayCursor>,
    measure: fn(&HistoryRecord) -> usize,
) -> Result<(TranscriptPage, bool)> {
    let group = cwd
        .to_str()
        .ok_or_else(|| problem(ErrorKind::InvalidInput, "invalid_workspace_path"))?;
    let mut reader = CatalogReader::open(&state_dir.join(DATABASE_FILE), false)?
        .ok_or_else(|| problem(ErrorKind::Unavailable, "session_missing"))?;
    let (window, input_facts, bucket) = reader.history_replay_window_with(
        group,
        session,
        before,
        grida_agent_master::questions::transcript,
        measure,
        seed_start(None),
        TranscriptInputFacts::default(),
        |facts, state, source| facts.add_turn(state, source, None),
    )?;
    Ok((
        TranscriptPage {
            window,
            input_facts,
        },
        bucket == super::catalog::ARCHIVED,
    ))
}

impl Host {
    pub(crate) async fn transcript_page(
        &self,
        session: SessionId,
        before: Option<ReplayCursor>,
        measure: fn(&HistoryRecord) -> usize,
    ) -> Result<TranscriptPage> {
        let side = self.side_parent(&session).await?.is_some();
        let start = seed_start(side.then(|| session.clone()));
        let ordering = self.activity_order.clone();
        let (mut window, input_facts) = self
            .store
            .history_replay_window_with(
                session,
                before,
                grida_agent_master::questions::transcript,
                measure,
                start,
                TranscriptInputFacts::default(),
                move |facts, state, source| facts.add_turn(state, source, Some(&ordering)),
            )
            .await?;
        hide_side_compactions(&mut window, side);
        Ok(TranscriptPage {
            window,
            input_facts,
        })
    }

    pub(crate) async fn transcript_window(
        &self,
        session: SessionId,
        before: Option<ReplayCursor>,
        measure: fn(&HistoryRecord) -> usize,
    ) -> Result<ReplayWindow> {
        let side = self.side_parent(&session).await?.is_some();
        let start = seed_start(side.then(|| session.clone()));
        let mut window = self
            .store
            .history_replay_window(
                session,
                before,
                grida_agent_master::questions::transcript,
                measure,
                start,
            )
            .await?;
        hide_side_compactions(&mut window, side);
        Ok(window)
    }

    /// Where `session`'s transcript begins within its seed. A side chat's
    /// transcript begins at its boundary, after the history it inherited;
    /// any other session shows its whole seed.
    pub(super) async fn transcript_seed_start(
        &self,
        session: &SessionId,
    ) -> Result<impl Fn(&HistorySeed) -> Result<usize> + Send + 'static> {
        let side = self.side_parent(session).await?.map(|_| session.clone());
        Ok(seed_start(side))
    }

    /// How many leading records of `session`'s seed precede its transcript.
    async fn hidden_seed_records(
        &self,
        session: &SessionId,
        seed: Option<&HistorySeed>,
    ) -> Result<usize> {
        match seed {
            Some(seed) => (self.transcript_seed_start(session).await?)(seed),
            None => Ok(0),
        }
    }

    /// The turns among `turns` whose accepted input started a goal. A client
    /// uses this to mark the message that set the goal, including on reopen.
    pub async fn goal_start_turns(
        &self,
        session: SessionId,
        turns: Vec<TurnId>,
    ) -> Result<Vec<TurnId>> {
        let mut starts = Vec::new();
        for turn in turns {
            let inputs = self
                .store
                .turn_submissions(session.clone(), turn.clone())
                .await?;
            for input in inputs
                .iter()
                .filter(|input| is_stored_input(&input.payload))
            {
                let input: StoredPrompt = decode_input(input)?;
                if matches!(input.goal, Some(goals::GoalInput::Start(_))) {
                    starts.push(turn);
                    break;
                }
            }
        }
        Ok(starts)
    }

    /// The foreground model captured with the prompt selected into this turn.
    /// A main chat turns exactly one selected submission into foreground work.
    pub(crate) async fn captured_turn_model(
        &self,
        session: &SessionId,
        turn: &TurnId,
    ) -> Result<Option<ModelId>> {
        let Some(input) = self
            .store
            .sole_turn_submission(session.clone(), turn.clone())
            .await?
            .filter(|input| is_stored_input(&input.payload))
        else {
            return Ok(None);
        };
        let stored: StoredPrompt = decode_input(&input)?;
        Ok(stored.model)
    }

    pub(crate) async fn fork_latest(
        &self,
        source: SessionId,
        request: ChangeId,
    ) -> Result<SessionId> {
        self.fork_latest_checked(source, request, None).await
    }

    pub(crate) async fn fork_latest_checked(
        &self,
        source: SessionId,
        request: ChangeId,
        expected_catalog_revision: Option<u64>,
    ) -> Result<SessionId> {
        self.owned_control(move |host| async move {
            let _admission = host.configuration_admission.lock().await;
            let destination = latest_fork_identity(&source, &request)?;
            let basis = Fingerprint::of(&("completed-history", expected_catalog_revision))?;
            if host
                .completed_fork_selection_receipt(&source, &destination, &request, Some(basis))
                .await?
            {
                return Ok(destination);
            }
            host.require_not_retiring(&source).await?;
            let source_config =
                decode_session_configuration(&host.store.configuration(source.clone()).await?)?;
            if source_config.side.is_some() {
                return Err(side_chats::Refusal::Fork.error());
            }
            if source_config.subagent.is_some() || source_config.worker.is_some() {
                return Err(problem(ErrorKind::InvalidInput, "session_missing"));
            }
            if let Some(expected) = expected_catalog_revision
                && host.store.catalog_entry(source.clone()).await?.revision != expected
            {
                return Err(problem(
                    ErrorKind::Conflict,
                    "session_catalog_revision_changed",
                ));
            }
            let (selection, _) = host
                .prepare_fork_selection(&source, &destination, &request, basis)
                .await?;
            let configuration = SessionConfiguration {
                creation: None,
                inherited_route: None,
                ..source_config
            };
            let intent = Fingerprint::of(&(basis, selection))?;
            host.store
                .create_seeded_from_completed(
                    CreateSession {
                        id: destination.clone(),
                        request,
                        configuration: encode(SESSION_SCHEMA, SESSION_VERSION, &configuration)?,
                    },
                    source.clone(),
                    intent,
                    |state| {
                        let excluded = excluded_inputs(state);
                        let mut records = project(state);
                        records.retain(|HistoryRecord::Message(message)| {
                            !excluded.contains(&message.id)
                        });
                        records
                    },
                    move |history| lower_seed(source, ConversationCut::EntirePrefix, history),
                )
                .await?;
            host.finish_fork_selection(&destination).await?;
            Ok(destination)
        })
        .await
    }

    pub(crate) async fn fork_latest_receipt(
        &self,
        source: &SessionId,
        request: &ChangeId,
    ) -> Result<Option<SessionId>> {
        let destination = latest_fork_identity(source, request)?;
        // Looking up an incomplete fork can finish writing its saved selection.
        let _admission = self.configuration_admission.lock().await;
        self.completed_fork_selection_receipt(source, &destination, request, None)
            .await
            .map(|exists| exists.then_some(destination))
    }

    /// The committed context a turn starts from. A side chat's boundary
    /// follows its inherited history and precedes its own turns.
    pub(super) async fn provider_history(
        &self,
        session: SessionId,
        before_turn: Option<TurnId>,
        side: bool,
    ) -> Result<PriorContext> {
        let execution = self.execution()?;
        let model = execution.config.model.clone();
        let capabilities = execution.provider.capabilities(&model)?;
        let authority = execution.authority.inference.authority.clone();
        let retained = self
            .store
            .model_context_with(
                session.clone(),
                ModelContextSelection::Full {
                    before_turn: before_turn.clone(),
                },
                move |state| model_context_for_route(state, &model, &capabilities, &authority),
            )
            .await?
            .history;
        // The boundary follows the records copied from another chat. A
        // revision can fold the side chat's own earlier records into its seed;
        // those keep their origin and stay after the boundary.
        let inherited = match &retained.seed {
            Some(seed) if side => {
                // A side chat summarizes only its inherited history, so an
                // installed summary is entirely background.
                if grida_agent_master::compaction::replacement_coverage(&seed.provenance)?.is_some()
                {
                    seed.records.len()
                } else {
                    inherited_records(&session, &SeedProvenance::decode(&seed.provenance)?)
                }
            }
            _ => 0,
        };
        let mut window = if side {
            None
        } else {
            Some(
                self.history_window(&session, before_turn.as_ref(), &retained)
                    .await?,
            )
        };
        let basis = retained.basis.clone();
        let view = basis.view;
        let predecessor = retained.basis.tail.as_ref().map(|tail| tail.turn.clone());
        let (messages, omissions, _) = context_material(retained)?;
        if let Some(window) = &mut window {
            window.omissions = omissions.clone();
        }
        let (mut messages, progress) = match (before_turn, predecessor, &window) {
            (_, Some(turn), Some(window)) if super::compaction::is_automatic_turn(&turn) => {
                let window = window.clone();
                self.store
                    .inspect_turn_with(session, turn, move |state| {
                        let progress = super::compaction::failed_maintenance_progress(
                            state, view, &messages, &window,
                        )?;
                        Ok((messages, progress))
                    })
                    .await?
            }
            (None, Some(turn), Some(_)) => {
                let progress = self
                    .store
                    .inspect_turn_with(
                        session,
                        turn,
                        grida_agent_master::compaction::compaction_progress,
                    )
                    .await?;
                (messages, progress)
            }
            _ => (messages, None),
        };
        if side {
            messages.insert(inherited, grida_agent_master::side_chat::boundary()?);
        }
        Ok(PriorContext {
            basis: Some(basis),
            messages,
            disclosure: omissions.context_disclosure(),
            window,
            progress,
        })
    }

    pub(super) async fn history_window(
        &self,
        session: &SessionId,
        before_turn: Option<&TurnId>,
        retained: &RetainedHistory,
    ) -> Result<grida_agent_master::compaction::HistoryWindow> {
        let seed_len = retained.seed.as_ref().map_or(0, |seed| seed.records.len());
        let mut turns: Vec<(TurnId, usize)> = Vec::new();
        for (index, record) in retained.records.iter().enumerate() {
            let end = seed_len + index + 1;
            match turns.last_mut() {
                Some((turn, boundary)) if *turn == record.turn => *boundary = end,
                _ => turns.push((record.turn.clone(), end)),
            }
        }
        let first_protected_turn = if let Some(last) = retained.records.last()
            && retained.records.iter().any(|record| {
                let HistoryRecord::Message(message) = &record.record;
                grida_agent_master::history::is_route_portable(message)
            }) {
            // Route portability can flatten a protected tool result to text.
            // Read its original turn boundary without exposing the original
            // result to the selected provider or to the summary seed. A
            // bounded prefix cannot require assembling its omitted suffix.
            let protection = self
                .store
                .model_context_with(
                    session.clone(),
                    ModelContextSelection::Through {
                        before_turn: before_turn.cloned(),
                        turn: last.turn.clone(),
                    },
                    |state| {
                        model_context(state)
                            .into_iter()
                            .find_map(|HistoryRecord::Message(mut message)| {
                                lower_historical_tool_images(&mut message);
                                if !grida_agent_master::compaction::has_protected_evidence(&message)
                                {
                                    return None;
                                }
                                message.content.clear();
                                Some(HistoryRecord::Message(message))
                            })
                            .into_iter()
                            .collect()
                    },
                )
                .await?
                .history;
            if protection.basis != retained.basis {
                return Err(problem(ErrorKind::Conflict, "history_basis_changed"));
            }
            protection
                .records
                .into_iter()
                .find(|record| {
                    let HistoryRecord::Message(message) = &record.record;
                    message.content.is_empty()
                })
                .map(|record| record.turn)
                .filter(|turn| turns.iter().any(|(id, _)| id == turn))
        } else {
            None
        };
        Ok(grida_agent_master::compaction::HistoryWindow {
            source: Fingerprint::of(&retained.basis)?,
            turns,
            omissions: SeedOmissions::default(),
            first_protected_turn,
        })
    }

    /// The highest process number this chat's model context shows: its own
    /// command responses, then those of each chat it was forked from. A chat
    /// first given a process in this host process numbers it above them, so a
    /// restarted host or a fork never repeats a number its model has seen.
    pub(super) async fn process_number_floor(&self, session: &SessionId) -> Result<u64> {
        let mut floor = 0;
        let mut seen = BTreeSet::new();
        let mut next = Some(session.clone());
        while let Some(current) = next.take() {
            if seen.len() >= MAX_PROCESS_NUMBER_ANCESTRY || !seen.insert(current.clone()) {
                break;
            }
            floor = floor.max(self.processes.issued_numbers(&current));
            let retained = match self
                .store
                .model_context_with(
                    current.clone(),
                    ModelContextSelection::Full { before_turn: None },
                    model_context,
                )
                .await
            {
                Ok(retained) => retained.history,
                // A source chat deleted since the fork shows nothing more.
                Err(error) if &current != session && error.code == "session_missing" => break,
                Err(error) => return Err(error),
            };
            next = retained
                .seed
                .as_ref()
                .and_then(|seed| SeedProvenance::decode(&seed.provenance).ok())
                .map(|provenance| provenance.source.session)
                .filter(|source| source != &current);
            let (messages, _, _) = context_material(retained)?;
            floor = floor.max(crate::processes::shown_numbers(&messages));
        }
        Ok(floor)
    }

    pub async fn history_page(&self, query: HistoryQuery) -> Result<HistoryPage> {
        if query.offset > MAX_HISTORY_OFFSET
            || (query.offset != 0 && query.expected_history.is_none())
        {
            return Err(problem(ErrorKind::InvalidInput, "invalid_history_page"));
        }
        let retained = self
            .store
            .retained_history_with(
                query.session.clone(),
                query
                    .view
                    .map_or(HistorySelection::Current, HistorySelection::View),
                project,
            )
            .await?;
        if query
            .expected_history
            .as_ref()
            .is_some_and(|basis| basis != &retained.basis)
        {
            return Err(problem(ErrorKind::Conflict, "history_basis_changed"));
        }
        let hidden = self
            .hidden_seed_records(&query.session, retained.seed.as_ref())
            .await?;
        let latest_anchor = latest_anchor(&retained, hidden);
        let inherited = decode_seed(retained.seed)?;
        let lineage = inherited.as_ref().map(|seed| {
            let provenance = seed.provenance();
            HistoryLineage {
                source: provenance.source.clone(),
                cut: provenance.cut.clone(),
                omissions: provenance.omissions(),
            }
        });
        let inherited_messages = inherited.iter().flat_map(|seed| {
            let pairs = seed
                .provenance()
                .entries
                .iter()
                .filter(|entry| entry.message.is_some())
                .zip(seed.records());
            let observed: BTreeSet<_> = pairs
                .clone()
                .filter_map(|(entry, HistoryRecord::Message(message))| {
                    observation_input(message, &entry.origin.message)
                        .map(|input| (&entry.origin.session, &entry.origin.turn, input))
                })
                .collect();
            pairs
                .skip(hidden)
                .filter_map(move |(entry, HistoryRecord::Message(message))| {
                    let origin = &entry.origin;
                    let has_observation = input_suffix(&origin.message, AUTHORED_INPUT_PREFIX)
                        .is_some_and(|input| {
                            observed.contains(&(&origin.session, &origin.turn, input))
                        });
                    history_message(
                        message,
                        ConversationAnchor::Inherited {
                            message: message.id.clone(),
                        },
                        entry.editable && !has_observation,
                    )
                })
        });
        let observed: BTreeSet<_> = retained
            .records
            .iter()
            .filter_map(|item| {
                let HistoryRecord::Message(message) = &item.record;
                observation_input(message, &message.id).map(|input| (&item.turn, input))
            })
            .collect();
        let local = retained.records.iter().filter_map(|item| {
            let HistoryRecord::Message(message) = &item.record;
            let has_observation = input_suffix(&message.id, AUTHORED_INPUT_PREFIX)
                .is_some_and(|input| observed.contains(&(&item.turn, input)));
            history_message(
                message,
                ConversationAnchor::Turn {
                    turn: item.turn.clone(),
                    message: message.id.clone(),
                },
                is_editable_user(message) && !has_observation,
            )
        });
        let mut messages: Vec<_> = inherited_messages
            .chain(local)
            .skip(query.offset)
            .take(HISTORY_PAGE + 1)
            .collect();
        let next_offset = if messages.len() > HISTORY_PAGE {
            messages.pop();
            Some(query.offset + HISTORY_PAGE)
        } else {
            None
        };
        Ok(HistoryPage {
            session_revision: retained.session_revision,
            basis: retained.basis,
            messages,
            next_offset,
            latest_anchor,
            seed: lineage,
        })
    }

    pub(crate) async fn revision_target(
        &self,
        session: SessionId,
        message_id: MessageId,
        expected_revision: SessionRevision,
    ) -> Result<RevisionTarget> {
        let retained = self
            .store
            .retained_history_with(session.clone(), HistorySelection::Current, project)
            .await?;
        if expected_revision != retained.session_revision {
            return Err(problem(ErrorKind::Conflict, "stale_session_revision"));
        }
        Ok(self
            .retained_revision_target(&session, retained, &message_id)
            .await?
            .target)
    }

    async fn retained_revision_target(
        &self,
        session: &SessionId,
        retained: RetainedHistory,
        message_id: &MessageId,
    ) -> Result<RetainedRevisionTarget> {
        let hidden = self
            .hidden_seed_records(session, retained.seed.as_ref())
            .await?;
        let inherited = decode_seed(retained.seed)?;
        let inherited_messages = inherited.iter().flat_map(|seed| {
            seed.provenance()
                .entries
                .iter()
                .filter(|entry| entry.message.is_some())
                .zip(seed.records())
                .skip(hidden)
                .map(|(entry, HistoryRecord::Message(message))| {
                    (message, RevisionOrigin::Inherited(entry))
                })
        });
        let local = retained.records.iter().map(|item| {
            let HistoryRecord::Message(message) = &item.record;
            (message, RevisionOrigin::Turn(&item.turn))
        });
        let mut selected = None;
        let mut subsequent_messages = 0;
        for (message, origin) in inherited_messages.chain(local) {
            if !visible_message(message) {
                continue;
            }
            if &message.id == message_id {
                if selected.replace((message, origin)).is_some() {
                    return Err(problem(ErrorKind::Conflict, "history_anchor_ambiguous"));
                }
            } else if selected.is_some() {
                subsequent_messages += 1;
            }
        }
        let (message, origin) =
            selected.ok_or_else(|| problem(ErrorKind::Unavailable, "history_anchor_missing"))?;
        if !is_editable_user(message) {
            return Err(revision_target_unavailable());
        }
        let (anchor, turn, original) = match origin {
            RevisionOrigin::Inherited(entry)
                if entry.editable
                    && &entry.origin.session == session
                    && entry.omissions.is_empty() =>
            {
                (
                    ConversationAnchor::Inherited {
                        message: message.id.clone(),
                    },
                    &entry.origin.turn,
                    &entry.origin.message,
                )
            }
            RevisionOrigin::Inherited(_) => return Err(revision_target_unavailable()),
            RevisionOrigin::Turn(turn) => (
                ConversationAnchor::Turn {
                    turn: turn.clone(),
                    message: message.id.clone(),
                },
                turn,
                &message.id,
            ),
        };
        let input = self
            .original_input(session, turn.clone(), original, message)
            .await?;
        Ok(RetainedRevisionTarget {
            target: RevisionTarget {
                session_revision: retained.session_revision,
                basis: retained.basis,
                anchor,
                text: revision_text(&input.parts),
                effort: input.effort.map(|policy| policy.preset()),
                reasoning: input.reasoning,
                subsequent_messages,
            },
            context: revision_context(&input.parts),
        })
    }

    async fn original_input(
        &self,
        session: &SessionId,
        turn: TurnId,
        original: &MessageId,
        visible: &Message,
    ) -> Result<StoredPrompt> {
        let Some(input) = self
            .store
            .turn_submissions(session.clone(), turn)
            .await?
            .into_iter()
            .next()
            .filter(|input| is_stored_input(&input.payload))
        else {
            return Err(revision_target_unavailable());
        };
        let stored: StoredPrompt = decode_input(&input)?;
        if stored.goal.is_some()
            || stored.subagent.is_some()
            || !stored.parts.iter().all(|part| {
                matches!(
                    part,
                    PromptPart::Text { .. } | PromptPart::MessageContext { .. }
                )
            })
            || (message_context::context(&stored.parts).is_some()
                && (stored.editor_svg_target.is_some() || stored.editor_tool_context_id.is_some()))
        {
            return Err(revision_target_unavailable());
        }
        let messages =
            prompt_input_with_predecessor(&input.id, &stored.parts, stored.preceding_turn)?;
        if !messages
            .first()
            .is_some_and(|message| &message.id == original && message.content == visible.content)
            || revision_text(&stored.parts).trim().is_empty()
        {
            return Err(revision_target_unavailable());
        }
        Ok(stored)
    }

    pub async fn fork_session(
        &self,
        source: SessionId,
        derivation: ConversationDerivation,
    ) -> Result<SessionId> {
        self.owned_control(move |host| async move {
            if host.work.lock().await.closed {
                return Err(problem(ErrorKind::Unavailable, "host_shutting_down"));
            }
            host.refuse_in_side_chat(&source, side_chats::Refusal::Fork)
                .await?;
            let fingerprint = Fingerprint::of(&(&source, &derivation.request))?;
            let destination = SessionId::new(format!(
                "fork/{}",
                uuid::Uuid::from_bytes(
                    fingerprint.bytes()[..16]
                        .try_into()
                        .expect("fingerprint prefix")
                )
                .simple()
            ))?;
            let _admission = host.configuration_admission.lock().await;
            let cut = ConversationCut::Through(derivation.anchor);
            let (selection, inheritance) = host
                .prepare_fork_selection(
                    &source,
                    &destination,
                    &derivation.request,
                    Fingerprint::of(&cut)?,
                )
                .await?;
            let configuration = match host.store.inspect(destination.clone()).await {
                Ok(existing) => existing.configuration,
                Err(error) if error.code == "session_missing" => {
                    let source_view = host.store.inspect(source.clone()).await?;
                    let source_config = session_configuration(&source_view)?;
                    let execution = host.execution()?;
                    let configuration = SessionConfiguration {
                        creation: None,
                        inherited_route: None,
                        extension_id: source_config.extension_id,
                        cwd: canonical_workspace(&source_config.cwd)?,
                        execution: execution.configuration,
                        owner: execution.owner,
                        subagent: None,
                        worker: None,
                        side: None,
                    };
                    encode(SESSION_SCHEMA, SESSION_VERSION, &configuration)?
                }
                Err(error) => return Err(error),
            };
            let created = host
                .store
                .create_seeded(
                    SeededSession {
                        create: CreateSession {
                            id: destination,
                            request: derivation.request,
                            configuration,
                        },
                        source: source.clone(),
                        expected_history: derivation.basis,
                        intent: if inheritance {
                            Fingerprint::of(&(&cut, selection))?
                        } else {
                            Fingerprint::of(&cut)?
                        },
                    },
                    host.seed_projection(&source).await?,
                    move |history| lower_seed(source, cut, history),
                )
                .await?;
            host.finish_fork_selection(&created.session).await?;
            Ok(created.session)
        })
        .await
    }

    pub async fn revise_session(
        &self,
        derivation: ConversationDerivation,
        expected_revision: SessionRevision,
        mut replacement: PromptRequest,
    ) -> Result<HistoryRevised> {
        self.owned_control(move |host| async move {
            if !replacement
                .parts
                .iter()
                .all(|part| matches!(part, PromptPart::Text { .. }))
                || revision_text(&replacement.parts).trim().is_empty()
            {
                return Err(problem(
                    ErrorKind::InvalidInput,
                    "history_revision_requires_text",
                ));
            }
            prompt_input(&replacement.id, &replacement.parts)?;
            let session = replacement.session.clone();
            // Wait out a settled turn's worker before admission, which that
            // worker's next queued input may need. Idleness is checked below.
            drop(host.settled_work(&session).await);
            let new_input = (host.has_routes() || host.has_image_routes())
                && host
                    .store
                    .input(session.clone(), replacement.id.clone())
                    .await?
                    .is_none();
            let (host, selected_revision) = if host.has_routes() && new_input {
                host.for_derived_session(&session).await?
            } else {
                (host, None)
            };
            let host = if new_input {
                host.for_fresh_image(&replacement, false, true).await
            } else {
                host
            };
            let _admission = host.configuration_admission.lock().await;
            let cut = ConversationCut::BeforeEditableUser(derivation.anchor.clone());
            // Read and question capabilities are captured settings of the
            // original acceptance.
            let base = (&cut, &replacement.parts);
            let intent = match (replacement.operating_regime, replacement.effort) {
                (regime, Some(effort)) => Fingerprint::of(&(base, "effort", regime, effort))?,
                (Some(regime), None) => Fingerprint::of(&(base, regime))?,
                (None, None) => Fingerprint::of(&base)?,
            };
            let intent = match replacement.reasoning {
                Some(level) => Fingerprint::of(&(intent, "reasoning", level))?,
                None => intent,
            };
            let previous = host
                .store
                .input(session.clone(), replacement.id.clone())
                .await?;
            let new_input = previous.is_none();
            let input = if let Some(previous) = previous {
                // A committed edit removed its original anchor from the current view.
                // Rebuild the exact replacement from its accepted context on retry.
                let stored: StoredPrompt = decode_input(&previous.input)?;
                replacement.parts.extend(revision_context(&stored.parts));
                lifecycle::check_input(&previous.input, &replacement.parts)?;
                let settings = InputSettings::for_input(&previous.input)?;
                if settings.allow_library_selection {
                    return Err(problem(
                        ErrorKind::Conflict,
                        "history_revision_library_selection_unavailable",
                    ));
                }
                settings.require_effort(replacement.effort, replacement.reasoning)?;
                previous.input
            } else {
                {
                    let work = host.work.lock().await;
                    if work.closed {
                        return Err(problem(ErrorKind::Unavailable, "host_shutting_down"));
                    }
                    if work.active.contains_key(&session) {
                        return Err(problem(
                            ErrorKind::Conflict,
                            "history_revision_requires_idle",
                        ));
                    }
                }
                let view = host.store.inspect(session.clone()).await?;
                if let Some(revision) = selected_revision {
                    host.selection_at_revision(&view, revision)?;
                }
                host.check_new_submission(&view).await?;
                super::goals::require_goal_resolved_for_revision(&view)?;
                if !view.admission_paused {
                    host.check_ready_capacity(&session).await?;
                }
                let retained = host
                    .store
                    .retained_history_with(session.clone(), HistorySelection::Current, project)
                    .await?;
                if retained.session_revision != expected_revision {
                    return Err(problem(ErrorKind::Conflict, "stale_session_revision"));
                }
                if retained.basis != derivation.basis {
                    return Err(problem(ErrorKind::Conflict, "history_basis_changed"));
                }
                let message_id = match &derivation.anchor {
                    ConversationAnchor::Inherited { message }
                    | ConversationAnchor::Turn { message, .. } => message,
                };
                let selected = host
                    .retained_revision_target(&session, retained, message_id)
                    .await?;
                if selected.target.anchor != derivation.anchor {
                    return Err(revision_target_unavailable());
                }
                replacement.parts.extend(selected.context);
                let policy = host.submission_policy(&replacement, false)?;
                // The edit replaces history through the anchor. The old tip cannot
                // identify what preceded the replacement in the revised conversation.
                host.capture_input_with_predecessor(
                    &view,
                    replacement.id,
                    replacement.parts,
                    policy,
                    None,
                    None,
                )
                .await?
            };
            let revision = HistoryRevision {
                session: session.clone(),
                request: derivation.request,
                expected_revision,
                expected_history: derivation.basis,
                intent,
                replacement: input,
            };
            let revised = match derivation.anchor {
                ConversationAnchor::Turn { turn, .. } => {
                    host.store
                        .revise_history_before_turn(revision, turn, project)
                        .await?
                }
                ConversationAnchor::Inherited { .. } => {
                    // A materialized seed is already the retained starting history.
                    // An edit within it cannot recover records omitted when it was made.
                    host.store
                        .revise_history(revision, project, move |history| {
                            lower_seed(session, cut, history)
                        })
                        .await?
                }
            };
            if new_input {
                host.kick_queue(revised.acceptance.session.clone()).await;
            }
            Ok(revised)
        })
        .await
    }
}

/// A different model route receives the portable conversation, never another
/// route's encrypted continuation or protocol-owned tool-call identities.
/// A different principal or scope also receives portable context, even when
/// the visible model name and provider capabilities are unchanged.
pub(super) fn model_context_for_route(
    state: &agent_kit_core::turn::TurnState,
    model: &ModelId,
    capabilities: &ModelCapabilities,
    authority: &AuthorityBinding,
) -> Vec<HistoryRecord> {
    let records = model_context(state);
    let visible: BTreeSet<_> = records
        .iter()
        .map(|HistoryRecord::Message(message)| &message.id)
        .collect();
    let changed = state.operations().values().any(|operation| {
        let (OperationInput::Inference(request), Some(OperationOutcome::Inference(outcome))) =
            (&operation.record.input, operation.outcome())
        else {
            return false;
        };
        (request.request().model != *model
            || request.capabilities() != capabilities
            || request.binding().authority.principal != authority.principal
            || request.binding().authority.scope != authority.scope)
            && outcome
                .messages
                .iter()
                .any(|message| visible.contains(&message.id))
    });
    if !changed {
        return records;
    }
    records
        .into_iter()
        .filter_map(|HistoryRecord::Message(message)| {
            grida_agent_master::history::portable_message(message).map(HistoryRecord::Message)
        })
        .collect()
}

#[derive(Default)]
struct TurnInputDisplay {
    inline_compaction: bool,
    automatic_review: bool,
}

impl TranscriptInputFacts {
    fn add_submissions(
        &mut self,
        turn: &TurnId,
        inputs: Vec<Submission>,
    ) -> Result<TurnInputDisplay> {
        let mut display = TurnInputDisplay::default();
        let single_input = inputs.len() == 1;
        for input in inputs {
            if !is_stored_input(&input.payload) {
                continue;
            }
            let stored: StoredPrompt = decode_input(&input)?;
            let message = prompt_message_id(&input.id)?;
            if stored.subagent.is_none() {
                self.authored_inputs
                    .insert(message.clone(), (turn.clone(), input.id));
            }
            if single_input && let Some(model) = stored.model {
                self.models.insert(turn.clone(), model);
            }
            if let Some(limits) = stored.context_limits {
                if single_input && let Some(window) = limits.window {
                    self.context_windows.insert(turn.clone(), window);
                }
                display.inline_compaction |= limits.auto_compact.is_some();
            }
            display.automatic_review |= stored.permission_capture.as_ref().is_some_and(|capture| {
                capture.mode() == crate::permissions::PermissionMode::ApproveForMe
            });
            if matches!(stored.goal, Some(goals::GoalInput::Start(_))) {
                self.goal_starts.insert(turn.clone());
            }
            if stored.editor_svg_target.is_some() {
                self.svg_text_selections.insert(message.clone());
            }
            if stored.editor_tool_context_id.is_some() {
                self.editor_tool_contexts.insert(message.clone());
            }
            let skills = stored
                .guidance
                .as_ref()
                .map(crate::skills::CapturedGuidance::selected)
                .unwrap_or_default();
            if !skills.is_empty() {
                // Keep the actual authored text. The model's generated
                // selection marker is represented here by the skill chip.
                self.skill_message_text.insert(
                    message.clone(),
                    message_context::skill_input_text(&stored.parts),
                );
            }
            let display = message_context::display_parts(&stored.parts, &skills);
            if !display.is_empty() {
                self.display_parts.insert(message, display);
            }
        }
        Ok(display)
    }

    fn add_turn(
        &mut self,
        state: &TurnState,
        source: ReplayTurnSource<'_>,
        ordering: Option<&activity_order::State>,
    ) -> Result<()> {
        let binding = state.binding();
        let turn = &binding.turn;
        let choices = library::published_choices(state);
        if !choices.is_empty() {
            self.library_choices.insert(turn.clone(), choices);
        }
        let display = self.add_submissions(turn, source.submissions()?)?;
        for input in source.transferred_input_ids()? {
            let message = super::queue_actions::steering_message_id(&input)?;
            self.authored_inputs.insert(message, (turn.clone(), input));
        }
        if display.inline_compaction {
            if let Some(summary) = grida_agent_master::compaction::inline_summary(state) {
                self.compaction_summaries.insert(turn.clone(), summary);
            }
            let items = super::live::compaction_items(state, |id| {
                ordering.and_then(|ordering| ordering.event(&binding.session, turn, id))
            });
            if !items.is_empty() {
                self.compaction_items.insert(turn.clone(), items);
            }
        }
        if display.automatic_review {
            let mut reviews = super::permissions::approval_review_facts(state)?;
            if !source.is_current_view() {
                // Reconsideration admits annotations only from turns owned by the current view.
                for review in &mut reviews {
                    review.review_id = None;
                }
            }
            let with_ids = reviews
                .iter_mut()
                .filter_map(|review| {
                    let id =
                        super::reconsideration::annotation_id(turn, review.review_id.as_ref()?);
                    Some(id.map(|id| (review, id)))
                })
                .collect::<Result<Vec<_>>>()?;
            if !with_ids.is_empty() {
                let ids: Vec<_> = with_ids.iter().map(|(_, id)| id.clone()).collect();
                let receipts = source.context_annotation_receipts(&ids)?;
                for (review, id) in with_ids {
                    review.reconsidered = receipts.contains_key(&id);
                }
            }
            if !reviews.is_empty() {
                self.approval_reviews.insert(turn.clone(), reviews);
            }
        }
        Ok(())
    }
}

/// Side chats compact inherited material. Keep those internal turns out of
/// the same transcript that omits the inherited records.
fn hide_side_compactions(window: &mut ReplayWindow, side: bool) {
    if side {
        window.turns.retain(|turn| {
            !turn.silent_account.as_ref().is_some_and(|account| {
                grida_agent_master::compaction::CompactionAccount::from_envelope(account).is_ok()
            })
        });
    }
}

/// Where a transcript begins within a seed: after the inherited records of
/// `side`, a side session, or at the start for any other session.
fn seed_start(side: Option<SessionId>) -> impl Fn(&HistorySeed) -> Result<usize> + Send + 'static {
    move |seed: &HistorySeed| match &side {
        Some(session) => SeedProvenance::decode(&seed.provenance)
            .map(|provenance| inherited_records(session, &provenance)),
        None => Ok(0),
    }
}

pub(super) fn context_material(
    retained: RetainedHistory,
) -> Result<(Vec<Message>, SeedOmissions, bool)> {
    let (mut records, omissions, compacted) = match retained.seed {
        Some(seed) => {
            if let Some(coverage) =
                grida_agent_master::compaction::replacement_coverage(&seed.provenance)?
            {
                (seed.records, coverage.omissions, true)
            } else {
                let seed = ConversationSeed::from_parts(seed.records, &seed.provenance)?;
                let omissions = seed.provenance().omissions();
                (seed.into_records(), omissions, false)
            }
        }
        None => (Vec::new(), SeedOmissions::default(), false),
    };
    records.extend(retained.records.into_iter().map(|item| item.record));
    Ok((
        records
            .into_iter()
            .map(|HistoryRecord::Message(mut message)| {
                lower_historical_tool_images(&mut message);
                message
            })
            .collect(),
        omissions,
        compacted,
    ))
}

fn lower_historical_tool_images(message: &mut Message) {
    for part in &mut message.content {
        if let Content::ToolResult(result) = part {
            // Prior observations keep their description. The current turn
            // can still replay its verified retained pixels.
            result.content.retain(|part| {
                !matches!(part, ResultContent::Media(media)
                    if (media.id.as_str().starts_with(retained_inputs::WORKSPACE_VIEW)
                        || media.id.as_str().starts_with(retained_inputs::LIBRARY_SELECTION))
                        && images::is_retained_image(media))
            });
        }
    }
}

pub(super) fn decode_seed(seed: Option<HistorySeed>) -> Result<Option<ConversationSeed>> {
    seed.map(|seed| ConversationSeed::from_parts(seed.records, &seed.provenance))
        .transpose()
}

fn latest_fork_identity(source: &SessionId, request: &ChangeId) -> Result<SessionId> {
    let identity = Fingerprint::of(&("completed-history-fork-v1", source, request))?;
    let id = uuid::Builder::from_custom_bytes(
        identity.bytes()[..16]
            .try_into()
            .expect("fingerprint prefix"),
    )
    .into_uuid();
    SessionId::new(id.to_string())
}

pub(super) fn lower_seed(
    session: SessionId,
    cut: ConversationCut,
    history: RetainedHistory,
) -> Result<HistorySeed> {
    let source = ConversationSource {
        session,
        view: history.basis.view.0,
        tail: history.basis.tail.map(|tail| (tail.turn, tail.position)),
        fingerprint: history.basis.fingerprint,
    };
    let (records, provenance) = ConversationSeed::lower(
        source,
        cut,
        decode_seed(history.seed)?,
        history
            .records
            .into_iter()
            .map(|item| (item.turn, item.position, item.record)),
    )?
    .into_parts()?;
    Ok(HistorySeed {
        records,
        provenance,
    })
}

/// Authored messages and their separate observations share the same input suffix.
fn input_suffix<'a>(message: &'a MessageId, source: &str) -> Option<&'a str> {
    let (prefix, input) = message.as_str().split_once('/')?;
    (prefix == source).then_some(input)
}

fn observation_input<'a>(message: &Message, original: &'a MessageId) -> Option<&'a str> {
    if !super::editor_observation::is_observation(message) {
        return None;
    }
    input_suffix(original, EDITOR_OBSERVATION_SOURCE)
}

fn history_message(
    message: &Message,
    anchor: ConversationAnchor,
    editable: bool,
) -> Option<HistoryMessage> {
    if !matches!(message.role, Role::User | Role::Assistant)
        || message_context::is_supplemental(message)
    {
        return None;
    }
    if message.provenance.delivery_origin().is_some() {
        let text = super::chats::received_text(message)?;
        let mut preview = format!("Sent by Grida · {text}");
        preview.truncate(preview.floor_char_boundary(HISTORY_PREVIEW_BYTES));
        return Some(HistoryMessage {
            anchor,
            role: message.role,
            editable: false,
            preview,
        });
    }
    if let Some(replies) = grida_agent_master::questions::visible_replies(message) {
        let text = super::question_reply_text(&replies);
        let end = text.floor_char_boundary(HISTORY_PREVIEW_BYTES.min(text.len()));
        return Some(HistoryMessage {
            anchor,
            role: message.role,
            editable: false,
            preview: text[..end].to_owned(),
        });
    }
    if super::editor_observation::is_observation(message) {
        return Some(HistoryMessage {
            anchor,
            role: message.role,
            editable: false,
            preview: "Editor context".into(),
        });
    }
    Some(HistoryMessage {
        anchor,
        role: message.role,
        editable: editable
            && message
                .content
                .iter()
                .all(|part| matches!(part, Content::Text(_))),
        preview: message_preview(message)?,
    })
}

fn message_preview(message: &Message) -> Option<String> {
    let mut text = message.content.iter().filter_map(|part| match part {
        Content::Text(value) if !value.is_empty() => Some(Cow::Borrowed(value.as_str())),
        Content::Media(media) if is_retained_image(media) => {
            Some(Cow::Borrowed(RETAINED_IMAGE_LABEL))
        }
        Content::Media(media) => grida_agent_master::retained_file::display(media)
            .or_else(|| attachment_label(media))
            .map(Cow::Owned),
        _ => None,
    });
    let first = text.next().or_else(|| {
        message_context::has_context(message).then_some(Cow::Borrowed("Message context"))
    })?;
    let mut preview = String::new();
    for piece in std::iter::once(first).chain(text) {
        let remaining = HISTORY_PREVIEW_BYTES.saturating_sub(preview.len());
        preview.push_str(&piece[..piece.floor_char_boundary(remaining)]);
        if piece.len() >= remaining {
            break;
        }
    }
    Some(preview)
}

fn revision_text(parts: &[PromptPart]) -> String {
    parts
        .iter()
        .filter_map(|part| match part {
            PromptPart::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

fn revision_context(parts: &[PromptPart]) -> Option<PromptPart> {
    message_context::context(parts)
        .cloned()
        .map(|context| PromptPart::MessageContext { context })
}

fn visible_message(message: &Message) -> bool {
    matches!(message.role, Role::User | Role::Assistant)
        && !message_context::is_supplemental(message)
        && (message_context::has_context(message) || message.content.iter().any(|part| {
            matches!(part, Content::Text(text) if !text.is_empty())
                || matches!(part, Content::Media(media) if is_retained_image(media))
                || matches!(part, Content::Media(media) if grida_agent_master::retained_file::display(media).is_some())
                || matches!(part, Content::Media(media) if grida_agent_master::file_reference::reference(media).is_some())
        }))
}

/// A resource attached by reference, named in a history preview without its path.
fn attachment_label(media: &agent_kit_core::messages::MediaRef) -> Option<String> {
    grida_agent_master::file_reference::reference(media).map(|reference| {
        let kind = if reference.mime_type.as_deref()
            == Some(grida_agent_master::file_reference::DIRECTORY_MEDIA_TYPE)
        {
            "folder"
        } else {
            "file"
        };
        format!("\n\nAttached {kind} {}.", reference.name)
    })
}

fn revision_target_unavailable() -> Error {
    problem(
        ErrorKind::Unsupported,
        "history_revision_target_unavailable",
    )
}

/// The newest visible message of `history`, among its own turns or the seed
/// records after the first `hidden`.
pub(super) fn latest_anchor(
    history: &RetainedHistory,
    hidden: usize,
) -> Option<ConversationAnchor> {
    history
        .records
        .iter()
        .rev()
        .find_map(|item| {
            let HistoryRecord::Message(message) = &item.record;
            visible_message(message).then(|| ConversationAnchor::Turn {
                turn: item.turn.clone(),
                message: message.id.clone(),
            })
        })
        .or_else(|| {
            history
                .seed
                .as_ref()?
                .records
                .iter()
                .skip(hidden)
                .rev()
                .find_map(|record| {
                    let HistoryRecord::Message(message) = record;
                    visible_message(message).then(|| ConversationAnchor::Inherited {
                        message: message.id.clone(),
                    })
                })
        })
}
