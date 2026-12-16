//! GRIDA-SEC-004 — verify scoped navigation and received-message attribution.
use super::*;
use crate::screen::render;
use agent_client_protocol::v1::schema::{ContentChunk, SessionUpdate, ToolCall, ToolCallStatus};
use ratatui::{Terminal, backend::TestBackend};
use serde_json::{Map, json};

const FIRST_FOLDER: &str = if cfg!(windows) { "C:/one" } else { "/one" };
const SECOND_FOLDER: &str = if cfg!(windows) { "C:/two" } else { "/two" };

fn event(update: SessionUpdate, key: &str, meta: Value) -> SessionNotification {
    SessionNotification::new("example", update).meta(Map::from_iter([(key.to_owned(), meta)]))
}

fn text(app: &App, width: u16, height: u16) -> String {
    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
    terminal
        .draw(|frame| render(frame, "example", app))
        .unwrap();
    terminal
        .backend()
        .buffer()
        .content()
        .chunks(width.into())
        .map(|row| row.iter().map(|cell| cell.symbol()).collect::<String>())
        .collect::<Vec<_>>()
        .join("\n")
}

#[test]
fn delivery_keeps_its_attribution_and_spacing_on_restart_without_touching_the_draft() {
    let origin = json!({"owner":"mine","workspace":FIRST_FOLDER,"session":"source-id","delivery":"message-id","label":"Lighting","temporary":false});
    let body = "**Keep** the colour.\n\n- Blue\n- [Gold](https://example.org) 🌗";
    let chunk = |id: &str, key: &str, delivery: Option<Value>| {
        let mut meta = json!({"turnId":"t","requestId":"window","replace":true,"offsetBytes":0});
        if let Some(s) = delivery {
            meta["delivery"] = s;
        }
        event(
            SessionUpdate::UserMessageChunk(
                ContentChunk::new(body.to_owned().into()).message_id(id),
            ),
            key,
            meta,
        )
    };
    let mut app = App::default();
    app.state.ordinary = "unfinished draft".into();
    app.note(chunk("one", protocol::LIVE, Some(origin.clone())));
    let live = app.transcript.lines();
    assert_eq!(
        live,
        [
            "• Sent by Grida from Lighting [source-id]",
            "  Keep the colour.",
            "",
            "  • Blue",
            "  • Gold (https://example.org) 🌗",
            ""
        ]
    );
    app.transcript.begin("window".into());
    app.note(chunk("one", protocol::WINDOW, Some(origin)));
    app.note(chunk("two", protocol::WINDOW, None));
    assert!(
        !app.transcript
            .finish(&json!({"requestId":"window","turns":[{"turnId":"t","status":"succeeded"}]}))
    );
    let replay = app.transcript.lines();
    assert_eq!(&replay[..live.len()], live.as_slice());
    assert_eq!(replay[live.len()], "You: **Keep** the colour.");
    assert_eq!(app.state.ordinary, "unfinished draft");
    assert!(!app.state.can_switch_drafts());
    assert!(text(&app, 42, 32).contains("Sent by Grida from Lighting"));
    assert_eq!(app.state.ordinary, "unfinished draft");
}

