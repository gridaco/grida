use super::lifecycle::{
    prompt_request, queue_basis, session_snapshot, task_basis, terminate_shared_server,
    wait_for_snapshot,
};
use super::*;
use crate::summaries::reported_usage_answer;
use agent_kit_core::history::HistoryRecord;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::Message;

#[path = "compaction/limits.rs"]
mod limits;

const COMPACT_START: &str = "co.grida/session/compact/start";
const START_COMPACTION: &str = "_co.grida/session/compact/start";

async fn client(url: &str) -> SharedSocket {
    let mut socket = connect_shared(url, Some(SERVER_TOKEN), None, None)
        .await
        .unwrap();
    let mut initialize = extension_initialize();
    initialize["clientCapabilities"]["_meta"]["co.grida/session/compact"] = 1.into();
    initialize["clientCapabilities"]["_meta"][COMPACT_START] = 1.into();
    let reply = ws_rpc(&mut socket, 1, "initialize", initialize).await;
    assert_eq!(
        reply["result"]["agentCapabilities"]["_meta"]["co.grida/session/compact"],
        1
    );
    assert_eq!(
        reply["result"]["agentCapabilities"]["_meta"][COMPACT_START],
        1
    );
    socket
}

async fn collect(
    socket: &mut SharedSocket,
    id: u64,
    method: &str,
    params: Value,
) -> (Value, Vec<Value>) {
    timeout(WAIT, async {
        let request = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
        socket
            .send(Message::Text(request.to_string().into()))
            .await
            .unwrap();
        let mut updates = Vec::new();
        loop {
            let frame = socket.next().await.unwrap().unwrap();
            let Message::Text(line) = frame else { continue };
            let value: Value = serde_json::from_str(line.as_str()).unwrap();
            if value["id"] == id {
                return (value, updates);
            }
            if value["method"] == "session/update" {
                updates.push(value["params"]["update"].clone());
            }
        }
    })
    .await
    .unwrap()
}

async fn create(socket: &mut SharedSocket, cwd: &Path) -> String {
    let (reply, updates) =
        collect(socket, 2, "session/new", json!({"cwd":cwd,"mcpServers":[]})).await;
    let catalog = updates
        .iter()
        .find(|update| update["sessionUpdate"] == "available_commands_update")
        .unwrap();
    assert_eq!(catalog["availableCommands"][0]["name"], "compact");
    assert_eq!(catalog["availableCommands"][1]["name"], "fork");
    reply["result"]["sessionId"].as_str().unwrap().into()
}

async fn load(socket: &mut SharedSocket, session: &str, cwd: &Path) -> Vec<String> {
    let (reply, updates) = collect(
        socket,
        2,
        "session/load",
        json!({"sessionId":session,"cwd":cwd,"mcpServers":[]}),
    )
    .await;
    assert!(reply.get("result").is_some(), "{reply}");
    updates
        .into_iter()
        .filter_map(|update| update["content"]["text"].as_str().map(str::to_owned))
        .collect()
}

async fn prompt(socket: &mut SharedSocket, id: u64, session: &str, text: &str) -> Value {
    ws_rpc(
        socket,
        id,
        "session/prompt",
        json!({
            "sessionId":session,"prompt":[{"type":"text","text":text}],
        }),
    )
    .await
}

fn compact(session: &str, id: &str) -> Value {
    json!({"sessionId":session,"requestId":id})
}

fn offers_tool(request: &Value, name: &str) -> bool {
    request["tools"]
        .as_array()
        .is_some_and(|tools| tools.iter().any(|tool| tool["function"]["name"] == name))
}

fn assert_plan_request(request: &Value) {
    assert!(request["messages"].to_string().contains("Plan is active"));
    for denied in ["write_file", "edit_file", "exec_command", "write_stdin"] {
        assert!(!offers_tool(request, denied), "{request}");
    }
}

async fn prime_automatic_history(
    endpoint: &mut Endpoint,
    socket: &mut SharedSocket,
    session: &str,
) -> String {
    let older = "Earlier requirements for the original archive.".to_owned();
    for (id, text) in [(3, older.as_str()), (4, "Keep this recent turn verbatim.")] {
        let result = prompt(socket, id, session, text).await;
        assert_eq!(result["result"]["stopReason"], "end_turn", "{result}");
        endpoint.request().await;
    }
    older
}

#[tokio::test]
async fn lifecycle_distinguishes_automatic_compaction_from_chat_and_manual_compaction() {
    use super::approvals::Stdio as PrivateStdio;

    const LIFECYCLE: &str = "co.grida/session/lifecycle";
    const WINDOW: &str = "co.grida/session/transcript-window";
    const ITEMS: &str = "co.grida/session/compaction-items";
    async fn observe(
        client: &mut PrivateStdio,
        method: &str,
        params: Value,
        settlements: usize,
    ) -> (Value, Vec<Value>, Vec<Value>) {
        let id = client.send(method, params).await;
        timeout(WAIT, async {
            let mut reply = None;
            let mut events = Vec::new();
            let mut compactions = Vec::new();
            loop {
                let frame = client.read_frame().await;
                if frame["id"] == id {
                    assert!(frame.get("result").is_some(), "{frame}");
                    reply = Some(frame["result"].clone());
                }
                if let Some(event) = frame["params"]["_meta"].get(LIFECYCLE) {
                    events.push(event.clone());
                }
                if let Some(item) = frame["params"]["_meta"].get(ITEMS) {
                    compactions.push(item.clone());
                }
                if events.len() >= settlements
                    && let Some(reply) = reply
                {
                    return (reply, events, compactions);
                }
            }
        })
        .await
        .unwrap()
    }

    for (summary, status) in [
        (
            Reply::Finished("An automatic context summary."),
            "succeeded",
        ),
        (Reply::Stop("length"), "failed"),
    ] {
        let temporary = TempDir::new().unwrap();
        let state = temporary.path().join("state");
        let workspace = TempDir::new().unwrap();
        let endpoint = Endpoint::start(vec![
            Reply::Finished("First original answer."),
            reported_usage_answer("Recent original answer.", 245_000, 20),
            summary,
            Reply::Finished("The queued chat reply."),
            Reply::Finished("A manual context summary."),
            Reply::Finished("The reply after reopening."),
        ])
        .await;
        let mut client = PrivateStdio::from_child(spawn_serve(&state, &endpoint.url));
        let mut capabilities = extension_initialize();
        for key in [LIFECYCLE, WINDOW, ITEMS, "co.grida/session/compact"] {
            capabilities["clientCapabilities"]["_meta"][key] = json!(1);
        }
        let ready = client.request("initialize", capabilities.clone()).await;
        assert_eq!(ready["result"]["agentCapabilities"]["_meta"][LIFECYCLE], 1);
        let created = client
            .request(
                "session/new",
                json!({"cwd":workspace.path(),"mcpServers":[]}),
            )
            .await;
        let session = created["result"]["sessionId"].as_str().unwrap();
        for text in [
            "Earlier requirements for the original archive.",
            "Recent request.",
        ] {
            let (_, facts, items) = observe(
                &mut client,
                "session/prompt",
                json!({
                    "sessionId":session,"prompt":[{"type":"text","text":text}],
                }),
                1,
            )
            .await;
            assert_eq!(facts[0]["kind"], "settled", "{facts:?}");
            assert!(items.is_empty(), "{items:?}");
        }
        let (_, facts, items) = observe(
            &mut client,
            "_co.grida/session/enqueue",
            prompt_request(session, "next-input", "Continue the chat."),
            2,
        )
        .await;
        assert_eq!(facts.len(), 2, "{facts:?}");
        assert_eq!(
            facts[0]["kind"], "automatic_compaction_settled",
            "{facts:?}"
        );
        assert_eq!(facts[0]["status"], status, "{facts:?}");
        assert_eq!(facts[1]["kind"], "settled", "{facts:?}");
        assert_eq!(facts[1]["status"], "succeeded", "{facts:?}");
        assert_ne!(facts[0]["turnId"], facts[1]["turnId"]);
        assert_eq!(items.len(), 2, "{items:?}");
        assert_eq!(items[0]["item"]["status"], "running", "{items:?}");
        assert_eq!(items[1]["item"]["status"], status, "{items:?}");
        assert_eq!(items[0]["item"]["id"], items[1]["item"]["id"]);
        assert_eq!(items[1]["item"]["automatic"], true);
        assert_eq!(items[1]["turnId"], facts[0]["turnId"]);

        let (manual, manual_facts, manual_items) = observe(
            &mut client,
            "_co.grida/session/compact",
            compact(session, "manual"),
            1,
        )
        .await;
        assert_eq!(manual["status"], "installed", "{manual}");
        assert_eq!(manual_items.len(), 2, "{manual_items:?}");
        assert_eq!(
            manual_items[0]["item"]["status"], "running",
            "{manual_items:?}"
        );
        assert_eq!(
            manual_items[1]["item"]["status"], "succeeded",
            "{manual_items:?}"
        );
        assert_eq!(manual_items[0]["item"]["id"], manual_items[1]["item"]["id"]);
        assert_eq!(manual_items[1]["item"]["automatic"], false);
        assert_eq!(manual_items[1]["turnId"], manual["turnId"]);
        assert_ne!(manual_items[1]["item"]["id"], items[1]["item"]["id"]);
        assert_eq!(
            manual_facts,
            [json!({"kind":"settled","turnId":manual["turnId"],"status":"succeeded"})]
        );
        client.close().await;

        let mut client = PrivateStdio::from_child(spawn_serve(&state, &endpoint.url));
        client.request("initialize", capabilities).await;
        let mut load = json!({
            "sessionId":session, "cwd":workspace.path(), "mcpServers":[],
            "_meta":{WINDOW:{"kind":"attach"}},
        });
        let (_, attachment_facts, attachment_items) =
            observe(&mut client, "session/load", load.clone(), 0).await;
        assert!(attachment_facts.is_empty(), "{attachment_facts:?}");
        assert!(attachment_items.is_empty(), "{attachment_items:?}");
        load["_meta"][WINDOW] = json!({"kind":"read","requestId":"after-compaction"});
        let (page, replay_facts, replay_items) =
            observe(&mut client, "session/load", load, 0).await;
        assert!(replay_facts.is_empty(), "{replay_facts:?}");
        assert!(replay_items.is_empty(), "{replay_items:?}");
        let turns = page["_meta"][WINDOW]["turns"]
            .as_array()
            .expect("transcript turns");
        for item in [&items[1], &manual_items[1]] {
            let record = turns
                .iter()
                .find(|turn| turn["turnId"] == item["turnId"])
                .unwrap();
            let replayed = record["compactions"].as_array().unwrap();
            assert_eq!(replayed.len(), 1, "{record}");
            for field in ["id", "status", "automatic"] {
                assert_eq!(replayed[0][field], item["item"][field], "{replayed:?}");
            }
            assert!(replayed[0].get("summary").is_none(), "{record}");
            assert_eq!(
                record["compaction"]["summary"], item["item"]["summary"],
                "{record}"
            );
        }
        let automatic = turns
            .iter()
            .find(|turn| turn["turnId"] == facts[0]["turnId"])
            .and_then(|turn| turn.get("compaction"));
        if status == "succeeded" {
            assert_eq!(
                automatic,
                Some(&json!({"summary":"An automatic context summary.","automatic":true})),
                "{turns:?}"
            );
        } else {
            assert!(automatic.is_none(), "{turns:?}");
        }
        assert!(
            turns
                .iter()
                .any(|turn| turn["turnId"] == facts[1]["turnId"]),
            "{turns:?}"
        );
        assert!(
            turns.iter().any(|turn| {
                turn["turnId"] == manual["turnId"]
                    && turn["compaction"]
                        == json!({"summary":"A manual context summary.","automatic":false})
            }),
            "{turns:?}"
        );
        let (submitted, fresh_facts, fresh_items) = observe(
            &mut client,
            "_co.grida/session/submit",
            prompt_request(session, "after-reopen", "Continue after reopening."),
            1,
        )
        .await;
        assert!(submitted["turnId"].is_string(), "{submitted}");
        assert!(fresh_items.is_empty(), "{fresh_items:?}");
        assert_eq!(
            fresh_facts,
            [json!({"kind":"settled","turnId":submitted["turnId"],"status":"succeeded"})]
        );
        client.close().await;
        endpoint.done().await;
    }
}

