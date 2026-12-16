use super::*;
use agent_kit_sessions::QueueAction;
use agent_kit_store_sqlite::{FollowUp, FollowUpOutcome};

async fn control(store: &SqliteStore, id: &str, action: SessionControl) -> ControlRequest {
    ControlRequest {
        id: change(id),
        session: session(),
        expected_revision: store.inspect(session()).await.unwrap().revision,
        action,
    }
}

fn ids(view: &agent_kit_sessions::SessionView) -> Vec<&str> {
    view.queued
        .iter()
        .map(|row| row.input.id.as_str())
        .collect()
}

async fn finish(owner: &ClaimedTurn) {
    commit(
        owner,
        "finished",
        vec![JournalAction::Settle(TurnOutcome {
            status: OutcomeStatus::Succeeded,
            account: None,
            evidence: vec![],
        })],
    )
    .await;
}

fn follow_up(id: &str) -> FollowUp {
    FollowUp {
        session: session(),
        input: submission(id, "correction"),
        expected_turn: Some(turn()),
        intent: Fingerprint::of("original content and settings").unwrap(),
    }
}

#[tokio::test]
async fn direct_admission_carries_the_existing_driver_snapshot_and_replays_one_claim() {
    use agent_kit_core::driver_state::{DriverStateChange, DriverStateRevision};

    let (directory, store) = store().await;
    let state = DriverStateChange {
        expected: DriverStateRevision(0),
        value: Some(payload("retained")),
    };
    let set = SessionControl::DriverState {
        change: state.clone(),
        turn: None,
    };
    store
        .control(control(&store, "set", set).await)
        .await
        .unwrap();
    let before = store.inspect(session()).await.unwrap();
    let input = submission("direct", "first");
    let request = ClaimRequest {
        id: change("claim-direct"),
        session: session(),
        expected_revision: before.revision,
        selection: TurnSelection::New {
            turn: turn(),
            inputs: vec![input.id.clone()],
        },
    };
    let start = || store.submit_and_claim_preserving_driver_state(request.clone(), input.clone());
    let (first, retry) = tokio::join!(start(), start());
    let (owner, observed) = match (first.unwrap(), retry.unwrap()) {
        (ClaimOutcome::Acquired(owner), ClaimOutcome::Existing(view))
        | (ClaimOutcome::Existing(view), ClaimOutcome::Acquired(owner)) => (owner, view),
        _ => panic!("one caller must receive the lease"),
    };
    assert_eq!(owner.inputs, std::slice::from_ref(&input));
    let claimed = store.inspect(session()).await.unwrap();
    assert_eq!(claimed.current, Some(observed));
    assert_eq!(claimed.driver_state, before.driver_state);
    assert_eq!(
        owner.lease.journal().load().await.unwrap().driver_state(),
        &before.driver_state
    );
    assert!(claimed.queued.is_empty());
    let accepted = store
        .input(session(), input.id.clone())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(accepted.position, 0);
    assert_eq!(
        accepted.disposition,
        InputDisposition::Claimed { turn: turn() }
    );
    // A matching claim ID cannot change the payload or add a state mutation.
    assert_error(
        store
            .submit_and_claim_preserving_driver_state(
                request.clone(),
                submission("direct", "changed"),
            )
            .await,
        ErrorKind::Conflict,
        "request_identity_reused",
    );
    assert_error(
        store
            .submit_and_claim(request.clone(), input.clone(), state)
            .await,
        ErrorKind::Conflict,
        "request_identity_reused",
    );
    finish(&owner).await;
    drop(owner);
    drop(store);
    let reopened = SqliteStore::open(directory.path().join("sessions.sqlite")).unwrap();
    let ClaimOutcome::Existing(settled) = reopened
        .submit_and_claim_preserving_driver_state(request, input)
        .await
        .unwrap()
    else {
        panic!("retry acquired a second lease");
    };
    assert_eq!(settled.binding.turn, turn());
    assert_eq!(settled.disposition, TurnDisposition::Settled);
    assert_eq!(
        reopened.inspect(session()).await.unwrap().driver_state,
        before.driver_state
    );
}