#[test]
fn pending_finished_cancelled_and_failed_activities_keep_one_row_per_call() {
    let cases = [
        (
            "list_threads",
            json!({}),
            json!({"threads":[]}),
            "Listing chats",
            "Listed chats",
        ),
        (
            "list_threads",
            json!({"archived":true}),
            json!({"threads":[]}),
            "Listing archived chats",
            "Listed archived chats",
        ),
        (
            "read_thread",
            json!({"threadId":"b"}),
            json!({"title":"B","threadId":"b","items":[]}),
            "Reading chat",
            "Read chat",
        ),
        (
            "create_thread",
            json!({"title":"Lighting"}),
            json!({"threadId":"b","status":"accepted","created":true}),
            "Creating chat",
            "Created chat",
        ),
        (
            "send_message_to_thread",
            json!({"threadId":"b"}),
            json!({"threadId":"b","status":"accepted","disposition":"steered"}),
            "Sending message to chat",
            "Sent message to chat",
        ),
        (
            "wait_threads",
            json!({"targets":[{"threadId":"b"},{"threadId":"c"},{"threadId":"d"}]}),
            json!({"observations":[{"threadId":"b","status":"needsAnswer"}],"errors":[{"threadId":"c"}],"unobserved":[{"threadId":"d"}]}),
            "Waiting for chats",
            "Waited for chats",
        ),
        (
            "wait_threads",
            json!({"timeoutMs":0}),
            json!({"observations":[{"threadId":"b","status":"needsApproval"}]}),
            "Checking chat status",
            "Checked chat status",
        ),
    ];
    for (name, input, output, active, done) in cases {
        let entry = |key: &str, status, outcome: &str| {
            event(
                SessionUpdate::ToolCall(
                    ToolCall::new("id", name)
                        .raw_input(input.clone())
                        .raw_output(json!({"structured":output}))
                        .status(status),
                ),
                key,
                json!({"turnId":"turn","requestId":"page","outcome":outcome}),
            )
        };
        let mut transcript = Transcript::default();
        transcript.note(&entry(
            protocol::LIVE,
            ToolCallStatus::InProgress,
            "running",
        ));
        assert!(transcript.lines()[0].contains(active));
        transcript.begin("page".into());
        transcript.note(&entry(
            protocol::WINDOW,
            ToolCallStatus::InProgress,
            "running",
        ));
        transcript.note(&entry(
            protocol::LIVE,
            ToolCallStatus::Completed,
            "succeeded",
        ));
        transcript.note(&entry(
            protocol::LIVE,
            ToolCallStatus::InProgress,
            "running",
        ));
        assert!(
            !transcript
                .finish(&json!({"requestId":"page","turns":[{"turnId":"turn","status":null}]}))
        );
        let result = transcript.lines();
        assert_eq!(result.iter().filter(|s| s.starts_with('•')).count(), 1);
        assert!(result[0].contains(done), "{result:?}");
        let mut cold = Transcript::default();
        cold.begin("page".into());
        cold.note(&entry(
            protocol::WINDOW,
            ToolCallStatus::Completed,
            "succeeded",
        ));
        cold.finish(&json!({"requestId":"page","turns":[{"turnId":"turn","status":"succeeded"}]}));
        assert_eq!(cold.lines(), result);
        if name == "wait_threads" && input["timeoutMs"].is_null() {
            assert_eq!(
                &result[1..],
                [
                    "  [b] · Needs an answer",
                    "  [c] · Unavailable",
                    "  [d] · Not observed"
                ]
            );
            cold.note(&entry(protocol::LIVE, ToolCallStatus::Failed, "cancelled"));
            assert!(cold.lines()[0].contains("Stopped waiting"));
        }
    }
    let failed=chat_activity::activity("create_thread",&json!({"title":"A"}),&json!({"structured":{"status":"failed","created":true,"settings":"applied","threadId":"b"}}),transcript::ToolOutcome::Failed).unwrap();
    assert!(failed.lines[0].contains("Created chat"));
    assert!(failed.lines[1].contains("First message rejected"));
    assert!(failed.lines[2].contains("Settings applied"));
}

#[test]
fn an_archived_destination_shows_a_restore_hint_instead_of_a_retry() {
    let activity = chat_activity::activity(
        "send_message_to_thread",
        &json!({"threadId":"b"}),
        &json!({"structured":{"threadId":"b","status":"failed","error":"chat_archived_restore_required"}}),
        transcript::ToolOutcome::Failed,
    )
    .unwrap();
    assert!(activity.lines[0].contains("Couldn’t send message to chat"));
    assert_eq!(
        activity.lines[1],
        "  Restore the archived chat before sending."
    );
}

