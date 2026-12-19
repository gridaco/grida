//! GRIDA-SEC-004 — preserve input origin across store and catalog upgrades.

#[allow(dead_code)]
mod support;

use agent_kit_core::messages::OutcomeStatus;
use agent_kit_core::turn::{JournalAction, JournalChange, TurnOutcome};
use agent_kit_core::{Envelope, ErrorKind, Fingerprint, SessionId, TurnId};
use agent_kit_sessions::{
    ClaimOutcome, ClaimRequest, ControlRequest, CreateSession, InputDisposition, RecoveryRequest,
    SessionControl, SessionRevision, SessionStore, TurnDisposition, TurnSelection,
};
use agent_kit_store_sqlite::{
    SqliteStore,
    catalog::{CatalogPage, InitialLabel},
    catalog_reader::{CatalogReader, ObservedInput},
};
use support::{change, payload, private_directory, submission};

fn conversation_store(filename: &std::path::Path) -> SqliteStore {
    use agent_kit_core::history::HistoryRecord;
    use agent_kit_core::messages::Role;
    use agent_kit_store_sqlite::catalog::ConversationProjection;
    SqliteStore::open_with_conversations(
        filename,
        project,
        None,
        ConversationProjection {
            group: |env| {
                matches!(env.bytes(), b"a" | b"b")
                    .then(|| String::from_utf8(env.bytes().to_vec()).unwrap())
            },
            input: |input| input.payload.bytes() == b"message",
            message: |message| message.role == Role::Assistant,
            final_reply: |turn| {
                turn.history()
                    .records()
                    .last()
                    .map(|HistoryRecord::Message(message)| message.id.clone())
            },
            revised_reply: |_, _| Ok(None),
        },
    )
    .unwrap()
}

#[tokio::test]
async fn only_the_session_writer_upgrades_the_delivery_format_and_preserves_replay() {
    use agent_kit_core::history::HistoryRecord;
    use agent_kit_core::messages::{Content, DeliveryOrigin, Message, Provenance, Role};
    use agent_kit_core::{ConversationOwnerId, DeliveryId, MessageId};

    let directory = private_directory();
    let path = directory
        .path()
        .canonicalize()
        .unwrap()
        .join("sessions.sqlite");
    let db = || rusqlite::Connection::open(&path).unwrap();
    let version = || {
        db().pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap()
    };
    let store = conversation_store(&path);
    assert_eq!(version(), 7);
    let session = support::session();
    store.create(create(session.as_str(), "a")).await.unwrap();
    let input = submission("input", "message");
    let receipt = store.submit(session.clone(), input.clone()).await.unwrap();
    drop(store);

    // Both versions have the same SQL layout. A catalog may be the first
    // connection after an update, with no execution owner for this workspace.
    db().pragma_update(None, "user_version", 6).unwrap();
    let mut reader = CatalogReader::open(&path, false).unwrap().unwrap();
    let observed = reader.observe("a", &session, Some(&input.id)).unwrap();
    assert_eq!(
        observed.input.unwrap().disposition,
        InputDisposition::Queued
    );
    assert_eq!(version(), 6);
    assert_eq!(
        SqliteStore::open(&path).err().unwrap().code,
        "store_profile_mismatch"
    );
    assert_eq!(version(), 6);
    let store = conversation_store(&path);
    assert_eq!(version(), 7);
    assert_eq!(
        store.submit(session.clone(), input.clone()).await.unwrap(),
        receipt
    );
    let claimed = support::claim(&store, "claim", vec![input.id]).await;
    let delivery = HistoryRecord::Message(Message {
        id: MessageId::new("delivery").unwrap(),
        role: Role::User,
        phase: None,
        content: vec![Content::Text("Keep the draft.".into())],
        provenance: Provenance::delivered(
            DeliveryOrigin::new(
                ConversationOwnerId::new("owner").unwrap(),
                "/project",
                SessionId::new("source").unwrap(),
                DeliveryId::new("receipt").unwrap(),
                None,
                false,
            )
            .unwrap(),
        ),
    });
    support::commit(
        &claimed,
        "publish",
        vec![JournalAction::AppendHistory(vec![delivery.clone()])],
    )
    .await;
    drop(claimed);
    drop(store);
    drop(reader);

    // An earlier development writer could already have saved typed messages
    // under version six. A format upgrade must not rewrite that journal.
    db().pragma_update(None, "user_version", 6).unwrap();
    let message = || {
        db().query_row("SELECT digest,body FROM turn_messages", [], |r| {
            Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Vec<u8>>(1)?))
        })
        .unwrap()
    };
    let original = message();
    let store = conversation_store(&path);
    assert_eq!(version(), 7);
    assert_eq!(message(), original);
    let page = store
        .history_replay_window(
            session,
            None,
            |state| state.history().records().to_vec(),
            |_| 1,
            |_| Ok(0),
        )
        .await
        .unwrap();
    assert_eq!(page.records.len(), 1);
    assert_eq!(page.records[0].record, delivery);
    drop(store);

    db().pragma_update(None, "user_version", 8).unwrap();
    assert_eq!(
        SqliteStore::open(&path).err().unwrap().code,
        "store_schema_unsupported"
    );
    assert_eq!(
        CatalogReader::open(&path, false).err().unwrap().code,
        "catalog_database_unsupported"
    );
    assert_eq!(version(), 8);
}

