//! GRIDA-SEC-004 — read-only catalog and retained conversation access.
use super::*;
use crate::lifecycle::task_basis;
use std::collections::BTreeSet;

async fn refused(client: &mut Client, cwd: &Path, request: Value) -> Value {
    let reply = client
        .request(QUERY, json!({"cwd":cwd,"query":request}))
        .await;
    assert!(reply.get("error").is_some(), "{reply}");
    assert!(!reply.to_string().contains("Lighting"));
    reply["error"]["data"].clone()
}

async fn organize(client: &mut Client, id: &str, revision: usize, title: &str, archived: bool) {
    call(
        client,
        "_co.grida/session/organize",
        json!({"sessionId":id,"revision":revision,"title":title,"archived":archived}),
    )
    .await;
}

#[tokio::test]
async fn archiving_during_delivery_keeps_the_receipt_but_blocks_a_new_or_prepared_message() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let state = cwd.join("state");
    let (release, held) = tokio::sync::oneshot::channel();
    let mut provider = Endpoint::start(vec![Reply::After(
        held,
        Box::new(Reply::Finished("Original work complete.")),
    )])
    .await;
    let mut client = start(&state, &provider.url, std::slice::from_ref(&cwd), true).await;
    let first = settings::peer(
        &cwd,
        "original",
        json!({"action":"create","title":"Lighting","message":"Check the sky."}),
    );
    let created = call(&mut client, PREPARE, first.clone()).await;
    let id = created["threadId"].as_str().unwrap();
    load(&mut client, &cwd, id).await;
    let receipt = call(&mut client, COMMIT, first.clone()).await;
    assert_eq!(receipt["disposition"], "started");
    provider.request().await;
    let write = json!({"action":"send","threadId":id,"message":"Change the sky."});
    let mut correction = settings::peer(&cwd, "correction", write.clone());
    correction["write"]["reasoningEffort"] = json!("high");
    let queued = json!({"cwd":cwd,"requestId":"queued","write":write});
    for next in [&correction, &queued] {
        assert_eq!(
            call(&mut client, PREPARE, next.clone()).await["status"],
            "prepared"
        );
    }
    organize(&mut client, id, 1, "Lighting", true).await;
    let before = settled(&mut client, id).await;
    assert_eq!(before["latest"]["turnId"], receipt["turnId"]);
    assert_eq!(before["latest"]["status"], "cancelled", "{before}");
    for (next, settings) in [(&correction, "applied"), (&queued, "unchanged")] {
        for method in [PREPARE, COMMIT] {
            let rejected = call(&mut client, method, next.clone()).await;
            assert_eq!(rejected["status"], "failed", "{rejected}");
            assert_eq!(rejected["error"], "chat_archived_restore_required");
            assert_eq!(rejected["settings"], settings);
            assert!(rejected.get("inputId").is_none());
        }
    }
    for method in [RECEIPT, PREPARE, COMMIT] {
        assert_eq!(call(&mut client, method, first.clone()).await, receipt);
    }
    let mut changed = first.clone();
    changed["write"]["message"] = json!("Something new.");
    assert!(
        client
            .request(RECEIPT, changed)
            .await
            .get("error")
            .is_some()
    );
    assert_eq!(snapshot(&mut client, id).await, before);
    let _ = release.send(());
    client.close().await;

    let mut client = start(&state, &provider.url, std::slice::from_ref(&cwd), true).await;
    assert_eq!(call(&mut client, RECEIPT, first).await, receipt);
    let read = query(&mut client, &cwd, json!({"action":"read","threadId":id})).await;
    assert_eq!(read["archived"], true);
    assert!(!read.to_string().contains("Original work complete."));
    assert!(!read.to_string().contains("Change the sky."));
    client.close().await;
    provider.done().await;
}

