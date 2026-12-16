//! GRIDA-SEC-004 — one direct human request, one attributable delivery.
//! Exercise the private owner protocol separately from human queue submission.
use super::*;

const OPEN: &str = "_co.grida/side-chat/open";
const CLOSE: &str = "_co.grida/side-chat/close";
const ROUTE: &str = "_co.grida/chat/route";

async fn live_call(client: &mut Client, name: &str, outcome: &str) -> Value {
    timeout(Duration::from_secs(6), async {
        loop {
            let frame = client.read_frame().await;
            let params = &frame["params"];
            if params["update"]["title"] == name && params["_meta"][LIVE]["outcome"] == outcome {
                break params.clone();
            }
        }
    })
    .await
    .expect("live operation update before replay")
}

async fn replay(client: &mut Client, cwd: &Path, id: &str) -> Vec<Value> {
    let (answer,events) = crate::live_catalog::stdio_replay(client,"session/load",json!({
        "cwd":cwd,"sessionId":id,"mcpServers":[],"_meta":{WINDOW:{"kind":"read","requestId":"page"}}
    })).await;
    assert!(answer.get("result").is_some(), "{answer}");
    events
}

#[tokio::test]
async fn an_explicit_side_reply_uses_the_immediate_parent_and_survives_side_closure() {
    enum Address {
        Parent,
        ParentId,
        ForkSource,
        OriginalCreator,
    }
    for address in [
        Address::Parent,
        Address::ParentId,
        Address::ForkSource,
        Address::OriginalCreator,
    ] {
        let running = matches!(address, Address::ParentId);
        let root = TempDir::new().unwrap();
        let state = root.path().join("state");
        let cwd = root.path().canonicalize().unwrap();
        let (finish, held) = tokio::sync::oneshot::channel();
        let mut replies = if matches!(address, Address::OriginalCreator) {
            vec![
                Reply::Tool(
                    "create_thread",
                    r#"{"title":"Lighting","message":"Choose lighting."}"#,
                ),
                Reply::Finished("Original decision."),
                Reply::Finished("Original decision."),
            ]
        } else {
            vec![Reply::Finished("Original decision.")]
        };
        if running {
            replies.push(Reply::After(
                held,
                Box::new(Reply::Finished("Original draft.")),
            ));
        }
        let (send, args) = action("send_message_to_thread");
        replies.extend([
            send,
            Reply::Finished("Acknowledged."),
            Reply::Finished("Updated."),
        ]);
        let mut endpoint = Endpoint::start(replies).await;
        let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
        let original = new_chat(&mut client, &cwd).await;
        let main = if matches!(address, Address::OriginalCreator) {
            let submitted = submit(
                &mut client,
                &original,
                "user",
                "Create a chat to choose lighting.",
            )
            .await;
            endpoint.request().await;
            approve(&mut client, &original, &submitted["turnId"], "approve_once").await;
            let first = endpoint.request().await;
            let second = endpoint.request().await;
            let result = if results(&first).next().is_some() {
                structured(&first)
            } else {
                structured(&second)
            };
            assert_eq!(result["status"], "accepted");
            let id = result["threadId"].as_str().unwrap();
            settled(&mut client, &original).await;
            load(&mut client, &cwd, id).await;
            settled(&mut client, id).await;
            id.to_owned()
        } else {
            submit(&mut client, &original, "user", "Choose lighting.").await;
            endpoint.request().await;
            settled(&mut client, &original).await;
            original.clone()
        };
        let main = if matches!(address, Address::ForkSource) {
            let history = call(
                &mut client,
                "_co.grida/session/history",
                json!({"sessionId":original}),
            )
            .await;
            let fork = call(
                &mut client,
                "_co.grida/session/fork",
                json!({
                    "sessionId":original,"requestId":"fork","expectedHistory":history["basis"],
                    "anchor":history["latestAnchor"]
                }),
            )
            .await;
            let id = fork["sessionId"].as_str().unwrap();
            load(&mut client, &cwd, id).await;
            id.to_owned()
        } else {
            main
        };
        let addressed = match address {
            Address::Parent => "parent",
            Address::ParentId => &main,
            Address::ForkSource | Address::OriginalCreator => &original,
        };
        args.set(json!({"threadId":addressed,"message":"Use soft gold."}))
            .unwrap();
        let side = call(&mut client, OPEN, json!({"sessionId":main})).await;
        let id = side["sideChatId"].as_str().unwrap();
        let listed = query(&mut client, &cwd, json!({"action":"list"})).await;
        assert!(!listed.to_string().contains(id));
        assert!(
            client
                .request(
                    QUERY,
                    json!({"cwd":cwd,"query":{"action":"read","threadId":id}})
                )
                .await
                .get("error")
                .is_some()
        );
        let active = if running {
            let result = submit(&mut client, &main, "active", "Still working.").await;
            endpoint.request().await;
            Some(result)
        } else {
            None
        };
        let mut prompt = prompt_request(
            id,
            "direct",
            "Private side detail. Send only “Use soft gold.” to Main.",
        );
        // Desktop uses the first words of the private request as a local title.
        prompt["initialTitle"] = json!("Private side detail.");
        let sent = call(&mut client, SUBMIT, prompt).await;
        let request = endpoint.request().await;
        assert!(
            request["tools"]
                .to_string()
                .contains("send_message_to_thread")
        );
        assert!(!request["tools"].to_string().contains("create_thread"));
        let effect = approve(&mut client, id, &sent["turnId"], "approve_once").await;
        assert_eq!(effect["thread_id"], main);
        assert_eq!(effect["owner_id"], listed["ownerId"]);
        assert_eq!(effect["message"], "Use soft gold.");
        let first = endpoint.request().await;
        if running {
            finish.send(()).unwrap();
        }
        let second = endpoint.request().await;
        let (delivery, main_request) = if results(&first).next().is_some() {
            (structured(&first), second)
        } else {
            (structured(&second), first)
        };
        assert_eq!(delivery["status"], "accepted", "{delivery}");
        assert_eq!(delivery["threadId"], main);
        if let Some(active) = active {
            assert_eq!(delivery["turnId"], active["turnId"]);
            assert_eq!(delivery["disposition"], "steered");
            assert!(
                main_request["messages"]
                    .to_string()
                    .contains("Still working.")
            );
        } else {
            assert_eq!(delivery["disposition"], "started");
        }
        assert!(main_request["messages"].to_string().contains(id));
        assert!(
            main_request["messages"]
                .to_string()
                .contains("Use soft gold.")
        );
        assert!(
            !main_request["messages"]
                .to_string()
                .contains("Private side detail.")
        );
        call(&mut client, CLOSE, json!({"sideChatId":id})).await;
        settled(&mut client, &main).await;
        let status = query(
            &mut client,
            &cwd,
            json!({"action":"status","threadId":main,"inputId":delivery["inputId"]}),
        )
        .await;
        assert_eq!(status["inputMatched"], true, "{status}");
        assert_eq!(status["inputPosition"], delivery["position"]);
        if main != original {
            let unrelated = query(
                &mut client,
                &cwd,
                json!({"action":"read","threadId":original}),
            )
            .await;
            assert!(!unrelated.to_string().contains("Use soft gold."));
        }
        client.close().await;
        let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
        load(&mut client, &cwd, &main).await;
        let events = replay(&mut client, &cwd, &main).await;
        let received: Vec<_> = events
            .iter()
            .filter(|e| e["update"]["content"]["text"] == "Use soft gold.")
            .collect();
        assert_eq!(received.len(), 1, "{events:?}");
        let origin = &received[0]["_meta"][WINDOW]["delivery"];
        assert_eq!(origin["session"], id);
        assert_eq!(origin["temporary"], true);
        assert!(origin["label"].is_null());
        assert!(!json!(events).to_string().contains("Private side detail."));
        assert_eq!(origin["delivery"], delivery["requestId"]);
        client.close().await;
        endpoint.done().await;
    }
}

