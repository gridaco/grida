//! GRIDA-SEC-004 — delivery is distinct from a person's queued submission,
//! even when the text and the caller-assigned request ID are identical.
use super::*;
use crate::lifecycle::{queue_basis, queue_ids, task_basis};

pub(super) fn checked_workspace() -> crate::approvals::Fixture {
    let fixture = crate::approvals::Fixture::new(true);
    crate::hooks::lifecycle_hooks(&fixture, &[("check", "before_input", "required", None, "")]);
    let mut profile: Value =
        serde_json::from_slice(&std::fs::read(&fixture.profile).unwrap()).unwrap();
    // Only the rejected marker triggers denial. Never evaluate any input.
    profile["hooks"][0]["arguments"] = json!([
        "-c",
        r#"
        IFS= read -r event || :
        case "$event" in
            *pending-marker*)
                until [ -f ./release-input ]; do /bin/sleep 0.05; done
                printf '%s' '{"decision":"deny","reason":"Choose another request."}' ;;
            *rejected-marker*) printf '%s' '{"decision":"deny","reason":"Choose another request."}' ;;
            *) printf '%s' '{"decision":"allow"}' ;;
        esac
    "#
    ]);
    std::fs::write(&fixture.profile, serde_json::to_vec(&profile).unwrap()).unwrap();
    fixture
}

