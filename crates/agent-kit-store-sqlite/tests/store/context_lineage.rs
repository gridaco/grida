use super::*;
use agent_kit_core::turn::TurnState;
use agent_kit_store_sqlite::context::{
    ContextInstall, ModelContextSelection, TurnContextInstall, UnpromptedClaim,
};

fn project(state: &TurnState) -> Vec<HistoryRecord> {
    state.history().records().to_vec()
}

async fn compacted_turn(
    store: &SqliteStore,
    id: &str,
    summary: HistoryRecord,
    covered_through: Option<TurnId>,
) -> ContextInstall {
    let source = store.context_prefix_with(session(), project).await.unwrap();
    let expected_context = source.history.basis;
    let turn = TurnId::new(id).unwrap();
    let request = UnpromptedClaim {
        session: session(),
        turn: turn.clone(),
        request: change(&format!("claim-{id}")),
        expected_revision: source.history.session_revision,
        expected_context: expected_context.clone(),
        checkpoint: payload("captured compaction"),
    };
    let ClaimOutcome::Acquired(claim) = store.claim_unprompted(request).await.unwrap() else {
        panic!("expected compaction owner");
    };
    let outcome = TurnOutcome {
        status: OutcomeStatus::Succeeded,
        account: None,
        evidence: vec![],
    };
    commit(
        &claim,
        "finish",
        vec![JournalAction::Settle(outcome.clone())],
    )
    .await;
    ContextInstall {
        session: session(),
        turn,
        expected_context,
        expected_outcome: Fingerprint::of(&outcome).unwrap(),
        replacement: HistorySeed {
            records: vec![summary],
            provenance: payload("summary"),
        },
        covered_through,
    }
}

#[tokio::test]
async fn history_revision_selects_surviving_compaction_and_compacts_its_inherited_prefix() {
    let (directory, store) = store().await;
    let original = history_message("original", "original user message");
    let first = finish_history_turn(&store, session(), "first", vec![original.clone()]).await;
    let retained_summary = history_message("retained-summary", "retained checkpoint");
    let retained_compaction = compacted_turn(
        &store,
        "retained-compaction",
        retained_summary.clone(),
        None,
    )
    .await;
    store.install_context(retained_compaction).await.unwrap();

    let annotation = history_message("annotation", "added at the retained checkpoint");
    let added = annotation.clone();
    store
        .annotate_context(session(), first, change("annotation"), move |_| Ok(added))
        .await
        .unwrap();

    let inherited = history_message("inherited", "inherited turn to summarize later");
    let inherited_turn =
        finish_history_turn(&store, session(), "inherited", vec![inherited.clone()]).await;
    let suffix = history_message("suffix", "uncovered inherited suffix");
    finish_history_turn(&store, session(), "suffix", vec![suffix.clone()]).await;
    let discarded = history_message("discarded", "superseded input");
    let target = finish_history_turn(&store, session(), "edit-target", vec![discarded]).await;
    let discarded_summary = history_message("discarded-summary", "superseded checkpoint");
    let discarded_compaction = compacted_turn(
        &store,
        "discarded-compaction",
        discarded_summary.clone(),
        None,
    )
    .await;
    store.install_context(discarded_compaction).await.unwrap();
    assert_eq!(
        store
            .context_history_with(session(), None, project)
            .await
            .unwrap()
            .into_records(),
        [discarded_summary]
    );

    let replacement = submission("replacement", "replacement input");
    let original_view = current_history(&store, session()).await;
    store
        .revise_history_before_turn(
            HistoryRevision {
                session: session(),
                request: change("revise"),
                expected_revision: original_view.session_revision,
                expected_history: original_view.basis,
                intent: Fingerprint::of(&"before edit target").unwrap(),
                replacement: replacement.clone(),
            },
            target.clone(),
            project,
        )
        .await
        .unwrap();
    let revised_context = store
        .context_history_with(session(), None, project)
        .await
        .unwrap();
    assert_eq!(
        revised_context.into_records(),
        [
            retained_summary.clone(),
            annotation.clone(),
            inherited.clone(),
            suffix.clone()
        ]
    );
    assert_eq!(
        store.history(session(), None).await.unwrap(),
        [original.clone(), inherited.clone(), suffix.clone()]
    );

    let replacement_message = history_message("replacement", "replacement input");
    let owner = claim(&store, "claim-replacement", vec![replacement.id]).await;
    commit(
        &owner,
        "finish",
        vec![
            JournalAction::AppendHistory(vec![replacement_message.clone()]),
            JournalAction::Settle(TurnOutcome {
                status: OutcomeStatus::Succeeded,
                account: None,
                evidence: vec![],
            }),
        ],
    )
    .await;
    drop(owner);

    let summary = history_message("new-summary", "summary of the inherited portion");
    let compact = compacted_turn(
        &store,
        "new-compaction",
        summary.clone(),
        Some(inherited_turn.clone()),
    )
    .await;
    assert_error(
        store
            .install_context(ContextInstall {
                covered_through: Some(target),
                ..compact.clone()
            })
            .await,
        ErrorKind::Conflict,
        "context_coverage_boundary_changed",
    );
    store.install_context(compact).await.unwrap();

    drop(store);
    let store = SqliteStore::open(directory.path().join("sessions.sqlite")).unwrap();
    assert_eq!(
        store
            .context_history_with(session(), None, project)
            .await
            .unwrap()
            .into_records(),
        [summary, suffix.clone(), replacement_message.clone()]
    );
    assert_eq!(
        store.history(session(), None).await.unwrap(),
        [original.clone(), inherited, suffix, replacement_message]
    );

    // A second edit cuts immediately after the original compaction, discarding
    // even the new checkpoint. The old producer's annotation still follows it.
    let revised_view = current_history(&store, session()).await;
    store
        .revise_history_before_turn(
            HistoryRevision {
                session: session(),
                request: change("revise-again"),
                expected_revision: revised_view.session_revision,
                expected_history: revised_view.basis,
                intent: Fingerprint::of(&"before inherited turn").unwrap(),
                replacement: submission("second-replacement", "another replacement"),
            },
            inherited_turn,
            project,
        )
        .await
        .unwrap();
    assert_eq!(
        store
            .context_history_with(session(), None, project)
            .await
            .unwrap()
            .into_records(),
        [retained_summary, annotation]
    );
    assert_eq!(store.history(session(), None).await.unwrap(), [original]);
}

