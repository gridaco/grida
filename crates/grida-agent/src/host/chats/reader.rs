//! GRIDA-SEC-004 — bounded snapshots through the existing catalog and replay
//! projections. Cursors locate evidence, never authorize access to a database.
use super::*;
use agent_kit_core::messages::{MessagePhase, OutcomeStatus, ResultContent};
use agent_kit_core::turn::TurnState;
use agent_kit_store_sqlite::catalog::{CatalogRecord, ConversationAnchor, ConversationOrder};
use agent_kit_store_sqlite::catalog_reader::{CatalogReader, ConversationObservation};
use agent_kit_store_sqlite::history::{ReplayCursor, ReplayTurnSource, ReplayWindow};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};

#[cfg(test)]
mod tests;

const PREVIEW: usize = 160;
const MAX_WINDOWS: usize = 8;

fn pack<T: Serialize>(prefix: &str, payload: &T) -> Result<String> {
    let encoded =
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(payload).map_err(|_| invalid_cursor())?);
    let token = format!("{prefix}.{encoded}");
    if token.len() > 4096 {
        return Err(too_large());
    }
    Ok(token)
}

fn unpack<T: serde::de::DeserializeOwned>(prefix: &str, token: &str) -> Result<T> {
    let (_, data) = token
        .split_once('.')
        .filter(|(kind, _)| *kind == prefix && token.len() <= 4096)
        .ok_or_else(invalid_cursor)?;
    let bytes = URL_SAFE_NO_PAD.decode(data).map_err(|_| invalid_cursor())?;
    serde_json::from_slice(&bytes).map_err(|_| invalid_cursor())
}

pub(super) fn size(value: &Value) -> usize {
    serde_json::to_vec(value).map_or(usize::MAX, |bytes| bytes.len())
}

pub(super) fn clip(value: &str, limit: usize) -> (&str, bool) {
    match value.char_indices().nth(limit) {
        Some((at, _)) => (&value[..at], true),
        None => (value, false),
    }
}

/// Retain the largest prefix that fits the encoded budget. JSON quoting
/// and non-ASCII code points both count, including in already clipped output.
pub(super) fn shrink(row: &mut Value, key: &str, excess: usize) -> bool {
    let Some(text) = row
        .get(key)
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
    else {
        return false;
    };
    let target = serde_json::to_vec(text)
        .map_or(0, |b| b.len())
        .saturating_sub(excess + 24);
    let mut used = 2;
    let mut end = 0;
    for (start, ch) in text.char_indices() {
        used += match ch {
            '"' | '\\' | '\n' | '\t' | '\r' | '\u{8}' | '\u{c}' => 2,
            '\0'..='\u{1f}' => 6,
            _ => ch.len_utf8(),
        };
        if used > target {
            break;
        }
        end = start + ch.len_utf8();
    }
    let shortened = text[..end].to_string();
    row[key] = json!(shortened);
    row["truncated"] = json!(true);
    true
}

fn group(space: &Workspace) -> Result<&str> {
    space.cwd.to_str().ok_or_else(denied)
}

pub(super) fn query(space: &Workspace, query: Query) -> Result<Value> {
    let mut reader = CatalogReader::open(&space.state_dir.join(DATABASE_FILE), false)?;
    if let Query::List(options) = query {
        return list(space, reader.as_mut(), options);
    }
    let reader = reader.as_mut().ok_or_else(denied)?;
    match query {
        Query::List(_) => unreachable!(),
        Query::Read(options) => read(space, reader, options),
        Query::Status(target) => observe(space, reader, target),
    }
}

fn attention(
    pending: &BTreeSet<SchemaId>,
    disposition: Option<TurnDisposition>,
) -> Option<&'static str> {
    if !needs_user_input(pending, disposition) {
        return None;
    }
    Some(
        if pending.iter().any(|s| {
            matches!(
                s.as_str(),
                crate::permissions::REQUEST
                    | crate::permissions::SCOPED_REVIEW
                    | crate::permissions::NETWORK_HANDOFF
            )
        }) {
            "needsApproval"
        } else {
            "needsAnswer"
        },
    )
}