#[tokio::test]
async fn catalog_replay_reads_the_same_scoped_page_and_submissions_as_the_writer() {
    use agent_kit_core::MessageId;
    use agent_kit_core::history::HistoryRecord;
    use agent_kit_core::messages::{Content, Message, Provenance, ProvenanceKind, Role};
    use agent_kit_core::turn::TurnState;
    use agent_kit_store_sqlite::history::ReplayTurnSource;

    let directory = private_directory();
    let filename = directory
        .path()
        .canonicalize()
        .unwrap()
        .join("sessions.sqlite");
    let store = conversation_store(&filename);
    let session = support::session();
    store.create(create(session.as_str(), "a")).await.unwrap();
    let private = create("hidden", "private");
    let hidden = private.id.clone();
    store.create(private).await.unwrap();
    let input = submission("input", "message");
    store.submit(session.clone(), input.clone()).await.unwrap();
    let claimed = support::claim(&store, "claim", vec![input.id.clone()]).await;
    support::commit(
        &claimed,
        "publish",
        vec![JournalAction::AppendHistory(vec![HistoryRecord::Message(
            Message {
                id: MessageId::new("reply").unwrap(),
                role: Role::Assistant,
                phase: None,
                content: vec![Content::Text("visible".into())],
                provenance: Provenance {
                    source: "fixture".into(),
                    kind: ProvenanceKind::Generated,
                    fingerprint: None,
                },
            },
        )])],
    )
    .await;

    let project = |state: &TurnState| state.history().records().to_vec();
    let measure = |_: &HistoryRecord| 1;
    let enrich = |inputs: &mut Vec<_>, turn: &TurnState, source: ReplayTurnSource<'_>| {
        assert_eq!(turn.binding().turn, support::turn());
        inputs.extend(source.submissions()?);
        assert!(source.transferred_input_ids()?.is_empty());
        Ok(())
    };
    let mut reader = CatalogReader::open(&filename, false).unwrap().unwrap();
    let revision = store.inspect(session.clone()).await.unwrap().revision;
    let (expected, submitted) = store
        .history_replay_window_with(
            session.clone(),
            None,
            project,
            measure,
            |_| Ok(0),
            Vec::new(),
            enrich,
        )
        .await
        .unwrap();
    let read = |reader: &mut CatalogReader, group, session| {
        reader.history_replay_window_with(
            group,
            session,
            None,
            project,
            measure,
            |_| Ok(0),
            Vec::new(),
            enrich,
        )
    };
    let (observed, retained, bucket) = read(&mut reader, "a", session.clone()).unwrap();
    assert_eq!(bucket, 0);
    assert_eq!(observed.records, expected.records);
    assert_eq!(observed.turns, expected.turns);
    assert_eq!(observed.older, expected.older);
    assert_eq!(retained, submitted);
    assert_eq!(retained, [input]);
    assert_eq!(
        store.inspect(session.clone()).await.unwrap().revision,
        revision
    );
    for (group, refused) in [("b", session.clone()), ("a", hidden)] {
        let denied = read(&mut reader, group, refused).err().unwrap();
        assert_eq!(denied.code, "session_catalog_scope_mismatch");
    }
    drop(claimed);
    drop(store);
    let (closed, _, bucket) = read(&mut reader, "a", session).unwrap();
    assert_eq!(bucket, 0);
    assert_eq!(closed.records, expected.records);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settlement_during_replay_is_visible_only_on_the_next_observation() {
    use agent_kit_core::MessageId;
    use agent_kit_core::history::HistoryRecord;
    use agent_kit_core::messages::{Content, Message, Provenance, ProvenanceKind, Role};

    let directory = private_directory();
    let path = directory
        .path()
        .canonicalize()
        .unwrap()
        .join("sessions.sqlite");
    let store = conversation_store(&path);
    let session = support::session();
    store.create(create(session.as_str(), "a")).await.unwrap();
    let input = submission("input", "message");
    store.submit(session.clone(), input.clone()).await.unwrap();
    let claimed = support::claim(&store, "claim", vec![input.id.clone()]).await;
    let message = |id: &str| {
        HistoryRecord::Message(Message {
            id: MessageId::new(id).unwrap(),
            role: Role::Assistant,
            phase: None,
            content: vec![Content::Text(id.into())],
            provenance: Provenance {
                source: "fixture".into(),
                kind: ProvenanceKind::Generated,
                fingerprint: None,
            },
        })
    };
    support::commit(
        &claimed,
        "publish",
        vec![JournalAction::AppendHistory(vec![message("progress")])],
    )
    .await;
    let mut reader = CatalogReader::open(&path, false).unwrap().unwrap();
    let before = reader.observe("a", &session, Some(&input.id)).unwrap();
    let mut read = |group, settle| {
        reader.observe_with_replay(
            group,
            &session,
            Some(&input.id),
            None,
            |state| state.history().records().to_vec(),
            |_| 1,
            |_| Ok(0),
            Vec::new(),
            |inputs, observation, state, source| {
                let head = observation.latest.as_ref().unwrap();
                assert_eq!(head.position, state.position());
                assert_eq!(&head.binding, state.binding());
                if settle {
                    // Finish on the independent writer before reading the
                    // rest of this page. No scheduling delay is assumed.
                    tokio::task::block_in_place(|| {
                        tokio::runtime::Handle::current().block_on(support::commit(
                            &claimed,
                            "finish",
                            vec![
                                JournalAction::AppendHistory(vec![message("answer")]),
                                JournalAction::Settle(TurnOutcome {
                                    status: OutcomeStatus::Succeeded,
                                    account: None,
                                    evidence: vec![],
                                }),
                            ],
                        ))
                    });
                }
                inputs.extend(source.submissions()?);
                Ok(())
            },
        )
    };
    assert_eq!(
        read("b", true).err().unwrap().code,
        "session_catalog_scope_mismatch"
    );
    let (running, page, inputs) = read("a", true).unwrap();
    assert_eq!(running, before);
    assert_eq!(
        running.latest.unwrap().disposition,
        TurnDisposition::Running
    );
    assert_eq!(
        running.input.unwrap().disposition,
        InputDisposition::Claimed {
            turn: support::turn()
        }
    );
    assert_eq!(page.turns[0].status, None);
    assert_eq!(page.records.len(), 1);
    assert_eq!(page.records[0].record, message("progress"));
    assert_eq!(inputs, std::slice::from_ref(&input));

    let (settled, page, inputs) = read("a", false).unwrap();
    assert_eq!(
        settled.latest.unwrap().disposition,
        TurnDisposition::Settled
    );
    assert_eq!(
        settled.input.unwrap().disposition,
        InputDisposition::Completed {
            turn: support::turn()
        }
    );
    assert_eq!(page.turns[0].status, Some(OutcomeStatus::Succeeded));
    assert_eq!(page.records.len(), 2);
    assert_eq!(page.records[1].record, message("answer"));
    assert_eq!(inputs, [input]);
}

#[tokio::test]
async fn bucket_pages_preserve_scope_order_and_active_only_read_updates() {
    use agent_kit_store_sqlite::catalog::{
        ConversationAnchor,
        ConversationOrder::{Created, Recent},
        ReadStateUpdate,
    };

    let directory = private_directory();
    let path = directory
        .path()
        .canonicalize()
        .unwrap()
        .join("sessions.sqlite");
    assert!(CatalogReader::open(&path, false).unwrap().is_none());
    assert!(!path.exists());
    let store = conversation_store(&path);
    for (name, group, bucket) in [
        ("older", "a", 1),
        ("active", "a", 0),
        ("foreign", "b", 1),
        ("private", "private", 1),
        ("newer", "a", 1),
    ] {
        let created = store.create(create(name, group)).await.unwrap();
        let mut entry = store.catalog_entry(created.session).await.unwrap();
        entry.bucket = bucket;
        entry.label = Some(format!("{name} label"));
        store.replace_catalog_entry(entry).await.unwrap();
    }
    let older = SessionId::new("older").unwrap();
    let newer = SessionId::new("newer").unwrap();
    store
        .submit(older.clone(), submission("known", "message"))
        .await
        .unwrap();
    let check = |reader: &mut CatalogReader| {
        for (order, first, second) in [(Created, &newer, &older), (Recent, &older, &newer)] {
            let page = reader.list_bucket("a", 1, order, None, 1).unwrap();
            assert_eq!(page.entries.len(), 1);
            assert_eq!(&page.entries[0].record.entry.session, first);
            let anchor = page.next_after.unwrap();
            let tail = reader.list_bucket("a", 1, order, Some(&anchor), 1).unwrap();
            assert_eq!(tail.entries.len(), 1);
            assert_eq!(&tail.entries[0].record.entry.session, second);
            assert!(tail.next_after.is_none());
        }
        let active = reader.list("a", Created, None, false, 32).unwrap();
        assert_eq!(active.entries.len(), 1);
        assert_eq!(active.entries[0].record.entry.session.as_str(), "active");
        let record = reader.observe("a", &older, Some(&change("known"))).unwrap();
        assert_eq!(record.record.entry.bucket, 1);
        assert_eq!(record.record.entry.label.as_deref(), Some("older label"));
        assert!(record.record.last_message_ms.is_some());
        assert_eq!(
            record.input,
            Some(ObservedInput {
                position: 0,
                disposition: InputDisposition::Queued
            })
        );
        assert!(record.latest.is_none());
        assert!(
            reader
                .observe("a", &newer, Some(&change("known")))
                .unwrap()
                .input
                .is_none()
        );
        for (group, id) in [
            ("b", "older"),
            ("a", "foreign"),
            ("a", "private"),
            ("a", "missing"),
        ] {
            let err = reader
                .observe(group, &SessionId::new(id).unwrap(), Some(&change("known")))
                .unwrap_err();
            assert_eq!(err.kind, ErrorKind::InvalidInput);
            assert_eq!(err.code, "session_catalog_scope_mismatch");
        }
    };
    let mut reader = CatalogReader::open(&path, false).unwrap().unwrap();
    check(&mut reader);
    let invalid = ConversationAnchor {
        value: -2,
        session: older.clone(),
    };
    for (anchor, limit) in [(None, 0), (None, 33), (Some(&invalid), 1)] {
        assert_eq!(
            reader
                .list_bucket("a", 1, Recent, anchor, limit)
                .err()
                .unwrap()
                .code,
            "invalid_conversation_page"
        );
    }
    // Explicit bucket discovery does not widen the active-only mutation.
    let mut writer = CatalogReader::open(&path, true).unwrap().unwrap();
    assert_eq!(
        writer
            .update_read_state("a", &older, &ReadStateUpdate::MarkUnread, || Ok(()))
            .unwrap_err()
            .code,
        "session_catalog_scope_mismatch"
    );
    drop(writer);
    drop(reader);
    drop(store);
    // Unavailable execution envelopes must not prevent a metadata read.
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch(
        "UPDATE sessions SET configuration=X'00',driver_state=X'00' WHERE id='older';
         UPDATE submissions SET payload=X'00' WHERE session='older';",
    )
    .unwrap();
    drop(db);
    check(&mut CatalogReader::open(&path, false).unwrap().unwrap());
}