#[tokio::test]
async fn ordinary_turn_hands_off_only_its_verified_earlier_prefix() {
    let (directory, store) = store().await;
    let older = history_message("older", "old authored input");
    let older_turn = finish_history_turn(&store, session(), "older", vec![older.clone()]).await;
    let suffix = history_message("suffix", "recent committed input");
    finish_history_turn(&store, session(), "suffix", vec![suffix.clone()]).await;
    let expected_context = store
        .context_history_with(session(), None, project)
        .await
        .unwrap()
        .basis;
    let producer = submission("producer", "continue");
    store.submit(session(), producer.clone()).await.unwrap();
    let owner = claim(&store, "claim-producer", vec![producer.id]).await;
    let producer = owner.lease.binding().turn.clone();
    assert_eq!(
        store
            .context_history_with(session(), Some(producer.clone()), project)
            .await
            .unwrap()
            .basis,
        expected_context
    );
    let summary = history_message("installed", "retained context summary");
    let checkpoint = payload("active turn accepted the replacement");
    let install = TurnContextInstall {
        session: session(),
        turn: producer.clone(),
        expected_context,
        expected_checkpoint: Fingerprint::of(&checkpoint).unwrap(),
        replacement: HistorySeed {
            records: vec![summary.clone()],
            provenance: payload("summary"),
        },
        covered_through: older_turn,
    };
    assert_error(
        store.install_settled_turn_context(install.clone()).await,
        ErrorKind::Conflict,
        "context_install_basis_changed",
    );
    let tail = history_message("tail", "newer input recorded in the producing turn");
    commit(
        &owner,
        "finish-producer",
        vec![
            JournalAction::SetCheckpoint(checkpoint),
            JournalAction::AppendHistory(vec![tail.clone()]),
            JournalAction::Settle(TurnOutcome {
                status: OutcomeStatus::Failed,
                account: None,
                evidence: vec![],
            }),
        ],
    )
    .await;
    assert_error(
        store.install_settled_turn_context(install.clone()).await,
        ErrorKind::Conflict,
        "context_install_basis_changed",
    );
    drop(owner);

    assert_error(
        store
            .install_settled_turn_context(TurnContextInstall {
                expected_checkpoint: Fingerprint::of(&payload("stale checkpoint")).unwrap(),
                ..install.clone()
            })
            .await,
        ErrorKind::Conflict,
        "context_checkpoint_changed",
    );
    assert_error(
        store
            .install_settled_turn_context(TurnContextInstall {
                covered_through: producer.clone(),
                ..install.clone()
            })
            .await,
        ErrorKind::Conflict,
        "context_coverage_boundary_changed",
    );

    // A restart after settlement has the exact checkpoint and no pending window index row.
    drop(store);
    let store = SqliteStore::open(directory.path().join("sessions.sqlite")).unwrap();
    let waiting = submission("waiting", "accepted before the handoff");
    store.submit(session(), waiting.clone()).await.unwrap();
    let before = store.inspect(session()).await.unwrap();
    store
        .install_settled_turn_context(install.clone())
        .await
        .unwrap();
    store
        .install_settled_turn_context(install.clone())
        .await
        .unwrap();
    assert_eq!(store.inspect(session()).await.unwrap(), before);
    assert_error(
        store
            .install_settled_turn_context(TurnContextInstall {
                replacement: HistorySeed {
                    records: vec![history_message("different", "changed summary")],
                    ..install.replacement.clone()
                },
                ..install.clone()
            })
            .await,
        ErrorKind::Conflict,
        "context_replacement_identity_reused",
    );
    assert_eq!(
        store
            .context_history_with(session(), Some(producer.clone()), project)
            .await
            .unwrap()
            .into_records(),
        [older.clone(), suffix.clone()]
    );
    assert_eq!(
        store
            .context_history_with(session(), None, project)
            .await
            .unwrap()
            .into_records(),
        [summary, suffix.clone(), tail.clone()]
    );
    assert_eq!(
        store.history(session(), None).await.unwrap(),
        [older.clone(), suffix.clone(), tail]
    );

    store
        .control(ControlRequest {
            id: change("withdraw-waiting"),
            session: session(),
            expected_revision: before.revision,
            action: SessionControl::WithdrawQueued { input: waiting.id },
        })
        .await
        .unwrap();
    let branch = current_history(&store, session()).await;
    store
        .revise_history_before_turn(
            HistoryRevision {
                session: session(),
                request: change("revise-producer"),
                expected_revision: branch.session_revision,
                expected_history: branch.basis,
                intent: Fingerprint::of(&"discard producing turn").unwrap(),
                replacement: submission("edited", "replacement input"),
            },
            producer,
            project,
        )
        .await
        .unwrap();
    store.install_settled_turn_context(install).await.unwrap();
    assert_eq!(
        store
            .context_history_with(session(), None, project)
            .await
            .unwrap()
            .into_records(),
        [older, suffix]
    );
}