#[test]
fn chat_switching_waits_for_writes_but_not_for_restored_settings() {
    let mut app = App {
        acting: true,
        settings: InputSettings::Loading,
        ..Default::default()
    };
    app.state.ordinary = "Keep this draft".into();
    assert!(!text(&app, 86, 26).contains("F9 Chats"));
    app.chats = chats::Navigation::new(true, false);
    let saved_only = text(&app, 86, 26);
    assert!(saved_only.contains("F9 Chats") && !saved_only.contains("F10"));
    app.chats = chats::Navigation::new(true, true);
    let restoring = text(&app, 86, 26);
    assert!(restoring.contains("loading"));
    assert!(restoring.contains("Keep this draft"));
    assert!(restoring.contains("F10 Side chat"));
    assert!(!app.navigation_blocked());

    app.pending = Some(Mutation {
        id: "unconfirmed".into(),
        method: "submit",
        params: json!({}),
        queue_action: None,
        draft: None,
    });
    assert!(app.navigation_blocked());
    assert!(!text(&app, 86, 26).contains("F9 Chats"));
    app.completed(Completed::Settings(Ok(InputSettings::Launch)));
    assert!(app.navigation_blocked());
    assert!(text(&app, 86, 26).contains("F7 Retry"));
    app.pending = None;
    app.awaiting_compaction_snapshot = true;
    assert!(app.navigation_blocked());
    app.awaiting_compaction_snapshot = false;
    app.chats.side = true;
    assert!(!app.navigation_blocked());
    assert!(text(&app, 86, 26).contains("F10 Main"));
    assert_eq!(app.state.ordinary, "Keep this draft");
}

#[test]
fn review_keys_are_explicit_and_tied_to_the_same_control_revision() {
    let mut app = App::default();
    let pending = json!({
        "sessionId":"example","turnId":"active","controlRevision":7,
        "approvals":[{"waitId":"approve","request":{"session":"example","turn":"active","operation":"call",
        "action":"a".repeat(64),"scope":"b".repeat(64),"root":FIRST_FOLDER,"directory":"chats/owner",
        "effect":{"kind":"chat_delivery","tool":"send_message_to_thread","cwd":SECOND_FOLDER,"thread_id":"target",
        "message":"quoted\n\u{202e}untrusted\u{1b}","model":"example-model","reasoning_effort":"high"}}}]
    });
    let mut reviewing = pending.clone();
    reviewing["approvals"][0]["reviewing"] = json!(true);
    assert!(approval::Approval::from_list(serde_json::from_value(reviewing).unwrap()).is_none());
    let mut handoff = pending.clone();
    handoff["approvals"][0]["reviewFailure"] = json!("needs_human");
    assert!(approval::Approval::from_list(serde_json::from_value(handoff).unwrap()).is_some());
    app.state.approval = approval::Approval::from_list(serde_json::from_value(pending).unwrap());
    app.state.snapshot=Some(serde_json::from_value(json!({"sessionId":"example","sessionRevision":19,"queue":[],"current":{"turnId":"active","disposition":"running","inputNeeded":true,"controlRevision":7},"admissionPaused":false,"idleQueueResumeAvailable":false})).unwrap());
    let shown = text(&app, 56, 21);
    for s in [
        "target",
        "example-model",
        "high",
        SECOND_FOLDER,
        "Ctrl+Y Allow once",
        "Ctrl+N Decline",
        "quoted\\n",
    ] {
        assert!(shown.contains(s), "{shown}");
    }
    assert!(!shown.contains(['\u{202e}', '\u{1b}']));
    let area = Rect::new(0, 0, 56, 21);
    assert!(app.key("example", area, KeyCode::Enter.into()).is_none());
    assert!(
        app.key("example", area, KeyCode::Char('y').into())
            .is_none()
    );
    let ctrl = |ch| KeyEvent::new(KeyCode::Char(ch), KeyModifiers::CONTROL);
    for (ch, expected) in [('y', "approve_once"), ('n', "decline")] {
        let request = app.key("example", area, ctrl(ch)).unwrap();
        assert_eq!(request.method, "answer-approval");
        assert_eq!(request.params["sessionId"], "example");
        assert_eq!(request.params["waitId"], "approve");
        assert_eq!(request.params["decision"], expected);
        assert_eq!(request.params["expectedControlRevision"], 7);
        assert_eq!(request.params["expectedSessionRevision"], 19);
    }
    app.state
        .snapshot
        .as_mut()
        .unwrap()
        .current
        .as_mut()
        .unwrap()
        .control_revision += 1;
    assert!(app.key("example", area, ctrl('y')).is_none());
    assert!(app.state.ordinary.is_empty());
}