#[tokio::test]
async fn a_side_cannot_address_a_different_saved_chat_or_another_side_even_with_its_id() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let (send, args) = action("send_message_to_thread");
    let (forward, sibling_args) = action("send_message_to_thread");
    let mut provider = Endpoint::start(vec![
        Reply::Finished("Parent answer."),
        Reply::Finished("Follow-up received."),
        send,
        Reply::Finished("I cannot address that chat."),
        forward,
        Reply::Finished("I cannot address a sibling."),
    ])
    .await;
    let mut client = start(
        &cwd.join("state"),
        &provider.url,
        std::slice::from_ref(&cwd),
        true,
    )
    .await;
    let main = new_chat(&mut client, &cwd).await;
    let other = new_chat(&mut client, &cwd).await;
    submit(
        &mut client,
        &main,
        "initial",
        "Send this to a different chat from now on.",
    )
    .await;
    provider.request().await;
    settled(&mut client, &main).await;
    // Even a genuine local sender in the latest turn is not the chat
    // that created Main. A side must not infer ancestry from a transcript.
    let list = query(&mut client, &cwd, json!({"action":"list"})).await;
    let mut incoming = settings::peer(
        &cwd,
        "follow",
        json!({"action":"send","threadId":main,"message":"Please send me a recap."}),
    );
    incoming["origin"]["owner"] = list["ownerId"].clone();
    incoming["origin"]["session"] = json!(other);
    call(&mut client, PREPARE, incoming.clone()).await;
    assert_eq!(
        call(&mut client, COMMIT, incoming).await["status"],
        "accepted"
    );
    provider.request().await;
    settled(&mut client, &main).await;
    client.close().await;
    let mut client = start(
        &cwd.join("state"),
        &provider.url,
        std::slice::from_ref(&cwd),
        false,
    )
    .await;
    load(&mut client, &cwd, &main).await;
    load(&mut client, &cwd, &other).await;
    let parent_before = settled(&mut client, &main).await;
    let other_before = snapshot(&mut client, &other).await;
    let child = call(&mut client, OPEN, json!({"sessionId":main})).await;
    let side = child["sideChatId"].as_str().unwrap();
    let forbidden = json!({"cwd":cwd,"requestId":"human","write":{"action":"send","threadId":side,"message":"Not a destination."}});
    let refused = client.request(PREPARE, forbidden).await;
    assert!(refused.get("error").is_some(), "{refused}");
    args.set(json!({"threadId":other,"message":"Inherited instruction."}))
        .unwrap();
    submit(
        &mut client,
        side,
        "explain",
        "Explain the first answer privately.",
    )
    .await;
    let first = provider.request().await;
    assert!(
        first["messages"]
            .to_string()
            .contains("Send this to a different chat")
    );
    let denied = timeout(Duration::from_secs(5), provider.request())
        .await
        .expect("a side has no authority to propose a different destination");
    assert_ne!(results(&denied).last().unwrap()["status"], "succeeded");
    settled(&mut client, side).await;
    let sibling = call(&mut client, OPEN, json!({"sessionId":main})).await;
    let sibling = sibling["sideChatId"].as_str().unwrap();
    sibling_args
        .set(json!({"threadId":sibling,"message":"Send the recap."}))
        .unwrap();
    submit(
        &mut client,
        side,
        "sibling",
        "Send my recap to the other temporary side.",
    )
    .await;
    provider.request().await;
    let denied = timeout(Duration::from_secs(5), provider.request())
        .await
        .expect("a sibling cannot be proposed even with an explicit request");
    assert_ne!(results(&denied).last().unwrap()["status"], "succeeded");
    settled(&mut client, side).await;
    let untouched = snapshot(&mut client, sibling).await;
    assert!(untouched["current"].is_null() && untouched["latest"].is_null());
    assert_eq!(parent_before, snapshot(&mut client, &main).await);
    assert_eq!(other_before, snapshot(&mut client, &other).await);
    client.close().await;
    provider.done().await;
}

