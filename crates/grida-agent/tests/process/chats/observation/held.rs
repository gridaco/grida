//! GRIDA-SEC-004 — an accepted peer correction cannot answer a local approval.
//! Its receipt survives restart even when Stop discards the pending correction.
use super::*;
use crate::approvals::Fixture;
use crate::chats::review::launch_with_routes;

pub(super) fn assert_steered(receipt: &Value, turn: &Value) {
    assert_eq!(receipt["status"], "accepted", "{receipt}");
    assert_eq!(receipt["disposition"], "steered", "{receipt}");
    assert_eq!(receipt["turnId"], *turn, "{receipt}");
    assert!(receipt["inputId"].is_string());
}

pub(super) async fn check_input(client: &mut Client, cwd: &Path, receipt: &Value, matched: bool) {
    let status = query(
        client,
        cwd,
        json!({"action":"status","threadId":receipt["threadId"],"inputId":receipt["inputId"]}),
    )
    .await;
    assert_eq!(status["inputMatched"], matched, "{status}");
    if matched {
        assert_eq!(status["turnId"], receipt["turnId"]);
    } else {
        assert!(status["lastAssistantMessage"].is_null(), "{status}");
        assert!(status["lastTool"].is_null(), "{status}");
    }
}

pub(super) async fn check_transcript(client: &mut Client, cwd: &Path, id: &str, expected: &[&str]) {
    let read = query(client, cwd, json!({"action":"read","threadId":id})).await;
    let delivered = read["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["delivery"].is_object())
        .map(|item| item["text"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(delivered, expected, "{read}");
}

pub(super) fn check_release(request: &Value, tool_result: &str, corrections: &[&str]) {
    let messages = request["messages"].as_array().unwrap();
    let tool = messages
        .iter()
        .position(|message| {
            message["role"] == "tool" && message["content"].as_str().unwrap().contains(tool_result)
        })
        .expect("human decision must produce the tool result");
    let delivered = messages
        .iter()
        .enumerate()
        .filter_map(|(i, message)| {
            let text = message["content"].as_str()?;
            if !text.contains("sourceChatId") {
                return None;
            }
            assert!(i > tool, "peer input arrived before the tool result");
            assert_eq!(message["role"], "user");
            Some(text)
        })
        .collect::<Vec<_>>();
    assert_eq!(delivered.len(), corrections.len());
    for (text, expected) in delivered.iter().zip(corrections) {
        assert!(
            text.contains(&format!(r#""message":{}"#, json!(expected))),
            "{text}"
        );
    }
}

#[tokio::test]
async fn allow_releases_ordered_peer_corrections_once_after_reopening_the_approval() {
    exercise(false).await;
}

#[tokio::test]
async fn stop_discards_peer_corrections_without_replaying_them_after_restart() {
    exercise(true).await;
}

async fn exercise(stop: bool) {
    const NOTE: &str = "Local read authorized once.";
    const CORRECTIONS: [&str; 2] = ["First use cobalt.", "Then send a reply."];
    let fixture = Fixture::new(false);
    std::fs::write(fixture.extra.join("note.txt"), NOTE).unwrap();
    let cwd = &fixture.primary;
    let mut replies = vec![
        Reply::Finished("Earlier unrelated answer."),
        Reply::Tool("read_file", r#"{"directory":"extra","path":"note.txt"}"#),
    ];
    if !stop {
        replies.extend([
            Reply::Tool("create_thread", r#"{"message":"Unauthorized reply."}"#),
            Reply::Finished("No reply sent."),
        ]);
    }
    let mut endpoint = Endpoint::start(replies).await;
    let mut client = launch_with_routes(&fixture, &endpoint.url, true).await;
    let id = new_chat(&mut client, cwd).await;
    let peer = new_chat(&mut client, cwd).await;
    submit(&mut client, &id, "first", "Summarize the previous draft.").await;
    endpoint.request().await;
    settled(&mut client, &id).await;
    let owner = query(&mut client, cwd, json!({"action":"list"})).await;
    let submitted = submit(&mut client, &id, "read", "Read Extra's note.txt.").await;
    let turn = &submitted["turnId"];
    endpoint.request().await;
    timeout(WAIT, async {
        loop {
            let view = snapshot(&mut client, &id).await;
            if view["current"]["disposition"] == "suspended"
                && view["current"]["inputNeeded"] == true
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let pending = pending_delivery(&mut client, &id, turn).await;
    let displayed = snapshot(&mut client, &id).await;
    assert_eq!(pending["approvals"][0]["request"]["directory"], "extra");
    let mut accepted = Vec::new();
    for (index, text) in CORRECTIONS.iter().enumerate() {
        let mut mutation = settings::peer(
            cwd,
            &format!("correction-{index}"),
            json!({"action":"send","threadId":id,"message":text}),
        );
        mutation["origin"]["owner"] = owner["ownerId"].clone();
        mutation["origin"]["session"] = json!(peer);
        let prepared = call(&mut client, PREPARE, mutation.clone()).await;
        assert_eq!(prepared["status"], "prepared", "{prepared}");
        let receipt = call(&mut client, COMMIT, mutation.clone()).await;
        assert_steered(&receipt, turn);
        check_input(&mut client, cwd, &receipt, false).await;
        accepted.push((mutation, receipt));
    }
    assert_ne!(accepted[0].1["inputId"], accepted[1].1["inputId"]);
    check_transcript(&mut client, cwd, &id, &[]).await;
    quiet_for(&mut endpoint, Duration::from_millis(100)).await;
    client.close().await;
    let mut client = launch_with_routes(&fixture, &endpoint.url, true).await;
    load(&mut client, cwd, &id).await;
    for (mutation, receipt) in &accepted {
        assert_eq!(call(&mut client, COMMIT, mutation.clone()).await, *receipt);
        check_input(&mut client, cwd, receipt, false).await;
    }
    check_transcript(&mut client, cwd, &id, &[]).await;
    let restored = pending_delivery(&mut client, &id, turn).await;
    assert_eq!(restored["approvals"], pending["approvals"]);
    let before = snapshot(&mut client, &id).await;
    assert_eq!(before["sessionRevision"], displayed["sessionRevision"]);
    let collision = client
        .request(
            "_co.grida/session/steer",
            json!({
                "task":task_basis(&before,&id,accepted[0].1["inputId"].as_str().unwrap()),
                "expectedHistoryPosition":before["current"]["historyPosition"],
                "prompt":[{"type":"text","text":"A different human correction."}]
            }),
        )
        .await;
    assert_eq!(
        collision["error"]["data"], "request_identity_reused",
        "{collision}"
    );
    check_input(&mut client, cwd, &accepted[0].1, false).await;
    assert_eq!(before["current"]["inputNeeded"], true);
    assert_eq!(before["current"]["turnId"], *turn);
    assert_eq!(before["queue"], json!([]));
    if stop {
        call(
            &mut client,
            "_co.grida/session/stop",
            task_basis(&before, &id, "stop"),
        )
        .await;
        assert_eq!(
            settled(&mut client, &id).await["latest"]["status"],
            "cancelled"
        );
    } else {
        call(
            &mut client,
            "_co.grida/session/answer-approval",
            json!({
                "sessionId":id, "turnId":turn, "requestId":"local-decision",
                "waitId":pending["approvals"][0]["waitId"],
                "expectedSessionRevision":displayed["sessionRevision"],
                "expectedControlRevision":pending["controlRevision"],
                "decision":"approve_once"
            }),
        )
        .await;
        let resumed = endpoint.request().await;
        check_release(&resumed, NOTE, &CORRECTIONS);
        let denial = results(&endpoint.request().await).last().unwrap();
        assert!(
            denial.to_string().contains("chat_direct_request_required"),
            "{denial}"
        );
        settled(&mut client, &id).await;
    }
    client.close().await;
    let mut client = launch_with_routes(&fixture, &endpoint.url, true).await;
    load(&mut client, cwd, &id).await;
    for (mutation, receipt) in accepted {
        assert_eq!(call(&mut client, RECEIPT, mutation.clone()).await, receipt);
        assert_eq!(call(&mut client, COMMIT, mutation).await, receipt);
        check_input(&mut client, cwd, &receipt, !stop).await;
    }
    check_transcript(&mut client, cwd, &id, if stop { &[] } else { &CORRECTIONS }).await;
    let final_view = snapshot(&mut client, &id).await;
    assert!(final_view["current"].is_null(), "{final_view}");
    assert_eq!(final_view["latest"]["turnId"], *turn);
    assert_eq!(final_view["queue"], json!([]));
    quiet_for(&mut endpoint, Duration::from_millis(100)).await;
    client.close().await;
    endpoint.done().await;
}