#[tokio::test]
async fn identified_submit_keeps_one_queued_receipt_during_automatic_compaction() {
    let workspace = TempDir::new().unwrap();
    identified_submit_compacts_in_regime("act", workspace.path(), None).await;
}

#[tokio::test]
async fn identified_plan_submit_compacts_without_widening_captured_authority() {
    let workspace = TempDir::new().unwrap();
    identified_submit_compacts_in_regime("plan", workspace.path(), None).await;
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
#[ignore = "requires a reviewed native helper"]
async fn identified_plan_compaction_preserves_native_read_scope_and_withholds_commands() {
    let fixture = super::approvals::Fixture::new(true);
    identified_submit_compacts_in_regime("plan", &fixture.primary, Some(&fixture.profile)).await;
}

async fn identified_submit_compacts_in_regime(
    regime: &str,
    workspace: &Path,
    profile: Option<&Path>,
) {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let (release_initial, initial_held) = tokio::sync::oneshot::channel();
    let (release, held) = tokio::sync::oneshot::channel();
    let mut endpoint = Endpoint::start(vec![
        Reply::Release("Initial direct answer.", initial_held),
        Reply::Finished("First original answer."),
        Reply::Finished("Recent original answer."),
        reported_usage_answer("Synchronous prompt answer.", 245_000, 20),
        Reply::Release("Earlier work and unresolved decisions.", held),
        Reply::Finished("Direct input answer."),
        Reply::Finished("Unexpected replay request."),
    ])
    .await;
    let (host, url) =
        shared_server_with_profile(&state, &endpoint.url, TEST_CREDENTIAL, profile).await;
    let mut socket = client(&url).await;
    let session = create(&mut socket, workspace).await;
    let mut initial = prompt_request(&session, "initial-direct", "Small identified submission.");
    initial["operatingRegime"] = regime.into();
    let ordinary = ws_rpc(&mut socket, 9, "_co.grida/session/submit", initial.clone()).await;
    assert_eq!(ordinary["result"]["disposition"], "claimed", "{ordinary}");
    assert!(ordinary["result"]["turnId"].is_string());
    let initial_request = endpoint.request().await;
    if regime == "plan" {
        assert_plan_request(&initial_request);
    }
    let retained = ws_rpc(
        &mut socket,
        90,
        "_co.grida/session/input",
        json!({"sessionId":session,"inputId":"initial-direct"}),
    )
    .await;
    assert_eq!(retained["result"]["settings"]["operatingRegime"], regime);
    let initial_retry = ws_rpc(&mut socket, 91, "_co.grida/session/submit", initial).await;
    assert_eq!(initial_retry["result"], ordinary["result"]);
    assert!(endpoint.requests.try_recv().is_err());
    release_initial.send(()).unwrap();
    wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;

    let older = prime_automatic_history(&mut endpoint, &mut socket, &session).await;
    let synchronous = prompt(
        &mut socket,
        10,
        &session,
        "Keep this standard prompt verbatim.",
    )
    .await;
    assert_eq!(
        synchronous["result"]["stopReason"], "end_turn",
        "{synchronous}"
    );
    let synchronous_request = endpoint.request().await;
    if profile.is_some() {
        assert!(offers_tool(&synchronous_request, "exec_command"));
        assert!(offers_tool(&synchronous_request, "write_stdin"));
    }
    assert_eq!(
        synchronous_request["messages"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["content"],
        "Keep this standard prompt verbatim."
    );
    assert!(synchronous_request["messages"].to_string().contains(&older));

    let mut direct = prompt_request(
        &session,
        "direct-after-history",
        "Exactly one direct input.",
    );
    direct["operatingRegime"] = regime.into();
    let pending = ws_rpc(&mut socket, 11, "_co.grida/session/submit", direct.clone()).await;
    assert_eq!(pending["result"]["disposition"], "queued", "{pending}");
    assert!(pending["result"]["turnId"].is_null());
    let summary = endpoint.request().await;
    assert!(summary.get("tools").is_none());
    let messages = summary["messages"].to_string();
    assert!(messages.contains(&older));
    assert!(!messages.contains("Keep this standard prompt verbatim."));
    assert!(!messages.contains("Exactly one direct input."));
    let current = session_snapshot(&mut socket, &session).await;
    let helper_turn = current["current"]["turnId"].as_str().unwrap().to_owned();
    let receipt_request = json!({"sessionId":session,"inputId":"direct-after-history"});
    let captured = ws_rpc(
        &mut socket,
        12,
        "_co.grida/session/input",
        receipt_request.clone(),
    )
    .await;
    assert_eq!(captured["result"]["receipt"], pending["result"]);
    assert_eq!(captured["result"]["settings"]["operatingRegime"], regime);
    let retried = ws_rpc(&mut socket, 13, "_co.grida/session/submit", direct.clone()).await;
    assert_eq!(retried["result"], pending["result"]);
    let mut changed = direct.clone();
    changed["operatingRegime"] = if regime == "plan" { "act" } else { "plan" }.into();
    let changed = ws_rpc(&mut socket, 14, "_co.grida/session/submit", changed).await;
    assert!(
        changed["error"]
            .to_string()
            .contains("submission_operating_regime_changed"),
        "{changed}"
    );
    release.send(()).unwrap();
    let user = endpoint.request().await;
    if regime == "plan" {
        assert_plan_request(&user);
        if profile.is_some() {
            assert!(offers_tool(&user, "read_file"));
        }
    }
    let messages = user["messages"].to_string();
    assert!(messages.contains("Earlier work and unresolved decisions."));
    assert!(messages.contains("Keep this standard prompt verbatim."));
    assert!(messages.contains("Synchronous prompt answer."));
    assert!(!messages.contains(&older));
    assert_eq!(
        user["messages"].as_array().unwrap().last().unwrap()["content"],
        "Exactly one direct input."
    );
    assert_eq!(messages.matches("Exactly one direct input.").count(), 1);
    wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    let settled = ws_rpc(
        &mut socket,
        15,
        "_co.grida/session/input",
        receipt_request.clone(),
    )
    .await;
    assert_eq!(
        settled["result"]["settings"],
        captured["result"]["settings"]
    );
    assert_eq!(settled["result"]["prompt"], captured["result"]["prompt"]);
    assert_eq!(settled["result"]["receipt"]["disposition"], "completed");
    assert_eq!(
        settled["result"]["receipt"]["inputPosition"],
        pending["result"]["inputPosition"]
    );
    assert_ne!(settled["result"]["receipt"]["turnId"], helper_turn);
    let transcript = load(&mut socket, &session, workspace).await.join("");
    assert_eq!(transcript.matches("Exactly one direct input.").count(), 1);
    assert!(transcript.contains(&older));
    assert!(!transcript.contains("Earlier work and unresolved decisions."));
    drop(socket);
    terminate_shared_server(host).await;

    let (host, url) =
        shared_server_with_profile(&state, &endpoint.url, TEST_CREDENTIAL, profile).await;
    let mut socket = client(&url).await;
    assert_eq!(
        load(&mut socket, &session, workspace).await.join(""),
        transcript
    );
    let reopened = ws_rpc(&mut socket, 16, "_co.grida/session/input", receipt_request).await;
    assert_eq!(reopened["result"], settled["result"]);
    let replayed = ws_rpc(&mut socket, 17, "_co.grida/session/submit", direct).await;
    assert_eq!(replayed["result"], settled["result"]["receipt"]);
    assert!(
        timeout(Duration::from_millis(150), endpoint.requests.recv())
            .await
            .is_err()
    );
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.abort().await;
}

#[tokio::test]
async fn automatic_compaction_keeps_queue_inputs_and_the_recent_context_exact() {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let (release, held) = tokio::sync::oneshot::channel();
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("First original answer."),
        reported_usage_answer("Recent original answer.", 245_000, 20),
        Reply::Release("Earlier work and unresolved decisions.", held),
        Reply::Finished("First queued answer."),
        Reply::Finished("Second queued answer."),
    ])
    .await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let session = create(&mut socket, workspace.path()).await;
    let older = prime_automatic_history(&mut endpoint, &mut socket, &session).await;
    let head = prompt_request(&session, "queue-head", "First new queued input.");
    let result = ws_rpc(&mut socket, 5, "_co.grida/session/enqueue", head.clone()).await;
    assert_eq!(result["result"]["disposition"], "queued", "{result}");
    let request = endpoint.request().await;
    assert!(request.get("tools").is_none(), "{request}");
    let source = request["messages"].to_string();
    assert!(source.contains(&older));
    assert!(!source.contains("Keep this recent turn"));
    assert!(!source.contains("First new queued input"));
    let retry = ws_rpc(&mut socket, 6, "_co.grida/session/enqueue", head).await;
    assert_eq!(
        retry,
        json!({"jsonrpc":"2.0", "id":6, "result":result["result"]})
    );
    let tail = ws_rpc(
        &mut socket,
        7,
        "_co.grida/session/enqueue",
        prompt_request(&session, "queue-tail", "Second new queued input."),
    )
    .await;
    assert_eq!(tail["result"]["disposition"], "queued", "{tail}");
    assert!(endpoint.requests.try_recv().is_err());
    release.send(()).unwrap();
    let next = endpoint.request().await["messages"].to_string();
    assert!(next.contains("Earlier work and unresolved decisions."));
    assert!(next.contains("Keep this recent turn verbatim."));
    assert!(next.contains("Recent original answer."));
    assert!(next.contains("First new queued input."));
    assert!(!next.contains("Earlier requirements"));
    assert!(!next.contains("Second new queued input."));
    let following = endpoint.request().await;
    assert_eq!(
        following["messages"].as_array().unwrap().last().unwrap()["content"],
        "Second new queued input."
    );
    wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    let transcript = load(&mut socket, &session, workspace.path()).await.join("");
    assert!(transcript.contains(&older));
    assert!(!transcript.contains("Earlier work and unresolved decisions."));
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

#[tokio::test]
async fn provider_context_rejection_compacts_once_before_the_next_input_after_restart() {
    after_provider_rejection("context_length_exceeded", "context_limit", true).await;
}

#[tokio::test]
async fn unrelated_provider_rejection_does_not_compact_after_restart() {
    after_provider_rejection("unsupported_parameter", "provider_request_rejected", false).await;
}

async fn after_provider_rejection(provider_code: &str, terminal_code: &str, compacts: bool) {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let error = json!({"error":{"type":"invalid_request_error","code":provider_code}}).to_string();
    let summary = "A concise account of the earlier agreement.";
    let mut replies = vec![
        Reply::Finished("An earlier agreement."),
        Reply::RawHttp(format!(
            "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{error}",
            error.len(),
        )),
    ];
    if compacts {
        replies.push(Reply::Finished(summary));
    }
    replies.push(Reply::Finished("The new request can continue."));
    let mut endpoint = Endpoint::start(replies).await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let session = create(&mut socket, workspace.path()).await;
    // Deliberately below the ordinary approximate byte trigger.
    let older = format!("Earlier requirements {}", "a".repeat(12_000));
    let failed_input = "Retain this rejected request.";
    assert!(
        prompt(&mut socket, 3, &session, &older)
            .await
            .get("result")
            .is_some()
    );
    endpoint.request().await;
    let failed_reply = prompt(&mut socket, 4, &session, failed_input).await;
    assert_eq!(failed_reply["error"]["data"]["code"], terminal_code);
    let rejected = endpoint.request().await["messages"].to_string();
    assert!(rejected.contains(&older));
    assert!(rejected.contains(failed_input));
    let failed = wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null() && snapshot["latest"]["status"] == "failed"
    })
    .await;
    let failed_turn = failed["latest"]["turnId"].as_str().unwrap().to_owned();
    drop(socket);
    terminate_shared_server(host).await;

    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let original = load(&mut socket, &session, workspace.path()).await.join("");
    assert!(original.contains(&older));
    assert!(original.contains(failed_input));
    assert!(endpoint.requests.try_recv().is_err());
    let new_input = "Continue with this separate, newly accepted task.";
    let accepted = ws_rpc(
        &mut socket,
        5,
        "_co.grida/session/enqueue",
        prompt_request(&session, "after-context-rejection", new_input),
    )
    .await;
    assert_eq!(accepted["result"]["disposition"], "queued", "{accepted}");
    if compacts {
        let helper = endpoint.request().await["messages"].to_string();
        assert!(helper.contains(&older));
        assert!(!helper.contains(failed_input));
        assert!(!helper.contains(new_input));
    }
    let next = endpoint.request().await["messages"].to_string();
    assert_eq!(next.contains(summary), compacts);
    assert_eq!(next.contains(&older), !compacts);
    assert!(next.contains(failed_input));
    assert_eq!(next.matches(new_input).count(), 1);
    let settled = wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null()
            && snapshot["latest"]["status"] == "succeeded"
            && snapshot["latest"]["turnId"] != failed_turn
    })
    .await;
    assert_ne!(settled["latest"]["turnId"], failed_turn);
    let transcript = load(&mut socket, &session, workspace.path()).await.join("");
    assert!(transcript.contains(&older));
    assert_eq!(transcript.matches(failed_input).count(), 1);
    assert!(!transcript.contains(summary));
    assert!(transcript.contains("The new request can continue."));
    assert!(endpoint.requests.try_recv().is_err());
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

