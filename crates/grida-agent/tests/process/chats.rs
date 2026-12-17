//! GRIDA-SEC-004 — saved-chat boundaries through the built private stdio host.
use super::approvals::Stdio as Client;
use super::lifecycle::prompt_request;
use super::waits::{call, quiet_for, results, snapshot, tool_started};
use super::*;
use std::path::PathBuf;

#[path = "chats/admission.rs"]
mod admission;
#[path = "chats/delivery.rs"]
mod delivery;
#[path = "chats/history.rs"]
mod history;
#[path = "chats/lifecycle.rs"]
mod lifecycle;
#[path = "chats/observation.rs"]
mod observation;
#[path = "chats/review.rs"]
mod review;
#[path = "chats/settings.rs"]
mod settings;

fn action(name: &'static str) -> (Reply, std::sync::Arc<std::sync::OnceLock<Value>>) {
    let args = std::sync::Arc::new(std::sync::OnceLock::<Value>::new());
    let captured = args.clone();
    (
        Reply::Choose(Box::new(move |_| {
            Reply::Tools(vec![(name, captured.get().unwrap().clone())])
        })),
        args,
    )
}
fn structured(request: &Value) -> Value {
    let result = results(request).last().expect("tool result");
    result
        .get("structured")
        .cloned()
        .unwrap_or_else(|| panic!("structured result: {result}"))
}
async fn submit(client: &mut Client, id: &str, input: &str, text: &str) -> Value {
    call(client, SUBMIT, prompt_request(id, input, text)).await
}

const CAP: &str = "co.grida/chat/coordination";
const QUERY: &str = "_co.grida/chat/query";
const PREPARE: &str = "_co.grida/chat/prepare";
const COMMIT: &str = "_co.grida/chat/commit";
const RECEIPT: &str = "_co.grida/chat/receipt";
const SUBMIT: &str = "_co.grida/session/submit";
const WINDOW: &str = "co.grida/session/transcript-window";
const LIVE: &str = "co.grida/session/updates";

async fn start(state: &Path, endpoint: &str, roots: &[PathBuf], routed: bool) -> Client {
    connect(
        Client::from_child(spawn_serve(state, endpoint)),
        roots,
        routed,
    )
    .await
}

async fn connect(client: Client, roots: &[PathBuf], routed: bool) -> Client {
    connect_with_lifecycle(client, roots, routed, false).await
}

async fn connect_with_lifecycle(
    mut client: Client,
    roots: &[PathBuf],
    routed: bool,
    lifecycle: bool,
) -> Client {
    let mut init = extension_initialize();
    let caps = &mut init["clientCapabilities"]["_meta"];
    for key in [
        LIVE,
        WINDOW,
        "co.grida/session/follow-up",
        "co.grida/session/queue-actions",
        "co.grida/session/approvals",
        "co.grida/session/answer-approval",
        "co.grida/side-chat/open",
        "co.grida/side-chat/close",
        "co.grida/session/organize",
        "co.grida/session/initial-title",
        "co.grida/session/selection",
        "co.grida/session/hooks",
        "co.grida/session/compact",
        "co.grida/session/compact/start",
        "co.grida/session/revision-target",
        "co.grida/session/questions",
        "co.grida/session/answer-question",
        "co.grida/session/catalog-query",
        "co.grida/session/read-state",
        "co.grida/session/delete",
        "co.grida/session/delete-preview",
    ] {
        caps[key] = json!(1);
    }
    if !roots.is_empty() {
        caps[CAP] = json!(1);
        caps["co.grida/chat/workspaces"] = json!(roots);
    }
    if routed {
        caps["co.grida/chat/routes"] = json!(1);
    }
    if lifecycle {
        caps["co.grida/chat/lifecycle"] = json!(1);
    }
    let result = call(&mut client, "initialize", init).await;
    assert_eq!(result["agentCapabilities"]["_meta"][CAP], 1);
    client
}