fn metadata(record: &CatalogRecord, include_catalog_revision: bool) -> Value {
    let status = attention(
        &record.pending_request_schemas,
        record.current_turn_disposition,
    )
    .unwrap_or(match record.current_turn_disposition {
        Some(TurnDisposition::Running) => "running",
        Some(TurnDisposition::Suspended) => "paused",
        Some(TurnDisposition::Interrupted) => "interrupted",
        _ => "idle",
    });
    let mut row = json!({"threadId":record.entry.session,"title":record.entry.label,"archived":record.entry.bucket==catalog::ARCHIVED,
        "lastMessageAtMs":record.last_message_ms,"status":status});
    if include_catalog_revision {
        row["catalogRevision"] = json!(record.entry.revision);
    }
    if let Some(title) = record.entry.label.as_deref() {
        let (text, clipped) = clip(title, 160);
        if clipped {
            row["title"] = json!(text);
            row["truncated"] = json!(true);
        }
    }
    row
}

fn preview(page: &ReplayWindow) -> Option<(String, bool)> {
    page.records.iter().rev().find_map(|record| {
        let HistoryRecord::Message(message) = &record.record;
        if !matches!(message.role, Role::User | Role::Assistant) || !visible(message) {
            return None;
        }
        let text = plain_text(message);
        let (text, clipped) = clip(&text, PREVIEW);
        (!text.trim().is_empty()).then(|| (text.to_owned(), clipped))
    })
}

fn list(space: &Workspace, reader: Option<&mut CatalogReader>, options: List) -> Result<Value> {
    let limit = options.limit.unwrap_or(10);
    let bucket = if options.archived {
        catalog::ARCHIVED
    } else {
        0
    };
    let binding = Fingerprint::of(&(&space.owner, bucket, limit))?;
    let after = options
        .cursor
        .as_deref()
        .map(|s| {
            let (saved, anchor): (Fingerprint, ConversationAnchor) = unpack("list", s)?;
            if saved != binding || anchor.value < -1 {
                return Err(invalid_cursor());
            }
            Ok(anchor)
        })
        .transpose()?;
    let mut reply = json!({"cwd":space.cwd,"ownerId":space.owner,"archived":options.archived,"threads":[],"nextCursor":null});
    let Some(reader) = reader else {
        if after.is_some() {
            return Err(stale());
        }
        return Ok(reply);
    };
    let page = reader.list_bucket(
        group(space)?,
        bucket,
        ConversationOrder::Recent,
        after.as_ref(),
        limit,
    )?;
    let count = page.entries.len();
    for (i, row) in page.entries.into_iter().enumerate() {
        let id = &row.record.entry.session;
        let mut item = metadata(&row.record, options.include_catalog_revision);
        let current = reader.observe(group(space)?, id, None)?;
        let latest = replay(reader, space, id, None, &current)?;
        if let Some((text, clipped)) = preview(&latest) {
            item["preview"] = json!(text);
            if clipped {
                item["truncated"] = json!(true);
            }
        }
        let checked = reader.observe(group(space)?, id, None)?;
        if checked.view != latest.view || checked.record.entry != row.record.entry {
            return Err(stale());
        }
        let before = reply["nextCursor"].take();
        if i + 1 < count || page.next_after.is_some() {
            reply["nextCursor"] = json!(pack("list", &(binding, &row.anchor))?);
        }
        reply["threads"].as_array_mut().unwrap().push(item);
        if size(&reply) > OUTPUT_BYTES - 32 {
            if i == 0 {
                return Err(too_large());
            }
            reply["threads"].as_array_mut().unwrap().pop();
            reply["nextCursor"] = before;
            reply["truncated"] = json!(true);
            break;
        }
    }
    Ok(reply)
}

fn visible(message: &Message) -> bool {
    if message_context::is_supplemental(message)
        || editor_observation::is_observation(message)
        || message.provenance.source == "approval-review"
    {
        return false;
    }
    match message.role {
        Role::System => false,
        Role::User => {
            message.provenance.kind != ProvenanceKind::Observed
                && message.provenance.kind != ProvenanceKind::Synthetic
        }
        Role::Assistant | Role::Tool => true,
    }
}