#[tokio::test]
async fn automatic_compaction_fails_once_per_input_and_reconsiders_an_edit() {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    limits::limits(&fixture_config_home(&state), 20_000, 8_000);
    let original = "Continue using the retained history.";
    let replacement = "Continue from the retained decisions instead.";
    let summary = "Earlier archival requirements and decisions.";
    let (release, held) = tokio::sync::oneshot::channel();
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("First original answer."),
        reported_usage_answer("Recent original answer.", 11_000, 20),
        Reply::Stop("length"),
        Reply::Finished("Handled the original input."),
        Reply::Release(summary, held),
        Reply::Finished("Handled the revised input."),
    ])
    .await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let session = create(&mut socket, workspace.path()).await;
    // The local request estimate alone still exceeds the soft limit once
    // the input moves from the standalone compaction to its own turn.
    let older = format!("Earlier archival records. {}", "x".repeat(40_000));
    for (id, text) in [(3, older.as_str()), (4, "Keep this recent turn verbatim.")] {
        let result = prompt(&mut socket, id, &session, text).await;
        assert_eq!(result["result"]["stopReason"], "end_turn", "{result}");
        endpoint.request().await;
    }
    let queued = ws_rpc(
        &mut socket,
        5,
        "_co.grida/session/enqueue",
        prompt_request(&session, "input-after-failure", original),
    )
    .await;
    assert_eq!(queued["result"]["disposition"], "queued", "{queued}");
    let helper = endpoint.request().await;
    assert!(helper["messages"].to_string().contains(&older));
    assert!(helper["tools"].as_array().is_none_or(Vec::is_empty));
    assert!(!helper["messages"].to_string().contains(original));
    let next = endpoint.request().await;
    assert!(next["messages"].to_string().contains(&older));
    assert_eq!(
        next["messages"].as_array().unwrap().last().unwrap()["content"],
        original
    );
    let settled = wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    assert_eq!(settled["latest"]["status"], "succeeded", "{settled}");

    let history = super::history::page(&mut socket, &session, None).await;
    let original = history["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["preview"] == original)
        .unwrap();
    let edited = ws_rpc(
        &mut socket,
        6,
        "_co.grida/session/revise",
        json!({
            "sessionId": session,
            "requestId": "edit-after-maintenance",
            "replacementInputId": "revised-input",
            "expectedSessionRevision": history["sessionRevision"],
            "expectedHistory": history["basis"],
            "anchor": original["anchor"],
            "prompt": [{"type": "text", "text": replacement}],
        }),
    )
    .await;
    assert_eq!(edited["result"]["inputId"], "revised-input", "{edited}");
    let helper = endpoint.request().await;
    assert!(helper["messages"].to_string().contains(&older));
    assert!(!helper["messages"].to_string().contains(replacement));
    let compacting = session_snapshot(&mut socket, &session).await;
    assert_eq!(compacting["queuedInputs"], 1, "{compacting}");
    release.send(()).unwrap();
    let foreground = endpoint.request().await;
    let conversation = foreground["messages"].to_string();
    assert!(conversation.contains(summary));
    assert!(conversation.contains("Keep this recent turn verbatim."));
    assert!(conversation.contains(replacement));
    assert!(!conversation.contains("Handled the original input."));
    let settled = wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null() && snapshot["queuedInputs"] == 0
    })
    .await;
    assert_eq!(settled["latest"]["status"], "succeeded", "{settled}");
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

