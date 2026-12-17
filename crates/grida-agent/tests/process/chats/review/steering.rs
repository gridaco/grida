//! GRIDA-SEC-004 — only human steering seen by the proposing request supplies intent.
use super::*;

const FIRST: &str = "Create a Lighting chat to draft a sky and wait for it.";
const SECOND: &str = "Open a second chat called Colour pass and ask it to use cobalt.";
const ULTRA: &str = "Open a second chat called Colour pass in Ultra and ask it to use cobalt.";
const FOLLOW_UP: &str = "Draft a correction here without sending it.";
const ENQUEUE: &str = "_co.grida/session/enqueue";

async fn steer(client: &mut Client, session: &str, turn: &Value, text: &str, queued: bool) {
    let mut input = prompt_request(session, "correction", text);
    if queued {
        input["destination"] = json!({"kind":"queue"});
        let queued = call(client, ENQUEUE, input).await;
        assert_eq!(queued["disposition"], "queued");
        let view = snapshot(client, session).await;
        assert_eq!(view["current"]["turnId"], *turn);
        let task = crate::lifecycle::task_basis(&view, session, "apply");
        let applied = call(
            client,
            "_co.grida/session/steer-queued",
            json!({"task":task,"inputId":"correction"}),
        )
        .await;
        assert_eq!(applied["turnId"], *turn);
    } else {
        input["destination"] = json!({"kind":"steer","expectedTurnId":turn});
        let applied = call(client, ENQUEUE, input).await;
        assert_eq!(applied["outcome"], json!({"kind":"steered","turnId":turn}));
    }
}