#[tokio::test]
async fn request_identity_is_scoped_to_the_logical_turn_and_independent_of_request_content() {
    use agent_kit_core::turn::{ResponseContract, WaitRecord};
    use agent_kit_store_sqlite::catalog_reader::ObservedTurn;

    async fn observe(name: &str, turn: &str, body: &str) -> ObservedTurn {
        let directory = private_directory();
        let path = directory
            .path()
            .canonicalize()
            .unwrap()
            .join("sessions.sqlite");
        let store = conversation_store(&path);
        let created = store.create(create(name, "a")).await.unwrap();
        let input = submission("input", "message");
        let request = ClaimRequest {
            id: change("start"),
            session: created.session.clone(),
            expected_revision: created.revision,
            selection: TurnSelection::New {
                turn: TurnId::new(turn).unwrap(),
                inputs: vec![input.id.clone()],
            },
        };
        let ClaimOutcome::Acquired(owner) = store
            .submit_and_claim_preserving_driver_state(request, input)
            .await
            .unwrap()
        else {
            panic!("expected turn lease")
        };
        let wait = WaitRecord {
            id: agent_kit_core::WaitId::new("same-request").unwrap(),
            request: payload(body),
            response: ResponseContract {
                schema: payload("answer").schema().clone(),
                version: 1,
            },
            answer: None,
            withdrawn: false,
        };
        support::commit(&owner, "ask", vec![JournalAction::OpenWait(wait)]).await;
        let mut reader = CatalogReader::open(&path, false).unwrap().unwrap();
        reader
            .observe("a", &created.session, None)
            .unwrap()
            .latest
            .unwrap()
    }

    let original = observe("first", "turn", "private text").await;
    assert_eq!(
        original,
        observe("first", "turn", "different private text").await
    );
    for other in [
        observe("second", "turn", "private text").await,
        observe("first", "later", "private text").await,
    ] {
        assert_ne!(
            original.pending_request_fingerprint,
            other.pending_request_fingerprint
        );
    }
}

#[tokio::test]
async fn pending_requests_change_identity_only_when_the_unanswered_set_changes() {
    let directory = private_directory();
    let path = directory
        .path()
        .canonicalize()
        .unwrap()
        .join("sessions.sqlite");
    let store = conversation_store(&path);
    let session = support::session();
    store.create(create(session.as_str(), "a")).await.unwrap();
    let input = store
        .submit(session.clone(), submission("input", "message"))
        .await
        .unwrap();
    let owner = support::claim(&store, "claim", vec![input.input]).await;
    let mut reader = CatalogReader::open(&path, false).unwrap().unwrap();
    let read =
        |reader: &mut CatalogReader| reader.observe("a", &session, None).unwrap().latest.unwrap();
    assert!(read(&mut reader).pending_request_fingerprint.is_none());

    let first = support::open_wait(&owner, "private-first").await;
    let first_head = read(&mut reader);
    let first_key = first_head.pending_request_fingerprint.unwrap();
    let exposed = format!("{first_head:?}");
    assert!(!exposed.contains(first.as_str()));

    // Two requests can have the same schema and body and no transcript record.
    let second = support::open_wait(&owner, "private-second").await;
    let both = read(&mut reader);
    assert_eq!(
        both.pending_request_schemas,
        first_head.pending_request_schemas
    );
    assert_ne!(both.pending_request_fingerprint.unwrap(), first_key);
    support::commit(
        &owner,
        "withdraw",
        vec![JournalAction::WithdrawWait(second)],
    )
    .await;
    let again = read(&mut reader);
    assert_ne!(again.position, first_head.position);
    assert_eq!(again.pending_request_fingerprint, Some(first_key));

    support::answer(&owner, &first).await;
    assert!(read(&mut reader).pending_request_fingerprint.is_none());
    support::open_wait(&owner, "private-next").await;
    let next = read(&mut reader);
    assert_eq!(
        next.pending_request_schemas,
        first_head.pending_request_schemas
    );
    assert_ne!(next.pending_request_fingerprint.unwrap(), first_key);
    support::commit(&owner, "park", vec![JournalAction::Suspend]).await;
    drop(owner);
    let parked = read(&mut reader);
    assert_eq!(parked.disposition, TurnDisposition::Suspended);
    assert_ne!(next.position, parked.position);
    assert_eq!(
        next.pending_request_fingerprint,
        parked.pending_request_fingerprint
    );
    drop(store);
    let mut cold = CatalogReader::open(&path, false).unwrap().unwrap();
    assert_eq!(read(&mut cold), parked);
}

