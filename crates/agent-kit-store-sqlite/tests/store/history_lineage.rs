use super::*;
use agent_kit_store_sqlite::history::HistoryRevised;
use rusqlite::params;

fn project(state: &agent_kit_core::turn::TurnState) -> Vec<HistoryRecord> {
    state.history().records().to_vec()
}

fn measure(_: &HistoryRecord) -> usize {
    1
}

async fn edit(
    store: &SqliteStore,
    name: &str,
    target: &TurnId,
) -> (HistoryRevision, HistoryRevised) {
    let history = current_history(store, session()).await;
    let request = HistoryRevision {
        session: session(),
        request: change(name),
        expected_revision: history.session_revision,
        expected_history: history.basis,
        intent: Fingerprint::of(target).unwrap(),
        replacement: submission(name, "replacement"),
    };
    let receipt = store
        .revise_history_before_turn(request.clone(), target.clone(), project)
        .await
        .unwrap();
    (request, receipt)
}

async fn settle_revision(
    store: &SqliteStore,
    request: &HistoryRevision,
    id: &str,
) -> (TurnId, HistoryRecord) {
    let turn = TurnId::new(id).unwrap();
    let ClaimOutcome::Acquired(owner) = store
        .claim(ClaimRequest {
            id: change(id),
            session: session(),
            expected_revision: store.inspect(session()).await.unwrap().revision,
            selection: TurnSelection::New {
                turn: turn.clone(),
                inputs: vec![request.replacement.id.clone()],
            },
        })
        .await
        .unwrap()
    else {
        panic!("expected replacement ownership");
    };
    let output = history_message(id, "replacement reply");
    commit(
        &owner,
        "finish",
        vec![
            JournalAction::AppendHistory(vec![output.clone()]),
            JournalAction::Settle(TurnOutcome {
                status: OutcomeStatus::Succeeded,
                account: None,
                evidence: vec![],
            }),
        ],
    )
    .await;
    (turn, output)
}

#[tokio::test]
async fn repeated_revisions_page_original_records_and_keep_old_views() {
    let (directory, store) = store().await;
    let mut original = Vec::new();
    let mut turns = Vec::new();
    for index in 0..40 {
        let name = format!("original-{index}");
        let record = history_message(&name, "repeated prompt text");
        turns.push(finish_history_turn(&store, session(), &name, vec![record.clone()]).await);
        original.push(record);
    }

    let old_page = store
        .history_replay_window(session(), None, project, measure, |_| Ok(0))
        .await
        .unwrap();
    let (first_request, first_receipt) = edit(&store, "first-edit", &turns[36]).await;
    assert_eq!(
        store.latest_history_turn(session()).await.unwrap(),
        Some(turns[35].clone())
    );
    let (transcript, ()) = store
        .inspect_transcript_with_current(session(), |_| Ok(()))
        .await
        .unwrap();
    assert_eq!(transcript.latest.unwrap().binding.turn, turns[35]);
    let physical = store.inspect(session()).await.unwrap();
    assert_eq!(physical.latest.unwrap().binding.turn, turns[39]);
    assert_error(
        store
            .history_replay_window(session(), old_page.older, project, measure, |_| Ok(0))
            .await,
        ErrorKind::Conflict,
        "history_replay_window_changed",
    );
    let (first_turn, first_output) = settle_revision(&store, &first_request, "first-reply").await;
    let (last_request, last_receipt) = edit(&store, "last-edit", &turns[33]).await;
    let (last_turn, last_output) = settle_revision(&store, &last_request, "last-reply").await;
    drop(store);

    let path = directory.path().join("sessions.sqlite");
    let db = rusqlite::Connection::open(&path).unwrap();
    for revision in [first_receipt.view, last_receipt.view] {
        let bytes: Vec<u8> = db
            .query_row(
                "SELECT seed FROM history_views WHERE session=?1 AND view=?2",
                params![session().as_str(), revision.0 as i64],
                |row| row.get(0),
            )
            .unwrap();
        assert!(bytes.len() < 128, "expected only a history boundary");
        assert!(serde_json::from_slice::<HistorySeed>(&bytes).is_err());
    }
    drop(db);

    let reopened = SqliteStore::open(&path).unwrap();
    assert_eq!(
        reopened
            .revise_history_before_turn(last_request, turns[33].clone(), |_| {
                panic!("an exact retry must resolve the existing receipt")
            })
            .await
            .unwrap(),
        last_receipt
    );
    assert_eq!(
        reopened
            .retained_history_with(
                session(),
                HistorySelection::View(SessionRevision(0)),
                project
            )
            .await
            .unwrap()
            .into_records(),
        original
    );
    let first_view = reopened
        .retained_history_with(
            session(),
            HistorySelection::View(first_receipt.view),
            project,
        )
        .await
        .unwrap();
    assert_eq!(
        first_view.into_records(),
        [original[..36].to_vec(), vec![first_output]].concat()
    );
    assert_eq!(
        reopened.history(session(), Some(first_turn)).await.unwrap(),
        original[..36]
    );
    assert_eq!(
        reopened
            .history(session(), Some(last_turn.clone()))
            .await
            .unwrap(),
        original[..33]
    );
    assert_eq!(
        reopened.latest_history_turn(session()).await.unwrap(),
        Some(last_turn.clone())
    );

    let mut cursor = None;
    let mut backward = Vec::new();
    loop {
        let (window, sources) = reopened
            .history_replay_window_with(
                session(),
                cursor,
                project,
                measure,
                |_| Ok(0),
                Vec::new(),
                |sources, state, source| {
                    sources.push((state.binding().turn.clone(), source.is_current_view()));
                    Ok(())
                },
            )
            .await
            .unwrap();
        assert_eq!(window.view, last_receipt.view);
        assert_eq!(sources.len(), window.turns.len());
        for (turn, is_current) in sources {
            assert_eq!(is_current, turn == last_turn);
        }
        for (record, turn) in window.records.iter().zip(&window.turns) {
            assert_eq!(record.turn.as_ref(), Some(&turn.id));
            assert_eq!(turn.status, Some(OutcomeStatus::Succeeded));
        }
        backward.push(window.records);
        let Some(older) = window.older else { break };
        cursor = Some(older);
    }
    assert!(backward.len() > 1);
    let records = backward.into_iter().rev().flatten().collect::<Vec<_>>();
    assert_eq!(
        records
            .iter()
            .filter_map(|record| record.turn.clone())
            .collect::<Vec<_>>(),
        [turns[..33].to_vec(), vec![last_turn]].concat()
    );
    let expected = [original[..33].to_vec(), vec![last_output]].concat();
    assert_eq!(plain(&records), expected);

    let mut replay = reopened
        .open_history_replay(session(), project, |_| Ok(0))
        .await
        .unwrap();
    let mut forward = Vec::new();
    while let Some(page) = replay.next().await.unwrap() {
        forward.extend(page);
    }
    assert_eq!(forward, expected);
}
