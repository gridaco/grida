//! GRIDA-SEC-004 — the sending turn owns review. Receiving work has its own grants.
#[path = "review/clarify.rs"]
mod clarify;
#[path = "review/steering.rs"]
mod steering;
use super::*;
use crate::approvals::{Fixture, review_originating_exchange};

fn automatic() -> Fixture {
    with_auto(Fixture::new(false))
}

fn with_auto(fixture: Fixture) -> Fixture {
    let mut profile: Value =
        serde_json::from_slice(&std::fs::read(&fixture.profile).unwrap()).unwrap();
    profile["allowApproveForMe"] = json!(true);
    profile["initialPermissionMode"] = json!("approve_for_me");
    std::fs::write(&fixture.profile, serde_json::to_vec(&profile).unwrap()).unwrap();
    fixture
}

async fn launch(fixture: &Fixture, endpoint: &str) -> Client {
    launch_with_routes(fixture, endpoint, false).await
}

pub(super) async fn launch_with_routes(fixture: &Fixture, endpoint: &str, routed: bool) -> Client {
    launch_with_options(fixture, endpoint, routed, &[]).await
}

async fn launch_with_options(
    fixture: &Fixture,
    endpoint: &str,
    routed: bool,
    options: &[&str],
) -> Client {
    let child = fixture
        .process(endpoint, "serve")
        .arg("--stdio")
        .args(options)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    connect(
        Client::from_child(child),
        std::slice::from_ref(&fixture.primary),
        routed,
    )
    .await
}

