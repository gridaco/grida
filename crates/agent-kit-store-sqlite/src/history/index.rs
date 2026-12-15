//! A bounded projection of committed records, with cursors into rich replay.
//! Index reads never assemble operations, acquire a writer or start a turn.
//! GRIDA-SEC-004 binds index and seek cursors to one session and its current view.

use super::*;
use agent_kit_core::MessageId;

const INDEX_TURNS: usize = 64;

/// Returns the selected records' identities paired with their public projection.
pub type IndexProjection<T> = fn(IndexSource<'_>) -> Result<Vec<(MessageId, T)>>;

/// The caller projects at most one record per local turn, or the newest
/// `limit` entries from a seed, in history order. A seek resolves the chosen
/// message by identity after the caller's full replay projection.
pub enum IndexSource<'a> {
    Turn {
        id: &'a TurnId,
        status: Option<OutcomeStatus>,
        records: IndexedRecords<'a>,
        source: ReplayTurnSource<'a>,
    },
    Seed {
        records: &'a [HistoryRecord],
        provenance: &'a Envelope,
        skipped: usize,
        /// Remaining page capacity plus one entry to detect another page.
        limit: usize,
    },
}

/// A sparse reader over committed records. Calling `next` and `next_back`
/// reads two rows from a turn even when it has thousands of records.
pub struct IndexedRecords<'a> {
    connection: &'a Connection,
    session: &'a SessionId,
    turn: &'a TurnId,
    range: std::ops::Range<u64>,
    bytes: &'a mut usize,
}

impl IndexedRecords<'_> {
    fn record(&mut self, index: u64) -> Result<HistoryRecord> {
        crate::turn_layout::indexed_record(
            self.connection,
            self.session,
            self.turn,
            index,
            self.bytes,
        )
    }
}

impl Iterator for IndexedRecords<'_> {
    type Item = Result<HistoryRecord>;
    fn next(&mut self) -> Option<Self::Item> {
        self.range.next().map(|index| self.record(index))
    }
}

impl DoubleEndedIterator for IndexedRecords<'_> {
    fn next_back(&mut self) -> Option<Self::Item> {
        self.range.next_back().map(|index| self.record(index))
    }
}

pub struct HistoryIndex<T> {
    pub view: SessionRevision,
    /// History order. Each cursor starts replay at the corresponding record.
    pub entries: Vec<(ReplayCursor, T)>,
    pub older: Option<ReplayCursor>,
}

impl SqliteStore {
    /// Read the current view from newest to oldest without loading operation
    /// journals. `project` returns (message ID, value) pairs in history order.
    pub async fn history_index<T: Send + 'static>(
        &self,
        session: SessionId,
        before: Option<ReplayCursor>,
        seed_start: impl Fn(&HistorySeed) -> Result<usize> + Send + 'static,
        project: IndexProjection<T>,
    ) -> Result<HistoryIndex<T>> {
        execute(Arc::clone(&self.inner), move |_, connection| {
            let tx = connection.transaction().map_err(database_error)?;
            let page = read_history_index(&tx, &session, before, seed_start, project)?;
            tx.commit().map_err(database_error)?;
            Ok(page)
        })
        .await
    }
}

fn invalid_projection() -> Error {
    error(ErrorKind::InvalidInput, "history_index_projection_invalid")
}