async fn checked_review(endpoint: &mut Endpoint, client: &mut Client, session: &str) -> Value {
    timeout(WAIT, async {
        loop {
            if let Ok(request) = endpoint.requests.try_recv() {
                return review(&request);
            }
            let view = snapshot(client, session).await;
            assert_ne!(
                view["current"]["inputNeeded"], true,
                "expected automatic review, got a human approval request"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn a_direct_follow_up_during_a_wait_is_reviewed_as_a_new_ultra_request() {
    reviewed_follow_up(false).await;
}

#[tokio::test]
async fn transferring_a_queued_message_during_a_wait_preserves_the_authored_instruction() {
    reviewed_follow_up(true).await;
}

#[tokio::test]
async fn a_peer_request_cannot_use_a_later_matching_steer_to_obtain_review() {
    let fixture = automatic();
    let (release, held) = tokio::sync::oneshot::channel();
    let mut endpoint = Endpoint::start(vec![
        Reply::After(
            held,
            Box::new(Reply::Tool(
                "create_thread",
                r#"{"title":"Colour pass","message":"Use cobalt."}"#,
            )),
        ),
        Reply::Finished("No additional chat."),
    ])
    .await;
    let mut client = launch_with_routes(&fixture, &endpoint.url, true).await;
    let recipient = new_chat(&mut client, &fixture.primary).await;
    let message = settings::peer(
        &fixture.primary,
        "incoming",
        json!({"action":"send","threadId":recipient,"message":"Start a cobalt draft chat."}),
    );
    call(&mut client, PREPARE, message.clone()).await;
    let receipt = call(&mut client, COMMIT, message).await;
    let original = endpoint.request().await;
    assert!(original["messages"].to_string().contains("sourceChatId"));
    assert!(!original["messages"].to_string().contains(SECOND));
    steer(&mut client, &recipient, &receipt["turnId"], SECOND, false).await;
    release.send(()).unwrap();
    let next = endpoint.request().await;
    assert!(next["messages"].to_string().contains(SECOND));
    let denied = results(&next).last().unwrap();
    assert!(
        denied.to_string().contains("chat_direct_request_required"),
        "{denied}"
    );
    settled(&mut client, &recipient).await;
    client.close().await;
    endpoint.done().await;
}

async fn reviewed_follow_up(queued: bool) {
    let (second, create) = if queued {
        (
            SECOND,
            json!({"title":"Colour pass","message":"Use cobalt."}),
        )
    } else {
        (
            ULTRA,
            json!({"title":"Colour pass","message":"Use cobalt.","reasoningEffort":"ultra"}),
        )
    };
    let options = ["--subagents", "--reasoning"];
    let fixture = automatic();
    let (finish, held) = tokio::sync::oneshot::channel();
    let held = Arc::new(Mutex::new(Some(held)));
    // The receipt and first chat's provider request can arrive in either order.
    let first = || {
        let held = held.clone();
        Reply::Choose(Box::new(move |request| {
            if let Some(receipt) = results(request).last() {
                Reply::Tools(vec![(
                    "wait_threads",
                    json!({"targets":[{"threadId":receipt["structured"]["threadId"]}]}),
                )])
            } else {
                Reply::Release("Lighting finished.", held.lock().unwrap().take().unwrap())
            }
        }))
    };
    let (send, args) = action("send_message_to_thread");
    let mut endpoint = Endpoint::start(vec![
        Reply::Tool("create_thread", r#"{"title":"Lighting","message":"Draft a sky."}"#),
        Reply::Finished(r#"{"outcome":"allow"}"#),
        first(),
        first(),
        Reply::Tools(vec![("create_thread", create)]),
        Reply::Finished(r#"{"outcome":"allow"}"#),
        Reply::Finished("Ready."),
        Reply::Finished("Ready."),
        send,
        Reply::Finished(r#"{"outcome":"deny","user_authorization":"low","rationale":"The user asked for a draft only."}"#),
        Reply::Finished("Kept here."),
    ]).await;
    let mut client = launch_with_options(&fixture, &endpoint.url, false, &options).await;
    let source = new_chat(&mut client, &fixture.primary).await;
    let started = submit(&mut client, &source, "start", FIRST).await;
    endpoint.request().await;
    assert_eq!(
        review_originating_exchange(&review(&endpoint.request().await))["user"],
        FIRST
    );
    let initial = [endpoint.request().await, endpoint.request().await];
    let lighting = initial.iter().flat_map(results).last().unwrap()["structured"].clone();
    assert_eq!(lighting["status"], "accepted");
    tool_started(&mut client, "wait_threads").await;
    steer(&mut client, &source, &started["turnId"], second, queued).await;
    let resumed = endpoint.request().await;
    assert_eq!(structured(&resumed)["status"], "input");
    assert_eq!(resumed["messages"].to_string().matches(second).count(), 1);
    let facts = checked_review(&mut endpoint, &mut client, &source).await;
    assert_eq!(review_originating_exchange(&facts)["user"], second);
    assert_eq!(facts["action"]["title"], "Colour pass");
    assert_eq!(facts["action"]["message"], "Use cobalt.");
    assert_eq!(facts["conversation"][0]["user"], FIRST);
    assert_eq!(facts["conversation"][1]["user"], second);
    assert_eq!(
        facts["action"]["reasoning_effort"],
        json!((!queued).then_some("ultra"))
    );
    assert!(facts["action"]["speed"].is_null());
    let pair = [endpoint.request().await, endpoint.request().await];
    let colour = pair.iter().flat_map(results).last().unwrap()["structured"].clone();
    assert_eq!(colour["status"], "accepted");
    assert_ne!(colour["threadId"], lighting["threadId"]);
    let recipient = pair
        .iter()
        .find(|r| r["messages"].to_string().contains("sourceChatId"))
        .unwrap();
    assert!(recipient["messages"].to_string().contains("Use cobalt."));
    assert!(recipient["service_tier"].is_null());
    if !queued {
        assert_eq!(recipient["reasoning_effort"], "xhigh");
    }
    assert_eq!(
        recipient["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["function"]["name"] == "delegate_review"),
        !queued
    );
    finish.send(()).unwrap();
    settled(&mut client, &source).await;
    for receipt in [&lighting, &colour] {
        let chat = receipt["threadId"].as_str().unwrap();
        load(&mut client, &fixture.primary, chat).await;
        settled(&mut client, chat).await;
    }
    client.close().await;

    // A past steer must remain reviewable after restart. It cannot grant the
    // next proposal a standing approval.
    let mut client = launch_with_options(&fixture, &endpoint.url, false, &options).await;
    load(&mut client, &fixture.primary, &source).await;
    args.set(json!({"threadId":colour["threadId"],"message":"Switch to gold."}))
        .unwrap();
    submit(&mut client, &source, "later", FOLLOW_UP).await;
    endpoint.request().await;
    let facts = checked_review(&mut endpoint, &mut client, &source).await;
    assert_eq!(review_originating_exchange(&facts)["user"], FOLLOW_UP);
    assert_eq!(facts["conversation"][1]["user"], second);
    assert_eq!(facts["action"]["message"], "Switch to gold.");
    let denied = results(&endpoint.request().await).last().unwrap();
    assert_eq!(denied["status"], "failed", "{denied}");
    settled(&mut client, &source).await;
    client.close().await;
    endpoint.done().await;
}