#[tokio::test]
async fn observation_tracks_ownership_and_settlement_without_reading_the_reply() {
    use agent_kit_core::MessageId;
    use agent_kit_core::history::HistoryRecord;
    use agent_kit_core::messages::{Content, Message, Provenance, ProvenanceKind, Role};
    use agent_kit_store_sqlite::catalog_reader::LEASE_PREFIX;
    use agent_kit_store_sqlite::history::{HistoryRevision, HistorySelection};

    let directory = private_directory();
    let path = directory
        .path()
        .canonicalize()
        .unwrap()
        .join("sessions.sqlite");
    let store = conversation_store(&path);
    let session = support::session();
    store.create(create(session.as_str(), "a")).await.unwrap();
    let original = submission("original", "message");
    let input = submission("replacement", "message");
    store
        .submit(session.clone(), original.clone())
        .await
        .unwrap();
    let mut reader = CatalogReader::open(&path, false).unwrap().unwrap();
    let read = |reader: &mut CatalogReader| reader.observe("a", &session, Some(&input.id)).unwrap();
    let initial = read(&mut reader);
    assert_eq!(initial.view, SessionRevision(0));
    assert!(initial.input.is_none());
    store
        .control(ControlRequest {
            id: change("replace"),
            session: session.clone(),
            expected_revision: initial.session_revision,
            action: SessionControl::ReplaceQueued {
                input: original.id.clone(),
                replacement: input.clone(),
            },
        })
        .await
        .unwrap();
    let owner = support::claim(&store, "claim", vec![input.id.clone()]).await;
    let wait = support::open_wait(&owner, "pending").await;
    let running = read(&mut reader);
    let head = running.latest.unwrap();
    let pending = head.pending_request_fingerprint.unwrap();
    let state = owner.lease.journal().load().await.unwrap();
    assert_eq!(&head.binding, state.binding());
    assert_eq!(head.position, state.position());
    assert_eq!(&head.controls, state.controls());
    assert_eq!(head.disposition, TurnDisposition::Running);
    assert_eq!(
        running.record.current_turn_disposition,
        Some(head.disposition)
    );
    assert_eq!(
        head.pending_request_schemas,
        [payload("scope").schema().clone()].into()
    );
    assert!(head.outcome.is_none());
    assert_eq!(
        running.input,
        Some(ObservedInput {
            position: 1,
            disposition: InputDisposition::Claimed {
                turn: support::turn()
            }
        })
    );
    // A stale lease file alone cannot prove the turn still has an owner.
    let path_of_lease = std::fs::read_dir(directory.path())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(LEASE_PREFIX)
        })
        .unwrap();
    drop(owner);
    std::fs::File::create(path_of_lease).unwrap();
    let interrupted = read(&mut reader).latest.unwrap();
    assert_eq!(interrupted.pending_request_fingerprint, Some(pending));
    assert_eq!(interrupted.disposition, TurnDisposition::Interrupted);
    let ClaimOutcome::Acquired(owner) = store
        .recover(RecoveryRequest {
            id: change("recover"),
            session: session.clone(),
            turn: support::turn(),
            expected_epoch: head.binding.epoch,
        })
        .await
        .unwrap()
    else {
        panic!("expected recovered lease")
    };
    assert_eq!(
        read(&mut reader)
            .latest
            .unwrap()
            .pending_request_fingerprint,
        Some(pending)
    );
    support::answer(&owner, &wait).await;
    let reply = HistoryRecord::Message(Message {
        id: MessageId::new("reply").unwrap(),
        role: Role::Assistant,
        phase: None,
        content: vec![Content::Text("reply".into())],
        provenance: Provenance {
            source: "fixture".into(),
            kind: ProvenanceKind::Generated,
            fingerprint: None,
        },
    });
    support::commit(
        &owner,
        "finish",
        vec![
            JournalAction::AppendHistory(vec![reply]),
            JournalAction::Settle(TurnOutcome {
                status: OutcomeStatus::Succeeded,
                account: Some(payload("private account")),
                evidence: vec![],
            }),
        ],
    )
    .await;
    drop(owner);
    let before = store.inspect(session.clone()).await.unwrap();
    let settled = read(&mut reader);
    assert_eq!(settled.session_revision, before.revision);
    assert_eq!(
        settled.record,
        store.catalog_record(session.clone()).await.unwrap()
    );
    assert!(settled.record.read_state.unread);
    let latest = settled.latest.as_ref().unwrap();
    assert_eq!(latest.disposition, TurnDisposition::Settled);
    assert_eq!(latest.outcome, Some(OutcomeStatus::Succeeded));
    assert_eq!(latest.binding.epoch, head.binding.epoch + 1);
    assert!(latest.pending_request_schemas.is_empty());
    assert!(latest.pending_request_fingerprint.is_none());
    assert_eq!(
        settled.input.as_ref().unwrap().disposition,
        InputDisposition::Completed {
            turn: support::turn()
        }
    );
    let written = before.latest.as_ref().unwrap();
    assert_eq!(latest.position, written.position);
    assert_eq!(
        written.outcome.as_ref().unwrap().account,
        Some(payload("private account"))
    );
    let replaced = reader.observe("a", &session, Some(&original.id)).unwrap();
    assert_eq!(replaced.latest, settled.latest);
    assert_eq!(
        replaced.input.unwrap().disposition,
        InputDisposition::Superseded {
            replacement: input.id.clone()
        }
    );
    assert_eq!(store.inspect(session.clone()).await.unwrap(), before);
    drop(store);
    let mut cold = CatalogReader::open(&path, false).unwrap().unwrap();
    assert_eq!(read(&mut cold), settled);

    // Reopening a writer with observers present needs no ownership handoff.
    let store = conversation_store(&path);
    let next = TurnId::new("next").unwrap();
    let removal = submission("later", "message");
    let ClaimOutcome::Acquired(owner) = store
        .submit_and_claim_preserving_driver_state(
            ClaimRequest {
                id: change("claim-next"),
                session: session.clone(),
                expected_revision: settled.session_revision,
                selection: TurnSelection::New {
                    turn: next.clone(),
                    inputs: vec![removal.id.clone()],
                },
            },
            removal.clone(),
        )
        .await
        .unwrap()
    else {
        panic!("expected next lease")
    };
    support::commit(
        &owner,
        "finish-next",
        vec![JournalAction::Settle(TurnOutcome {
            status: OutcomeStatus::Failed,
            account: None,
            evidence: vec![],
        })],
    )
    .await;
    drop(owner);
    // Looking up an older input cannot select its turn over a newer one.
    let later = read(&mut cold);
    assert_eq!(later.input, settled.input);
    assert_eq!(later.latest.as_ref().unwrap().binding.turn, next);
    assert_eq!(later.latest.unwrap().outcome, Some(OutcomeStatus::Failed));
    let project = |state: &agent_kit_core::turn::TurnState| state.history().records().to_vec();
    let history = store
        .retained_history_with(session.clone(), HistorySelection::Current, project)
        .await
        .unwrap();
    let revised = store
        .revise_history_before_turn(
            HistoryRevision {
                session: session.clone(),
                request: change("revise"),
                expected_revision: history.session_revision,
                expected_history: history.basis,
                intent: Fingerprint::of(&next).unwrap(),
                replacement: submission("edited", "message"),
            },
            next.clone(),
            project,
        )
        .await
        .unwrap();
    // The retained prefix still has a visible reply, but neither it nor the
    // edited-away turn is a fresh completion in the replacement view.
    assert_eq!(
        store.latest_history_turn(session.clone()).await.unwrap(),
        Some(support::turn())
    );
    let removed = reader.observe("a", &session, Some(&removal.id)).unwrap();
    assert!(removed.latest.is_none());
    assert_eq!(
        removed.input.unwrap().disposition,
        InputDisposition::Completed { turn: next }
    );
    store
        .control(ControlRequest {
            id: change("hold"),
            session: session.clone(),
            expected_revision: removed.session_revision,
            action: SessionControl::PauseAdmission,
        })
        .await
        .unwrap();
    let after = read(&mut cold);
    assert_eq!(after.view, revised.view);
    assert!(after.admission_paused);
    assert_ne!(after.session_revision, after.view);
    assert_ne!(after.view, settled.view);
    assert_eq!(after.input, settled.input);
    assert!(after.latest.is_none());
    assert!(
        reader
            .observe("a", &session, Some(&change("edited")))
            .unwrap()
            .latest
            .is_none()
    );
    assert_eq!(store.inspect(session).await.unwrap().queued.len(), 1);
}

#[tokio::test]
async fn catalog_wakes_on_public_activity_and_skips_private_turns_and_checkpoints() {
    use agent_kit_core::turn::{ResponseContract, WaitRecord};
    use agent_kit_core::{SchemaId, WaitId};
    use agent_kit_store_sqlite::catalog_reader::{CHANGE_FILE, LEASE_PREFIX};
    use std::time::{Duration, UNIX_EPOCH};

    let directory = private_directory();
    let store = conversation_store(&directory.path().join("sessions.sqlite"));
    let marker = std::fs::OpenOptions::new()
        .write(true)
        .open(directory.path().join(CHANGE_FILE))
        .unwrap();
    let baseline = UNIX_EPOCH + Duration::from_secs(1_600_000_000);
    let reset = || marker.set_modified(baseline).unwrap();
    let changed = || marker.metadata().unwrap().modified().unwrap() != baseline;
    let lease_count = || {
        std::fs::read_dir(directory.path())
            .unwrap()
            .filter(|entry| {
                entry
                    .as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(LEASE_PREFIX)
            })
            .count()
    };

    for (name, public) in [("private", false), ("a", true)] {
        reset();
        let session = create(name, name);
        let id = session.id.clone();
        store.create(session).await.unwrap();
        assert_eq!(changed(), public);
        reset();
        store
            .submit(id.clone(), submission("input", "message"))
            .await
            .unwrap();
        assert_eq!(changed(), public);
        reset();
        let request = ClaimRequest {
            id: change("claim"),
            session: id.clone(),
            expected_revision: store.inspect(id).await.unwrap().revision,
            selection: TurnSelection::New {
                turn: support::turn(),
                inputs: vec![change("input")],
            },
        };
        let ClaimOutcome::Acquired(claim) = store.claim(request).await.unwrap() else {
            panic!("expected a new owner")
        };
        assert_eq!(changed(), public);
        assert_eq!(lease_count(), usize::from(public));
        reset();
        support::commit(
            &claim,
            "checkpoint",
            vec![JournalAction::SetCheckpoint(payload("progress"))],
        )
        .await;
        assert!(!changed());
        let wait = WaitId::new("question").unwrap();
        support::commit(
            &claim,
            "question",
            vec![JournalAction::OpenWait(WaitRecord {
                id: wait.clone(),
                request: payload("choose"),
                response: ResponseContract {
                    schema: SchemaId::new("test.text").unwrap(),
                    version: 1,
                },
                answer: None,
                withdrawn: false,
            })],
        )
        .await;
        assert_eq!(changed(), public);
        reset();
        support::commit(&claim, "withdraw", vec![JournalAction::WithdrawWait(wait)]).await;
        assert_eq!(changed(), public);
        reset();
        support::commit(
            &claim,
            "settle",
            vec![JournalAction::Settle(TurnOutcome {
                status: OutcomeStatus::Succeeded,
                account: None,
                evidence: vec![],
            })],
        )
        .await;
        assert_eq!(changed(), public);
    }
}