#[tokio::test]
async fn ordinary_turn_can_cover_an_annotation_after_a_full_replacement() {
    let (_directory, store) = store().await;
    let original = history_message("original", "the first turn");
    let first = finish_history_turn(&store, session(), "first", vec![original.clone()]).await;
    let first_summary = history_message("first-summary", "summary of the first turn");
    let installed = compacted_turn(&store, "compaction", first_summary.clone(), None).await;
    let boundary = installed.turn.clone();
    store.install_context(installed).await.unwrap();
    for covered in [first.clone(), boundary.clone()] {
        assert_error(
            store
                .model_context_with(
                    session(),
                    ModelContextSelection::Through {
                        before_turn: None,
                        turn: covered,
                    },
                    project,
                )
                .await,
            ErrorKind::Conflict,
            "context_coverage_boundary_changed",
        );
    }

    let annotation = history_message("annotation", "added immediately after compaction");
    let added = annotation.clone();
    store
        .annotate_context(session(), first.clone(), change("annotation"), move |_| {
            Ok(added)
        })
        .await
        .unwrap();
    let suffix = history_message("suffix", "retained newer input");
    finish_history_turn(&store, session(), "suffix", vec![suffix.clone()]).await;
    let prior = store
        .context_history_with(session(), None, project)
        .await
        .unwrap();
    assert_eq!(prior.records[0].turn, boundary);
    assert_eq!(prior.records[0].record, annotation);
    let expected_context = prior.basis.clone();
    let through = store
        .model_context_with(
            session(),
            ModelContextSelection::Through {
                before_turn: None,
                turn: boundary.clone(),
            },
            project,
        )
        .await
        .unwrap()
        .history;
    assert_eq!(through.basis, expected_context);
    assert_eq!(
        through.into_records(),
        [first_summary.clone(), annotation.clone()]
    );
    assert_eq!(
        prior.into_records(),
        [first_summary, annotation, suffix.clone()]
    );

    let input = submission("producer", "continue");
    store.submit(session(), input.clone()).await.unwrap();
    let owner = claim(&store, "claim-producer", vec![input.id]).await;
    let producing_turn = owner.lease.binding().turn.clone();
    let checkpoint = payload("verified producing checkpoint");
    let output = history_message("output", "new turn output");
    commit(
        &owner,
        "settle-producer",
        vec![
            JournalAction::SetCheckpoint(checkpoint.clone()),
            JournalAction::AppendHistory(vec![output.clone()]),
            JournalAction::Settle(TurnOutcome {
                status: OutcomeStatus::Succeeded,
                account: None,
                evidence: vec![],
            }),
        ],
    )
    .await;
    drop(owner);
    let summary = history_message("summary", "compacted annotation and earlier summary");
    let install = TurnContextInstall {
        session: session(),
        turn: producing_turn,
        expected_context,
        expected_checkpoint: Fingerprint::of(&checkpoint).unwrap(),
        replacement: HistorySeed {
            records: vec![summary.clone()],
            provenance: payload("summary"),
        },
        covered_through: boundary,
    };
    assert_error(
        store
            .install_settled_turn_context(TurnContextInstall {
                covered_through: first,
                ..install.clone()
            })
            .await,
        ErrorKind::Conflict,
        "context_coverage_boundary_changed",
    );
    store
        .install_settled_turn_context(install.clone())
        .await
        .unwrap();
    store.install_settled_turn_context(install).await.unwrap();
    assert_eq!(
        store
            .context_history_with(session(), None, project)
            .await
            .unwrap()
            .into_records(),
        [summary, suffix.clone(), output.clone()]
    );
    assert_eq!(
        store.history(session(), None).await.unwrap(),
        [original, suffix, output]
    );
}

