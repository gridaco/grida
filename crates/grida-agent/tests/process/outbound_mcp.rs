//! GRIDA-SEC-004 — launch-owned outbound MCP through the built agent.

use super::approvals::Stdio as PrivateStdio;
use super::lifecycle::{prompt_request, queue_basis, task_basis};
use super::*;
use tokio::sync::Notify;

const MCP_TOKEN: &str = "ab0123456789ab0123456789ab0123456789ab0123456789ab0123456789ab01";
const TOKEN_ENV: &str = "GRIDA_FIXTURE_OUTBOUND_MCP_TOKEN";
const TOOL: &str = "mcp_grida_surface_open";
const NATIVE: &str = "surface_open";
const OPEN_ARGUMENTS: &str = r#"{"path":"/poster.canvas"}"#;
const TURN_SUMMARY: &str = "co.grida/session/turn-summary";
const UPDATES: &str = "co.grida/session/updates";
const MCP_RESULT: &str = "Recorded peer result";

async fn local_mcp(workspace: &Path) -> (Child, String) {
    let mut child = executable()
        .env_clear()
        .env(TOKEN_ENV, MCP_TOKEN)
        .current_dir(workspace)
        .args([
            "serve-mcp",
            "--listen",
            "http://127.0.0.1:0/mcp",
            "--server-token-env",
            TOKEN_ENV,
        ])
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stderr = BufReader::new(child.stderr.take().unwrap()).lines();
    let started = timeout(WAIT, stderr.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let address = started
        .strip_prefix("grida-agent: MCP listening on ")
        .unwrap()
        .to_owned();
    (child, address)
}

fn with_mcp(command: &mut Command, address: &str) {
    command
        .args([
            "--mcp-endpoint",
            address,
            "--mcp-source",
            "grida",
            "--mcp-token-env",
            TOKEN_ENV,
            "--mcp-tool",
            "surface_open",
        ])
        .env(TOKEN_ENV, MCP_TOKEN);
}

#[tokio::test]
async fn supervised_launch_requires_a_valid_gateway_scope_before_mcp_discovery() {
    let state = TempDir::new().unwrap();
    let peer = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}/mcp", peer.local_addr().unwrap());
    let valid_scope = "a".repeat(64);
    for (options, code) in [
        (&[][..], "mcp_supervised_gateway_required"),
        (
            &["--supervised-chatgpt-scope", valid_scope.as_str()][..],
            "mcp_supervised_gateway_required",
        ),
        (
            &["--supervised-gateway-scope", "invalid"][..],
            "gg_scope_invalid",
        ),
    ] {
        let mut command = executable();
        command
            .args(["serve", "--stdio", "--supervised-provider", "--state-dir"])
            .arg(state.path())
            .args([
                "--endpoint",
                "https://gateway.example.test/api/v1/ai",
                "--model",
                "fixture-model",
            ])
            .args(options);
        with_mcp(&mut command, &address);
        let result = timeout(WAIT, command.output()).await.unwrap().unwrap();
        assert!(!result.status.success());
        assert_eq!(
            String::from_utf8_lossy(&result.stderr).trim(),
            format!("grida-agent: {code}")
        );
    }
    assert!(
        timeout(Duration::from_millis(100), peer.accept())
            .await
            .is_err()
    );
}

fn run(state: &Path, workspace: &Path, provider: &str, peer: &str, mode: &str) -> Command {
    let mut command = executable();
    command
        .args(["run", "--mode", mode, "--prompt", "Handle presentation."])
        .arg("--cwd")
        .arg(workspace);
    configured(&mut command, state, provider);
    with_mcp(&mut command, peer);
    command
}

fn offered(request: &Value) -> bool {
    tool_definition(request, TOOL).is_some()
}

fn tool_definition<'a>(request: &'a Value, name: &str) -> Option<&'a Value> {
    request["tools"]
        .as_array()
        .and_then(|tools| tools.iter().find(|tool| tool["function"]["name"] == name))
        .map(|tool| &tool["function"])
}