#[tokio::test]
async fn automatic_compaction_pause_and_restart_keep_the_exact_queue_until_stop_released() {
    paused_automatic_compaction_keeps_queue("act").await;
}

#[tokio::test]
async fn paused_plan_compaction_preserves_the_exact_input_across_restart_and_stop() {
    paused_automatic_compaction_keeps_queue("plan").await;
}

async fn paused_automatic_compaction_keeps_queue(regime: &str) {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("First original answer."),
        reported_usage_answer("Recent original answer.", 245_000, 20),
        Reply::Hold("Partial maintenance candidate."),
        Reply::Finished("Continued after explicit queue release."),
    ])
    .await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let session = create(&mut socket, workspace.path()).await;
    let older = prime_automatic_history(&mut endpoint, &mut socket, &session).await;
    let mut request = prompt_request(
        &session,
        "held-input",
        "Preserve the accepted queued input.",
    );
    request["operatingRegime"] = regime.into();
    let queued = ws_rpc(&mut socket, 5, "_co.grida/session/enqueue", request).await;
    assert_eq!(queued["result"]["disposition"], "queued", "{queued}");
    endpoint.request().await;
    let active = session_snapshot(&mut socket, &session).await;
    let turn = active["current"]["turnId"].as_str().unwrap().to_owned();
    let pause = ws_rpc(
        &mut socket,
        6,
        "_co.grida/session/pause",
        task_basis(&active, &session, "pause-automatic"),
    )
    .await;
    assert!(pause.get("result").is_some(), "{pause}");
    wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"]["disposition"] == "suspended"
    })
    .await;
    drop(socket);
    terminate_shared_server(host).await;

    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let transcript = load(&mut socket, &session, workspace.path()).await.join("");
    assert!(transcript.contains(&older));
    assert!(!transcript.contains("Partial maintenance candidate."));
    let paused = session_snapshot(&mut socket, &session).await;
    assert_eq!(paused["current"]["turnId"], turn);
    assert_eq!(paused["current"]["disposition"], "suspended");
    assert!(
        timeout(Duration::from_millis(150), endpoint.requests.recv())
            .await
            .is_err()
    );
    let stop = ws_rpc(
        &mut socket,
        7,
        "_co.grida/session/stop",
        task_basis(&paused, &session, "stop-automatic"),
    )
    .await;
    assert!(stop.get("result").is_some(), "{stop}");
    let stopped = wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    assert_eq!(stopped["admissionPaused"], true);
    let retained = ws_rpc(
        &mut socket,
        8,
        "_co.grida/session/input",
        json!({"sessionId":session,"inputId":"held-input"}),
    )
    .await;
    assert_eq!(retained["result"]["receipt"], queued["result"]);
    assert_eq!(retained["result"]["settings"]["operatingRegime"], regime);
    assert!(endpoint.requests.try_recv().is_err());
    let released = ws_rpc(
        &mut socket,
        9,
        "_co.grida/session/resume-queue",
        queue_basis(&stopped, &session, "release-after-stop"),
    )
    .await;
    assert!(released.get("result").is_some(), "{released}");
    let next = endpoint.request().await;
    if regime == "plan" {
        assert_plan_request(&next);
    }
    assert!(next["messages"].to_string().contains(&older));
    assert_eq!(
        next["messages"].as_array().unwrap().last().unwrap()["content"],
        "Preserve the accepted queued input."
    );
    wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

#[tokio::test]
async fn oversized_history_compacts_complete_early_turns_and_keeps_the_exact_suffix() {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("First original answer."),
        Reply::Finished("Second original answer."),
        Reply::Finished("Third original answer."),
        Reply::Finished("Earlier requirements and decisions."),
        Reply::Finished("Continued with recent context."),
        Reply::Finished("Updated concise context."),
    ])
    .await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let session = create(&mut socket, workspace.path()).await;
    let first = format!("First large source {}", "a".repeat(115_000));
    let second = format!("Second large source {}", "b".repeat(115_000));
    let recent = format!("Recent large source {}", "c".repeat(115_000));
    for (index, text) in [&first, &second, &recent].into_iter().enumerate() {
        let reply = prompt(&mut socket, 3 + index as u64, &session, text).await;
        assert_eq!(reply["result"]["stopReason"], "end_turn", "{reply}");
        endpoint.request().await;
    }

    let request = compact(&session, "compact-prefix");
    let result = ws_rpc(&mut socket, 6, "_co.grida/session/compact", request.clone()).await;
    assert_eq!(result["result"]["status"], "installed", "{result}");
    assert_eq!(result["result"]["coveredRecords"], 4);
    let summary_request = endpoint.request().await["messages"].to_string();
    assert!(summary_request.contains(&first));
    assert!(summary_request.contains(&second));
    assert!(summary_request.contains("Second original answer."));
    assert!(!summary_request.contains("Recent large source"));
    drop(socket);
    terminate_shared_server(host).await;

    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let transcript = load(&mut socket, &session, workspace.path()).await.join("");
    for source in [&first, &second, &recent] {
        assert!(transcript.contains(source));
    }
    assert!(!transcript.contains("Earlier requirements and decisions."));
    let retried = ws_rpc(&mut socket, 7, "_co.grida/session/compact", request).await;
    assert_eq!(retried["result"], result["result"]);
    assert!(endpoint.requests.try_recv().is_err());

    let reply = prompt(&mut socket, 8, &session, "Continue from here.").await;
    assert_eq!(reply["result"]["stopReason"], "end_turn", "{reply}");
    let next = endpoint.request().await["messages"].to_string();
    assert!(next.contains("Earlier requirements and decisions."));
    assert!(next.contains(&recent));
    assert!(next.contains("Third original answer."));
    assert!(!next.contains("First large source"));
    assert!(!next.contains("Second large source"));
    let compacted = ws_rpc(
        &mut socket,
        9,
        "_co.grida/session/compact",
        compact(&session, "compact-tail"),
    )
    .await;
    assert_eq!(compacted["result"]["status"], "installed", "{compacted}");
    let summary_request = endpoint.request().await["messages"].to_string();
    assert!(summary_request.contains("Earlier requirements and decisions."));
    assert!(summary_request.contains(&recent));
    assert!(summary_request.contains("Continued with recent context."));
    assert!(!summary_request.contains("First large source"));
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

async fn seed_oversized_context(
    state: &Path,
    session: &str,
    middle_count: usize,
    older_extra: Vec<HistoryRecord>,
) -> Vec<String> {
    seed_compaction_history(
        state,
        session,
        [
            ("older", 2_000, 0, older_extra),
            ("middle", middle_count, 96, Vec::new()),
            ("recent", 98, 0, Vec::new()),
        ],
    )
    .await
}

