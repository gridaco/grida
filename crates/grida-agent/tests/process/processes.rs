//! GRIDA-SEC-004 — chat processes through the built private host.

use super::approvals::{Fixture, Stdio as Client};
use super::lifecycle::{queue_basis, task_basis};
use super::*;
use std::fs;

const PROCESSES: &str = "co.grida/session/processes";
const BEAT: &str = "while :; do printf . >> beat; /bin/sleep 0.05; done";

/// A fixture whose primary directory allows writing commands.
fn fixture() -> Fixture {
    let fixture = Fixture::new(true);
    let mut profile: Value = serde_json::from_slice(&fs::read(&fixture.profile).unwrap()).unwrap();
    profile["directories"][0]["commandReadWrite"] = json!("allow");
    fs::write(&fixture.profile, serde_json::to_vec(&profile).unwrap()).unwrap();
    fixture
}

fn initialize(processes: bool) -> Value {
    let mut request = super::deletion::capabilities();
    if processes {
        request["clientCapabilities"]["_meta"][PROCESSES] = 1.into();
    }
    request
}

async fn start(fixture: &Fixture, endpoint: &str, processes: bool) -> Client {
    let mut client = Client::from_child(
        fixture
            .process(endpoint, "serve")
            .arg("--stdio")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let ready = client.request("initialize", initialize(processes)).await;
    assert_eq!(
        ready["result"]["agentCapabilities"]["_meta"][PROCESSES], 1,
        "{ready}"
    );
    client
}

/// Process lists the host published, in arrival order, and replies read
/// while waiting for something else.
#[derive(Default)]
struct Updates {
    lists: Vec<Value>,
    replies: std::collections::BTreeMap<u64, Value>,
}

impl Updates {
    async fn next(&mut self, client: &mut Client) {
        let frame = client.read_frame().await;
        if let Some(update) = frame["params"]["_meta"].get(PROCESSES) {
            assert_eq!(frame["method"], "session/update", "{frame}");
            self.lists.push(update["processes"].clone());
        } else if frame["method"].is_null()
            && let Some(id) = frame["id"].as_u64()
        {
            self.replies.insert(id, frame);
        }
    }

    /// A request's reply, noting updates that arrive first.
    async fn call(&mut self, client: &mut Client, method: &str, params: Value) -> Value {
        let id = client.send(method, params).await;
        self.reply(client, id).await
    }

    async fn reply(&mut self, client: &mut Client, id: u64) -> Value {
        timeout(WAIT, async {
            loop {
                if let Some(reply) = self.replies.remove(&id) {
                    return reply;
                }
                self.next(client).await;
            }
        })
        .await
        .unwrap()
    }

    /// Read until a published list satisfies `matches`.
    async fn until(&mut self, client: &mut Client, matches: impl Fn(&Value) -> bool) -> Value {
        timeout(WAIT, async {
            loop {
                if let Some(found) = self.lists.iter().find(|list| matches(list)) {
                    return found.clone();
                }
                self.next(client).await;
            }
        })
        .await
        .unwrap()
    }
}

fn states(list: &Value) -> Vec<(u64, String)> {
    list.as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            (
                entry["processId"].as_u64().unwrap(),
                entry["state"].as_str().unwrap().to_owned(),
            )
        })
        .collect()
}

/// Whether a process keeps writing its heartbeat file.
async fn beating(path: &Path) -> bool {
    let before = fs::metadata(path).map_or(0, |metadata| metadata.len());
    tokio::time::sleep(Duration::from_millis(400)).await;
    fs::metadata(path).map_or(0, |metadata| metadata.len()) > before
}