fn assert_domain_result(request: &Value) {
    let content = request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["role"] == "tool")
        .unwrap()["content"]
        .as_str()
        .unwrap();
    let result: Value = serde_json::from_str(content).unwrap();
    assert_eq!(result["status"], "succeeded");
    assert_eq!(
        result["structured"],
        json!({"path":"/poster.canvas","requested":false,"reason":"not_interactive"})
    );
}

#[tokio::test]
async fn native_and_mcp_surface_use_the_same_arguments_and_domain_result() {
    let temporary = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    let (mut peer, address) = local_mcp(workspace.path()).await;
    let mut provider = Endpoint::start(vec![
        Reply::Tool(NATIVE, OPEN_ARGUMENTS),
        Reply::Finished("Native presentation was unavailable."),
        Reply::Tool(TOOL, OPEN_ARGUMENTS),
        Reply::Finished("Remote presentation was unavailable."),
    ])
    .await;
    let mut command = executable();
    command
        .args([
            "run",
            "--headless-surface",
            "--prompt",
            "Handle presentation.",
            "--cwd",
        ])
        .arg(workspace.path());
    configured(
        &mut command,
        &temporary.path().join("native"),
        &provider.url,
    );
    let output = timeout(WAIT, command.output()).await.unwrap().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let direct = provider.request().await;
    let native = tool_definition(&direct, NATIVE).unwrap();
    assert!(!offered(&direct));
    assert_domain_result(&provider.request().await);

    let output = timeout(
        WAIT,
        run(
            &temporary.path().join("combined"),
            workspace.path(),
            &provider.url,
            &address,
            "act",
        )
        .arg("--headless-surface")
        .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let combined = provider.request().await;
    assert_eq!(tool_definition(&combined, NATIVE), Some(native));
    let mcp = tool_definition(&combined, TOOL).unwrap();
    assert_eq!(mcp["parameters"], native["parameters"]);
    assert_eq!(
        mcp["description"],
        format!(
            "MCP tool surface_open from grida. {}",
            native["description"].as_str().unwrap()
        )
    );
    assert_domain_result(&provider.request().await);
    provider.done().await;
    peer.kill().await.unwrap();
}

#[tokio::test]
async fn act_runs_allowlisted_mcp_tool_and_plan_never_contacts_peer() {
    let temporary = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    let (mut peer, address) = local_mcp(workspace.path()).await;
    let mut provider = Endpoint::start(vec![
        Reply::Tool(TOOL, OPEN_ARGUMENTS),
        Reply::Finished("Presentation is unavailable."),
        Reply::Finished("Propose a presentation step."),
    ])
    .await;

    let act = timeout(
        WAIT,
        run(
            &temporary.path().join("act"),
            workspace.path(),
            &provider.url,
            &address,
            "act",
        )
        .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(
        act.status.success(),
        "{}",
        String::from_utf8_lossy(&act.stderr)
    );
    assert_eq!(records(&act.stdout)[1]["disposition"], "succeeded");
    assert!(offered(&provider.request().await));
    assert_domain_result(&provider.request().await);

    let untouched = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let decoy = format!("http://{}/mcp", untouched.local_addr().unwrap());
    let plan = timeout(
        WAIT,
        run(
            &temporary.path().join("plan"),
            workspace.path(),
            &provider.url,
            &decoy,
            "plan",
        )
        .arg("--headless-surface")
        .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(
        plan.status.success(),
        "{}",
        String::from_utf8_lossy(&plan.stderr)
    );
    assert_eq!(records(&plan.stdout)[1]["disposition"], "succeeded");
    let planned = provider.request().await;
    assert!(!offered(&planned));
    assert!(tool_definition(&planned, NATIVE).is_none());
    assert!(planned["messages"].to_string().contains("Plan is active"));
    assert!(
        timeout(Duration::from_millis(50), untouched.accept())
            .await
            .is_err()
    );
    provider.done().await;
    peer.kill().await.unwrap();
}

async fn serve(state: &Path, endpoint: &str, peer: &str) -> PrivateStdio {
    let mut command = executable();
    command.args(["serve", "--stdio"]);
    configured(&mut command, state, endpoint);
    with_mcp(&mut command, peer);
    start_private(command).await
}

async fn serve_surface(state: &Path, endpoint: &str, enabled: bool) -> PrivateStdio {
    let mut command = executable();
    command.args(["serve", "--stdio"]);
    configured(&mut command, state, endpoint);
    if enabled {
        command.arg("--headless-surface");
    }
    start_private(command).await
}

async fn start_private(mut command: Command) -> PrivateStdio {
    let child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut client = PrivateStdio::from_child(child);
    let mut capabilities = extension_initialize();
    capabilities["clientCapabilities"]["_meta"][TURN_SUMMARY] = 1.into();
    capabilities["clientCapabilities"]["_meta"][UPDATES] = 1.into();
    let initialize = client.request("initialize", capabilities).await;
    assert_eq!(initialize["result"]["protocolVersion"], 1);
    assert_eq!(
        initialize["result"]["agentCapabilities"]["_meta"][TURN_SUMMARY],
        1
    );
    assert_eq!(
        initialize["result"]["agentCapabilities"]["_meta"][UPDATES],
        1
    );
    client
}

async fn new_session(client: &mut PrivateStdio, workspace: &Path) -> String {
    let created = client
        .request("session/new", json!({"cwd":workspace,"mcpServers":[]}))
        .await;
    created["result"]["sessionId"].as_str().unwrap().into()
}

async fn snapshot(client: &mut PrivateStdio, session: &str) -> Value {
    let snapshot = client
        .request("_co.grida/session/snapshot", json!({"sessionId":session}))
        .await;
    assert!(snapshot["result"].is_object(), "{snapshot}");
    snapshot["result"].clone()
}

#[tokio::test]
async fn retained_surface_requires_the_same_local_definition_after_restart() {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut provider = Endpoint::start(vec![
        Reply::Tool(NATIVE, OPEN_ARGUMENTS),
        Reply::Hold("Presentation is unavailable."),
        Reply::Finished("Continued with the retained outcome."),
    ])
    .await;
    let mut first = serve_surface(&state, &provider.url, true).await;
    let session = new_session(&mut first, workspace.path()).await;
    let accepted = first
        .request(
            "_co.grida/session/submit",
            prompt_request(&session, "show-poster", "Request presentation."),
        )
        .await;
    assert!(accepted.get("error").is_none(), "{accepted}");
    assert!(tool_definition(&provider.request().await, NATIVE).is_some());
    assert_domain_result(&provider.request().await);
    first.close().await;

    let load = json!({"sessionId":session,"cwd":workspace.path(),"mcpServers":[]});
    let mut missing = serve_surface(&state, &provider.url, false).await;
    let loaded = missing.request("session/load", load.clone()).await;
    assert!(loaded.get("error").is_none(), "{loaded}");
    let suspended = snapshot(&mut missing, &session).await;
    let turn = suspended["current"]["turnId"].as_str().unwrap().to_owned();
    assert_eq!(suspended["current"]["disposition"], "suspended");
    let resume = |id| {
        json!({
            "task":task_basis(&suspended,&session,id),
            "expectedEpoch":suspended["current"]["epoch"],
            "expectedJournalPosition":suspended["current"]["journalPosition"],
        })
    };
    let refused = missing
        .request("_co.grida/session/resume", resume("absent"))
        .await;
    assert_eq!(
        refused["error"]["data"],
        "retained_surface_definition_unavailable"
    );
    assert!(provider.requests.try_recv().is_err());
    missing.close().await;

    let mut reopened = serve_surface(&state, &provider.url, true).await;
    let loaded = reopened.request("session/load", load).await;
    assert!(loaded.get("error").is_none(), "{loaded}");
    let resumed = reopened
        .request("_co.grida/session/resume", resume("same-definition"))
        .await;
    assert_eq!(resumed["result"]["turn"]["turnId"], turn, "{resumed}");
    let continuation = provider.request().await;
    assert!(tool_definition(&continuation, NATIVE).is_some());
    assert_domain_result(&continuation);
    timeout(WAIT, async {
        loop {
            let view = snapshot(&mut reopened, &session).await;
            if view["current"].is_null() {
                assert_eq!(view["latest"]["turnId"], turn);
                assert_eq!(view["latest"]["status"], "succeeded");
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    reopened.close().await;
    provider.done().await;
}

#[tokio::test]
async fn stdio_act_lease_cannot_resume_or_edit_its_retained_work_after_restart() {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let (mut peer, address) = local_mcp(workspace.path()).await;
    let mut provider = Endpoint::start(vec![
        Reply::Finished("A proposal only."),
        Reply::Tool(TOOL, OPEN_ARGUMENTS),
        Reply::Hold("Paused after the remote tool."),
    ])
    .await;
    let mut first = serve(&state, &provider.url, &address).await;
    let plan = new_session(&mut first, workspace.path()).await;
    let mut draft = prompt_request(&plan, "new-plan", "Propose a change.");
    draft["operatingRegime"] = "plan".into();
    let planned = first.request("_co.grida/session/submit", draft).await;
    assert_eq!(planned["result"]["disposition"], "claimed", "{planned}");
    assert!(!offered(&provider.request().await));
    let session = new_session(&mut first, workspace.path()).await;
    let session = session.as_str();

    let started = first
        .request(
            "_co.grida/session/submit",
            prompt_request(session, "start-act", "Present the artifact."),
        )
        .await;
    assert_eq!(started["result"]["disposition"], "claimed", "{started}");
    assert!(offered(&provider.request().await));
    assert_domain_result(&provider.request().await);
    let queued = first
        .request(
            "_co.grida/session/enqueue",
            prompt_request(session, "retained-queued", "Act later."),
        )
        .await;
    assert_eq!(queued["result"]["disposition"], "queued", "{queued}");
    first.close().await;

    let mut second = serve(&state, &provider.url, &address).await;
    let loaded = second
        .request(
            "session/load",
            json!({"sessionId":session,"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    assert!(loaded.get("error").is_none(), "{loaded}");
    let current = snapshot(&mut second, session).await;
    assert_eq!(current["current"]["disposition"], "suspended");
    let resume = second
        .request(
            "_co.grida/session/resume",
            json!({
                "task":task_basis(&current,session,"resume-with-replacement-mcp"),
                "expectedEpoch":current["current"]["epoch"],
                "expectedJournalPosition":current["current"]["journalPosition"],
            }),
        )
        .await;
    assert_eq!(
        resume["error"]["data"], "retained_mcp_lease_unavailable",
        "{resume}"
    );
    let edit = second
        .request(
            "_co.grida/session/replace",
            json!({
                "queue":queue_basis(&current,session,"edit-with-replacement-mcp"),
                "inputId":"retained-queued",
                "replacementInputId":"replacement",
                "prompt":[{"type":"text","text":"Revised prompt."}],
            }),
        )
        .await;
    assert_eq!(
        edit["error"]["data"], "retained_mcp_lease_unavailable",
        "{edit}"
    );
    assert_eq!(
        snapshot(&mut second, session).await["current"],
        current["current"]
    );

    let stop = second
        .request(
            "_co.grida/session/stop",
            task_basis(&current, session, "stop-without-mcp"),
        )
        .await;
    assert!(stop.get("error").is_none(), "{stop}");
    timeout(WAIT, async {
        loop {
            let current = snapshot(&mut second, session).await;
            if current["current"].is_null() {
                assert_eq!(current["latest"]["status"], "cancelled");
                assert_eq!(current["queue"][0]["inputId"], "retained-queued");
                assert_eq!(current["admissionPaused"], true);
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    second.close().await;
    provider.done().await;
    peer.kill().await.unwrap();
}

#[derive(Clone)]
struct HeldResult {
    received: Arc<Notify>,
    release: Arc<Notify>,
}

async fn independent_mcp(
    hold: Option<HeldResult>,
    expect_reconnect: bool,
) -> (String, tokio::task::JoinHandle<TcpListener>) {
    use http_body_util::{BodyExt, Full};
    use hyper::body::{Bytes, Incoming};
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper::{Request, Response};
    use hyper_util::rt::TokioIo;
    use std::convert::Infallible;

    let peer = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}/mcp", peer.local_addr().unwrap());
    let exchange = tokio::spawn(async move {
        let reconnect = expect_reconnect.then_some(["server/discover", "tools/list"]);
        for method in ["server/discover", "tools/list", "tools/call"]
            .into_iter()
            .chain(reconnect.into_iter().flatten())
        {
            let (socket, _) = timeout(WAIT, peer.accept()).await.unwrap().unwrap();
            let held = hold.clone();
            let service = service_fn(move |request: Request<Incoming>| {
                let held = held.clone();
                async move {
                    assert_eq!(
                        request.headers()["authorization"],
                        format!("Bearer {MCP_TOKEN}")
                    );
                    let bytes = request.collect().await.unwrap().to_bytes();
                    let request: Value = serde_json::from_slice(&bytes).unwrap();
                    assert_eq!(request["method"], method);
                    let response = Response::builder().header("connection", "close");
                    if method == "tools/call" {
                        assert_eq!(request["params"]["name"], "surface_open");
                        assert_eq!(
                            request["params"]["arguments"],
                            json!({"path":"/poster.canvas"})
                        );
                    }
                    if method == "tools/call" && held.is_none() {
                        // The operation was received, but the stream has no final result.
                        return Ok::<_, Infallible>(
                            response
                                .header("content-type", "text/event-stream")
                                .body(Full::new(Bytes::from_static(b": effect accepted\n\n")))
                                .unwrap(),
                        );
                    }
                    let result = if method == "server/discover" {
                        json!({
                            "resultType":"complete","supportedVersions":["2026-07-28"],
                            "capabilities":{"tools":{}},"ttlMs":0,"cacheScope":"private"
                        })
                    } else if method == "tools/list" {
                        json!({
                            "resultType":"complete",
                            "tools":[{"name":"surface_open","inputSchema":{"type":"object"}}]
                        })
                    } else {
                        let held = held.unwrap();
                        held.received.notify_one();
                        held.release.notified().await;
                        json!({"resultType":"complete","content":[{"type":"text","text":MCP_RESULT}]})
                    };
                    let rpc =
                        json!({"jsonrpc":"2.0","id":request["id"],"result":result}).to_string();
                    Ok(response
                        .header("content-type", "application/json")
                        .body(Full::new(Bytes::from(rpc)))
                        .unwrap())
                }
            });
            let connection = timeout(
                WAIT,
                http1::Builder::new().serve_connection(TokioIo::new(socket), service),
            )
            .await
            .unwrap();
            if method != "tools/call" || hold.is_none() {
                connection.unwrap();
            }
        }
        peer
    });
    (address, exchange)
}

#[tokio::test]
async fn lost_mcp_result_is_reported_without_redispatch() {
    let temporary = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    let (address, exchange) = independent_mcp(None, false).await;
    let mut provider = Endpoint::start(vec![Reply::Tool(TOOL, OPEN_ARGUMENTS)]).await;
    let output = timeout(
        WAIT,
        run(
            &temporary.path().join("state"),
            workspace.path(),
            &provider.url,
            &address,
            "act",
        )
        .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        output.status.code(),
        Some(5),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let finished = &records(&output.stdout)[1];
    assert_eq!(finished["disposition"], "uncertain");
    assert_eq!(
        finished["account"]["unresolved"].as_array().unwrap().len(),
        1
    );
    assert!(offered(&provider.request().await));
    let peer = timeout(WAIT, exchange).await.unwrap().unwrap();
    assert!(
        timeout(Duration::from_millis(50), peer.accept())
            .await
            .is_err()
    );
    provider.done().await;
}

#[tokio::test]
async fn stop_during_an_mcp_call_retains_uncertainty_without_redispatch() {
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let hold = HeldResult {
        received: Default::default(),
        release: Default::default(),
    };
    let (address, exchange) = independent_mcp(Some(hold.clone()), false).await;
    let mut provider = Endpoint::start(vec![Reply::Tool(TOOL, OPEN_ARGUMENTS)]).await;
    let mut client = serve(&state, &provider.url, &address).await;
    let session = new_session(&mut client, workspace.path()).await;
    let accepted = client
        .request(
            "_co.grida/session/submit",
            prompt_request(&session, "stop-remote", "Present the poster."),
        )
        .await;
    assert_eq!(accepted["result"]["disposition"], "claimed", "{accepted}");
    let turn = &accepted["result"]["turnId"];
    assert!(offered(&provider.request().await));
    timeout(WAIT, hold.received.notified()).await.unwrap();
    let running = snapshot(&mut client, &session).await;
    assert_eq!(running["current"]["turnId"], *turn);
    assert_eq!(running["current"]["disposition"], "running");
    let stop = client
        .request(
            "_co.grida/session/stop",
            task_basis(&running, &session, "stop-held-call"),
        )
        .await;
    assert!(stop["result"].is_object(), "{stop}");
    timeout(WAIT, async {
        loop {
            let settled = snapshot(&mut client, &session).await;
            if settled["current"].is_null() {
                assert_eq!(settled["latest"]["turnId"], *turn);
                assert_eq!(settled["latest"]["status"], "cancelled");
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    hold.release.notify_one();
    let peer = timeout(WAIT, exchange).await.unwrap().unwrap();
    let target = json!({"sessionId":session,"turnId":turn});
    let summary = client
        .request("_co.grida/session/turn-summary", target.clone())
        .await;
    assert_eq!(summary["result"]["status"], "cancelled", "{summary}");
    assert_eq!(summary["result"]["unresolvedOperations"], 1, "{summary}");
    assert!(!summary.to_string().contains(MCP_RESULT), "{summary}");
    client.close().await;
    let mut reopened = serve_surface(&state, &provider.url, false).await;
    let loaded = reopened
        .request(
            "session/load",
            json!({"sessionId":session,"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    assert!(loaded.get("error").is_none(), "{loaded}");
    let retained = reopened
        .request("_co.grida/session/turn-summary", target)
        .await;
    assert_eq!(retained["result"], summary["result"]);
    assert!(
        timeout(Duration::from_millis(50), peer.accept())
            .await
            .is_err()
    );
    assert!(provider.requests.try_recv().is_err());
    reopened.close().await;
    provider.done().await;
}

#[tokio::test]
async fn a_truncated_provider_reply_recovers_using_the_committed_tool_work() {
    continue_with_retained_tool_result(false).await;
}

#[tokio::test]
async fn ending_a_crashed_turn_preserves_committed_tool_work_for_the_next_turn() {
    continue_with_retained_tool_result(true).await;
}

async fn continue_with_retained_tool_result(crash_during_inference: bool) {
    const ORIGINAL: &str = "Present the poster and describe the outcome.";
    const PARTIAL: &str = "Unfinished response after the tool.";
    const RECOVERED: &str = "Recovered from the interrupted response.";
    const FOLLOW_UP: &str = "What was the recorded outcome?";
    const ANSWER: &str = "The recorded outcome is available.";
    let temporary = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let workspace = TempDir::new().unwrap();
    let effect = HeldResult {
        received: Default::default(),
        release: Default::default(),
    };
    let (address, exchange) = independent_mcp(Some(effect.clone()), true).await;
    let partial = Reply::Hold(PARTIAL);
    let failure = if crash_during_inference {
        partial
    } else {
        let body = fixture_body(partial, ProviderProtocol::OpenAiCompatible);
        Reply::RawHttp(format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 1048576\r\nConnection: close\r\n\r\n{body}"
        ))
    };
    let mut replies = vec![Reply::Tool(TOOL, OPEN_ARGUMENTS), failure];
    if !crash_during_inference {
        replies.push(Reply::Finished(RECOVERED));
    }
    replies.push(Reply::Finished(ANSWER));
    let mut provider = Endpoint::start(replies).await;
    let mut first = serve(&state, &provider.url, &address).await;
    let session = new_session(&mut first, workspace.path()).await;
    let accepted = first
        .request(
            "_co.grida/session/submit",
            prompt_request(&session, "original", ORIGINAL),
        )
        .await;
    assert_eq!(accepted["result"]["disposition"], "claimed", "{accepted}");
    let turn = accepted["result"]["turnId"].as_str().unwrap();
    assert!(offered(&provider.request().await));
    timeout(WAIT, effect.received.notified()).await.unwrap();
    effect.release.notify_one();
    // The provider has received a request containing the committed result.
    assert_committed_mcp_result(&provider.request().await);
    let target = json!({"sessionId":session,"turnId":turn});
    let before_exit = if crash_during_inference {
        // Wait until the host observes the partial stream. The tool has
        // settled and the inference is still open when the process dies.
        timeout(WAIT, async {
            loop {
                let frame = first.read_frame().await;
                let update = &frame["params"]["update"];
                if update["sessionUpdate"] == "agent_message_chunk" {
                    assert_eq!(frame["params"]["sessionId"], session, "{frame}");
                    assert_eq!(frame["params"]["_meta"][UPDATES]["turnId"], turn, "{frame}");
                    assert_eq!(update["content"]["text"], PARTIAL, "{frame}");
                    break;
                }
            }
        })
        .await
        .unwrap();
        None
    } else {
        let replacement = provider.request().await;
        assert_committed_mcp_result(&replacement);
        assert!(replacement["messages"].to_string().contains(PARTIAL));
        let settled = settled_turn(&mut first, &session).await;
        assert_eq!(settled["latest"]["turnId"], turn, "{settled}");
        assert_eq!(settled["latest"]["status"], "succeeded", "{settled}");
        Some(
            first
                .request("_co.grida/session/turn-summary", target.clone())
                .await,
        )
    };
    first.kill().await;

    let mut reopened = serve(&state, &provider.url, &address).await;
    let peer = timeout(WAIT, exchange).await.unwrap().unwrap();
    let loaded = reopened
        .request(
            "session/load",
            json!({"sessionId":session,"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    assert!(loaded.get("result").is_some(), "{loaded}");
    let state = snapshot(&mut reopened, &session).await;
    if crash_during_inference {
        assert_eq!(state["current"]["turnId"], turn, "{state}");
        assert_eq!(state["current"]["disposition"], "interrupted", "{state}");
        let stopped = reopened
            .request(
                "_co.grida/session/stop",
                task_basis(&state, &session, "end-original"),
            )
            .await;
        assert_eq!(stopped["result"]["requestId"], "end-original", "{stopped}");
        let settled = settled_turn(&mut reopened, &session).await;
        assert_eq!(settled["latest"]["turnId"], turn, "{settled}");
        assert_eq!(settled["admissionPaused"], true, "{settled}");
    } else {
        assert!(state["current"].is_null(), "{state}");
        assert_eq!(state["latest"]["turnId"], turn, "{state}");
    }
    let retained = reopened
        .request("_co.grida/session/turn-summary", target)
        .await;
    if let Some(before_exit) = before_exit {
        assert_eq!(retained["result"], before_exit["result"]);
        assert_eq!(retained["result"]["status"], "succeeded", "{retained}");
        assert_eq!(retained["result"]["unresolvedOperations"], 0, "{retained}");
    } else {
        assert_eq!(retained["result"]["status"], "cancelled", "{retained}");
        assert_eq!(retained["result"]["unresolvedOperations"], 1, "{retained}");
    }
    assert_eq!(
        retained["result"]["toolActivity"]["succeeded"], 1,
        "{retained}"
    );
    assert!(provider.requests.try_recv().is_err());
    assert!(
        timeout(Duration::from_millis(50), peer.accept())
            .await
            .is_err()
    );

    let accepted = reopened
        .request(
            "_co.grida/session/enqueue",
            prompt_request(&session, "follow-up", FOLLOW_UP),
        )
        .await;
    assert_eq!(accepted["result"]["disposition"], "queued", "{accepted}");
    if crash_during_inference {
        let held = snapshot(&mut reopened, &session).await;
        assert_eq!(held["queue"][0]["inputId"], "follow-up", "{held}");
        assert!(held["current"].is_null(), "{held}");
        assert!(provider.requests.try_recv().is_err());
        let released = reopened
            .request(
                "_co.grida/session/resume-queue",
                queue_basis(&held, &session, "release-follow-up"),
            )
            .await;
        assert_eq!(
            released["result"]["requestId"], "release-follow-up",
            "{released}"
        );
    }
    let request = provider.request().await;
    assert!(offered(&request));
    assert_committed_mcp_result(&request);
    let messages = request["messages"].as_array().unwrap();
    assert_eq!(messages.last().unwrap()["content"], FOLLOW_UP, "{request}");
    if !crash_during_inference {
        assert!(
            messages
                .iter()
                .any(|message| message["role"] == "assistant" && message["content"] == PARTIAL),
            "{request}"
        );
    }
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["role"] == "user" && message["content"] == ORIGINAL)
            .count(),
        1,
        "{request}"
    );
    let settled = settled_turn(&mut reopened, &session).await;
    let next_turn = settled["latest"]["turnId"].as_str().unwrap();
    assert_ne!(next_turn, turn);
    let receipt = reopened
        .request(
            "_co.grida/session/input",
            json!({"sessionId":session,"inputId":"follow-up"}),
        )
        .await;
    assert_eq!(
        receipt["result"]["receipt"]["turnId"], next_turn,
        "{receipt}"
    );
    let summary = reopened
        .request(
            "_co.grida/session/turn-summary",
            json!({"sessionId":session,"turnId":next_turn}),
        )
        .await;
    assert_eq!(summary["result"]["status"], "succeeded", "{summary}");
    assert_eq!(summary["result"]["text"], ANSWER, "{summary}");
    reopened.close().await;
    // The peer handled exactly one tools/call across both hosts.
    assert!(
        timeout(Duration::from_millis(50), peer.accept())
            .await
            .is_err()
    );
    provider.done().await;
}

async fn settled_turn(client: &mut PrivateStdio, session: &str) -> Value {
    timeout(WAIT, async {
        loop {
            let view = snapshot(client, session).await;
            if view["current"].is_null() && view["queuedInputs"] == 0 {
                return view;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap()
}

fn assert_committed_mcp_result(request: &Value) {
    let messages = request["messages"].as_array().unwrap();
    let mut results = messages.iter().filter(|message| message["role"] == "tool");
    let result_message = results.next().unwrap();
    assert!(results.next().is_none(), "{request}");
    let calls: Vec<_> = messages
        .iter()
        .filter_map(|message| message["tool_calls"].as_array())
        .flatten()
        .collect();
    assert_eq!(calls.len(), 1, "{request}");
    assert_eq!(calls[0]["function"]["name"], TOOL, "{request}");
    assert_eq!(calls[0]["id"], result_message["tool_call_id"], "{request}");
    let content = result_message["content"].as_str().unwrap();
    let result: Value = serde_json::from_str(content).unwrap();
    assert_eq!(result["status"], "succeeded", "{result}");
    assert_eq!(result["content"], json!([MCP_RESULT]), "{result}");
}