pub(super) async fn seed_compaction_history(
    state: &Path,
    session: &str,
    turns: impl IntoIterator<Item = (&'static str, usize, usize, Vec<HistoryRecord>)>,
) -> Vec<String> {
    use agent_kit_core::messages::{
        Content, Message, OutcomeStatus, Provenance, ProvenanceKind, Role,
    };
    use agent_kit_core::turn::{JournalAction, JournalChange, TurnOutcome};
    use agent_kit_core::{ChangeId, Envelope, MessageId, SchemaId, SessionId, TurnId};
    use agent_kit_sessions::ClaimOutcome;
    use agent_kit_store_sqlite::context::UnpromptedClaim;

    // Retain complete turns through the same journal used by live requests.
    let store =
        grida_agent::host::open_store(&state.join(grida_agent::host::DATABASE_FILE)).unwrap();
    let session_id = SessionId::new(session).unwrap();
    let mut original = Vec::new();
    for (turn, count, padding, extras) in turns {
        let mut records = Vec::with_capacity(count);
        for index in 0..count {
            let id = format!("{turn}-{index}");
            let text = format!("Original {id}. {}", "x".repeat(padding));
            original.push(text.clone());
            records.push(HistoryRecord::Message(Message {
                id: MessageId::new(id).unwrap(),
                role: if index % 2 == 0 {
                    Role::User
                } else {
                    Role::Assistant
                },
                phase: None,
                content: vec![Content::Text(text)],
                provenance: Provenance {
                    source: "fixture".into(),
                    kind: ProvenanceKind::Supplied,
                    fingerprint: None,
                },
            }));
        }
        records.extend(extras);
        let context = store
            .context_history_with(session_id.clone(), None, |_| Vec::new())
            .await
            .unwrap();
        let ClaimOutcome::Acquired(claim) = store
            .claim_unprompted(UnpromptedClaim {
                session: session_id.clone(),
                turn: TurnId::new(turn).unwrap(),
                request: ChangeId::new(format!("retain-{turn}")).unwrap(),
                expected_revision: context.session_revision,
                expected_context: context.basis,
                checkpoint: Envelope::new(SchemaId::new("fixture.history").unwrap(), 1, Vec::new())
                    .unwrap(),
            })
            .await
            .unwrap()
        else {
            panic!("expected fixture turn ownership");
        };
        let journal = claim.lease.journal();
        let snapshot = journal.load().await.unwrap();
        journal
            .commit(
                JournalChange::new(
                    ChangeId::new("retain-history").unwrap(),
                    snapshot.binding().clone(),
                    snapshot.position(),
                    snapshot.controls().revision,
                    vec![
                        JournalAction::AppendHistory(records),
                        JournalAction::Settle(TurnOutcome {
                            status: OutcomeStatus::Succeeded,
                            account: None,
                            evidence: Vec::new(),
                        }),
                    ],
                )
                .unwrap(),
            )
            .await
            .unwrap();
    }
    original
}

#[tokio::test]
async fn manual_compaction_recovers_a_chat_beyond_the_context_projection_limit() {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let summary = "The earliest retained decisions.";
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished(summary),
        Reply::Finished("Continued after compaction."),
    ])
    .await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let session = create(&mut socket, workspace.path()).await;
    drop(socket);
    terminate_shared_server(host).await;
    // Two turns fit the context projection, and only the oldest fits the summary.
    let original = seed_oversized_context(&state, &session, 2_000, Vec::new()).await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    assert_eq!(
        load(&mut socket, &session, workspace.path()).await,
        original
    );
    let overflow = prompt(&mut socket, 3, &session, "Cannot send this before repair.").await;
    assert_eq!(
        overflow["error"]["data"], "history_projection_limit",
        "{overflow}"
    );
    assert!(endpoint.requests.try_recv().is_err());

    let compact_request = compact(&session, "repair-context");
    let repaired = ws_rpc(
        &mut socket,
        4,
        "_co.grida/session/compact",
        compact_request.clone(),
    )
    .await;
    assert_eq!(repaired["result"]["status"], "installed", "{repaired}");
    assert_eq!(repaired["result"]["coveredRecords"], 2_000);
    let helper = endpoint.request().await;
    let source = helper["messages"][1]["content"].as_str().unwrap();
    assert!(source.contains(&original[0]));
    assert!(source.contains(&original[1_999]));
    assert!(!source.contains(&original[2_000]));
    assert!(!source.contains(&original[4_000]));
    drop(socket);
    terminate_shared_server(host).await;

    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    assert_eq!(
        load(&mut socket, &session, workspace.path()).await,
        original
    );
    let retried = ws_rpc(&mut socket, 5, "_co.grida/session/compact", compact_request).await;
    assert_eq!(retried["result"], repaired["result"]);
    assert!(endpoint.requests.try_recv().is_err());

    let followup = "Continue with the repaired context.";
    let next = prompt(&mut socket, 6, &session, followup).await;
    assert_eq!(next["result"]["stopReason"], "end_turn", "{next}");
    let next = endpoint.request().await;
    let messages = next["messages"].as_array().unwrap();
    let mut contents = messages
        .iter()
        .rev()
        .map(|message| message["content"].as_str().unwrap());
    assert_eq!(contents.next(), Some(followup));
    for text in original[2_000..].iter().rev() {
        assert_eq!(contents.next(), Some(text.as_str()));
    }
    assert!(contents.next().unwrap().contains(summary));
    assert!(!next.to_string().contains("Original older-"));
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

#[tokio::test]
async fn manual_compaction_recovers_a_revised_chat_beyond_the_snapshot_scan_limit() {
    recover_a_revised_chat_beyond_the_snapshot_scan_limit(false).await;
}

#[tokio::test]
async fn automatic_compaction_recovers_a_revised_chat_beyond_the_snapshot_scan_limit() {
    recover_a_revised_chat_beyond_the_snapshot_scan_limit(true).await;
}

#[tokio::test]
async fn automatic_compaction_declines_when_a_safe_cut_leaves_too_many_snapshot_bytes() {
    automatic_compaction_checks_projectable_snapshot_suffix(false).await;
}

#[tokio::test]
async fn automatic_compaction_accepts_a_projectable_protected_snapshot_suffix() {
    automatic_compaction_checks_projectable_snapshot_suffix(true).await;
}