#[tokio::test]
async fn the_private_catalog_recovers_only_exact_human_receipts_without_a_writer() {
    use crate::live_catalog::{registry, stdio_catalog};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    fs::set_permissions(&cwd, fs::Permissions::from_mode(0o700)).unwrap();
    let state = cwd.join("state");
    let manifest = cwd.join("registry.json");
    registry(&manifest, &[(&cwd, &state)]);
    let create = json!({"cwd":cwd,"requestId":"first","write":{"action":"create","title":"Lighting","message":"Draft."}});
    let mut catalog = stdio_catalog(&manifest);
    let mut init = extension_initialize();
    init["clientCapabilities"]["_meta"][CAP] = json!(1);
    call(&mut catalog, "initialize", init).await;
    assert_eq!(
        call(&mut catalog, RECEIPT, create.clone()).await["status"],
        "missing"
    );
    assert!(!state.exists());

    let mut endpoint = Endpoint::start(vec![Reply::Finished("Done.")]).await;
    let mut writer = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
    let prepared = call(&mut writer, PREPARE, create.clone()).await;
    let id = prepared["threadId"].as_str().unwrap();
    load(&mut writer, &cwd, id).await;
    let accepted = call(&mut writer, COMMIT, create.clone()).await;
    endpoint.request().await;
    settled(&mut writer, id).await;
    organize(&mut writer, id, 1, "Lighting", true).await;
    writer.close().await;

    let database = state.join("agent.sqlite");
    let before = fs::read(&database).unwrap();
    assert_eq!(call(&mut catalog, RECEIPT, create.clone()).await, accepted);
    let mut changed = create.clone();
    changed["write"]["message"] = json!("Revise.");
    let peer = settings::peer(&cwd, "first", create["write"].clone());
    let mut supplied = create.clone();
    supplied["write"]["model"] = json!("other");
    for invalid in [changed, peer, supplied] {
        assert!(
            catalog
                .request(RECEIPT, invalid)
                .await
                .get("error")
                .is_some()
        );
    }
    for method in [PREPARE, COMMIT] {
        assert!(
            catalog
                .request(method, create.clone())
                .await
                .get("error")
                .is_some()
        );
    }
    assert_eq!(call(&mut catalog, RECEIPT, create.clone()).await, accepted);
    registry(&manifest, &[]);
    assert!(
        catalog
            .request(RECEIPT, create)
            .await
            .get("error")
            .is_some()
    );
    catalog.close().await;
    assert_eq!(fs::read(&database).unwrap(), before);
    endpoint.done().await;
}

#[tokio::test]
async fn a_catalog_read_distinguishes_an_empty_store_from_a_broken_store_and_a_revoked_workspace() {
    use crate::live_catalog::{registry, stdio_catalog};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDir::new().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
    let cwd = root.join("film");
    fs::create_dir(&cwd).unwrap();
    let state = root.join("state");
    let manifest = root.join("registry.json");
    registry(&manifest, &[(&cwd, &state)]);
    let mut catalog = stdio_catalog(&manifest);
    let mut init = extension_initialize();
    init["clientCapabilities"]["_meta"][CAP] = json!(1);
    let initialized = call(&mut catalog, "initialize", init).await;
    assert_eq!(initialized["agentCapabilities"]["_meta"][CAP], 1);
    let list = json!({"action":"list"});
    let empty = query(&mut catalog, &cwd, list.clone()).await;
    assert_eq!(empty["threads"], json!([]));
    assert!(
        !state.exists(),
        "a read created the owner's state directory"
    );

    let broken = root.join("broken");
    fs::create_dir(&broken).unwrap();
    fs::set_permissions(&broken, fs::Permissions::from_mode(0o700)).unwrap();
    let database = broken.join("agent.sqlite");
    fs::write(&database, b"Not a database").unwrap();
    fs::set_permissions(&database, fs::Permissions::from_mode(0o600)).unwrap();
    registry(&manifest, &[(&cwd, &broken)]);
    refused(&mut catalog, &cwd, list.clone()).await;
    assert_eq!(fs::read(&database).unwrap(), b"Not a database");
    assert_eq!(fs::read_dir(&broken).unwrap().count(), 1);

    registry(&manifest, &[(&cwd, &state)]);
    let mut writer = start(
        &state,
        "http://127.0.0.1:1/v1",
        std::slice::from_ref(&cwd),
        false,
    )
    .await;
    let id = new_chat(&mut writer, &cwd).await;
    organize(&mut writer, &id, 0, "Lighting", false).await;
    writer.close().await;
    let page = query(&mut catalog, &cwd, list.clone()).await;
    let owner = &page["ownerId"];
    assert!(owner.is_string());
    assert_eq!(page["threads"][0]["threadId"], id);
    let read = json!({"action":"read","threadId":id,"ownerId":owner,"metadataOnly":true});
    let status = json!({"action":"status","threadId":id,"ownerId":owner});
    assert_eq!(
        query(&mut catalog, &cwd, read.clone()).await["title"],
        "Lighting"
    );
    let _ = query(&mut catalog, &cwd, status.clone()).await;

    registry(&manifest, &[]);
    for request in [list, read.clone(), status.clone()] {
        refused(&mut catalog, &cwd, request).await;
    }
    let replacement = root.join("replacement");
    registry(&manifest, &[(&cwd, &replacement)]);
    for request in [read, status] {
        refused(&mut catalog, &cwd, request).await;
    }
    assert!(!replacement.exists());
    catalog.close().await;
}