#[tokio::test]
async fn installed_recordless_maintenance_contributes_its_head_and_annotation_to_model_context() {
    let (directory, store) = store().await;
    let first = history_message("first", "earliest input");
    let covered = finish_history_turn(&store, session(), "first", vec![first.clone()]).await;
    let middle = history_message("middle", "required evidence");
    let source = finish_history_turn(&store, session(), "middle", vec![middle.clone()]).await;
    let recent = history_message("recent", "recent request");
    finish_history_turn(&store, session(), "recent", vec![recent.clone()]).await;
    let summary = history_message("summary", "earlier decisions");
    let install = compacted_turn(&store, "maintenance", summary.clone(), Some(covered)).await;
    let producer = install.turn.clone();
    store.install_context(install).await.unwrap();
    let annotation = history_message("annotation", "added after maintenance");
    let added = annotation.clone();
    store
        .annotate_context(session(), source, change("annotation"), move |_| Ok(added))
        .await
        .unwrap();

    let basis = store.context_basis(session(), None).await.unwrap();
    assert_eq!(basis.tail.as_ref().unwrap().turn, producer);
    drop(store);
    let path = directory.path().join("sessions.sqlite");
    let db = rusqlite::Connection::open(&path).unwrap();
    assert_eq!(
        db.execute(
            "UPDATE turns SET stored_bytes=44 * 1024 * 1024
         WHERE session=?1 AND id IN ('middle', 'recent', 'maintenance')",
            [session().as_str()],
        )
        .unwrap(),
        3
    );
    drop(db);

    let store = SqliteStore::open(path).unwrap();
    assert_error(
        store.context_history_with(session(), None, project).await,
        ErrorKind::LimitExceeded,
        "history_projection_limit",
    );
    for selection in [
        ModelContextSelection::Full { before_turn: None },
        ModelContextSelection::Through {
            before_turn: None,
            turn: producer,
        },
        ModelContextSelection::Prefix,
    ] {
        let model = store
            .model_context_with(session(), selection, project)
            .await
            .unwrap();
        assert_eq!(model.history.basis, basis);
        assert!(model.unprojected_suffix_after.is_none());
        assert_eq!(
            model.history.into_records(),
            [
                summary.clone(),
                middle.clone(),
                recent.clone(),
                annotation.clone()
            ]
        );
    }
    let mut replay = store
        .open_history_replay(session(), project, |_| Ok(0))
        .await
        .unwrap();
    let mut transcript = Vec::new();
    while let Some(records) = replay.next().await.unwrap() {
        transcript.extend(records);
    }
    assert_eq!(transcript, [first, middle, recent]);
}
