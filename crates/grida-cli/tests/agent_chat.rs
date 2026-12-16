//! GRIDA-SEC-004 — exercise the shipped command with a private synthetic owner.
//! Nothing outside this temporary profile supplies credentials or a workspace.
#![cfg(any(target_os = "macos", target_os = "linux"))]

use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    path::PathBuf,
    process::{Output, Stdio},
    time::Duration,
};
use tempfile::TempDir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    process::{Child, Command},
    time::timeout,
};

const BOUND: Duration = Duration::from_secs(10);
const SEND: &[&str] = &[
    "send",
    "--session=chat",
    "--owner-id=owner",
    "--request-id=original",
    "--text=message",
];

struct Profile {
    _root: TempDir,
    cwd: PathBuf,
    path: PathBuf,
    listener: UnixListener,
}

impl Profile {
    fn new() -> Self {
        let root = tempfile::Builder::new().prefix("chat").tempdir().unwrap();
        let base = root.path().canonicalize().unwrap();
        let cwd = base.join("workspace");
        let parent = base.join("chats");
        fs::create_dir(&cwd).unwrap();
        fs::create_dir(&parent).unwrap();
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o700)).unwrap();
        let path = parent.join("cli.sock");
        let listener = UnixListener::bind(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        Self {
            _root: root,
            cwd,
            path,
            listener,
        }
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_grida"));
        command
            .env_clear()
            .current_dir(&self.cwd)
            .env("HOME", &self.cwd)
            .env("GRIDA_HOME", "relative-invalid")
            .env("GRIDA_CLI_LOCAL_CONFIG", self.cwd.join("absent.json"))
            .env("GG_API_KEY", "synthetic-secret")
            .env("GRIDA_DESKTOP_CHAT_SOCKET", &self.path)
            .args(["agent", "chat", "--cwd"])
            .arg(&self.cwd)
            .args(args)
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    fn json(&self, args: &[&str]) -> Child {
        self.command(args).arg("--json").spawn().unwrap()
    }

    async fn request(&self) -> (UnixStream, Value) {
        timeout(BOUND, async {
            let (mut stream, _) = self.listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            (&mut stream)
                .take(256 * 1024 + 1)
                .read_to_end(&mut bytes)
                .await
                .unwrap();
            assert!(bytes.len() <= 256 * 1024);
            assert_eq!(bytes.pop(), Some(b'\n'));
            assert!(!bytes.contains(&b'\n'));
            let frame: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(
                frame,
                json!({"version":1,"cwd":self.cwd,"request":frame["request"]})
            );
            assert!(!frame.to_string().contains("synthetic-secret"));
            (stream, frame["request"].clone())
        })
        .await
        .expect("missing or unterminated request")
    }

    fn accepted(&self, request_id: &str) -> Value {
        json!({
            "cwd": self.cwd, "ownerId":"owner", "threadId":"chat", "requestId":request_id,
            "created":false, "settings":"unchanged", "status":"accepted",
            "inputId":"chat/input", "turnId":null, "position":7,
            "disposition":"queued", "resume":"held",
            "privateMetadata":"synthetic-secret"
        })
    }

    fn list(&self) -> Value {
        json!({"cwd":self.cwd,"ownerId":"owner","archived":false,"threads":[],"nextCursor":null})
    }

    fn status(&self) -> Value {
        json!({"cwd":self.cwd,"ownerId":"owner","threadId":"chat","turnId":"turn","cursor":"status.next",
            "changed":true,"revision":4,"position":9,"status":"completed","wakeReason":"turnCompleted",
            "stale":false,"cursorReset":false,"admissionPaused":false})
    }
}

async fn reply(mut peer: UnixStream, frame: Value) {
    peer.write_all(format!("{frame}\n").as_bytes())
        .await
        .unwrap();
    peer.shutdown().await.unwrap();
}

async fn finish(child: Child, code: i32) -> Output {
    let output = timeout(BOUND, child.wait_with_output())
        .await
        .expect("CLI did not exit")
        .unwrap();
    assert_eq!(output.status.code(), Some(code), "{output:?}");
    for bytes in [&output.stdout, &output.stderr] {
        assert!(!String::from_utf8_lossy(bytes).contains("synthetic-secret"));
    }
    output
}

