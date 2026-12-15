//! GRIDA-SEC-004 — independent catalog clients observe only the authorized store set.
use super::*;
use futures_util::StreamExt;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::os::unix::fs::PermissionsExt;

const WATCH: &str = "co.grida/catalog/watch";
const READ: &str = "co.grida/session/read-state";
const QUERY: &str = "co.grida/session/catalog-query";
const HAS_UNREAD_CHATS: &str = "co.grida/hasUnreadChats";
const CHANGED: &str = "_co.grida/catalog/changed";
const TRANSCRIPT: &str = "co.grida/catalog/transcript";
const READ_TRANSCRIPT: &str = "_co.grida/catalog/transcript";
const OUTLINE: &str = "co.grida/catalog/transcript-outline";
const READ_OUTLINE: &str = "_co.grida/catalog/transcript-outline";
const TRANSCRIPT_WINDOW: &str = "co.grida/session/transcript-window";

pub(super) fn registry(path: &Path, workspaces: &[(&Path, &Path)]) {
    let workspaces: Vec<_> = workspaces
        .iter()
        .map(|(cwd, state)| json!({"cwd": cwd, "stateDir": state}))
        .collect();
    let manifest = json!({"workspaces": workspaces});
    let temporary = path.with_extension("tmp");
    fs::write(&temporary, manifest.to_string()).unwrap();
    fs::set_permissions(&temporary, fs::Permissions::from_mode(0o600)).unwrap();
    fs::rename(temporary, path).unwrap();
}

async fn catalog_connection(url: &str) -> SharedSocket {
    let mut socket = connect_shared(url, Some(SERVER_TOKEN), None, None)
        .await
        .unwrap();
    let mut init = extension_initialize();
    for key in [WATCH, READ, QUERY, TRANSCRIPT, OUTLINE] {
        init["clientCapabilities"]["_meta"][key] = json!(1);
    }
    let reply = ws_rpc(&mut socket, 1, "initialize", init).await;
    assert_eq!(
        reply["result"]["agentCapabilities"]["_meta"][WATCH], 1,
        "{reply}"
    );
    assert!(
        reply["result"]["agentCapabilities"]["_meta"]
            .get(TRANSCRIPT)
            .is_none(),
        "{reply}"
    );
    assert!(
        reply["result"]["agentCapabilities"]["_meta"]
            .get(OUTLINE)
            .is_none()
    );
    socket
}

async fn observer(url: &str, filter: Option<&Path>) -> SharedSocket {
    let mut socket = catalog_connection(url).await;
    let reply = ws_rpc(
        &mut socket,
        2,
        "_co.grida/catalog/subscribe",
        json!({"cwd":filter}),
    )
    .await;
    assert!(reply["result"].is_object(), "{reply}");
    socket
}

async fn changed(socket: &mut SharedSocket) -> Value {
    use tokio_tungstenite::tungstenite::Message;
    timeout(WAIT, async {
        loop {
            if let Message::Text(line) = socket.next().await.unwrap().unwrap() {
                let frame: Value = serde_json::from_str(&line).unwrap();
                if frame["method"] == CHANGED {
                    return frame["params"].clone();
                }
            }
        }
    })
    .await
    .unwrap()
}

async fn list(socket: &mut SharedSocket) -> Value {
    let page = ws_rpc(
        socket,
        10,
        "session/list",
        json!({"_meta":{"co.grida/catalogOrder":"messageActivity","co.grida/catalogLimit":1}}),
    )
    .await;
    assert!(page["result"]["sessions"].is_array(), "{page}");
    page["result"].clone()
}