#[tokio::test]
async fn conversation_pages_seek_past_a_moved_anchor_and_date_only_new_messages() {
    use agent_kit_core::MessageId;
    use agent_kit_core::history::HistoryRecord;
    use agent_kit_core::messages::{Content, Message, Provenance, ProvenanceKind, Role};
    use agent_kit_store_sqlite::catalog::ConversationOrder::Recent;

    let directory = private_directory();
    let filename = directory.path().join("sessions.sqlite");
    let open = || conversation_store(&filename);
    let store = open();
    let a = create("first", "a").id;
    let b = create("second", "b").id;
    for (id, group) in [
        ("first", "a"),
        ("second", "b"),
        ("empty", "a"),
        ("private", "private"),
    ] {
        store.create(create(id, group)).await.unwrap();
    }
    let message = submission("input", "message");
    for id in [a.clone(), b.clone(), SessionId::new("private").unwrap()] {
        store.submit(id, message.clone()).await.unwrap();
    }
    // Pin an old timestamp tie in the closed fixture instead of sleeping to
    // arrange clock ticks. All observations and subsequent writes use the store.
    drop(store);
    let db = rusqlite::Connection::open(&filename).unwrap();
    assert_eq!(
        db.execute(
            "UPDATE sessions SET last_message_ms=7 WHERE last_message_ms IS NOT NULL",
            []
        )
        .unwrap(),
        2
    );
    drop(db);
    let store = open();
    let first = store
        .list_conversations(None, 0, Recent, None, 1)
        .await
        .unwrap();
    assert_eq!(first.entries[0].record.entry.session, a);
    let after = first.next_after.unwrap();
    let claim_request = ClaimRequest {
        id: change("claim"),
        session: b.clone(),
        expected_revision: store.inspect(b.clone()).await.unwrap().revision,
        selection: TurnSelection::New {
            turn: TurnId::new("turn").unwrap(),
            inputs: vec![message.id.clone()],
        },
    };
    let ClaimOutcome::Acquired(claim) = store.claim(claim_request).await.unwrap() else {
        panic!("expected lease")
    };
    let mut renamed = store.catalog_entry(a.clone()).await.unwrap();
    renamed.label = Some("renamed".into());
    store.replace_catalog_entry(renamed).await.unwrap();
    store.submit(a.clone(), message).await.unwrap(); // accepted retry
    store
        .submit(a.clone(), submission("internal", "internal"))
        .await
        .unwrap();
    let before = store
        .list_conversations(None, 0, Recent, None, 32)
        .await
        .unwrap()
        .entries;
    assert_eq!(
        before
            .iter()
            .map(|r| r.record.last_message_ms)
            .collect::<Vec<_>>(),
        [Some(7), Some(7), None]
    );
    assert_eq!(
        before[1].record.current_turn_disposition,
        Some(TurnDisposition::Running)
    );
    store
        .submit(a.clone(), submission("later", "message"))
        .await
        .unwrap();
    let tail = store
        .list_conversations(None, 0, Recent, Some(after), 1)
        .await
        .unwrap();
    assert_eq!(tail.entries[0].record.entry.session, b);

    let reply = HistoryRecord::Message(Message {
        id: MessageId::new("reply").unwrap(),
        role: Role::Assistant,
        phase: None,
        content: vec![Content::Text("reply".into())],
        provenance: Provenance {
            source: "fixture".into(),
            kind: ProvenanceKind::Generated,
            fingerprint: None,
        },
    });
    support::commit(
        &claim,
        "publish",
        vec![JournalAction::AppendHistory(vec![reply])],
    )
    .await;
    let page = store
        .list_conversations(Some("b".into()), 0, Recent, None, 32)
        .await
        .unwrap();
    assert_eq!(page.entries.len(), 1);
    assert_eq!(page.entries[0].group, "b");
    assert_eq!(page.entries[0].record.entry.session, b);
    assert!(page.entries[0].record.last_message_ms.unwrap() > 7);
    // Publishing an intermediate message has not yet committed a final answer.
    assert!(!page.entries[0].record.read_state.unread);
    support::commit(
        &claim,
        "settle",
        vec![JournalAction::Settle(TurnOutcome {
            status: OutcomeStatus::Succeeded,
            account: None,
            evidence: vec![],
        })],
    )
    .await;
    let settled = store.catalog_record(b.clone()).await.unwrap();
    assert!(settled.read_state.unread);
    assert_eq!(settled.read_state.reply_id.as_deref(), Some("reply"));
    use agent_kit_store_sqlite::catalog::ReadStateUpdate;
    let acknowledge = ReadStateUpdate::Acknowledge {
        revision: settled.read_state.revision,
        reply_id: Some(MessageId::new("reply").unwrap()),
    };
    let seen = store
        .update_read_state("b".into(), 0, b.clone(), acknowledge.clone())
        .await
        .unwrap();
    assert!(!seen.unread);
    let marked = store
        .update_read_state("b".into(), 0, b.clone(), ReadStateUpdate::MarkUnread)
        .await
        .unwrap();
    assert!(marked.unread);
    assert_eq!(
        store
            .update_read_state("b".into(), 0, b.clone(), acknowledge)
            .await
            .unwrap(),
        marked
    );
    assert!(
        store
            .update_read_state("a".into(), 0, b.clone(), ReadStateUpdate::MarkUnread)
            .await
            .is_err()
    );
    drop(claim);
    drop(store);
    let reopened = open().catalog_record(b).await.unwrap();
    assert_eq!(reopened.read_state, marked);
    assert_eq!(reopened.last_message_ms, settled.last_message_ms);
}

fn project(config: &Envelope) -> Option<Fingerprint> {
    match config.bytes() {
        b"a" | b"b" => Fingerprint::of(&config.bytes()).ok(),
        _ => None,
    }
}

fn create(id: &str, scope: &str) -> CreateSession {
    CreateSession {
        id: SessionId::new(id).unwrap(),
        request: change("create"),
        configuration: payload(scope),
    }
}

fn ids(page: &CatalogPage) -> Vec<SessionId> {
    page.entries
        .iter()
        .map(|entry| entry.session.clone())
        .collect()
}

#[tokio::test]
async fn catalog_paging_keeps_scope_and_creation_order() {
    let directory = private_directory();
    let filename = directory.path().join("sessions.sqlite");
    let store = SqliteStore::open_cataloged(&filename, project).unwrap();
    for n in 0..34 {
        store
            .create(create(&format!("a-{n:02}"), "a"))
            .await
            .unwrap();
        store
            .create(create(&format!("b-{n:02}"), "b"))
            .await
            .unwrap();
    }
    // A configuration the owner does not recognize is in no scope.
    store
        .create(create("unprojected", "unknown"))
        .await
        .unwrap();
    let scope_a = project(&payload("a")).unwrap();
    let scope_b = project(&payload("b")).unwrap();
    let page = store.list_catalog(scope_a, 0, None).await.unwrap();
    let expected: Vec<_> = (2..34)
        .rev()
        .map(|n| SessionId::new(format!("a-{n:02}")).unwrap())
        .collect();
    assert_eq!(ids(&page), expected);
    assert_eq!(page.next_after, expected.last().cloned());
    let records = store.list_catalog_records(scope_a, 0, None).await.unwrap();
    assert_eq!(records.next_after, page.next_after);
    assert_eq!(
        records
            .entries
            .iter()
            .map(|record| record.entry.clone())
            .collect::<Vec<_>>(),
        page.entries
    );
    assert!(
        records
            .entries
            .iter()
            .all(|record| record.latest_turn_activity_ms.is_none())
    );
    let error = match store
        .list_catalog(scope_b, 0, page.next_after.clone())
        .await
    {
        Err(error) => error,
        Ok(_) => panic!("foreign cursor must be rejected"),
    };
    assert_eq!(error.kind, ErrorKind::InvalidInput);
    assert_eq!(error.code, "invalid_session_cursor");
    let error = store
        .list_catalog_records(scope_b, 0, page.next_after.clone())
        .await
        .err()
        .unwrap();
    assert_eq!(error.code, "invalid_session_cursor");
    let newest = create("a-new", "a");
    let new_id = newest.id.clone();
    let accepted = store.create(newest.clone()).await.unwrap();
    assert_eq!(store.create(newest).await.unwrap(), accepted);
    assert_eq!(
        store.list_catalog(scope_a, 0, None).await.unwrap().entries[0].session,
        new_id
    );
    drop(store);
    let reopened = SqliteStore::open_cataloged(&filename, project).unwrap();
    let tail = reopened
        .list_catalog(scope_a, 0, page.next_after.clone())
        .await
        .unwrap();
    assert_eq!(
        ids(&tail),
        [
            SessionId::new("a-01").unwrap(),
            SessionId::new("a-00").unwrap()
        ]
    );
    assert!(tail.next_after.is_none());
    let records = reopened
        .list_catalog_records(scope_a, 0, page.next_after)
        .await
        .unwrap();
    assert!(records.next_after.is_none());
    assert_eq!(
        records
            .entries
            .into_iter()
            .map(|record| record.entry)
            .collect::<Vec<_>>(),
        tail.entries
    );
    assert!(
        reopened
            .list_catalog(Fingerprint::of(&"empty-scope").unwrap(), 0, None)
            .await
            .unwrap()
            .entries
            .is_empty()
    );
    let view = reopened.inspect(new_id).await.unwrap();
    assert!(view.current.is_none() && view.latest.is_none());
}