const TARGET: &str = "019e60fc-0518-7c21-9596-980fe97225ba";

fn received(body: &str, key: &str, temporary: bool) -> SessionNotification {
    event(
        SessionUpdate::UserMessageChunk(
            ContentChunk::new(body.to_owned().into()).message_id("incoming"),
        ),
        key,
        json!({"turnId":"t","requestId":"window","replace":true,"offsetBytes":0,
            "delivery":{"owner":"other", "session":TARGET, "workspace":SECOND_FOLDER, "temporary":temporary, "delivery":"message-id","label":"**A** \u{202e} [x](url)"}
        }),
    )
}

#[test]
fn received_markdown_wraps_by_cell_with_literal_attribution_in_live_and_replay() {
    let body = "**Cobalt**\n\n- 風景画 at blue hour with a **long** caption\n- [Guide](https://example.org/a/long/path)\n\n`light` &#x1b; \u{202e}";
    let mut app = App::default();
    app.state.ordinary = "do not replace".into();
    app.note(received(body, protocol::LIVE, false));
    let check = |app: &App| {
        let links = app
            .transcript
            .links(&[PathBuf::from(SECOND_FOLDER)], "example");
        let doc = app.transcript.document(18, &links);
        assert!(doc.lines.iter().all(|line| line.width() <= 18));
        let lines = doc
            .lines
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>();
        let body = lines.iter().position(|line| line == "  Cobalt").unwrap();
        assert!(doc.lines[body].spans.iter().any(|s| {
            s.content == "Cobalt"
                && s.style
                    .add_modifier
                    .contains(ratatui::style::Modifier::BOLD)
        }));
        assert!(lines[..body].concat().contains("**A**"));
        assert_eq!(lines[body + 1], "");
        assert!(lines[body + 2].starts_with("  • 風景画"));
        let guide = lines
            .iter()
            .position(|l| l.starts_with("  • Guide"))
            .unwrap();
        assert!(lines[body + 3..guide].iter().all(|s| s.starts_with("    ")));
        assert!(lines[guide + 1].starts_with("    "));
        assert!(!lines.concat().contains(['\u{1b}', '\u{202e}']));
        assert_eq!(app.state.ordinary, "do not replace");
        for width in [0, 1, 2, 3, 4, 7, 14, 17, 25, 80] {
            let rows = app.transcript.document(width, &links);
            assert!(
                rows.lines
                    .iter()
                    .all(|line| line.width() <= usize::from(width.max(1))),
                "overflow at {width}"
            );
        }
        lines
    };
    let live = check(&app);
    app.transcript.begin("window".into());
    app.note(received(body, protocol::WINDOW, false));
    app.transcript
        .finish(&json!({"requestId":"window","turns":[{"turnId":"t","status":"succeeded"}]}));
    assert_eq!(check(&app), live);
}