async fn new_chat(client: &mut Client, cwd: &Path) -> String {
    call(client, "session/new", json!({"cwd":cwd,"mcpServers":[]})).await["sessionId"]
        .as_str()
        .unwrap()
        .to_string()
}
async fn load(client: &mut Client, cwd: &Path, id: &str) {
    call(
        client,
        "session/load",
        json!({"cwd":cwd,"sessionId":id,"mcpServers":[],"_meta":{WINDOW:{"kind":"attach"}}}),
    )
    .await;
}
async fn settled(client: &mut Client, id: &str) -> Value {
    timeout(WAIT, async {
        loop {
            let view = snapshot(client, id).await;
            if view["current"].is_null()
                && !view["latest"].is_null()
                && !view["queue"].as_array().is_some_and(|q| !q.is_empty())
            {
                return view;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap()
}

async fn query(client: &mut Client, cwd: &Path, query: Value) -> Value {
    call(client, QUERY, json!({"cwd":cwd,"query":query})).await
}
async fn pending_delivery(client: &mut Client, id: &str, turn: &Value) -> Value {
    timeout(WAIT, async {
        loop {
            let pending = call(
                client,
                "_co.grida/session/approvals",
                json!({"sessionId":id,"turnId":turn}),
            )
            .await;
            if pending["approvals"][0]["waitId"].is_string() {
                return pending;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap()
}

async fn approve(client: &mut Client, id: &str, turn: &Value, decision: &str) -> Value {
    let pending = pending_delivery(client, id, turn).await;
    let action = &pending["approvals"][0]["request"]["effect"];
    assert_eq!(action["kind"], "chat_delivery", "{pending}");
    let view = snapshot(client, id).await;
    let answer = json!({"sessionId":id,"turnId":turn,"waitId":pending["approvals"][0]["waitId"],
        "requestId":format!("approval-{}",turn.as_str().unwrap()),"expectedSessionRevision":view["sessionRevision"],
        "expectedControlRevision":pending["controlRevision"],"decision":decision});
    call(client, "_co.grida/session/answer-approval", answer).await;
    action.clone()
}

#[tokio::test]
async fn human_creation_and_queue_are_idempotent_across_restart_and_scoped_reads_are_passive() {
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let cwd = TempDir::new().unwrap();
    let cwd = cwd.path().canonicalize().unwrap();
    let other = TempDir::new().unwrap();
    let other = other.path().canonicalize().unwrap();
    let mut server = Endpoint::start(vec![
        Reply::Finished("Lighting uses soft gold."),
        Reply::Finished("Second answer."),
    ])
    .await;
    let mut client = start(&state, &server.url, &[cwd.clone(), other.clone()], false).await;
    let create = json!({"cwd":cwd,"requestId":"create-1","write":{"action":"create","title":"Lighting","message":"Choose lighting."}});
    let first = call(&mut client, PREPARE, create.clone()).await;
    assert_eq!(first["status"], "prepared", "{first}");
    let id = first["threadId"].as_str().unwrap();
    assert_eq!(call(&mut client, PREPARE, create.clone()).await, first);
    assert_eq!(
        call(&mut client, RECEIPT, create.clone()).await["status"],
        "unconfirmed"
    );
    assert!(
        client
            .request(COMMIT, create.clone())
            .await
            .get("error")
            .is_some()
    );
    let mut changed = create.clone();
    changed["write"]["message"] = json!("Changed intent");
    assert!(
        client
            .request(PREPARE, changed)
            .await
            .get("error")
            .is_some()
    );
    let page = query(&mut client, &cwd, json!({"action":"list"})).await;
    assert_eq!(page["threads"][0]["title"], "Lighting", "{page}");
    assert_eq!(
        query(&mut client, &other, json!({"action":"list"})).await["threads"],
        json!([])
    );
    let denied = client
        .request(
            QUERY,
            json!({"cwd":other,"query":{"action":"read","threadId":id}}),
        )
        .await;
    assert!(denied.get("error").is_some() && !denied.to_string().contains("Lighting"));
    load(&mut client, &cwd, id).await;
    let receipt = call(&mut client, COMMIT, create.clone()).await;
    assert_eq!(receipt["disposition"], "queued", "{receipt}");
    assert_eq!(receipt["position"], 0);
    assert_eq!(call(&mut client, COMMIT, create.clone()).await, receipt);
    let request = server.request().await;
    for name in [
        "list_threads",
        "read_thread",
        "create_thread",
        "send_message_to_thread",
        "wait_threads",
    ] {
        assert!(request["tools"].to_string().contains(name), "{name}");
    }
    assert!(!request["tools"].to_string().contains("set_thread_title"));
    assert!(!request["tools"].to_string().contains("delete_thread"));
    settled(&mut client, id).await;
    let before = snapshot(&mut client, id).await;
    let read = query(&mut client, &cwd, json!({"action":"read","threadId":id})).await;
    assert_eq!(
        read["items"][1]["text"], "Lighting uses soft gold.",
        "{read}"
    );
    assert_eq!(read["items"][1]["answer"], true);
    let status = query(
        &mut client,
        &cwd,
        json!({"action":"status","threadId":id,"inputId":receipt["inputId"]}),
    )
    .await;
    assert_eq!(status["inputMatched"], true, "{status}");
    assert_eq!(status["wakeReason"], "turnCompleted");
    let repeated = query(
        &mut client,
        &cwd,
        json!({"action":"status","threadId":id,"afterCursor":status["cursor"]}),
    )
    .await;
    assert_eq!(repeated["changed"], false);
    assert_eq!(repeated["wakeReason"], Value::Null);
    let old = query(
        &mut client,
        &cwd,
        json!({"action":"status","threadId":id,"inputId":"different"}),
    )
    .await;
    assert_eq!(old["stale"], true);
    assert!(old.get("lastAssistantMessage").is_none());
    assert_eq!(
        snapshot(&mut client, id).await["sessionRevision"],
        before["sessionRevision"]
    );
    client.close().await;
    let mut client = start(&state, &server.url, std::slice::from_ref(&cwd), false).await;
    assert_eq!(call(&mut client, RECEIPT, create.clone()).await, receipt);
    assert_eq!(call(&mut client, PREPARE, create).await, receipt);
    let cold = query(&mut client, &cwd, json!({"action":"read","threadId":id})).await;
    assert_eq!(cold, read);
    quiet_for(&mut server, Duration::from_millis(100)).await;
    let send = json!({"cwd":cwd,"requestId":"queue-2","write":{"action":"send","threadId":id,"message":"And a correction."}});
    assert_eq!(
        call(&mut client, PREPARE, send.clone()).await["status"],
        "prepared"
    );
    load(&mut client, &cwd, id).await;
    let receipt = call(&mut client, COMMIT, send.clone()).await;
    assert_eq!(receipt["position"], 1);
    assert_eq!(call(&mut client, COMMIT, send).await, receipt);
    assert!(
        server
            .request()
            .await
            .to_string()
            .contains("And a correction.")
    );
    settled(&mut client, id).await;
    client.close().await;
    server.done().await;
}

#[tokio::test]
async fn manual_create_requires_one_decision_and_delivery_survives_cold_replay() {
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let cwd = root.path().canonicalize().unwrap();
    let mut endpoint = Endpoint::start(vec![
        Reply::Tool(
            "create_thread",
            r#"{"title":"Colour pass","message":"Neutral test message"}"#,
        ),
        Reply::Finished("First response."),
        Reply::Finished("Second response."),
        Reply::Finished("Manual follow-up."),
    ])
    .await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
    let source = new_chat(&mut client, &cwd).await;
    let submitted = call(
        &mut client,
        SUBMIT,
        prompt_request(
            &source,
            "input",
            "Create Colour pass with Neutral test message.",
        ),
    )
    .await;
    let _ = endpoint.request().await;
    let effect = approve(&mut client, &source, &submitted["turnId"], "approve_once").await;
    assert_eq!(effect["title"], "Colour pass");
    let requests = [endpoint.request().await, endpoint.request().await];
    let receipt = requests
        .iter()
        .flat_map(results)
        .find_map(|r| r.get("structured").cloned())
        .expect("delivery receipt");
    assert_eq!(receipt["status"], "accepted", "{receipt}");
    assert_eq!(receipt["disposition"], "started");
    let target = receipt["threadId"].as_str().unwrap();
    let delivered = requests
        .iter()
        .find(|r| r["messages"].to_string().contains("sourceChatId"))
        .unwrap();
    assert!(delivered["messages"].to_string().contains(&source));
    assert!(
        !delivered["messages"]
            .to_string()
            .contains("Create Colour pass with")
    );
    settled(&mut client, &source).await;
    let lookup = query(&mut client, &cwd, json!({"action":"list"})).await;
    assert!(
        lookup["threads"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["threadId"] == target && t["title"] == "Colour pass")
    );
    load(&mut client, &cwd, target).await;
    settled(&mut client, target).await;
    client.close().await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
    let read = query(
        &mut client,
        &cwd,
        json!({"action":"read","threadId":target}),
    )
    .await;
    assert_eq!(read["items"][0]["delivery"]["session"], source, "{read}");
    assert_eq!(read["items"][0]["text"], "Neutral test message");
    load(&mut client, &cwd, target).await;
    let history = call(
        &mut client,
        "_co.grida/session/history",
        json!({"sessionId":target}),
    )
    .await;
    let first = &history["messages"][0];
    assert_eq!(first["editable"], false);
    assert_eq!(first["preview"], "Sent by Grida · Neutral test message");
    assert!(!history.to_string().contains("sourceChatId"));
    let edit = client
        .request(
            "_co.grida/session/revision-target",
            json!({
                "sessionId":target,"expectedSessionRevision":history["sessionRevision"],
                "messageId":first["anchor"]["message"],
            }),
        )
        .await;
    assert_eq!(
        edit["error"]["data"], "history_revision_target_unavailable",
        "{edit}"
    );
    call(
        &mut client,
        SUBMIT,
        prompt_request(target, "manual", "Neutral test message"),
    )
    .await;
    let manual = endpoint.request().await;
    assert_eq!(
        manual["messages"]
            .to_string()
            .matches("sourceChatId")
            .count(),
        1
    );
    settled(&mut client, target).await;
    let read = query(
        &mut client,
        &cwd,
        json!({"action":"read","threadId":target,"turnLimit":2}),
    )
    .await;
    assert_eq!(read["items"][2]["text"], "Neutral test message");
    assert!(read["items"][2].get("delivery").is_none());
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn no_capability_no_new_tools_and_no_forged_origin() {
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let cwd = root.path().canonicalize().unwrap();
    let mut endpoint = Endpoint::start(vec![Reply::Finished("No tools.")]).await;
    let mut client = start(&state, &endpoint.url, &[], false).await;
    let source = new_chat(&mut client, &cwd).await;
    assert!(
        client
            .request(QUERY, json!({"cwd":cwd,"query":{"action":"list"}}))
            .await
            .get("error")
            .is_some()
    );
    call(
        &mut client,
        SUBMIT,
        prompt_request(&source, "input", "List."),
    )
    .await;
    assert!(
        !endpoint.request().await["tools"]
            .to_string()
            .contains("list_threads")
    );
    settled(&mut client, &source).await;
    client.close().await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
    let forgery = json!({"cwd":cwd,"requestId":"fake","origin":{"owner":"fake","workspace":cwd,"session":"fake","delivery":"fake","label":null,"temporary":false},
        "write":{"action":"send","threadId":source,"message":"fake"}});
    assert!(
        client
            .request(PREPARE, forgery)
            .await
            .get("error")
            .is_some()
    );
    client.close().await;
    endpoint.done().await;
}