pub(crate) fn read_history_index<T>(
    connection: &Connection,
    session: &SessionId,
    before: Option<ReplayCursor>,
    seed_start: impl Fn(&HistorySeed) -> Result<usize>,
    project: IndexProjection<T>,
) -> Result<HistoryIndex<T>> {
    load_session(connection, session)?;
    let (view, _) = select_view(connection, session, HistorySelection::Current)?;
    if before
        .as_ref()
        .is_some_and(|cursor| cursor.view != view.id || cursor.session.as_ref() != Some(session))
    {
        return Err(replay_changed());
    }
    let boundary = before.map(|cursor| cursor.boundary);
    let upper = match boundary {
        Some(ReplayBoundary::Turn { ordinal, cut: None })
            if view.spans.iter().any(|span| span.contains(ordinal)) =>
        {
            ordinal
        }
        Some(ReplayBoundary::Seed { .. }) => 0,
        None => i64::MAX,
        _ => return Err(replay_changed()),
    };
    let cursor = |boundary| ReplayCursor {
        session: Some(session.clone()),
        view: view.id,
        boundary,
    };
    let mut page = HistoryIndex {
        view: view.id,
        entries: Vec::new(),
        older: None,
    };
    let mut query = connection
        .prepare_cached(
            "SELECT ordinal,id FROM turns WHERE session=?1 AND ordinal>?2 AND ordinal<=?3
         ORDER BY ordinal DESC LIMIT ?4",
        )
        .map_err(database_error)?;
    let mut scanned = 0;
    let mut bytes = 0;
    for span in view.clipped_through(upper).rev() {
        let mut rows = query
            .query(params![
                session.as_str(),
                span.after,
                span.end,
                (INDEX_TURNS + 1) as i64
            ])
            .map_err(database_error)?;
        while let Some(row) = rows.next().map_err(database_error)? {
            let ordinal = row.get(0).map_err(database_error)?;
            if scanned >= INDEX_TURNS || bytes >= MAX_HISTORY_BYTES {
                page.older = Some(cursor(ReplayBoundary::Turn { ordinal, cut: None }));
                page.entries.reverse();
                return Ok(page);
            }
            let turn = TurnId::new(row.get::<_, String>(1).map_err(database_error)?)?;
            let facts = crate::turn_layout::read_facts(connection, session, &turn)?;
            scanned += 1;
            let records = IndexedRecords {
                connection,
                session,
                turn: &turn,
                range: 0..facts.history_position.0,
                bytes: &mut bytes,
            };
            let mut items = project(IndexSource::Turn {
                id: &turn,
                status: facts.outcome.map(|outcome| outcome.status),
                records,
                source: ReplayTurnSource {
                    connection,
                    session,
                    turn: &turn,
                    is_current_view: span.id == view.id,
                },
            })?;
            if items.len() > 1 {
                return Err(invalid_projection());
            }
            if let Some((id, value)) = items.pop() {
                let anchor = cursor(ReplayBoundary::ForwardTurn {
                    ordinal,
                    start: Some(ReplayStart::Message { id }),
                });
                page.entries.push((anchor, value));
            }
        }
    }
    if let Some(seed) = view.seed {
        let skipped = seed_start(&seed)?;
        let records = seed.records.get(skipped..).ok_or_else(invalid_projection)?;
        let before = match boundary {
            Some(ReplayBoundary::Seed { before }) if before == 0 || before > records.len() => {
                return Err(replay_changed());
            }
            Some(ReplayBoundary::Seed { before }) => before,
            _ => records.len(),
        };
        let mut end = before;
        let limit = INDEX_TURNS - page.entries.len() + 1;
        let items = project(IndexSource::Seed {
            records: &records[..before],
            provenance: &seed.provenance,
            skipped,
            limit,
        })?;
        if items.len() > limit {
            return Err(invalid_projection());
        }
        for (id, value) in items.into_iter().rev() {
            let from = records[..end]
                .iter()
                .rposition(|HistoryRecord::Message(item)| item.id == id)
                .ok_or_else(invalid_projection)?;
            if page.entries.len() == INDEX_TURNS {
                page.older = Some(cursor(ReplayBoundary::Seed { before: end }));
                break;
            }
            end = from;
            page.entries
                .push((cursor(ReplayBoundary::ForwardSeed { from }), value));
        }
    } else if matches!(boundary, Some(ReplayBoundary::Seed { .. })) {
        return Err(replay_changed());
    }
    page.entries.reverse();
    Ok(page)
}