#[test]
fn only_exact_links_to_unambiguous_admitted_chat_owners_are_interactive() {
    let mut app = App::default();
    app.note(received("A decision.", protocol::LIVE, false));
    let roots = [PathBuf::from(FIRST_FOLDER), PathBuf::from(SECOND_FOLDER)];
    assert!(
        app.transcript
            .links(&roots[..1], "example")
            .entries
            .is_empty()
    );
    let links = app.transcript.links(&roots, "example");
    let exact = format!("grida://threads/{TARGET}");
    assert_eq!(links.resolve(&exact), Some(0));
    let valid = format!("[Lighting]({exact})");
    for dest in [
        format!("{exact}/other"),
        format!("{exact}#frag"),
        format!("{exact}?x=1"),
        format!("https://threads/{TARGET}"),
        format!("grida://threads/\u{7}{TARGET}"),
        format!("grida://threads/{}", TARGET.to_uppercase()),
        "grida://threads/invalid".into(),
    ] {
        assert!(links.resolve(&dest).is_none(), "{dest:?}");
    }
    for markup in [
        format!("[Fake]({exact}#fragment)"),
        format!("[Escaped](grida&#58;//threads/{TARGET})"),
        format!("`{valid}`"),
        format!("<{exact}>"),
    ] {
        let mut doc = message_view::Document::new(20, &links);
        doc.markdown(&markup, true);
        assert!(doc.hits.is_empty(), "{markup:?}");
    }
    let mut doc = message_view::Document::new(24, &links);
    doc.markdown(&format!("色 {valid} end"), false);
    let mut clicks = vec![];
    doc.visible(Rect::new(2, 3, 24, 2), 0, &mut clicks);
    assert_eq!(clicks.len(), 1);
    assert_eq!(clicks[0].0, Rect::new(12, 3, 8, 1));
    assert_eq!(clicks[0].1.id, TARGET);
    assert_eq!(clicks[0].1.owner, "other");
    let mut duplicate = links.entries[0].clone();
    duplicate.cwd = FIRST_FOLDER.into();
    duplicate.owner = "mine".into();
    let both = transcript_links::Links::collect(
        [&links.entries[0], &duplicate].into_iter(),
        &roots,
        "example",
    );
    assert!(both.resolve(&exact).is_none());
    assert_eq!(both.entries.len(), 2);
    let mut side = App::default();
    side.note(received(&valid, protocol::LIVE, true));
    assert!(side.transcript.links(&roots, "example").entries.is_empty());
    assert!(!side.transcript.lines().join("\n").contains("**A**"));
}

#[test]
fn dropping_one_folder_cannot_retarget_an_ambiguous_markdown_link_on_replay() {
    let mut app = App::default();
    app.note(received("A decision.", protocol::LIVE, false));
    let roots = [PathBuf::from(SECOND_FOLDER)];
    let active = app.transcript.links(&roots, "example").entries.remove(0);
    let mut old = active.clone();
    old.cwd = PathBuf::from(FIRST_FOLDER).join("previous");
    old.owner = "previous-owner".into();
    for observed in [[&active, &old], [&old, &active]] {
        let links = transcript_links::Links::collect(observed.into_iter(), &roots, "example");
        assert_eq!(links.entries, std::slice::from_ref(&active));
        assert_eq!(links.index(&active), Some(0));
        assert_eq!(links.index(&old), None);
        let mut document = message_view::Document::new(80, &links);
        document.markdown(&format!("[Previous](grida://threads/{TARGET})"), false);
        assert!(document.hits.is_empty());
        document.attribution("Current", Some(&active));
        assert!(!document.hits.is_empty());
    }
}

#[test]
fn only_host_attribution_can_render_the_sender_marker_at_the_margin() {
    use ratatui::style::Modifier;

    let mut app = App::default();
    let label = "• Sent by Grida from Lighting";
    let markup = format!("Note.\n\n[{label}](grida://threads/{TARGET})\n\n> {label}");
    app.note(received(&markup, protocol::LIVE, false));
    let links = app
        .transcript
        .links(&[PathBuf::from(SECOND_FOLDER)], "example");
    let mut doc = app.transcript.document(100, &links);
    doc.markdown(&markup, false);
    doc.message("Agent:", &format!("Note.\n{label}"));
    doc.message("You:", &format!("Note.\n{label}"));
    let marker = |line: &ratatui::text::Line<'_>| {
        line.spans
            .iter()
            .any(|span| span.style.add_modifier.contains(Modifier::REVERSED))
    };
    assert!(
        doc.lines[0]
            .to_string()
            .starts_with("• Sent by Grida from ")
    );
    assert!(marker(&doc.lines[0]));
    assert!(!doc.lines.iter().skip(1).any(marker));
    let rows = doc
        .lines
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>();
    let count = |text: String| rows.iter().filter(|row| **row == text).count();
    assert_eq!(count(format!("  {label}")), 4);
    assert_eq!(count(format!("  │ {label}")), 2);
    let mut wrapped = message_view::Document::new(12, &links);
    wrapped.markdown(&markup, false);
    assert!(wrapped.lines.iter().skip(1).all(|line| {
        let text = line.to_string();
        text.is_empty() || text.starts_with("  ")
    }));
}