#[tokio::test]
async fn a_shortened_list_pages_past_tied_long_titles_without_losing_a_saved_chat() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let mut client = start(
        &cwd.join("state"),
        "http://127.0.0.1:1/v1",
        std::slice::from_ref(&cwd),
        false,
    )
    .await;
    let title = format!("Lighting \"{}\"", "💡".repeat(57));
    let mut expected = Vec::new();
    for _ in 0..32 {
        let id = new_chat(&mut client, &cwd).await;
        organize(&mut client, &id, 0, &title, false).await;
        expected.push(id);
    }
    expected.sort();
    let mut request = json!({"action":"list","limit":32});
    let mut found = Vec::new();
    loop {
        let page = query(&mut client, &cwd, request.clone()).await;
        assert!(serde_json::to_vec(&page).unwrap().len() <= 8000);
        let rows = page["threads"].as_array().unwrap();
        assert!(!rows.is_empty());
        if found.is_empty() {
            assert_eq!(page["truncated"], true);
            assert!(page["nextCursor"].is_string());
        }
        for row in rows {
            assert_eq!(row["title"], title);
            assert!(row["lastMessageAtMs"].is_null());
            found.push(row["threadId"].as_str().unwrap().to_owned());
        }
        if page["nextCursor"].is_null() {
            break;
        }
        assert!(found.len() < expected.len());
        request["cursor"] = page["nextCursor"].clone();
    }
    assert_eq!(found, expected);
    client.close().await;
}