#[tokio::test]
async fn catalog_organization_fences_edits() {
    let directory = private_directory();
    let filename = directory.path().join("sessions.sqlite");
    let store = SqliteStore::open_cataloged(&filename, project).unwrap();
    let scope = project(&payload("a")).unwrap();
    let chat = create("chat", "a");
    let id = chat.id.clone();
    store.create(chat).await.unwrap();
    let before = store.inspect(id.clone()).await.unwrap();
    let mut draft = store.catalog_entry(id.clone()).await.unwrap();
    assert_eq!(draft.revision, 0);
    assert_eq!(draft.label, None);
    assert_eq!(draft.bucket, 0);
    draft.label = Some("Draft".to_owned());
    draft.bucket = 1;
    let archived = store.replace_catalog_entry(draft.clone()).await.unwrap();
    assert_eq!(archived.revision, 1);
    assert_eq!(
        store.replace_catalog_entry(draft.clone()).await.unwrap(),
        archived
    );
    draft.label = Some("A stale rename".to_owned());
    // A stale revision is a conflict to reload and retry, as for deletion.
    let stale = store.replace_catalog_entry(draft).await.unwrap_err();
    assert_eq!(stale.code, "session_catalog_revision_changed");
    assert_eq!(stale.kind, ErrorKind::Conflict);
    assert!(
        store
            .list_catalog(scope, 0, None)
            .await
            .unwrap()
            .entries
            .is_empty()
    );
    assert_eq!(
        store.list_catalog(scope, 1, None).await.unwrap().entries,
        std::slice::from_ref(&archived)
    );
    assert_eq!(store.inspect(id.clone()).await.unwrap(), before);
    assert_eq!(
        store
            .catalog_record(id.clone())
            .await
            .unwrap()
            .latest_turn_activity_ms,
        None
    );
    drop(store);

    let reopened = SqliteStore::open_cataloged(&filename, project).unwrap();
    assert_eq!(reopened.catalog_entry(id).await.unwrap(), archived);
}

#[tokio::test]
async fn the_first_input_and_its_label_commit_and_replay_together() {
    let directory = private_directory();
    let filename = directory.path().join("sessions.sqlite");
    let store = SqliteStore::open_cataloged(&filename, project).unwrap();
    let chat = create("first-label", "a");
    let id = chat.id.clone();
    store.create(chat).await.unwrap();
    let first = submission("first", "request");
    let rejected = store
        .submit_with_initial_label(
            id.clone(),
            first.clone(),
            None,
            Some(InitialLabel::Display("x".repeat(257))),
        )
        .await
        .unwrap_err();
    assert_eq!(rejected.code, "session_catalog_label_too_large");
    assert!(store.inspect(id.clone()).await.unwrap().queued.is_empty());
    assert!(
        store
            .catalog_entry(id.clone())
            .await
            .unwrap()
            .label
            .is_none()
    );

    let (receipt, basis) = store
        .submit_with_initial_label(
            id.clone(),
            first.clone(),
            None,
            Some(InitialLabel::Display("Excerpt".into())),
        )
        .await
        .unwrap();
    assert_eq!(receipt.position, 0);
    let provisional = store.catalog_entry(id.clone()).await.unwrap();
    assert_eq!(basis, Some(provisional.revision));
    assert_eq!(provisional.label.as_deref(), Some("Excerpt"));
    // Legacy submitters accepted inputs without a catalog suggestion receipt.
    let legacy = create("legacy", "a");
    let legacy_id = legacy.id.clone();
    store.create(legacy).await.unwrap();
    store
        .submit(legacy_id.clone(), submission("old", "existing input"))
        .await
        .unwrap();
    drop(store);

    let store = SqliteStore::open_cataloged(&filename, project).unwrap();
    let retry = store
        .submit_with_initial_label(
            id.clone(),
            first,
            None,
            Some(InitialLabel::Display("Retry".into())),
        )
        .await
        .unwrap();
    assert_eq!(retry, (receipt, None));
    let (later, basis) = store
        .submit_with_initial_label(
            id.clone(),
            submission("later", "second request"),
            None,
            Some(InitialLabel::Display("Later".into())),
        )
        .await
        .unwrap();
    assert_eq!(later.position, 1);
    assert!(basis.is_none());
    assert_eq!(store.catalog_entry(id).await.unwrap(), provisional);
    let (_, late) = store
        .submit_with_initial_label(
            legacy_id.clone(),
            submission("new", "new input"),
            None,
            Some(InitialLabel::Display("Too late".into())),
        )
        .await
        .unwrap();
    assert!(late.is_none());
    assert!(
        store
            .catalog_entry(legacy_id)
            .await
            .unwrap()
            .label
            .is_none()
    );
}

#[tokio::test]
async fn confirming_or_clearing_a_provisional_label_revokes_the_generation_revision() {
    let store = SqliteStore::open_in_memory().unwrap();
    for (name, initial, explicit) in [
        (
            "confirm",
            InitialLabel::Display("Excerpt".into()),
            Some("Excerpt".into()),
        ),
        ("clear", InitialLabel::Display("Excerpt".into()), None),
        ("keep-untitled", InitialLabel::AwaitSuggestion, None),
    ] {
        let chat = create(name, "a");
        let id = chat.id.clone();
        store.create(chat).await.unwrap();
        let (_, basis) = store
            .submit_with_initial_label(
                id.clone(),
                submission("first", "request"),
                None,
                Some(initial),
            )
            .await
            .unwrap();
        let mut manual = store.catalog_entry(id.clone()).await.unwrap();
        manual.label = explicit;
        let confirmed = store.replace_catalog_entry(manual.clone()).await.unwrap();
        assert!(confirmed.revision > basis.unwrap());
        assert_eq!(
            store.replace_catalog_entry(manual).await.unwrap(),
            confirmed
        );
        store
            .finish_label_suggestion(id.clone(), basis.unwrap(), "Generated".into())
            .await
            .unwrap();
        assert_eq!(store.catalog_entry(id).await.unwrap(), confirmed);
    }
}

#[tokio::test]
async fn a_rename_can_cross_only_the_automatic_catalog_revisions() {
    let directory = private_directory();
    let filename = directory.path().join("sessions.sqlite");
    let store = SqliteStore::open_cataloged(&filename, project).unwrap();
    let chat = create("no-hint", "a");
    let id = chat.id.clone();
    store.create(chat).await.unwrap();
    let (_, basis) = store
        .submit_with_initial_label(
            id.clone(),
            submission("first", "request"),
            None,
            Some(InitialLabel::AwaitSuggestion),
        )
        .await
        .unwrap();
    let before = store.catalog_entry(id.clone()).await.unwrap();
    store
        .finish_label_suggestion(id.clone(), basis.unwrap(), "Generated".into())
        .await
        .unwrap();
    drop(store);
    let store = SqliteStore::open_cataloged(&filename, project).unwrap();
    let generated = store.catalog_entry(id.clone()).await.unwrap();
    assert_eq!(generated.label.as_deref(), Some("Generated"));
    let mut stale_move = before.clone();
    stale_move.bucket = 1;
    assert_eq!(
        store
            .replace_catalog_entry(stale_move)
            .await
            .unwrap_err()
            .code,
        "session_catalog_revision_changed"
    );
    let cleared = store.replace_catalog_entry(before).await.unwrap();
    assert!(cleared.revision > generated.revision && cleared.label.is_none());
    let mut stale_rename = generated;
    stale_rename.label = Some("Competing human rename".into());
    assert_eq!(
        store
            .replace_catalog_entry(stale_rename)
            .await
            .unwrap_err()
            .code,
        "session_catalog_revision_changed"
    );
}