fn plain_text(message: &Message) -> String {
    if message.role == Role::Tool {
        return String::new();
    }
    if message.provenance.delivery_origin().is_some() {
        return delivery::received_text(message).unwrap_or_default();
    }
    if let Some(replies) = grida_agent_master::questions::visible_replies(message) {
        return question_reply_text(&replies);
    }
    message
        .content
        .iter()
        .filter_map(|p| {
            if let Content::Text(text) = p {
                Some(text.as_str())
            } else {
                None
            }
        })
        .collect()
}

fn measure(record: &HistoryRecord) -> usize {
    let HistoryRecord::Message(m) = record;
    m.content
        .iter()
        .map(|p| match p {
            Content::Text(t) => t.len(),
            Content::ToolResult(tool) => tool
                .content
                .iter()
                .map(|c| {
                    if let ResultContent::Text(t) = c {
                        t.len()
                    } else {
                        64
                    }
                })
                .sum(),
            _ => 64,
        })
        .sum::<usize>()
        .saturating_add(128)
}

fn replay(
    reader: &mut CatalogReader,
    space: &Workspace,
    id: &SessionId,
    before: Option<ReplayCursor>,
    obs: &ConversationObservation,
) -> Result<ReplayWindow> {
    let (page, withheld, bucket) = reader.history_replay_window_with(
        group(space)?,
        id.clone(),
        before,
        grida_agent_master::questions::transcript,
        measure,
        |_| Ok(0),
        BTreeMap::new(),
        collect_exclusions,
    )?;
    if page.view != obs.view || bucket != obs.record.entry.bucket {
        return Err(stale());
    }
    Ok(redact(page, &withheld))
}

type Exclusions = BTreeMap<TurnId, BTreeSet<MessageId>>;

fn collect_exclusions(
    withheld: &mut Exclusions,
    state: &TurnState,
    source: ReplayTurnSource<'_>,
) -> Result<()> {
    // An active turn may not yet have a journaled hook operation.
    // Read its captured policy in the same transaction as the page.
    let excluded = if state.outcome().is_none()
        && let Some(hooks) = crate::host::history::captured_checks(&source.submissions()?)?
    {
        grida_agent_master::history::excluded_inputs_with_hooks(state, &hooks)
    } else {
        grida_agent_master::history::excluded_inputs(state)
    };
    if !excluded.is_empty() {
        withheld.insert(state.binding().turn.clone(), excluded);
    }
    Ok(())
}

fn redact(mut page: ReplayWindow, withheld: &Exclusions) -> ReplayWindow {
    // Keep indexes stable for continuation, even if an input becomes
    // shareable while the reader pages through a long live turn.
    for record in &mut page.records {
        let HistoryRecord::Message(message) = &mut record.record;
        if record
            .turn
            .as_ref()
            .and_then(|turn| withheld.get(turn))
            .is_some_and(|ids| ids.contains(&message.id))
        {
            crate::host::history::redact_input(message);
        }
    }
    page
}

fn observed_replay(
    reader: &mut CatalogReader,
    space: &Workspace,
    id: &SessionId,
    input: Option<&ChangeId>,
) -> Result<(ConversationObservation, ReplayWindow, bool)> {
    let mut published = false;
    let (obs, page, withheld) = reader.observe_with_replay(
        group(space)?,
        id,
        input,
        None,
        grida_agent_master::questions::transcript,
        measure,
        |_| Ok(0),
        BTreeMap::new(),
        |withheld, obs, state, source| {
            // A receipt can precede publication or survive Stop. Search the
            // complete turn in this snapshot, even for an off-page message.
            if let Some(input) = input
                && matches!(
                    obs.input.as_ref().map(|entry| &entry.disposition),
                    Some(InputDisposition::Transferred { .. })
                )
                && obs
                    .latest
                    .as_ref()
                    .is_some_and(|head| head.binding == *state.binding())
            {
                let id = queue_actions::steering_message_id(input)?;
                published = state
                    .history()
                    .records()
                    .iter()
                    .any(|HistoryRecord::Message(m)| m.id == id && queue_actions::is_transfer(m));
            }
            collect_exclusions(withheld, state, source)
        },
    )?;
    if page.view != obs.view {
        return Err(stale());
    }
    Ok((obs, redact(page, &withheld), published))
}

