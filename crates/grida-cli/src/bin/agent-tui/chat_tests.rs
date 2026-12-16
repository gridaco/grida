//! GRIDA-SEC-004 — verify scoped navigation and received-message attribution.
use super::*;
use crate::screen::render;
use agent_client_protocol::v1::schema::{ContentChunk, SessionUpdate, ToolCall, ToolCallStatus};
use ratatui::{Terminal, backend::TestBackend};
use serde_json::{Map, json};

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
    let origin = json!({"owner":"mine","workspace":"/one","session":"source-id","delivery":"message-id","label":"Lighting","temporary":false});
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
            "  **Keep** the colour.",
            "  ",
            "  - Blue",
            "  - [Gold](https://example.org) 🌗",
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
    let failed=chat_activity::lines("create_thread",&json!({"title":"A"}),&json!({"structured":{"status":"failed","created":true,"settings":"applied","threadId":"b"}}),transcript::ToolOutcome::Failed).unwrap();
    assert!(failed[0].contains("Created chat"));
    assert!(failed[1].contains("First message rejected"));
    assert!(failed[2].contains("Settings applied"));
}

#[test]
fn an_archived_destination_shows_a_restore_hint_instead_of_a_retry() {
    let lines = chat_activity::lines(
        "send_message_to_thread",
        &json!({"threadId":"b"}),
        &json!({"structured":{"threadId":"b","status":"failed","error":"chat_archived_restore_required"}}),
        transcript::ToolOutcome::Failed,
    )
    .unwrap();
    assert!(lines[0].contains("Couldn’t send message to chat"));
    assert_eq!(lines[1], "  Restore the archived chat before sending.");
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
        "action":"a".repeat(64),"scope":"b".repeat(64),"root":"/one","directory":"chats/owner",
        "effect":{"kind":"chat_delivery","tool":"send_message_to_thread","cwd":"/two","thread_id":"target",
        "message":"quoted\n\u{202e}untrusted\u{1b}","model":"example-model","reasoning_effort":"high"}}}]
    });
    app.state.approval = approval::Approval::from_list(serde_json::from_value(pending).unwrap());
    app.state.snapshot=Some(serde_json::from_value(json!({"sessionId":"example","sessionRevision":19,"queue":[],"current":{"turnId":"active","disposition":"running","inputNeeded":true,"controlRevision":7},"admissionPaused":false,"idleQueueResumeAvailable":false})).unwrap());
    let shown = text(&app, 56, 21);
    for s in [
        "target",
        "example-model",
        "high",
        "/two",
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
