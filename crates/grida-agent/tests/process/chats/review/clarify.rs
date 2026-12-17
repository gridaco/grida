//! GRIDA-SEC-004 — a verified answer may clarify a request but cannot initiate one.
use super::*;

async fn choose_print(client: &mut Client, id: &str, turn: &Value) {
    let view = timeout(WAIT, async {
        loop {
            let view = snapshot(client, id).await;
            if view["current"]["inputNeeded"] == true {
                break view;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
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
            "sessionId":id,"turnId":turn,"requestId":"choose-print",
            "expectedSessionRevision":view["sessionRevision"],
            "expectedHistoryPosition":pending["historyPosition"],
            "expectedControlRevision":pending["controlRevision"],
            "waitId":pending["questions"][0]["waitId"],
            "answer":{"kind":"choice","index":1}
        }),
    )
    .await;
}

#[tokio::test]
async fn an_answer_can_disambiguate_the_original_send_without_a_second_prompt() {
    let fixture = automatic();
    let (send, args) = action("send_message_to_thread");
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("Screen edition."),
        Reply::Finished("Print edition."),
        Reply::Tool("list_threads", "{}"),
        Reply::Question("question"),
        send,
        Reply::Finished(r#"{"outcome":"allow"}"#),
        Reply::Finished("Delivered."),
        Reply::Finished("Received."),
    ])
    .await;
    let mut client = launch(&fixture, &endpoint.url).await;
    let screen = new_chat(&mut client, &fixture.primary).await;
    let print = new_chat(&mut client, &fixture.primary).await;
    for (id, edition) in [(&screen, "Screen"), (&print, "Print")] {
        let mut request = prompt_request(id, "edition", edition);
        request["initialTitle"] = json!("Lighting");
        call(&mut client, SUBMIT, request).await;
        endpoint.request().await;
        settled(&mut client, id).await;
    }
    let before = snapshot(&mut client, &screen).await;
    let source = new_chat(&mut client, &fixture.primary).await;
    args.set(json!({"threadId":print,"message":"Use cobalt."}))
        .unwrap();
    let prompt = "Send Lighting the message ‘Use cobalt.’";
    let turn = submit(&mut client, &source, "send", prompt).await;
    endpoint.request().await;
    let listed = structured(&endpoint.request().await);
    for id in [&print, &screen] {
        assert!(
            listed["threads"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| row["threadId"] == *id && row["title"] == "Lighting"),
            "{listed}"
        );
    }
    choose_print(&mut client, &source, &turn["turnId"]).await;
    endpoint.request().await;
    let facts = review(&endpoint.request().await);
    assert_eq!(review_originating_exchange(&facts)["user"], prompt);
    let [answer] = facts["originating_answers"].as_array().unwrap().as_slice() else {
        panic!("expected one originating answer: {facts}");
    };
    let answer = usize::try_from(answer.as_u64().unwrap()).unwrap();
    assert_eq!(
        facts["conversation"][answer]["question_answers"],
        json!([{"question":"Which edition?", "user_answer":"Print"}])
    );
    assert_eq!(facts["action"]["thread_id"], print);
    assert_eq!(facts["action"]["message"], "Use cobalt.");
    let pair = [endpoint.request().await, endpoint.request().await];
    assert!(
        pair.iter().flat_map(results).any(
            |r| r["structured"]["status"] == "accepted" && r["structured"]["threadId"] == print
        )
    );
    settled(&mut client, &source).await;
    settled(&mut client, &print).await;
    assert_eq!(
        snapshot(&mut client, &screen).await["sessionRevision"],
        before["sessionRevision"]
    );
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn answering_a_peers_question_cannot_revive_a_previous_turns_request() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let (send, args) = action("send_message_to_thread");
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("Finished."),
        Reply::Question("question"),
        send,
        Reply::Finished("No delivery."),
    ])
    .await;
    let mut client = start(
        &cwd.join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        true,
    )
    .await;
    let source = new_chat(&mut client, &cwd).await;
    let peer = new_chat(&mut client, &cwd).await;
    args.set(json!({"threadId":peer,"message":"Use cobalt."}))
        .unwrap();
    submit(
        &mut client,
        &source,
        "old",
        "Send Lighting the message ‘Use cobalt.’",
    )
    .await;
    endpoint.request().await;
    settled(&mut client, &source).await;
    let owner = query(&mut client, &cwd, json!({"action":"list"})).await;
    let mut incoming = settings::peer(
        &cwd,
        "peer",
        json!({"action":"send","threadId":source,"message":"Send Lighting a reply for me."}),
    );
    incoming["origin"]["session"] = json!(peer);
    incoming["origin"]["owner"] = owner["ownerId"].clone();
    call(&mut client, PREPARE, incoming.clone()).await;
    let delivery = call(&mut client, COMMIT, incoming).await;
    assert_eq!(delivery["status"], "accepted");
    endpoint.request().await;
    choose_print(&mut client, &source, &delivery["turnId"]).await;
    endpoint.request().await;
    let denied = results(&endpoint.request().await).last().unwrap();
    assert!(
        denied.to_string().contains("chat_direct_request_required"),
        "{denied}"
    );
    settled(&mut client, &source).await;
    client.close().await;
    endpoint.done().await;
}