async fn result(child: Child, code: i32) -> Value {
    let output = finish(child, code).await;
    assert!(output.stderr.is_empty());
    assert_eq!(output.stdout.iter().filter(|&&b| b == b'\n').count(), 1);
    serde_json::from_slice(&output.stdout).unwrap()
}

#[tokio::test]
async fn list_selects_one_archive_page_without_attaching_or_forwarding_private_fields() {
    let p = Profile::new();
    let child = p.json(&["list", "--archived", "--limit=2", "--cursor=list.first"]);
    let (peer, request) = p.request().await;
    assert_eq!(
        request,
        json!({"kind":"query","query":{"action":"list","archived":true,"limit":2,"cursor":"list.first"}})
    );
    reply(peer,json!({"result":{"cwd":p.cwd,"ownerId":"owner","archived":true,"threads":[
        {"threadId":"chat","title":"Old chat","archived":true,"lastMessageAtMs":100,"status":"needsAnswer",
         "preview":"Summary","truncated":true,"rawHistory":"synthetic-secret"}
    ],"nextCursor":"list.next","private":"synthetic-secret"}})).await;
    assert_eq!(
        result(child, 0).await,
        json!({"cwd":p.cwd,"owner_id":"owner","archived":true,
        "chats":[{"session_id":"chat","title":"Old chat","archived":true,"status":"needs_answer",
            "preview":"Summary","last_message_at_ms":100,"truncated":true}],
        "next_cursor":"list.next","truncated":false})
    );
    assert_eq!(fs::read_dir(&p.cwd).unwrap().count(), 0);
}

#[tokio::test]
async fn new_reads_bounded_stdin_verbatim_and_reports_the_generated_request_separately_from_the_input()
 {
    let p = Profile::new();
    let mut child = p
        .command(&["new", "--title=Launch", "--no-input", "--json"])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let text = "é\n".repeat(10_922) + "xy";
    assert_eq!(text.len(), 32768);
    child
        .stdin
        .take()
        .unwrap()
        .write_all(text.as_bytes())
        .await
        .unwrap();
    let (peer, request) = p.request().await;
    let id = request["mutation"]["requestId"].as_str().unwrap();
    assert!(uuid::Uuid::parse_str(id).is_ok());
    assert_eq!(
        request,
        json!({"kind":"deliver","mutation":{"cwd":p.cwd,"requestId":id,
        "write":{"action":"create","title":"Launch","message":text}}})
    );
    let mut receipt = p.accepted(id);
    receipt["created"] = json!(true);
    receipt["settings"] = json!("applied");
    receipt["resume"] = json!("requested");
    reply(peer, json!({"result":receipt})).await;
    assert_eq!(
        result(child, 0).await,
        json!({
            "cwd":p.cwd,"owner_id":"owner","session_id":"chat","request_id":id,"created":true,
            "settings":"applied","status":"accepted","input_id":"chat/input","turn_id":null,
            "position":7,"disposition":"queued","resume":"requested"
        })
    );
    assert_eq!(fs::read_dir(&p.cwd).unwrap().count(), 0);
}

#[tokio::test]
async fn send_distinguishes_accepted_input_from_held_or_unavailable_resume() {
    let p = Profile::new();
    for resume in ["held", "unavailable"] {
        let child = p.json(SEND);
        let (peer, request) = p.request().await;
        assert_eq!(
            request,
            json!({"kind":"deliver","mutation":{"cwd":p.cwd,"requestId":"original",
            "write":{"action":"send","message":"message","threadId":"chat","ownerId":"owner"}}})
        );
        let mut receipt = p.accepted("original");
        receipt["resume"] = json!(resume);
        reply(peer, json!({"result":receipt})).await;
        let output = result(child, 0).await;
        assert_eq!(output["status"], "accepted");
        assert_eq!(output["input_id"], "chat/input");
        assert_eq!(output["resume"], resume);
        assert!(output["turn_id"].is_null());
    }
}