#[tokio::test]
async fn moving_a_chat_before_or_during_its_first_submission_preserves_title_ownership() {
    let store = SqliteStore::open_in_memory().unwrap();
    let chat = create("moved", "a");
    let id = chat.id.clone();
    store.create(chat).await.unwrap();
    let mut entry = store.catalog_entry(id.clone()).await.unwrap();
    entry.bucket = 1;
    let mut archived = store.replace_catalog_entry(entry).await.unwrap();
    archived.bucket = 0;
    store.replace_catalog_entry(archived).await.unwrap();
    let (_, basis) = store
        .submit_with_initial_label(
            id.clone(),
            submission("first", "request"),
            None,
            Some(InitialLabel::Display("Excerpt".into())),
        )
        .await
        .unwrap();
    let provisional = store.catalog_entry(id.clone()).await.unwrap();
    assert_eq!(provisional.label.as_deref(), Some("Excerpt"));
    let mut archive = provisional.clone();
    archive.bucket = 1;
    let archived = store.replace_catalog_entry(archive.clone()).await.unwrap();
    assert_eq!(
        store.replace_catalog_entry(archive).await.unwrap(),
        archived
    );
    store
        .finish_label_suggestion(id.clone(), basis.unwrap(), "Generated".into())
        .await
        .unwrap();
    let finished = store.catalog_entry(id.clone()).await.unwrap();
    assert_eq!(finished.bucket, 1);
    assert_eq!(finished.label.as_deref(), Some("Generated"));
    let mut stale = provisional;
    stale.label = Some("Stale".into());
    assert_eq!(
        store.replace_catalog_entry(stale).await.unwrap_err().code,
        "session_catalog_revision_changed"
    );
    let mut human = archived;
    human.label = Some("Owner".into());
    let saved = store.replace_catalog_entry(human).await.unwrap();
    assert_eq!(saved.bucket, 1);
    assert_eq!(saved.label.as_deref(), Some("Owner"));
}

#[tokio::test]
async fn a_catalog_profile_is_kept_by_the_database() {
    let directory = private_directory();
    let cataloged = directory.path().join("cataloged.sqlite");
    drop(SqliteStore::open_cataloged(&cataloged, project).unwrap());
    assert_eq!(
        SqliteStore::open(&cataloged).err().unwrap().code,
        "store_profile_mismatch"
    );
    let plain = directory.path().join("plain.sqlite");
    drop(SqliteStore::open(&plain).unwrap());
    let error = SqliteStore::open_cataloged(&plain, project).err().unwrap();
    assert_eq!(error.code, "store_profile_mismatch");
    assert_eq!(error.kind, ErrorKind::Unsupported);
    SqliteStore::open_cataloged(&cataloged, project).unwrap();
    SqliteStore::open(&plain).unwrap();
}

#[tokio::test]
async fn catalog_records_retain_turn_timing_across_settlement_retries_and_reopen() {
    let directory = private_directory();
    let filename = directory.path().join("sessions.sqlite");
    let store = SqliteStore::open_cataloged(&filename, project).unwrap();
    let scope = project(&payload("a")).unwrap();
    let other_scope = project(&payload("b")).unwrap();
    let creation = create("timed", "a");
    let id = creation.id.clone();
    let created = store.create(creation.clone()).await.unwrap();
    let empty = store
        .scoped_catalog_record(scope, id.clone())
        .await
        .unwrap();
    assert_eq!(empty.latest_turn_activity_ms, None);
    assert_eq!(empty.current_turn_disposition, None);
    assert_eq!(store.catalog_record(id.clone()).await.unwrap(), empty);
    for session in [id.clone(), SessionId::new("missing").unwrap()] {
        let error = store
            .scoped_catalog_record(other_scope, session)
            .await
            .unwrap_err();
        assert_eq!(error.kind, ErrorKind::Unavailable);
        assert_eq!(error.code, "session_catalog_scope_mismatch");
    }
    let missing = store
        .catalog_record(SessionId::new("missing").unwrap())
        .await
        .unwrap_err();
    assert_eq!(missing.code, "session_catalog_entry_missing");

    let input = submission("input", "work");
    let accepted = store.submit(id.clone(), input.clone()).await.unwrap();
    assert_eq!(
        store.catalog_record(id.clone()).await.unwrap(),
        empty,
        "queued input has no retained local turn timing"
    );
    let request = ClaimRequest {
        id: change("claim"),
        session: id.clone(),
        expected_revision: store.inspect(id.clone()).await.unwrap().revision,
        selection: TurnSelection::New {
            turn: TurnId::new("turn").unwrap(),
            inputs: vec![input.id.clone()],
        },
    };
    let ClaimOutcome::Acquired(claim) = store.claim(request.clone()).await.unwrap() else {
        panic!("expected an acquired turn")
    };
    let read_times = || {
        let (started, settled) = rusqlite::Connection::open(&filename)
            .unwrap()
            .query_row(
                "SELECT started_ms,settled_ms FROM turns WHERE session=?1",
                [id.as_str()],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<i64>>(1)?)),
            )
            .unwrap();
        (
            u64::try_from(started).unwrap(),
            settled.map(|value| u64::try_from(value).unwrap()),
        )
    };
    let (started, settled) = read_times();
    assert!(started > 0);
    assert_eq!(settled, None);
    let running = store.catalog_record(id.clone()).await.unwrap();
    assert_eq!(running.entry, empty.entry);
    assert_eq!(running.latest_turn_activity_ms, Some(started));
    assert_eq!(
        running.current_turn_disposition,
        Some(TurnDisposition::Running)
    );
    assert_eq!(
        store
            .list_catalog_records(scope, 0, None)
            .await
            .unwrap()
            .entries,
        [running]
    );

    let binding = claim.lease.binding().clone();
    drop(claim);
    assert_eq!(
        store
            .list_catalog_records(scope, 0, None)
            .await
            .unwrap()
            .entries[0]
            .current_turn_disposition,
        Some(TurnDisposition::Interrupted)
    );
    let ClaimOutcome::Acquired(claim) = store
        .recover(RecoveryRequest {
            id: change("recover"),
            session: id.clone(),
            turn: binding.turn,
            expected_epoch: binding.epoch,
        })
        .await
        .unwrap()
    else {
        panic!("expected a recovery lease")
    };
    let state = claim.lease.journal().load().await.unwrap();
    let finish = JournalChange::new(
        change("finish"),
        state.binding().clone(),
        state.position(),
        state.controls().revision,
        vec![JournalAction::Settle(TurnOutcome {
            status: OutcomeStatus::Succeeded,
            account: None,
            evidence: vec![],
        })],
    )
    .unwrap();
    let receipt = claim.lease.journal().commit(finish.clone()).await.unwrap();
    let (retained_start, settled) = read_times();
    assert_eq!(retained_start, started);
    let settled = settled.unwrap();
    assert!(settled >= started);
    let finished = store.catalog_record(id.clone()).await.unwrap();
    assert_eq!(finished.entry, empty.entry);
    assert_eq!(finished.latest_turn_activity_ms, Some(settled));
    assert_eq!(finished.current_turn_disposition, None);
    assert_eq!(claim.lease.journal().commit(finish).await.unwrap(), receipt);
    assert!(matches!(
        store.claim(request).await.unwrap(),
        ClaimOutcome::Existing(_)
    ));
    assert_eq!(store.create(creation).await.unwrap(), created);
    assert_eq!(store.submit(id.clone(), input).await.unwrap(), accepted);
    assert_eq!(store.catalog_record(id.clone()).await.unwrap(), finished);
    assert_eq!(read_times(), (started, Some(settled)));

    let before = store.inspect(id.clone()).await.unwrap();
    let mut edit = finished.entry;
    edit.label = Some("Renamed".into());
    edit.bucket = 1;
    let updated = store.replace_catalog_entry(edit.clone()).await.unwrap();
    assert_eq!(
        store.replace_catalog_entry(edit.clone()).await.unwrap(),
        updated
    );
    let organized = store.catalog_record(id.clone()).await.unwrap();
    assert_eq!(organized.entry, updated);
    assert_eq!(organized.latest_turn_activity_ms, Some(settled));
    edit.label = Some("Stale rename".into());
    assert_eq!(
        store.replace_catalog_entry(edit).await.unwrap_err().code,
        "session_catalog_revision_changed"
    );
    assert_eq!(store.inspect(id.clone()).await.unwrap(), before);
    assert!(
        store
            .list_catalog_records(scope, 0, None)
            .await
            .unwrap()
            .entries
            .is_empty()
    );
    assert_eq!(
        store
            .list_catalog_records(scope, 1, None)
            .await
            .unwrap()
            .entries,
        std::slice::from_ref(&organized)
    );
    drop(claim);
    drop(store);
    let reopened = SqliteStore::open_cataloged(&filename, project).unwrap();
    assert_eq!(
        reopened.scoped_catalog_record(scope, id).await.unwrap(),
        organized
    );
}