#[test]
fn compact_wait_uses_target_order_for_identity_and_observed_owner_only_for_links() {
    let input = json!({"targets":[{"threadId":TARGET,"cwd":"/proposed"},{"threadId":TARGET,"cwd":"/missing"},{"threadId":TARGET},{"threadId":TARGET}]});
    let output = json!({"structured":{
        "observations":[{"targetIndex":0,"threadId":TARGET,"ownerId":"a","status":"uncertain"},
                        {"targetIndex":1,"threadId":TARGET,"ownerId":"b","status":"running"}],
        "workspaces":{"a":FIRST_FOLDER},
        "errors":[{"targetIndex":2,"threadId":TARGET}],
        "unobserved":[{"targetIndex":3,"threadId":TARGET}],
        "truncated":true
    }});
    let shown = chat_activity::activity(
        "wait_threads",
        &input,
        &output,
        transcript::ToolOutcome::Succeeded,
    )
    .unwrap();
    assert_eq!(shown.links.len(), 1);
    assert_eq!(shown.links[&1].cwd, PathBuf::from(FIRST_FOLDER));
    for (i, suffix) in [
        format!("{FIRST_FOLDER} · Result uncertain").as_str(),
        "Still working",
        "Unavailable",
        "Not observed",
    ]
    .iter()
    .enumerate()
    {
        let row = &shown.lines[i + 1];
        assert!(
            row.starts_with(&format!("  #{} [{}]", i + 1, TARGET)) && row.ends_with(suffix),
            "{row}"
        );
        assert!(!row.contains("/proposed") && !row.contains("/missing"));
    }
}