#[tokio::test]
async fn status_correlates_the_input_and_cursor_without_treating_an_unrelated_turn_as_its_answer() {
    let p = Profile::new();
    let args = [
        "status",
        "--session=chat",
        "--owner-id=owner",
        "--input-id=chat/input",
        "--after-cursor=status.before",
    ];
    let child = p.json(&args);
    let (peer, request) = p.request().await;
    assert_eq!(
        request,
        json!({"kind":"query","query":{"action":"status","threadId":"chat",
        "ownerId":"owner","inputId":"chat/input","afterCursor":"status.before"}})
    );
    let mut status = p.status();
    status["inputId"] = json!("chat/input");
    status["inputMatched"] = json!(true);
    status["inputPosition"] = json!(7);
    status["lastAssistantMessage"] = json!("Done");
    status["lastTool"] = json!({"id":"call","tool":"inspect","arguments":"synthetic-secret"});
    reply(peer, json!({"result":status})).await;
    assert_eq!(
        result(child, 0).await,
        json!({"cwd":p.cwd,"owner_id":"owner","session_id":"chat",
        "turn_id":"turn","cursor":"status.next","changed":true,"revision":4,"position":9,
        "status":"completed","wake_reason":"turn_completed","stale":false,"cursor_reset":false,
        "admission_paused":false,"input_id":"chat/input","input_matched":true,"input_position":7,
        "last_assistant_message":"Done","last_tool":{"id":"call","tool":"inspect"},"truncated":false})
    );
    status["inputMatched"] = json!(false);
    let child = p.json(&args);
    reply(p.request().await.0, json!({"result":status})).await;
    assert_eq!(
        result(child, 1).await["error"]["code"],
        "chat_protocol_error"
    );
}

#[tokio::test]
async fn held_input_preserves_the_live_turn_status_without_claiming_its_results() {
    let p = Profile::new();
    let args = ["status", "--session=chat", "--input-id=chat/input"];
    let mut held = p.status();
    held["inputId"] = json!("chat/input");
    held["inputMatched"] = json!(false);
    held["inputPosition"] = json!(7);
    held["wakeReason"] = Value::Null;
    for (wire, label) in [
        ("running", "running"),
        ("paused", "paused"),
        ("interrupted", "interrupted"),
        ("needsAnswer", "needs_answer"),
        ("needsApproval", "needs_approval"),
    ] {
        held["status"] = json!(wire);
        let child = p.json(&args);
        reply(p.request().await.0, json!({"result":held})).await;
        let value = result(child, 0).await;
        assert_eq!(value["status"], label);
        assert_eq!(value["input_matched"], false);
        assert_eq!(value["input_position"], 7);
        assert!(value["wake_reason"].is_null());
        assert!(value.get("last_assistant_message").is_none());
        assert!(value.get("last_tool").is_none());
    }
    for (key, value) in [
        ("lastAssistantMessage", json!("Prior response")),
        ("lastTool", json!({"id":"old","tool":"inspect"})),
        ("wakeReason", json!("actionableStatus")),
        ("turnId", Value::Null),
        ("inputPosition", Value::Null),
        ("position", Value::Null),
        ("stale", json!(true)),
        ("status", json!("completed")),
        ("status", json!("stopping")),
    ] {
        let mut unrelated = held.clone();
        unrelated[key] = value;
        let child = p.json(&args);
        reply(p.request().await.0, json!({"result":unrelated})).await;
        assert_eq!(
            result(child, 1).await["error"]["code"],
            "chat_protocol_error"
        );
    }
}

