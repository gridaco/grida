//! Read-only conversation navigation. The outline references the same committed
//! messages as transcript replay, without projecting or delivering tool work.
//! GRIDA-SEC-004 keeps inherited side-chat context outside the visible transcript.

use super::*;
use agent_kit_core::messages::{MessagePhase, OutcomeStatus};
use agent_kit_store_sqlite::history::{HistoryIndex, IndexSource};
use grida_agent_master::conversation_seed::SeedOmissionKind;

#[derive(Serialize)]
pub(crate) struct TranscriptOutline {
    view: SessionRevision,
    older: Option<ReplayCursor>,
    entries: Vec<OutlineEntry>,
}

#[derive(Serialize)]
struct OutlineEntry {
    anchor: ReplayCursor,
    #[serde(flatten)]
    preview: Preview,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    message_id: MessageId,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn_id: Option<TurnId>,
    prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    answer: Option<String>,
}

impl From<HistoryIndex<Preview>> for TranscriptOutline {
    fn from(index: HistoryIndex<Preview>) -> Self {
        Self {
            view: index.view,
            older: index.older,
            entries: index
                .entries
                .into_iter()
                .map(|(anchor, preview)| OutlineEntry { anchor, preview })
                .collect(),
        }
    }
}

impl Host {
    pub(crate) async fn transcript_outline(
        &self,
        session: SessionId,
        before: Option<ReplayCursor>,
    ) -> Result<TranscriptOutline> {
        let start = self.transcript_seed_start(&session).await?;
        self.store
            .history_index(session, before, start, outline_entries)
            .await
            .map(Into::into)
    }
}

pub(crate) fn read_catalog_outline(
    state_dir: &Path,
    cwd: &Path,
    session: SessionId,
    before: Option<ReplayCursor>,
) -> Result<TranscriptOutline> {
    let group = cwd
        .to_str()
        .ok_or_else(|| problem(ErrorKind::InvalidInput, "invalid_workspace_path"))?;
    let mut reader = CatalogReader::open(&state_dir.join(DATABASE_FILE), false)?
        .ok_or_else(|| problem(ErrorKind::Unavailable, "session_missing"))?;
    reader
        .history_index(group, session, before, seed_start(None), outline_entries)
        .map(Into::into)
}

fn outline_entries(source: IndexSource<'_>) -> Result<Vec<(MessageId, Preview)>> {
    match source {
        IndexSource::Turn {
            id,
            status,
            mut records,
            source,
        } => {
            // Follow the originally claimed input, never an instruction,
            // observation, later steer, or answer to an agent's question.
            let Some(HistoryRecord::Message(message)) = records.next().transpose()? else {
                return Ok(Vec::new());
            };
            if message.role != Role::User
                || message.provenance.kind != ProvenanceKind::Supplied
                || input_suffix(&message.id, AUTHORED_INPUT_PREFIX).is_none()
            {
                return Ok(Vec::new());
            }
            for input in source.submissions()? {
                if !is_stored_input(&input.payload) || prompt_message_id(&input.id)? != message.id {
                    continue;
                }
                #[derive(Deserialize)]
                struct Authored {
                    parts: Vec<PromptPart>,
                    goal: Option<goals::GoalInput>,
                    subagent: Option<serde::de::IgnoredAny>,
                }
                let authored: Authored = decode_input(&input)?;
                if authored.subagent.is_some()
                    || matches!(authored.goal, Some(goals::GoalInput::Continue(_)))
                {
                    break;
                }
                let Some(mut prompt) = message_preview(&message) else {
                    break;
                };
                if authored
                    .parts
                    .iter()
                    .any(|part| matches!(part, PromptPart::Skill { .. }))
                {
                    let text = message_context::skill_input_text(&authored.parts);
                    if !text.trim().is_empty() {
                        prompt = text[..text.floor_char_boundary(HISTORY_PREVIEW_BYTES)].to_owned();
                    }
                }
                let answer = turn_answer(records, status)?;
                return Ok(vec![(
                    message.id.clone(),
                    Preview {
                        message_id: message.id.clone(),
                        turn_id: Some(id.clone()),
                        prompt,
                        answer,
                    },
                )]);
            }
            Ok(Vec::new())
        }
        IndexSource::Seed {
            records,
            provenance,
            skipped,
            limit,
        } => {
            // Group inherited messages by their original turns. A seed may
            // span multiple forks and can contain portable tool summaries.
            let provenance = SeedProvenance::decode(provenance)?;
            let lineage = provenance
                .entries
                .iter()
                .filter(|entry| entry.message.is_some())
                .skip(skipped)
                .take(records.len())
                .collect::<Vec<_>>();
            if lineage.len() != records.len() {
                return Err(problem(
                    ErrorKind::InvalidState,
                    "stored_history_reference_invalid",
                ));
            }
            let mut entries = Vec::new();
            // Walk backwards by complete source turns. Older pages need
            // their provenance, but do not build their previews yet.
            let mut offset = lineage.len();
            for turn in lineage
                .chunk_by(|a, b| {
                    a.origin.session == b.origin.session && a.origin.turn == b.origin.turn
                })
                .rev()
            {
                let end = offset;
                offset -= turn.len();
                let messages = records[offset..end]
                    .iter()
                    .map(|HistoryRecord::Message(m)| m)
                    .zip(turn);
                let Some((message, _)) = messages.clone().find(|(m, entry)| {
                    m.role == Role::User
                        && m.provenance.kind != ProvenanceKind::Observed
                        && input_suffix(&entry.origin.message, AUTHORED_INPUT_PREFIX).is_some()
                }) else {
                    continue;
                };
                let Some(prompt) = message_preview(message) else {
                    continue;
                };
                let answer = answer_preview(
                    messages.filter_map(|(message, entry)| {
                        (!entry.omissions.iter().any(|item| {
                            matches!(
                                item.kind,
                                SeedOmissionKind::ToolCall | SeedOmissionKind::ToolResult { .. }
                            )
                        }))
                        .then_some(message)
                    }),
                    None,
                );
                entries.push((
                    message.id.clone(),
                    Preview {
                        message_id: message.id.clone(),
                        turn_id: None,
                        prompt,
                        answer,
                    },
                ));
                if entries.len() == limit {
                    break;
                }
            }
            entries.reverse();
            Ok(entries)
        }
    }
}

