//! GRIDA-SEC-004 coverage for retained history access and authority.

use super::lifecycle::{
    prompt_request, queue_basis, queue_ids, session_snapshot, task_basis, terminate_shared_server,
    wait_for_partial_prompt, wait_for_snapshot,
};
use super::*;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::Message;

const TRANSCRIPT_WINDOW: &str = "co.grida/session/transcript-window";
const OUTLINE: &str = "co.grida/session/transcript-outline";
const READ_OUTLINE: &str = "_co.grida/session/transcript-outline";

async fn client(url: &str, history: bool) -> SharedSocket {
    let mut socket = connect_shared(url, Some(SERVER_TOKEN), None, None)
        .await
        .unwrap();
    let mut capabilities = extension_initialize();
    let meta = capabilities["clientCapabilities"]["_meta"]
        .as_object_mut()
        .unwrap();
    if history {
        meta.insert("co.grida/session/revision-target".into(), 1.into());
    } else {
        for suffix in ["history", "fork", "revise"] {
            meta.remove(&format!("co.grida/session/{suffix}"));
        }
    }
    let response = ws_rpc(&mut socket, 1, "initialize", capabilities).await;
    for suffix in ["history", "fork", "revise", "revision-target"] {
        assert_eq!(
            response["result"]["agentCapabilities"]["_meta"][format!("co.grida/session/{suffix}")],
            1
        );
    }
    socket
}

async fn create(socket: &mut SharedSocket, cwd: &Path) -> String {
    let response = ws_rpc(socket, 2, "session/new", json!({"cwd":cwd,"mcpServers":[]})).await;
    response["result"]["sessionId"].as_str().unwrap().into()
}

pub(super) async fn page(socket: &mut SharedSocket, session: &str, view: Option<Value>) -> Value {
    let response = ws_rpc(
        socket,
        200,
        "_co.grida/session/history",
        json!({"sessionId":session,"view":view}),
    )
    .await;
    response
        .get("result")
        .unwrap_or_else(|| panic!("{response}"))
        .clone()
}

async fn revision_target(
    socket: &mut SharedSocket,
    session: &str,
    page: &Value,
    message: usize,
) -> Value {
    ws_rpc(
        socket,
        201,
        "_co.grida/session/revision-target",
        json!({
            "sessionId":session,
            "expectedSessionRevision":page["sessionRevision"],
            "messageId":page["messages"][message]["anchor"]["message"],
        }),
    )
    .await
}