async fn automatic_compaction_checks_projectable_snapshot_suffix(projectable: bool) {
    use agent_kit_core::messages::{
        Content, Message, OutcomeStatus, Provenance, ProvenanceKind, ResultContent, Role,
        ToolArguments, ToolCall, ToolResult,
    };
    use agent_kit_core::{MessageId, ToolCallId, ToolId};

    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let summary = "Older decisions recap.";
    let answer = "Kept the required answer.";
    let mut replies = vec![Reply::Finished(summary)];
    if projectable {
        replies.push(Reply::Finished(answer));
    }
    let mut endpoint = Endpoint::start(replies).await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let session = create(&mut socket, workspace.path()).await;
    drop(socket);
    terminate_shared_server(host).await;

    let record = |id, role, content| {
        HistoryRecord::Message(Message {
            id: MessageId::new(id).unwrap(),
            role,
            phase: None,
            content: vec![content],
            provenance: Provenance {
                source: "fixture".into(),
                kind: ProvenanceKind::Observed,
                fingerprint: None,
            },
        })
    };
    let call = ToolCallId::new("protected-question").unwrap();
    let evidence = "Use the user's exact answer.";
    let protected = vec![
        record(
            "protected-call",
            Role::Assistant,
            Content::ToolCall(ToolCall {
                id: call.clone(),
                tool: ToolId::new("ask_user").unwrap(),
                arguments: ToolArguments::Json(json!({})),
            }),
        ),
        record(
            "protected-result",
            Role::Tool,
            Content::ToolResult(ToolResult {
                call,
                status: OutcomeStatus::Succeeded,
                content: vec![ResultContent::Text(evidence.into())],
                structured: Some(json!({"wait":"fixture-question","status":"answered"})),
                truncated: false,
            }),
        ),
    ];
    let mut turns = vec![
        ("older", 20, 16, Vec::new()),
        ("protected", 2, 0, protected),
    ];
    if !projectable {
        turns.push(("next", 2, 0, Vec::new()));
    }
    turns.push(("recent", 2, 0, Vec::new()));
    seed_compaction_history(&state, &session, turns).await;
    // After compaction the protected suffix is either 88 MiB or 132 MiB.
    let database = state.join(grida_agent::host::DATABASE_FILE);
    let db = rusqlite::Connection::open(database).unwrap();
    assert_eq!(
        db.execute(
            "UPDATE turns SET stored_bytes=CASE WHEN id='older' THEN ?2 ELSE 44 END * 1024 * 1024
             WHERE session=?1",
            rusqlite::params![session, if projectable { 44 } else { 4 }],
        )
        .unwrap(),
        if projectable { 3 } else { 4 }
    );
    drop(db);

    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let mut original = load(&mut socket, &session, workspace.path()).await;
    let followup = "Continue with the selected answer.";
    let request = prompt_request(&session, "protected-suffix-repair", followup);
    if projectable {
        let accepted = ws_rpc(&mut socket, 3, "_co.grida/session/submit", request).await;
        assert_eq!(accepted["result"]["disposition"], "queued", "{accepted}");
        let helper = endpoint.request().await["messages"].to_string();
        assert!(helper.contains("Original older-0."));
        assert!(!helper.contains("Original protected-0."));
        assert!(!helper.contains(evidence));
        let foreground = endpoint.request().await["messages"].to_string();
        for text in [
            summary,
            evidence,
            "Original protected-0.",
            "Original recent-0.",
            followup,
        ] {
            assert!(foreground.contains(text), "missing {text}");
        }
        assert!(!foreground.contains("Original older-0."));
        let settled = wait_for_snapshot(&mut socket, &session, |snapshot| {
            snapshot["current"].is_null() && snapshot["queuedInputs"] == 0
        })
        .await;
        assert_eq!(settled["latest"]["status"], "succeeded");
        original.extend([followup.into(), answer.into()]);
        assert_eq!(
            load(&mut socket, &session, workspace.path()).await,
            original
        );
        drop(socket);
        terminate_shared_server(host).await;
        endpoint.done().await;
        return;
    }
    for id in [3, 4] {
        let rejected = ws_rpc(&mut socket, id, "_co.grida/session/submit", request.clone()).await;
        assert_eq!(
            rejected["error"]["data"], "history_projection_limit",
            "{rejected}"
        );
    }
    let snapshot = session_snapshot(&mut socket, &session).await;
    assert_eq!(snapshot["queuedInputs"], 0);
    assert_eq!(snapshot["latest"]["turnId"], "recent");
    assert!(endpoint.requests.try_recv().is_err());

    let partial = ws_rpc(
        &mut socket,
        5,
        "_co.grida/session/compact",
        compact(&session, "partial"),
    )
    .await;
    assert_eq!(partial["result"]["status"], "installed", "{partial}");
    assert_eq!(partial["result"]["coveredRecords"], 20);
    let helper = endpoint.request().await["messages"].to_string();
    assert!(helper.contains("Original older-0."));
    assert!(!helper.contains("Original protected-0."));
    assert!(!helper.contains(evidence));
    assert_eq!(
        load(&mut socket, &session, workspace.path()).await,
        original
    );
    let still_overflowed = prompt(&mut socket, 6, &session, "After the partial summary.").await;
    assert_eq!(
        still_overflowed["error"]["data"], "history_projection_limit",
        "{still_overflowed}"
    );
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

async fn recover_a_revised_chat_beyond_the_snapshot_scan_limit(automatic: bool) {
    use agent_kit_core::messages::{
        Content, Message, OutcomeStatus, Provenance, ProvenanceKind, Role,
    };
    use agent_kit_core::turn::{JournalAction, JournalChange, TurnOutcome};
    use agent_kit_core::{ChangeId, Envelope, Fingerprint, MessageId, SchemaId, SessionId, TurnId};
    use agent_kit_sessions::{ClaimOutcome, ClaimRequest, SessionStore, Submission, TurnSelection};
    use agent_kit_store_sqlite::history::{HistoryRevision, HistorySelection};

    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let summary = "Retained decisions after the edit.";
    let answer = "Continued after recovery.";
    let (release, held) = tokio::sync::oneshot::channel();
    let compaction = if automatic {
        Reply::Release(summary, held)
    } else {
        Reply::Finished(summary)
    };
    let mut endpoint = Endpoint::start(vec![compaction, Reply::Finished(answer)]).await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let session = create(&mut socket, workspace.path()).await;
    drop(socket);
    terminate_shared_server(host).await;

    let original = seed_oversized_context(&state, &session, 2, Vec::new()).await;
    let session_id = SessionId::new(session.clone()).unwrap();
    let database = state.join(grida_agent::host::DATABASE_FILE);
    let store = grida_agent::host::open_store(&database).unwrap();
    let view = store
        .retained_history_with(session_id.clone(), HistorySelection::Current, |state| {
            state.history().records().to_vec()
        })
        .await
        .unwrap();
    let replacement = "Revised latest message.";
    let input = Submission {
        id: ChangeId::new("edited-input").unwrap(),
        payload: Envelope::new(SchemaId::new("fixture.history").unwrap(), 1, Vec::new()).unwrap(),
    };
    let revised = store
        .revise_history_before_turn(
            HistoryRevision {
                session: session_id.clone(),
                request: ChangeId::new("edit").unwrap(),
                expected_revision: view.session_revision,
                expected_history: view.basis,
                intent: Fingerprint::of(&replacement).unwrap(),
                replacement: input.clone(),
            },
            TurnId::new("recent").unwrap(),
            |state| state.history().records().to_vec(),
        )
        .await
        .unwrap();
    let ClaimOutcome::Acquired(owner) = store
        .claim(ClaimRequest {
            id: ChangeId::new("claim-edit").unwrap(),
            session: session_id.clone(),
            expected_revision: revised.view,
            selection: TurnSelection::New {
                turn: TurnId::new("edited").unwrap(),
                inputs: vec![input.id],
            },
        })
        .await
        .unwrap()
    else {
        panic!("expected edited turn ownership");
    };
    let journal = owner.lease.journal();
    let turn = journal.load().await.unwrap();
    journal
        .commit(
            JournalChange::new(
                ChangeId::new("finish-edit").unwrap(),
                turn.binding().clone(),
                turn.position(),
                turn.controls().revision,
                vec![
                    JournalAction::AppendHistory(vec![HistoryRecord::Message(Message {
                        id: MessageId::new("edited-user-message").unwrap(),
                        role: Role::User,
                        phase: None,
                        content: vec![Content::Text(replacement.into())],
                        provenance: Provenance {
                            source: "fixture".into(),
                            kind: ProvenanceKind::Supplied,
                            fingerprint: None,
                        },
                    })]),
                    JournalAction::Settle(TurnOutcome {
                        status: OutcomeStatus::Succeeded,
                        account: None,
                        evidence: Vec::new(),
                    }),
                ],
            )
            .unwrap(),
        )
        .await
        .unwrap();
    drop(owner);
    drop(store);
    // Exercise the full-snapshot scan budget without building a 132 MiB fixture.
    let db = rusqlite::Connection::open(&database).unwrap();
    assert_eq!(
        db.execute(
            "UPDATE turns SET stored_bytes=CASE WHEN id='edited' THEN 12 ELSE 60 END * 1024 * 1024
         WHERE session=?1 AND id IN ('older', 'middle', 'edited')",
            [session_id.as_str()],
        )
        .unwrap(),
        3
    );
    drop(db);

    let mut expected: Vec<_> = original[..2_002]
        .iter()
        .cloned()
        .chain([replacement.into()])
        .collect();
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    assert_eq!(
        load(&mut socket, &session, workspace.path()).await,
        expected
    );
    let overflow = prompt(&mut socket, 3, &session, "Before repair.").await;
    assert_eq!(
        overflow["error"]["data"], "history_projection_limit",
        "{overflow}"
    );
    assert!(endpoint.requests.try_recv().is_err());

    let followup = "After repair.";
    if automatic {
        let accepted = ws_rpc(
            &mut socket,
            4,
            "_co.grida/session/submit",
            prompt_request(&session, "queued-repair-scan", followup),
        )
        .await;
        assert_eq!(accepted["result"]["disposition"], "queued", "{accepted}");
    } else {
        let repaired = ws_rpc(
            &mut socket,
            4,
            "_co.grida/session/compact",
            compact(&session, "repair-scan"),
        )
        .await;
        assert_eq!(repaired["result"]["status"], "installed", "{repaired}");
    }
    let helper = endpoint.request().await["messages"].to_string();
    assert!(helper.contains("Original older-0."));
    assert!(!helper.contains(replacement));

    if automatic {
        release.send(()).unwrap();
    } else {
        assert_eq!(
            load(&mut socket, &session, workspace.path()).await,
            expected
        );
        let continued = prompt(&mut socket, 5, &session, followup).await;
        assert_eq!(continued["result"]["stopReason"], "end_turn", "{continued}");
    }
    let output = endpoint.request().await["messages"].to_string();
    assert!(output.contains(summary));
    assert!(output.contains(replacement));
    assert!(output.contains(followup));
    assert!(!output.contains("Original older-0."));
    let settled = wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null() && snapshot["queuedInputs"] == 0
    })
    .await;
    assert_eq!(settled["latest"]["status"], "succeeded");
    expected.extend([followup.to_owned(), answer.to_owned()]);
    assert_eq!(
        load(&mut socket, &session, workspace.path()).await,
        expected
    );
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

#[tokio::test]
async fn automatic_compaction_recovers_queued_work_from_one_projectable_turn() {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let summary = "The earliest retained decisions.";
    let answer = "Continued after automatic compaction.";
    let (release, held) = tokio::sync::oneshot::channel();
    let mut endpoint =
        Endpoint::start(vec![Reply::Release(summary, held), Reply::Finished(answer)]).await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let session = create(&mut socket, workspace.path()).await;
    drop(socket);
    terminate_shared_server(host).await;
    // The complete-turn projection can include only the oldest turn.
    let mut original = seed_oversized_context(&state, &session, 2_100, Vec::new()).await;

    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    assert_eq!(
        load(&mut socket, &session, workspace.path()).await,
        original
    );
    let followup = "Continue the accepted queued work.";
    let request = prompt_request(&session, "queued-after-overflow", followup);
    let accepted = ws_rpc(&mut socket, 3, "_co.grida/session/submit", request.clone()).await;
    assert_eq!(accepted["result"]["disposition"], "queued", "{accepted}");
    let helper = endpoint.request().await;
    let source = helper["messages"][1]["content"].as_str().unwrap();
    assert!(source.len() < 96 * 1024, "overflow alone triggers recovery");
    assert!(source.contains(&original[0]));
    assert!(source.contains(&original[1_999]));
    assert!(!source.contains(&original[2_000]));
    assert!(!source.contains(original.last().unwrap()));
    let replay = ws_rpc(&mut socket, 4, "_co.grida/session/submit", request).await;
    assert_eq!(replay["result"], accepted["result"]);
    release.send(()).unwrap();

    let next = endpoint.request().await;
    let mut contents = next["messages"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .map(|message| message["content"].as_str().unwrap());
    assert_eq!(contents.next(), Some(followup));
    for text in original[2_000..].iter().rev() {
        assert_eq!(contents.next(), Some(text.as_str()));
    }
    assert!(contents.next().unwrap().contains(summary));
    assert!(!next.to_string().contains("Original older-"));
    let settled = wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null() && snapshot["queuedInputs"] == 0
    })
    .await;
    assert_eq!(settled["latest"]["status"], "succeeded");
    drop(socket);
    terminate_shared_server(host).await;

    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    original.extend([followup.to_owned(), answer.to_owned()]);
    assert_eq!(
        load(&mut socket, &session, workspace.path()).await,
        original
    );
    assert!(endpoint.requests.try_recv().is_err());
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

#[tokio::test]
async fn automatic_compaction_recovers_from_overflow_with_an_old_tool_image() {
    recover_from_overflow_with_tool_image("retained-input:fixture", true).await;
}

