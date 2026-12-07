//! Automatic compaction uses the accepted input's token limits.

use super::*;
use crate::summaries::{reported_usage, reported_usage_answer};
use std::os::unix::fs::PermissionsExt;

pub(super) fn limits(state: &Path, window: u64, limit: u64) {
    std::fs::create_dir_all(state).unwrap();
    std::fs::set_permissions(state, std::fs::Permissions::from_mode(0o700)).unwrap();
    let path = state.join("config.toml");
    std::fs::write(
        &path,
        format!("schema_version = 1\nmodel_context_window = {window}\nmodel_auto_compact_token_limit = {limit}\n"),
    )
    .unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
}

fn start_responses_fixture(
    fixture: &crate::approvals::Fixture,
    endpoint: &str,
) -> crate::approvals::Stdio {
    let child = executable()
        .args(["serve", "--provider", "responses", "--state-dir"])
        .arg(&fixture.state)
        .args(["--endpoint", endpoint, "--model", "gpt-6.1-sol"])
        .args(["--credential-env", "GRIDA_AGENT_PROCESS_TEST_KEY"])
        .arg("--permission-profile")
        .arg(&fixture.profile)
        .arg("--stdio")
        .env("GRIDA_AGENT_PROCESS_TEST_KEY", TEST_CREDENTIAL)
        .env("GRIDA_HOME", fixture.profile.with_file_name("grida-home"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    crate::approvals::Stdio::from_child(child)
}

fn responses_usage_answer(text: &str, input_tokens: u64) -> Reply {
    Reply::ResponsesEvents(vec![
        json!({"type":"response.output_text.delta","item_id":"message-fixture","delta":text}),
        json!({"type":"response.output_item.done","output_index":0,"item":{
            "type":"message","id":"message-fixture","role":"assistant","status":"completed",
            "content":[{"type":"output_text","text":text,"annotations":[]}]
        }}),
        responses_usage(input_tokens),
    ])
}

fn responses_usage(input_tokens: u64) -> Value {
    json!({"type":"response.completed","response":{
        "status":"completed","usage":{"input_tokens":input_tokens,"output_tokens":50}
    }})
}

fn compaction_image() -> String {
    use base64::{Engine, engine::general_purpose::STANDARD};

    let mut png = std::io::Cursor::new(Vec::new());
    image::RgbImage::from_pixel(30, 20, image::Rgb([17, 42, 99]))
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    STANDARD.encode(png.into_inner())
}

#[tokio::test]
async fn queued_compaction_uses_reported_context_and_the_limits_captured_before_reload() {
    const OLD: &str = "Keep the printed originals in the archive. The digital collection is a separate source and must retain its own index.";
    const RECENT: &str = "Always keep this recent turn verbatim.";
    const SUMMARY: &str = "Keep the original archive.";
    // The reported input calibrates the next request, which also contains the
    // visible assistant reply and the queued prompt. Leave room for that delta.
    for (settings, captured_window, captured_limit, input, compact) in [
        (None, 272_000, 244_800, 244_000, false),
        (None, 272_000, 244_800, 244_900, true),
        (Some((50_000, 8_001)), 50_000, 8_001, 7_700, false),
        (Some((20_000, 8_000)), 20_000, 8_000, 8_100, true),
        (Some((10_000, 20_000)), 10_000, 9_000, 9_100, true),
    ] {
        let temporary = TempDir::new().unwrap();
        let state = temporary.path().join("state");
        let workspace = TempDir::new().unwrap();
        if let Some((window, limit)) = settings {
            limits(&fixture_config_home(&state), window, limit);
        }
        let (release, held) = tokio::sync::oneshot::channel();
        let mut replies = vec![
            reported_usage_answer("The originals have their own index.", 1_000, 10),
            Reply::After(
                held,
                Box::new(reported_usage_answer("Understood.", input, 49)),
            ),
        ];
        if compact {
            replies.push(Reply::Finished(SUMMARY));
        }
        replies.push(Reply::Finished("Finished."));
        let mut endpoint = Endpoint::start(replies).await;
        let (host, url) = shared_server(&state, &endpoint.url).await;
        let mut socket = client(&url).await;
        let session = create(&mut socket, workspace.path()).await;
        let archive = if settings.is_none() && !compact {
            // Keep the large-history case below the much larger default budget.
            OLD.repeat(1_000)
        } else {
            OLD.to_owned()
        };
        let initial = prompt(&mut socket, 3, &session, &archive).await;
        assert_eq!(initial["result"]["stopReason"], "end_turn", "{initial}");
        endpoint.request().await;
        let active = ws_rpc(
            &mut socket,
            4,
            "_co.grida/session/submit",
            prompt_request(&session, "recent", RECENT),
        )
        .await;
        assert!(active["result"]["turnId"].is_string(), "{active}");
        endpoint.request().await;
        let queued = ws_rpc(
            &mut socket,
            5,
            "_co.grida/session/enqueue",
            prompt_request(&session, "next", "Next"),
        )
        .await;
        assert_eq!(queued["result"]["disposition"], "queued", "{queued}");
        let captured = ws_rpc(
            &mut socket,
            8,
            "_co.grida/session/input",
            json!({"sessionId":session,"inputId":"next"}),
        )
        .await;
        assert_eq!(
            captured["result"]["settings"]["modelContextWindow"],
            captured_window
        );
        assert_eq!(
            captured["result"]["settings"]["modelAutoCompactTokenLimit"],
            captured_limit
        );

        // The inflight input holds the queue while the new configuration takes
        // effect. The accepted input must still apply its original window/limit.
        limits(
            &fixture_config_home(&state),
            50_000,
            if compact { 40_000 } else { 100 },
        );
        let inspect = ws_rpc(&mut socket, 6, "_co.grida/config/inspect", json!({})).await;
        let revision = &inspect["result"]["file_revision"];
        assert!(revision.is_string(), "{inspect}");
        let reloaded = ws_rpc(
            &mut socket,
            7,
            "_co.grida/config/reload",
            json!({"expectedRevision":revision}),
        )
        .await;
        assert!(reloaded.get("result").is_some(), "{reloaded}");
        release.send(()).unwrap();

        let mut next = endpoint.request().await;
        if compact {
            assert!(next["messages"].to_string().contains(OLD), "{next}");
            assert!(!next["messages"].to_string().contains(RECENT), "{next}");
            assert!(next["tools"].as_array().is_none_or(Vec::is_empty), "{next}");
            next = endpoint.request().await;
        }
        let messages = &next["messages"];
        let last = messages.as_array().unwrap().last().unwrap();
        assert_eq!(last["role"], "user", "{next}");
        assert_eq!(last["content"], "Next", "{next}");
        let text = messages.to_string();
        assert_eq!(text.contains(OLD), !compact);
        assert_eq!(text.contains(SUMMARY), compact);
        assert!(text.contains(RECENT));
        wait_for_snapshot(&mut socket, &session, |view| view["current"].is_null()).await;
        drop(socket);
        terminate_shared_server(host).await;
        endpoint.done().await;
    }
}

#[tokio::test]
async fn headless_run_compacts_before_requesting_the_next_reply() {
    const OLDER: &str = "Keep the original archive records indexed.";
    const RECENT: &str = "Recent records belong in the second collection.";
    const SUMMARY: &str = "The original archive is indexed.";
    for compacts in [true, false] {
        let root = TempDir::new().unwrap();
        let state = root.path().join("state");
        let cwd = TempDir::new().unwrap();
        let mut endpoint = Endpoint::start(vec![
            Reply::Finished("Older answer."),
            reported_usage_answer("Recent answer.", 245_000, 20),
            if compacts {
                Reply::Finished(SUMMARY)
            } else {
                Reply::Stop("length")
            },
            Reply::Finished("Foreground reply."),
        ])
        .await;
        let run = |prompt: &str, session: Option<&str>| {
            let mut child = executable();
            child
                .args(["run", "--prompt", prompt, "--cwd"])
                .arg(cwd.path());
            if let Some(session) = session {
                child.args(["--session", session]);
            }
            configured(&mut child, &state, &endpoint.url);
            child
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap()
        };
        let first = finish_child(run(OLDER, None)).await;
        assert!(first.status.success(), "{:?}", first.stderr);
        let first = records(&first.stdout);
        let session = first[0]["session_id"].as_str().unwrap();
        let recent = finish_child(run(RECENT, Some(session))).await;
        assert!(recent.status.success(), "{:?}", recent.stderr);
        let foreground = run("Continue.", Some(session));
        endpoint.request().await;
        endpoint.request().await;
        let summary = endpoint.request().await;
        assert!(summary.get("tools").is_none(), "{summary}");
        assert!(summary["messages"].to_string().contains(OLDER));
        assert!(!summary["messages"].to_string().contains(RECENT));
        let request = endpoint.request().await;
        assert!(request.get("tools").is_some(), "{request}");
        assert!(request["messages"].to_string().contains(RECENT));
        assert_eq!(request["messages"].to_string().contains(SUMMARY), compacts);
        assert_eq!(request["messages"].to_string().contains(OLDER), !compacts);
        assert_eq!(
            request["messages"].as_array().unwrap().last().unwrap()["content"],
            "Continue."
        );

        let output = finish_child(foreground).await;
        assert!(output.status.success(), "{:?}", output.stderr);
        let records = records(&output.stdout);
        assert_eq!(records.len(), 2, "{records:?}");
        assert_eq!(records[0]["kind"], "accepted");
        assert_eq!(records[1]["kind"], "finished");
        assert_eq!(records[1]["disposition"], "succeeded");
        assert_eq!(records[0]["turn_id"], records[1]["turn_id"]);
        assert!(records[1].to_string().contains("Foreground reply."));
        endpoint.done().await;
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test]
async fn growing_tool_output_compacts_before_the_same_turn_continues() {
    const USER: &str = "Read the archive index and tell me which collection it describes.";
    const MARKER: &str = "Original archive record 302.";
    const FRESH: &str = "Confirmed collection 302.";
    const SUMMARY: &str = "The archive index identifies collection 302.";
    const FINAL: &str = "It describes collection 302.";
    const WINDOW: &str = "co.grida/session/transcript-window";
    const LIFECYCLE: &str = "co.grida/session/lifecycle";
    for (summary_reply, installed, limit_rejected) in [
        (Reply::Finished(SUMMARY), true, false),
        (Reply::Stop("length"), false, false),
        (Reply::Stop("length"), false, true),
    ] {
        let fixture = crate::approvals::Fixture::new(false);
        limits(&fixture.profile.with_file_name("grida-home"), 20_000, 8_000);
        let archive = format!("{MARKER}{}", "x".repeat(6_000));
        std::fs::write(fixture.primary.join("index.txt"), &archive).unwrap();
        std::fs::write(fixture.primary.join("confirmation.txt"), FRESH).unwrap();
        let mut endpoint = Endpoint::start(vec![
            reported_usage(
                Reply::Tool("read_file", r#"{"path":"index.txt"}"#),
                6_000,
                50,
            ),
            reported_usage(
                Reply::Tool("read_file", r#"{"path":"confirmation.txt"}"#),
                8_100,
                50,
            ),
            summary_reply,
            if limit_rejected {
                crate::summaries::rejected("400 Bad Request", "context_length_exceeded")
            } else {
                Reply::Finished(FINAL)
            },
        ])
        .await;
        let start = |url: &str| {
            let child = fixture
                .process(url, "serve")
                .arg("--stdio")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            crate::approvals::Stdio::from_child(child)
        };
        let mut capabilities = extension_initialize();
        for key in [WINDOW, LIFECYCLE] {
            capabilities["clientCapabilities"]["_meta"][key] = json!(1);
        }
        let mut owner = start(&endpoint.url);
        owner.request("initialize", capabilities.clone()).await;
        let created = owner
            .request(
                "session/new",
                json!({"cwd":fixture.primary,"mcpServers":[]}),
            )
            .await;
        let session = created["result"]["sessionId"].as_str().unwrap();
        let id = owner
            .send(
                "session/prompt",
                json!({"sessionId":session,"prompt":[{"type":"text","text":USER}]}),
            )
            .await;
        let first = endpoint.request().await;
        assert!(offers_tool(&first, "read_file"), "{first}");
        let confirmation = endpoint.request().await;
        assert!(offers_tool(&confirmation, "read_file"), "{confirmation}");
        let summary = endpoint.request().await;
        assert!(
            summary["tools"].as_array().is_none_or(Vec::is_empty),
            "{summary}"
        );
        let source = summary["messages"].as_array().unwrap().last().unwrap();
        assert_eq!(source["role"], "user", "{summary}");
        let source = source["content"].as_str().unwrap();
        assert!(source.contains(USER), "Missing active request: {source}");
        let observation = |prefix: &str| -> Value {
            let evidence = source
                .lines()
                .find_map(|line| line.strip_prefix(prefix))
                .unwrap_or_else(|| panic!("Missing {prefix} in {source}"));
            serde_json::from_str(evidence).unwrap()
        };
        let call = observation("Earlier tool call (history only): ");
        let result = observation("Earlier tool result (history only): ");
        assert!(call["call"].is_string(), "{call}");
        assert_eq!(call["call"], result["call"]);
        assert_eq!(call["tool"], "read_file");
        assert_eq!(call["arguments"]["value"], json!({"path":"index.txt"}));
        assert_eq!(result["status"], "succeeded");
        assert_eq!(result["truncated"], false);
        assert_eq!(result["content"], json!([{"text":archive}]));
        let following = endpoint.request().await;
        assert!(offers_tool(&following, "read_file"), "{following}");
        let messages = following["messages"].to_string();
        assert_eq!(
            following["messages"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|message| message["role"] == "user" && message["content"] == USER)
                .count(),
            1,
            "{following}"
        );
        assert_eq!(messages.contains(SUMMARY), installed);
        assert_eq!(messages.contains(MARKER), !installed);
        assert!(messages.contains(FRESH), "{following}");
        let mut events = Vec::new();
        let mut answered = false;
        while !answered
            || !events
                .iter()
                .any(|event: &Value| event["kind"] == "settled")
        {
            let frame = owner.read_frame().await;
            if frame["id"] == id {
                if limit_rejected {
                    assert_eq!(frame["error"]["data"]["kind"], "context_limit", "{frame}");
                    assert_eq!(frame["error"]["data"]["code"], "context_limit", "{frame}");
                } else {
                    assert_eq!(frame["result"]["stopReason"], "end_turn", "{frame}");
                }
                answered = true;
            }
            if let Some(event) = frame["params"]["_meta"].get(LIFECYCLE) {
                events.push(event.clone());
            }
        }
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(
            events[0]["status"],
            if limit_rejected {
                "failed"
            } else {
                "succeeded"
            }
        );
        let turn = events[0]["turnId"].as_str().unwrap();
        owner.close().await;

        // Reopen the same turn, including original observations replaced only in
        // the provider request. The private summary is a display fact if installed.
        let mut reopened = start(&endpoint.url);
        reopened.request("initialize", capabilities).await;
        let mut load = json!({"sessionId":session,"cwd":fixture.primary,"mcpServers":[],"_meta":{WINDOW:{"kind":"attach"}}});
        let attached = reopened.request("session/load", load.clone()).await;
        assert!(attached.get("result").is_some(), "{attached}");
        load["_meta"][WINDOW] = json!({"kind":"read","requestId":"after-tool"});
        let id = reopened.send("session/load", load).await;
        let mut replay = Vec::new();
        loop {
            let frame = reopened.read_frame().await;
            if frame["id"] == id {
                let turns = frame["result"]["_meta"][WINDOW]["turns"]
                    .as_array()
                    .unwrap();
                assert_eq!(turns.len(), 1);
                assert_eq!(turns[0]["turnId"], turn);
                assert_eq!(turns[0]["contextWindowTokens"], 20_000);
                assert_eq!(
                    turns[0].get("compaction").cloned(),
                    installed.then(|| json!({"summary":SUMMARY,"automatic":true}))
                );
                break;
            }
            if frame["method"] == "session/update" {
                replay.push(frame["params"]["update"].clone());
            }
        }
        let transcript = serde_json::to_string(&replay).unwrap();
        assert!(transcript.contains(USER), "{transcript}");
        assert_eq!(transcript.contains(FINAL), !limit_rejected, "{transcript}");
        assert!(transcript.contains(MARKER), "{transcript}");
        assert!(!transcript.contains(SUMMARY), "{transcript}");
        assert_eq!(
            replay
                .iter()
                .filter(|item| item["sessionUpdate"] == "tool_call")
                .count(),
            2
        );
        reopened.close().await;
        endpoint.done().await;
    }
}

#[tokio::test]
async fn persistent_pressure_does_not_repeat_compaction_for_tiny_tool_results() {
    const WINDOW: &str = "co.grida/session/transcript-window";
    const ITEMS: &str = "co.grida/session/compaction-items";
    const USER: &str = "Check the full ledger and verify its three totals.";
    const LEDGER: &str = "Original warehouse ledger.";
    const SUMMARY: &str = "The warehouse ledger lists the three totals.";
    const FINAL: &str = "All three warehouse totals are verified.";
    let fixture = crate::approvals::Fixture::new(false);
    limits(&fixture.profile.with_file_name("grida-home"), 20_000, 8_000);
    std::fs::write(
        fixture.primary.join("ledger.txt"),
        format!("{LEDGER}{}", "x".repeat(6_000)),
    )
    .unwrap();
    for (file, contents) in [
        ("east.txt", "East: 11"),
        ("west.txt", "West: 22"),
        ("north.txt", "North: 33"),
    ] {
        std::fs::write(fixture.primary.join(file), contents).unwrap();
    }
    let mut endpoint = Endpoint::start(vec![
        reported_usage(
            Reply::Tool("read_file", r#"{"path":"ledger.txt"}"#),
            6_000,
            50,
        ),
        reported_usage(
            Reply::Tool("read_file", r#"{"path":"east.txt"}"#),
            8_100,
            50,
        ),
        Reply::Finished(SUMMARY),
        reported_usage(
            Reply::Tool("read_file", r#"{"path":"west.txt"}"#),
            8_100,
            50,
        ),
        reported_usage(
            Reply::Tool("read_file", r#"{"path":"north.txt"}"#),
            8_100,
            50,
        ),
        reported_usage_answer(FINAL, 8_100, 50),
    ])
    .await;
    let url = endpoint.url.clone();
    let start = || {
        let child = fixture
            .process(&url, "serve")
            .arg("--stdio")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        crate::approvals::Stdio::from_child(child)
    };
    let mut capabilities = extension_initialize();
    for key in [WINDOW, ITEMS] {
        capabilities["clientCapabilities"]["_meta"][key] = json!(1);
    }
    let mut owner = start();
    owner.request("initialize", capabilities.clone()).await;
    let created = owner
        .request(
            "session/new",
            json!({"cwd":fixture.primary,"mcpServers":[]}),
        )
        .await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    let id = owner
        .send(
            "session/prompt",
            json!({"sessionId":session,"prompt":[{"type":"text","text":USER}]}),
        )
        .await;
    for _ in 0..2 {
        let request = endpoint.request().await;
        assert!(offers_tool(&request, "read_file"), "{request}");
    }
    let summary = endpoint.request().await;
    assert!(!offers_tool(&summary, "read_file"), "{summary}");
    assert!(summary["messages"].to_string().contains(LEDGER));
    let after_compaction = endpoint.request().await;
    for current_total in ["West: 22", "North: 33"] {
        let request = endpoint.request().await;
        assert!(
            offers_tool(&request, "read_file"),
            "a tiny tool result triggered another compaction: {request}"
        );
        assert!(request["messages"].to_string().contains(current_total));
    }
    let messages = after_compaction["messages"].to_string();
    assert!(messages.contains(USER) && messages.contains(SUMMARY));
    assert!(!messages.contains(LEDGER));
    let messages = after_compaction["messages"].as_array().unwrap();
    let current = messages
        .iter()
        .position(|message| {
            message["role"] == "tool" && message["content"].to_string().contains("East: 11")
        })
        .expect("the next provider request retains the fresh tool result");
    let call = &messages[current - 1]["tool_calls"][0];
    assert_eq!(call["function"]["name"], "read_file");
    assert_eq!(call["id"], messages[current]["tool_call_id"]);
    loop {
        let frame = owner.read_frame().await;
        if frame["id"] == id {
            assert_eq!(frame["result"]["stopReason"], "end_turn", "{frame}");
            break;
        }
    }
    owner.close().await;

    let mut reopened = start();
    reopened.request("initialize", capabilities).await;
    let mut load = json!({"sessionId":session,"cwd":fixture.primary,"mcpServers":[],"_meta":{WINDOW:{"kind":"attach"}}});
    let attached = reopened.request("session/load", load.clone()).await;
    assert!(attached.get("result").is_some(), "{attached}");
    load["_meta"][WINDOW] = json!({"kind":"read","requestId":"reopen-ledger"});
    let id = reopened.send("session/load", load).await;
    let mut replay = Vec::new();
    loop {
        let frame = reopened.read_frame().await;
        if frame["id"] == id {
            let turn = &frame["result"]["_meta"][WINDOW]["turns"][0];
            assert_eq!(turn["compactions"].as_array().unwrap().len(), 1, "{turn}");
            assert_eq!(turn["compaction"]["summary"], SUMMARY);
            break;
        }
        if frame["method"] == "session/update" {
            replay.push(frame["params"]["update"].clone());
        }
    }
    let transcript = serde_json::to_string(&replay).unwrap();
    for original in [USER, LEDGER, "East: 11", "West: 22", "North: 33", FINAL] {
        assert!(transcript.contains(original), "{transcript}");
    }
    assert_eq!(
        replay
            .iter()
            .filter(|item| item["sessionUpdate"] == "tool_call")
            .count(),
        4
    );
    reopened.close().await;
    endpoint.done().await;
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test]
async fn rejected_foreground_keeps_compaction_progress_for_the_next_queued_input() {
    const OLDER: &str = "Earlier archival requirements remain available.";
    const PROTECTED: &str = "Keep the approved proof available for the active task.";
    const REJECTED: &str = "Check this second image against the proof.";
    const NEXT: &str = "Continue reviewing the proof.";
    const FINAL: &str = "The proof review can continue.";

    let fixture = crate::approvals::Fixture::new(false);
    limits(&fixture.profile.with_file_name("grida-home"), 20_000, 8_000);
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::Finished("The archival requirements were recorded."),
            responses_usage_answer("The approved proof is still required.", 11_000),
            Reply::Finished(""),
            crate::summaries::rejected("400 Bad Request", "context_length_exceeded"),
            Reply::Finished(FINAL),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let mut owner = start_responses_fixture(&fixture, &endpoint.url);
    owner.request("initialize", extension_initialize()).await;
    let created = owner
        .request(
            "session/new",
            json!({"cwd":fixture.primary,"mcpServers":[]}),
        )
        .await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    let old_prompt = format!("{OLDER} {}", "x".repeat(40_000));
    let initial = owner
        .request(
            "session/prompt",
            json!({
                "sessionId":session,"prompt":[{"type":"text","text":old_prompt}]
            }),
        )
        .await;
    assert_eq!(initial["result"]["stopReason"], "end_turn");
    endpoint.request().await;
    let image = compaction_image();
    let with_image = |text: &str| {
        json!({"sessionId":session,"prompt":[
            {"type":"text","text":text},{"type":"image","mimeType":"image/png","data":image}
        ]})
    };
    let protected = owner.request("session/prompt", with_image(PROTECTED)).await;
    assert_eq!(protected["result"]["stopReason"], "end_turn");
    endpoint.request().await;

    // The image input enters the conversation directly. Its compactor can
    // summarize only the earlier archival text because the last turn has media.
    let rejected = owner.request("session/prompt", with_image(REJECTED)).await;
    let summary = endpoint.request().await;
    let source = summary["input"].to_string();
    assert!(summary["tools"].as_array().is_none_or(Vec::is_empty));
    assert!(source.contains(OLDER) && !source.contains(PROTECTED) && !source.contains(REJECTED));
    let failed = endpoint.request().await;
    assert!(failed["input"].to_string().contains(REJECTED));
    assert_eq!(
        rejected["error"]["data"]["code"], "context_limit",
        "{rejected}"
    );

    let queued = owner
        .request(
            "_co.grida/session/enqueue",
            prompt_request(session, "after-failed-live-compaction", NEXT),
        )
        .await;
    assert_eq!(queued["result"]["disposition"], "queued", "{queued}");
    let following = endpoint.request().await;
    let context = following["input"].to_string();
    for retained in [OLDER, PROTECTED, REJECTED, NEXT] {
        assert_eq!(
            context.matches(retained).count(),
            1,
            "missing or repeated {retained} in the next request"
        );
    }
    wait_for_stdio_compaction_idle(&mut owner, session).await;
    let settled = owner
        .request("_co.grida/session/snapshot", json!({"sessionId":session}))
        .await;
    assert_eq!(
        settled["result"]["latest"]["status"], "succeeded",
        "{settled}"
    );
    owner.close().await;
    endpoint.done().await;
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test]
async fn manual_queued_and_mid_turn_compaction_use_the_same_source_and_replacement() {
    let manual = observe_historical_compaction(CompactionEntry::Slash, None).await;
    let queued = observe_historical_compaction(CompactionEntry::BeforeTurn, None).await;
    let mid_turn = observe_historical_compaction(CompactionEntry::DuringTurn, None).await;
    assert_eq!(queued, manual);
    assert_eq!(mid_turn, manual);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test]
async fn manual_compaction_focus_preserves_the_shared_source_and_replacement() {
    const FOCUS: &str = "Keep the delivery conditions and the named proof.";
    let bare = observe_historical_compaction(CompactionEntry::Slash, None).await;
    for entry in [CompactionEntry::Start, CompactionEntry::Blocking] {
        let mut focused = observe_historical_compaction(entry, Some(FOCUS)).await;
        let input = focused["input"].as_array_mut().unwrap();
        let index = input
            .iter()
            .position(|item| item.to_string().contains(FOCUS))
            .expect("the manual provider request carries the normalized focus");
        assert_eq!(input[index]["role"], "user");
        let focus_text = input[index]["content"].as_str().unwrap();
        assert_eq!(focus_text.split_once("\n\n").unwrap().1, FOCUS);
        input.remove(index);
        assert_eq!(focused, bare);
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CompactionEntry {
    Slash,
    BeforeTurn,
    DuringTurn,
    Start,
    Blocking,
}

async fn observe_historical_compaction(entry: CompactionEntry, focus: Option<&str>) -> Value {
    const OLDER: &str = "The original shipping conditions for the archive proof.";
    const RECENT: &str = "This attached proof must stay available while we finish the shipment.";
    const RECENT_ANSWER: &str = "The approved proof marks the exact delivery window.";
    const ACTIVE: &str = "Verify the shipment details before continuing.";
    const CHECK: &str = "Shipment confirmation 17.";
    const SUMMARY: &str = "Keep the shipping conditions for the approved archive proof.";
    const FINAL: &str = "The shipment details are verified.";
    const COMPACT: &str = "co.grida/session/compact";
    let fixture = crate::approvals::Fixture::new(false);
    limits(&fixture.profile.with_file_name("grida-home"), 20_000, 8_000);
    std::fs::write(fixture.primary.join("confirmation.txt"), CHECK).unwrap();
    let image = compaction_image();
    let mut replies = vec![
        Reply::Finished("I recorded the original conditions."),
        responses_usage_answer(
            RECENT_ANSWER,
            if entry == CompactionEntry::BeforeTurn {
                8_100
            } else {
                5_000
            },
        ),
    ];
    if entry == CompactionEntry::DuringTurn {
        replies.push(Reply::ResponsesEvents(vec![
            json!({"type":"response.output_item.done","output_index":0,"item":{
                "type":"function_call","id":"fc_confirmation","call_id":"call_confirmation",
                "name":"read_file","arguments":"{\"path\":\"confirmation.txt\"}","status":"completed"
            }}),
            responses_usage(8_100),
        ]));
    }
    replies.extend([Reply::Finished(SUMMARY), Reply::Finished(FINAL)]);
    let mut endpoint =
        Endpoint::start_protocol(ProviderProtocol::Responses, replies, Some(TEST_CREDENTIAL)).await;
    let mut owner = start_responses_fixture(&fixture, &endpoint.url);
    let mut capabilities = extension_initialize();
    for key in [COMPACT, COMPACT_START] {
        capabilities["clientCapabilities"]["_meta"][key] = json!(1);
    }
    owner.request("initialize", capabilities.clone()).await;
    let created = owner
        .request(
            "session/new",
            json!({"cwd":fixture.primary,"mcpServers":[]}),
        )
        .await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    let prompt = |text: &str| json!({"sessionId":session,"prompt":[{"type":"text","text":text}]});
    let old_prompt = format!("{OLDER} {}", "Ship as originally authorized. ".repeat(125));
    let settled = owner.request("session/prompt", prompt(&old_prompt)).await;
    assert_eq!(settled["result"]["stopReason"], "end_turn", "{settled}");
    endpoint.request().await;
    let recent = owner
        .request(
            "session/prompt",
            json!({"sessionId":session,"prompt":[
                {"type":"text","text":RECENT},
                {"type":"image","mimeType":"image/png","data":image}
            ]}),
        )
        .await;
    assert_eq!(recent["result"]["stopReason"], "end_turn", "{recent}");
    let image_request = endpoint.request().await;
    let protected = image_request["input"].as_array().unwrap().last().unwrap();
    assert_eq!(protected["role"], "user");
    assert!(protected.to_string().contains("data:image/png;base64,"));
    let mut active = None;
    let mut focused_receipt = None;
    match entry {
        CompactionEntry::Slash => {
            let manual = owner.request("session/prompt", prompt("/compact")).await;
            assert_eq!(
                manual["result"]["_meta"][COMPACT]["status"], "installed",
                "{manual}"
            );
        }
        CompactionEntry::BeforeTurn => {
            let queued = owner
                .request(
                    "_co.grida/session/submit",
                    prompt_request(session, "queue-for-compaction", ACTIVE),
                )
                .await;
            assert_eq!(queued["result"]["disposition"], "queued", "{queued}");
        }
        CompactionEntry::DuringTurn => {
            active = Some(owner.send("session/prompt", prompt(ACTIVE)).await);
            let dispatch = endpoint.request().await;
            assert!(dispatch["input"].to_string().contains(OLDER));
            assert!(dispatch["input"].to_string().contains(ACTIVE));
        }
        CompactionEntry::Start | CompactionEntry::Blocking => {
            let method = if entry == CompactionEntry::Start {
                START_COMPACTION
            } else {
                "_co.grida/session/compact"
            };
            let focus = focus.expect("the private entrypoint exercises manual focus");
            let mut too_long = compact(session, "long-compaction-focus");
            too_long["instructions"] = json!("é".repeat(2_049));
            let invalid = owner.request(method, too_long).await;
            assert_eq!(
                invalid["error"]["data"], "compaction_focus_too_long",
                "{invalid}"
            );
            assert!(endpoint.requests.try_recv().is_err());

            let mut params = compact(session, "focused-compaction");
            params["instructions"] = json!(format!("  \n{focus}\t"));
            let accepted = owner.request(method, params.clone()).await;
            let state = if entry == CompactionEntry::Start {
                "admitted"
            } else {
                "installed"
            };
            assert_eq!(accepted["result"]["status"], state, "{accepted}");
            params["instructions"] = json!(focus);
            let retried = owner.request(method, params.clone()).await;
            assert_eq!(retried["result"], accepted["result"], "{retried}");
            focused_receipt = Some((method, params.clone(), accepted["result"].clone()));
            params["instructions"] = json!("Use different preservation criteria.");
            let changed = owner.request(method, params).await;
            assert_eq!(
                changed["error"]["data"], "compaction_identity_reused",
                "{changed}"
            );
            let omitted = owner
                .request(method, compact(session, "focused-compaction"))
                .await;
            assert_eq!(
                omitted["error"]["data"], "compaction_identity_reused",
                "{omitted}"
            );
        }
    }
    let summary = endpoint.request().await;
    let source = summary["input"].to_string();
    assert!(summary["tools"].as_array().is_none_or(Vec::is_empty));
    assert!(source.contains(OLDER), "{summary}");
    for excluded in [RECENT, RECENT_ANSWER, ACTIVE, "data:image/png;base64,"] {
        assert!(
            !source.contains(excluded),
            "unexpected {excluded} in the summary source"
        );
    }
    if matches!(
        entry,
        CompactionEntry::Slash | CompactionEntry::Start | CompactionEntry::Blocking
    ) {
        wait_for_stdio_compaction_idle(&mut owner, session).await;
        active = Some(owner.send("session/prompt", prompt(ACTIVE)).await);
    }
    let foreground = endpoint.request().await;
    let input = foreground["input"].as_array().unwrap();
    assert!(
        input.windows(2).any(|pair| {
            &pair[0] == protected
                && pair[1]["role"] == "assistant"
                && pair[1]["content"]
                    .as_array()
                    .is_some_and(|parts| parts.iter().any(|part| part["text"] == RECENT_ANSWER))
        }),
        "provider continuation changed the protected suffix: {foreground}"
    );
    let context = foreground["input"].to_string();
    assert!(
        context.contains(SUMMARY) && context.contains(ACTIVE),
        "{foreground}"
    );
    assert!(!context.contains(OLDER), "{foreground}");
    if let Some(focus) = focus {
        assert!(
            !context.contains(focus),
            "focus leaked into the foreground request"
        );
    }
    if entry == CompactionEntry::DuringTurn {
        assert!(
            input
                .iter()
                .any(|item| item["type"] == "function_call_output"
                    && item["call_id"] == "call_confirmation"
                    && item.to_string().contains(CHECK))
        );
    }
    if let Some(id) = active {
        loop {
            let frame = owner.read_frame().await;
            if frame["id"] == id {
                assert_eq!(frame["result"]["stopReason"], "end_turn", "{frame}");
                break;
            }
        }
    } else {
        wait_for_stdio_compaction_idle(&mut owner, session).await;
    }
    owner.close().await;
    if let Some((method, params, receipt)) = focused_receipt {
        let mut reopened = start_responses_fixture(&fixture, &endpoint.url);
        reopened.request("initialize", capabilities).await;
        let attached = reopened
            .request(
                "session/load",
                json!({"sessionId":session,"cwd":fixture.primary,"mcpServers":[]}),
            )
            .await;
        assert!(attached.get("result").is_some(), "{attached}");
        let replayed = reopened.request(method, params).await;
        assert_eq!(replayed["result"], receipt, "{replayed}");
        reopened.close().await;
    }
    // The provider script is exhausted before the reopened request.
    endpoint.done().await;
    summary
}

async fn wait_for_stdio_compaction_idle(owner: &mut crate::approvals::Stdio, session: &str) {
    timeout(WAIT, async {
        loop {
            let snapshot = owner
                .request("_co.grida/session/snapshot", json!({"sessionId":session}))
                .await;
            assert!(snapshot.get("result").is_some(), "{snapshot}");
            if snapshot["result"]["current"].is_null() && snapshot["result"]["queuedInputs"] == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test]
async fn historical_prefix_compaction_preserves_the_live_image_and_survives_reopen() {
    use base64::{Engine, engine::general_purpose::STANDARD};

    const OLD: &str = "Original specifications for the warehouse proof.";
    const RECENT: &str = "Keep the latest project instructions exactly.";
    const ACTIVE: &str = "Inspect the new visual proof.";
    const SUMMARY: &str = "The warehouse proof uses the original approved specifications.";
    const FINAL: &str = "The new visual proof matches.";
    let fixture = crate::approvals::Fixture::new(false);
    let home = fixture.profile.with_file_name("grida-home");
    limits(&home, 20_000, 8_000);
    image::RgbImage::from_pixel(30, 20, image::Rgb([17, 42, 99]))
        .save(fixture.primary.join("proof.png"))
        .unwrap();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::Finished("I recorded the original specifications."),
            Reply::Finished("I will use the latest instructions."),
            Reply::ResponsesEvents(vec![
                json!({"type":"response.output_item.done","output_index":0,"item":{
                    "type":"function_call","id":"fc_proof","call_id":"call_proof",
                    "name":"view_image","arguments":"{\"path\":\"proof.png\"}","status":"completed"
                }}),
                responses_usage(8_100),
            ]),
            Reply::Finished(SUMMARY),
            Reply::Finished(FINAL),
            Reply::Finished("The reopened chat remembers the decision."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let url = endpoint.url.clone();
    let start = || start_responses_fixture(&fixture, &url);
    let mut owner = start();
    owner.request("initialize", extension_initialize()).await;
    let created = owner
        .request(
            "session/new",
            json!({"cwd":fixture.primary,"mcpServers":[]}),
        )
        .await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    let prompt = |text: &str| json!({"sessionId":session,"prompt":[{"type":"text","text":text}]});
    let original = format!("{OLD} {}", "Supply one printed proof. ".repeat(140));
    for text in [&original, RECENT] {
        let reply = owner.request("session/prompt", prompt(text)).await;
        assert_eq!(reply["result"]["stopReason"], "end_turn", "{reply}");
        endpoint.request().await;
    }
    let id = owner.send("session/prompt", prompt(ACTIVE)).await;
    let first = endpoint.request().await;
    assert!(first["input"].to_string().contains(OLD));
    assert!(first["input"].to_string().contains(RECENT));
    let summary = endpoint.request().await;
    let source = summary["input"].to_string();
    assert!(source.contains(OLD));
    assert!(!source.contains(RECENT));
    assert!(summary["tools"].as_array().is_none_or(Vec::is_empty));
    let following = endpoint.request().await;
    let context = following["input"].to_string();
    for retained in [SUMMARY, RECENT, ACTIVE] {
        assert!(
            context.contains(retained),
            "missing {retained} in {context}"
        );
    }
    assert!(!context.contains(OLD));
    let input = following["input"].as_array().unwrap();
    assert!(
        input
            .iter()
            .any(|item| item["type"] == "function_call" && item["call_id"] == "call_proof")
    );
    let result = input
        .iter()
        .find(|item| item["type"] == "function_call_output" && item["call_id"] == "call_proof")
        .unwrap();
    let encoded = result["output"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|part| {
            part["image_url"]
                .as_str()?
                .strip_prefix("data:image/png;base64,")
        })
        .expect("the continuation receives the captured image");
    let pixels = image::load_from_memory(&STANDARD.decode(encoded).unwrap())
        .unwrap()
        .to_rgb8();
    assert_eq!(pixels.get_pixel(0, 0), &image::Rgb([17, 42, 99]));
    loop {
        let frame = owner.read_frame().await;
        if frame["id"] == id {
            assert_eq!(frame["result"]["stopReason"], "end_turn", "{frame}");
            break;
        }
    }
    owner.close().await;

    // Simulate loss of the derived context publication after the turn's
    // journal settled. The durable checkpoint is the recovery source.
    let database = fixture.state.join(grida_agent::host::DATABASE_FILE);
    let publication = |connection: &rusqlite::Connection| -> Vec<u8> {
        connection
            .query_row(
                "SELECT identity FROM context_replacements WHERE session = ?1",
                [session],
                |row| row.get(0),
            )
            .unwrap()
    };
    let connection = rusqlite::Connection::open(&database).unwrap();
    let identity = publication(&connection);
    assert_eq!(
        connection
            .execute(
                "DELETE FROM context_replacements WHERE session = ?1",
                [session]
            )
            .unwrap(),
        1
    );
    drop(connection);

    let mut reopened = start();
    reopened.request("initialize", extension_initialize()).await;
    let id = reopened
        .send(
            "session/load",
            json!({"sessionId":session,"cwd":fixture.primary,"mcpServers":[]}),
        )
        .await;
    let mut replay = String::new();
    loop {
        let frame = reopened.read_frame().await;
        if frame["id"] == id {
            assert!(frame.get("result").is_some(), "{frame}");
            break;
        }
        if let Some(text) = frame["params"]["update"]["content"]["text"].as_str() {
            replay.push_str(text);
        }
    }
    assert!(
        replay.contains(OLD) && replay.contains(RECENT) && replay.contains(FINAL),
        "{replay}"
    );
    let followup = reopened
        .request("session/prompt", prompt("Continue from the proof."))
        .await;
    assert_eq!(followup["result"]["stopReason"], "end_turn", "{followup}");
    let context = endpoint.request().await["input"].to_string();
    assert!(context.contains(SUMMARY) && context.contains(RECENT) && context.contains(FINAL));
    assert!(!context.contains(OLD));
    reopened.close().await;
    let connection = rusqlite::Connection::open(&database).unwrap();
    let count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM context_replacements WHERE session = ?1",
            [session],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 1);
    assert_eq!(publication(&connection), identity);
    endpoint.done().await;
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test]
async fn switching_models_estimates_the_new_context_instead_of_reusing_its_predecessors_usage() {
    const RECENT: &str = "Keep the new accession number.";
    const SUMMARY: &str = "Retain the original accession.";
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let original = format!("Earlier catalog notes {}", "a".repeat(8_000));
    limits(&fixture_config_home(&state), 100_000, 90_000);
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("The previous entry is preserved."),
        reported_usage_answer("Understood.", 100, 5),
        Reply::Finished(SUMMARY),
        Reply::Finished("The new accession is ready."),
    ])
    .await;
    let mut larger = crate::model_change::start(&state, &endpoint.url, "large-model").await;
    let created = larger
        .request(
            "session/new",
            json!({"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    for text in [original.as_str(), RECENT] {
        let completed = larger
            .request(
                "session/prompt",
                json!({"sessionId":session,"prompt":[{"type":"text","text":text}]}),
            )
            .await;
        assert_eq!(completed["result"]["stopReason"], "end_turn", "{completed}");
        assert_eq!(endpoint.request().await["model"], "large-model");
    }
    larger.close().await;

    limits(&fixture_config_home(&state), 2_000, 1_000);
    let mut smaller = crate::model_change::start(&state, &endpoint.url, "small-model").await;
    let inspect = smaller.request("_co.grida/config/inspect", json!({})).await;
    let reload = smaller
        .request(
            "_co.grida/config/reload",
            json!({"expectedRevision":inspect["result"]["file_revision"]}),
        )
        .await;
    assert!(reload.get("result").is_some(), "{reload}");
    let loaded = smaller
        .request(
            "session/load",
            json!({"cwd":workspace.path(),"sessionId":session,"mcpServers":[]}),
        )
        .await;
    assert!(loaded.get("result").is_some(), "{loaded}");
    let next = smaller
        .request(
            "_co.grida/session/submit",
            prompt_request(session, "after-downshift", "Next"),
        )
        .await;
    assert!(next.get("result").is_some(), "{next}");
    // Under the previous measurement this is 106 tokens. The new model has
    // never measured this chat. The original content alone exceeds 2,000.
    let summary = endpoint.request().await;
    assert_eq!(summary["model"], "small-model", "{summary}");
    assert!(summary["messages"].to_string().contains(&original));
    assert!(!summary["messages"].to_string().contains(RECENT));
    let reply = endpoint.request().await;
    assert_eq!(reply["model"], "small-model", "{reply}");
    let messages = reply["messages"].to_string();
    assert!(messages.contains(SUMMARY) && messages.contains(RECENT));
    assert!(!messages.contains(&original));
    assert_eq!(
        reply["messages"].as_array().unwrap().last().unwrap()["content"],
        "Next"
    );
    smaller.close().await;
    endpoint.done().await;
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test]
async fn inline_compaction_items_keep_live_identity_through_turn_controls_and_reopen() {
    use crate::lifecycle::{prompt_request, task_basis};

    const WINDOW: &str = "co.grida/session/transcript-window";
    const ITEMS: &str = "co.grida/session/compaction-items";
    const ORDER: &str = "co.grida/session/activity-order";
    const LIFECYCLE: &str = "co.grida/session/lifecycle";
    const UPDATES: &str = "co.grida/session/updates";
    const QUESTIONS: &str = "co.grida/session/questions";
    const ANSWER: &str = "co.grida/session/answer-question";
    const FIRST: &str = "The first archive entry is 302.";
    const SECOND: &str = "The second archive entry is 504.";
    const FINAL: &str = "Both archive entries are verified.";

    #[derive(PartialEq, Eq)]
    enum Ending {
        Settle,
        Pause,
        AnswerQuestion,
    }

    for (second, status, ending) in [
        (Reply::Finished(SECOND), "succeeded", Ending::Settle),
        (Reply::Finished(SECOND), "succeeded", Ending::Pause),
        (Reply::Stop("length"), "failed", Ending::Pause),
        (Reply::Finished(SECOND), "succeeded", Ending::AnswerQuestion),
    ] {
        let fixture = crate::approvals::Fixture::new(false);
        limits(&fixture.profile.with_file_name("grida-home"), 20_000, 8_000);
        std::fs::write(
            fixture.primary.join("first.txt"),
            format!("Archive 302. {}", "x".repeat(6_000)),
        )
        .unwrap();
        std::fs::write(
            fixture.primary.join("second.txt"),
            format!("Archive 504. {}", "y".repeat(6_000)),
        )
        .unwrap();
        std::fs::write(fixture.primary.join("first-total.txt"), "302").unwrap();
        std::fs::write(fixture.primary.join("second-total.txt"), "504").unwrap();
        let (finish, held) = tokio::sync::oneshot::channel();
        let final_reply = if ending == Ending::Pause {
            Reply::Hold("Still working.")
        } else {
            Reply::Release(FINAL, held)
        };
        let mut replies = vec![
            reported_usage(
                Reply::Tool("read_file", r#"{"path":"first.txt"}"#),
                6_000,
                50,
            ),
            reported_usage(
                Reply::Tool("read_file", r#"{"path":"first-total.txt"}"#),
                8_100,
                50,
            ),
            Reply::Finished(FIRST),
            reported_usage(
                Reply::Tool("read_file", r#"{"path":"second.txt"}"#),
                5_000,
                50,
            ),
            reported_usage(
                Reply::Tool("read_file", r#"{"path":"second-total.txt"}"#),
                8_100,
                50,
            ),
            second,
        ];
        if ending == Ending::AnswerQuestion {
            replies.push(Reply::Question("question"));
        }
        replies.push(final_reply);
        let mut endpoint = Endpoint::start(replies).await;
        let url = endpoint.url.clone();
        let start = || {
            let child = fixture
                .process(&url, "serve")
                .arg("--stdio")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            crate::approvals::Stdio::from_child(child)
        };
        let mut capabilities = extension_initialize();
        for key in [WINDOW, ITEMS, ORDER, LIFECYCLE, UPDATES, QUESTIONS, ANSWER] {
            capabilities["clientCapabilities"]["_meta"][key] = json!(1);
        }
        let mut owner = start();
        let initialized = owner.request("initialize", capabilities.clone()).await;
        assert!(initialized.get("result").is_some(), "{initialized}");
        let created = owner
            .request(
                "session/new",
                json!({"cwd":fixture.primary,"mcpServers":[]}),
            )
            .await;
        let session = created["result"]["sessionId"].as_str().unwrap();
        let submit = owner
            .send(
                "_co.grida/session/submit",
                prompt_request(session, "archives", "Check the two archive entries."),
            )
            .await;
        let mut accepted = None;
        let mut events = Vec::new();
        let mut tool_order = Vec::new();
        while accepted.is_none() || events.len() < 4 {
            let frame = owner.read_frame().await;
            if frame["id"] == submit {
                assert!(frame["error"].is_null(), "{frame}");
                accepted = frame["result"]["turnId"].as_str().map(str::to_owned);
                assert!(accepted.is_some(), "{frame}");
            }
            let params = &frame["params"];
            let meta = &params["_meta"];
            assert!(
                meta.get(LIFECYCLE).is_none(),
                "inline items cannot settle the turn: {frame}"
            );
            if params["update"]["sessionUpdate"] == "tool_call"
                && let Some(order) = meta[ORDER]["activityOrder"].as_u64()
                && tool_order.last() != Some(&order)
            {
                tool_order.push(order);
            }
            if let Some(event) = meta.get(ITEMS) {
                events.push(event.clone());
            }
        }
        let turn = accepted.unwrap();
        let items: Vec<_> = events
            .iter()
            .map(|event| {
                assert_eq!(event["turnId"], turn);
                let item = &event["item"];
                assert_eq!(item["automatic"], true);
                item
            })
            .collect();
        assert_eq!(items[0]["status"], "running");
        assert_eq!(items[1]["status"], "succeeded");
        assert_eq!(items[1]["summary"], FIRST);
        assert_eq!(items[2]["status"], "running");
        assert_eq!(items[3]["status"], status);
        if status == "succeeded" {
            assert_eq!(items[3]["summary"], SECOND);
        } else {
            assert!(items[3].get("summary").is_none());
        }
        for (start, end) in [(items[0], items[1]), (items[2], items[3])] {
            assert_eq!(start["id"], end["id"]);
            assert_eq!(start["activityOrder"], end["activityOrder"]);
            assert!(
                end["finishedAtMs"].as_u64().unwrap() >= start["startedAtMs"].as_u64().unwrap()
            );
        }
        assert_ne!(items[0]["id"], items[2]["id"]);
        let first = items[0]["activityOrder"].as_u64().unwrap();
        let second = items[2]["activityOrder"].as_u64().unwrap();
        assert_eq!(tool_order.len(), 4, "{tool_order:?}");
        assert!(tool_order[1] < first && first < tool_order[2] && tool_order[3] < second);

        // Both completion records were visible before the foreground reply.
        let opening = endpoint.request().await;
        assert!(offers_tool(&opening, "read_file"));
        let first_total = endpoint.request().await;
        assert!(offers_tool(&first_total, "read_file"));
        let first_summary = endpoint.request().await;
        assert!(!offers_tool(&first_summary, "read_file"));
        let recovered = endpoint.request().await;
        assert!(offers_tool(&recovered, "read_file"));
        let second_total = endpoint.request().await;
        assert!(offers_tool(&second_total, "read_file"));
        let second_summary = endpoint.request().await;
        assert!(!offers_tool(&second_summary, "read_file"));
        assert!(
            second_summary["messages"]
                .to_string()
                .contains("Archive 504.")
        );
        let last = endpoint.request().await;
        assert!(offers_tool(&last, "read_file"));
        let page_request = || {
            json!({
                "sessionId":session,"cwd":fixture.primary,"mcpServers":[],
                "_meta":{WINDOW:{"kind":"read","requestId":"compaction-replay"}}
            })
        };
        let turn_record = |page: Value| {
            page["result"]["_meta"][WINDOW]["turns"]
                .as_array()
                .and_then(|turns| turns.iter().find(|record| record["turnId"] == turn))
                .cloned()
                .unwrap_or_else(|| panic!("{page}"))
        };
        let settled_record = if ending == Ending::Pause {
            let running = owner
                .request("_co.grida/session/snapshot", json!({"sessionId":session}))
                .await;
            assert_eq!(running["result"]["current"]["turnId"], turn, "{running}");
            assert_eq!(
                running["result"]["current"]["disposition"], "running",
                "{running}"
            );
            let paused = owner
                .request(
                    "_co.grida/session/pause",
                    task_basis(&running["result"], session, "pause-after-compaction"),
                )
                .await;
            assert_eq!(paused["result"]["turnId"], turn, "{paused}");
            None
        } else {
            if ending == Ending::AnswerQuestion {
                let suspended = timeout(WAIT, async {
                    loop {
                        let snapshot = owner
                            .request("_co.grida/session/snapshot", json!({"sessionId":session}))
                            .await;
                        if snapshot["result"]["current"]["disposition"] == "suspended" {
                            return snapshot;
                        }
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                })
                .await
                .unwrap();
                assert_eq!(
                    suspended["result"]["current"]["turnId"], turn,
                    "{suspended}"
                );
                let pending = owner
                    .request(
                        "_co.grida/session/questions",
                        json!({"sessionId":session,"turnId":turn}),
                    )
                    .await;
                let pending = &pending["result"];
                assert_eq!(
                    pending["questions"][0]["style"], "answer_dependent",
                    "{pending}"
                );
                let answered = owner
                    .request(
                        "_co.grida/session/answer-question",
                        json!({
                            "sessionId":session,
                            "turnId":turn,
                            "requestId":"answer-after-compaction",
                            "expectedSessionRevision":suspended["result"]["sessionRevision"],
                            "expectedControlRevision":pending["controlRevision"],
                            "expectedHistoryPosition":pending["historyPosition"],
                            "waitId":pending["questions"][0]["waitId"],
                            "answer":{"kind":"text","text":"Print"}
                        }),
                    )
                    .await;
                assert_eq!(answered["result"]["turnId"], turn, "{answered}");
                endpoint.request().await;
            }
            finish.send(()).unwrap();
            let mut final_order = None;
            loop {
                let frame = owner.read_frame().await;
                let params = &frame["params"];
                let meta = &params["_meta"];
                assert!(meta.get(ITEMS).is_none(), "{frame}");
                if params["update"]["content"]["text"] == FINAL {
                    let order = meta[UPDATES]["activityOrder"]
                        .as_u64()
                        .unwrap_or_else(|| panic!("{frame}"));
                    assert!(order > second, "{frame}");
                    final_order = Some(order);
                }
                if let Some(event) = meta.get(LIFECYCLE) {
                    assert_eq!(event["kind"], "settled", "{frame}");
                    assert_eq!(event["turnId"], turn, "{frame}");
                    assert_eq!(event["status"], "succeeded", "{frame}");
                    break;
                }
            }
            let record = turn_record(owner.request("session/load", page_request()).await);
            assert_eq!(record["status"], "succeeded", "{record}");
            Some((record, final_order.expect("ordered live final answer")))
        };
        owner.close().await;

        let mut reopened = start();
        reopened.request("initialize", capabilities).await;
        let load = json!({
            "sessionId":session,"cwd":fixture.primary,"mcpServers":[],
            "_meta":{WINDOW:{"kind":"attach"}}
        });
        let attached = reopened.request("session/load", load).await;
        assert!(attached.get("result").is_some(), "{attached}");
        let request = reopened.send("session/load", page_request()).await;
        let mut replayed_final = None;
        let record = loop {
            let frame = reopened.read_frame().await;
            if frame["id"] == request {
                break turn_record(frame);
            }
            let params = &frame["params"];
            if params["update"]["content"]["text"] == FINAL {
                replayed_final = params["_meta"][WINDOW]["activityOrder"].as_u64();
            }
        };
        if let Some((settled, final_order)) = settled_record {
            assert_eq!(record, settled);
            assert_eq!(replayed_final, Some(final_order));
        }
        let replayed = record["compactions"]
            .as_array()
            .unwrap_or_else(|| panic!("{record}"));
        assert_eq!(replayed.len(), 2, "{replayed:?}");
        let latest = if status == "succeeded" { SECOND } else { FIRST };
        assert_eq!(record["compaction"]["summary"], latest, "{record}");
        for (item, observed) in replayed.iter().zip([items[1], items[3]]) {
            assert!(item.get("summary").is_none(), "{item}");
            for field in [
                "id",
                "status",
                "activityOrder",
                "startedAtMs",
                "finishedAtMs",
            ] {
                assert_eq!(item[field], observed[field], "{item}");
            }
        }
        reopened.close().await;
        endpoint.done().await;
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test]
async fn resuming_interrupted_inline_compaction_keeps_the_original_activity() {
    const WINDOW: &str = "co.grida/session/transcript-window";
    const ITEMS: &str = "co.grida/session/compaction-items";
    const LIFECYCLE: &str = "co.grida/session/lifecycle";
    const ARCHIVE: &str = "Archive entry 302.";
    let fixture = crate::approvals::Fixture::new(false);
    limits(&fixture.profile.with_file_name("grida-home"), 20_000, 8_000);
    std::fs::write(
        fixture.primary.join("index.txt"),
        format!("{ARCHIVE} {}", "x".repeat(6_000)),
    )
    .unwrap();
    std::fs::write(fixture.primary.join("confirmation.txt"), "Confirmed 302.").unwrap();
    let mut endpoint = Endpoint::start(vec![
        reported_usage(
            Reply::Tool("read_file", r#"{"path":"index.txt"}"#),
            6_000,
            50,
        ),
        reported_usage(
            Reply::Tool("read_file", r#"{"path":"confirmation.txt"}"#),
            8_100,
            50,
        ),
        Reply::Hold("Unfinished summary."),
        Reply::Finished("The archive entry is verified."),
    ])
    .await;
    let child = fixture
        .process(&endpoint.url, "serve")
        .arg("--stdio")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut owner = crate::approvals::Stdio::from_child(child);
    let mut capabilities = extension_initialize();
    for key in [WINDOW, ITEMS, LIFECYCLE] {
        capabilities["clientCapabilities"]["_meta"][key] = json!(1);
    }
    let initialized = owner.request("initialize", capabilities).await;
    assert!(initialized.get("result").is_some(), "{initialized}");
    let created = owner
        .request(
            "session/new",
            json!({"cwd":fixture.primary,"mcpServers":[]}),
        )
        .await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    let submit = owner
        .send(
            "_co.grida/session/submit",
            prompt_request(session, "archives", "Check the archive entry."),
        )
        .await;
    let mut turn = None;
    let mut started = None;
    while turn.is_none() || started.is_none() {
        let frame = owner.read_frame().await;
        if frame["id"] == submit {
            turn = Some(frame["result"]["turnId"].as_str().unwrap().to_owned());
        }
        if let Some(event) = frame["params"]["_meta"].get(ITEMS) {
            assert_eq!(event["item"]["status"], "running", "{event}");
            started = Some(event.clone());
        }
    }
    let turn = turn.unwrap();
    let started = started.unwrap();
    assert_eq!(started["turnId"], turn, "{started}");
    let item = &started["item"]["id"];
    endpoint.request().await;
    endpoint.request().await;
    let summary = endpoint.request().await;
    assert!(!offers_tool(&summary, "read_file"), "{summary}");
    let running = owner
        .request("_co.grida/session/snapshot", json!({"sessionId":session}))
        .await;
    let paused = owner
        .request(
            "_co.grida/session/pause",
            task_basis(&running["result"], session, "pause-inline-summary"),
        )
        .await;
    assert_eq!(paused["result"]["turnId"], turn, "{paused}");
    let snapshot = timeout(WAIT, async {
        loop {
            let snapshot = owner
                .request("_co.grida/session/snapshot", json!({"sessionId":session}))
                .await;
            let current = &snapshot["result"]["current"];
            if current["disposition"] == "suspended" {
                return snapshot["result"].clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let resume = owner
        .send(
            "_co.grida/session/resume",
            json!({
                "task":task_basis(&snapshot,session,"resume-inline-summary"),
                "expectedEpoch":snapshot["current"]["epoch"],
                "expectedJournalPosition":snapshot["current"]["journalPosition"],
            }),
        )
        .await;
    let mut accepted = false;
    let mut settled = false;
    while !accepted || !settled {
        let frame = owner.read_frame().await;
        if frame["id"] == resume {
            assert_eq!(frame["result"]["turn"]["turnId"], turn, "{frame}");
            accepted = true;
        }
        let meta = &frame["params"]["_meta"];
        if let Some(event) = meta.get(ITEMS) {
            assert_eq!(&event["item"]["id"], item, "{event}");
            assert_eq!(event["item"]["status"], "failed", "{event}");
        }
        if let Some(event) = meta.get(LIFECYCLE) {
            assert_eq!(event["kind"], "settled", "{event}");
            assert_eq!(event["turnId"], turn, "{event}");
            assert_eq!(event["status"], "succeeded", "{event}");
            settled = true;
        }
    }
    let foreground = endpoint.request().await;
    assert!(offers_tool(&foreground, "read_file"), "{foreground}");
    assert!(foreground["messages"].to_string().contains(ARCHIVE));

    let page = owner
        .request(
            "session/load",
            json!({
                "sessionId":session, "cwd":fixture.primary,"mcpServers":[],
                "_meta":{WINDOW:{"kind":"read","requestId":"resumed-compaction"}},
            }),
        )
        .await;
    let turns = page["result"]["_meta"][WINDOW]["turns"].as_array().unwrap();
    let record = turns
        .iter()
        .find(|record| record["turnId"] == turn)
        .unwrap();
    let items = record["compactions"].as_array().unwrap();
    assert_eq!(items.len(), 1, "{items:?}");
    assert_eq!(&items[0]["id"], item, "{items:?}");
    assert_eq!(items[0]["status"], "failed", "{items:?}");
    assert!(record.get("compaction").is_none(), "{record}");
    owner.close().await;
    endpoint.done().await;
}