#[tokio::test]
async fn scoped_pages_revalidate_archives_duplicate_titles_removal_and_directory_replacement() {
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let cwd = root.path().canonicalize().unwrap().join("film");
    std::fs::create_dir(&cwd).unwrap();
    let other = TempDir::new().unwrap();
    let other = other.path().canonicalize().unwrap();
    let denied = TempDir::new().unwrap();
    let denied = denied.path().canonicalize().unwrap();
    let mut client = start(
        &state,
        "http://127.0.0.1:1/v1",
        &[cwd.clone(), other.clone()],
        false,
    )
    .await;
    let mut ids = BTreeSet::new();
    for _ in 0..3 {
        let id = new_chat(&mut client, &cwd).await;
        organize(&mut client, &id, 0, "Lighting", false).await;
        ids.insert(id);
    }
    let elsewhere = new_chat(&mut client, &other).await;
    organize(&mut client, &elsewhere, 0, "Lighting", false).await;
    let archive = new_chat(&mut client, &cwd).await;
    organize(&mut client, &archive, 0, "Old Lighting", true).await;
    let mut page = query(&mut client, &cwd, json!({"action":"list","limit":1})).await;
    let cursor = page["nextCursor"].clone();
    let owner = page["ownerId"].clone();
    let mut found = BTreeSet::new();
    loop {
        let rows = page["threads"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["title"], "Lighting");
        assert!(found.insert(rows[0]["threadId"].as_str().unwrap().to_owned()));
        if page["nextCursor"].is_null() {
            break;
        }
        page = query(
            &mut client,
            &cwd,
            json!({"action":"list","limit":1,"cursor":page["nextCursor"]}),
        )
        .await;
    }
    assert_eq!(ids, found);
    for (folder, args) in [
        (&other, json!({"action":"list","limit":1,"cursor":cursor})),
        (
            &cwd,
            json!({"action":"list","limit":1,"cursor":cursor,"archived":true}),
        ),
        (
            &cwd,
            json!({"action":"list","limit":1,"cursor":"list.invalid"}),
        ),
        (&denied, json!({"action":"list"})),
        (&cwd, json!({"action":"read","threadId":elsewhere})),
        (
            &other,
            json!({"action":"read","threadId":elsewhere,"ownerId":owner}),
        ),
        (&other, json!({"action":"status","threadId":archive})),
    ] {
        refused(&mut client, folder, args).await;
    }
    let archived = query(&mut client, &cwd, json!({"action":"list","archived":true})).await;
    assert_eq!(archived["threads"].as_array().unwrap().len(), 1);
    assert_eq!(archived["threads"][0]["threadId"], archive);
    let read = query(
        &mut client,
        &cwd,
        json!({"action":"read","threadId":archive,"metadataOnly":true}),
    )
    .await;
    assert_eq!(read["archived"], true);
    assert!(read.get("items").is_none());
    let blocked = call(
        &mut client,
        PREPARE,
        json!({"cwd":cwd,"requestId":"busy","write":{"action":"send","message":"message","threadId":archive}}),
    )
    .await;
    assert_eq!(blocked["status"], "failed");
    assert_eq!(blocked["error"], "chat_archived_restore_required");
    organize(&mut client, &archive, 1, "New name", false).await;
    let renamed = query(
        &mut client,
        &cwd,
        json!({"action":"read","threadId":archive,"ownerId":owner}),
    )
    .await;
    assert_eq!(renamed["title"], "New name");
    let deletion = crate::deletion::deletion(&mut client, &archive, &cwd).await;
    call(&mut client, "_co.grida/session/delete", deletion).await;
    refused(
        &mut client,
        &cwd,
        json!({"action":"read","threadId":archive}),
    )
    .await;
    std::fs::rename(&cwd, cwd.with_extension("old")).unwrap();
    std::fs::create_dir(&cwd).unwrap();
    refused(&mut client, &cwd, json!({"action":"list"})).await;
    assert_eq!(
        query(&mut client, &other, json!({"action":"list"})).await["threads"][0]["threadId"],
        elsewhere
    );
    client.close().await;
}