fn answers(page: &ReplayWindow) -> BTreeSet<MessageId> {
    page.turns
        .iter()
        .filter(|turn| turn.tail)
        .flat_map(|turn| {
            grida_agent_master::activity::final_answers(
                page.records
                    .iter()
                    .filter(|r| r.turn.as_ref() == Some(&turn.id))
                    .map(|r| {
                        let HistoryRecord::Message(message) = &r.record;
                        message
                    }),
                turn.status,
            )
        })
        .collect()
}

fn project(
    message: &Message,
    turn: Option<&TurnId>,
    answer: bool,
    options: &Read,
) -> Option<Value> {
    if !visible(message) {
        return None;
    }
    let mut item = json!({"id":message.id,"turnId":turn,"role":message.role});
    let text = plain_text(message);
    if !text.is_empty() {
        item["text"] = json!(text);
    }
    let mut activity = Vec::new();
    let mut media = Vec::new();
    let mut outputs = String::new();
    for part in &message.content {
        match part {
            Content::ToolCall(call) => activity.push(json!({"id":call.id,"tool":call.tool})),
            Content::ToolResult(result) => {
                activity.push(json!({"id":result.call,"status":result.status}));
                if options.include_outputs {
                    for entry in &result.content {
                        match entry {
                            ResultContent::Text(t) => outputs.push_str(t),
                            ResultContent::Media(reference) => {
                                media.push(
                                    json!({"id":reference.id,"mediaType":reference.media_type}),
                                );
                            }
                        }
                    }
                    if let Some(data) = &result.structured {
                        outputs.push_str(&data.to_string());
                    }
                    if result.truncated {
                        item["truncated"] = json!(true);
                    }
                }
            }
            Content::Text(text) if options.include_outputs && message.role == Role::Tool => {
                outputs.push_str(text);
            }
            Content::Media(reference) if message.role != Role::Tool || options.include_outputs => {
                media.push(json!({"id":reference.id,"mediaType":reference.media_type}))
            }
            _ => {}
        }
    }
    if activity.is_empty() && media.is_empty() && text.is_empty() && outputs.is_empty() {
        return None;
    }
    if !media.is_empty() {
        item["media"] = json!(media);
    }
    if !activity.is_empty() {
        item["activity"] = json!(activity);
    }
    if !outputs.is_empty() {
        item["output"] = json!(outputs);
    }
    if message.role == Role::Assistant {
        item["answer"] = json!(answer || message.phase == Some(MessagePhase::Answer));
    }
    if let Some(origin) = message.provenance.delivery_origin() {
        item["delivery"] = json!(origin);
    }
    Some(item)
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Position {
    scope: Fingerprint,
    view: SessionRevision,
    before: Option<ReplayCursor>,
    skip: usize,
    head: Option<MessageId>,
    /// UTF-8 byte offset within the named item. The ID and retained view
    /// must agree before a continuation can disclose another fragment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fragment: Option<Fragment>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Fragment {
    id: MessageId,
    output: bool,
    offset: usize,
}

fn read(space: &Workspace, reader: &mut CatalogReader, options: Read) -> Result<Value> {
    space.check_owner(options.owner_id.as_ref())?;
    let id = &options.thread_id;
    let obs = reader.observe(group(space)?, id, None)?;
    let mut result = metadata(&obs.record, options.include_catalog_revision);
    result["ownerId"] = json!(space.owner);
    result["cwd"] = json!(space.cwd);
    result["view"] = json!(obs.view);
    if options.metadata_only {
        return Ok(result);
    }
    let scope = Fingerprint::of(&(&space.owner, id, obs.record.entry.bucket))?;
    let mut cursor: Position = if let Some(token) = &options.turn_cursor {
        unpack("turn", token)?
    } else if let Some(token) = &options.item_cursor {
        unpack("item", token)?
    } else {
        Position {
            scope,
            view: obs.view,
            before: None,
            skip: 0,
            head: None,
            fragment: None,
        }
    };
    if cursor.scope != scope
        || (cursor.fragment.is_some() && options.item_cursor.is_none())
        || cursor.before.as_ref().is_some_and(ReplayCursor::is_forward)
    {
        return Err(invalid_cursor());
    }
    if cursor.view != obs.view {
        return Err(stale());
    }
    let mut rows = Vec::new();
    let mut seen = BTreeSet::new();
    let mut turns = BTreeMap::<Option<TurnId>, usize>::new();
    let mut continuation = None;
    let mut used = 0;
    'pages: for window in 0..MAX_WINDOWS {
        let page = replay(reader, space, id, cursor.before.clone(), &obs)?;
        let head = page.records.last().map(|r| {
            let HistoryRecord::Message(m) = &r.record;
            m.id.clone()
        });
        if cursor.skip > page.records.len()
            || ((cursor.skip > 0 || cursor.fragment.is_some()) && cursor.head != head)
        {
            return Err(stale());
        }
        let answers = answers(&page);
        for (index, r) in page.records.iter().rev().enumerate().skip(cursor.skip) {
            let HistoryRecord::Message(m) = &r.record;
            if cursor.fragment.as_ref().is_some_and(|f| f.id != m.id) {
                return Err(stale());
            }
            if !seen.insert(m.id.clone()) {
                continue;
            }
            let Some(mut item) = project(m, r.turn.as_ref(), answers.contains(&m.id), &options)
            else {
                continue;
            };
            let next = Position {
                scope,
                view: obs.view,
                before: cursor.before.clone(),
                skip: index,
                head: head.clone(),
                fragment: cursor.fragment.take(),
            };
            let kind = if turns.contains_key(&r.turn) {
                "item"
            } else {
                "turn"
            };
            if used >= OUTPUT_BYTES
                || (!turns.contains_key(&r.turn) && turns.len() >= options.turn_limit.unwrap_or(1))
                || turns.get(&r.turn).copied().unwrap_or(0) >= options.item_limit.unwrap_or(20)
            {
                continuation = Some((kind, next));
                break 'pages;
            }
            *turns.entry(r.turn.clone()).or_default() += 1;
            let more = slice_item(&mut item, &next, &m.id, &options)?;
            used += size(&item);
            rows.push((item, kind, next));
            if let Some(more) = more {
                continuation = Some(("item", more));
                break 'pages;
            }
        }
        let Some(older) = page.older else {
            break;
        };
        cursor = Position {
            scope,
            view: obs.view,
            before: Some(older),
            skip: 0,
            head: None,
            fragment: None,
        };
        if window + 1 == MAX_WINDOWS {
            continuation = Some(("item", cursor));
            break;
        }
    }
    let fresh = reader.observe(group(space)?, id, None)?;
    if fresh.view != obs.view || fresh.record.entry != obs.record.entry {
        return Err(stale());
    }
    finish_page(result, rows, continuation)
}

