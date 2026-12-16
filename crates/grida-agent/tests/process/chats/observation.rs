//! GRIDA-SEC-004 — the observer releases its inference slot while waiting
//! and never takes control of a target.
use super::*;
use crate::lifecycle::task_basis;

#[path = "observation/held.rs"]
mod held;

async fn answer(client: &mut Client, id: &str, turn: &Value, request: &str, revision: &Value) {
    let pending = call(
        client,
        "_co.grida/session/questions",
        json!({"sessionId":id,"turnId":turn}),
    )
    .await;
    call(
        client,
        "_co.grida/session/answer-question",
        json!({
            "sessionId":id,"turnId":turn,"requestId":request,
            "expectedSessionRevision":revision,
            "expectedHistoryPosition":pending["historyPosition"],
            "expectedControlRevision":pending["controlRevision"],
            "waitId":pending["questions"][0]["waitId"],
            "answer":{"kind":"text","text":"Print."}
        }),
    )
    .await;
}

#[tokio::test]
async fn separate_questions_of_one_kind_in_one_turn_each_change_the_observation_once() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let mut endpoint = Endpoint::start(vec![
        Reply::Question("question"),
        Reply::Question("question"),
        Reply::Finished("Both answered."),
    ])
    .await;
    let mut client = start(
        &cwd.join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        false,
    )
    .await;
    let id = new_chat(&mut client, &cwd).await;
    let turn = submit(&mut client, &id, "questions", "Ask about both editions.").await;
    let mut cursor = Value::Null;
    for request in ["first-answer", "second-answer"] {
        endpoint.request().await;
        let pending = timeout(WAIT, async {
            loop {
                let view = snapshot(&mut client, &id).await;
                if view["current"]["inputNeeded"] == true {
                    break view;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let observed = query(
            &mut client,
            &cwd,
            json!({"action":"status","threadId":id,"afterCursor":cursor}),
        )
        .await;
        assert_eq!(observed["turnId"], turn["turnId"]);
        assert_eq!(observed["status"], "needsAnswer", "{observed}");
        assert_eq!(observed["wakeReason"], "actionableStatus", "{observed}");
        cursor = observed["cursor"].clone();
        let same = query(
            &mut client,
            &cwd,
            json!({"action":"status","threadId":id,"afterCursor":cursor}),
        )
        .await;
        assert_eq!(same["changed"], false, "{same}");
        assert!(same["wakeReason"].is_null());
        answer(
            &mut client,
            &id,
            &turn["turnId"],
            request,
            &pending["sessionRevision"],
        )
        .await;
    }
    endpoint.request().await;
    settled(&mut client, &id).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn a_decision_wakes_once_and_only_the_destination_can_resolve_it() {
    for approval in [false, true] {
        let root = TempDir::new().unwrap();
        let cwd = root.path().canonicalize().unwrap();
        let state = cwd.join("state");
        let (wait, targets) = action("wait_threads");
        let (again, repeated) = action("wait_threads");
        let (send, recipient) = action("send_message_to_thread");
        let (wait_for_input, matching) = action("wait_threads");
        let (finish, held) = tokio::sync::oneshot::channel();
        let decision = if approval {
            Reply::Tool(
                "create_thread",
                r#"{"message":"Needs explicit permission."}"#,
            )
        } else {
            Reply::Question("question")
        };
        let mut replies = vec![
            Reply::After(held, Box::new(Reply::Finished("Colour pass finished."))),
            decision,
            wait,
            again,
            Reply::Finished("Open Lighting."),
            send,
            Reply::Finished("Still needs a decision."),
        ];
        if approval {
            replies.push(wait_for_input);
        }
        replies.push(Reply::Finished("Decision received."));
        if approval {
            replies.push(Reply::Finished("Correction observed."));
        }
        let mut endpoint = Endpoint::start(replies).await;
        let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
        let caller = new_chat(&mut client, &cwd).await;
        let target = new_chat(&mut client, &cwd).await;
        let sibling = new_chat(&mut client, &cwd).await;
        let sibling_turn = submit(&mut client, &sibling, "colour", "Start the colour pass.").await;
        endpoint.request().await;
        let turn = submit(&mut client, &target, "decision", "Ask for a decision.").await;
        endpoint.request().await;
        let before = timeout(WAIT, async {
            loop {
                let view = snapshot(&mut client, &target).await;
                if view["current"]["inputNeeded"] == true {
                    break view;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let status = query(
            &mut client,
            &cwd,
            json!({"action":"status","threadId":target}),
        )
        .await;
        assert_eq!(
            status["status"],
            if approval {
                "needsApproval"
            } else {
                "needsAnswer"
            },
            "{status}"
        );
        targets
            .set(json!({"targets":[{"threadId":target},{"threadId":sibling}]}))
            .unwrap();
        repeated.set(json!({"targets":[{"threadId":target,"afterCursor":status["cursor"]},{"threadId":sibling}],"timeoutMs":120})).unwrap();
        submit(
            &mut client,
            &caller,
            "watch",
            "Wait for Lighting or Colour pass.",
        )
        .await;
        endpoint.request().await;
        let result = structured(&endpoint.request().await);
        assert_eq!(result["wake"]["reason"], "actionableStatus", "{result}");
        assert_eq!(result["wake"]["threadId"], target);
        assert_eq!(result["wake"]["turnId"], turn["turnId"]);
        let result = structured(&endpoint.request().await);
        assert!(result["wake"].is_null(), "{result}");
        assert_eq!(result["timedOut"], true);
        settled(&mut client, &caller).await;
        recipient
            .set(json!({"threadId":target,"message":"yes"}))
            .unwrap();
        let ask = submit(&mut client, &caller, "attempt", "Send yes.").await;
        endpoint.request().await;
        approve(&mut client, &caller, &ask["turnId"], "approve_once").await;
        let receipt = structured(&endpoint.request().await);
        settled(&mut client, &caller).await;
        let after = snapshot(&mut client, &target).await;
        assert_eq!(before["sessionRevision"], after["sessionRevision"]);
        assert_eq!(after["current"]["inputNeeded"], true);
        assert_eq!(after["current"]["turnId"], turn["turnId"]);
        if approval {
            held::assert_steered(&receipt, &turn["turnId"]);
            held::check_input(&mut client, &cwd, &receipt, false).await;
            held::check_transcript(&mut client, &cwd, &target, &[]).await;
            let unchanged = query(
                &mut client,
                &cwd,
                json!({"action":"status","threadId":target,"afterCursor":status["cursor"]}),
            )
            .await;
            assert_eq!(unchanged["status"], "needsApproval");
            assert_eq!(unchanged["changed"], false, "{unchanged}");
            assert!(unchanged["wakeReason"].is_null());
            matching
                .set(json!({"targets":[{
                    "threadId":target, "inputId":receipt["inputId"], "afterCursor":status["cursor"]
                }]}))
                .unwrap();
            submit(
                &mut client,
                &caller,
                "watch-correction",
                "Wait for this correction.",
            )
            .await;
            endpoint.request().await;
            tool_started(&mut client, "wait_threads").await;
            quiet_for(&mut endpoint, Duration::from_millis(100)).await;
            let action = approve(&mut client, &target, &turn["turnId"], "decline").await;
            assert_eq!(action["message"], "Needs explicit permission.");
        } else {
            assert_eq!(receipt["status"], "failed", "{receipt}");
            assert_eq!(receipt["error"], "chat_not_ready");
            answer(
                &mut client,
                &target,
                &turn["turnId"],
                "human",
                &after["sessionRevision"],
            )
            .await;
        }
        let resumed = endpoint.request().await;
        settled(&mut client, &target).await;
        if approval {
            held::check_release(&resumed, "permission_declined", &["yes"]);
            held::check_input(&mut client, &cwd, &receipt, true).await;
            held::check_transcript(&mut client, &cwd, &target, &["yes"]).await;
            let observed = structured(&endpoint.request().await);
            assert_eq!(observed["wake"]["reason"], "turnCompleted", "{observed}");
            assert_eq!(observed["wake"]["turnId"], turn["turnId"]);
            assert_eq!(observed["observations"][0]["inputMatched"], true);
            assert_eq!(
                observed["observations"][0]["lastAssistantMessage"],
                "Decision received."
            );
            settled(&mut client, &caller).await;
        } else {
            assert!(!resumed["messages"].to_string().contains("sourceChatId"));
        }
        assert_eq!(
            snapshot(&mut client, &sibling).await["current"]["turnId"],
            sibling_turn["turnId"]
        );
        finish.send(()).unwrap();
        settled(&mut client, &sibling).await;
        client.close().await;
        endpoint.done().await;
    }
}

#[tokio::test]
async fn snapshots_reject_self_and_duplicate_aliases_before_reading_any_target() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let (first, one) = action("wait_threads");
    let (second, two) = action("wait_threads");
    let mut endpoint = Endpoint::start(vec![first, second, Reply::Finished("Both refused.")]).await;
    let mut client = start(
        &cwd.join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        false,
    )
    .await;
    let a = new_chat(&mut client, &cwd).await;
    let b = new_chat(&mut client, &cwd).await;
    let owner = query(&mut client, &cwd, json!({"action":"list"})).await["ownerId"].clone();
    one.set(json!({"targets":[{"threadId":a,"cwd":cwd,"ownerId":owner}],"timeoutMs":0}))
        .unwrap();
    two.set(json!({"targets":[{"threadId":b},{"threadId":b,"cwd":cwd,"ownerId":owner}]}))
        .unwrap();
    submit(&mut client, &a, "invalid", "Test the wait boundaries.").await;
    endpoint.request().await;
    for _ in 0..2 {
        let result = results(&endpoint.request().await).last().unwrap();
        assert_eq!(result["status"], "failed", "{result}");
        assert!(result.to_string().contains("duplicate_or_self_chat"));
        assert!(!result.to_string().contains("observations"));
    }
    settled(&mut client, &a).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn a_snapshot_retains_all_eight_real_identities_under_escaped_output_pressure() {
    let root = TempDir::new().unwrap();
    let cwd = root
        .path()
        .canonicalize()
        .unwrap()
        .join("production/".repeat(44));
    std::fs::create_dir_all(&cwd).unwrap();
    let cwd = cwd.canonicalize().unwrap();
    let answer: &str = "\n🔧\\\"한".repeat(1000).leak();
    let (check, args) = action("wait_threads");
    let mut script = (0..8).map(|_| Reply::Finished(answer)).collect::<Vec<_>>();
    script.extend([check, Reply::Finished("All accounted for.")]);
    let mut endpoint = Endpoint::start(script).await;
    let mut client = start(
        &root.path().join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        false,
    )
    .await;
    let caller = new_chat(&mut client, &cwd).await;
    let mut targets = Vec::new();
    for i in 0..8 {
        let target = new_chat(&mut client, &cwd).await;
        let input = format!("answer-{i}-{}", "a".repeat(220));
        submit(&mut client, &target, &input, "Give an answer.").await;
        endpoint.request().await;
        settled(&mut client, &target).await;
        targets.push(json!({"threadId":target,"inputId":input}));
    }
    args.set(json!({"targets":targets,"timeoutMs":0})).unwrap();
    submit(&mut client, &caller, "check", "Check all eight.").await;
    endpoint.request().await;
    let reply = structured(&endpoint.request().await);
    assert!(serde_json::to_vec(&reply).unwrap().len() <= 8000);
    assert_eq!(reply["wake"]["reason"], "turnCompleted", "{reply}");
    assert_eq!(reply["observations"].as_array().unwrap().len(), 8);
    assert_eq!(reply["workspaces"].as_object().unwrap().len(), 1);
    for (index, target) in targets.iter().enumerate() {
        let row = &reply["observations"][index];
        assert_eq!(row["targetIndex"], index);
        assert_eq!(row["threadId"], target["threadId"]);
        assert_eq!(
            reply["workspaces"][row["ownerId"].as_str().unwrap()],
            json!(cwd)
        );
        assert!(row.get("inputId").is_none());
        assert_eq!(row["inputMatched"], true, "{row}");
        assert!(row["cursor"].is_string());
        assert!(row["turnId"].is_string());
        assert_eq!(row["truncated"], true);
        assert!(answer.starts_with(row["lastAssistantMessage"].as_str().unwrap()));
    }
    settled(&mut client, &caller).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn a_slow_snapshot_is_bounded_and_a_stale_owner_cannot_supply_a_fresh_answer() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let (check, first) = action("wait_threads");
    let (monitor, second) = action("wait_threads");
    let args = json!({"targets":[{"threadId":"other","ownerId":"current"}],"timeoutMs":0});
    first.set(args.clone()).unwrap();
    second.set(args).unwrap();
    let mut endpoint = Endpoint::start(vec![check, monitor, Reply::Finished("Unavailable.")]).await;
    let mut client = start(
        &cwd.join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        true,
    )
    .await;
    let caller = new_chat(&mut client, &cwd).await;
    submit(&mut client, &caller, "check", "Check twice.").await;
    endpoint.request().await;
    let slow = client.read_reply().await;
    assert_eq!(slow["params"]["request"]["query"]["action"], "status");
    let limit = Duration::from_secs(6);
    let timed = structured(
        &timeout(limit, endpoint.request())
            .await
            .expect("bounded collection"),
    );
    assert_eq!(timed["unobserved"][0]["threadId"], "other", "{timed}");
    assert_eq!(timed["timedOut"], true);
    assert!(timed["wake"].is_null());
    let next = client.read_reply().await;
    assert_ne!(slow["id"], next["id"]);
    let reply = json!({
        "cwd":cwd,"ownerId":"previous","threadId":"other","turnId":"old","cursor":"old",
        "status":"completed","wakeReason":"turnCompleted","lastAssistantMessage":"private decision"
    });
    client.respond(&next["id"], reply).await;
    let request = endpoint.request().await;
    assert!(!request.to_string().contains("private decision"));
    let denied = structured(&request);
    assert_eq!(denied["status"], "failed");
    assert_eq!(denied["errors"][0]["threadId"], "other");
    assert!(denied["wake"].is_null());
    settled(&mut client, &caller).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn the_first_finished_chat_wakes_the_caller_and_leaves_siblings_running() {
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let cwd = root.path().canonicalize().unwrap();
    let (finish_b, b_held) = tokio::sync::oneshot::channel();
    let (finish_c, c_held) = tokio::sync::oneshot::channel();
    let (wait, targets) = action("wait_threads");
    let mut endpoint = Endpoint::start(vec![
        Reply::After(b_held, Box::new(Reply::Finished("B finished."))),
        Reply::After(c_held, Box::new(Reply::Finished("C finished."))),
        wait,
        Reply::Finished("B is ready."),
    ])
    .await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
    let a = new_chat(&mut client, &cwd).await;
    let b = new_chat(&mut client, &cwd).await;
    let c = new_chat(&mut client, &cwd).await;
    targets
        .set(json!({"targets":[{"threadId":b},{"threadId":c}]}))
        .unwrap();
    let b_start = submit(&mut client, &b, "one", "Start B.").await;
    endpoint.request().await;
    let c_start = submit(&mut client, &c, "two", "Start C.").await;
    endpoint.request().await;
    submit(&mut client, &a, "watch", "Wait for the first chat.").await;
    endpoint.request().await;
    tool_started(&mut client, "wait_threads").await;
    quiet_for(&mut endpoint, Duration::from_millis(150)).await;
    finish_b.send(()).unwrap();
    let resumed = endpoint.request().await;
    let value = structured(&resumed);
    assert_eq!(value["wake"]["reason"], "turnCompleted", "{value}");
    assert_eq!(value["wake"]["threadId"], b);
    assert_eq!(value["wake"]["turnId"], b_start["turnId"]);
    assert_eq!(value["timedOut"], false);
    let rows = value["observations"].as_array().unwrap();
    let b_row = rows.iter().find(|x| x["threadId"] == b).unwrap();
    assert_eq!(b_row["lastAssistantMessage"], "B finished.");
    assert!(
        rows.iter()
            .any(|x| x["threadId"] == c && x["status"] == "running")
            || value["unobserved"]
                .as_array()
                .unwrap()
                .iter()
                .any(|x| x["threadId"] == c)
    );
    settled(&mut client, &a).await;
    assert_eq!(
        snapshot(&mut client, &c).await["current"]["turnId"],
        c_start["turnId"]
    );
    finish_c.send(()).unwrap();
    settled(&mut client, &c).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn snapshots_keep_each_error_and_never_promote_a_repeated_completion() {
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let cwd = root.path().canonicalize().unwrap();
    let (check, args) = action("wait_threads");
    let (again, repeated) = action("wait_threads");
    let (wait, brief) = action("wait_threads");
    let (failed, missing) = action("wait_threads");
    let mut endpoint = Endpoint::start(vec![
        Reply::Tool("list_threads", "{}"),
        Reply::Finished("Past answer."),
        check,
        again,
        wait,
        failed,
        Reply::Finished("Done."),
    ])
    .await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
    let a = new_chat(&mut client, &cwd).await;
    let b = new_chat(&mut client, &cwd).await;
    submit(&mut client, &b, "before", "Old request.").await;
    endpoint.request().await;
    endpoint.request().await;
    settled(&mut client, &b).await;
    let previous = query(&mut client, &cwd, json!({"action":"status","threadId":b})).await;
    args.set(json!({"targets":[{"threadId":"missing"},{"threadId":b}],"timeoutMs":0}))
        .unwrap();
    for (call, duration) in [(repeated, 0), (brief, 150)] {
        call.set(json!({
            "targets":[{"threadId":b,"inputId":"before","afterCursor":previous["cursor"]}],
            "timeoutMs":duration
        }))
        .unwrap();
    }
    missing
        .set(json!({"targets":[{"threadId":"missing"}],"timeoutMs":1_000}))
        .unwrap();
    submit(&mut client, &a, "check", "Check and follow the cursor.").await;
    endpoint.request().await;
    let first = structured(&endpoint.request().await);
    assert_eq!(first["errors"][0]["threadId"], "missing", "{first}");
    assert_eq!(first["wake"]["threadId"], b);
    assert_eq!(
        first["observations"][0]["lastAssistantMessage"],
        "Past answer."
    );
    assert_eq!(first["observations"][0]["lastTool"]["tool"], "list_threads");
    for _ in 0..2 {
        let follow = structured(&endpoint.request().await);
        let row = &follow["observations"][0];
        assert_eq!(row["cursor"], previous["cursor"], "{follow}");
        assert_eq!(row["changed"], false);
        assert_eq!(row["inputMatched"], true);
        assert!(row["lastAssistantMessage"].is_null(), "{row}");
        assert!(row["lastTool"].is_null(), "{row}");
        assert_eq!(follow["timedOut"], true);
        assert!(follow["wake"].is_null());
    }
    let last = structured(&endpoint.request().await);
    assert_eq!(last["status"], "failed", "{last}");
    assert_eq!(last["timedOut"], false);
    assert_eq!(last["errors"][0]["threadId"], "missing");
    settled(&mut client, &a).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn supervised_wait_finishes_unchanged_turns_without_abandoning_a_running_sibling() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let other = cwd.join("other");
    std::fs::create_dir(&other).unwrap();
    let finished = json!({
        "threadId":"finished","cwd":other,"ownerId":"studio","inputId":"correction","afterCursor":"seen"
    });
    let failed = json!({"threadId":"failed","afterCursor":"failed-before"});
    let wait = |args| Reply::Tools(vec![("wait_threads", args)]);
    let mut endpoint = Endpoint::start(vec![
        wait(json!({"targets":[finished],"timeoutMs":0})),
        wait(json!({"targets":[finished,failed]})),
        wait(json!({"targets":[finished,{"threadId":"sibling"}]})),
        Reply::Finished("The sibling needs a decision."),
    ])
    .await;
    let mut client = start(
        &cwd.join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        true,
    )
    .await;
    let caller = new_chat(&mut client, &cwd).await;
    submit(
        &mut client,
        &caller,
        "check",
        "Check the correction, then watch both chats.",
    )
    .await;
    endpoint.request().await;
    let unchanged = json!({
        "cwd":other,"threadId":"finished","ownerId":"studio","turnId":"old","cursor":"seen",
        "changed":false,"inputId":"correction","inputMatched":true,"inputPosition":3,
        "status":"completed","lastAssistantMessage":"Past answer.","truncated":true,
        "lastTool":{"id":"old-tool","tool":"list_threads"}
    });
    for count in 1..=2 {
        for _ in 0..count {
            let request = client.read_reply().await;
            let result = match request["params"]["request"]["query"]["threadId"].as_str() {
                Some("finished") => unchanged.clone(),
                Some("failed") => json!({
                    "cwd":cwd,"threadId":"failed","ownerId":"film","turnId":"earlier",
                    "cursor":"failed-before","changed":false,"status":"failed"
                }),
                _ => panic!("unexpected target: {request}"),
            };
            client.respond(&request["id"], result).await;
        }
        let follow = structured(
            &timeout(Duration::from_secs(5), endpoint.request())
                .await
                .expect("an unchanged terminal turn must not consume the deadline"),
        );
        let rows = follow["observations"].as_array().unwrap();
        assert_eq!(rows.len(), count);
        if count == 2 {
            assert_eq!(rows[1]["status"], "failed");
        }
        let row = &rows[0];
        assert_eq!(row["cursor"], "seen");
        assert_eq!(row["status"], "completed");
        assert_eq!(row["inputPosition"], 3);
        assert_eq!(row["changed"], false);
        assert!(row["lastAssistantMessage"].is_null() && row["lastTool"].is_null());
        assert!(row["truncated"].is_null());
        assert_eq!(follow["timedOut"], false);
        assert!(follow["wake"].is_null());
    }
    let running = json!({
        "cwd":cwd,"threadId":"sibling","ownerId":"film","turnId":"working","cursor":"running",
        "changed":true,"status":"running"
    });
    for _ in 0..2 {
        let request = client.read_reply().await;
        let result = match request["params"]["request"]["query"]["threadId"].as_str() {
            Some("finished") => unchanged.clone(),
            Some("sibling") => running.clone(),
            _ => panic!("unexpected target: {request}"),
        };
        client.respond(&request["id"], result).await;
    }
    quiet_for(&mut endpoint, Duration::from_millis(100)).await;
    for _ in 0..2 {
        let request = client.read_reply().await;
        if request["params"]["request"]["query"]["threadId"] == "finished" {
            client.respond(&request["id"], unchanged.clone()).await;
            continue;
        }
        let mut decision = running.clone();
        decision["cursor"] = json!("decision");
        decision["status"] = json!("needsApproval");
        decision["wakeReason"] = json!("actionableStatus");
        client.respond(&request["id"], decision).await;
        break;
    }
    let resumed = structured(&endpoint.request().await);
    assert_eq!(resumed["wake"]["reason"], "actionableStatus");
    assert_eq!(resumed["wake"]["threadId"], "sibling");
    assert!(!resumed.to_string().contains("Past answer."));
    settled(&mut client, &caller).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn a_queued_request_does_not_interrupt_but_a_caller_steer_does() {
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let cwd = root.path().canonicalize().unwrap();
    let (wait, args) = action("wait_threads");
    let mut endpoint = Endpoint::start(vec![
        wait,
        Reply::Finished("Updated."),
        Reply::Finished("Queued work."),
    ])
    .await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
    let a = new_chat(&mut client, &cwd).await;
    let b = new_chat(&mut client, &cwd).await;
    let before = query(&mut client, &cwd, json!({"action":"status","threadId":b})).await;
    assert_eq!(before["wakeReason"], "inactiveStatus");
    args.set(json!({"targets":[{"threadId":b,"afterCursor":before["cursor"]}]}))
        .unwrap();
    let started = submit(&mut client, &a, "wait", "Wait for activity.").await;
    endpoint.request().await;
    tool_started(&mut client, "wait_threads").await;
    call(
        &mut client,
        "_co.grida/session/enqueue",
        prompt_request(&a, "queued", "Queued work."),
    )
    .await;
    quiet_for(&mut endpoint, Duration::from_millis(125)).await;
    assert_eq!(
        crate::waits::steer(&mut client, &a, "New direction.").await["turnId"],
        started["turnId"]
    );
    let next = endpoint.request().await;
    assert!(next["messages"].to_string().contains("New direction."));
    assert_eq!(structured(&next)["status"], "input");
    assert!(
        endpoint.request().await["messages"]
            .to_string()
            .contains("Queued work.")
    );
    settled(&mut client, &a).await;
    assert_eq!(
        before,
        query(&mut client, &cwd, json!({"action":"status","threadId":b})).await
    );
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn an_approval_in_the_same_step_interrupts_observation_across_reopen() {
    // The order between these two concurrent tools is not guaranteed.
    // The pending decision must be actionable without waiting for a timeout.
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let cwd = root.path().canonicalize().unwrap();
    let args = std::sync::Arc::new(std::sync::OnceLock::<Value>::new());
    let blocked = args.clone();
    let mut endpoint = Endpoint::start(vec![
        Reply::Choose(Box::new(move |_| {
            Reply::Tools(vec![
                ("create_thread", json!({"message":"Do not create me."})),
                ("wait_threads", blocked.get().unwrap().clone()),
            ])
        })),
        Reply::Finished("Stopped waiting."),
    ])
    .await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
    let caller = new_chat(&mut client, &cwd).await;
    let target = new_chat(&mut client, &cwd).await;
    let before = query(
        &mut client,
        &cwd,
        json!({"action":"status","threadId":target}),
    )
    .await;
    args.set(
        json!({"targets":[{"threadId":target,"afterCursor":before["cursor"]}],"timeoutMs":10000}),
    )
    .unwrap();
    let turn = submit(
        &mut client,
        &caller,
        "ask",
        "Create one chat and wait for the other.",
    )
    .await;
    endpoint.request().await;
    tool_started(&mut client, "wait_threads").await;
    timeout(WAIT, async {
        loop {
            let state = snapshot(&mut client, &caller).await;
            if state["current"]["disposition"] == "suspended"
                && state["current"]["inputNeeded"] == true
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    client.close().await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
    load(&mut client, &cwd, &caller).await;
    quiet_for(&mut endpoint, Duration::from_millis(120)).await;
    approve(&mut client, &caller, &turn["turnId"], "decline").await;
    let resumed = endpoint.request().await;
    let outputs = results(&resumed).collect::<Vec<_>>();
    assert_eq!(outputs.len(), 2, "{outputs:?}");
    assert!(
        outputs.iter().any(|result| result["status"] == "cancelled"),
        "{outputs:?}"
    );
    assert!(
        outputs
            .iter()
            .any(|result| result["status"] == "failed"
                && result["content"][0] == "permission_declined"),
        "{outputs:?}"
    );
    settled(&mut client, &caller).await;
    assert_eq!(
        before,
        query(
            &mut client,
            &cwd,
            json!({"action":"status","threadId":target})
        )
        .await
    );
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn stop_and_pause_release_the_wait_and_reopening_does_not_rearm_it() {
    for stop in [true, false] {
        let root = TempDir::new().unwrap();
        let state = root.path().join("state");
        let cwd = root.path().canonicalize().unwrap();
        let (wait, args) = action("wait_threads");
        let mut replies = vec![wait];
        if !stop {
            replies.push(Reply::Finished("Interrupted."));
        }
        let mut endpoint = Endpoint::start(replies).await;
        let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
        let a = new_chat(&mut client, &cwd).await;
        let b = new_chat(&mut client, &cwd).await;
        let before = query(&mut client, &cwd, json!({"action":"status","threadId":b})).await;
        args.set(json!({"targets":[{"threadId":b,"afterCursor":before["cursor"]}]}))
            .unwrap();
        submit(&mut client, &a, "wait", "Observe.").await;
        endpoint.request().await;
        tool_started(&mut client, "wait_threads").await;
        let basis = snapshot(&mut client, &a).await;
        let method = if stop {
            "_co.grida/session/stop"
        } else {
            "_co.grida/session/pause"
        };
        call(&mut client, method, task_basis(&basis, &a, "control-wait")).await;
        timeout(WAIT, async {
            loop {
                let current = snapshot(&mut client, &a).await["current"].clone();
                if (stop && current.is_null()) || (!stop && current["disposition"] == "suspended") {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        client.close().await;
        let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
        load(&mut client, &cwd, &a).await;
        quiet_for(&mut endpoint, Duration::from_millis(120)).await;
        if !stop {
            let basis = snapshot(&mut client, &a).await;
            call(
                &mut client,
                "_co.grida/session/resume",
                json!({
                    "task":task_basis(&basis,&a,"recover-wait"),
                    "expectedEpoch":basis["current"]["epoch"],
                    "expectedJournalPosition":basis["current"]["journalPosition"]
                }),
            )
            .await;
            let resumed = timeout(Duration::from_secs(6), endpoint.request())
                .await
                .unwrap();
            let outputs = results(&resumed).collect::<Vec<_>>();
            assert_eq!(outputs.len(), 1);
            assert_eq!(outputs[0]["status"], "cancelled", "{outputs:?}");
            settled(&mut client, &a).await;
        }
        assert_eq!(
            before,
            query(&mut client, &cwd, json!({"action":"status","threadId":b})).await
        );
        client.close().await;
        endpoint.done().await;
    }
}

#[tokio::test]
#[ignore = "full two-minute wall-clock boundary, run in the native release checks"]
async fn the_default_two_minutes_produces_one_bounded_timeout() {
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let cwd = root.path().canonicalize().unwrap();
    let (wait, args) = action("wait_threads");
    let mut endpoint = Endpoint::start_protocol_with_wait(
        ProviderProtocol::OpenAiCompatible,
        vec![wait, Reply::Finished("No activity.")],
        Some(TEST_CREDENTIAL),
        Duration::from_secs(155),
    )
    .await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
    let a = new_chat(&mut client, &cwd).await;
    let b = new_chat(&mut client, &cwd).await;
    let before = query(&mut client, &cwd, json!({"action":"status","threadId":b})).await;
    args.set(json!({"targets":[{"threadId":b,"afterCursor":before["cursor"]}]}))
        .unwrap();
    let start = tokio::time::Instant::now();
    submit(&mut client, &a, "wait", "Observe until the deadline.").await;
    endpoint.request().await;
    tool_started(&mut client, "wait_threads").await;
    let result = structured(&endpoint.request().await);
    assert!((120..=140).contains(&start.elapsed().as_secs()));
    assert_eq!(result["timedOut"], true, "{result}");
    assert_eq!(result["observations"][0]["cursor"], before["cursor"]);
    assert!(result["wake"].is_null());
    settled(&mut client, &a).await;
    client.close().await;
    endpoint.done().await;
}