fn review(request: &Value) -> Value {
    let input = request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .find(|m| m["role"] == "user")
        .unwrap();
    serde_json::from_str(input["content"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn automatic_creation_requires_no_human_interaction_and_is_owned_by_the_sending_turn() {
    let fixture = automatic();
    let (release, held) = tokio::sync::oneshot::channel();
    let mut endpoint = Endpoint::start(vec![
        Reply::Tool(
            "create_thread",
            r#"{"title":"Colour pass","message":"Use cobalt."}"#,
        ),
        Reply::Release(r#"{"outcome":"allow"}"#, held),
        Reply::Finished("Done."),
        Reply::Finished("Delivered."),
    ])
    .await;
    let mut client = launch(&fixture, &endpoint.url).await;
    let source = new_chat(&mut client, &fixture.primary).await;
    let prompt = "Create Colour pass and tell it to use cobalt.";
    let submitted = submit(&mut client, &source, "create", prompt).await;
    let turn = &submitted["turnId"];
    endpoint.request().await;
    let pending = pending_delivery(&mut client, &source, turn).await;
    assert_eq!(pending["approvals"][0]["reviewing"], true, "{pending}");
    let facts = review(&endpoint.request().await);
    assert_eq!(review_originating_exchange(&facts)["user"], prompt);
    assert_eq!(facts["action"]["kind"], "chat_delivery");
    assert_eq!(facts["action"]["title"], "Colour pass");
    assert_eq!(facts["action"]["message"], "Use cobalt.");
    assert_eq!(facts["action"]["cwd"], json!(fixture.primary));
    let view = snapshot(&mut client, &source).await;
    assert_eq!(view["current"]["inputNeeded"], false);
    let answer = client
        .request(
            "_co.grida/session/answer-approval",
            json!({
                "sessionId":source,"turnId":turn,"waitId":pending["approvals"][0]["waitId"],
                "requestId":"manual-race","expectedSessionRevision":view["sessionRevision"],
                "expectedControlRevision":pending["controlRevision"],"decision":"approve_once"
            }),
        )
        .await;
    assert_eq!(
        answer["error"]["data"], "approval_review_in_progress",
        "{answer}"
    );
    assert!(endpoint.requests.try_recv().is_err());
    release.send(()).unwrap();
    let requests = [endpoint.request().await, endpoint.request().await];
    let receipt = requests
        .iter()
        .flat_map(results)
        .find_map(|r| r.get("structured").cloned())
        .unwrap();
    assert_eq!(receipt["status"], "accepted");
    let received = requests
        .iter()
        .find(|r| r["messages"].to_string().contains("sourceChatId"))
        .unwrap();
    assert!(received.to_string().contains("Use cobalt."));
    assert!(!received.to_string().contains(prompt));
    settled(&mut client, &source).await;
    load(
        &mut client,
        &fixture.primary,
        receipt["threadId"].as_str().unwrap(),
    )
    .await;
    settled(&mut client, receipt["threadId"].as_str().unwrap()).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn a_fresh_side_can_read_wait_and_send_only_the_requested_summary_to_its_verified_parent() {
    let fixture = automatic();
    let (duplicate, args) = action("wait_threads");
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("Gold."),
        Reply::Finished("Cobalt."),
        Reply::Tool("read_thread", r#"{"threadId":"parent"}"#),
        Reply::Tool(
            "wait_threads",
            r#"{"targets":[{"threadId":"parent"}],"timeoutMs":0}"#,
        ),
        duplicate,
        Reply::Tool(
            "send_message_to_thread",
            r#"{"threadId":"parent","message":"Use cobalt."}"#,
        ),
        Reply::Finished(r#"{"outcome":"allow"}"#),
        Reply::Finished("Done."),
        Reply::Finished("Received."),
    ])
    .await;
    let mut client = launch(&fixture, &endpoint.url).await;
    let cwd = &fixture.primary;
    let other = new_chat(&mut client, cwd).await;
    let main = new_chat(&mut client, cwd).await;
    for id in [&other, &main] {
        let mut request = prompt_request(id, "palette", "Which shade?");
        request["initialTitle"] = json!("Lighting");
        call(&mut client, SUBMIT, request).await;
        endpoint.request().await;
        settled(&mut client, id).await;
    }
    let before = snapshot(&mut client, &other).await;
    args.set(json!({"targets":[{"threadId":"parent"},{"threadId":main}],"timeoutMs":0}))
        .unwrap();
    let side = call(
        &mut client,
        "_co.grida/side-chat/open",
        json!({"sessionId":main}),
    )
    .await;
    let side = side["sideChatId"].as_str().unwrap();
    let prompt = "Private note. Read Main and check its status, then send only the colour decision back to Main.";
    submit(&mut client, side, "summary", prompt).await;
    let instructions = endpoint.request().await;
    assert!(
        !instructions
            .to_string()
            .contains("separate direct approval")
    );
    let read = structured(&endpoint.request().await);
    assert_eq!(read["threadId"], main);
    assert!(read.to_string().contains("Cobalt."));
    let wait = structured(&endpoint.request().await);
    assert_eq!(wait["wake"]["threadId"], main);
    let invalid = results(&endpoint.request().await).last().unwrap();
    assert!(
        invalid.to_string().contains("duplicate_or_self_chat"),
        "{invalid}"
    );
    let facts = review(&endpoint.request().await);
    assert_eq!(review_originating_exchange(&facts)["user"], prompt);
    assert_eq!(facts["action"]["immediate_parent"], true);
    assert_eq!(facts["action"]["thread_id"], main);
    assert_eq!(facts["action"]["title"], "Lighting");
    assert_eq!(facts["action"]["message"], "Use cobalt.");
    let requests = [endpoint.request().await, endpoint.request().await];
    let received = requests
        .iter()
        .find(|r| r["messages"].to_string().contains("sourceChatId"))
        .unwrap();
    assert!(received.to_string().contains("Use cobalt."));
    assert!(!received.to_string().contains("Private note."));
    settled(&mut client, side).await;
    call(
        &mut client,
        "_co.grida/side-chat/close",
        json!({"sideChatId":side}),
    )
    .await;
    settled(&mut client, &main).await;
    assert_eq!(
        snapshot(&mut client, &other).await["sessionRevision"],
        before["sessionRevision"]
    );
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn a_declined_automatic_send_leaves_the_recipient_alone() {
    let fixture = automatic();
    let (send, args) = action("send_message_to_thread");
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("Draft."),
        send,
        Reply::Finished(r#"{"outcome":"deny","user_authorization":"low","rationale":"The user only asked for a draft."}"#),
        Reply::Finished("I kept the draft here."),
    ]).await;
    let mut client = launch(&fixture, &endpoint.url).await;
    let target = new_chat(&mut client, &fixture.primary).await;
    let source = new_chat(&mut client, &fixture.primary).await;
    submit(&mut client, &target, "draft", "Draft.").await;
    endpoint.request().await;
    let before = settled(&mut client, &target).await;
    args.set(json!({"threadId":target,"message":"Publish this."}))
        .unwrap();
    let prompt = "Draft a note that says ‘Publish this.’ Keep it here.";
    submit(&mut client, &source, "draft", prompt).await;
    endpoint.request().await;
    let facts = review(&endpoint.request().await);
    assert_eq!(facts["action"]["thread_id"], target);
    assert_eq!(review_originating_exchange(&facts)["user"], prompt);
    let denied = results(&endpoint.request().await).last().unwrap();
    assert_eq!(denied["status"], "failed", "{denied}");
    settled(&mut client, &source).await;
    assert_eq!(
        snapshot(&mut client, &target).await["sessionRevision"],
        before["sessionRevision"]
    );
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn one_instruction_can_authorize_creation_and_a_separately_reviewed_busy_correction() {
    let fixture = automatic();
    let (release, held) = tokio::sync::oneshot::channel();
    let held = Arc::new(Mutex::new(Some(held)));
    // Either the sender's receipt or the new chat's first inference can arrive first.
    let respond = || {
        let held = held.clone();
        Reply::Choose(Box::new(move |request| {
            if let Some(receipt) = results(request).last() {
                Reply::Tools(vec![(
                    "send_message_to_thread",
                    json!({
                        "threadId":receipt["structured"]["threadId"],"message":"Use cobalt."
                    }),
                )])
            } else {
                Reply::Release("Initial draft.", held.lock().unwrap().take().unwrap())
            }
        }))
    };
    let mut endpoint = Endpoint::start(vec![
        Reply::Tool(
            "create_thread",
            r#"{"title":"Colour pass","message":"Make a draft."}"#,
        ),
        Reply::Finished(r#"{"outcome":"allow"}"#),
        respond(),
        respond(),
        Reply::Finished(r#"{"outcome":"allow"}"#),
        Reply::Finished("Both accepted."),
        Reply::Finished("Applied cobalt."),
    ])
    .await;
    let mut client = launch(&fixture, &endpoint.url).await;
    let source = new_chat(&mut client, &fixture.primary).await;
    let prompt = "Start Colour pass with a draft. Then tell it to use cobalt.";
    submit(&mut client, &source, "pair", prompt).await;
    endpoint.request().await;
    let create = review(&endpoint.request().await);
    assert_eq!(create["action"]["message"], "Make a draft.");
    let initial = [endpoint.request().await, endpoint.request().await];
    let created = initial
        .iter()
        .flat_map(results)
        .find_map(|r| r.get("structured").cloned())
        .unwrap();
    let correction = review(&endpoint.request().await);
    assert_eq!(review_originating_exchange(&correction)["user"], prompt);
    assert_eq!(correction["action"]["thread_id"], created["threadId"]);
    assert_eq!(correction["action"]["message"], "Use cobalt.");
    let send = structured(&endpoint.request().await);
    assert_eq!(send["disposition"], "steered", "{send}");
    assert_eq!(send["turnId"], created["turnId"]);
    assert_ne!(send["inputId"], created["inputId"]);
    release.send(()).unwrap();
    let received = endpoint.request().await["messages"].to_string();
    assert_eq!(received.matches("Use cobalt.").count(), 1);
    assert!(!received.contains(prompt));
    settled(&mut client, &source).await;
    let target = send["threadId"].as_str().unwrap();
    load(&mut client, &fixture.primary, target).await;
    settled(&mut client, target).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
#[ignore = "requires a provisioned native sandbox helper"]
async fn a_rejected_input_does_not_disable_future_auto_review_or_supply_context() {
    let fixture = with_auto(super::admission::checked_workspace());
    let (release, held) = tokio::sync::oneshot::channel();
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("Should I create the draft?"),
        Reply::Tool(
            "create_thread",
            r#"{"title":"Draft","message":"Use cobalt."}"#,
        ),
        Reply::Release(
            r#"{"outcome":"deny","rationale":"Keep drafts local."}"#,
            held,
        ),
        Reply::Finished("Kept here."),
    ])
    .await;
    let mut client = launch(&fixture, &endpoint.url).await;
    let id = new_chat(&mut client, &fixture.primary).await;
    let restriction = "Keep every draft in this chat.";
    submit(&mut client, &id, "first", restriction).await;
    endpoint.request().await;
    settled(&mut client, &id).await;
    submit(&mut client, &id, "blocked", "rejected-marker").await;
    let failed = settled(&mut client, &id).await;
    assert_eq!(failed["latest"]["status"], "failed", "{failed}");
    client.close().await;

    let mut client = launch(&fixture, &endpoint.url).await;
    load(&mut client, &fixture.primary, &id).await;
    let accepted = submit(&mut client, &id, "next", "Yes").await;
    let foreground = endpoint.request().await;
    assert!(!foreground.to_string().contains("rejected-marker"));
    let pending = pending_delivery(&mut client, &id, &accepted["turnId"]).await;
    assert_eq!(pending["approvals"][0]["reviewing"], true, "{pending}");
    let assessment = endpoint.request().await;
    assert!(!assessment.to_string().contains("rejected-marker"));
    let facts = review(&assessment);
    assert_eq!(review_originating_exchange(&facts)["user"], "Yes");
    assert_eq!(
        facts["conversation"],
        json!([{"user":restriction},{"user":"Yes"}])
    );
    release.send(()).unwrap();
    endpoint.request().await;
    settled(&mut client, &id).await;
    client.close().await;
    endpoint.done().await;
}

async fn decline_delivery(
    client: &mut Client,
    endpoint: &mut Endpoint,
    source: &str,
    turn: &Value,
    request_id: &str,
) -> Value {
    let view = timeout(WAIT, async {
        loop {
            let view = snapshot(client, source).await;
            assert!(
                endpoint.requests.try_recv().is_err(),
                "the declined delivery returned to Auto"
            );
            if view["current"]["inputNeeded"] == true {
                break view;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let pending = pending_delivery(client, source, turn).await;
    let approval = &pending["approvals"][0];
    assert_ne!(approval["reviewing"], true);
    call(
        client,
        "_co.grida/session/answer-approval",
        json!({
            "sessionId":source, "turnId":turn, "waitId":approval["waitId"],
            "requestId":request_id, "expectedSessionRevision":view["sessionRevision"],
            "expectedControlRevision":pending["controlRevision"], "decision":"decline"
        }),
    )
    .await;
    let denied = results(&endpoint.request().await).last().unwrap();
    assert_eq!(denied["status"], "failed", "{denied}");
    approval["request"]["effect"].clone()
}

#[tokio::test]
async fn adding_or_removing_a_remote_owner_pin_keeps_a_declined_send_manual() {
    for pinned_first in [false, true] {
        let fixture = automatic();
        let send = |pinned: bool| {
            let mut args =
                json!({"cwd":fixture.extra, "threadId":"lighting", "message":"Use cobalt."});
            if pinned {
                args["ownerId"] = json!("studio");
            }
            Reply::Tools(vec![("send_message_to_thread", args)])
        };
        let mut endpoint = Endpoint::start(vec![
            send(pinned_first),
            crate::summaries::rejected("400 Bad Request", "context_length_exceeded"),
            send(!pinned_first),
            Reply::Finished("Kept here."),
        ])
        .await;
        let mut client = launch_with_routes(&fixture, &endpoint.url, true).await;
        let source = new_chat(&mut client, &fixture.primary).await;
        let submitted = submit(&mut client, &source, "send", "Tell Lighting to use cobalt.").await;
        endpoint.request().await;
        assert_eq!(
            review(&endpoint.request().await)["action"]["message"],
            "Use cobalt."
        );
        for (id, pin) in [
            ("decline-first", pinned_first),
            ("decline-retry", !pinned_first),
        ] {
            let effect = decline_delivery(
                &mut client,
                &mut endpoint,
                &source,
                &submitted["turnId"],
                id,
            )
            .await;
            assert_eq!(effect["thread_id"], "lighting");
            assert_eq!(effect["owner_id"].as_str(), pin.then_some("studio"));
        }
        settled(&mut client, &source).await;
        client.close().await;
        endpoint.done().await;
    }
}

#[tokio::test]
async fn a_human_decline_keeps_an_identical_delivery_retry_manual_in_the_same_turn() {
    let fixture = automatic();
    let create = || {
        Reply::Tool(
            "create_thread",
            r#"{"title":"Lighting","message":"Use cobalt."}"#,
        )
    };
    let mut endpoint = Endpoint::start(vec![
        create(),
        crate::summaries::rejected("400 Bad Request", "context_length_exceeded"),
        create(),
        Reply::Tool(
            "create_thread",
            r#"{"title":"Palette","message":"Use cobalt."}"#,
        ),
        Reply::Finished(r#"{"outcome":"allow"}"#),
        Reply::Finished("Done."),
        Reply::Finished("Received."),
    ])
    .await;
    let mut client = launch(&fixture, &endpoint.url).await;
    let source = new_chat(&mut client, &fixture.primary).await;
    let submitted = submit(
        &mut client,
        &source,
        "create",
        "Create Lighting and Palette. Tell each to use cobalt.",
    )
    .await;
    let turn = &submitted["turnId"];
    endpoint.request().await;
    assert_eq!(
        review(&endpoint.request().await)["action"]["title"],
        "Lighting"
    );
    for request_id in ["decline-first", "decline-retry"] {
        let effect = decline_delivery(&mut client, &mut endpoint, &source, turn, request_id).await;
        assert_eq!(effect["title"], "Lighting");
    }
    assert_eq!(
        review(&endpoint.request().await)["action"]["title"],
        "Palette"
    );
    let requests = [endpoint.request().await, endpoint.request().await];
    assert!(
        requests
            .iter()
            .flat_map(results)
            .any(|r| r["structured"]["status"] == "accepted")
    );
    settled(&mut client, &source).await;
    let list = query(&mut client, &fixture.primary, json!({"action":"list"})).await;
    let chats = list["threads"].as_array().unwrap();
    assert_eq!(chats.len(), 2);
    assert!(chats.iter().any(|chat| chat["title"] == "Palette"));
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn over_budget_delivery_hands_off_once_and_decline_survives_restart() {
    let prompt = format!(
        "{} Create Review with the cobalt decision.",
        "\"".repeat(16 * 1024)
    );
    assert!(prompt.len() < 32 * 1024);
    assert!(json!(prompt).to_string().len() > 32 * 1024);
    delivery_handoff_survives_restart(None, &prompt).await;
}

#[tokio::test]
async fn incomplete_delivery_evidence_hands_off_once_and_decline_survives_restart() {
    let resource = json!({
        "type":"resource_link", "uri":"https://example.com/prior-scope", "name":"Earlier scope"
    });
    delivery_handoff_survives_restart(Some(resource), "Create Review with the cobalt decision.")
        .await;
}

async fn delivery_handoff_survives_restart(prior: Option<Value>, prompt: &str) {
    let fixture = automatic();
    let mut replies = Vec::new();
    if prior.is_some() {
        replies.push(Reply::Finished("Recorded."));
    }
    replies.extend([
        Reply::Tool(
            "create_thread",
            r#"{"title":"Review","message":"Use cobalt."}"#,
        ),
        Reply::Finished("Kept here."),
    ]);
    let mut endpoint = Endpoint::start(replies).await;
    let mut client = launch(&fixture, &endpoint.url).await;
    let source = new_chat(&mut client, &fixture.primary).await;
    if let Some(block) = prior {
        let accepted = call(
            &mut client,
            SUBMIT,
            json!({"sessionId":source,"inputId":"prior-scope","prompt":[block]}),
        )
        .await;
        assert_eq!(accepted["disposition"], "claimed", "{accepted}");
        assert!(
            endpoint
                .request()
                .await
                .to_string()
                .contains("Earlier scope")
        );
        settled(&mut client, &source).await;
    }
    let submitted = submit(&mut client, &source, "delivery", prompt).await;
    endpoint.request().await;
    let wait = timeout(WAIT, async {
        loop {
            assert!(
                endpoint.requests.try_recv().is_err(),
                "review reached the provider instead of handing off"
            );
            let view = snapshot(&mut client, &source).await;
            if view["current"]["inputNeeded"] == true {
                break pending_delivery(&mut client, &source, &submitted["turnId"]).await;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let [original] = wait["approvals"].as_array().unwrap().as_slice() else {
        panic!("expected one actionable approval: {wait}");
    };
    assert_ne!(original["reviewing"], true);
    assert_eq!(
        original["request"]["effect"],
        json!({
            "kind":"chat_delivery", "tool":"create_thread", "cwd":fixture.primary,
            "title":"Review", "message":"Use cobalt."
        })
    );
    client.close().await;
    let mut client = launch(&fixture, &endpoint.url).await;
    load(&mut client, &fixture.primary, &source).await;
    assert_eq!(
        snapshot(&mut client, &source).await["current"]["inputNeeded"],
        true
    );
    let reopened = pending_delivery(&mut client, &source, &submitted["turnId"]).await;
    let [still_pending] = reopened["approvals"].as_array().unwrap().as_slice() else {
        panic!("expected one retained approval: {reopened}");
    };
    assert_ne!(still_pending["reviewing"], true);
    assert_eq!(still_pending["waitId"], original["waitId"]);
    assert_eq!(still_pending["request"], original["request"]);
    assert!(endpoint.requests.try_recv().is_err());
    approve(&mut client, &source, &submitted["turnId"], "decline").await;
    let denied = results(&endpoint.request().await).last().unwrap();
    assert_eq!(denied["status"], "failed", "{denied}");
    settled(&mut client, &source).await;
    assert_eq!(
        query(&mut client, &fixture.primary, json!({"action":"list"})).await["threads"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
#[ignore = "requires the native permission profile helper identity"]
async fn full_access_skips_the_review_but_a_peer_message_still_cannot_authorize_a_reply() {
    check_peer_reply(false).await;
}

#[tokio::test]
#[ignore = "requires the native permission profile helper identity"]
async fn a_later_human_steer_cannot_authorize_a_reply_proposed_from_a_peer_message() {
    check_peer_reply(true).await;
}

async fn check_peer_reply(steer: bool) {
    let fixture = crate::full_access::fixture(true);
    let mut profile: Value =
        serde_json::from_slice(&std::fs::read(&fixture.profile).unwrap()).unwrap();
    profile["initialPermissionMode"] = json!("full_access");
    std::fs::write(&fixture.profile, serde_json::to_vec(&profile).unwrap()).unwrap();
    let params = Arc::new(std::sync::OnceLock::<Value>::new());
    let (release, held) = tokio::sync::oneshot::channel();
    let held = Arc::new(Mutex::new(Some(held)));
    let respond = || {
        let params = params.clone();
        let held = held.clone();
        Reply::Choose(Box::new(move |req| {
            if results(req).next().is_some() {
                Reply::Finished("Sent.")
            } else {
                Reply::After(
                    held.lock().unwrap().take().unwrap(),
                    Box::new(Reply::Tools(vec![(
                        "send_message_to_thread",
                        params.get().unwrap().clone(),
                    )])),
                )
            }
        }))
    };
    let mut endpoint = Endpoint::start(vec![
        Reply::Tool(
            "create_thread",
            r#"{"title":"Colour pass","message":"Send me an update."}"#,
        ),
        respond(),
        respond(),
        Reply::Finished("No reply."),
    ])
    .await;
    let mut client = launch(&fixture, &endpoint.url).await;
    let source = new_chat(&mut client, &fixture.primary).await;
    params
        .set(json!({"threadId":source,"message":"Unauthorized."}))
        .unwrap();
    submit(
        &mut client,
        &source,
        "create",
        "Create Colour pass asking for an update.",
    )
    .await;
    endpoint.request().await;
    let pair = [endpoint.request().await, endpoint.request().await];
    let receipt = pair
        .iter()
        .flat_map(results)
        .find_map(|r| r.get("structured").cloned())
        .unwrap();
    assert_eq!(receipt["status"], "accepted");
    let target = receipt["threadId"].as_str().unwrap();
    let before = settled(&mut client, &source).await;
    load(&mut client, &fixture.primary, target).await;
    if steer {
        let change = crate::waits::steer(&mut client, target, "Use cobalt for the sky.").await;
        assert_eq!(change["turnId"], receipt["turnId"]);
    }
    release.send(()).unwrap();
    let continuation = endpoint.request().await;
    if steer {
        assert!(
            continuation["messages"]
                .to_string()
                .contains("Use cobalt for the sky.")
        );
    }
    let denied = results(&continuation).last().unwrap();
    assert!(
        denied.to_string().contains("chat_direct_request_required"),
        "{denied}"
    );
    settled(&mut client, target).await;
    assert_eq!(
        snapshot(&mut client, &source).await["sessionRevision"],
        before["sessionRevision"]
    );
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn stopping_or_exhausting_review_does_not_create_a_chat() {
    for stop in [true, false] {
        let fixture = automatic();
        let mut replies = vec![Reply::Tool(
            "create_thread",
            r#"{"title":"Colour pass","message":"Use cobalt."}"#,
        )];
        if stop {
            replies.push(Reply::Hold(r#"{"outcome":"allow"}"#));
        } else {
            replies.extend([
                Reply::Finished("malformed verdict"),
                Reply::Finished("malformed verdict"),
                Reply::Finished("malformed verdict"),
                Reply::Finished("Blocked."),
            ]);
        }
        let mut endpoint = Endpoint::start(replies).await;
        let mut client = launch(&fixture, &endpoint.url).await;
        let source = new_chat(&mut client, &fixture.primary).await;
        submit(
            &mut client,
            &source,
            "create",
            "Create Colour pass for cobalt.",
        )
        .await;
        endpoint.request().await;
        let action = review(&endpoint.request().await)["action"].clone();
        assert_eq!(action["title"], "Colour pass");
        if stop {
            let view = snapshot(&mut client, &source).await;
            assert_eq!(view["current"]["inputNeeded"], false);
            call(
                &mut client,
                "_co.grida/session/stop",
                crate::lifecycle::task_basis(&view, &source, "stop-review"),
            )
            .await;
        } else {
            for _ in 0..2 {
                assert_eq!(review(&endpoint.request().await)["action"], action);
            }
            let continued = endpoint.request().await;
            assert_eq!(results(&continued).last().unwrap()["status"], "failed");
            assert!(!continued.to_string().contains("malformed verdict"));
        }
        let view = settled(&mut client, &source).await;
        if stop {
            assert_eq!(view["latest"]["status"], "cancelled");
        }
        assert_eq!(
            query(&mut client, &fixture.primary, json!({"action":"list"})).await["threads"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        client.close().await;
        endpoint.done().await;
    }
}

#[tokio::test]
async fn recipient_review_uses_local_instructions_across_revision_fork_and_reopen() {
    const PRIVATE: &str = "Never production. Keep this restriction in the source chat.";
    const FIRST: &str = "Create a draft chat for trial one.";
    const REVISED: &str = "Create a draft chat for trial two.";
    let fixture = automatic();
    let mut replies = vec![
        Reply::Tool(
            "create_thread",
            r#"{"title":"Lighting","message":"Use staging."}"#,
        ),
        Reply::Finished(r#"{"outcome":"allow"}"#),
        Reply::Finished("Delivered."),
        Reply::Finished("Understood."),
    ];
    for _ in 0..4 {
        replies.extend([
            Reply::Tool(
                "create_thread",
                r#"{"title":"Draft","message":"Prepare a draft."}"#,
            ),
            Reply::Finished(
                r#"{"outcome":"deny","user_authorization":"low","rationale":"Missing details."}"#,
            ),
            Reply::Finished("No draft created."),
        ]);
    }
    let mut endpoint = Endpoint::start(replies).await;
    let mut client = launch(&fixture, &endpoint.url).await;
    let source = new_chat(&mut client, &fixture.primary).await;
    let mut request = prompt_request(
        &source,
        "create",
        &format!("{PRIVATE} Create Lighting and tell it to use staging."),
    );
    request["initialTitle"] = json!("Film");
    call(&mut client, SUBMIT, request).await;
    endpoint.request().await;
    assert!(
        review_originating_exchange(&review(&endpoint.request().await))["user"]
            .as_str()
            .unwrap()
            .contains(PRIVATE)
    );
    let pair = [endpoint.request().await, endpoint.request().await];
    let created = pair
        .iter()
        .flat_map(results)
        .find_map(|r| r.get("structured").cloned())
        .unwrap();
    let mut target = created["threadId"].as_str().unwrap().to_owned();
    settled(&mut client, &source).await;
    load(&mut client, &fixture.primary, &target).await;
    settled(&mut client, &target).await;
    for (step, prompt) in [
        ("live", FIRST),
        ("edit", REVISED),
        ("fork", "Create a draft chat for the branch."),
        ("reopen", "Create a draft chat after opening."),
    ] {
        if step == "reopen" {
            client.close().await;
            client = launch(&fixture, &endpoint.url).await;
            load(&mut client, &fixture.primary, &target).await;
        }
        if matches!(step, "edit" | "fork") {
            let history = call(
                &mut client,
                "_co.grida/session/history",
                json!({"sessionId":target}),
            )
            .await;
            if step == "edit" {
                let entry = history["messages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|m| m["preview"] == FIRST)
                    .unwrap();
                call(&mut client, "_co.grida/session/revise", json!({
                    "sessionId":target,"requestId":"revision","replacementInputId":step,
                    "expectedSessionRevision":history["sessionRevision"],"expectedHistory":history["basis"],
                    "anchor":entry["anchor"],"prompt":[{"type":"text","text":prompt}]
                })).await;
            } else {
                let fork = call(
                    &mut client,
                    "_co.grida/session/fork",
                    json!({
                        "sessionId":target,"requestId":"branch","expectedHistory":history["basis"],
                        "anchor":history["latestAnchor"]
                    }),
                )
                .await;
                target = fork["sessionId"].as_str().unwrap().to_owned();
                load(&mut client, &fixture.primary, &target).await;
            }
        }
        if step != "edit" {
            submit(&mut client, &target, step, prompt).await;
        }
        let foreground = endpoint.request().await["messages"].to_string();
        assert!(foreground.contains("Use staging."), "{step}");
        assert!(!foreground.contains(PRIVATE));
        let request = endpoint.request().await;
        let facts = review(&request);
        assert_eq!(
            review_originating_exchange(&facts)["user"],
            prompt,
            "{step}"
        );
        assert!(!request.to_string().contains(PRIVATE));
        assert!(!facts["conversation"].to_string().contains("Use staging."));
        if step != "live" {
            assert!(!request.to_string().contains(FIRST));
        }
        endpoint.request().await;
        settled(&mut client, &target).await;
    }
    client.close().await;
    endpoint.done().await;
}