#[tokio::test]
async fn a_lost_reply_looks_up_the_exact_original_mutation_once_and_never_resubmits() {
    let p = Profile::new();
    let child = p.json(SEND);
    let (mut peer, mut original) = p.request().await;
    assert_eq!(original["kind"], "deliver");
    peer.write_all(br#"{"result":"#).await.unwrap();
    drop(peer);
    let (peer, lookup) = p.request().await;
    original["kind"] = json!("receipt");
    assert_eq!(original, lookup);
    reply(peer, json!({"result":p.accepted("original")})).await;
    assert_eq!(result(child, 0).await["request_id"], "original");

    let mut args = SEND.to_vec();
    args.push("--receipt-only");
    let child = p.json(&args);
    let (peer, explicit) = p.request().await;
    assert_eq!(explicit, lookup);
    drop(peer);
    let error = result(child, 1).await;
    assert_eq!(error["error"]["request_id"], "original");
}

#[tokio::test]
async fn replacement_owner_cannot_receive_a_reconciliation_request() {
    let p = Profile::new();
    let child = p.json(SEND);
    let (peer, _) = p.request().await;
    fs::rename(&p.path, p.path.with_extension("old")).unwrap();
    let replacement = UnixListener::bind(&p.path).unwrap();
    fs::set_permissions(&p.path, fs::Permissions::from_mode(0o600)).unwrap();
    drop(peer);
    let error = result(child, 1).await;
    assert_eq!(error["error"]["code"], "chat_delivery_unconfirmed");
    assert_eq!(error["error"]["request_id"], "original");
    assert!(
        timeout(Duration::from_millis(75), replacement.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn a_created_chat_remains_identifiable_when_the_first_message_is_refused() {
    let p = Profile::new();
    let child = p.json(&["new", "--request-id=create", "--text=message"]);
    let (peer, _) = p.request().await;
    reply(peer,json!({"result":{"cwd":p.cwd,"ownerId":"owner","threadId":"created",
        "requestId":"create","created":true,"settings":"applied","status":"failed","error":"synthetic-secret"}})).await;
    let error = result(child, 1).await["error"].clone();
    assert_eq!(error["code"], "chat_delivery_failed");
    assert_eq!(error["session_id"], "created");
    assert_eq!(error["created"], true);
    assert_eq!(error["settings"], "applied");
    assert_eq!(error["request_id"], "create");
    assert!(error.get("input_id").is_none());
}

#[tokio::test]
async fn malformed_unavailable_and_replaced_authority_never_select_another_socket() {
    let p = Profile::new();
    let private = p.path.parent().unwrap();
    let link = private.join("alias");
    symlink(&p.path, &link).unwrap();
    let linked_directory = private.with_file_name("other");
    symlink(private, &linked_directory).unwrap();
    let file = private.join("file");
    fs::write(&file, b"synthetic-secret").unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
    let workspace_socket = p.cwd.join("cli.sock");
    let _workspace_listener = UnixListener::bind(&workspace_socket).unwrap();
    fs::set_permissions(&p.cwd, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&workspace_socket, fs::Permissions::from_mode(0o600)).unwrap();
    for path in [
        private.join("missing"),
        link,
        linked_directory.join("cli.sock"),
        file,
        workspace_socket,
    ] {
        let child = p
            .command(&["list", "--json", "--socket"])
            .arg(path)
            .spawn()
            .unwrap();
        assert_eq!(
            result(child, 1).await["error"]["code"],
            "chat_owner_unavailable"
        );
    }
    for (dir_mode, file_mode) in [(0o755, 0o600), (0o700, 0o660)] {
        fs::set_permissions(private, fs::Permissions::from_mode(dir_mode)).unwrap();
        fs::set_permissions(&p.path, fs::Permissions::from_mode(file_mode)).unwrap();
        assert_eq!(
            result(p.json(&["list"]), 1).await["error"]["code"],
            "chat_owner_unavailable"
        );
    }
    assert!(
        timeout(Duration::from_millis(75), p.listener.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn incompatible_owners_cannot_publish_uncorrelated_receipts_or_private_diagnostics() {
    let p = Profile::new();
    for (field, invalid) in [
        ("threadId", json!("other")),
        ("ownerId", json!("other")),
        ("cwd", json!("/other")),
        ("requestId", json!("other")),
        ("inputId", Value::Null),
        ("status", json!("complete")),
        ("disposition", json!("steered")),
        ("resume", json!("completed")),
    ] {
        let child = p.json(SEND);
        let mut receipt = p.accepted("original");
        receipt[field] = invalid;
        reply(p.request().await.0, json!({"result":receipt})).await;
        let error = result(child, 1).await["error"].clone();
        assert_eq!(error["code"], "chat_delivery_unconfirmed");
        assert_eq!(error["request_id"], "original");
        assert!(error.get("input_id").is_none());
    }
    for code in ["busy", "chat_scope_unavailable", "invalid_request"] {
        let child = p.json(SEND);
        reply(p.request().await.0, json!({"error":code})).await;
        assert_eq!(result(child, 1).await["error"]["code"], code);
    }
    let child = p.json(SEND);
    reply(
        p.request().await.0,
        json!({"error":"chat_delivery_unconfirmed"}),
    )
    .await;
    let (peer, request) = p.request().await;
    assert_eq!(request["kind"], "receipt");
    reply(peer, json!({"error":"chat_scope_unavailable"})).await;
    assert_eq!(
        result(child, 1).await["error"]["code"],
        "chat_delivery_unconfirmed"
    );
}

#[tokio::test]
async fn list_accepts_one_bounded_frame_and_never_turns_invalid_data_into_an_empty_catalog() {
    let p = Profile::new();
    let valid = json!({"result":p.list()});
    let mut mismatch = p.list();
    mismatch["archived"] = json!(true);
    for bytes in [
        format!("{valid}\n{valid}\n").into_bytes(),
        format!("{{\"result\":{},\"error\":\"busy\"}}\n", p.list()).into_bytes(),
        format!("{{\"result\":{mismatch}}}\n").into_bytes(),
        b"{\"error\":\"synthetic-secret\"}\n".to_vec(),
        b"{\"result\":{\"version\":0}}\n".to_vec(),
        b"[\xff]\n".to_vec(),
        vec![b'x'; 1024 * 1024 + 1],
    ] {
        let child = p.json(&["list"]);
        let (mut peer, request) = p.request().await;
        assert_eq!(request, json!({"kind":"query","query":{"action":"list"}}));
        peer.write_all(&bytes).await.unwrap();
        drop(peer);
        assert_eq!(
            result(child, 1).await["error"]["code"],
            "chat_protocol_error"
        );
    }
    let child = p.json(&["list"]);
    let (mut peer, _) = p.request().await;
    for chunk in format!("{valid}\n").as_bytes().chunks(3) {
        peer.write_all(chunk).await.unwrap();
    }
    drop(peer);
    assert_eq!(result(child, 0).await["chats"], json!([]));
}

#[tokio::test]
async fn bad_stdin_and_unauthorized_flags_cannot_reach_the_owner() {
    let p = Profile::new();
    for bytes in [vec![b'x'; 32769], vec![0xff], vec![0], b" \r\n".to_vec()] {
        let mut child = p
            .command(&["new", "--json"])
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(&bytes).await.unwrap();
        assert_eq!(result(child, 1).await["error"]["code"], "invalid_input");
    }
    for args in [
        &["read", "--session=chat"][..],
        &["send", "--session=chat", "--model=synthetic-secret"],
        &["new", "--sender=synthetic-secret"],
        &["list", "--cursor=first", "--limit=33"],
    ] {
        assert_eq!(
            result(p.json(args), 2).await["error"]["code"],
            "invalid_usage"
        );
    }
    assert!(
        timeout(Duration::from_millis(75), p.listener.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn terminal_output_escapes_chat_titles_and_classifies_errors_without_server_text() {
    let p = Profile::new();
    let child = p.command(&["list"]).spawn().unwrap();
    let mut page = p.list();
    page["threads"] =
        json!([{"threadId":"chat","title":"title\u{1b}\nline","status":"idle","archived":false}]);
    reply(p.request().await.0, json!({"result":page})).await;
    let output = finish(child, 0).await;
    assert!(output.stderr.is_empty());
    assert!(
        String::from_utf8(output.stdout)
            .unwrap()
            .contains("title��line")
    );
    let child = p.command(SEND).spawn().unwrap();
    reply(p.request().await.0, json!({"error":"synthetic-secret"})).await;
    let output = finish(child, 1).await;
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(stderr.contains("chat_delivery_unconfirmed"));
    assert!(stderr.contains("Request: original"));
}

#[tokio::test]
async fn status_preserves_queue_and_attention_states_and_labels_future_values_unknown() {
    let p = Profile::new();
    for (wire, label) in [
        ("running", "running"),
        ("stopping", "stopping"),
        ("needsAnswer", "needs_answer"),
        ("needsApproval", "needs_approval"),
        ("paused", "paused"),
        ("interrupted", "interrupted"),
        ("stopped", "stopped"),
        ("failed", "failed"),
        ("uncertain", "uncertain"),
        ("inactive", "inactive"),
        ("queued", "queued"),
        ("inputUnavailable", "input_unavailable"),
        ("synthetic-secret", "unknown"),
    ] {
        let child = p.json(&["status", "--session=chat", "--input-id=input"]);
        let mut status = p.status();
        status["status"] = json!(wire);
        status["wakeReason"] = Value::Null;
        status["inputId"] = json!("input");
        status["inputMatched"] = json!(!matches!(wire, "queued" | "inputUnavailable"));
        status["stale"] = json!(wire == "inputUnavailable");
        reply(p.request().await.0, json!({"result":status})).await;
        let output = result(child, 0).await;
        assert_eq!(output["status"], label);
        assert_eq!(output["input_matched"], status["inputMatched"]);
        assert_eq!(output["stale"], status["stale"]);
    }
}

#[tokio::test]
async fn the_owner_must_be_explicit_and_cannot_come_from_a_dotenv_file() {
    let p = Profile::new();
    fs::write(
        p.cwd.join(".env"),
        format!("GRIDA_DESKTOP_CHAT_SOCKET={}\n", p.path.display()),
    )
    .unwrap();
    let child = p
        .command(&["list", "--json"])
        .env_remove("GRIDA_DESKTOP_CHAT_SOCKET")
        .spawn()
        .unwrap();
    assert_eq!(
        result(child, 1).await["error"]["code"],
        "chat_owner_unavailable"
    );
    let child = p
        .command(&["list", "--json", "--socket"])
        .arg(&p.path)
        .env("GRIDA_DESKTOP_CHAT_SOCKET", "relative.sock")
        .spawn()
        .unwrap();
    reply(p.request().await.0, json!({"result":p.list()})).await;
    assert_eq!(result(child, 0).await["owner_id"], "owner");
}

#[tokio::test]
async fn a_missing_or_unconfirmed_receipt_never_proves_the_input_was_refused() {
    let p = Profile::new();
    for (status, created) in [("missing", false), ("unconfirmed", true)] {
        let child = p.json(&[
            "new",
            "--text=message",
            "--request-id=original",
            "--receipt-only",
        ]);
        let (peer, request) = p.request().await;
        assert_eq!(request["kind"], "receipt");
        assert_eq!(request["mutation"]["requestId"], "original");
        reply(
            peer,
            json!({"result":{
                "cwd":p.cwd,"ownerId":"owner","threadId":"chat","requestId":"original",
                "created":created,"settings":"unchanged","status":status
            }}),
        )
        .await;
        let error = result(child, 1).await["error"].clone();
        assert_eq!(error["code"], "chat_delivery_unconfirmed");
        assert_eq!(error["created"], created);
        assert_eq!(error["status"], status);
        assert_eq!(error["request_id"], "original");
        assert!(error.get("input_id").is_none());
    }
}

#[tokio::test]
async fn interrupting_a_sent_message_preserves_its_original_request_id_without_repeating_it() {
    use rustix::process::{Pid, Signal, kill_process};
    let p = Profile::new();
    let child = p.json(&["send", "--session=chat", "--text=message"]);
    let (peer, request) = p.request().await;
    assert_eq!(request["kind"], "deliver");
    let pid = Pid::from_raw(child.id().unwrap() as i32).unwrap();
    kill_process(pid, Signal::TERM).unwrap();
    let error = result(child, 1).await["error"].clone();
    assert_eq!(error["code"], "chat_delivery_unconfirmed");
    assert_eq!(error["request_id"], request["mutation"]["requestId"]);
    drop(peer);
    assert!(
        timeout(Duration::from_millis(75), p.listener.accept())
            .await
            .is_err()
    );
}