async fn first_after_change(
    notifications: &mut SharedSocket,
    queries: &mut SharedSocket,
    verify: impl Fn(&Value) -> bool,
) -> Value {
    timeout(WAIT, async {
        loop {
            changed(notifications).await;
            let page = list(queries).await;
            if verify(&page) {
                return page;
            }
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn catalog_subscription_observes_other_writers_scopes_and_owner_loss() {
    let tmp = TempDir::new().unwrap();
    fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o700)).unwrap();
    let base = tmp.path().canonicalize().unwrap();
    let a = base.join("a");
    let b = base.join("b");
    fs::create_dir(&a).unwrap();
    fs::create_dir(&b).unwrap();
    let state_a = base.join("store-a");
    let state_b = base.join("store-b");
    let manifest = base.join("registry.json");
    registry(&manifest, &[(&a, &state_a), (&b, &state_b)]);
    let mut command = executable();
    command
        .args([
            "serve-catalog",
            "--listen",
            "ws://127.0.0.1:0/acp",
            "--server-token-env",
            "GRIDA_AGENT_FIXTURE_SERVER_TOKEN",
            "--catalog-registry",
        ])
        .arg(&manifest)
        .env("GRIDA_AGENT_FIXTURE_SERVER_TOKEN", SERVER_TOKEN);
    let (service, url) = spawn_shared_server(command).await;
    let mut global = observer(&url, None).await;
    let mut scoped = observer(&url, Some(&b)).await;
    // RPC replies and invalidations share the wire. Keep this observer's
    // frames available while an authoritative list request is in flight.
    let mut queries = catalog_connection(&url).await;
    let private = ws_rpc(
        &mut queries,
        3,
        READ_TRANSCRIPT,
        json!({"cwd":a,"sessionId":"session","requestId":"catalog-page"}),
    )
    .await;
    assert_eq!(private["error"]["code"], -32601, "{private}");
    let unregistered = ws_rpc(&mut queries, 4, READ_TRANSCRIPT, json!({})).await;
    assert_eq!(unregistered["error"]["code"], -32601, "{unregistered}");
    assert!(
        list(&mut queries).await["sessions"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("In B."),
        Reply::Finished("In A."),
        Reply::Question("question_async"),
        Reply::Hold("Working."),
    ])
    .await;
    let (mut writer_a, url_a) = shared_server(&state_a, &endpoint.url).await;
    let (writer_b, url_b) = shared_server(&state_b, &endpoint.url).await;
    let mut a_client = questions::question_socket(&url_a, true).await;
    let mut b_client = connect_shared(&url_b, Some(SERVER_TOKEN), None, None)
        .await
        .unwrap();
    ws_rpc(&mut b_client, 1, "initialize", extension_initialize()).await;
    let a_session = ws_rpc(
        &mut a_client,
        2,
        "session/new",
        json!({"cwd":a,"mcpServers":[]}),
    )
    .await["result"]["sessionId"]
        .clone();
    first_after_change(&mut global, &mut queries, |page| {
        page["sessions"][0]["sessionId"] == a_session
    })
    .await;
    let b_session = ws_rpc(
        &mut b_client,
        2,
        "session/new",
        json!({"cwd":b,"mcpServers":[]}),
    )
    .await["result"]["sessionId"]
        .clone();
    let prompt = |id: &Value| json!({"sessionId":id,"prompt":[{"type":"text","text":"Reply."}]});
    assert_eq!(
        ws_rpc(&mut b_client, 3, "session/prompt", prompt(&b_session)).await["result"]["stopReason"],
        "end_turn"
    );
    endpoint.request().await;
    // The B subscription received no wake identifying A, even when both
    // previously missing store directories shared a watched ancestor.
    let first = changed(&mut scoped).await;
    assert_eq!(first["cwds"], json!([b]));
    let page = first_after_change(&mut global, &mut queries, |page| {
        page["sessions"][0]["sessionId"] == b_session
    })
    .await;
    assert!(page["nextCursor"].is_string());
    assert_eq!(
        ws_rpc(&mut a_client, 3, "session/prompt", prompt(&a_session)).await["result"]["stopReason"],
        "end_turn"
    );
    endpoint.request().await;
    let page = first_after_change(&mut global, &mut queries, |page| {
        page["sessions"][0]["sessionId"] == a_session
            && page["sessions"][0]["_meta"]["co.grida/readState"]["unread"] == true
    })
    .await;
    let read = &page["sessions"][0]["_meta"]["co.grida/readState"];
    let seen = json!({
        "cwd": a, "sessionId": a_session, "action": "acknowledge",
        "revision": read["revision"], "replyId": read["replyId"]
    });
    let ack = ws_rpc(&mut queries, 11, "_co.grida/session/read-state", seen).await;
    assert_eq!(ack["result"]["unread"], false, "{ack}");

    let submit = ws_rpc(
        &mut a_client,
        4,
        "_co.grida/session/submit",
        json!({"sessionId":a_session,"inputId":"last","prompt":[{"type":"text","text":"Hold."}]}),
    )
    .await;
    assert!(submit["result"].is_object(), "{submit}");
    endpoint.request().await;
    endpoint.request().await;
    first_after_change(&mut global, &mut queries, |p| {
        p["_meta"]["co.grida/runningSessionIds"] == json!([a_session])
            && p["_meta"]["co.grida/inputNeededSessionIds"] == json!([a_session])
    })
    .await;
    writer_a.kill().await.unwrap();
    writer_a.wait().await.unwrap();
    first_after_change(&mut global, &mut queries, |p| {
        p["_meta"]["co.grida/runningSessionIds"] == json!([])
    })
    .await;
    registry(&manifest, &[(&b, &state_b)]);
    first_after_change(&mut global, &mut queries, |p| {
        p["sessions"][0]["sessionId"] == b_session && p["nextCursor"].is_null()
    })
    .await;
    let mut reconnected = catalog_connection(&url).await;
    assert_eq!(
        list(&mut reconnected).await["sessions"][0]["sessionId"],
        b_session
    );
    assert!(
        ws_rpc(
            &mut queries,
            12,
            "_co.grida/session/read-state",
            json!({"cwd":a,"sessionId":a_session,"action":"markUnread"})
        )
        .await["error"]
            .is_object()
    );
    drop(a_client);
    drop(b_client);
    drop(global);
    drop(scoped);
    drop(queries);
    drop(reconnected);
    lifecycle::terminate_shared_server(writer_b).await;
    lifecycle::terminate_shared_server(service).await;
    endpoint.done().await;
}

pub(super) fn stdio_catalog(manifest: &Path) -> super::approvals::Stdio {
    let child = executable()
        .args(["serve-catalog", "--stdio", "--catalog-registry"])
        .arg(manifest)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    super::approvals::Stdio::from_child(child)
}

#[tokio::test]
async fn workspace_unread_summary_covers_all_active_pages_in_scope() {
    use super::approvals::Stdio;

    let directory = TempDir::new().unwrap();
    let root = directory.path().canonicalize().unwrap();
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
    let cwd = root.join("project");
    let other = root.join("other");
    fs::create_dir(&cwd).unwrap();
    fs::create_dir(&other).unwrap();
    let state = root.join("state");
    let manifest = root.join("registry.json");
    registry(
        &manifest,
        &[(&cwd, &state), (&other, &root.join("other-state"))],
    );
    let mut catalog = stdio_catalog(&manifest);
    let mut init = extension_initialize();
    for key in [READ, QUERY, "co.grida/session/organize"] {
        init["clientCapabilities"]["_meta"][key] = json!(1);
    }
    catalog.request("initialize", init.clone()).await;
    let params = json!({"cwd":cwd,"_meta":{
        "co.grida/catalogOrder":"created","co.grida/catalogLimit":1
    }});
    let page = catalog.request("session/list", params.clone()).await;
    assert_eq!(page["result"]["sessions"], json!([]), "{page}");
    assert_eq!(page["result"]["_meta"][HAS_UNREAD_CHATS], false, "{page}");
    assert!(!state.exists());

    let mut writer = Stdio::from_child(spawn_serve(&state, "http://127.0.0.1:1"));
    writer.request("initialize", init).await;
    let new_session = json!({"cwd":cwd,"mcpServers":[]});
    let old = writer.request("session/new", new_session.clone()).await;
    let newest = writer.request("session/new", new_session).await;
    let old = &old["result"]["sessionId"];
    let newest = &newest["result"]["sessionId"];
    let mark = json!({"cwd":cwd,"sessionId":old,"action":"markUnread"});
    let marked = catalog
        .request("_co.grida/session/read-state", mark.clone())
        .await;
    assert_eq!(marked["result"]["unread"], true, "{marked}");

    let first = catalog.request("session/list", params.clone()).await;
    assert_eq!(
        first["result"]["sessions"][0]["sessionId"], *newest,
        "{first}"
    );
    assert_eq!(first["result"]["_meta"][HAS_UNREAD_CHATS], true, "{first}");
    let mut next = params.clone();
    next["cursor"] = first["result"]["nextCursor"].clone();
    assert!(next["cursor"].is_string(), "{first}");
    let second = catalog.request("session/list", next).await;
    assert_eq!(
        second["result"]["sessions"][0]["sessionId"], *old,
        "{second}"
    );
    assert_eq!(
        second["result"]["_meta"][HAS_UNREAD_CHATS], true,
        "{second}"
    );

    let global = catalog.request("session/list", json!({})).await;
    assert!(
        global["result"]["_meta"].get(HAS_UNREAD_CHATS).is_none(),
        "{global}"
    );
    let elsewhere = catalog.request("session/list", json!({"cwd":other})).await;
    assert_eq!(
        elsewhere["result"]["_meta"][HAS_UNREAD_CHATS], false,
        "{elsewhere}"
    );

    let read = catalog
        .request(
            "_co.grida/session/read-state",
            json!({
                "cwd":cwd,"sessionId":old,"action":"acknowledge",
                "revision":marked["result"]["revision"],"replyId":marked["result"]["replyId"]
            }),
        )
        .await;
    assert_eq!(read["result"]["unread"], false, "{read}");
    let clear = catalog.request("session/list", params.clone()).await;
    assert_eq!(clear["result"]["_meta"][HAS_UNREAD_CHATS], false, "{clear}");

    let foreign = writer
        .request("session/new", json!({"cwd":other,"mcpServers":[]}))
        .await;
    let foreign = writer
        .request(
            "_co.grida/session/read-state",
            json!({"cwd":other,"sessionId":foreign["result"]["sessionId"],"action":"markUnread"}),
        )
        .await;
    assert_eq!(foreign["result"]["unread"], true, "{foreign}");
    let page = catalog.request("session/list", params.clone()).await;
    assert_eq!(page["result"]["_meta"][HAS_UNREAD_CHATS], false, "{page}");

    let marked = catalog.request("_co.grida/session/read-state", mark).await;
    assert_eq!(marked["result"]["unread"], true, "{marked}");
    let archived = writer
        .request(
            "_co.grida/session/organize",
            json!({"sessionId":old,"revision":0,"title":null,"archived":true}),
        )
        .await;
    assert_eq!(archived["result"]["archived"], true, "{archived}");
    let page = catalog.request("session/list", params).await;
    assert_eq!(page["result"]["_meta"][HAS_UNREAD_CHATS], false, "{page}");
    assert!(catalog.finish().await.status.success());
    assert!(writer.finish().await.status.success());
}

pub(super) async fn stdio_replay(
    client: &mut super::approvals::Stdio,
    method: &str,
    params: Value,
) -> (Value, Vec<Value>) {
    let id = client.send(method, params).await;
    let mut updates = Vec::new();
    loop {
        let frame = client.read_frame().await;
        if frame["id"] == id {
            return (frame, updates);
        }
        assert_eq!(frame["method"], "session/update", "{frame}");
        updates.push(frame["params"].clone());
    }
}

#[tokio::test]
async fn providerless_transcript_matches_attached_replay_and_respects_workspace_scope() {
    use super::approvals::Stdio;

    let directory = TempDir::new().unwrap();
    let root = directory.path().canonicalize().unwrap();
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
    let cwd = root.join("project");
    fs::create_dir(&cwd).unwrap();
    let state = root.join("state");
    let manifest = root.join("registry.json");
    registry(&manifest, &[(&cwd, &state)]);
    let mut endpoint = Endpoint::start(vec![Reply::Finished("Saved answer.")]).await;
    let mut writer = Stdio::from_child(spawn_serve(&state, &endpoint.url));

    let mut init = extension_initialize();
    for key in [
        TRANSCRIPT_WINDOW,
        "co.grida/session/transcript-outline",
        "co.grida/side-chat/open",
        "co.grida/side-chat/close",
        "co.grida/session/organize",
    ] {
        init["clientCapabilities"]["_meta"][key] = json!(1);
    }
    let initialized = writer.request("initialize", init).await;
    assert_eq!(
        initialized["result"]["agentCapabilities"]["_meta"][TRANSCRIPT_WINDOW], 1,
        "{initialized}"
    );
    let session = writer
        .request("session/new", json!({"cwd":cwd,"mcpServers":[]}))
        .await;
    let session = session["result"]["sessionId"].as_str().unwrap();
    let answered = writer
        .request(
            "session/prompt",
            json!({"sessionId":session,"prompt":[{"type":"text","text":"Saved prompt."}]}),
        )
        .await;
    assert_eq!(answered["result"]["stopReason"], "end_turn", "{answered}");
    let _ = endpoint.request().await;

    let (attached_outline, updates) = stdio_replay(
        &mut writer,
        "_co.grida/session/transcript-outline",
        json!({"sessionId":session}),
    )
    .await;
    assert!(updates.is_empty());
    assert_eq!(
        attached_outline["result"]["entries"][0]["prompt"],
        "Saved prompt."
    );
    let outline_params = json!({"cwd":cwd,"sessionId":session});
    let params = json!({"cwd":cwd,"sessionId":session,"requestId":"catalog-page"});
    let (attached, expected_updates) = stdio_replay(
        &mut writer,
        "session/load",
        json!({"cwd":cwd,"sessionId":session,"mcpServers":[],
            "_meta":{TRANSCRIPT_WINDOW:{"kind":"read","requestId":"catalog-page"}}}),
    )
    .await;
    let expected_page = &attached["result"]["_meta"][TRANSCRIPT_WINDOW];
    assert_eq!(expected_page["requestId"], "catalog-page", "{attached}");
    assert_eq!(expected_page["older"], Value::Null, "{attached}");
    assert!(expected_page.get("archived").is_none(), "{attached}");
    let mut expected_retained_page = expected_page.clone();
    expected_retained_page["archived"] = json!(false);
    assert!(
        expected_updates
            .iter()
            .any(|update| update["update"]["content"]["text"] == "Saved answer.")
    );

    let mut unnegotiated = stdio_catalog(&manifest);
    let init = json!({"protocolVersion":1});
    let initialized = unnegotiated.request("initialize", init).await;
    assert_eq!(
        initialized["result"]["agentCapabilities"]["_meta"][TRANSCRIPT], 1,
        "{initialized}"
    );
    let (denied, updates) = stdio_replay(&mut unnegotiated, READ_TRANSCRIPT, params.clone()).await;
    assert_eq!(denied["error"]["data"], "catalog_capability_unavailable");
    assert!(updates.is_empty());
    let denied = unnegotiated
        .request(READ_OUTLINE, outline_params.clone())
        .await;
    assert_eq!(denied["error"]["data"], "catalog_capability_unavailable");
    unnegotiated.close().await;

    let mut catalog = stdio_catalog(&manifest);
    let init = json!({"protocolVersion":1,"clientCapabilities":{"_meta":{TRANSCRIPT:1,OUTLINE:1}}});
    let initialized = catalog.request("initialize", init).await;
    assert_eq!(
        initialized["result"]["agentCapabilities"]["_meta"][OUTLINE],
        1
    );
    assert_eq!(
        initialized["result"]["agentCapabilities"]["_meta"][TRANSCRIPT], 1,
        "{initialized}"
    );
    let first = catalog.send(READ_TRANSCRIPT, params.clone()).await;
    let mut another = params.clone();
    another["requestId"] = json!("concurrent-page");
    let second = catalog.send(READ_TRANSCRIPT, another).await;
    let mut pending = BTreeMap::from([(first, "catalog-page"), (second, "concurrent-page")]);
    let mut answers = BTreeSet::new();
    while !pending.is_empty() {
        let frame = catalog.read_frame().await;
        if let Some(id) = frame["id"].as_u64() {
            let request = pending.remove(&id).expect("outstanding request");
            let mut expected = expected_retained_page.clone();
            expected["requestId"] = json!(request);
            assert_eq!(frame["result"]["_meta"][TRANSCRIPT_WINDOW], expected);
        } else {
            assert_eq!(frame["method"], "session/update", "{frame}");
            let update = &frame["params"]["update"];
            if update["content"]["text"] == "Saved answer." {
                let correlation = &frame["params"]["_meta"][TRANSCRIPT_WINDOW]["requestId"];
                answers.insert(correlation.as_str().unwrap().to_owned());
            }
        }
    }
    assert_eq!(
        answers,
        BTreeSet::from(["catalog-page".to_owned(), "concurrent-page".to_owned()])
    );

    let mut entry = writer
        .request(
            "_co.grida/session/catalog-entry",
            json!({"sessionId":session}),
        )
        .await;
    for archived in [true, false] {
        entry = writer
            .request(
                "_co.grida/session/organize",
                json!({
                    "sessionId":session,
                    "revision":entry["result"]["revision"],
                    "title":entry["result"]["title"],
                    "archived":archived,
                }),
            )
            .await;
        assert_eq!(entry["result"]["archived"], archived, "{entry}");
        let (page, updates) = stdio_replay(&mut catalog, READ_TRANSCRIPT, params.clone()).await;
        let mut expected = expected_retained_page.clone();
        expected["archived"] = json!(archived);
        assert_eq!(page["result"]["_meta"][TRANSCRIPT_WINDOW], expected);
        assert_eq!(updates, expected_updates);
    }

    let side = writer
        .request("_co.grida/side-chat/open", json!({"sessionId":session}))
        .await;
    let side = side["result"]["sideChatId"].as_str().unwrap();
    let denied = catalog
        .request(READ_OUTLINE, json!({"cwd":cwd,"sessionId":side}))
        .await;
    assert!(denied["error"].is_object(), "{denied}");
    let (denied, updates) = stdio_replay(
        &mut catalog,
        READ_TRANSCRIPT,
        json!({"cwd":cwd,"sessionId":side,"requestId":"side-page"}),
    )
    .await;
    assert!(denied["error"].is_object(), "{denied}");
    assert!(updates.is_empty());
    let (denied, updates) = stdio_replay(
        &mut catalog,
        READ_TRANSCRIPT,
        json!({"cwd":root.join("unregistered"),"sessionId":session,"requestId":"wrong-workspace"}),
    )
    .await;
    assert_eq!(denied["error"]["data"], "session_catalog_scope_mismatch");
    assert!(updates.is_empty());

    writer.close().await;
    let database = state.join("agent.sqlite");
    let before = fs::read(&database).unwrap();
    let (outline, updates) = stdio_replay(&mut catalog, READ_OUTLINE, outline_params.clone()).await;
    assert_eq!(outline["result"], attached_outline["result"]);
    assert!(updates.is_empty());
    let (page, updates) = stdio_replay(&mut catalog, READ_TRANSCRIPT, params.clone()).await;
    assert_eq!(
        page["result"]["_meta"][TRANSCRIPT_WINDOW],
        expected_retained_page,
    );
    assert_eq!(updates, expected_updates);
    assert_eq!(fs::read(&database).unwrap(), before);

    registry(&manifest, &[]);
    let denied = catalog.request(READ_OUTLINE, outline_params).await;
    assert_eq!(denied["error"]["data"], "session_catalog_scope_mismatch");
    let (denied, updates) = stdio_replay(&mut catalog, READ_TRANSCRIPT, params).await;
    assert_eq!(denied["error"]["data"], "session_catalog_scope_mismatch");
    assert!(updates.is_empty());
    catalog.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn stdio_catalog_snapshots_cover_setup_bursts_and_disconnected_changes() {
    use super::approvals::Stdio;
    let directory = TempDir::new().unwrap();
    let root = directory.path().canonicalize().unwrap();
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
    let cwd = root.join("project");
    fs::create_dir(&cwd).unwrap();
    let state = root.join("state");
    let manifest = root.join("registry.json");
    registry(&manifest, &[(&cwd, &state)]);
    let catalog = || stdio_catalog(&manifest);
    let mut init = extension_initialize();
    init["clientCapabilities"]["_meta"][WATCH] = json!(1);
    init["clientCapabilities"]["_meta"]["co.grida/session/organize"] = json!(1);
    let mut observer = catalog();
    observer.request("initialize", init.clone()).await;
    let ack = observer
        .send("_co.grida/catalog/subscribe", json!({}))
        .await;
    let mut writer = Stdio::from_child(spawn_serve(&state, "http://127.0.0.1:1"));
    writer.request("initialize", init.clone()).await;
    let mut sessions = Vec::new();
    for _ in 0..10 {
        let row = writer
            .request("session/new", json!({"cwd":cwd,"mcpServers":[]}))
            .await;
        sessions.push(row["result"]["sessionId"].clone());
    }
    assert_eq!(observer.read_reply().await["id"], ack);
    let page = observer.request("session/list", json!({})).await;
    assert_eq!(
        page["result"]["sessions"].as_array().unwrap().len(),
        sessions.len()
    );
    assert!(observer.finish().await.status.success());

    for (i, id) in sessions.iter().take(2).enumerate() {
        let old = writer
            .request("_co.grida/session/catalog-entry", json!({"sessionId":id}))
            .await;
        let params = json!({
            "sessionId": id, "revision": old["result"]["revision"],
            "title": "Reviewed", "archived": i == 0
        });
        let row = writer.request("_co.grida/session/organize", params).await;
        assert_eq!(row["result"]["archived"], i == 0, "{row}");
    }
    // The next client can read this store after its owning process has closed.
    assert!(writer.finish().await.status.success());
    let mut observer = catalog();
    observer.request("initialize", init).await;
    observer
        .request("_co.grida/catalog/subscribe", json!({}))
        .await;
    let page = observer.request("session/list", json!({})).await;
    let rows = page["result"]["sessions"].as_array().unwrap();
    assert_eq!(rows.len(), sessions.len() - 1);
    assert!(!rows.iter().any(|r| r["sessionId"] == sessions[0]));
    assert!(
        rows.iter()
            .any(|r| r["sessionId"] == sessions[1] && r["title"] == "Reviewed")
    );
    assert!(observer.finish().await.status.success());
}

#[tokio::test]
async fn catalog_subscription_continues_when_a_store_directory_is_replaced() {
    use super::approvals::Stdio;
    let directory = TempDir::new().unwrap();
    let root = directory.path().canonicalize().unwrap();
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
    let cwd = root.join("workspace");
    let state = root.join("stores/state");
    fs::create_dir(&cwd).unwrap();
    fs::create_dir_all(&state).unwrap();
    fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();
    let manifest = root.join("registry.json");
    registry(&manifest, &[(&cwd, &state)]);
    let mut init = extension_initialize();
    init["clientCapabilities"]["_meta"][WATCH] = json!(1);
    let mut observer = stdio_catalog(&manifest);
    observer.request("initialize", init.clone()).await;
    assert!(
        observer
            .request("_co.grida/catalog/subscribe", json!({}))
            .await["result"]
            .is_object()
    );

    // Replace the inode before the observer consumes the removal. The registry
    // and its containing directory remain unchanged.
    fs::remove_dir(&state).unwrap();
    fs::create_dir(&state).unwrap();
    fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(observer.read_frame().await["method"], CHANGED);
    assert_eq!(
        observer.request("session/list", json!({})).await["result"]["sessions"],
        json!([])
    );

    let mut writer = Stdio::from_child(spawn_serve(&state, "http://127.0.0.1:1"));
    writer.request("initialize", init).await;
    for _ in 0..2 {
        let row = writer
            .request("session/new", json!({"cwd":cwd,"mcpServers":[]}))
            .await;
        let session = row["result"]["sessionId"].as_str().unwrap();
        timeout(WAIT, async {
            loop {
                assert_eq!(observer.read_frame().await["method"], CHANGED);
                let page = observer.request("session/list", json!({})).await;
                if page["result"]["sessions"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|item| item["sessionId"] == session)
                {
                    break;
                }
            }
        })
        .await
        .unwrap();
    }
    assert!(writer.finish().await.status.success());
    assert!(observer.finish().await.status.success());
}