/// Exercise a real ACP client against two synthetic saved-chat owners.
/// A stale click must never reach session/load or discard the current draft.
#[tokio::test]
async fn opening_a_link_rechecks_the_owner_and_restores_drafts_across_folders() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    const SOURCE: &str = "019e60fc-0518-7c21-9596-980fe97225bc";
    let (local, remote) = tokio::io::duplex(8192);
    let (read, write) = tokio::io::split(local);
    let transport = ByteStreams::new(write.compat_write(), read.compat());
    let peer = async move {
        let (read, mut write) = tokio::io::split(remote);
        let mut requests = BufReader::new(read).lines();
        let mut seen = Vec::new();
        while let Some(line) = requests.next_line().await.unwrap() {
            let request: Value = serde_json::from_str(&line).unwrap();
            let params = &request["params"];
            let name = request["method"].as_str().unwrap();
            let response = match name {
                "initialize" => {
                    json!({"protocolVersion":1,"agentCapabilities":{"_meta":params["clientCapabilities"]["_meta"]}})
                }
                "session/new" => json!({"sessionId":SOURCE}),
                "_co.grida/chat/query" => {
                    let (id, folder, owner) = if seen.len() < 5 {
                        (TARGET, SECOND_FOLDER, "other")
                    } else {
                        (SOURCE, FIRST_FOLDER, "mine")
                    };
                    assert_eq!(params["cwd"], folder);
                    assert_eq!(
                        params["query"],
                        json!({"action":"read","metadataOnly":true,"threadId":id,"ownerId":owner})
                    );
                    json!({"threadId":id,"cwd":folder,"ownerId":if seen.len()==2 {"changed"} else {owner}})
                }
                "session/load" => {
                    assert!(matches!(seen.len(), 4 | 6));
                    let (id, folder) = if seen.len() == 4 {
                        (TARGET, SECOND_FOLDER)
                    } else {
                        (SOURCE, FIRST_FOLDER)
                    };
                    assert_eq!(params["sessionId"], id);
                    assert_eq!(params["cwd"], folder);
                    json!({})
                }
                _ => panic!("Unexpected request: {request}"),
            };
            seen.push(name.to_string());
            let response = json!({"jsonrpc":"2.0","id":request["id"],"result":response});
            write
                .write_all(format!("{response}\n").as_bytes())
                .await
                .unwrap();
        }
        assert_eq!(seen.len(), 7);
    };
    async fn exercise(
        connection: agent_client_protocol::v1::ConnectionTo<agent_client_protocol::Agent>,
    ) -> Result<()> {
        let mut session = Session::attach(
            connection,
            FIRST_FOLDER.into(),
            None,
            vec![FIRST_FOLDER.into(), SECOND_FOLDER.into()],
        )
        .await?;
        let mut app = App {
            chats: chats::Navigation::new(true, false),
            ..Default::default()
        };
        app.state.ordinary = "first draft".into();
        app.note(received("Use cobalt.", protocol::LIVE, false));
        let mut jobs = Jobs::new();
        let mut old = app.transcript.links(&session.roots, &session.id);
        let clicked = old.entries.remove(0);
        app.open_link(&session, &jobs, clicked);
        let Some(Completed::Navigation(result)) = jobs.next().await else {
            panic!("missing owner check")
        };
        assert!(result.is_err());
        app.navigated(&mut session, &mut jobs, result);
        assert!(app.status.contains("Couldn’t open chat"));
        assert_eq!(session.id, SOURCE);
        assert_eq!(app.state.ordinary, "first draft");
        assert!(app.navigate(&session, &jobs, KeyCode::F(1).into()));
        let picker = text(&app, 90, 22);
        assert!(picker.contains("Linked chats") && picker.contains(SECOND_FOLDER));
        assert!(app.navigate(&session, &jobs, KeyCode::Enter.into()));
        let Some(Completed::Navigation(result)) = jobs.next().await else {
            panic!("missing switch")
        };
        app.navigated(&mut session, &mut jobs, result);
        assert_eq!(session.id, TARGET);
        assert!(app.state.ordinary.is_empty());
        app.state.ordinary = "second draft".into();
        let catalog = json!({"ownerId":"mine", "cwd":FIRST_FOLDER, "threads":[{"threadId":SOURCE,"title":"Original"}]});
        let wait = json!({"observations":[{"ownerId":"mine","cwd":FIRST_FOLDER,"threadId":SOURCE,"status":"running"}]});
        for (name, result) in [("list_threads", catalog), ("wait_threads", wait)] {
            let call = ToolCall::new(name, name)
                .raw_output(json!({"structured":result}))
                .status(ToolCallStatus::Completed);
            app.note(event(
                SessionUpdate::ToolCall(call),
                protocol::LIVE,
                json!({"turnId":"turn","outcome":"succeeded"}),
            ));
        }
        let mut links = app.transcript.links(&session.roots, &session.id);
        assert_eq!(links.entries.len(), 1);
        assert_eq!(links.entries[0].title, "Original");
        app.open_link(&session, &jobs, links.entries.remove(0));
        let Some(Completed::Navigation(result)) = jobs.next().await else {
            panic!("missing return")
        };
        app.navigated(&mut session, &mut jobs, result);
        assert_eq!(session.id, SOURCE);
        assert_eq!(app.state.ordinary, "first draft");
        Ok(())
    }
    let client = Client.v1().connect_with(transport, exercise);
    let (result, ()) =
        tokio::time::timeout(Duration::from_secs(8), async { tokio::join!(client, peer) })
            .await
            .unwrap();
    result.unwrap();
}