fn slice_item(
    item: &mut Value,
    position: &Position,
    id: &MessageId,
    options: &Read,
) -> Result<Option<Position>> {
    let output = position
        .fragment
        .as_ref()
        .map_or_else(|| item["output"].is_string(), |f| f.output);
    let key = if output { "output" } else { "text" };
    if output && !options.include_outputs {
        return Err(invalid_cursor());
    }
    let Some(text) = item[key].as_str() else {
        return if position.fragment.is_some() {
            Err(invalid_cursor())
        } else {
            Ok(None)
        };
    };
    let start = position.fragment.as_ref().map_or(0, |f| f.offset);
    let suffix = text
        .get(start..)
        .filter(|s| !s.is_empty())
        .ok_or_else(invalid_cursor)?;
    let (piece, short) = clip(
        suffix,
        if output {
            options.output_limit.unwrap_or(2_000)
        } else {
            OUTPUT_BYTES
        },
    );
    let end = start + piece.len();
    item[key] = json!(piece);
    if start > 0 {
        item["offsetBytes"] = json!(start);
    }
    if !short {
        return Ok(None);
    }
    item["truncated"] = json!(true);
    Ok(Some(Position {
        fragment: Some(Fragment {
            id: id.clone(),
            output,
            offset: end,
        }),
        ..position.clone()
    }))
}

