//! GRIDA-SEC-004 — the receiver owns its settings independently of admission.
use super::*;

const SELECTION: &str = "_co.grida/session/selection";
const UPDATE: &str = "_co.grida/session/selection/update";

/// Private owner callback, after the sender's approval. All state lives in
/// the destination's store, including the saved selection and input ledger.
pub(super) fn peer(cwd: &Path, request: &str, write: Value) -> Value {
    json!({
        "cwd":cwd,"requestId":request,
        "origin":{"owner":"peer","workspace":cwd,"session":"sender","delivery":request,"temporary":false,"label":"Film master"},
        "write":write
    })
}

#[tokio::test]
async fn ultra_creation_and_followups_capture_effort_without_requesting_faster_service() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("Created."),
        Reply::Finished("Continued."),
        Reply::Finished("Ordinary reasoning."),
        Reply::Finished("Ultra again."),
    ])
    .await;
    let mut command = executable();
    command.args(["serve", "--stdio", "--subagents", "--reasoning"]);
    configured(&mut command, &cwd.join("state"), &endpoint.url);
    let child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut client = connect(Client::from_child(child), std::slice::from_ref(&cwd), true).await;
    let mut destination = None;
    for (input, requested, expected) in [
        ("create", Some("ultra"), "ultra"),
        ("continue", None, "ultra"),
        ("change", Some("xhigh"), "xhigh"),
        ("restore", Some("ultra"), "ultra"),
    ] {
        let mut write = match &destination {
            None => json!({"action":"create","title":"Lighting","message":"First."}),
            Some(id) => json!({"action":"send","threadId":id,"message":"Follow up."}),
        };
        if let Some(effort) = requested {
            write["reasoningEffort"] = json!(effort);
        }
        let mutation = peer(&cwd, input, write);
        let prepared = call(&mut client, PREPARE, mutation.clone()).await;
        assert_eq!(prepared["status"], "prepared", "{prepared}");
        let id = prepared["threadId"].as_str().unwrap();
        if destination.is_none() {
            load(&mut client, &cwd, id).await;
            destination = Some(id.to_owned());
        }
        let selected = call(&mut client, SELECTION, json!({"cwd":cwd,"sessionId":id})).await;
        assert_eq!(selected["selection"]["effort"], expected, "{selected}");
        assert!(selected["selection"]["speed"].is_null());
        let accepted = call(&mut client, COMMIT, mutation).await;
        assert_eq!(accepted["status"], "accepted", "{accepted}");
        let request = endpoint.request().await;
        assert_eq!(request["reasoning_effort"], "xhigh");
        assert!(request["service_tier"].is_null());
        assert_eq!(
            request["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["function"]["name"] == "delegate_review"),
            expected == "ultra"
        );
        settled(&mut client, id).await;
    }
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn unsupported_ultra_does_not_start_an_ordinary_turn() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let endpoint = Endpoint::start(vec![]).await;
    let mut client = start(
        &cwd.join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        true,
    )
    .await;
    let mutation = peer(
        &cwd,
        "unsupported",
        json!({"action":"create","reasoningEffort":"ultra","message":"First."}),
    );
    let prepared = call(&mut client, PREPARE, mutation).await;
    assert_eq!(prepared["status"], "failed", "{prepared}");
    assert_eq!(prepared["error"], "chat_effort_unsupported");
    assert_eq!(prepared["settings"], "unchanged");
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn settings_survive_lost_prepare_restart_and_a_newer_choice_without_resubmission() {
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let cwd = root.path().canonicalize().unwrap();
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("Started once."),
        Reply::Finished("Followed once."),
    ])
    .await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), true).await;
    let create = peer(
        &cwd,
        "start",
        json!({"action":"create","model":"fixture-model","title":"Lighting","message":"First."}),
    );
    let prepared = call(&mut client, PREPARE, create.clone()).await;
    assert_eq!(prepared["settings"], "applied", "{prepared}");
    assert_eq!(prepared["created"], true);
    let id = prepared["threadId"].as_str().unwrap();
    let key = json!({"cwd":cwd,"sessionId":id});
    client.close().await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), true).await;
    let recovered = call(&mut client, RECEIPT, create.clone()).await;
    assert_eq!(recovered["created"], true);
    assert_eq!(recovered["status"], "unconfirmed");
    assert_eq!(recovered["settings"], "applied");
    assert_eq!(prepared, call(&mut client, PREPARE, create.clone()).await);
    load(&mut client, &cwd, id).await;
    assert_eq!(
        call(&mut client, SELECTION, key.clone()).await["revision"],
        1
    );
    let accepted = call(&mut client, COMMIT, create.clone()).await;
    assert_eq!(accepted["status"], "accepted", "{accepted}");
    endpoint.request().await;
    settled(&mut client, id).await;
    assert_eq!(accepted, call(&mut client, RECEIPT, create).await);
    let send = peer(
        &cwd,
        "change",
        json!({"action":"send","threadId":id,"message":"Changed.","model":"fixture-model"}),
    );
    let prepared = call(&mut client, PREPARE, send.clone()).await;
    assert_eq!(prepared["settings"], "applied");
    assert_eq!(call(&mut client, PREPARE, send.clone()).await, prepared);
    let settings = call(&mut client, SELECTION, key.clone()).await;
    assert_eq!(settings["revision"], 2);
    let mut changed = send.clone();
    changed["write"]["message"] = json!("Wrong.");
    assert!(
        client
            .request(PREPARE, changed)
            .await
            .get("error")
            .is_some()
    );
    // A human picks a different setting in between application and dispatch.
    call(
        &mut client,
        UPDATE,
        json!({
            "cwd":cwd,"sessionId":id,"expectedRevision":2,"operationId":"human-change",
            "selection":{"connectionId":null,"model":"fixture-model","effort":"medium"}
        }),
    )
    .await;
    let result = call(&mut client, COMMIT, send.clone()).await;
    assert_eq!(result["status"], "failed", "{result}");
    assert_eq!(result["settings"], "applied");
    assert_eq!(result["error"], "chat_selection_revision_changed");
    assert_eq!(result, call(&mut client, COMMIT, send).await);
    assert_eq!(
        call(&mut client, SELECTION, key.clone()).await["revision"],
        3
    );
    let follow = peer(
        &cwd,
        "follow",
        json!({"action":"send","threadId":id,"message":"Plain."}),
    );
    let final_selection = call(&mut client, PREPARE, follow.clone()).await;
    assert_eq!(final_selection["settings"], "unchanged");
    let acceptance = call(&mut client, COMMIT, follow.clone()).await;
    assert_eq!(acceptance["status"], "accepted", "{acceptance}");
    let sent = endpoint.request().await;
    assert!(sent["messages"].to_string().contains("Plain."));
    assert!(!sent["messages"].to_string().contains("Changed."));
    settled(&mut client, id).await;
    assert_eq!(call(&mut client, PREPARE, follow).await, acceptance);
    assert_eq!(call(&mut client, SELECTION, key).await["revision"], 3);
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn a_fixed_provider_cannot_replace_a_saved_connection_even_with_the_same_model() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let mut endpoint = Endpoint::start(vec![]).await;
    let mut client = start(
        &cwd.join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        true,
    )
    .await;
    let id = new_chat(&mut client, &cwd).await;
    let key = json!({"cwd":cwd,"sessionId":id});
    call(
        &mut client,
        UPDATE,
        json!({
            "cwd":cwd,"sessionId":id,"expectedRevision":0,"operationId":"selected",
            "selection":{"connectionId":"b".repeat(64),"model":"fixture-model","effort":"medium"}
        }),
    )
    .await;
    let selected = call(&mut client, SELECTION, key.clone()).await;
    let send = peer(
        &cwd,
        "respect",
        json!({"action":"send","threadId":id,"message":"Confirm."}),
    );
    assert_eq!(
        call(&mut client, PREPARE, send.clone()).await["status"],
        "prepared"
    );
    let receipt = call(&mut client, COMMIT, send).await;
    assert_eq!(receipt["status"], "failed", "{receipt}");
    assert_eq!(receipt["error"], "chat_selection_unsupported");
    let change = peer(
        &cwd,
        "change",
        json!({"action":"send","threadId":id,"message":"Confirm.","reasoningEffort":"high"}),
    );
    let refusal = call(&mut client, PREPARE, change).await;
    assert_eq!(refusal["settings"], "unchanged");
    assert_eq!(refusal["error"], "chat_selection_unsupported");
    assert_eq!(selected, call(&mut client, SELECTION, key).await);
    quiet_for(&mut endpoint, Duration::from_millis(100)).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn create_keeps_one_accessible_root_even_when_the_first_settings_are_unsupported() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let state = root.path().join("state");
    let mut endpoint = Endpoint::start(vec![Reply::Finished("Now working.")]).await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), true).await;
    let create = peer(
        &cwd,
        "first",
        json!({"action":"create","model":"absent","title":"Lighting","message":"Skipped."}),
    );
    let result = call(&mut client, PREPARE, create.clone()).await;
    assert_eq!(result["created"], true);
    assert_eq!(result["status"], "failed");
    assert_eq!(result["settings"], "unchanged");
    assert_eq!(result["error"], "chat_selection_unsupported");
    assert_eq!(call(&mut client, PREPARE, create).await, result);
    let list = query(&mut client, &cwd, json!({"action":"list"})).await;
    assert_eq!(list["threads"].as_array().unwrap().len(), 1);
    let id = result["threadId"].as_str().unwrap();
    assert_eq!(list["threads"][0]["threadId"], id);
    load(&mut client, &cwd, id).await;
    submit(&mut client, id, "manual", "Try by hand.").await;
    let sent = endpoint.request().await;
    assert!(!sent["messages"].to_string().contains("Skipped."));
    assert!(sent["messages"].to_string().contains("Try by hand."));
    settled(&mut client, id).await;
    client.close().await;
    endpoint.done().await;
}