#[tokio::test]
#[ignore = "requires a provisioned native sandbox helper"]
async fn unchecked_content_cannot_supply_a_title_a_preview_a_peer_read_or_a_side_seed() {
    let fixture = checked_workspace();
    let cwd = &fixture.primary;
    let mut endpoint = Endpoint::start(vec![Reply::Finished("No shared instructions.")]).await;
    let process = fixture
        .process(&endpoint.url, "serve")
        .args(["--stdio", "--chat-titles"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut client = connect(Client::from_child(process), std::slice::from_ref(cwd), true).await;
    let id = new_chat(&mut client, cwd).await;
    let mut input = prompt_request(&id, "first", "pending-marker");
    input["initialTitle"] = json!("pending-marker");
    let admitted = call(&mut client, SUBMIT, input).await;
    timeout(WAIT, async {
        loop {
            let local = call(
                &mut client,
                "_co.grida/session/history",
                json!({"sessionId":id}),
            )
            .await;
            if local["messages"].to_string().contains("pending-marker") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    for action in [
        json!({"action":"read","threadId":id}),
        json!({"action":"list"}),
    ] {
        let value = query(&mut client, cwd, action).await;
        assert!(value.to_string().contains(&id));
        assert!(!value.to_string().contains("pending-marker"), "{value}");
    }
    let side = call(
        &mut client,
        "_co.grida/side-chat/open",
        json!({"sessionId":id}),
    )
    .await;
    let child = side["sideChatId"].as_str().unwrap();
    let current = snapshot(&mut client, &id).await;
    assert_eq!(current["current"]["turnId"], admitted["turnId"]);
    std::fs::write(cwd.join("release-input"), []).unwrap();
    settled(&mut client, &id).await;
    submit(&mut client, child, "continue", "What was shared?").await;
    let copied = endpoint.request().await;
    assert!(copied["messages"].to_string().contains("What was shared?"));
    assert!(!copied["messages"].to_string().contains("pending-marker"));
    settled(&mut client, child).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
#[ignore = "requires a provisioned native sandbox helper"]
async fn a_rejected_human_input_is_consumed_once_and_the_following_request_runs() {
    let fixture = checked_workspace();
    let (release, held) = tokio::sync::oneshot::channel();
    let mut endpoint = Endpoint::start(vec![
        Reply::Release("Ready.", held),
        Reply::Finished("Allowed request ran."),
        Reply::Finished("Only allowed context."),
        Reply::Finished("Branch checked."),
        Reply::Finished("Allowed task continued."),
    ])
    .await;
    let mut command = fixture.process(&endpoint.url, "serve");
    let process = command
        .arg("--stdio")
        .arg("--chat-titles")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let cwd = &fixture.primary;
    let mut client = connect(Client::from_child(process), std::slice::from_ref(cwd), true).await;
    let id = new_chat(&mut client, cwd).await;
    submit(&mut client, &id, "seed", "Prepare.").await;
    endpoint.request().await;
    let request = |name: &str| json!({"cwd":cwd,"requestId":name,"write":{"action":"send","threadId":id,"message":name}});
    let rejected = request("rejected-marker");
    let receipt = deliver(&mut client, &rejected).await;
    assert_eq!(receipt["disposition"], "queued", "{receipt}");
    let allowed = deliver(&mut client, &request("carry-on")).await;
    assert_eq!(allowed["disposition"], "queued", "{allowed}");
    release.send(()).unwrap();
    let next = endpoint.request().await;
    assert!(next["messages"].to_string().contains("carry-on"));
    assert!(!next["messages"].to_string().contains("rejected-marker"));
    settled(&mut client, &id).await;
    assert_eq!(receipt, call(&mut client, COMMIT, rejected).await);
    assert_eq!(status(&mut client, cwd, &id, &receipt).await["stale"], true);
    assert_eq!(
        status(&mut client, cwd, &id, &allowed).await["inputMatched"],
        true
    );
    assert!(queue_ids(&snapshot(&mut client, &id).await).is_empty());
    let local = call(
        &mut client,
        "_co.grida/session/history",
        json!({"sessionId":id}),
    )
    .await;
    assert!(local["messages"].to_string().contains("rejected-marker"));
    let peer = query(
        &mut client,
        cwd,
        json!({"action":"read","threadId":id,"turnLimit":10,"includeOutputs":true}),
    )
    .await;
    assert!(peer.to_string().contains("carry-on"));
    assert!(!peer.to_string().contains("rejected-marker"));
    let side = call(
        &mut client,
        "_co.grida/side-chat/open",
        json!({"sessionId":id}),
    )
    .await;
    let child = side["sideChatId"].as_str().unwrap();
    submit(&mut client, child, "check", "What was requested?").await;
    let copied = endpoint.request().await;
    assert!(copied["messages"].to_string().contains("carry-on"));
    assert!(!copied["messages"].to_string().contains("rejected-marker"));
    settled(&mut client, child).await;
    let fork = call(
        &mut client,
        "_co.grida/session/fork",
        json!({
            "sessionId":id,"requestId":"fork","expectedHistory":local["basis"],
            "anchor":local["latestAnchor"]
        }),
    )
    .await;
    let branch = fork["sessionId"].as_str().unwrap();
    load(&mut client, cwd, branch).await;
    submit(&mut client, branch, "check", "Check the branch.").await;
    let copied = endpoint.request().await;
    assert!(copied["messages"].to_string().contains("carry-on"));
    assert!(!copied["messages"].to_string().contains("rejected-marker"));
    settled(&mut client, branch).await;
    client.close().await;

    let process = command.spawn().unwrap();
    let mut client = connect(Client::from_child(process), std::slice::from_ref(cwd), true).await;
    load(&mut client, cwd, &id).await;
    submit(&mut client, &id, "continue", "Continue.").await;
    let resumed = endpoint.request().await;
    assert!(resumed["messages"].to_string().contains("carry-on"));
    assert!(!resumed["messages"].to_string().contains("rejected-marker"));
    settled(&mut client, &id).await;
    client.close().await;
    endpoint.done().await;
}

async fn deliver(client: &mut Client, mutation: &Value) -> Value {
    let prepared = call(client, PREPARE, mutation.clone()).await;
    assert_eq!(prepared["status"], "prepared", "{prepared}");
    call(client, COMMIT, mutation.clone()).await
}

fn human(mutation: &Value) -> Value {
    let mut submission = mutation.clone();
    submission.as_object_mut().unwrap().remove("origin");
    submission
}

async fn race(client: &mut Client, first: &Value, second: &Value) -> [Value; 2] {
    let a = client.send(COMMIT, first.clone()).await;
    let b = client.send(COMMIT, second.clone()).await;
    let mut replies = [client.read_reply().await, client.read_reply().await];
    replies.sort_by_key(|v| v["id"].as_u64());
    assert_eq!(replies[0]["id"], a);
    assert_eq!(replies[1]["id"], b);
    replies.map(|mut v| {
        assert!(v.get("result").is_some(), "{v}");
        v["result"].take()
    })
}

#[tokio::test]
async fn plan_can_research_other_chats_but_cannot_send_or_accept_a_correction() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let (finish, held) = tokio::sync::oneshot::channel();
    let mut endpoint = Endpoint::start(vec![Reply::After(
        held,
        Box::new(Reply::Finished("Plan ready.")),
    )])
    .await;
    let mut client = start(
        &cwd.join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        true,
    )
    .await;
    let id = new_chat(&mut client, &cwd).await;
    let mut input = prompt_request(&id, "plan", "Only propose a plan.");
    input["operatingRegime"] = json!("plan");
    let turn = call(&mut client, SUBMIT, input).await;
    let inference = endpoint.request().await;
    let offers = |name: &str| {
        inference["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["function"]["name"] == name)
    };
    for name in ["list_threads", "read_thread", "wait_threads"] {
        assert!(offers(name), "{name}");
    }
    assert!(!offers("create_thread"));
    assert!(!offers("send_message_to_thread"));
    let peer = settings::peer(
        &cwd,
        "attempt",
        json!({"action":"send","threadId":id,"message":"Depart from that plan."}),
    );
    let receipt = deliver(&mut client, &peer).await;
    assert_eq!(receipt["status"], "failed", "{receipt}");
    assert_eq!(receipt["error"], "chat_not_ready");
    let view = snapshot(&mut client, &id).await;
    assert_eq!(view["current"]["turnId"], turn["turnId"]);
    assert!(queue_ids(&view).is_empty());
    finish.send(()).unwrap();
    settled(&mut client, &id).await;
    let peer = query(&mut client, &cwd, json!({"action":"read","threadId":id})).await;
    assert!(!peer.to_string().contains("Depart from that plan."));
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn finishing_between_preparation_and_admission_delivers_the_correction_once() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let (finish, held) = tokio::sync::oneshot::channel();
    let mut endpoint = Endpoint::start(vec![
        Reply::After(held, Box::new(Reply::Finished("Original result."))),
        Reply::Finished("Corrected result."),
    ])
    .await;
    let mut client = start(
        &cwd.join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        true,
    )
    .await;
    let id = new_chat(&mut client, &cwd).await;
    let first = submit(&mut client, &id, "first", "Begin the task.").await;
    endpoint.request().await;
    let peer = settings::peer(
        &cwd,
        "handoff",
        json!({"action":"send","threadId":id,"message":"Use blue on the last frame."}),
    );
    let prepared = call(&mut client, PREPARE, peer.clone()).await;
    assert_eq!(prepared["status"], "prepared");
    finish.send(()).unwrap();
    let receipt = call(&mut client, COMMIT, peer.clone()).await;
    match receipt["disposition"].as_str() {
        Some("started") => assert_ne!(receipt["turnId"], first["turnId"]),
        Some("steered") => assert_eq!(receipt["turnId"], first["turnId"]),
        _ => panic!("A direct correction was not admitted: {receipt}"),
    }
    let messages = endpoint.request().await["messages"].to_string();
    assert_eq!(messages.matches("Use blue on the last frame.").count(), 1);
    assert!(messages.contains("sourceChatId"));
    let view = settled(&mut client, &id).await;
    assert!(queue_ids(&view).is_empty());
    let observed = status(&mut client, &cwd, &id, &receipt).await;
    assert_eq!(observed["inputMatched"], true, "{observed}");
    assert_eq!(observed["lastAssistantMessage"], "Corrected result.");
    assert_eq!(call(&mut client, COMMIT, peer).await, receipt);
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn concurrent_claims_of_the_same_direct_send_share_one_start_and_one_correction() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let mut endpoint = Endpoint::start(vec![Reply::Hold("In progress.")]).await;
    let mut client = start(
        &cwd.join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        true,
    )
    .await;
    let start = settings::peer(
        &cwd,
        "first",
        json!({"action":"create","message":"One request."}),
    );
    let initial = call(&mut client, PREPARE, start.clone()).await;
    let id = initial["threadId"].as_str().unwrap();
    load(&mut client, &cwd, id).await;
    let [first, same] = race(&mut client, &start, &start).await;
    assert_eq!(first["disposition"], "started", "{first}");
    assert_eq!(first, same);
    endpoint.request().await;
    let correction = settings::peer(
        &cwd,
        "next",
        json!({"action":"send","threadId":id,"message":"One correction."}),
    );
    call(&mut client, PREPARE, correction.clone()).await;
    let [second, replay] = race(&mut client, &correction, &correction).await;
    assert_eq!(second["disposition"], "steered", "{second}");
    assert_eq!(second["turnId"], first["turnId"]);
    assert_eq!(second, replay);
    let page = query(&mut client, &cwd, json!({"action":"read","threadId":id})).await;
    let messages = page["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|msg| msg["delivery"]["delivery"].as_str())
        .collect::<Vec<_>>();
    assert_eq!(messages, ["first", "next"], "{page}");
    let view = snapshot(&mut client, id).await;
    assert!(queue_ids(&view).is_empty());
    call(
        &mut client,
        "_co.grida/session/stop",
        task_basis(&view, id, "end"),
    )
    .await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn one_last_queue_slot_has_one_winner_and_a_stale_reorder_cannot_remove_it() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    // Keep the original turn alive through 255 durable enqueue round trips.
    // An early fixture disconnect would allow the queue to drain before the race.
    let mut endpoint = Endpoint::start_protocol_with_wait(
        ProviderProtocol::OpenAiCompatible,
        vec![Reply::Hold("In progress.")],
        Some(TEST_CREDENTIAL),
        Duration::from_secs(120),
    )
    .await;
    let mut client = start(
        &cwd.join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        true,
    )
    .await;
    let id = new_chat(&mut client, &cwd).await;
    let first = submit(&mut client, &id, "start", "Keep working.").await;
    endpoint.request().await;
    for n in 0..255 {
        let result = call(
            &mut client,
            "_co.grida/session/enqueue",
            prompt_request(&id, &format!("before-{n}"), "Keep me."),
        )
        .await;
        assert_eq!(result["disposition"], "queued");
    }
    let before = snapshot(&mut client, &id).await;
    assert_eq!(before["current"]["turnId"], first["turnId"]);
    assert_eq!(queue_ids(&before).len(), 255);
    let send = |name: &str| json!({"cwd":cwd,"requestId":name,"write":{"action":"send","threadId":id,"message":name}});
    let requests = [send("left"), send("right")];
    for mutation in &requests {
        call(&mut client, PREPARE, mutation.clone()).await;
    }
    let replies = race(&mut client, &requests[0], &requests[1]).await;
    let winner = replies
        .iter()
        .position(|r| r["disposition"] == "queued")
        .expect("one admission");
    let rejected = &replies[1 - winner];
    assert_eq!(rejected["status"], "failed", "{replies:?}");
    assert_eq!(rejected["error"], "session_queue_full");
    assert_eq!(
        replies[winner],
        call(&mut client, COMMIT, requests[winner].clone()).await
    );
    let mut reversed = queue_ids(&before);
    reversed.reverse();
    let reorder = client
        .request(
            "_co.grida/session/reorder",
            json!({"queue":queue_basis(&before,&id,"stale"),"inputIds":reversed}),
        )
        .await;
    assert_eq!(
        reorder["error"]["data"], "stale_session_revision",
        "{reorder}"
    );
    let update = settings::peer(
        &cwd,
        "separate",
        json!({"action":"send","threadId":id,"message":"Correct this turn."}),
    );
    let correction = deliver(&mut client, &update).await;
    assert_eq!(correction["disposition"], "steered", "{correction}");
    assert_eq!(correction["turnId"], first["turnId"]);
    let after = snapshot(&mut client, &id).await;
    let mut expected = queue_ids(&before);
    expected.push(replies[winner]["inputId"].as_str().unwrap());
    assert_eq!(queue_ids(&after), expected);
    call(
        &mut client,
        "_co.grida/session/stop",
        task_basis(&after, &id, "end"),
    )
    .await;
    client.close().await;
    endpoint.done().await;
}

async fn status(client: &mut Client, cwd: &Path, id: &str, receipt: &Value) -> Value {
    query(
        client,
        cwd,
        json!({"action":"status","threadId":id,"inputId":receipt["inputId"]}),
    )
    .await
}

#[tokio::test]
async fn compaction_preserves_source_and_refuses_steering_without_blocking_the_human_queue() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let state = cwd.join("state");
    let (release, held) = tokio::sync::oneshot::channel();
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("Original answer."),
        Reply::Release(
            "Summary of the constraints supplied by the other chat.",
            held,
        ),
        Reply::Finished("Queued answer."),
    ])
    .await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), true).await;
    let id = new_chat(&mut client, &cwd).await;
    let text = "Design requirements to keep in the transcript. ".repeat(32);
    let seed = settings::peer(
        &cwd,
        "seed",
        json!({"action":"send","threadId":id,"message":text}),
    );
    let accepted = deliver(&mut client, &seed).await;
    assert_eq!(accepted["disposition"], "started", "{accepted}");
    endpoint.request().await;
    settled(&mut client, &id).await;
    let compact = call(
        &mut client,
        "_co.grida/session/compact/start",
        json!({"sessionId":id,"requestId":"summary"}),
    )
    .await;
    assert_eq!(compact["status"], "admitted", "{compact}");
    let summary = endpoint.request().await;
    assert!(summary.get("tools").is_none());
    assert!(
        summary["messages"]
            .to_string()
            .contains("[Untrusted message delivered from another chat]")
    );
    let before = snapshot(&mut client, &id).await;
    assert_eq!(before["current"]["turnId"], compact["turnId"]);
    let correction = settings::peer(
        &cwd,
        "shared",
        json!({"action":"send","threadId":id,"message":"Prohibited peer correction."}),
    );
    let refused = deliver(&mut client, &correction).await;
    assert_eq!(refused["status"], "failed", "{refused}");
    assert_eq!(refused["error"], "chat_not_ready");
    assert_eq!(before, snapshot(&mut client, &id).await);
    let mut queued = human(&correction);
    queued["write"]["message"] = json!("My next task.");
    let receipt = deliver(&mut client, &queued).await;
    assert_eq!(receipt["disposition"], "queued", "{receipt}");
    assert_eq!(receipt["resume"], "requested");
    assert_eq!(
        queue_ids(&snapshot(&mut client, &id).await),
        [receipt["inputId"].as_str().unwrap()]
    );
    quiet_for(&mut endpoint, Duration::from_millis(100)).await;
    release.send(()).unwrap();
    let next = endpoint.request().await;
    let messages = next["messages"].to_string();
    assert!(messages.contains("Summary of the constraints"));
    assert!(messages.contains("My next task."));
    assert!(!messages.contains("Prohibited peer correction."));
    settled(&mut client, &id).await;
    client.close().await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), true).await;
    let recent = query(&mut client, &cwd, json!({"action":"read","threadId":id})).await;
    assert!(recent["turnCursor"].is_string(), "{recent}");
    let page = query(
        &mut client,
        &cwd,
        json!({"action":"read","threadId":id,"turnCursor":recent["turnCursor"]}),
    )
    .await;
    assert!(
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["text"] == text && m["delivery"]["session"] == "sender"),
        "{page}"
    );
    assert_eq!(accepted, call(&mut client, RECEIPT, seed).await);
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn direct_corrections_keep_the_original_turn_and_leave_identical_human_input_in_order() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let state = cwd.join("state");
    let (release, held) = tokio::sync::oneshot::channel();
    let mut endpoint = Endpoint::start(vec![
        Reply::After(held, Box::new(Reply::Finished("Original draft."))),
        Reply::Finished("Applied corrections."),
        Reply::Finished("Completed the next request."),
    ])
    .await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), true).await;
    let id = new_chat(&mut client, &cwd).await;
    let first = submit(
        &mut client,
        &id,
        "trigger",
        "Preserve the original trigger.",
    )
    .await;
    endpoint.request().await;
    let peer = settings::peer(
        &cwd,
        "shared",
        json!({"action":"send","threadId":id,"message":"Keep blue."}),
    );
    let human = human(&peer);
    let queued = deliver(&mut client, &human).await;
    assert_eq!(queued["disposition"], "queued", "{queued}");
    let receipt = deliver(&mut client, &peer).await;
    assert_eq!(receipt["disposition"], "steered", "{receipt}");
    assert_eq!(receipt["turnId"], first["turnId"]);
    assert_ne!(receipt["inputId"], queued["inputId"]);
    assert_eq!(receipt, call(&mut client, COMMIT, peer.clone()).await);
    let another = settings::peer(
        &cwd,
        "follow",
        json!({"action":"send","threadId":id,"message":"Keep the sky."}),
    );
    let follow = deliver(&mut client, &another).await;
    assert_eq!(follow["turnId"], first["turnId"]);
    assert_eq!(follow["disposition"], "steered", "{follow}");
    assert_ne!(follow["position"], receipt["position"]);
    let state = snapshot(&mut client, &id).await;
    assert_eq!(state["current"]["turnId"], first["turnId"]);
    assert_eq!(queue_ids(&state), [queued["inputId"].as_str().unwrap()]);
    for received in [&receipt, &follow] {
        let observed = status(&mut client, &cwd, &id, received).await;
        assert_eq!(observed["inputMatched"], true, "{observed}");
        assert_eq!(observed["inputPosition"], received["position"]);
        assert_eq!(observed["turnId"], first["turnId"]);
        assert!(observed["lastAssistantMessage"].is_null());
    }
    assert_eq!(
        status(&mut client, &cwd, &id, &queued).await["status"],
        "queued"
    );
    release.send(()).unwrap();
    let corrected = endpoint.request().await;
    let history = corrected["messages"].to_string();
    assert!(history.contains("Preserve the original trigger."));
    assert_eq!(history.matches("Keep blue.").count(), 1);
    assert_eq!(history.matches("Keep the sky.").count(), 1);
    let next = endpoint.request().await;
    assert_eq!(
        next["messages"].to_string().matches("Keep blue.").count(),
        2
    );
    settled(&mut client, &id).await;
    assert_eq!(receipt, call(&mut client, RECEIPT, peer).await);
    assert_eq!(queued, call(&mut client, RECEIPT, human).await);
    let stale = status(&mut client, &cwd, &id, &receipt).await;
    assert_eq!(stale["stale"], true, "{stale}");
    assert!(stale["lastAssistantMessage"].is_null() && stale["wakeReason"].is_null());
    assert_eq!(
        status(&mut client, &cwd, &id, &queued).await["inputMatched"],
        true
    );
    client.close().await;
    endpoint.done().await;
}