/// Keep a contiguous suffix of whole records. The first omitted record is
/// always addressable, even if cost comes from JSON escaping or activity IDs.
/// Only split a message when that message by itself exceeds the page budget.
fn finish_page(
    mut reply: Value,
    mut rows: Vec<(Value, &'static str, Position)>,
    mut next: Option<(&'static str, Position)>,
) -> Result<Value> {
    loop {
        reply["turnCursor"] = Value::Null;
        reply["itemCursor"] = Value::Null;
        if let Some((kind, position)) = &next {
            reply[format!("{kind}Cursor")] = json!(pack(kind, position)?);
        }
        reply["items"] = Value::Array(rows.iter().rev().map(|(item, _, _)| item.clone()).collect());
        if rows.iter().any(|(item, _, _)| item["truncated"] == true) {
            reply["truncated"] = json!(true);
        }
        let bytes = size(&reply);
        if bytes <= OUTPUT_BYTES {
            return Ok(reply);
        }
        reply["truncated"] = json!(true);
        if rows.len() > 1 {
            let (_, kind, position) = rows.pop().unwrap();
            next = Some((kind, position));
            continue;
        }
        let Some((item, _, position)) = rows.last_mut() else {
            return Err(too_large());
        };
        let output = item["output"].is_string();
        let key = if output { "output" } else { "text" };
        if !shrink(item, key, bytes - OUTPUT_BYTES) {
            return Err(too_large());
        }
        let length = item[key]
            .as_str()
            .filter(|text| !text.is_empty())
            .ok_or_else(too_large)?
            .len();
        let offset = position.fragment.as_ref().map_or(0, |f| f.offset) + length;
        let id = serde_json::from_value(item["id"].clone()).map_err(|_| invalid_cursor())?;
        next = Some((
            "item",
            Position {
                fragment: Some(Fragment { id, output, offset }),
                ..position.clone()
            },
        ));
    }
}

fn turn_status(obs: &ConversationObservation) -> (&'static str, Option<&'static str>) {
    let Some(head) = &obs.latest else {
        return ("inactive", Some("inactiveStatus"));
    };
    if let Some(state) = attention(&head.pending_request_schemas, Some(head.disposition)) {
        return (state, Some("actionableStatus"));
    }
    match head.disposition {
        TurnDisposition::Running if !head.controls.cancelled => ("running", None),
        TurnDisposition::Running => ("stopping", None),
        TurnDisposition::Settled => (
            match head.outcome {
                Some(OutcomeStatus::Succeeded) => "completed",
                Some(OutcomeStatus::Cancelled) => "stopped",
                Some(OutcomeStatus::Failed) => "failed",
                _ => "uncertain",
            },
            Some("turnCompleted"),
        ),
        TurnDisposition::Suspended => ("paused", Some("inactiveStatus")),
        TurnDisposition::Interrupted => ("interrupted", Some("inactiveStatus")),
    }
}

fn observe(space: &Workspace, reader: &mut CatalogReader, target: Target) -> Result<Value> {
    space.check_owner(target.owner_id.as_ref())?;
    let id = &target.thread_id;
    // The turn, input, published correction and visible reply share a single
    // SQLite snapshot. Ordinary progress after that instant is a new event,
    // not a reason to discard this observation and fail an active wait.
    for _ in 0..3 {
        let (obs, page, published) = observed_replay(reader, space, id, target.input_id.as_ref())?;
        let checked = reader.observe(group(space)?, id, target.input_id.as_ref())?;
        // A replacement view or changed membership can revoke the page. A
        // writer lease lives outside SQLite and may have ended after the
        // snapshot opened. Confirm apparent interruption against fresh state.
        if checked.view != obs.view
            || checked.record.entry != obs.record.entry
            || (obs
                .latest
                .as_ref()
                .is_some_and(|head| head.disposition == TurnDisposition::Interrupted)
                && checked.latest != obs.latest)
        {
            continue;
        }
        let (status, wake) = turn_status(&obs);
        let head = obs.latest.as_ref();
        let turn = head.map(|x| &x.binding.turn);
        let position = head.map(|x| x.position.0);
        let binding = Fingerprint::of(&(&space.owner, id))?;
        // Queue edits and admission controls can advance the session revision
        // without a new answer or decision. Never wake on those changes.
        // A request is visible before the driver finishes suspending. Parking
        // advances the journal without changing the decision. A new question
        // in the very same turn, even with the same schema, must wake again.
        let signature = if wake == Some("actionableStatus") {
            let pending = head.and_then(|x| x.pending_request_fingerprint.as_ref());
            Fingerprint::of(&(turn, pending, status))?
        } else {
            Fingerprint::of(&(turn, position, status))?
        };
        let cursor = pack("status", &(binding, obs.view, signature))?;
        let mut reset = false;
        if let Some(saved) = target.after_cursor.as_ref() {
            let (who, view, _): (Fingerprint, SessionRevision, Fingerprint) =
                unpack("status", saved)?;
            if who != binding {
                return Err(invalid_cursor());
            }
            reset = obs.view != view;
        }
        let changed = target.after_cursor.as_ref() != Some(&cursor);
        let current = target.input_id.is_none()
            || obs
                .input
                .as_ref()
                .is_some_and(|input| match &input.disposition {
                    InputDisposition::Claimed { turn: id }
                    | InputDisposition::Completed { turn: id } => Some(id) == turn,
                    InputDisposition::Transferred { turn: id } => published && Some(id) == turn,
                    _ => false,
                });
        let pending = obs.input.as_ref().is_some_and(|i| {
            matches!(
                i.disposition,
                InputDisposition::Queued | InputDisposition::CheckedOut { .. }
            )
        });
        let held = !published && obs.input.as_ref().is_some_and(|input| {
            matches!(&input.disposition, InputDisposition::Transferred { turn: id } if Some(id) == turn)
        }) && head.is_some_and(|h| h.outcome.is_none() && !h.controls.cancelled);
        let stale = reset || !current && !pending && !held;
        let mut reply = json!({"cwd":space.cwd,"ownerId":space.owner,"threadId":id,"turnId":turn,"cursor":cursor,"changed":changed,
            "revision":obs.session_revision,"position":position,"status":status,"wakeReason":if changed && current && !reset {wake}else{None},
            "stale":stale,"cursorReset":reset,"admissionPaused":obs.admission_paused});
        if let Some(input) = target.input_id {
            reply["inputId"] = json!(input);
            reply["inputMatched"] = json!(current);
            reply["inputPosition"] = json!(obs.input.as_ref().map(|x| x.position));
            if !current && !held {
                reply["status"] = json!(if pending {
                    "queued"
                } else {
                    "inputUnavailable"
                });
            }
        }
        if current && !reset && turn.is_some() {
            for record in page
                .records
                .iter()
                .rev()
                .filter(|r| r.turn.as_ref() == turn)
            {
                let HistoryRecord::Message(m) = &record.record;
                if m.role == Role::User && visible(m) {
                    // A correction belongs to this turn but any previous
                    // assistant response predates its acceptance.
                    break;
                }
                if m.role != Role::Assistant || !visible(m) {
                    continue;
                }
                if reply.get("lastAssistantMessage").is_none() {
                    let text = plain_text(m);
                    if !text.is_empty() {
                        let (text, clipped) = clip(&text, 2000);
                        reply["lastAssistantMessage"] = json!(text);
                        if clipped {
                            reply["truncated"] = json!(true);
                        }
                    }
                }
                if reply.get("lastTool").is_none()
                    && let Some(call) = m.content.iter().rev().find_map(|part| match part {
                        Content::ToolCall(call) => Some(call),
                        _ => None,
                    })
                {
                    reply["lastTool"] = json!({"id":call.id,"tool":call.tool});
                }
            }
        }
        let bytes = size(&reply);
        if bytes > OUTPUT_BYTES {
            shrink(&mut reply, "lastAssistantMessage", bytes - OUTPUT_BYTES);
        }
        if size(&reply) > OUTPUT_BYTES {
            return Err(too_large());
        }
        return Ok(reply);
    }
    Err(problem(ErrorKind::Conflict, "chat_observation_changed"))
}