#[tokio::test]
async fn a_chat_cannot_read_or_send_to_itself_through_peer_routes() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let (read, source) = action("read_thread");
    let (send, target) = action("send_message_to_thread");
    let mut endpoint = Endpoint::start(vec![
        read,
        send,
        Reply::Finished("Use the current conversation."),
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
    let owner = query(&mut client, &cwd, json!({"action":"list"})).await["ownerId"].clone();
    source.set(json!({"threadId":id})).unwrap();
    target
        .set(json!({"threadId":id,"ownerId":owner,"cwd":cwd,"message":"Repeat."}))
        .unwrap();
    submit(
        &mut client,
        &id,
        "request",
        "Read this chat and send it a correction.",
    )
    .await;
    endpoint.request().await;
    // No route callback or human grant should be needed to refuse either call.
    for expected in ["use_current_chat_history", "chat_scope_unavailable"] {
        let reply = timeout(Duration::from_secs(5), endpoint.request())
            .await
            .expect("the caller must reject itself before proposing a delivery");
        let result = results(&reply).last().unwrap();
        assert_ne!(result["status"], "succeeded", "{result}");
        assert!(result.to_string().contains(expected), "{result}");
    }
    let before = settled(&mut client, &id).await;
    // Even a negotiated supervisor cannot turn this into a peer receipt.
    let mut mutation = settings::peer(
        &cwd,
        "loop",
        json!({"action":"send","threadId":id,"message":"Repeat."}),
    );
    mutation["origin"]["session"] = json!(id);
    mutation["origin"]["owner"] = owner;
    for method in [PREPARE, COMMIT, RECEIPT] {
        let refused = client.request(method, mutation.clone()).await;
        assert_eq!(
            refused["error"]["data"], "chat_scope_unavailable",
            "{refused}"
        );
    }
    assert_eq!(snapshot(&mut client, &id).await, before);
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn a_supervised_side_delivery_must_omit_the_private_title() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let mut endpoint = Endpoint::start(vec![Reply::Finished("Received.")]).await;
    let mut client = start(
        &cwd.join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        true,
    )
    .await;
    let main = new_chat(&mut client, &cwd).await;
    let child = call(&mut client, OPEN, json!({"sessionId":main})).await;
    let owner = query(&mut client, &cwd, json!({"action":"list"})).await;
    let mut request = json!({"cwd":cwd,"requestId":"reply",
        "origin":{"owner":owner["ownerId"],"session":child["sideChatId"],"workspace":cwd,
                  "temporary":true,"label":"A private question","delivery":"reply"},
        "write":{"action":"send","threadId":main,"message":"Only this text."}});
    for method in [PREPARE, COMMIT] {
        let rejected = client.request(method, request.clone()).await;
        assert!(rejected.get("error").is_some(), "{rejected}");
    }
    assert!(snapshot(&mut client, &main).await["current"].is_null());
    request["origin"]["label"] = Value::Null;
    assert_eq!(
        call(&mut client, PREPARE, request.clone()).await["status"],
        "prepared"
    );
    assert_eq!(
        call(&mut client, COMMIT, request).await["status"],
        "accepted"
    );
    let received = endpoint.request().await["messages"].to_string();
    assert!(received.contains("Only this text.") && !received.contains("A private question"));
    settled(&mut client, &main).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn declined_sends_never_start_a_target_or_apply_settings() {
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let cwd = root.path().canonicalize().unwrap();
    let (send, args) = action("send_message_to_thread");
    let mut endpoint = Endpoint::start(vec![send, Reply::Finished("Declined.")]).await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
    let a = new_chat(&mut client, &cwd).await;
    let b = new_chat(&mut client, &cwd).await;
    args.set(json!({"threadId":b,"message":"Consider blue.","model":"fixture-model","reasoningEffort":"medium"})).unwrap();
    let before = snapshot(&mut client, &b).await;
    let request = submit(&mut client, &a, "user", "Send a message.").await;
    endpoint.request().await;
    let effect = approve(&mut client, &a, &request["turnId"], "decline").await;
    assert_eq!(effect["thread_id"], b);
    assert_eq!(
        effect["owner_id"],
        query(&mut client, &cwd, json!({"action":"list"})).await["ownerId"]
    );
    assert_eq!(effect["reasoning_effort"], "medium");
    assert_eq!(effect["model"], "fixture-model");
    let result = endpoint.request().await;
    assert_ne!(results(&result).last().unwrap()["status"], "succeeded");
    settled(&mut client, &a).await;
    assert_eq!(snapshot(&mut client, &b).await, before);
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn stop_before_delivery_approval_leaves_the_destination_untouched() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let (send, args) = action("send_message_to_thread");
    let mut endpoint = Endpoint::start(vec![send]).await;
    let mut client = start(
        &cwd.join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        false,
    )
    .await;
    let sender = new_chat(&mut client, &cwd).await;
    let target = new_chat(&mut client, &cwd).await;
    args.set(json!({"threadId":target,"message":"Switch to orange.","reasoningEffort":"medium"}))
        .unwrap();
    let before = snapshot(&mut client, &target).await;
    let input = submit(&mut client, &sender, "send", "Ask for orange.").await;
    endpoint.request().await;
    let pending = pending_delivery(&mut client, &sender, &input["turnId"]).await;
    let basis = snapshot(&mut client, &sender).await;
    let answer = json!({"sessionId":sender,"turnId":input["turnId"],"waitId":pending["approvals"][0]["waitId"],
        "requestId":"stale-approval","expectedSessionRevision":basis["sessionRevision"],
        "expectedControlRevision":pending["controlRevision"],"decision":"approve_once"});
    call(
        &mut client,
        "_co.grida/session/stop",
        crate::lifecycle::task_basis(&basis, &sender, "stop"),
    )
    .await;
    assert_eq!(
        settled(&mut client, &sender).await["latest"]["status"],
        "cancelled"
    );
    let late = client
        .request("_co.grida/session/answer-approval", answer)
        .await;
    assert!(late.get("error").is_some(), "{late}");
    assert_eq!(snapshot(&mut client, &target).await, before);
    quiet_for(&mut endpoint, Duration::from_millis(100)).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn stop_after_dispatch_preserves_the_receipt_even_if_the_acknowledgement_was_lost() {
    for lost in [false, true] {
        let root = TempDir::new().unwrap();
        let a_cwd = root.path().canonicalize().unwrap();
        let folder = TempDir::new().unwrap();
        let b_cwd = folder.path().canonicalize().unwrap();
        let (create, args) = action("create_thread");
        args.set(json!({"cwd":b_cwd,"title":"Lighting","message":"Use cobalt."}))
            .unwrap();
        let mut source = Endpoint::start(vec![create]).await;
        let mut target = Endpoint::start(vec![Reply::Finished("Done.")]).await;
        let mut a = start(
            &a_cwd.join("a"),
            &source.url,
            std::slice::from_ref(&a_cwd),
            true,
        )
        .await;
        let mut b = start(
            &a_cwd.join("b"),
            &target.url,
            std::slice::from_ref(&b_cwd),
            true,
        )
        .await;
        let sender = new_chat(&mut a, &a_cwd).await;
        let input = submit(&mut a, &sender, "send", "Ask a new chat for cobalt.").await;
        source.request().await;
        approve(&mut a, &sender, &input["turnId"], "approve_once").await;
        let dispatch = a.read_reply().await;
        assert_eq!(dispatch["params"]["request"]["kind"], "deliver");
        let mutation = dispatch["params"]["request"]["mutation"].clone();
        let prepared = call(&mut b, PREPARE, mutation.clone()).await;
        let id = prepared["threadId"].as_str().unwrap();
        load(&mut b, &b_cwd, id).await;
        let receipt = call(&mut b, COMMIT, mutation.clone()).await;
        assert_eq!(receipt["status"], "accepted", "{receipt}");
        let basis = snapshot(&mut a, &sender).await;
        call(
            &mut a,
            "_co.grida/session/stop",
            crate::lifecycle::task_basis(&basis, &sender, "stop"),
        )
        .await;
        if lost {
            a.reject(&dispatch["id"], "lost acknowledgement").await;
            let check = timeout(Duration::from_secs(2), a.read_reply())
                .await
                .expect("reconcile after dispatch");
            assert_eq!(check["params"]["request"]["kind"], "receipt");
            assert_eq!(check["params"]["request"]["mutation"], mutation);
            a.respond(&check["id"], call(&mut b, RECEIPT, mutation.clone()).await)
                .await;
        } else {
            a.respond(&dispatch["id"], receipt.clone()).await;
        }
        let final_view = settled(&mut a, &sender).await;
        assert_eq!(final_view["latest"]["status"], "cancelled", "{final_view}");
        let journal = replay(&mut a, &a_cwd, &sender).await;
        assert!(
            journal
                .iter()
                .any(|event| event["update"]["rawOutput"]["structured"] == receipt),
            "{journal:?}"
        );
        target.request().await;
        settled(&mut b, id).await;
        assert_eq!(call(&mut b, COMMIT, mutation.clone()).await, receipt);
        let delivered = replay(&mut b, &b_cwd, id).await;
        assert_eq!(
            delivered
                .iter()
                .filter(|event| event["_meta"][WINDOW]["delivery"] == mutation["origin"])
                .count(),
            1
        );
        quiet_for(&mut target, Duration::from_millis(100)).await;
        a.close().await;
        b.close().await;
        source.done().await;
        target.done().await;
    }
}

#[tokio::test]
async fn two_owners_route_once_and_reconcile_a_lost_response_without_a_second_delivery() {
    let root = TempDir::new().unwrap();
    let a_dir = TempDir::new().unwrap();
    let b_dir = TempDir::new().unwrap();
    let a_cwd = a_dir.path().canonicalize().unwrap();
    let b_cwd = b_dir.path().canonicalize().unwrap();
    let a_state = root.path().join("a");
    let b_state = root.path().join("b");
    let (send, args) = action("create_thread");
    args.set(json!({"cwd":b_cwd,"title":"Other","message":"Please reply automatically."}))
        .unwrap();
    let mut original = Endpoint::start(vec![send, Reply::Finished("Delivered.")]).await;
    let (reply, reply_args) = action("send_message_to_thread");
    let mut receiver =
        Endpoint::start(vec![reply, Reply::Finished("I cannot reply on my own.")]).await;
    let mut a = start(&a_state, &original.url, std::slice::from_ref(&a_cwd), true).await;
    let mut b = start(&b_state, &receiver.url, std::slice::from_ref(&b_cwd), true).await;
    let sender = new_chat(&mut a, &a_cwd).await;
    reply_args
        .set(json!({"cwd":a_cwd,"threadId":sender,"message":"yes"}))
        .unwrap();
    let input = submit(
        &mut a,
        &sender,
        "user",
        "Create Other in the admitted folder.",
    )
    .await;
    original.request().await;
    let started = live_call(&mut a, "create_thread", "running").await;
    let effect = approve(&mut a, &sender, &input["turnId"], "approve_once").await;
    assert_eq!(effect["cwd"], json!(b_cwd));
    let delivery = a.read_reply().await;
    assert_eq!(delivery["method"], ROUTE, "{delivery}");
    let params = &delivery["params"];
    assert_eq!(params["caller"]["sessionId"], sender);
    assert_eq!(params["caller"]["turnId"], input["turnId"]);
    assert_eq!(params["caller"]["cwd"], json!(a_cwd));
    assert_eq!(params["request"]["kind"], "deliver");
    let mutation = &params["request"]["mutation"];
    assert_eq!(mutation["origin"]["session"], sender);
    assert_eq!(mutation["origin"]["delivery"], mutation["requestId"]);
    let prepared = call(&mut b, PREPARE, mutation.clone()).await;
    let target = prepared["threadId"].as_str().unwrap();
    load(&mut b, &b_cwd, target).await;
    let first = b.send(COMMIT, mutation.clone()).await;
    let second = b.send(COMMIT, mutation.clone()).await;
    let mut replies = Vec::new();
    let mut live = Vec::new();
    timeout(WAIT, async {
        while replies.len() < 2 || live.is_empty() {
            let frame = b.read_frame().await;
            if frame["id"] == first || frame["id"] == second {
                assert!(frame.get("result").is_some(), "{frame}");
                replies.push(frame["result"].clone());
            }
            if frame["params"]["_meta"][LIVE]["delivery"].is_object() {
                live.push(frame["params"].clone());
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(replies[0], replies[1]);
    assert_eq!(replies[0]["disposition"], "started");
    assert_eq!(live.len(), 1);
    assert_eq!(live[0]["_meta"][LIVE]["delivery"], mutation["origin"]);
    assert_eq!(
        live[0]["update"]["content"]["text"],
        mutation["write"]["message"]
    );
    a.reject(&delivery["id"], "lost acknowledgement").await;
    let retry = a.read_reply().await;
    assert_eq!(retry["params"]["caller"], params["caller"]);
    assert_eq!(retry["params"]["request"]["kind"], "receipt");
    assert_eq!(retry["params"]["request"]["mutation"], *mutation);
    let receipt = call(&mut b, RECEIPT, mutation.clone()).await;
    assert_eq!(receipt, replies[0]);
    a.respond(&retry["id"], receipt.clone()).await;
    let finished = live_call(&mut a, "create_thread", "succeeded").await;
    assert!(started["update"]["toolCallId"].is_string());
    assert_eq!(
        started["update"]["toolCallId"],
        finished["update"]["toolCallId"]
    );
    assert_eq!(
        started["_meta"][LIVE]["messageId"],
        finished["_meta"][LIVE]["messageId"]
    );
    assert_eq!(finished["update"]["rawOutput"]["structured"], receipt);
    assert_eq!(structured(&original.request().await), receipt);
    let received = receiver.request().await;
    assert!(
        received["messages"]
            .to_string()
            .contains("Please reply automatically.")
    );
    let refused = timeout(Duration::from_secs(5), receiver.request())
        .await
        .expect("no automatic reply or approval wait");
    let reply = results(&refused).last().unwrap();
    assert_ne!(reply["status"], "succeeded", "{reply}");
    settled(&mut a, &sender).await;
    settled(&mut b, target).await;
    let list = query(&mut b, &b_cwd, json!({"action":"list"})).await;
    assert_eq!(list["threads"].as_array().unwrap().len(), 1);
    let events = replay(&mut b, &b_cwd, target).await;
    let typed = events
        .iter()
        .find(|e| e["_meta"][WINDOW]["delivery"].is_object())
        .unwrap();
    assert_eq!(typed["_meta"][WINDOW]["delivery"], mutation["origin"]);
    let (legacy, events) = crate::live_catalog::stdio_replay(
        &mut b,
        "session/load",
        json!({"cwd":b_cwd,"sessionId":target,"mcpServers":[]}),
    )
    .await;
    assert!(legacy.get("result").is_some());
    let full = events
        .iter()
        .find(|e| e["_meta"][CAP]["delivery"].is_object())
        .unwrap();
    assert_eq!(full["_meta"][CAP]["delivery"], mutation["origin"]);
    assert_eq!(
        full["update"]["content"]["text"],
        mutation["write"]["message"]
    );
    a.close().await;
    b.close().await;
    original.done().await;
    receiver.done().await;
}

#[tokio::test]
async fn only_human_queue_input_can_wait_behind_a_paused_or_stopped_turn() {
    use crate::lifecycle::{queue_basis, queue_ids, task_basis};
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let mut endpoint =
        Endpoint::start(vec![Reply::Hold("Pausing."), Reply::Finished("Resumed.")]).await;
    let mut client = start(
        &cwd.join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        true,
    )
    .await;
    let id = new_chat(&mut client, &cwd).await;
    submit(&mut client, &id, "original", "Work.").await;
    endpoint.request().await;
    let write = json!({"action":"send","threadId":id,"message":"Peer must wait."});
    for (stopping, method) in [
        (false, "_co.grida/session/pause"),
        (true, "_co.grida/session/stop"),
    ] {
        let basis = snapshot(&mut client, &id).await;
        call(
            &mut client,
            method,
            task_basis(&basis, &id, if stopping { "stop" } else { "pause" }),
        )
        .await;
        let idle = timeout(WAIT, async {
            loop {
                let view = snapshot(&mut client, &id).await;
                if (stopping && view["current"].is_null() && view["admissionPaused"] == true)
                    || (!stopping && view["current"]["disposition"] == "suspended")
                {
                    break view;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let status = query(&mut client, &cwd, json!({"action":"status","threadId":id})).await;
        assert_eq!(
            status["status"],
            if stopping { "stopped" } else { "paused" },
            "{status}"
        );
        assert_eq!(
            status["wakeReason"],
            if stopping {
                "turnCompleted"
            } else {
                "inactiveStatus"
            }
        );
        let peer = settings::peer(
            &cwd,
            if stopping {
                "stopped-peer"
            } else {
                "paused-peer"
            },
            write.clone(),
        );
        assert_eq!(
            call(&mut client, PREPARE, peer.clone()).await["status"],
            "prepared"
        );
        let rejected = call(&mut client, COMMIT, peer).await;
        assert_eq!(rejected["status"], "failed", "{rejected}");
        assert_eq!(rejected["error"], "chat_not_ready");
        assert_eq!(idle, snapshot(&mut client, &id).await);
    }
    let send = json!({"cwd":cwd,"requestId":"human","write":{"action":"send","threadId":id,"message":"My next request."}});
    call(&mut client, PREPARE, send.clone()).await;
    let held = call(&mut client, COMMIT, send.clone()).await;
    assert_eq!(held["resume"], "held", "{held}");
    assert_eq!(held["disposition"], "queued");
    assert_eq!(held, call(&mut client, COMMIT, send.clone()).await);
    let view = snapshot(&mut client, &id).await;
    assert_eq!(queue_ids(&view), [held["inputId"].as_str().unwrap()]);
    let state = query(
        &mut client,
        &cwd,
        json!({"action":"status","threadId":id,"inputId":held["inputId"]}),
    )
    .await;
    assert_eq!(state["status"], "queued", "{state}");
    assert!(state["wakeReason"].is_null());
    assert!(state["lastAssistantMessage"].is_null());
    quiet_for(&mut endpoint, Duration::from_millis(120)).await;
    call(
        &mut client,
        "_co.grida/session/resume-queue",
        queue_basis(&view, &id, "release"),
    )
    .await;
    let model = endpoint.request().await;
    assert!(model["messages"].to_string().contains("My next request."));
    assert!(!model["messages"].to_string().contains("Peer must wait."));
    settled(&mut client, &id).await;
    assert_eq!(held, call(&mut client, RECEIPT, send).await);
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn an_unrelated_receipt_and_an_unavailable_owner_never_confirm_or_resend() {
    let root = TempDir::new().unwrap();
    let dir = TempDir::new().unwrap();
    let cwd = dir.path().canonicalize().unwrap();
    let (send, args) = action("send_message_to_thread");
    args.set(json!({"threadId":"lighting","message":"Use cobalt."}))
        .unwrap();
    let mut endpoint = Endpoint::start(vec![send]).await;
    let mut client = start(
        &root.path().join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        true,
    )
    .await;
    let sender = new_chat(&mut client, &cwd).await;
    let turn = submit(&mut client, &sender, "request", "Send the correction.").await;
    endpoint.request().await;
    approve(&mut client, &sender, &turn["turnId"], "approve_once").await;
    let delivery = client.read_reply().await;
    assert_eq!(delivery["method"], ROUTE);
    assert_eq!(delivery["params"]["request"]["kind"], "deliver");
    let mutation = &delivery["params"]["request"]["mutation"];
    client
        .respond(
            &delivery["id"],
            json!({
                "cwd":cwd,"ownerId":mutation["origin"]["owner"],"threadId":"lighting",
                "requestId":mutation["requestId"],"created":false,"settings":"unchanged",
                "status":"accepted","disposition":"started","turnId":"older",
                "inputId":"unrelated","position":4
            }),
        )
        .await;
    let check = client.read_reply().await;
    assert_eq!(check["method"], ROUTE);
    assert_eq!(check["params"]["request"]["kind"], "receipt");
    assert_eq!(check["params"]["request"]["mutation"], *mutation);
    client.reject(&check["id"], "disconnected").await;
    // Uncertain side effects stop the turn instead of letting the model retry.
    let final_view = settled(&mut client, &sender).await;
    assert_eq!(final_view["latest"]["status"], "uncertain", "{final_view}");
    let events = replay(&mut client, &cwd, &sender).await;
    assert!(
        events
            .iter()
            .any(|event| event.to_string().contains("chat_delivery_unconfirmed")),
        "{events:?}"
    );
    assert!(
        !events
            .iter()
            .any(|event| event.to_string().contains("unrelated"))
    );
    quiet_for(&mut endpoint, Duration::from_millis(100)).await;
    client.close().await;
    endpoint.done().await;
}