fn previews(page: &Value) -> Vec<&str> {
    page["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["preview"].as_str().unwrap())
        .collect()
}

pub(super) async fn load_transcript(
    socket: &mut SharedSocket,
    session: &str,
    cwd: &Path,
) -> Vec<String> {
    timeout(WAIT, async {
        let id = 500;
        let request = json!({"jsonrpc":"2.0","id":id,"method":"session/load",
            "params":{"sessionId":session,"cwd":cwd,"mcpServers":[]}});
        socket
            .send(Message::Text(request.to_string().into()))
            .await
            .unwrap();
        let mut messages = Vec::new();
        loop {
            let frame = socket.next().await.unwrap().unwrap();
            let Message::Text(line) = frame else { continue };
            let value: Value = serde_json::from_str(line.as_str()).unwrap();
            if value["id"] == id {
                assert!(value.get("result").is_some(), "{value}");
                return messages;
            }
            if value["method"] == "session/update"
                && value["params"]["sessionId"] == session
                && let Some(text) = value["params"]["update"]["content"]["text"].as_str()
            {
                messages.push(text.to_owned());
            }
        }
    })
    .await
    .unwrap()
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn transcript_windows_require_opt_in_and_keep_standard_replay() {
    use super::approvals::{Fixture, Stdio as PrivateStdio};

    const CAPABILITY: &str = "co.grida/session/transcript-window";
    let temporary = TempDir::new().unwrap();
    let fixture = Fixture::new(false);
    std::fs::write(fixture.primary.join("note.txt"), "fixture note").unwrap();
    let mut endpoint = Endpoint::start(vec![
        Reply::Tool("read_file", r#"{"path":"note.txt"}"#),
        Reply::Finished("Settled answer"),
    ])
    .await;
    let serve = |endpoint: &str| {
        fixture
            .process(endpoint, "serve")
            .arg("--stdio")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap()
    };
    let workspace = fixture.primary.clone();
    let mut plain = PrivateStdio::from_child(serve(&endpoint.url));
    let ready = plain.request("initialize", extension_initialize()).await;
    assert_eq!(ready["result"]["agentCapabilities"]["_meta"][CAPABILITY], 1);
    let created = plain
        .request("session/new", json!({"cwd":workspace,"mcpServers":[]}))
        .await;
    let session = &created["result"]["sessionId"];
    let prompt = plain
        .request(
            "_co.grida/session/submit",
            json!({"sessionId":session,"inputId":"saved-question","prompt":[{"type":"text","text":"Saved question"}]}),
        )
        .await;
    assert_eq!(prompt["result"]["inputId"], "saved-question", "{prompt}");
    endpoint.request().await;
    endpoint.request().await;
    timeout(WAIT, async {
        loop {
            let observed = plain
                .request("_co.grida/session/snapshot", json!({"sessionId":session}))
                .await;
            if observed["result"]["latest"]["status"] == "succeeded" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    let mut load = json!({"sessionId":session,"cwd":workspace,"mcpServers":[]});
    let attach = json!({CAPABILITY:{"kind":"attach"}});
    let read = json!({CAPABILITY:{"kind":"read","requestId":"page-1"}});
    load["_meta"] = attach.clone();
    let denied = plain.request("session/load", load.clone()).await;
    assert_eq!(
        denied["error"]["data"],
        "transcript_window_capability_required"
    );
    let denied = plain
        .request(READ_OUTLINE, json!({"sessionId":session}))
        .await;
    assert_eq!(denied["error"]["code"], -32601);
    plain.close().await;

    let mut observer = PrivateStdio::from_child(serve(&endpoint.url));
    let mut capabilities = extension_initialize();
    capabilities["clientCapabilities"]["_meta"][CAPABILITY] = 1.into();
    capabilities["clientCapabilities"]["_meta"][OUTLINE] = 1.into();
    let ready = observer.request("initialize", capabilities).await;
    assert_eq!(ready["result"]["agentCapabilities"]["_meta"][CAPABILITY], 1);
    assert_eq!(ready["result"]["agentCapabilities"]["_meta"][OUTLINE], 1);
    let denied = observer
        .request(READ_OUTLINE, json!({"sessionId":session}))
        .await;
    assert_eq!(denied["error"]["data"], "session_setup_required");
    load["_meta"] = read.clone();
    let denied = observer.request("session/load", load.clone()).await;
    assert_eq!(denied["error"]["data"], "session_setup_required");
    load["_meta"] = attach;
    let mut wrong = load.clone();
    wrong["cwd"] = json!(temporary.path());
    let denied = observer.request("session/load", wrong).await;
    assert_eq!(denied["error"]["data"], "session_workspace_mismatch");
    let id = observer.send("session/load", load.clone()).await;
    loop {
        let frame = observer.read_frame().await;
        if frame["id"] == id {
            assert!(frame.get("result").is_some(), "{frame}");
            break;
        }
        assert_ne!(
            frame["params"]["update"]["sessionUpdate"],
            "user_message_chunk"
        );
        assert_ne!(
            frame["params"]["update"]["sessionUpdate"],
            "agent_message_chunk"
        );
    }

    for correlated in [true, false] {
        if correlated {
            load["_meta"] = read.clone();
        } else {
            load.as_object_mut().unwrap().remove("_meta");
        }
        let id = observer.send("session/load", load.clone()).await;
        let mut messages = Vec::new();
        let mut activity = Vec::new();
        let mut turn = None;
        loop {
            let frame = observer.read_frame().await;
            if frame["id"] == id {
                assert!(frame.get("result").is_some(), "{frame}");
                if correlated {
                    let receipt = &frame["result"]["_meta"][CAPABILITY];
                    assert_eq!(receipt["requestId"], "page-1", "{frame}");
                    assert!(receipt["view"].is_u64());
                    assert_eq!(receipt.get("older"), Some(&Value::Null));
                    // The window names each contributing turn with its
                    // outcome and recorded wall-clock interval.
                    let turns = receipt["turns"].as_array().unwrap();
                    assert_eq!(turns.len(), 1, "{receipt}");
                    assert_eq!(Some(&turns[0]["turnId"]), turn.as_ref());
                    assert_eq!(turns[0]["status"], "succeeded");
                    let started = turns[0]["startedAtMs"].as_u64().unwrap();
                    assert!(started <= turns[0]["settledAtMs"].as_u64().unwrap());
                    assert!(turns[0].get("goalStart").is_none(), "{receipt}");
                }
                break;
            }
            let params = &frame["params"];
            let meta = &params["_meta"][CAPABILITY];
            if params["update"]["sessionUpdate"] == "tool_call" {
                assert!(correlated, "standard replay stays text-only: {frame}");
                assert!(meta.get("inputId").is_none(), "{frame}");
                assert_eq!(params["update"]["title"], "read_file");
                assert_eq!(params["update"]["kind"], "read");
                assert_eq!(params["update"]["status"], "completed");
                assert_eq!(meta["outcome"], "succeeded");
                assert_eq!(meta["activity"], "read");
                assert_eq!(Some(&meta["turnId"]), turn.as_ref());
                // The call carries its arguments and result for its card.
                assert_eq!(params["update"]["rawInput"]["path"], "note.txt", "{frame}");
                assert!(
                    params["update"]["rawOutput"]["text"]
                        .as_str()
                        .is_some_and(|text| text.contains("fixture note")),
                    "{frame}"
                );
                activity.push(meta["messageId"].clone());
            }
            if let Some(text) = params["update"]["content"]["text"].as_str() {
                assert_eq!(frame["method"], "session/update");
                assert_eq!(params["sessionId"], *session);
                assert_eq!(meta["requestId"].as_str(), correlated.then_some("page-1"),);
                assert_eq!(
                    meta.get("inputId"),
                    (correlated && text == "Saved question").then_some(&json!("saved-question")),
                    "{frame}"
                );
                if correlated {
                    assert!(meta["turnId"].is_string(), "{frame}");
                    turn.get_or_insert_with(|| meta["turnId"].clone());
                    assert_eq!(Some(&meta["turnId"]), turn.as_ref());
                    let expected = (text == "Settled answer").then_some("answer");
                    assert_eq!(
                        meta["phase"].as_str(),
                        expected.or((params["update"]["sessionUpdate"] == "agent_message_chunk")
                            .then_some("progress"))
                    );
                }
                messages.push(text.to_owned());
            }
        }
        assert_eq!(messages, ["Saved question", "Settled answer"]);
        assert_eq!(activity.len(), usize::from(correlated));
    }
    assert!(endpoint.requests.try_recv().is_err());
    observer.close().await;
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn transcript_marks_only_the_exact_input_that_captured_svg_text() {
    check_editor_context_transcript(true).await;
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn a_missing_catalog_keeps_its_context_identity_and_exact_transcript_marker() {
    check_editor_context_transcript(false).await;
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
async fn check_editor_context_transcript(legacy: bool) {
    use super::approvals::Stdio as PrivateStdio;
    use base64::{Engine as _, engine::general_purpose::STANDARD};

    const WINDOW: &str = "co.grida/session/transcript-window";
    const SVG_TEXT: &str = "co.grida/session/editor-svg-text";
    const DESKTOP_TOOLS: &str = "co.grida/session/desktop-tools";
    const TOOL_CONTEXT: &str = "co.grida/session/editor-tool-context";
    const ENDPOINT: &str = "6f9619ff-8b86-4011-b42d-00c04fc964ff";
    const TARGET: &str = "5f9619ff-8b86-4011-b42d-00c04fc964ff";
    const PROMPT: &str = "Inspect the selected material.";

    async fn replay(
        client: &mut PrivateStdio,
        workspace: &Path,
        session: &Value,
        marker: &str,
    ) -> Vec<bool> {
        let id = client
            .send(
                "session/load",
                json!({"sessionId": session, "cwd": workspace, "mcpServers": [],
                    "_meta":{WINDOW:{"kind":"read","requestId":"selection-page"}}}),
            )
            .await;
        let mut selections = Vec::new();
        loop {
            let frame = client.read_frame().await;
            if frame["id"] == id {
                assert!(frame["result"].is_object(), "{frame}");
                return selections;
            }
            assert!(!frame.to_string().contains(ENDPOINT));
            assert!(!frame.to_string().contains(TARGET));
            let params = &frame["params"];
            let update = &params["update"];
            let attribution = &params["_meta"][WINDOW];
            if update["sessionUpdate"] == "user_message_chunk" {
                assert_eq!(update["content"], json!({"type":"text","text":PROMPT}));
                assert_eq!(attribution["requestId"], "selection-page");
                let selected = attribution.get(marker);
                assert!(selected.is_none() || selected == Some(&json!(true)));
                assert!(attribution["turnId"].is_string(), "{frame}");
                selections.push(selected.is_some());
            } else {
                assert!(attribution.get(marker).is_none(), "{frame}");
            }
        }
    }

    let temporary = TempDir::new().unwrap();
    let root = temporary.path().canonicalize().unwrap();
    let workspace = root.join("project");
    std::fs::create_dir(&workspace).unwrap();
    let launch = || {
        PrivateStdio::from_child(
            executable()
                .args(["serve", "--stdio", "--supervised-provider", "--state-dir"])
                .arg(root.join("state"))
                .args(["--endpoint", "http://127.0.0.1:1/v1", "--model", "fixture"])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        )
    };
    let (capability, input_field, marker) = if legacy {
        (SVG_TEXT, "editorSvgTargetId", "svgTextSelection")
    } else {
        (TOOL_CONTEXT, "editorToolContextId", "editorToolContext")
    };
    let offer = |editor| {
        let mut capabilities = extension_initialize();
        let meta = capabilities["clientCapabilities"]["_meta"]
            .as_object_mut()
            .unwrap();
        for name in ["co.grida/provider/egress", WINDOW] {
            meta.insert(name.into(), 1.into());
        }
        if editor {
            for name in ["co.grida/session/editor-surfaces", capability] {
                meta.insert(name.into(), 1.into());
            }
            if !legacy {
                meta.insert(DESKTOP_TOOLS.into(), 1.into());
                meta.insert("co.grida/session/browser-tools".into(), 1.into());
            }
        }
        capabilities
    };
    let mut client = launch();
    let ready = client.request("initialize", offer(true)).await;
    assert_eq!(
        ready["result"]["agentCapabilities"]["_meta"][capability], 1,
        "{ready}"
    );
    let created = client
        .request("session/new", json!({"cwd": workspace,"mcpServers":[]}))
        .await;
    let session = &created["result"]["sessionId"];
    let submission = client
        .send(
            "_co.grida/session/submit",
            json!({"sessionId":session,
        "inputId":"plain-input","prompt":[{"type":"text","text":PROMPT}]}),
        )
        .await;

    let mut open = None;
    let mut accepted = false;
    while open.is_none() || !accepted {
        let frame = client.read_frame().await;
        if frame["id"] == submission {
            assert_eq!(frame["result"]["disposition"], "claimed", "{frame}");
            accepted = true;
        }
        if frame["method"] == "_co.grida/provider/exchange" && frame["params"]["action"] == "open" {
            open = Some(frame);
        }
    }

    let selection = json!({"sessionId":session,
        "inputId":"svg-input","prompt":[{"type":"text","text":PROMPT}],
        "operatingRegime":"act","editorEndpointId":ENDPOINT,input_field:TARGET});
    let id = client
        .send("_co.grida/session/enqueue", selection.clone())
        .await;
    let queued = loop {
        let frame = client.read_frame().await;
        if frame["id"] == id {
            break frame;
        }
        if frame["method"] == "_co.grida/editor/desktop-tools" {
            assert!(!legacy, "{frame}");
            let params = &frame["params"];
            assert_eq!(params["scope"], json!({"contextId":TARGET}));
            assert_eq!(params["message"]["method"], "tools/list");
            client
                .respond(
                    &frame["id"],
                    json!({"sessionId":session,"endpointId":ENDPOINT,
                "message":{"jsonrpc":"2.0","id":params["message"]["id"],"error":{
                    "code":-32001,"message":"editor_surface_endpoint_unavailable"}}}),
                )
                .await;
        }
    };
    assert_eq!(queued["result"]["disposition"], "queued", "{queued}");
    if !legacy {
        let retried = client
            .request("_co.grida/session/enqueue", selection.clone())
            .await;
        assert_eq!(retried["result"], queued["result"]);
        let mut changed = selection.clone();
        changed[input_field] = "34fc5a36-da85-4542-a75c-e882530da09b".into();
        changed["editorBrowserTools"] = true.into();
        let conflict = client
            .request("_co.grida/session/enqueue", changed.clone())
            .await;
        assert_eq!(
            conflict["error"]["data"],
            "submission_editor_tool_context_changed"
        );
        changed.as_object_mut().unwrap().remove(input_field);
        let omitted = client.request("_co.grida/session/enqueue", changed).await;
        assert_eq!(
            omitted["error"]["data"],
            "submission_editor_tool_context_changed"
        );

        let mut plan = selection.clone();
        plan["inputId"] = "plan-input".into();
        plan["operatingRegime"] = "plan".into();
        let forbidden = client.request("_co.grida/session/enqueue", plan).await;
        assert_eq!(
            forbidden["error"]["data"],
            "editor_surface_requires_workspace_act_text"
        );
    }
    assert_eq!(
        replay(&mut client, &workspace, session, marker).await,
        [false]
    );

    let mut frame = open.unwrap();
    for has_selection in [false, true] {
        assert_eq!(frame["method"], "_co.grida/provider/exchange");
        assert_eq!(frame["params"]["action"], "open");
        let body = STANDARD
            .decode(frame["params"]["initial"].as_str().unwrap())
            .unwrap();
        let body = std::str::from_utf8(&body).unwrap();
        assert_eq!(
            body.contains("svg_read_selected_text"),
            has_selection && legacy
        );
        assert!(!body.contains(TARGET));
        assert!(!body.contains(marker));
        if has_selection {
            assert_eq!(
                replay(&mut client, &workspace, session, marker).await,
                [false, true]
            );
        }
        client
            .respond(&frame["id"], json!({"status":"accepted"}))
            .await;
        let mut chunk = Some(STANDARD.encode(fixture_body(
            Reply::Finished("Observed the request."),
            ProviderProtocol::OpenAiCompatible,
        )));
        loop {
            frame = client.read_frame().await;
            if has_selection && frame["method"] == "_co.grida/provider/cancel" {
                break;
            }
            if frame["method"] != "_co.grida/provider/exchange" {
                continue;
            }
            let result = match frame["params"]["action"].as_str() {
                Some("open") if !has_selection => break,
                Some("dispatch") => json!({"status":"ready","httpStatus":200}),
                Some("read") => match chunk.take() {
                    Some(data) => json!({"status":"chunk","data":data}),
                    None => json!({"status":"end"}),
                },
                _ => panic!("unexpected provider exchange: {frame}"),
            };
            client.respond(&frame["id"], result).await;
        }
    }
    timeout(WAIT, async {
        loop {
            let snapshot = client
                .request("_co.grida/session/snapshot", json!({"sessionId":session}))
                .await;
            if snapshot["result"]["current"].is_null()
                && snapshot["result"]["latest"]["status"] == "succeeded"
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    client.close().await;

    for negotiate in [false, true] {
        if legacy && negotiate {
            continue;
        }
        let mut reopened = launch();
        let ready = reopened.request("initialize", offer(negotiate)).await;
        assert!(ready["result"].is_object(), "{ready}");
        let attached = reopened
            .request(
                "session/load",
                json!({"sessionId":session,
            "cwd":workspace,"mcpServers":[],"_meta":{WINDOW:{"kind":"attach"}}}),
            )
            .await;
        assert!(attached["result"].is_object(), "{attached}");
        if negotiate {
            let mut retry = selection.clone();
            retry["editorEndpointId"] = "af787f84-9ccf-4744-90ee-13231e26ff1b".into();
            retry["editorBrowserTools"] = true.into();
            let recovered = reopened.request("_co.grida/session/enqueue", retry).await;
            assert_eq!(recovered["result"]["inputId"], "svg-input", "{recovered}");
            assert!(queued["result"]["inputPosition"].is_number());
            assert_eq!(
                recovered["result"]["inputPosition"], queued["result"]["inputPosition"],
                "{recovered}"
            );
        }
        assert_eq!(
            replay(&mut reopened, &workspace, session, marker).await,
            [false, legacy || negotiate]
        );
        reopened.close().await;
    }
}

async fn after_owner_release(
    socket: &mut SharedSocket,
    id: u64,
    method: &str,
    params: Value,
    busy: &str,
) -> Value {
    timeout(WAIT, async {
        loop {
            let response = ws_rpc(socket, id, method, params.clone()).await;
            if response["error"]["data"] != busy {
                return response;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn a_fork_captures_committed_live_history_without_starting_or_stopping_work() {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint = Endpoint::start(vec![
        Reply::Hold("Before pause."),
        Reply::Finished("Independent result."),
    ])
    .await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url, true).await;
    let source = create(&mut socket, workspace.path()).await;
    let mut plain = client(&url, false).await;
    load_transcript(&mut plain, &source, workspace.path()).await;
    let unsupported = ws_rpc(
        &mut plain,
        4,
        "_co.grida/session/history",
        json!({"sessionId":source}),
    )
    .await;
    assert_eq!(unsupported["error"]["code"], -32601);
    drop(plain);

    wait_for_partial_prompt(&mut socket, &source).await;
    endpoint.request().await;
    let before = page(&mut socket, &source, None).await;
    assert_eq!(previews(&before), ["Initial request"]);
    assert_eq!(before["latestAnchor"], before["messages"][0]["anchor"]);
    let fork = json!({
        "sessionId":source,"requestId":"fork-live","expectedHistory":before["basis"],
        "anchor":before["latestAnchor"],
    });
    let created = ws_rpc(&mut socket, 4, "_co.grida/session/fork", fork.clone()).await;
    let destination = created["result"]["sessionId"]
        .as_str()
        .unwrap_or_else(|| panic!("{created}"))
        .to_owned();
    assert_ne!(destination, source);
    assert_eq!(
        session_snapshot(&mut socket, &source).await["current"]["disposition"],
        "running"
    );
    let unattached = ws_rpc(
        &mut socket,
        5,
        "_co.grida/session/history",
        json!({"sessionId":destination}),
    )
    .await;
    assert_eq!(unattached["error"]["data"], "session_setup_required");
    let wrong_workspace = ws_rpc(
        &mut socket,
        6,
        "session/load",
        json!({"sessionId":destination,"cwd":temporary.path(),"mcpServers":[]}),
    )
    .await;
    assert_eq!(
        wrong_workspace["error"]["data"],
        "session_workspace_mismatch"
    );
    assert_eq!(
        load_transcript(&mut socket, &destination, workspace.path()).await,
        ["Initial request"]
    );
    let child = page(&mut socket, &destination, None).await;
    assert_eq!(previews(&child), ["Initial request"]);
    assert_eq!(child["messages"][0]["anchor"]["kind"], "inherited");
    assert_eq!(child["seed"]["source"]["session"], source);
    let snapshot = session_snapshot(&mut socket, &destination).await;
    assert!(snapshot["current"].is_null() && snapshot["latest"].is_null());
    assert_eq!(snapshot["queuedInputs"], 0);
    assert!(endpoint.requests.try_recv().is_err());

    let current = session_snapshot(&mut socket, &source).await;
    let steered = ws_rpc(
        &mut socket,
        7,
        "_co.grida/session/steer",
        json!({
            "task":task_basis(&current,&source,"correct-running"),
            "expectedHistoryPosition":current["current"]["historyPosition"],
            "prompt":[{"type":"text","text":"Correction after partial answer"}],
        }),
    )
    .await;
    assert!(steered.get("result").is_some(), "{steered}");
    let old_page = ws_rpc(
        &mut socket,
        8,
        "_co.grida/session/history",
        json!({
            "sessionId":source,"offset":1,"expectedHistory":before["basis"],
        }),
    )
    .await;
    assert_eq!(old_page["error"]["data"], "history_basis_changed");
    let mut stale = fork.clone();
    stale["requestId"] = "new-id-stale-basis".into();
    let denied = ws_rpc(&mut socket, 9, "_co.grida/session/fork", stale).await;
    assert_eq!(denied["error"]["data"], "history_basis_changed");

    let current = session_snapshot(&mut socket, &source).await;
    let stopped = ws_rpc(
        &mut socket,
        10,
        "_co.grida/session/stop",
        task_basis(&current, &source, "stop-source"),
    )
    .await;
    assert!(stopped.get("result").is_some(), "{stopped}");
    wait_for_snapshot(&mut socket, &source, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    let mut observer = client(&url, true).await;
    let transcript = load_transcript(&mut observer, &source, workspace.path()).await;
    drop(observer);
    let source_page = page(&mut socket, &source, None).await;
    assert_eq!(transcript, previews(&source_page));
    assert_eq!(
        transcript,
        [
            "Initial request",
            "Before pause.",
            "Correction after partial answer"
        ]
    );
    let steer_anchor = &source_page["messages"][2]["anchor"];
    assert_eq!(
        steer_anchor["turn"],
        source_page["messages"][0]["anchor"]["turn"]
    );
    let denied_target = revision_target(&mut socket, &source, &source_page, 2).await;
    assert_eq!(
        denied_target["error"]["data"], "history_revision_target_unavailable",
        "{denied_target}"
    );
    let denied_send = ws_rpc(
        &mut socket,
        11,
        "_co.grida/session/revise",
        json!({
            "sessionId":source,"requestId":"edit-steer","replacementInputId":"revised-steer",
            "expectedSessionRevision":source_page["sessionRevision"],
            "expectedHistory":source_page["basis"],"anchor":steer_anchor,
            "prompt":[{"type":"text","text":"Replace the correction."}]
        }),
    )
    .await;
    assert_eq!(
        denied_send["error"]["data"], "history_revision_target_unavailable",
        "{denied_send}"
    );
    assert_eq!(page(&mut socket, &source, None).await, source_page);
    assert!(endpoint.requests.try_recv().is_err());
    let destination_page = page(&mut socket, &destination, None).await;
    assert_eq!(previews(&destination_page), ["Initial request"]);
    let inherited = revision_target(&mut socket, &destination, &destination_page, 0).await;
    assert_eq!(
        inherited["error"]["data"],
        "history_revision_target_unavailable"
    );

    drop(socket);
    terminate_shared_server(host).await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url, true).await;
    load_transcript(&mut socket, &source, workspace.path()).await;
    let retried = ws_rpc(&mut socket, 11, "_co.grida/session/fork", fork).await;
    assert_eq!(retried["result"], created["result"]);
    load_transcript(&mut socket, &destination, workspace.path()).await;
    let started = ws_rpc(
        &mut socket,
        12,
        "_co.grida/session/submit",
        prompt_request(&destination, "child-input", "Continue in fork"),
    )
    .await;
    assert!(started.get("result").is_some(), "{started}");
    let request = endpoint.request().await;
    let conversation = request["messages"].as_array().unwrap();
    assert_eq!(
        conversation[conversation.len() - 2]["content"],
        "Initial request"
    );
    assert_eq!(conversation.last().unwrap()["content"], "Continue in fork");
    assert!(
        !request
            .to_string()
            .contains("Correction after partial answer")
    );
    wait_for_snapshot(&mut socket, &destination, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

#[tokio::test]
async fn an_earlier_revision_retains_original_view_and_captures_fresh_permissions() {
    use agent_kit_core::{ChangeId, SessionId};
    use agent_kit_sessions::{SessionStore, Submission};

    let fixture = super::approvals::Fixture::new(false);
    let state = fixture.state.clone();
    let workspace = fixture.primary.clone();
    std::fs::write(workspace.join("note.txt"), "Fixture note content").unwrap();
    let (release, held) = tokio::sync::oneshot::channel();
    let mut endpoint = Endpoint::start(vec![
        Reply::Tool("read_file", r#"{"path":"note.txt"}"#),
        Reply::Finished("First answer"),
        Reply::Finished("Second answer"),
        Reply::Finished("Third answer"),
        Reply::Release("Replacement answer", held),
        Reply::Finished("Explicitly resumed queued work."),
    ])
    .await;
    let (host, url) = shared_server_with_profile(
        &state,
        &endpoint.url,
        TEST_CREDENTIAL,
        Some(&fixture.profile),
    )
    .await;
    let mut socket = client(&url, true).await;
    let session = create(&mut socket, &workspace).await;
    let original = "Second input with the complete original wording. ".repeat(16);
    let mut original_exchange = None;
    for (id, text) in [
        (3, "First input"),
        (4, original.as_str()),
        (5, "Third input"),
    ] {
        if id < 5 {
            let request = prompt_request(&session, if id == 3 { "first" } else { "second" }, text);
            let started = after_owner_release(
                &mut socket,
                id,
                "_co.grida/session/submit",
                request,
                "session_prompt_in_progress",
            )
            .await;
            assert!(started.get("result").is_some(), "{started}");
            endpoint.request().await;
            if id == 3 {
                let with_result = endpoint.request().await;
                assert!(with_result.to_string().contains("Fixture note content"));
                let messages = with_result["messages"].as_array().unwrap();
                let call = messages
                    .iter()
                    .find(|message| message["tool_calls"].is_array())
                    .unwrap();
                let result = messages
                    .iter()
                    .find(|message| message["role"] == "tool")
                    .unwrap();
                assert_eq!(call["tool_calls"][0]["function"]["name"], "read_file");
                assert_eq!(result["role"], "tool");
                assert_eq!(result["tool_call_id"], call["tool_calls"][0]["id"]);
                original_exchange = Some([call.clone(), result.clone()]);
            }
            wait_for_snapshot(&mut socket, &session, |snapshot| {
                snapshot["current"].is_null()
            })
            .await;
        } else {
            let response = after_owner_release(
                &mut socket,
                id,
                "session/prompt",
                json!({
                    "sessionId":session,"prompt":[
                        {"type":"text","text":text},
                        {"type":"resource_link","uri":"fixture://linked-context","name":"Fixture reference"}
                    ],
                }),
                "session_prompt_in_progress",
            )
            .await;
            assert!(response.get("result").is_some(), "{response}");
            endpoint.request().await;
        }
    }
    let old = page(&mut socket, &session, None).await;
    let old_previews = previews(&old);
    assert_eq!(
        &old_previews[..4],
        [
            "First input",
            "First answer",
            &original[..256],
            "Second answer",
        ]
    );
    assert!(old_previews[4].starts_with("Third input"));
    assert!(old_previews[4].contains("fixture://linked-context"));
    assert_eq!(old_previews[5], "Third answer");
    let mut catalog = super::catalog::catalog_client(&url).await;
    let query = json!({"cwd":workspace});
    let list = ws_rpc(&mut catalog, 2, "session/list", query.clone()).await;
    let previous = &list["result"]["sessions"][0]["_meta"]["co.grida/readState"];
    assert_eq!(previous["replyId"], old["messages"][5]["anchor"]["message"]);
    assert_eq!(previous["unread"], true);
    let target = revision_target(&mut socket, &session, &old, 2).await;
    assert_eq!(target["result"]["text"], original);
    assert_eq!(target["result"]["sessionRevision"], old["sessionRevision"]);
    assert_eq!(target["result"]["basis"], old["basis"]);
    assert_eq!(target["result"]["anchor"], old["messages"][2]["anchor"]);
    assert_eq!(target["result"]["subsequentMessages"], 3);
    for ineligible in [1, 4] {
        let denied = revision_target(&mut socket, &session, &old, ineligible).await;
        assert_eq!(
            denied["error"]["data"],
            "history_revision_target_unavailable"
        );
    }
    let mut unattached = client(&url, true).await;
    let denied = revision_target(&mut unattached, &session, &old, 2).await;
    assert_eq!(denied["error"]["data"], "session_setup_required");
    drop(unattached);
    let revision = json!({
        "sessionId":session,"requestId":"edit-second","expectedSessionRevision":target["result"]["sessionRevision"],
        "expectedHistory":target["result"]["basis"],"anchor":target["result"]["anchor"],
        "replacementInputId":"replacement","prompt":[{"type":"text","text":"Revised second input"}],
    });
    let changed = ws_rpc(&mut socket, 6, "_co.grida/session/revise", revision.clone()).await;
    assert_eq!(changed["result"]["sessionId"], session, "{changed}");
    assert_eq!(changed["result"]["inputId"], "replacement");
    let next = endpoint.request().await;
    let list = ws_rpc(&mut catalog, 3, "session/list", query).await;
    let revised = &list["result"]["sessions"][0]["_meta"]["co.grida/readState"];
    assert_eq!(revised["replyId"], Value::Null);
    assert_eq!(revised["unread"], false);
    assert!(revised["revision"].as_u64().unwrap() > previous["revision"].as_u64().unwrap());
    drop(catalog);
    release.send(()).unwrap();
    let conversation = next["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|message| message["role"] != "system")
        .cloned()
        .collect::<Vec<_>>();
    assert_eq!(conversation.len(), 5, "{conversation:?}");
    assert_eq!(conversation[0]["content"], "First input");
    assert_eq!(&conversation[1..3], &original_exchange.unwrap());
    assert_eq!(conversation[3]["content"], "First answer");
    assert_eq!(conversation[4]["content"], "Revised second input");
    wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    let current = page(&mut socket, &session, None).await;
    let stale = revision_target(&mut socket, &session, &old, 2).await;
    assert_eq!(stale["error"]["data"], "stale_session_revision");
    let inherited = revision_target(&mut socket, &session, &current, 0).await;
    assert_eq!(inherited["result"]["text"], "First input", "{inherited}");
    assert_eq!(inherited["result"]["anchor"], old["messages"][0]["anchor"]);
    assert_eq!(
        current["messages"].as_array().unwrap()[..2],
        old["messages"].as_array().unwrap()[..2]
    );
    assert_eq!(
        previews(&current),
        [
            "First input",
            "First answer",
            "Revised second input",
            "Replacement answer"
        ]
    );
    let historical = page(&mut socket, &session, Some(old["basis"]["view"].clone())).await;
    assert_eq!(previews(&historical), previews(&old));
    assert_eq!(historical["basis"], old["basis"]);
    let original = ws_rpc(
        &mut socket,
        7,
        "_co.grida/session/input",
        json!({"sessionId":session,"inputId":"second"}),
    )
    .await;
    assert_eq!(original["result"]["receipt"]["disposition"], "completed");

    drop(socket);
    terminate_shared_server(host).await;
    // Retain unrelated input as if the previous process stopped before its
    // claim. An old revision receipt must never kick this new queue.
    let store =
        grida_agent::host::open_store(&state.join(grida_agent::host::DATABASE_FILE)).unwrap();
    let session_id = SessionId::new(session.clone()).unwrap();
    let payload = store
        .input(session_id.clone(), ChangeId::new("replacement").unwrap())
        .await
        .unwrap()
        .unwrap()
        .input
        .payload;
    store
        .submit(
            session_id,
            Submission {
                id: ChangeId::new("unrelated").unwrap(),
                payload,
            },
        )
        .await
        .unwrap();
    drop(store);
    let (host, url) = shared_server_with_profile(
        &state,
        &endpoint.url,
        TEST_CREDENTIAL,
        Some(&fixture.profile),
    )
    .await;
    let mut socket = client(&url, true).await;
    assert_eq!(
        load_transcript(&mut socket, &session, &workspace).await,
        previews(&current)
    );
    let retry = ws_rpc(&mut socket, 8, "_co.grida/session/revise", revision.clone()).await;
    assert_eq!(retry["result"], changed["result"]);
    let mut different = revision;
    different["operatingRegime"] = "plan".into();
    let rejected = ws_rpc(&mut socket, 9, "_co.grida/session/revise", different).await;
    assert_eq!(rejected["error"]["data"], "request_identity_reused");
    assert!(endpoint.requests.try_recv().is_err());
    let retained = session_snapshot(&mut socket, &session).await;
    assert_eq!(retained["queue"][0]["inputId"], "unrelated");
    assert!(retained["current"].is_null());
    let resumed = ws_rpc(&mut socket, 10, "_co.grida/session/resume-queue", json!({
        "sessionId":session,"requestId":"resume-unrelated","expectedSessionRevision":retained["sessionRevision"],
    })).await;
    assert!(resumed.get("result").is_some(), "{resumed}");
    endpoint.request().await;
    wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

async fn read_revision_transcript(
    host: &mut super::approvals::Stdio,
    workspace: &Path,
    session: &str,
    before: Value,
    catalog: bool,
) -> (Value, Vec<Value>) {
    let (method, request) = if catalog {
        (
            "_co.grida/catalog/transcript",
            json!({"cwd":workspace,"sessionId":session,"requestId":"edit-replay","before":before}),
        )
    } else {
        (
            "session/load",
            json!({
                "cwd":workspace,"sessionId":session,"mcpServers":[],
                "_meta":{TRANSCRIPT_WINDOW:{"kind":"read","requestId":"edit-replay","before":before}}
            }),
        )
    };
    super::live_catalog::stdio_replay(host, method, request).await
}

async fn revision_transcript_pages(
    host: &mut super::approvals::Stdio,
    workspace: &Path,
    session: &str,
    catalog: bool,
) -> Vec<(Value, Vec<Value>)> {
    let mut pages: Vec<(Value, Vec<Value>)> = Vec::new();
    let mut before = Value::Null;
    loop {
        let (response, updates) =
            read_revision_transcript(host, workspace, session, before.clone(), catalog).await;
        let page = &response["result"]["_meta"][TRANSCRIPT_WINDOW];
        assert_eq!(page["requestId"], "edit-replay", "{response}");
        assert!(page["turns"].is_array(), "{response}");
        for update in &updates {
            assert_eq!(update["sessionId"], session);
            assert_eq!(
                update["_meta"][TRANSCRIPT_WINDOW]["requestId"],
                "edit-replay"
            );
            assert!(update["_meta"][TRANSCRIPT_WINDOW]["turnId"].is_string());
        }
        if let Some((latest, _)) = pages.first() {
            assert_eq!(page["view"], latest["view"]);
        }
        if !page["older"].is_null() {
            assert!(
                pages
                    .iter()
                    .all(|(page_before, _)| page["older"] != page_before["older"]),
                "paging must make progress"
            );
        }
        before = page["older"].clone();
        pages.push((page.clone(), updates));
        if before.is_null() {
            break;
        }
    }
    pages
}

fn model_tool_exchange(request: &Value) -> Vec<&Value> {
    request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|message| message["role"] == "tool" || message["tool_calls"].is_array())
        .collect()
}

#[tokio::test]
async fn repeated_revision_replays_original_tool_turns_across_pages_and_reopen() {
    use super::approvals::{Fixture, Stdio as PrivateStdio};
    use super::live_catalog::{registry, stdio_catalog};

    // The retained prefix alone must exceed the native transcript's 32-turn page.
    const KEPT: usize = 34;
    const TOTAL: usize = KEPT + 3;
    const CATALOG_TRANSCRIPT: &str = "co.grida/catalog/transcript";
    let fixture = Fixture::new(false);
    let workspace = &fixture.primary;
    std::fs::write(workspace.join("alpha.txt"), "Retained alpha result.").unwrap();
    std::fs::write(workspace.join("beta.txt"), "Retained beta result.").unwrap();
    let mut replies = vec![
        Reply::Tools(vec![
            ("read_file", json!({"path":"alpha.txt"})),
            ("read_file", json!({"path":"beta.txt"})),
            ("read_file", json!({"path":"missing.txt"})),
        ]),
        Reply::Finished("Saved tool answer."),
    ];
    replies.extend((1..KEPT).map(|_| Reply::Finished("Saved answer.")));
    replies.extend((KEPT..TOTAL).map(|_| Reply::Finished("Original suffix answer.")));
    replies.extend([
        Reply::Finished("First replacement answer."),
        Reply::Finished("Second replacement answer."),
    ]);
    let mut endpoint = Endpoint::start(replies).await;
    let endpoint_url = endpoint.url.clone();
    let launch = || {
        PrivateStdio::from_child(
            fixture
                .process(&endpoint_url, "serve")
                .arg("--stdio")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .unwrap(),
        )
    };
    let mut host = launch();
    let mut init = extension_initialize();
    init["clientCapabilities"]["_meta"][TRANSCRIPT_WINDOW] = 1.into();
    init["clientCapabilities"]["_meta"][OUTLINE] = 1.into();
    init["clientCapabilities"]["_meta"]["co.grida/session/revision-target"] = 1.into();
    let ready = host.request("initialize", init.clone()).await;
    assert_eq!(
        ready["result"]["agentCapabilities"]["_meta"][TRANSCRIPT_WINDOW],
        1
    );
    let created = host
        .request("session/new", json!({"cwd":workspace,"mcpServers":[]}))
        .await;
    let session = created["result"]["sessionId"].as_str().unwrap();

    let mut original_request = None;
    for turn in 0..TOTAL {
        let text = if turn < KEPT {
            format!("Retained input {turn}.")
        } else {
            "Repeated prompt at edit boundary.".to_owned()
        };
        let completed = host
            .request(
                "session/prompt",
                json!({"sessionId":session,"prompt":[{"type":"text","text":text}]}),
            )
            .await;
        assert_eq!(completed["result"]["stopReason"], "end_turn", "{completed}");
        endpoint.request().await;
        if turn == 0 {
            let original = endpoint.request().await;
            assert_eq!(model_tool_exchange(&original).len(), 4, "{original}");
            let serialized = original.to_string();
            assert!(serialized.contains("Retained alpha result."));
            assert!(serialized.contains("Retained beta result."));
            original_request = Some(original);
        }
    }
    let original_request = original_request.unwrap();
    let original_tools = model_tool_exchange(&original_request);
    let old_pages = revision_transcript_pages(&mut host, workspace, session, false).await;
    assert!(old_pages.len() > 1);
    let old_turns: Vec<_> = old_pages
        .iter()
        .rev()
        .flat_map(|(page, _)| page["turns"].as_array().unwrap())
        .collect();
    assert_eq!(old_turns.len(), TOTAL);
    let (outline, updates) =
        super::live_catalog::stdio_replay(&mut host, READ_OUTLINE, json!({"sessionId":session}))
            .await;
    assert!(updates.is_empty());
    let entries = outline["result"]["entries"].as_array().unwrap();
    assert_eq!(entries.len(), TOTAL);
    let first = &entries[0];
    assert_eq!(first["prompt"], "Retained input 0.");
    assert_eq!(first["answer"], "Saved tool answer.");
    assert_eq!(first["turnId"], old_turns[0]["turnId"]);
    let (window, updates) = read_revision_transcript(
        &mut host,
        workspace,
        session,
        first["anchor"].clone(),
        false,
    )
    .await;
    assert!(
        updates
            .iter()
            .any(|update| update["update"]["messageId"] == first["messageId"])
    );
    let newer = &window["result"]["_meta"][TRANSCRIPT_WINDOW]["newer"];
    assert!(newer.is_object(), "{window}");
    let (next, updates) =
        read_revision_transcript(&mut host, workspace, session, newer.clone(), false).await;
    assert!(next["result"].is_object() && !updates.is_empty(), "{next}");
    let old_updates: Vec<_> = old_pages
        .iter()
        .rev()
        .flat_map(|(_, updates)| updates)
        .collect();
    let original_prefix: Vec<_> = old_updates
        .into_iter()
        .take_while(|update| {
            update["_meta"][TRANSCRIPT_WINDOW]["turnId"] != old_turns[KEPT]["turnId"]
        })
        .collect();
    assert_eq!(
        original_prefix
            .iter()
            .filter(|update| update["update"]["sessionUpdate"] == "tool_call")
            .count(),
        3
    );

    let mut sent = Vec::new();
    for (index, discard_before, text) in [
        (1, KEPT + 1, "First replacement prompt."),
        (2, KEPT, "Second replacement prompt."),
    ] {
        let history = host
            .request("_co.grida/session/history", json!({"sessionId":session}))
            .await;
        let history = &history["result"];
        let anchor = history["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| {
                item["role"] == "user"
                    && item["anchor"]["turn"] == old_turns[discard_before]["turnId"]
            })
            .unwrap_or_else(|| panic!("lost original edit target in revision {index}"))["anchor"]
            .clone();
        let request = json!({
            "sessionId":session,"requestId":format!("repeat-edit-{index}"),
            "replacementInputId":format!("repeat-input-{index}"),
            "expectedSessionRevision":history["sessionRevision"],"expectedHistory":history["basis"],
            "anchor":anchor,"prompt":[{"type":"text","text":text}]
        });
        let receipt = host
            .request("_co.grida/session/revise", request.clone())
            .await;
        assert_eq!(receipt["result"]["sessionId"], session, "{receipt}");
        let model_request = endpoint.request().await;
        assert_eq!(model_tool_exchange(&model_request), original_tools);
        assert_eq!(
            model_request["messages"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()["content"],
            text
        );
        assert!(
            !model_request
                .to_string()
                .contains("First replacement answer.")
        );
        if index == 2 {
            let request_text = model_request.to_string();
            assert!(!request_text.contains("Repeated prompt at edit boundary."));
            assert!(!request_text.contains("Original suffix answer."));
        }
        timeout(WAIT, async {
            loop {
                let snapshot = host
                    .request("_co.grida/session/snapshot", json!({"sessionId":session}))
                    .await;
                assert!(snapshot["result"].is_object(), "{snapshot}");
                if snapshot["result"]["current"].is_null() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        sent.push((request, receipt["result"].clone()));
    }
    let (stale, updates) = read_revision_transcript(
        &mut host,
        workspace,
        session,
        old_pages[0].0["older"].clone(),
        false,
    )
    .await;
    assert_eq!(
        stale["error"]["data"], "history_replay_window_changed",
        "{stale}"
    );
    assert!(updates.is_empty());
    let (stale_anchor, updates) = read_revision_transcript(
        &mut host,
        workspace,
        session,
        first["anchor"].clone(),
        false,
    )
    .await;
    assert_eq!(
        stale_anchor["error"]["data"],
        "history_replay_window_changed"
    );
    assert!(updates.is_empty());
    let revised = host
        .request(READ_OUTLINE, json!({"sessionId":session}))
        .await;
    let entries = revised["result"]["entries"].as_array().unwrap();
    assert_eq!(entries.len(), KEPT + 1);
    assert_eq!(
        entries.last().unwrap()["prompt"],
        "Second replacement prompt."
    );
    host.close().await;

    let manifest = fixture.profile.with_file_name("revision-catalog.json");
    registry(&manifest, &[(workspace, &fixture.state)]);
    let mut catalog = stdio_catalog(&manifest);
    let ready = catalog
        .request(
            "initialize",
            json!({"protocolVersion":1,"clientCapabilities":{"_meta":{CATALOG_TRANSCRIPT:1}}}),
        )
        .await;
    assert_eq!(
        ready["result"]["agentCapabilities"]["_meta"][CATALOG_TRANSCRIPT],
        1
    );
    let catalog_pages = revision_transcript_pages(&mut catalog, workspace, session, true).await;
    catalog.close().await;

    let mut reopened = launch();
    reopened.request("initialize", init).await;
    let attached = reopened
        .request(
            "session/load",
            json!({"cwd":workspace,"sessionId":session,"mcpServers":[],
                "_meta":{TRANSCRIPT_WINDOW:{"kind":"attach"}}}),
        )
        .await;
    assert!(attached["result"].is_object(), "{attached}");
    let reopened_pages = revision_transcript_pages(&mut reopened, workspace, session, false).await;
    assert!(reopened_pages.len() > 1);
    assert_eq!(catalog_pages.len(), reopened_pages.len());
    for ((catalog_page, catalog_updates), (native_page, native_updates)) in
        catalog_pages.into_iter().zip(&reopened_pages)
    {
        let mut native_page = native_page.clone();
        native_page["archived"] = false.into();
        assert_eq!(catalog_page, native_page);
        assert_eq!(catalog_updates, *native_updates);
    }
    let reopened_turns: Vec<_> = reopened_pages
        .iter()
        .rev()
        .flat_map(|(page, _)| page["turns"].as_array().unwrap())
        .collect();
    assert_eq!(reopened_turns.len(), KEPT + 1);
    assert_eq!(&reopened_turns[..KEPT], &old_turns[..KEPT]);
    let reopened_updates: Vec<_> = reopened_pages
        .iter()
        .rev()
        .flat_map(|(_, updates)| updates)
        .collect();
    assert_eq!(&reopened_updates[..original_prefix.len()], &original_prefix);
    let replacement_text: Vec<_> = reopened_updates[original_prefix.len()..]
        .iter()
        .filter_map(|update| update["update"]["content"]["text"].as_str())
        .collect();
    assert_eq!(
        replacement_text,
        ["Second replacement prompt.", "Second replacement answer."]
    );
    let current_view = reopened_pages[0].0["view"].clone();
    for (request, original_receipt) in sent {
        let retry = reopened.request("_co.grida/session/revise", request).await;
        assert_eq!(retry["result"], original_receipt, "{retry}");
    }
    let current = reopened
        .request("_co.grida/session/history", json!({"sessionId":session}))
        .await;
    assert_eq!(current["result"]["basis"]["view"], current_view);
    assert!(endpoint.requests.try_recv().is_err());
    reopened.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn revising_after_a_paused_turn_stops_releases_only_the_accepted_replacement() {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("Retained answer."),
        Reply::Finished("Answer to replace."),
        Reply::Hold("Before pause."),
        Reply::Finished("Revised answer."),
    ])
    .await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = client(&url, true).await;
    let session = create(&mut socket, workspace.path()).await;
    for (id, input, text) in [
        (4, "retain", "Keep the layout."),
        (5, "edit", "Use a list."),
    ] {
        let submitted = after_owner_release(
            &mut socket,
            id,
            "_co.grida/session/submit",
            prompt_request(&session, input, text),
            "session_prompt_in_progress",
        )
        .await;
        assert!(submitted.get("result").is_some(), "{submitted}");
        endpoint.request().await;
        wait_for_snapshot(&mut socket, &session, |snapshot| {
            snapshot["current"].is_null()
        })
        .await;
    }

    wait_for_partial_prompt(&mut socket, &session).await;
    endpoint.request().await;
    let running = session_snapshot(&mut socket, &session).await;
    let pause = ws_rpc(
        &mut socket,
        6,
        "_co.grida/session/pause",
        task_basis(&running, &session, "pause-before-edit"),
    )
    .await;
    assert!(pause.get("result").is_some(), "{pause}");
    let paused = wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"]["disposition"] == "suspended" && snapshot["current"]["paused"] == true
    })
    .await;
    assert_eq!(paused["admissionPaused"], false);
    let paused_history = page(&mut socket, &session, None).await;
    let reviewed = revision_target(&mut socket, &session, &paused_history, 2).await;
    let reviewed = &reviewed["result"];
    assert_eq!(reviewed["text"], "Use a list.", "{reviewed}");
    assert_eq!(session_snapshot(&mut socket, &session).await, paused);

    let stop = ws_rpc(
        &mut socket,
        7,
        "_co.grida/session/stop",
        task_basis(&paused, &session, "stop-before-edit"),
    )
    .await;
    assert!(stop.get("result").is_some(), "{stop}");
    let stopped = wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    assert_eq!(stopped["latest"]["turnId"], paused["current"]["turnId"]);
    assert_eq!(stopped["latest"]["disposition"], "settled");
    assert_eq!(stopped["latest"]["cancelled"], true);
    assert_eq!(stopped["latest"]["status"], "cancelled");
    assert_eq!(stopped["admissionPaused"], true);

    let mut revision = json!({
        "sessionId":session,"requestId":"rewind-stopped-chat","replacementInputId":"replacement",
        "expectedSessionRevision":reviewed["sessionRevision"],
        "expectedHistory":reviewed["basis"],"anchor":reviewed["anchor"],
        "prompt":[{"type":"text","text":"Use a grid."}],
    });
    let stale = after_owner_release(
        &mut socket,
        8,
        "_co.grida/session/revise",
        revision.clone(),
        "history_revision_requires_idle",
    )
    .await;
    assert_eq!(stale["error"]["data"], "stale_session_revision", "{stale}");

    let stopped_history = page(&mut socket, &session, None).await;
    let fresh = revision_target(&mut socket, &session, &stopped_history, 2).await;
    let fresh = &fresh["result"];
    assert_eq!(fresh["anchor"], reviewed["anchor"]);
    assert_eq!(fresh["basis"]["view"], reviewed["basis"]["view"]);
    // Stopping seals the cutoff reply as part of the discarded suffix.
    assert_eq!(reviewed["subsequentMessages"], 2);
    assert_eq!(fresh["subsequentMessages"], 3);
    revision["expectedSessionRevision"] = fresh["sessionRevision"].clone();
    revision["expectedHistory"] = fresh["basis"].clone();
    let revised = ws_rpc(&mut socket, 9, "_co.grida/session/revise", revision.clone()).await;
    assert_eq!(revised["result"]["inputId"], "replacement", "{revised}");
    let retried = ws_rpc(&mut socket, 10, "_co.grida/session/revise", revision).await;
    assert_eq!(retried["result"], revised["result"], "{retried}");
    let held = session_snapshot(&mut socket, &session).await;
    assert!(held["current"].is_null());
    assert_eq!(held["admissionPaused"], true);
    assert_eq!(held["sessionRevision"], revised["result"]["view"]);
    assert_eq!(queue_ids(&held), ["replacement"]);
    assert_eq!(
        previews(&page(&mut socket, &session, None).await),
        ["Keep the layout.", "Retained answer."]
    );
    assert!(endpoint.requests.try_recv().is_err());

    let resumed = ws_rpc(
        &mut socket,
        11,
        "_co.grida/session/resume-queue",
        queue_basis(&held, &session, "release-replacement"),
    )
    .await;
    assert!(resumed.get("result").is_some(), "{resumed}");
    let request = endpoint.request().await;
    let conversation: Vec<_> = request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|message| message["role"] == "user" || message["role"] == "assistant")
        .map(|message| message["content"].as_str().unwrap())
        .collect();
    assert_eq!(
        conversation,
        ["Keep the layout.", "Retained answer.", "Use a grid."]
    );
    wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null() && queue_ids(snapshot).is_empty()
    })
    .await;
    assert_eq!(
        previews(&page(&mut socket, &session, None).await),
        [
            "Keep the layout.",
            "Retained answer.",
            "Use a grid.",
            "Revised answer."
        ]
    );
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

#[tokio::test]
async fn a_pending_question_survives_fork_and_requires_stop_before_revision() {
    use super::questions::{question_list, question_socket};

    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint = Endpoint::start(vec![
        Reply::Question("question"),
        Reply::Finished("Revised task completed."),
    ])
    .await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = question_socket(&url, true).await;
    let source = create(&mut socket, workspace.path()).await;
    let started = ws_rpc(
        &mut socket,
        3,
        "_co.grida/session/submit",
        prompt_request(&source, "original", "Prepare the document"),
    )
    .await;
    let turn = started["result"]["turnId"].as_str().unwrap();
    endpoint.request().await;
    let suspended = wait_for_snapshot(&mut socket, &source, |snapshot| {
        snapshot["current"]["disposition"] == "suspended"
    })
    .await;
    let pending = question_list(&mut socket, &source, turn).await;
    assert_eq!(pending["questions"].as_array().unwrap().len(), 1);
    let source_history = page(&mut socket, &source, None).await;
    let fork = ws_rpc(&mut socket, 4, "_co.grida/session/fork", json!({
        "sessionId":source, "requestId":"fork-waiting", "expectedHistory":source_history["basis"],
        "anchor":source_history["messages"][0]["anchor"],
    })).await;
    let child = fork["result"]["sessionId"].as_str().unwrap();
    load_transcript(&mut socket, child, workspace.path()).await;
    let child_snapshot = session_snapshot(&mut socket, child).await;
    assert!(child_snapshot["current"].is_null() && child_snapshot["latest"].is_null());
    assert_eq!(question_list(&mut socket, &source, turn).await, pending);

    let mut revise = json!({
        "sessionId":source, "requestId":"replace-waiting", "expectedHistory":source_history["basis"],
        "expectedSessionRevision":source_history["sessionRevision"],
        "anchor":source_history["messages"][0]["anchor"], "replacementInputId":"replacement",
        "prompt":[{"type":"text","text":"Use the screen layout"}],
    });
    let denied = ws_rpc(&mut socket, 5, "_co.grida/session/revise", revise.clone()).await;
    assert_eq!(denied["error"]["data"], "history_revision_requires_idle");
    let stopped = ws_rpc(
        &mut socket,
        6,
        "_co.grida/session/stop",
        task_basis(&suspended, &source, "stop-waiting"),
    )
    .await;
    assert!(stopped.get("result").is_some(), "{stopped}");
    let settled = wait_for_snapshot(&mut socket, &source, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    assert_eq!(settled["latest"]["status"], "cancelled");
    let after_stop = page(&mut socket, &source, None).await;
    revise["expectedSessionRevision"] = after_stop["sessionRevision"].clone();
    revise["expectedHistory"] = after_stop["basis"].clone();
    let revised = after_owner_release(
        &mut socket,
        7,
        "_co.grida/session/revise",
        revise,
        "history_revision_requires_idle",
    )
    .await;
    assert!(revised.get("result").is_some(), "{revised}");
    assert!(previews(&page(&mut socket, &source, None).await).is_empty());
    assert!(
        question_list(&mut socket, &source, turn).await["questions"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let late = ws_rpc(
        &mut socket,
        8,
        "_co.grida/session/answer-question",
        json!({
            "sessionId":source,"turnId":turn,"requestId":"late-answer",
            "expectedSessionRevision":revised["result"]["view"],
            "expectedControlRevision":pending["controlRevision"],
            "expectedHistoryPosition":pending["historyPosition"],
            "waitId":pending["questions"][0]["waitId"],"answer":{"kind":"text","text":"Print"},
        }),
    )
    .await;
    assert!(late.get("error").is_some(), "{late}");
    let queued = session_snapshot(&mut socket, &source).await;
    assert_eq!(queued["admissionPaused"], true);
    assert_eq!(queued["queuedInputs"], 1);
    assert!(queued["latest"].is_null(), "{queued}");
    assert!(endpoint.requests.try_recv().is_err());

    drop(socket);
    terminate_shared_server(host).await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = question_socket(&url, true).await;
    assert!(
        load_transcript(&mut socket, &source, workspace.path())
            .await
            .is_empty()
    );
    let reopened = session_snapshot(&mut socket, &source).await;
    assert_eq!(reopened["admissionPaused"], true);
    assert_eq!(reopened["queuedInputs"], 1);
    assert!(reopened["latest"].is_null(), "{reopened}");
    assert!(endpoint.requests.try_recv().is_err());

    let resumed = ws_rpc(&mut socket, 9, "_co.grida/session/resume-queue", json!({
        "sessionId":source,"requestId":"resume-after-revision","expectedSessionRevision":reopened["sessionRevision"],
    })).await;
    assert!(resumed.get("result").is_some(), "{resumed}");
    let request = endpoint.request().await;
    assert_eq!(
        request["messages"].as_array().unwrap().last().unwrap()["content"],
        "Use the screen layout"
    );
    assert!(!request.to_string().contains("Which edition?"));
    wait_for_snapshot(&mut socket, &source, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    drop(socket);
    terminate_shared_server(host).await;
    endpoint.done().await;
}

#[tokio::test]
async fn a_reply_may_make_many_parallel_tool_calls() {
    let fixture = super::approvals::Fixture::new(false);
    let state = fixture.state.clone();
    let workspace = fixture.primary.clone();
    std::fs::write(workspace.join("note.txt"), "Fixture note").unwrap();
    // One reply may make more parallel calls than a typical client cap.
    let calls: Vec<Value> = (0..12)
        .map(|index| {
            json!({"index":index,"id":format!("call-{index}"),"type":"function",
                "function":{"name":"read_file","arguments":r#"{"path":"note.txt"}"#}})
        })
        .collect();
    let delta = json!({"id":"fixture-response","choices":[{"index":0,"delta":{
        "role":"assistant","tool_calls":calls},"finish_reason":null}]});
    let finish = json!({"id":"fixture-response","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]});
    let body = format!("data: {delta}\n\ndata: {finish}\n\ndata: [DONE]\n\n");
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut endpoint = Endpoint::start(vec![
        Reply::RawHttp(response),
        Reply::Finished("Read twelve times."),
    ])
    .await;
    let (host, url) = shared_server_with_profile(
        &state,
        &endpoint.url,
        TEST_CREDENTIAL,
        Some(&fixture.profile),
    )
    .await;
    let mut socket = client(&url, true).await;
    let session = create(&mut socket, &workspace).await;
    let started = ws_rpc(
        &mut socket,
        3,
        "_co.grida/session/submit",
        prompt_request(&session, "inspect", "Read the note."),
    )
    .await;
    assert!(started.get("result").is_some(), "{started}");
    endpoint.request().await;
    let with_results = endpoint.request().await;
    let results = with_results["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|message| message["role"] == "tool")
        .count();
    assert_eq!(results, 12, "{with_results}");
    let settled = wait_for_snapshot(&mut socket, &session, |snapshot| {
        snapshot["current"].is_null()
    })
    .await;
    assert_eq!(settled["latest"]["status"], "succeeded", "{settled}");
    endpoint.done().await;
    terminate_shared_server(host).await;
}