#[tokio::test]
async fn refused_direct_admission_never_queues_or_consumes_a_position() {
    let (_directory, store) = store().await;
    let input = submission("direct", "work");
    let start = |revision, selected| {
        store.submit_and_claim_preserving_driver_state(
            ClaimRequest {
                id: change("claim-direct"),
                session: session(),
                expected_revision: revision,
                selection: TurnSelection::New {
                    turn: TurnId::new("other").unwrap(),
                    inputs: vec![selected],
                },
            },
            input.clone(),
        )
    };
    let initial = store.inspect(session()).await.unwrap();
    assert_error(
        start(initial.revision, change("wrong")).await,
        ErrorKind::InvalidInput,
        "claim_submission_mismatch",
    );
    let pause = control(&store, "pause", SessionControl::PauseAdmission).await;
    store.control(pause).await.unwrap();
    let paused = store.inspect(session()).await.unwrap();
    assert_error(
        start(initial.revision, input.id.clone()).await,
        ErrorKind::Conflict,
        "stale_session_revision",
    );
    assert_error(
        start(paused.revision, input.id.clone()).await,
        ErrorKind::InvalidState,
        "session_admission_paused",
    );
    assert_eq!(store.inspect(session()).await.unwrap(), paused);
    let resume = control(&store, "resume", SessionControl::ResumeAdmission).await;
    store.control(resume).await.unwrap();
    let first = store
        .submit(session(), submission("first", "queued"))
        .await
        .unwrap();
    assert_eq!(first.position, 0);
    let queued = store.inspect(session()).await.unwrap();
    assert_error(
        start(queued.revision, input.id.clone()).await,
        ErrorKind::Conflict,
        "session_queue_waiting",
    );
    assert_eq!(store.inspect(session()).await.unwrap(), queued);
    let owner = claim(&store, "claim-first", vec![first.input]).await;
    let active = store.inspect(session()).await.unwrap();
    assert_error(
        start(active.revision, input.id.clone()).await,
        ErrorKind::Conflict,
        "session_turn_active",
    );
    assert_eq!(store.inspect(session()).await.unwrap(), active);
    finish(&owner).await;
    let next = store
        .submit(session(), submission("second", "edit"))
        .await
        .unwrap();
    assert_eq!(next.position, 1);
    let checkout = SessionControl::CheckoutQueued { input: next.input };
    store
        .control(control(&store, "edit", checkout).await)
        .await
        .unwrap();
    let held = store.inspect(session()).await.unwrap();
    assert_error(
        start(held.revision, input.id.clone()).await,
        ErrorKind::Conflict,
        "session_queue_waiting",
    );
    assert_eq!(store.inspect(session()).await.unwrap(), held);
    assert!(
        store
            .input(session(), input.id.clone())
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn direct_steering_skips_queue_capacity_and_replays_only_the_original_intent() {
    let (directory, store) = store().await;
    let initial = submission("root", "start");
    store.submit(session(), initial.clone()).await.unwrap();
    let owner = claim(&store, "claim-root", vec![initial.id.clone()]).await;
    for i in 0..256 {
        store
            .submit(session(), submission(&format!("queued-{i}"), "waiting"))
            .await
            .unwrap();
    }
    let before = store.inspect(session()).await.unwrap();
    let request = follow_up("update");
    let records = vec![history_message("update", "correction")];
    assert_error(
        store
            .queue_follow_up(request.clone(), Some("unavailable".into()))
            .await,
        ErrorKind::LimitExceeded,
        "session_queue_full",
    );
    // Failure to append rolls back both the acceptance and its transfer link.
    assert_error(
        store
            .try_steer_input(request.clone(), vec![], |_| Ok(true))
            .await,
        ErrorKind::InvalidInput,
        "empty_history_contribution",
    );
    assert!(
        store
            .input(session(), change("update"))
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        store
            .follow_up_receipt(session(), change("update"))
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(store.inspect(session()).await.unwrap(), before);
    let send = || store.try_steer_input(request.clone(), records.clone(), |_| Ok(true));
    let (first, retry) = tokio::join!(send(), send());
    let receipt = first.unwrap().unwrap();
    assert_eq!(retry.unwrap(), Some(receipt.clone()));
    assert_eq!(receipt.outcome, FollowUpOutcome::Steered { turn: turn() });
    assert_eq!(receipt.acceptance.position, 257);
    assert_eq!(
        store.inspect(session()).await.unwrap().queued,
        before.queued
    );
    assert_eq!(
        store.turn_submissions(session(), turn()).await.unwrap(),
        [initial]
    );
    finish(&owner).await;
    drop(owner);
    drop(store);

    let store = SqliteStore::open(directory.path().join("sessions.sqlite")).unwrap();
    let (input, recovered) = store
        .input_with_follow_up(session(), change("update"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        input.disposition,
        InputDisposition::Transferred { turn: turn() }
    );
    assert_eq!(recovered, Some(receipt.clone()));
    assert_eq!(
        store
            .transferred_input_ids(session(), turn())
            .await
            .unwrap(),
        [change("update")]
    );
    assert_eq!(
        store
            .try_steer_input(request.clone(), records.clone(), |_| unreachable!())
            .await
            .unwrap(),
        Some(receipt)
    );
    assert_eq!(store.history(session(), None).await.unwrap(), records);
    assert_error(
        store.submit(session(), request.input.clone()).await,
        ErrorKind::Conflict,
        "request_identity_reused",
    );
    for changed in [
        FollowUp {
            input: submission("update", "different"),
            ..request.clone()
        },
        FollowUp {
            expected_turn: None,
            ..request.clone()
        },
        FollowUp {
            expected_turn: Some(TurnId::new("another").unwrap()),
            ..request.clone()
        },
        FollowUp {
            intent: Fingerprint::of("different settings").unwrap(),
            ..request
        },
    ] {
        assert_error(
            store.queue_follow_up(changed, None).await,
            ErrorKind::Conflict,
            "request_identity_reused",
        );
    }
}

#[tokio::test]
async fn queue_intent_is_distinct_from_ordinary_submit_and_survives_replacement() {
    let (_directory, store) = store().await;
    let legacy = follow_up("legacy");
    store.submit(session(), legacy.input.clone()).await.unwrap();
    assert_error(
        store
            .try_steer_input(legacy.clone(), vec![], |_| unreachable!())
            .await,
        ErrorKind::Conflict,
        "request_identity_reused",
    );
    assert_error(
        store.queue_follow_up(legacy, None).await,
        ErrorKind::Conflict,
        "request_identity_reused",
    );

    let request = FollowUp {
        expected_turn: None,
        ..follow_up("new")
    };
    let receipt = store.queue_follow_up(request.clone(), None).await.unwrap();
    assert_eq!(receipt.outcome, FollowUpOutcome::Queued { reason: None });
    let replace = control(
        &store,
        "edit",
        SessionControl::ReplaceQueued {
            input: change("new"),
            replacement: submission("revised", "changed"),
        },
    )
    .await;
    store.control(replace).await.unwrap();
    assert_eq!(store.queue_follow_up(request, None).await.unwrap(), receipt);
    assert_eq!(
        ids(&store.inspect(session()).await.unwrap()),
        ["legacy", "revised"]
    );
}

#[tokio::test]
async fn held_inputs_bind_the_parked_wait_and_replay_in_acceptance_order() {
    let (_directory, store) = store().await;
    store
        .submit(session(), submission("root", "start"))
        .await
        .unwrap();
    let owner = claim(&store, "claim-root", vec![change("root")]).await;
    let wait = open_wait(&owner, "decision").await;
    let current = || store.inspect_turn(session(), turn());
    let running = current().await.unwrap();
    assert!(
        store
            .try_hold_input(follow_up("early"), running, |_| unreachable!())
            .await
            .unwrap()
            .is_none()
    );
    commit(&owner, "park", vec![JournalAction::Suspend]).await;
    drop(owner);
    let original = store.inspect(session()).await.unwrap();
    let parked = original.current.clone().unwrap();
    let hold = |id| store.try_hold_input(follow_up(id), parked.clone(), |_| Ok(true));
    let mut stale = parked.clone();
    stale.controls.revision.0 += 1;
    assert!(
        store
            .try_hold_input(follow_up("stale"), stale, |_| unreachable!())
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        store
            .try_hold_input(follow_up("wrong-wait"), parked.clone(), |_| Ok(false))
            .await
            .unwrap()
            .is_none()
    );
    let (first, repeated) = tokio::join!(hold("z"), hold("z"));
    let receipt = first.unwrap().unwrap();
    assert_eq!(Some(receipt.clone()), repeated.unwrap());
    let next = hold("a").await.unwrap().unwrap();
    assert_eq!(next.acceptance.position, receipt.acceptance.position + 1);
    assert_eq!(
        store
            .transferred_input_ids(session(), turn())
            .await
            .unwrap(),
        [change("z"), change("a")]
    );
    let view = store.inspect(session()).await.unwrap();
    assert_eq!(view, original);
    assert_eq!(view.current.as_ref(), Some(&parked));
    assert!(view.queued.is_empty());
    assert!(store.history(session(), None).await.unwrap().is_empty());
    store
        .control(ControlRequest {
            id: change("resolve"),
            session: session(),
            expected_revision: view.revision,
            action: SessionControl::Resolve {
                turn: turn(),
                expected: parked.controls.revision,
                wait,
                answer: payload("answer"),
            },
        })
        .await
        .unwrap();
    assert!(hold("late").await.unwrap().is_none());
    assert_eq!(hold("z").await.unwrap(), Some(receipt));
    assert!(
        store
            .input(session(), change("late"))
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn held_transfers_have_a_separate_bound_and_replay_even_at_capacity() {
    let (_directory, store) = store().await;
    store
        .submit(session(), submission("root", "start"))
        .await
        .unwrap();
    let owner = claim(&store, "claim-root", vec![change("root")]).await;
    open_wait(&owner, "decision").await;
    commit(&owner, "park", vec![JournalAction::Suspend]).await;
    drop(owner);
    let parked = store.inspect_turn(session(), turn()).await.unwrap();
    let hold = |id| store.try_hold_input(follow_up(id), parked.clone(), |_| Ok(true));
    let first = hold("first").await.unwrap().unwrap();
    for index in 1..256 {
        let request = follow_up(&format!("addition-{index}"));
        assert!(
            store
                .try_hold_input(request, parked.clone(), |_| Ok(true))
                .await
                .unwrap()
                .is_some()
        );
    }
    assert_eq!(
        hold("overflow").await.unwrap_err().code,
        "turn_transfer_limit"
    );
    assert_eq!(hold("first").await.unwrap().as_ref(), Some(&first));
    let ordinary = store
        .submit(session(), submission("ordinary", "next"))
        .await
        .unwrap();
    assert_eq!(ordinary.position, first.acceptance.position + 256);
}

#[tokio::test]
async fn follow_up_rechecks_journal_only_waits_and_preserves_fallback_after_transfer() {
    let (directory, store) = store().await;
    store
        .submit(session(), submission("root", "start"))
        .await
        .unwrap();
    let owner = claim(&store, "claim-root", vec![change("root")]).await;
    let request = follow_up("blocked");
    let revision = store.inspect(session()).await.unwrap().revision;
    let wait = open_wait(&owner, "decision").await;
    let records = vec![history_message("blocked", "correction")];
    let result = store
        .try_steer_input(request.clone(), records.clone(), |state| {
            Ok(!state.waits().values().any(|w| w.is_pending()))
        })
        .await
        .unwrap();
    assert!(result.is_none());
    assert_eq!(store.inspect(session()).await.unwrap().revision, revision);
    assert!(
        store
            .input(session(), change("blocked"))
            .await
            .unwrap()
            .is_none()
    );
    assert!(store.history(session(), None).await.unwrap().is_empty());
    answer(&owner, &wait).await;

    store
        .control(control(&store, "pause", SessionControl::PauseAdmission).await)
        .await
        .unwrap();
    let reason = Some("blocked".to_string());
    let receipt = store
        .queue_follow_up(request.clone(), reason.clone())
        .await
        .unwrap();
    assert_eq!(receipt.outcome, FollowUpOutcome::Queued { reason });
    let view = store.inspect(session()).await.unwrap();
    assert!(view.admission_paused);
    assert_eq!(ids(&view), ["blocked"]);
    let transfer = control(
        &store,
        "transfer",
        SessionControl::TransferQueued {
            input: change("blocked"),
            turn: turn(),
            expected: owner
                .lease
                .journal()
                .load()
                .await
                .unwrap()
                .controls()
                .revision,
            records: records.clone(),
        },
    )
    .await;
    store.control(transfer).await.unwrap();
    finish(&owner).await;
    drop(owner);
    drop(store);
    let store = SqliteStore::open(directory.path().join("sessions.sqlite")).unwrap();
    let (input, recovered) = store
        .input_with_follow_up(session(), change("blocked"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        input.disposition,
        InputDisposition::Transferred { turn: turn() }
    );
    assert_eq!(recovered, Some(receipt.clone()));
    assert_eq!(
        store
            .try_steer_input(request, records.clone(), |_| unreachable!())
            .await
            .unwrap(),
        Some(receipt)
    );
    assert_eq!(store.history(session(), None).await.unwrap(), records);
    assert!(store.inspect(session()).await.unwrap().queued.is_empty());
}

#[tokio::test]
async fn direct_steering_requires_an_unpaused_owned_turn() {
    use agent_kit_core::turn::ControlDirective;
    let (_directory, store) = store().await;
    store
        .submit(session(), submission("root", "start"))
        .await
        .unwrap();
    let owner = claim(&store, "claim-root", vec![change("root")]).await;
    let send = || {
        store.try_steer_input(
            follow_up("update"),
            vec![history_message("update", "correction")],
            |_| unreachable!(),
        )
    };
    commit(
        &owner,
        "pause",
        vec![JournalAction::Control(ControlDirective::Pause)],
    )
    .await;
    assert!(send().await.unwrap().is_none());
    commit(
        &owner,
        "resume",
        vec![JournalAction::Control(ControlDirective::Resume)],
    )
    .await;
    drop(owner);
    assert!(send().await.unwrap().is_none());
    assert!(
        store
            .input(session(), change("update"))
            .await
            .unwrap()
            .is_none()
    );
    assert!(store.history(session(), None).await.unwrap().is_empty());
}

#[tokio::test]
async fn follow_up_and_settlement_cannot_both_win_the_same_journal_position() {
    let (_directory, store) = store().await;
    store
        .submit(session(), submission("root", "start"))
        .await
        .unwrap();
    let owner = claim(&store, "claim-root", vec![change("root")]).await;
    let state = owner.lease.journal().load().await.unwrap();
    let close = JournalChange::new(
        change("close"),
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
    let request = follow_up("update");
    let records = vec![history_message("update", "correction")];
    let (steered, closed) = tokio::join!(
        store.try_steer_input(request.clone(), records.clone(), |_| Ok(true)),
        owner.lease.journal().commit(close),
    );
    if let Some(receipt) = steered.unwrap() {
        assert_error(closed, ErrorKind::Conflict, "stale_journal_change");
        assert_eq!(receipt.outcome, FollowUpOutcome::Steered { turn: turn() });
        assert_eq!(store.history(session(), None).await.unwrap(), records);
        finish(&owner).await;
        assert!(store.inspect(session()).await.unwrap().queued.is_empty());
    } else {
        closed.unwrap();
        assert!(
            store
                .follow_up_receipt(session(), change("update"))
                .await
                .unwrap()
                .is_none()
        );
        store
            .queue_follow_up(request, Some("closed".into()))
            .await
            .unwrap();
        assert_eq!(ids(&store.inspect(session()).await.unwrap()), ["update"]);
        assert!(store.history(session(), None).await.unwrap().is_empty());
    }
}

#[tokio::test]
async fn follow_up_never_retargets_and_cannot_be_claimed_twice() {
    let (directory, store) = store().await;
    store
        .submit(session(), submission("root", "start"))
        .await
        .unwrap();
    let owner = claim(&store, "claim-root", vec![change("root")]).await;
    let request = FollowUp {
        expected_turn: Some(TurnId::new("older").unwrap()),
        ..follow_up("update")
    };
    assert!(
        store
            .try_steer_input(
                request.clone(),
                vec![history_message("update", "correction")],
                |_| unreachable!()
            )
            .await
            .unwrap()
            .is_none()
    );
    finish(&owner).await;
    drop(owner);
    let receipt = store
        .queue_follow_up(request.clone(), Some("closed".into()))
        .await
        .unwrap();
    let claim = ClaimRequest {
        id: change("next"),
        session: session(),
        expected_revision: store.inspect(session()).await.unwrap().revision,
        selection: TurnSelection::New {
            turn: TurnId::new("next").unwrap(),
            inputs: vec![change("update")],
        },
    };
    let (retry, claimed) = tokio::join!(
        store.queue_follow_up(request.clone(), Some("changed".into())),
        store.claim(claim)
    );
    assert_eq!(retry.unwrap(), receipt);
    let ClaimOutcome::Acquired(owner) = claimed.unwrap() else {
        panic!("expected one new owner")
    };
    finish(&owner).await;
    drop(owner);
    drop(store);
    let store = SqliteStore::open(directory.path().join("sessions.sqlite")).unwrap();
    assert_eq!(
        store
            .follow_up_receipt(session(), change("update"))
            .await
            .unwrap(),
        Some(receipt.clone())
    );
    assert_eq!(store.queue_follow_up(request, None).await.unwrap(), receipt);
    assert!(store.inspect(session()).await.unwrap().queued.is_empty());
}

#[tokio::test]
async fn checkout_and_admission_cannot_win_the_same_revision() {
    let (_directory, store) = store().await;
    store
        .submit(session(), submission("a", "first"))
        .await
        .unwrap();
    let request = control(
        &store,
        "edit",
        SessionControl::CheckoutQueued { input: change("a") },
    )
    .await;
    let claim = ClaimRequest {
        id: change("claim-a"),
        session: session(),
        expected_revision: request.expected_revision,
        selection: TurnSelection::New {
            turn: turn(),
            inputs: vec![change("a")],
        },
    };
    let (checked_out, claimed) = tokio::join!(store.control(request), store.claim(claim));
    assert_ne!(checked_out.is_ok(), claimed.is_ok());
    let view = store.inspect(session()).await.unwrap();
    assert!(view.queued.is_empty());
    if checked_out.is_ok() {
        assert_error(claimed, ErrorKind::Conflict, "stale_session_revision");
        assert!(view.current.is_none());
        assert!(view.checkout.is_some());
        let claim = ClaimRequest {
            id: change("claim-with-held-input"),
            session: session(),
            expected_revision: view.revision,
            selection: TurnSelection::New {
                turn: turn(),
                inputs: vec![change("a")],
            },
        };
        assert_error(
            store.claim(claim).await,
            ErrorKind::Conflict,
            "input_not_queued",
        );
    } else {
        assert_error(checked_out, ErrorKind::Conflict, "stale_session_revision");
        assert!(view.current.is_some());
        assert!(view.checkout.is_none());
    }
}

#[tokio::test]
async fn checked_out_input_survives_other_work_and_reinserts_in_its_reserved_position() {
    let (directory, store) = store().await;
    let a = submission("a", "first");
    let b = submission("b", "second");
    let c = submission("c", "third");
    for input in [&a, &b, &c] {
        store.submit(session(), input.clone()).await.unwrap();
    }
    let checkout = control(
        &store,
        "edit",
        SessionControl::CheckoutQueued {
            input: b.id.clone(),
        },
    )
    .await;
    let receipt = store.control(checkout.clone()).await.unwrap();
    let view = store.inspect(session()).await.unwrap();
    assert_eq!(ids(&view), ["a", "c"]);
    let held = view.checkout.unwrap();
    assert_eq!(held.input, b);
    assert_eq!(
        held.disposition,
        InputDisposition::CheckedOut {
            checkout: checkout.id.clone()
        }
    );
    let withdraw = control(
        &store,
        "not-waiting",
        SessionControl::WithdrawQueued {
            input: b.id.clone(),
        },
    )
    .await;
    assert_error(
        store.control(withdraw).await,
        ErrorKind::Conflict,
        "input_not_queued",
    );
    let claim = claim(&store, "claim-a", vec![a.id.clone()]).await;
    finish(&claim).await;
    drop(claim);
    store
        .submit(session(), submission("d", "fourth"))
        .await
        .unwrap();
    let reorder = control(
        &store,
        "move-d",
        SessionControl::ReorderQueued {
            inputs: vec![change("d"), c.id.clone()],
        },
    )
    .await;
    store.control(reorder).await.unwrap();
    drop(store);

    let reopened = SqliteStore::open(directory.path().join("sessions.sqlite")).unwrap();
    let view = reopened.inspect(session()).await.unwrap();
    assert_eq!(ids(&view), ["d", "c"]);
    assert_eq!(view.checkout.unwrap().input, b);
    assert_eq!(reopened.control(checkout.clone()).await.unwrap(), receipt);
    assert_eq!(
        reopened
            .queue_action_receipt(session(), checkout.id.clone())
            .await
            .unwrap(),
        Some(receipt)
    );
    let replacement = submission("b-revised", "revised second");
    let reinsert = ControlRequest {
        id: change("save"),
        session: session(),
        expected_revision: checkout.expected_revision,
        action: SessionControl::ReinsertQueued {
            checkout: checkout.id.clone(),
            replacement: Some(replacement.clone()),
        },
    };
    let receipt = reopened.control(reinsert.clone()).await.unwrap();
    let view = reopened.inspect(session()).await.unwrap();
    assert_eq!(ids(&view), ["b-revised", "d", "c"]);
    assert!(view.checkout.is_none());
    assert_eq!(
        receipt.queue_action,
        Some(QueueAction::Reinserted {
            checkout: checkout.id,
            input: replacement.id.clone()
        })
    );
    let original = reopened
        .input(session(), b.id.clone())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(original.input, b);
    assert_eq!(
        original.disposition,
        InputDisposition::Superseded {
            replacement: replacement.id
        }
    );
    drop(reopened);

    let reopened = SqliteStore::open(directory.path().join("sessions.sqlite")).unwrap();
    assert_eq!(
        reopened
            .queue_action_receipt(session(), reinsert.id.clone())
            .await
            .unwrap(),
        Some(receipt.clone())
    );
    assert_eq!(reopened.control(reinsert).await.unwrap(), receipt);
}

#[tokio::test]
async fn checkout_reserves_capacity_and_can_restore_its_exact_original() {
    let (_directory, store) = store().await;
    let original = submission("preserve", "immutable accepted content");
    let acceptance = store.submit(session(), original.clone()).await.unwrap();
    for index in 0..255 {
        let input = submission(&format!("queued-{index}"), "waiting");
        store.submit(session(), input).await.unwrap();
    }
    let checkout = control(
        &store,
        "edit",
        SessionControl::CheckoutQueued {
            input: original.id.clone(),
        },
    )
    .await;
    store.control(checkout.clone()).await.unwrap();
    let extra = submission("extra", "no capacity");
    assert_error(
        store.submit(session(), extra).await,
        ErrorKind::LimitExceeded,
        "session_queue_full",
    );
    let another_checkout = control(
        &store,
        "second-edit",
        SessionControl::CheckoutQueued {
            input: change("queued-0"),
        },
    )
    .await;
    assert_error(
        store.control(another_checkout).await,
        ErrorKind::Conflict,
        "queue_checkout_open",
    );
    let mut restore = control(
        &store,
        "restore",
        SessionControl::ReinsertQueued {
            checkout: checkout.id,
            replacement: None,
        },
    )
    .await;
    let receipt = store.control(restore.clone()).await.unwrap();
    restore.expected_revision = receipt.revision;
    assert_eq!(store.control(restore.clone()).await.unwrap(), receipt);
    if let SessionControl::ReinsertQueued { replacement, .. } = &mut restore.action {
        *replacement = Some(submission("replacement", "different intent"));
    }
    assert_error(
        store.control(restore).await,
        ErrorKind::Conflict,
        "request_identity_reused",
    );
    let view = store.inspect(session()).await.unwrap();
    assert!(view.checkout.is_none());
    assert_eq!(view.queued.len(), 256);
    assert_eq!(view.queued[0].position, acceptance.position);
    assert_eq!(view.queued[0].input, original);
}

#[tokio::test]
async fn queued_transfer_is_atomic_and_replays_after_settlement_and_restart() {
    let (directory, store) = store().await;
    let initial = submission("root", "active");
    let queued = submission("followup", "steer");
    let unaccepted = submission("later", "keep waiting");
    for input in [&initial, &queued, &unaccepted] {
        store.submit(session(), input.clone()).await.unwrap();
    }
    let owner = claim(&store, "claim-root", vec![initial.id.clone()]).await;
    let state = owner.lease.journal().load().await.unwrap();
    let records = vec![history_message("steer", "new direction")];
    let mut transfer = control(
        &store,
        "transfer",
        SessionControl::TransferQueued {
            input: queued.id.clone(),
            turn: turn(),
            expected: ControlRevision(state.controls().revision.0 + 1),
            records: records.clone(),
        },
    )
    .await;
    // The store attempts both changes together. A failed journal precondition
    // keeps the source and the recipient untouched and writes no receipt.
    let error = store.control(transfer.clone()).await.unwrap_err();
    assert_eq!(error.kind, ErrorKind::Conflict);
    assert!(
        store
            .queue_action_receipt(session(), transfer.id.clone())
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        ids(&store.inspect(session()).await.unwrap()),
        ["followup", "later"]
    );
    assert!(
        owner
            .lease
            .journal()
            .load()
            .await
            .unwrap()
            .history()
            .records()
            .is_empty()
    );
    if let SessionControl::TransferQueued { expected, .. } = &mut transfer.action {
        *expected = state.controls().revision;
    }
    let receipt = store.control(transfer.clone()).await.unwrap();
    assert_eq!(
        receipt.queue_action,
        Some(QueueAction::Transferred {
            input: queued.id.clone(),
            turn: turn()
        })
    );
    assert_eq!(ids(&store.inspect(session()).await.unwrap()), ["later"]);
    assert_eq!(
        store.turn_submissions(session(), turn()).await.unwrap(),
        vec![initial]
    );
    assert_eq!(
        owner
            .lease
            .journal()
            .load()
            .await
            .unwrap()
            .history()
            .records(),
        records
    );
    finish(&owner).await;
    drop(owner);
    let too_late = control(
        &store,
        "too-late",
        SessionControl::TransferQueued {
            input: unaccepted.id.clone(),
            turn: turn(),
            expected: state.controls().revision,
            records: vec![history_message("late", "do not transfer")],
        },
    )
    .await;
    assert_error(
        store.control(too_late).await,
        ErrorKind::Conflict,
        "active_turn_mismatch",
    );
    drop(store);

    let reopened = SqliteStore::open(directory.path().join("sessions.sqlite")).unwrap();
    assert_eq!(
        reopened
            .queue_action_receipt(session(), transfer.id.clone())
            .await
            .unwrap(),
        Some(receipt.clone())
    );
    assert_eq!(reopened.control(transfer).await.unwrap(), receipt);
    assert_eq!(reopened.history(session(), None).await.unwrap(), records);
    let transferred = reopened
        .input(session(), queued.id.clone())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(transferred.input, queued);
    assert_eq!(
        transferred.disposition,
        InputDisposition::Transferred { turn: turn() }
    );
    assert_eq!(ids(&reopened.inspect(session()).await.unwrap()), ["later"]);
}

#[tokio::test]
async fn version_five_queued_inputs_and_control_receipts_survive_the_additive_upgrade() {
    let (directory, store) = store().await;
    let path = directory.path().join("sessions.sqlite");
    let queued = submission("old", "retained before upgrade");
    let acceptance = store.submit(session(), queued.clone()).await.unwrap();
    let pause = control(&store, "old-pause", SessionControl::PauseAdmission).await;
    let receipt = store.control(pause.clone()).await.unwrap();
    drop(store);

    // Version 6 only adds these schema objects, so removing them from a
    // database before any new controls produces the original version 5 layout.
    let old = rusqlite::Connection::open(&path).unwrap();
    old.execute_batch(
        "DROP VIEW runnable_queue;
         DROP TABLE queue_transfers;
         DROP TABLE queue_checkouts;
         PRAGMA user_version=5;",
    )
    .unwrap();
    drop(old);

    let upgraded = SqliteStore::open(path).unwrap();
    let view = upgraded.inspect(session()).await.unwrap();
    assert!(view.admission_paused);
    assert_eq!(view.revision, receipt.revision);
    assert_eq!(view.queued[0].input, queued);
    assert!(view.checkout.is_none());
    assert_eq!(
        upgraded.submit(session(), queued).await.unwrap(),
        acceptance
    );
    assert_eq!(upgraded.control(pause).await.unwrap(), receipt);
}