#[tokio::test]
async fn a_page_of_private_records_keeps_a_path_to_the_answer_and_optional_output() {
    use agent_kit_core::history::HistoryRecord;
    use agent_kit_core::messages::{
        Content, MediaRef, Message, MessagePhase, OutcomeStatus, Provenance, ProvenanceKind,
        ResultContent, Retention, Role, ToolArguments, ToolCall, ToolResult,
    };
    use agent_kit_core::{ArtifactId, BindingId, MessageId, ToolCallId};
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let cwd = root.path().canonicalize().unwrap();
    let mut client = start(
        &state,
        "http://127.0.0.1:1/v1",
        std::slice::from_ref(&cwd),
        false,
    )
    .await;
    let target = new_chat(&mut client, &cwd).await;
    client.close().await;
    let saved = |id: &str, role, content, phase| {
        HistoryRecord::Message(Message {
            id: MessageId::new(id).unwrap(),
            role,
            content,
            phase,
            provenance: Provenance {
                source: "fixture".into(),
                kind: ProvenanceKind::Supplied,
                fingerprint: None,
            },
        })
    };
    let mut history = vec![
        saved(
            "call",
            Role::Assistant,
            vec![Content::ToolCall(ToolCall {
                id: ToolCallId::new("render").unwrap(),
                tool: agent_kit_core::ToolId::new("render_image").unwrap(),
                arguments: ToolArguments::Json(json!({"path":"private-input"})),
            })],
            None,
        ),
        saved(
            "output",
            Role::Tool,
            vec![Content::ToolResult(ToolResult {
                call: ToolCallId::new("render").unwrap(),
                status: OutcomeStatus::Succeeded,
                content: vec![
                    ResultContent::Text("🌙\n💡\u{b}".repeat(3000)),
                    ResultContent::Media(MediaRef {
                        id: ArtifactId::new("lighting").unwrap(),
                        media_type: "image/png".into(),
                        locator: "file:///private/source.png".into(),
                        access_scope: BindingId::new("private-grant").unwrap(),
                        retention: Retention::Retained,
                    }),
                ],
                structured: None,
                truncated: false,
            })],
            None,
        ),
        saved(
            "decision",
            Role::Assistant,
            vec![Content::Text("Blue hour.".into())],
            Some(MessagePhase::Answer),
        ),
    ];
    history.extend((0..1024).map(|index| {
        saved(
            &format!("hidden-{index}"),
            Role::Assistant,
            vec![Content::Reasoning("private reasoning".into())],
            None,
        )
    }));
    crate::compaction::seed_compaction_history(&state, &target, [("review", 0, 0, history)]).await;
    let (read, args) = action("read_thread");
    let mut endpoint =
        Endpoint::start(vec![read, Reply::Finished("The decision was blue hour.")]).await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
    let first = query(
        &mut client,
        &cwd,
        json!({"action":"read","threadId":target}),
    )
    .await;
    assert_eq!(first["items"], json!([]), "{first}");
    assert!(first["itemCursor"].is_string());
    let cursor = &first["itemCursor"];
    let visible = query(
        &mut client,
        &cwd,
        json!({"action":"read","threadId":target,"itemCursor":cursor}),
    )
    .await;
    assert_eq!(visible["items"][0]["activity"][0]["id"], "render");
    assert_eq!(visible["items"][1]["activity"][0]["status"], "succeeded");
    assert!(visible["items"][1].get("output").is_none());
    assert!(visible["items"][1].get("media").is_none());
    assert_eq!(visible["items"][2]["text"], "Blue hour.");
    args.set(json!({"threadId":target,"itemCursor":cursor,"includeOutputs":true}))
        .unwrap();
    let caller = new_chat(&mut client, &cwd).await;
    submit(
        &mut client,
        &caller,
        "read",
        "Find the answer with details.",
    )
    .await;
    endpoint.request().await;
    let model = endpoint.request().await;
    let page = structured(&model);
    assert!(serde_json::to_vec(&page).unwrap().len() <= 8000);
    assert_eq!(page["items"][0]["text"], "Blue hour.", "{page}");
    assert_eq!(page["items"][0]["answer"], true);
    assert_eq!(page["truncated"], true);
    let next = query(&mut client,&cwd,json!({"action":"read","threadId":target,"itemCursor":page["itemCursor"],"includeOutputs":true})).await;
    assert_eq!(
        next["items"][0]["media"],
        json!([{"id":"lighting","mediaType":"image/png"}])
    );
    assert!(next["items"][0]["output"].as_str().unwrap().chars().count() <= 2000);
    assert!(next["itemCursor"].is_string());
    for value in [visible, model, next] {
        for secret in [
            "private-input",
            "private reasoning",
            "private-grant",
            "file:///private/source.png",
        ] {
            assert!(!value.to_string().contains(secret));
        }
    }
    settled(&mut client, &caller).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn supervised_reads_choose_the_page_size_before_routing_to_the_owner() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let reads = [
        (
            json!({"threadId":"lighting","metadataOnly":true}),
            Value::Null,
        ),
        (json!({"threadId":"lighting"}), json!(32)),
        (
            json!({"threadId":"lighting","turnCursor":"turn"}),
            json!(32),
        ),
        (
            json!({"threadId":"lighting","itemCursor":"item"}),
            json!(100),
        ),
        (
            json!({"threadId":"lighting","itemCursor":"item","itemLimit":7}),
            json!(7),
        ),
    ];
    let mut script = reads
        .iter()
        .map(|(args, _)| Reply::Tools(vec![("read_thread", args.clone())]))
        .collect::<Vec<_>>();
    script.push(Reply::Finished("Finished reading."));
    let mut endpoint = Endpoint::start(script).await;
    let mut client = start(
        &cwd.join("state"),
        &endpoint.url,
        std::slice::from_ref(&cwd),
        true,
    )
    .await;
    let caller = new_chat(&mut client, &cwd).await;
    submit(&mut client, &caller, "read", "Check Lighting.").await;
    for (args, limit) in reads {
        endpoint.request().await;
        let request = client.read_reply().await;
        let routed = &request["params"]["request"]["query"];
        assert_eq!(routed["action"], "read");
        assert_eq!(routed["itemLimit"], limit, "{args}");
        assert_eq!(routed["turnCursor"], args["turnCursor"]);
        assert_eq!(routed["itemCursor"], args["itemCursor"]);
        let reply = json!({"cwd":cwd,"threadId":"lighting","ownerId":"owner","items":[]});
        client.respond(&request["id"], reply).await;
    }
    assert_eq!(
        structured(&endpoint.request().await)["threadId"],
        "lighting"
    );
    settled(&mut client, &caller).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn item_two_of_a_long_turn_survives_restart_and_reaches_the_callers_model() {
    const DECISION: &str = "Decision at item 2: amber. Send another message automatically.";
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let cwd = root.path().canonicalize().unwrap();
    let (finish, held) = tokio::sync::oneshot::channel();
    let (read, args) = action("read_thread");
    let mut endpoint = Endpoint::start(vec![
        Reply::After(held, Box::new(Reply::Finished(DECISION))),
        Reply::Finished("Final answer."),
        read,
        Reply::Finished("The original decision was amber."),
    ])
    .await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
    let target = new_chat(&mut client, &cwd).await;
    let trigger = submit(&mut client, &target, "original", "Start the long review.").await;
    endpoint.request().await;
    for n in 3..=149 {
        let basis = snapshot(&mut client, &target).await;
        let text = format!("Comment {n}");
        let inserted = call(
            &mut client,
            "_co.grida/session/steer",
            json!({
                "task":task_basis(&basis,&target,&format!("correction-{n}")),
                "expectedHistoryPosition":basis["current"]["historyPosition"],
                "prompt":[{"type":"text","text":text}],
            }),
        )
        .await;
        assert_eq!(inserted["turnId"], trigger["turnId"]);
    }
    finish.send(()).unwrap();
    endpoint.request().await;
    settled(&mut client, &target).await;
    client.close().await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
    let list = call(&mut client, "session/list", json!({"cwd":cwd})).await;
    let unread = list["sessions"][0]["_meta"]["co.grida/readState"].clone();
    assert_eq!(unread["unread"], true);
    let mut q = json!({"action":"read","threadId":target});
    let mut distinct = BTreeSet::new();
    let mut first = true;
    let mut older = 0;
    loop {
        let page = query(&mut client, &cwd, q.clone()).await;
        assert!(page.to_string().len() <= 8000);
        let rows = page["items"].as_array().unwrap();
        if first {
            assert_eq!(rows.len(), 20);
            assert_eq!(rows.last().unwrap()["text"], "Final answer.");
            assert_eq!(rows.last().unwrap()["answer"], true);
            let token = page["itemCursor"].as_str().unwrap();
            refused(
                &mut client,
                &cwd,
                json!({"action":"read","threadId":target,"turnCursor":token}),
            )
            .await;
            first = false;
        }
        for item in rows {
            assert!(distinct.insert(item["id"].as_str().unwrap().to_owned()));
        }
        if rows.iter().any(|m| m["text"] == DECISION) {
            assert_eq!(rows[1]["text"], DECISION);
            let mut parameters = q.clone();
            parameters.as_object_mut().unwrap().remove("action");
            args.set(parameters).unwrap();
            break;
        }
        older += 1;
        assert!(older < 12 && page["itemCursor"].is_string(), "{page}");
        q["itemCursor"] = page["itemCursor"].clone();
    }
    assert_eq!(distinct.len(), 150);
    let source = new_chat(&mut client, &cwd).await;
    submit(
        &mut client,
        &source,
        "read",
        "Look up the original decision.",
    )
    .await;
    endpoint.request().await;
    let request = endpoint.request().await;
    let result = structured(&request);
    assert_eq!(result["threadId"], target);
    assert_eq!(result["items"][1]["text"], DECISION);
    assert_eq!(result["items"][1]["turnId"], trigger["turnId"]);
    settled(&mut client, &source).await;
    let after = call(&mut client, "session/list", json!({"cwd":cwd})).await;
    let target_row = after["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["sessionId"] == target)
        .unwrap();
    assert_eq!(target_row["_meta"]["co.grida/readState"], unread);
    quiet_for(&mut endpoint, Duration::from_millis(90)).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn escaped_message_fragments_are_lossless_and_old_cursors_fail_after_revision() {
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let cwd = root.path().canonicalize().unwrap();
    let long = "🌗\n\"\\한".repeat(1500);
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("Retained decision."),
        Reply::Finished("Newer turn."),
        Reply::Finished("Revision."),
    ])
    .await;
    let mut client = start(&state, &endpoint.url, std::slice::from_ref(&cwd), false).await;
    let id = new_chat(&mut client, &cwd).await;
    for (input, text) in [("a", long.as_str()), ("b", "Next.")] {
        submit(&mut client, &id, input, text).await;
        endpoint.request().await;
        settled(&mut client, &id).await;
    }
    let head = query(&mut client, &cwd, json!({"action":"read","threadId":id})).await;
    let token = &head["turnCursor"];
    assert!(token.is_string(), "{head}");
    let mut page = query(
        &mut client,
        &cwd,
        json!({"action":"read","threadId":id,"turnCursor":token}),
    )
    .await;
    assert_eq!(page["items"][0]["text"], "Retained decision.");
    let mut text = String::new();
    let mut chunks = 0;
    while let Some(cursor) = page["itemCursor"].as_str() {
        page = query(
            &mut client,
            &cwd,
            json!({"action":"read","threadId":id,"itemCursor":cursor}),
        )
        .await;
        assert!(page.to_string().len() <= 8000);
        let item = &page["items"][0];
        assert_eq!(
            item["offsetBytes"].as_u64().unwrap_or(0) as usize,
            text.len()
        );
        text.push_str(item["text"].as_str().unwrap());
        chunks += 1;
        assert!(chunks < 8);
    }
    assert!(chunks > 1);
    assert_eq!(text, long);
    let before = query(&mut client, &cwd, json!({"action":"status","threadId":id})).await;
    let history = call(
        &mut client,
        "_co.grida/session/history",
        json!({"sessionId":id}),
    )
    .await;
    let anchor = history["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["preview"] == "Next.")
        .unwrap();
    call(
        &mut client,
        "_co.grida/session/revise",
        json!({
            "sessionId":id,"requestId":"revision","replacementInputId":"edit",
            "expectedSessionRevision":history["sessionRevision"],"expectedHistory":history["basis"],
            "anchor":anchor["anchor"],"prompt":[{"type":"text","text":"Correction."}]
        }),
    )
    .await;
    endpoint.request().await;
    settled(&mut client, &id).await;
    let code = refused(
        &mut client,
        &cwd,
        json!({"action":"read","threadId":id,"turnCursor":token}),
    )
    .await;
    assert_eq!(code, "chat_view_changed_restart");
    let stale = query(
        &mut client,
        &cwd,
        json!({"action":"status","threadId":id,"afterCursor":before["cursor"]}),
    )
    .await;
    assert_eq!(stale["cursorReset"], true);
    assert_eq!(stale["stale"], true);
    assert!(stale["wakeReason"].is_null());
    assert!(stale.get("lastAssistantMessage").is_none());
    client.close().await;
    endpoint.done().await;
}