async fn wait_for_file(path: &Path) {
    timeout(WAIT, async {
        while !path.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

async fn session(updates: &mut Updates, client: &mut Client, cwd: &Path) -> String {
    let created = updates
        .call(client, "session/new", json!({"cwd":cwd,"mcpServers":[]}))
        .await;
    created["result"]["sessionId"].as_str().unwrap().to_owned()
}

fn prompt(session: &str, text: &str) -> Value {
    json!({"sessionId":session,"prompt":[{"type":"text","text":text}]})
}

fn tool_text(request: &Value) -> String {
    request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .find(|message| message["role"] == "tool")
        .unwrap()["content"]
        .to_string()
}

#[tokio::test]
#[ignore = "requires a reviewed native helper and OS confinement"]
async fn a_process_outlives_its_turn_and_stops_on_request() {
    let fixture = fixture();
    let start_process = json!({
        "access":"read_write","cmd":format!("printf started; {BEAT}"),"yield_time_ms":30000,
    })
    .to_string();
    let mut endpoint = Endpoint::start(vec![
        Reply::Tool("exec_command", start_process.leak()),
        Reply::Tool("write_stdin", r#"{"session_id":1,"yield_time_ms":5000}"#),
        Reply::Finished("It is still running."),
    ])
    .await;
    let mut client = start(&fixture, &endpoint.url, true).await;
    let mut updates = Updates::default();
    let session = session(&mut updates, &mut client, &fixture.primary).await;
    let beat = fixture.primary.join("beat");

    // The turn is stopped while the command's first wait is in progress.
    let first = client
        .send("session/prompt", prompt(&session, "Start the server"))
        .await;
    endpoint.request().await;
    wait_for_file(&beat).await;
    let snapshot = updates
        .call(
            &mut client,
            "_co.grida/session/snapshot",
            json!({"sessionId":session}),
        )
        .await;
    let stop = updates
        .call(
            &mut client,
            "_co.grida/session/stop",
            task_basis(&snapshot["result"], &session, "stop-turn"),
        )
        .await;
    assert!(stop.get("error").is_none(), "{stop}");
    let stopped = updates.reply(&mut client, first).await;
    assert_eq!(stopped["result"]["stopReason"], "cancelled", "{stopped}");
    let started = updates
        .until(&mut client, |list| !list.as_array().unwrap().is_empty())
        .await;
    assert_eq!(states(&started), [(1, "running".to_owned())]);
    assert!(beating(&beat).await);

    let listed = updates
        .call(
            &mut client,
            "_co.grida/session/processes",
            json!({"sessionId":session}),
        )
        .await;
    assert_eq!(listed["result"]["sessionId"], session, "{listed}");
    let entry = &listed["result"]["processes"][0];
    assert_eq!(entry["processId"], 1, "{listed}");
    assert_eq!(entry["state"], "running");
    assert_eq!(entry["exitCode"], Value::Null);
    assert_eq!(entry["terminal"], false);
    assert_eq!(entry["cwd"], json!(fixture.primary));
    assert!(
        entry["command"]
            .as_str()
            .unwrap()
            .starts_with("printf started")
    );
    assert!(entry["startedAt"].as_u64().unwrap() > 0);

    // The next turn reads the same process.
    let paused = updates
        .call(
            &mut client,
            "_co.grida/session/snapshot",
            json!({"sessionId":session}),
        )
        .await;
    let resumed = updates
        .call(
            &mut client,
            "_co.grida/session/resume-queue",
            queue_basis(&paused["result"], &session, "resume-queue"),
        )
        .await;
    assert!(resumed.get("error").is_none(), "{resumed}");
    let second = updates
        .call(&mut client, "session/prompt", prompt(&session, "Is it up?"))
        .await;
    assert_eq!(second["result"]["stopReason"], "end_turn", "{second}");
    endpoint.request().await;
    let polled = tool_text(&endpoint.request().await);
    assert!(
        polled.contains("Process running with session ID 1"),
        "{polled}"
    );
    assert!(beating(&beat).await);

    // Stopping waits for the process to end; it is listed as ended until the
    // model reads its end.
    for invalid in [json!([]), json!([1, 1]), json!([0])] {
        let refused = updates
            .call(
                &mut client,
                "_co.grida/session/stop-processes",
                json!({"sessionId":session,"processIds":invalid}),
            )
            .await;
        assert_eq!(refused["error"]["code"], -32602, "{refused}");
    }
    let stopped = updates
        .call(
            &mut client,
            "_co.grida/session/stop-processes",
            json!({"sessionId":session,"processIds":[1, 7]}),
        )
        .await;
    assert_eq!(
        stopped["result"],
        json!({"sessionId":session,"stopped":[1]})
    );
    assert!(!beating(&beat).await);
    let ended = updates
        .until(&mut client, |list| {
            states(list) == [(1, "ended".to_owned())]
        })
        .await;
    assert_eq!(ended[0]["exitCode"], Value::Null, "{ended}");
    let all = updates
        .call(
            &mut client,
            "_co.grida/session/stop-processes",
            json!({"sessionId":session}),
        )
        .await;
    assert_eq!(all["result"]["stopped"], json!([1]), "{all}");
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
#[ignore = "requires a reviewed native helper and OS confinement"]
async fn deletion_requires_stopping_chat_processes_and_host_shutdown_stops_them() {
    let fixture = fixture();
    let deleted = fixture.primary.join("deleted");
    let open = fixture.primary.join("open");
    fs::create_dir(&deleted).unwrap();
    fs::create_dir(&open).unwrap();
    let command = |directory: &Path| -> &'static str {
        json!({
            "access":"read_write","cmd":BEAT,"workdir":directory,"yield_time_ms":250,
        })
        .to_string()
        .leak()
    };
    let mut endpoint = Endpoint::start(vec![
        Reply::Tool("exec_command", command(&deleted)),
        Reply::Finished("Started."),
        Reply::Tool("exec_command", command(&open)),
        Reply::Finished("Started."),
    ])
    .await;
    let mut client = start(&fixture, &endpoint.url, true).await;
    let mut updates = Updates::default();

    let retired = session(&mut updates, &mut client, &fixture.primary).await;
    let reply = updates
        .call(&mut client, "session/prompt", prompt(&retired, "Start it"))
        .await;
    assert_eq!(reply["result"]["stopReason"], "end_turn", "{reply}");
    endpoint.request().await;
    assert!(tool_text(&endpoint.request().await).contains("Process running with session ID 1"));
    assert!(beating(&deleted.join("beat")).await);
    // Background work keeps the chat ineligible for deletion after its turn ends.
    let request = super::deletion::deletion(&mut client, &retired, &fixture.primary).await;
    let refused = updates
        .call(&mut client, "_co.grida/session/delete", request)
        .await;
    assert_eq!(
        refused["error"]["data"], "session_deletion_requires_idle",
        "{refused}"
    );
    assert!(beating(&deleted.join("beat")).await);
    // Stop all waits for supervision to finish before taking a fresh deletion basis.
    let stopped = updates
        .call(
            &mut client,
            "_co.grida/session/stop-processes",
            json!({"sessionId":retired}),
        )
        .await;
    assert_eq!(
        stopped["result"],
        json!({"sessionId":retired,"stopped":[1]}),
        "{stopped}"
    );
    assert!(!beating(&deleted.join("beat")).await);
    let request = super::deletion::deletion(&mut client, &retired, &fixture.primary).await;
    let removed = updates
        .call(&mut client, "_co.grida/session/delete", request)
        .await;
    assert_eq!(
        removed["result"],
        json!({"sessionId":retired,"requestId":"confirmed-delete"}),
        "{removed}"
    );
    assert!(!beating(&deleted.join("beat")).await);

    let kept = session(&mut updates, &mut client, &fixture.primary).await;
    let reply = updates
        .call(&mut client, "session/prompt", prompt(&kept, "Start it"))
        .await;
    assert_eq!(reply["result"]["stopReason"], "end_turn", "{reply}");
    endpoint.request().await;
    endpoint.request().await;
    assert!(beating(&open.join("beat")).await);
    let listed = updates
        .call(
            &mut client,
            "_co.grida/session/processes",
            json!({"sessionId":kept}),
        )
        .await;
    assert_eq!(
        states(&listed["result"]["processes"]),
        [(1, "running".to_owned())]
    );
    // Closing the host stops every process with verified cleanup.
    client.close().await;
    assert!(!beating(&open.join("beat")).await);
    let temporary = fixture
        .profile
        .parent()
        .unwrap()
        .with_file_name("temporary");
    assert!(fs::read_dir(temporary).unwrap().next().is_none());
    endpoint.done().await;
}

#[tokio::test]
#[ignore = "requires a reviewed native helper and OS confinement"]
async fn process_controls_and_queued_editor_bindings_require_negotiation() {
    let fixture = fixture();
    let endpoint = Endpoint::start(vec![]).await;
    let mut client = Client::from_child(
        fixture
            .process(&endpoint.url, "serve")
            .arg("--stdio")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let ready = client.request("initialize", initialize(false)).await;
    // Offered, but not negotiated by this client.
    assert_eq!(
        ready["result"]["agentCapabilities"]["_meta"][PROCESSES], 1,
        "{ready}"
    );
    let mut updates = Updates::default();
    let session = session(&mut updates, &mut client, &fixture.primary).await;
    for (method, params) in [
        ("_co.grida/session/processes", json!({"sessionId":session})),
        (
            "_co.grida/session/stop-processes",
            json!({"sessionId":session}),
        ),
    ] {
        let refused = client.request(method, params).await;
        assert_eq!(refused["error"]["code"], -32601, "{refused}");
    }
    // A queued request may name an editor surface only with the editor
    // capability, as a submitted one.
    let queued = client
        .request(
            "_co.grida/session/enqueue",
            json!({
                "sessionId":session,"inputId":"queued",
                "prompt":[{"type":"text","text":"Edit the open design"}],
                "editorEndpointId":"6f9619ff-8b86-4011-b42d-00c04fc964ff",
            }),
        )
        .await;
    assert_eq!(queued["error"]["code"], -32601, "{queued}");
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
#[ignore = "requires a reviewed native helper and OS confinement"]
async fn stopping_all_processes_reaches_one_still_in_its_first_wait() {
    let fixture = fixture();
    let start_process = json!({"access":"read_write","cmd":BEAT,"yield_time_ms":30000}).to_string();
    let mut endpoint = Endpoint::start(vec![
        Reply::Tool("exec_command", start_process.leak()),
        Reply::Finished("It stopped."),
    ])
    .await;
    let mut client = start(&fixture, &endpoint.url, true).await;
    let mut updates = Updates::default();
    let session = session(&mut updates, &mut client, &fixture.primary).await;
    let beat = fixture.primary.join("beat");
    let turn = client
        .send("session/prompt", prompt(&session, "Start the server"))
        .await;
    endpoint.request().await;
    wait_for_file(&beat).await;
    // Unnumbered while its first wait runs, yet stopping all processes ends it.
    let stopped = updates
        .call(
            &mut client,
            "_co.grida/session/stop-processes",
            json!({"sessionId":session}),
        )
        .await;
    assert_eq!(stopped["result"]["stopped"], json!([]), "{stopped}");
    assert!(!beating(&beat).await);
    let reply = updates.reply(&mut client, turn).await;
    assert_eq!(reply["result"]["stopReason"], "end_turn", "{reply}");
    let ended = tool_text(&endpoint.request().await);
    assert!(ended.contains("Process stopped"), "{ended}");
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
#[ignore = "requires a reviewed native helper and OS confinement"]
async fn process_numbers_continue_after_a_restart_and_in_a_side_chat() {
    const SIDE_CHAT_OPEN: &str = "co.grida/side-chat/open";
    let fixture = fixture();
    let command = |directory: &str| -> &'static str {
        let workdir = fixture.primary.join(directory);
        json!({"access":"read_write","cmd":BEAT,"workdir":workdir,"yield_time_ms":250})
            .to_string()
            .leak()
    };
    for directory in ["first", "restarted", "side"] {
        fs::create_dir(fixture.primary.join(directory)).unwrap();
    }
    let mut endpoint = Endpoint::start(vec![
        Reply::Tool("exec_command", command("first")),
        Reply::Finished("Started."),
        Reply::Tool("exec_command", command("restarted")),
        Reply::Finished("Started again."),
        Reply::Tool("exec_command", command("side")),
        Reply::Finished("Started on the side."),
    ])
    .await;
    let mut client = start(&fixture, &endpoint.url, true).await;
    let mut updates = Updates::default();
    let session = session(&mut updates, &mut client, &fixture.primary).await;
    let reply = updates
        .call(&mut client, "session/prompt", prompt(&session, "Start it"))
        .await;
    assert_eq!(reply["result"]["stopReason"], "end_turn", "{reply}");
    endpoint.request().await;
    let first = tool_text(&endpoint.request().await);
    assert!(
        first.contains("Process running with session ID 1"),
        "{first}"
    );
    // Shutdown stops the process; its number stays in the transcript.
    client.close().await;

    let mut client = Client::from_child(
        fixture
            .process(&endpoint.url, "serve")
            .arg("--stdio")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut capabilities = initialize(true);
    for key in [SIDE_CHAT_OPEN, "co.grida/side-chat/close"] {
        capabilities["clientCapabilities"]["_meta"][key] = 1.into();
    }
    let ready = client.request("initialize", capabilities).await;
    assert_eq!(
        ready["result"]["agentCapabilities"]["_meta"][SIDE_CHAT_OPEN], 1,
        "{ready}"
    );
    let mut updates = Updates::default();
    let loaded = updates
        .call(
            &mut client,
            "session/load",
            json!({"sessionId":session,"cwd":fixture.primary,"mcpServers":[]}),
        )
        .await;
    assert!(loaded.get("error").is_none(), "{loaded}");
    let reply = updates
        .call(
            &mut client,
            "session/prompt",
            prompt(&session, "Start it again"),
        )
        .await;
    assert_eq!(reply["result"]["stopReason"], "end_turn", "{reply}");
    endpoint.request().await;
    let restarted = tool_text(&endpoint.request().await);
    assert!(
        restarted.contains("Process running with session ID 2"),
        "{restarted}"
    );

    // A side chat inherits the parent's transcript, so it continues above it.
    let opened = updates
        .call(
            &mut client,
            "_co.grida/side-chat/open",
            json!({"sessionId":session}),
        )
        .await;
    let side = opened["result"]["sideChatId"]
        .as_str()
        .unwrap_or_else(|| panic!("{opened}"))
        .to_owned();
    let reply = updates
        .call(
            &mut client,
            "session/prompt",
            prompt(&side, "Start one here"),
        )
        .await;
    assert_eq!(reply["result"]["stopReason"], "end_turn", "{reply}");
    endpoint.request().await;
    let forked = tool_text(&endpoint.request().await);
    assert!(
        forked.contains("Process running with session ID 3"),
        "{forked}"
    );
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
#[ignore = "requires a reviewed native helper and OS confinement"]
async fn long_process_wait_uses_one_request_and_steering_preserves_the_process() {
    let fixture = fixture();
    // The test releases the process independently of the model and its waits.
    let command = r#"printf ready; while [ ! -e emit ]; do /bin/sleep 0.05; done; printf 'buffered output'; : > emitted; while [ ! -e release ]; do /bin/sleep 0.05; done; printf 'final output'"#;
    let launch = json!({"cmd":command,"access":"read_write","yield_time_ms":250}).to_string();
    let poll = r#"{"session_id":1,"chars":"","yield_time_ms":60000}"#;
    let mut endpoint = Endpoint::start(vec![
        Reply::Tool("exec_command", launch.leak()),
        Reply::Tool("write_stdin", poll),
        Reply::Tool("write_stdin", poll),
        Reply::Finished("The process is done."),
    ])
    .await;
    let mut client = start(&fixture, &endpoint.url, true).await;
    let mut updates = Updates::default();
    let session = session(&mut updates, &mut client, &fixture.primary).await;
    let accepted = super::waits::call(
        &mut client,
        "_co.grida/session/submit",
        super::lifecycle::prompt_request(&session, "wait", "Wait for the process."),
    )
    .await;
    endpoint.request().await;
    assert!(tool_text(&endpoint.request().await).contains("session ID 1"));
    super::waits::tool_started(&mut client, "write_stdin").await;
    // Pass the ordinary five-second poll boundary without another inference.
    super::waits::quiet_for(&mut endpoint, Duration::from_secs(6)).await;
    fs::write(fixture.primary.join("emit"), "").unwrap();
    wait_for_file(&fixture.primary.join("emitted")).await;
    super::waits::quiet_for(&mut endpoint, Duration::from_millis(100)).await;
    let steer = super::waits::steer(&mut client, &session, "Keep the process running.").await;
    assert_eq!(steer["turnId"], accepted["turnId"]);
    let continued = timeout(Duration::from_secs(5), endpoint.request())
        .await
        .unwrap();
    let poll_result = tool_text(&continued);
    assert!(
        poll_result.contains("Wait interrupted by new input."),
        "{poll_result}"
    );
    assert!(
        poll_result.contains("Process running with session ID 1"),
        "{poll_result}"
    );
    assert_eq!(
        continued["messages"]
            .to_string()
            .matches("Keep the process running.")
            .count(),
        1
    );

    super::waits::tool_started(&mut client, "write_stdin").await;
    super::waits::quiet_for(&mut endpoint, Duration::from_millis(150)).await;
    fs::write(fixture.primary.join("release"), "").unwrap();
    let collected = timeout(Duration::from_secs(5), endpoint.request())
        .await
        .unwrap();
    let final_result = tool_text(&collected);
    assert!(
        final_result.contains("Process exited with code 0"),
        "{final_result}"
    );
    assert!(final_result.contains("buffered output"), "{final_result}");
    assert!(final_result.contains("final output"), "{final_result}");
    client.close().await;
    endpoint.done().await;
}