#[tokio::test]
async fn automatic_compaction_does_not_discard_required_media_on_overflow() {
    recover_from_overflow_with_tool_image("external-image:fixture", false).await;
}

async fn recover_from_overflow_with_tool_image(locator: &str, can_reclaim: bool) {
    use agent_kit_core::messages::{
        Content, MediaRef, Message, OutcomeStatus, Provenance, ProvenanceKind, ResultContent,
        Retention, Role, ToolArguments, ToolCall, ToolResult,
    };
    use agent_kit_core::{ArtifactId, BindingId, MessageId, SessionId, ToolCallId, ToolId, TurnId};

    const SUMMARY: &str = "The older visual work used an archived proof.";
    const ANSWER: &str = "Continued the visual work.";
    const DESCRIPTION: &str = "The archived proof was inspected.";
    const FOLLOWUP: &str = "Continue the visual work.";
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint = Endpoint::start(if can_reclaim {
        vec![Reply::Finished(SUMMARY), Reply::Finished(ANSWER)]
    } else {
        Vec::new()
    })
    .await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let session = create(&mut socket, workspace.path()).await;
    drop(socket);
    terminate_shared_server(host).await;

    let record = |id, role, content| {
        HistoryRecord::Message(Message {
            id: MessageId::new(id).unwrap(),
            role,
            phase: None,
            content: vec![content],
            provenance: Provenance {
                source: "fixture".into(),
                kind: ProvenanceKind::Observed,
                fingerprint: None,
            },
        })
    };
    let call = ToolCallId::new("view-png").unwrap();
    let exchange = vec![
        record(
            "visual-call",
            Role::Assistant,
            Content::ToolCall(ToolCall {
                id: call.clone(),
                tool: ToolId::new("view_image").unwrap(),
                arguments: ToolArguments::Json(json!({})),
            }),
        ),
        record(
            "visual-result",
            Role::Tool,
            Content::ToolResult(ToolResult {
                call,
                status: OutcomeStatus::Succeeded,
                content: vec![
                    ResultContent::Text(DESCRIPTION.into()),
                    ResultContent::Media(MediaRef {
                        id: ArtifactId::new("workspace-view/fixture").unwrap(),
                        media_type: "image/png".into(),
                        locator: locator.into(),
                        access_scope: BindingId::new("fixture").unwrap(),
                        retention: Retention::Retained,
                    }),
                ],
                structured: None,
                truncated: false,
            }),
        ),
    ];
    let original = seed_oversized_context(&state, &session, 2_100, exchange.clone()).await;

    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    load(&mut socket, &session, workspace.path()).await;
    let submit = prompt_request(&session, "after-tool-image", FOLLOWUP);
    let reply = ws_rpc(&mut socket, 3, "_co.grida/session/submit", submit.clone()).await;
    if !can_reclaim {
        assert_eq!(
            reply["error"]["data"], "history_projection_limit",
            "{reply}"
        );
        let retry = ws_rpc(&mut socket, 4, "_co.grida/session/submit", submit).await;
        assert_eq!(
            retry["error"]["data"], "history_projection_limit",
            "{retry}"
        );
        let retained = session_snapshot(&mut socket, &session).await;
        assert_eq!(retained["queuedInputs"], 0);
        assert_eq!(retained["latest"]["turnId"], "recent");
        assert!(retained["current"].is_null());
        drop(socket);
        terminate_shared_server(host).await;
        endpoint.done().await;
        return;
    }
    assert_eq!(reply["result"]["disposition"], "queued", "{reply}");
    let summary = endpoint.request().await;
    let source = summary["messages"][1]["content"].as_str().unwrap();
    assert!(source.contains(&original[0]));
    assert!(source.contains("Prior tool result (Succeeded)"));
    assert!(!source.contains(&original[2_000]));
    let continued = endpoint.request().await;
    let messages = continued["messages"].to_string();
    for present in [
        SUMMARY,
        FOLLOWUP,
        original[2_000].as_str(),
        original.last().unwrap().as_str(),
    ] {
        assert!(messages.contains(present), "missing {present}");
    }
    assert!(!messages.contains(&original[0]));
    let settled = wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null() && snapshot["queuedInputs"] == 0
    })
    .await;
    assert_eq!(settled["latest"]["status"], "succeeded");
    drop(socket);
    terminate_shared_server(host).await;

    let store =
        grida_agent::host::open_store(&state.join(grida_agent::host::DATABASE_FILE)).unwrap();
    let retained = store
        .inspect_turn_with(
            SessionId::new(&session).unwrap(),
            TurnId::new("older").unwrap(),
            |turn| Ok(turn.history().records().to_vec()),
        )
        .await
        .unwrap();
    assert!(
        retained.ends_with(&exchange),
        "the original tool image is retained"
    );
    endpoint.done().await;
}

async fn compact_on_peer(
    url: &str,
    session: &str,
    cwd: &Path,
    id: &str,
) -> tokio::task::JoinHandle<Value> {
    let mut peer = client(url).await;
    load(&mut peer, session, cwd).await;
    let request = compact(session, id);
    tokio::spawn(async move { ws_rpc(&mut peer, 3, "_co.grida/session/compact", request).await })
}

#[tokio::test]
async fn compact_start_returns_before_inference_and_replays_the_admitted_turn() {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let (release, held) = tokio::sync::oneshot::channel();
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("Original answer."),
        Reply::Release("Summary contains the retained constraints.", held),
        Reply::Finished("Queued answer."),
    ])
    .await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let session = create(&mut socket, workspace.path()).await;

    let no_change = ws_rpc(
        &mut socket,
        3,
        START_COMPACTION,
        compact(&session, "empty-compaction"),
    )
    .await;
    assert_eq!(
        no_change["result"],
        json!({"requestId":"empty-compaction","status":"no_change","turnId":null}),
        "{no_change}"
    );
    let initial = session_snapshot(&mut socket, &session).await;
    assert!(initial["current"].is_null() && initial["latest"].is_null());

    let original = "Design requirements to keep in the transcript. ".repeat(32);
    let first = prompt(&mut socket, 4, &session, &original).await;
    assert_eq!(first["result"]["stopReason"], "end_turn", "{first}");
    endpoint.request().await;

    let mut requester = client(&url).await;
    let params = compact(&session, "compact-start");
    let unattached = ws_rpc(&mut requester, 2, START_COMPACTION, params.clone()).await;
    assert_eq!(unattached["error"]["data"], "session_setup_required");
    load(&mut requester, &session, workspace.path()).await;
    let started = ws_rpc(&mut requester, 3, START_COMPACTION, params.clone()).await;
    let receipt = started["result"].clone();
    assert_eq!(receipt["requestId"], "compact-start", "{started}");
    assert_eq!(receipt["status"], "admitted", "{started}");
    let turn = receipt["turnId"].as_str().unwrap();

    // The provider cannot finish until release. Drop the initiating
    // connection and recover the same admission through another attachment.
    drop(requester);
    let summary_request = endpoint.request().await;
    assert!(summary_request["messages"].to_string().contains(&original));
    let retry = ws_rpc(&mut socket, 5, START_COMPACTION, params.clone()).await;
    assert_eq!(retry["result"], receipt, "{retry}");
    let active = session_snapshot(&mut socket, &session).await;
    assert_eq!(active["current"]["turnId"], turn);
    assert_eq!(active["current"]["disposition"], "running");
    let refused = ws_rpc(
        &mut socket,
        6,
        START_COMPACTION,
        compact(&session, "another-compaction"),
    )
    .await;
    assert_eq!(refused["error"]["data"], "session_prompt_in_progress");

    let queued = ws_rpc(
        &mut socket,
        7,
        "_co.grida/session/enqueue",
        prompt_request(&session, "next-input", "Use the retained constraints."),
    )
    .await;
    assert_eq!(queued["result"]["disposition"], "queued", "{queued}");
    assert!(endpoint.requests.try_recv().is_err());
    release.send(()).unwrap();

    let follow_up = endpoint.request().await;
    let messages = follow_up["messages"].to_string();
    assert!(messages.contains("Summary contains the retained constraints."));
    assert!(messages.contains("Use the retained constraints."));
    assert!(!messages.contains(&original));
    wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    let settled = ws_rpc(&mut socket, 8, START_COMPACTION, params.clone()).await;
    assert_eq!(settled["result"], receipt, "{settled}");
    assert_eq!(
        load(&mut socket, &session, workspace.path()).await,
        [
            original.as_str(),
            "Original answer.",
            "Use the retained constraints.",
            "Queued answer.",
        ]
    );
    drop(socket);
    terminate_shared_server(host).await;

    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut reopened = client(&url).await;
    load(&mut reopened, &session, workspace.path()).await;
    let recovered = ws_rpc(&mut reopened, 3, START_COMPACTION, params).await;
    assert_eq!(recovered["result"], receipt, "{recovered}");
    assert!(endpoint.requests.try_recv().is_err());
    drop(reopened);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