fn turn_answer(
    mut records: impl DoubleEndedIterator<Item = Result<HistoryRecord>>,
    status: Option<OutcomeStatus>,
) -> Result<Option<String>> {
    let Some(outcome) = status else {
        return Ok(None);
    };
    let Some(HistoryRecord::Message(last)) = records.next_back().transpose()? else {
        return Ok(None);
    };
    // A provider can append a progress note after an explicit answer. Check
    // its immediate predecessor without walking back through tool exchanges.
    if last.role == Role::Assistant
        && last.phase == Some(MessagePhase::Progress)
        && last
            .content
            .iter()
            .all(|part| matches!(part, Content::Text(_)))
        && let Some(HistoryRecord::Message(previous)) = records.next_back().transpose()?
    {
        return Ok(answer_preview(
            [&previous, &last].into_iter(),
            Some(outcome),
        ));
    }
    Ok(answer_preview(std::iter::once(&last), Some(outcome)))
}

fn answer_preview<'a>(
    messages: impl DoubleEndedIterator<Item = &'a Message> + Clone,
    status: Option<OutcomeStatus>,
) -> Option<String> {
    let answers = grida_agent_master::activity::final_answers(messages.clone(), status);
    messages
        .rev()
        .filter(|message| answers.contains(&message.id))
        .find_map(message_preview)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(id: &str, role: Role, phase: Option<MessagePhase>) -> HistoryRecord {
        HistoryRecord::Message(Message {
            id: MessageId::new(id).unwrap(),
            role,
            phase,
            content: vec![Content::Text(id.to_owned())],
            provenance: Provenance {
                source: "fixture".to_owned(),
                kind: if role == Role::User {
                    ProvenanceKind::Supplied
                } else {
                    ProvenanceKind::Generated
                },
                fingerprint: None,
            },
        })
    }

    #[test]
    fn seed_previews_take_only_the_newest_complete_groups_in_reading_order() {
        let source = ConversationSource {
            session: SessionId::new("original").unwrap(),
            view: 1,
            tail: None,
            fingerprint: Fingerprint::of(&"original").unwrap(),
        };
        let cut = ConversationCut::Through(ConversationAnchor::Turn {
            turn: TurnId::new("turn-5").unwrap(),
            message: MessageId::new("reply-5").unwrap(),
        });
        let turns = (1..=5).flat_map(|n| {
            let turn = TurnId::new(format!("turn-{n}")).unwrap();
            [
                record(&format!("input/{n}"), Role::User, None),
                record(&format!("reply-{n}"), Role::Assistant, None),
            ]
            .into_iter()
            .map(move |record| (turn.clone(), JournalPosition(1), record))
        });
        let (records, provenance) = ConversationSeed::lower(source, cut, None, turns)
            .unwrap()
            .into_parts()
            .unwrap();
        let project = |before| {
            outline_entries(IndexSource::Seed {
                records: &records[2..before],
                provenance: &provenance,
                skipped: 2,
                limit: 2,
            })
            .unwrap()
            .into_iter()
            .map(|(_, entry)| (entry.prompt, entry.answer.unwrap()))
            .collect::<Vec<_>>()
        };
        let pair = |n| (format!("input/{n}"), format!("reply-{n}"));
        assert_eq!(project(10), [pair(4), pair(5)]);
        assert_eq!(project(6), [pair(2), pair(3)]);
        assert_eq!(project(4), [pair(2)]);
    }

    #[test]
    fn a_trailing_progress_note_keeps_the_explicit_answer_without_scanning_work() {
        let records = std::iter::once_with(|| panic!("read beyond the answer")).chain([
            Ok(record(
                "answer",
                Role::Assistant,
                Some(MessagePhase::Answer),
            )),
            Ok(record(
                "note",
                Role::Assistant,
                Some(MessagePhase::Progress),
            )),
        ]);
        let text = turn_answer(records, Some(OutcomeStatus::Succeeded)).unwrap();
        assert_eq!(text.as_deref(), Some("answer"));
    }
}