#[tokio::test]
async fn catalog_timing_uses_latest_ordinal_and_only_projects_returned_entries() {
    let directory = private_directory();
    let filename = directory.path().join("sessions.sqlite");
    let store = SqliteStore::open_cataloged(&filename, project).unwrap();
    let scope = project(&payload("a")).unwrap();
    for index in 0..35 {
        store
            .create(create(&format!("a-{index:02}"), "a"))
            .await
            .unwrap();
    }
    store.create(create("foreign", "b")).await.unwrap();
    store.create(create("other-bucket", "a")).await.unwrap();
    let mut other_bucket = store
        .catalog_entry(SessionId::new("other-bucket").unwrap())
        .await
        .unwrap();
    other_bucket.bucket = 1;
    store.replace_catalog_entry(other_bucket).await.unwrap();
    drop(store);

    // Alter only the closed fixture. Malformed payloads make accidental
    // configuration, turn-head or journal decoding fail this metadata read.
    let connection = rusqlite::Connection::open(&filename).unwrap();
    connection
        .execute(
            "UPDATE sessions SET configuration=X'FF',driver_state=X'FF'",
            [],
        )
        .unwrap();
    for index in 0..35 {
        let id = format!("a-{index:02}");
        connection
            .execute(
                "INSERT INTO turns(session,id,head,history_len,stored_bytes,started_ms,settled_ms)
             VALUES(?1,'earlier',X'FF',0,1,800,900)",
                [&id],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO turns(session,id,head,history_len,stored_bytes,started_ms,settled_ms)
             VALUES(?1,'latest',X'FF',0,1,?2,?3)",
                rusqlite::params![id, 100 + index, (index % 2 == 1).then_some(200 + index)],
            )
            .unwrap();
    }
    // The lookahead entry, foreign scope and another bucket must not receive
    // timing lookups. The lookahead fails explicitly once it is returned.
    connection
        .pragma_update(None, "ignore_check_constraints", true)
        .unwrap();
    connection
        .execute(
            "UPDATE turns SET started_ms=-1,settled_ms=NULL WHERE session='a-02'",
            [],
        )
        .unwrap();
    for id in ["foreign", "other-bucket"] {
        connection
            .execute(
                "INSERT INTO turns(session,id,head,history_len,stored_bytes,started_ms)
             VALUES(?1,'invalid',X'FF',0,1,-1)",
                [id],
            )
            .unwrap();
    }
    drop(connection);

    let store = SqliteStore::open_cataloged(&filename, project).unwrap();
    let page = store.list_catalog_records(scope, 0, None).await.unwrap();
    assert_eq!(page.entries.len(), 32);
    assert_eq!(page.next_after.as_ref().unwrap().as_str(), "a-03");
    for (index, record) in (3..35).rev().zip(page.entries) {
        assert_eq!(record.entry.session.as_str(), format!("a-{index:02}"));
        let expected = if index % 2 == 0 {
            100 + index
        } else {
            200 + index
        };
        assert_eq!(record.latest_turn_activity_ms, Some(expected));
    }
    let error = store
        .list_catalog_records(scope, 0, page.next_after)
        .await
        .err()
        .unwrap();
    assert_eq!(error.kind, ErrorKind::InvalidState);
    assert_eq!(error.code, "negative_stored_position");
}

#[tokio::test]
async fn placement_replays_the_original_partial_result_after_newer_edits() {
    use agent_kit_store_sqlite::catalog::CatalogEdit;

    let directory = private_directory();
    let path = directory.path().join("sessions.sqlite");
    let store = conversation_store(&path);
    let parent = SessionId::new("parent").unwrap();
    let available = SessionId::new("available-child").unwrap();
    let missing = SessionId::new("missing-child").unwrap();
    for (id, scope) in [(&parent, "a"), (&available, "b")] {
        store.create(create(id.as_str(), scope)).await.unwrap();
    }
    let workspace = project(&payload("a")).unwrap();
    let children = project(&payload("b")).unwrap();
    store
        .edit_catalog(
            workspace,
            parent.clone(),
            None,
            CatalogEdit::Place {
                bucket: 1,
                replacement_label: None,
                children: vec![(children, available.clone())],
                unavailable: Vec::new(),
            },
        )
        .await
        .unwrap();
    let request = change("restore");
    let basis = Fingerprint::of(&"original restore intent").unwrap();
    let edit = || CatalogEdit::Place {
        bucket: 0,
        replacement_label: None,
        children: vec![(children, missing.clone()), (children, available.clone())],
        unavailable: Vec::new(),
    };
    let result = store
        .edit_catalog(
            workspace,
            parent.clone(),
            Some((request.clone(), basis)),
            edit(),
        )
        .await
        .unwrap();
    assert_eq!(result.changed, [parent.clone(), available.clone()]);
    assert_eq!(result.failed[0].session_id, missing);
    let foreign = Fingerprint::of(&"changed catalog intent").unwrap();
    assert_eq!(
        store
            .edit_catalog(
                workspace,
                parent.clone(),
                Some((request.clone(), foreign)),
                edit()
            )
            .await
            .err()
            .unwrap()
            .code,
        "request_identity_reused"
    );
    let mut current = store.catalog_entry(parent.clone()).await.unwrap();
    current.label = Some("A newer title".into());
    store.replace_catalog_entry(current).await.unwrap();
    drop(store);

    let reopened = conversation_store(&path);
    let receipt = reopened
        .catalog_edit_receipt(workspace, parent.clone(), request, Some(basis))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(receipt.changed, result.changed);
    assert_eq!(receipt.failed[0].session_id, missing);
    assert_eq!(receipt.entry, result.entry);
    assert_eq!(
        reopened
            .catalog_entry(parent)
            .await
            .unwrap()
            .label
            .as_deref(),
        Some("A newer title")
    );
}

#[tokio::test]
async fn placement_does_not_save_a_receipt_after_sqlite_rolls_back_the_transaction() {
    use agent_kit_store_sqlite::catalog::CatalogEdit;

    let directory = private_directory();
    let path = directory.path().join("sessions.sqlite");
    let store = conversation_store(&path);
    let parent = SessionId::new("parent").unwrap();
    let child = SessionId::new("child").unwrap();
    for (id, group) in [(&parent, "a"), (&child, "b")] {
        store.create(create(id.as_str(), group)).await.unwrap();
    }
    let connection = rusqlite::Connection::open(&path).unwrap();
    // Induce a full SQLite rollback deterministically while moving the child.
    connection
        .execute_batch(
            "CREATE TRIGGER rollback_child_placement BEFORE UPDATE OF bucket ON sessions
             WHEN OLD.id = 'child' BEGIN SELECT RAISE(ROLLBACK, 'child placement failed'); END;",
        )
        .unwrap();

    let workspace = project(&payload("a")).unwrap();
    let child_scope = project(&payload("b")).unwrap();
    let request = change("archive");
    let basis = Fingerprint::of(&"archive parent and child").unwrap();
    let edit = || CatalogEdit::Place {
        bucket: 1,
        replacement_label: None,
        children: vec![(child_scope, child.clone())],
        unavailable: Vec::new(),
    };
    assert!(
        store
            .edit_catalog(
                workspace,
                parent.clone(),
                Some((request.clone(), basis)),
                edit(),
            )
            .await
            .is_err()
    );
    for id in [&parent, &child] {
        assert_eq!(store.catalog_entry(id.clone()).await.unwrap().bucket, 0);
    }
    assert!(
        store
            .catalog_edit_receipt(workspace, parent.clone(), request.clone(), Some(basis))
            .await
            .unwrap()
            .is_none()
    );

    connection
        .execute_batch("DROP TRIGGER rollback_child_placement;")
        .unwrap();
    let retried = store
        .edit_catalog(
            workspace,
            parent.clone(),
            Some((request.clone(), basis)),
            edit(),
        )
        .await
        .unwrap();
    assert_eq!(retried.changed, [parent.clone(), child.clone()]);
    assert!(retried.failed.is_empty());
    for id in [&parent, &child] {
        assert_eq!(store.catalog_entry(id.clone()).await.unwrap().bucket, 1);
    }
    let retained = store
        .catalog_edit_receipt(workspace, parent, request, Some(basis))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(retained.entry, retried.entry);
    assert_eq!(retained.changed, retried.changed);
    assert!(retained.failed.is_empty());
}