#[tokio::test]
async fn compact_preserves_queued_input_and_original_transcript_across_restart() {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let (release, held) = tokio::sync::oneshot::channel();
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("Original answer."),
        Reply::Release("Retained constraints and prior decision.", held),
        Reply::Finished("Handled queued input."),
        Reply::Finished("Revised concise context."),
    ])
    .await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let session = create(&mut socket, workspace.path()).await;
    let original = "Original design requirement that should stay in the transcript. ".repeat(32);
    let first = prompt(&mut socket, 3, &session, &original).await;
    assert_eq!(first["result"]["stopReason"], "end_turn", "{first}");
    endpoint.request().await;

    let compaction = compact_on_peer(&url, &session, workspace.path(), "compact-original").await;
    let summary_request = endpoint.request().await;
    assert!(summary_request.get("tools").is_none());
    assert!(summary_request["messages"].to_string().contains(&original));
    let active = session_snapshot(&mut socket, &session).await;
    assert_eq!(active["current"]["disposition"], "running");
    let queued = ws_rpc(
        &mut socket,
        4,
        "_co.grida/session/enqueue",
        prompt_request(&session, "new-input", "Handle this newer input."),
    )
    .await;
    assert_eq!(queued["result"]["disposition"], "queued", "{queued}");
    assert!(endpoint.requests.try_recv().is_err());
    release.send(()).unwrap();
    let result = compaction.await.unwrap();
    assert_eq!(result["result"]["status"], "installed", "{result}");
    assert_eq!(result["result"]["coveredRecords"], 2);
    assert_eq!(
        result["result"]["inferenceUsage"]["unreported_attempts"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let next = endpoint.request().await;
    let messages = next["messages"].as_array().unwrap();
    assert!(messages.iter().any(|item| {
        item["content"]
            .as_str()
            .unwrap()
            .contains("Retained constraints")
    }));
    assert_eq!(
        messages.last().unwrap()["content"],
        "Handle this newer input."
    );
    assert!(!next.to_string().contains("Original design requirement"));
    wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    let transcript = load(&mut socket, &session, workspace.path()).await;
    assert_eq!(
        transcript,
        [
            original.as_str(),
            "Original answer.",
            "Handle this newer input.",
            "Handled queued input."
        ]
    );

    drop(socket);
    terminate_shared_server(host).await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    assert_eq!(
        load(&mut socket, &session, workspace.path()).await,
        transcript
    );
    let retry = ws_rpc(
        &mut socket,
        5,
        "_co.grida/session/compact",
        compact(&session, "compact-original"),
    )
    .await;
    assert_eq!(retry["result"], result["result"]);
    assert!(endpoint.requests.try_recv().is_err());

    let slash = prompt(&mut socket, 6, &session, "/compact").await;
    assert_eq!(
        slash["result"]["_meta"]["co.grida/session/compact"]["status"], "installed",
        "{slash}"
    );
    let repeated = endpoint.request().await;
    assert!(repeated.to_string().contains("Retained constraints"));
    assert!(repeated.to_string().contains("Handle this newer input."));
    assert!(!repeated.to_string().contains("Original design requirement"));
    assert_eq!(
        load(&mut socket, &session, workspace.path()).await,
        transcript
    );
    let fork = prompt(&mut socket, 7, &session, "/fork").await;
    let destination = fork["result"]["_meta"]["co.grida/session/fork"]["sessionId"]
        .as_str()
        .unwrap();
    assert_ne!(destination, session);
    assert_eq!(
        load(&mut socket, destination, workspace.path()).await,
        transcript
    );
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

#[tokio::test]
async fn paused_compaction_resumes_the_same_turn_without_repeating_dispatched_inference() {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("Original answer."),
        Reply::Hold("Partial candidate."),
        Reply::Finished("Continued from original context."),
    ])
    .await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let session = create(&mut socket, workspace.path()).await;
    let original = "Retain the original source when a summary attempt cannot finish. ".repeat(10);
    assert!(
        prompt(&mut socket, 3, &session, &original)
            .await
            .get("result")
            .is_some()
    );
    endpoint.request().await;
    let compaction = compact_on_peer(&url, &session, workspace.path(), "pause-summary").await;
    endpoint.request().await;
    let active = session_snapshot(&mut socket, &session).await;
    let turn = active["current"]["turnId"].as_str().unwrap().to_owned();
    let pause = ws_rpc(
        &mut socket,
        4,
        "_co.grida/session/pause",
        task_basis(&active, &session, "pause"),
    )
    .await;
    assert!(pause.get("result").is_some(), "{pause}");
    let suspended = compaction.await.unwrap();
    assert_eq!(suspended["result"]["status"], "suspended", "{suspended}");
    drop(socket);
    terminate_shared_server(host).await;

    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    assert_eq!(
        load(&mut socket, &session, workspace.path()).await,
        [original.as_str(), "Original answer."]
    );
    let observed = ws_rpc(
        &mut socket,
        5,
        "_co.grida/session/compact",
        compact(&session, "pause-summary"),
    )
    .await;
    assert_eq!(observed["result"]["status"], "suspended", "{observed}");
    let snapshot = session_snapshot(&mut socket, &session).await;
    let resumed = ws_rpc(
        &mut socket,
        6,
        "_co.grida/session/resume",
        json!({
            "task":task_basis(&snapshot,&session,"resume-summary"),
            "expectedEpoch":snapshot["current"]["epoch"],
            "expectedJournalPosition":snapshot["current"]["journalPosition"],
        }),
    )
    .await;
    assert_eq!(resumed["result"]["turn"]["turnId"], turn, "{resumed}");
    wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    let result = ws_rpc(
        &mut socket,
        7,
        "_co.grida/session/compact",
        compact(&session, "pause-summary"),
    )
    .await;
    assert_eq!(result["result"]["status"], "uncertain", "{result}");
    assert_eq!(
        result["result"]["inferenceUsage"]["unreported_attempts"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(endpoint.requests.try_recv().is_err());

    let next = prompt(&mut socket, 8, &session, "Continue the task.").await;
    assert!(next.get("result").is_some(), "{next}");
    let request = endpoint.request().await;
    assert!(request.to_string().contains("Retain the original source"));
    assert!(!request.to_string().contains("Partial candidate."));
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

#[tokio::test]
async fn interrupted_compaction_requires_explicit_recovery_and_failed_candidates_leave_context() {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("Original answer."),
        Reply::Hold("Partial summary."),
        Reply::Stop("length"),
        Reply::Finished("Continued from prior context."),
    ])
    .await;
    let (mut host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    let session = create(&mut socket, workspace.path()).await;
    let original = "Original instructions for the drawing. ".repeat(32);
    assert!(
        prompt(&mut socket, 3, &session, &original)
            .await
            .get("result")
            .is_some()
    );
    endpoint.request().await;
    let candidate = compact_on_peer(&url, &session, workspace.path(), "interrupted").await;
    endpoint.request().await;
    let active = session_snapshot(&mut socket, &session).await;
    let turn = active["current"]["turnId"].clone();
    candidate.abort();
    drop(socket);
    host.kill().await.unwrap();

    let mut recover = compact(&session, "interrupted");
    recover["recover"] = true.into();
    let mut foreign = Endpoint::start(vec![Reply::Finished("Unexpected recovery.")]).await;
    let (foreign_host, foreign_url) = shared_server(&state, &foreign.url).await;
    let mut foreign_socket = client(&foreign_url).await;
    assert_eq!(
        load(&mut foreign_socket, &session, workspace.path()).await,
        [original.as_str(), "Original answer."]
    );
    let interrupted = session_snapshot(&mut foreign_socket, &session).await;
    assert_eq!(interrupted["current"]["turnId"], turn);
    assert_eq!(interrupted["current"]["disposition"], "interrupted");
    let denied = ws_rpc(
        &mut foreign_socket,
        4,
        "_co.grida/session/compact",
        recover.clone(),
    )
    .await;
    assert_eq!(
        denied["error"]["data"], "session_active_route_changed",
        "{denied}"
    );
    assert_eq!(
        session_snapshot(&mut foreign_socket, &session).await,
        interrupted
    );
    assert!(matches!(
        foreign.requests.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));
    drop(foreign_socket);
    terminate_shared_server(foreign_host).await;
    foreign.abort().await;

    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url).await;
    assert_eq!(
        load(&mut socket, &session, workspace.path()).await,
        [original.as_str(), "Original answer."]
    );
    let observed = ws_rpc(
        &mut socket,
        4,
        "_co.grida/session/compact",
        compact(&session, "interrupted"),
    )
    .await;
    assert_eq!(observed["result"]["status"], "interrupted", "{observed}");
    assert_eq!(observed["result"]["turnId"], turn);
    assert!(endpoint.requests.try_recv().is_err());
    let recovered = ws_rpc(&mut socket, 5, "_co.grida/session/compact", recover).await;
    assert_eq!(recovered["result"]["status"], "uncertain", "{recovered}");
    assert_eq!(recovered["result"]["turnId"], turn);
    assert_eq!(
        recovered["result"]["providerFailure"]["code"],
        "execution_owner_lost"
    );
    assert!(endpoint.requests.try_recv().is_err());

    let failed = ws_rpc(
        &mut socket,
        6,
        "_co.grida/session/compact",
        compact(&session, "output-limit"),
    )
    .await;
    assert_eq!(failed["result"]["status"], "failed", "{failed}");
    assert_eq!(failed["result"]["failure"], "provider");
    endpoint.request().await;
    let next = prompt(
        &mut socket,
        7,
        &session,
        "Continue after failed compaction.",
    )
    .await;
    assert!(next.get("result").is_some(), "{next}");
    let request = endpoint.request().await;
    assert!(
        request
            .to_string()
            .contains("Original instructions for the drawing.")
    );
    assert!(!request.to_string().contains("Partial summary."));
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}
