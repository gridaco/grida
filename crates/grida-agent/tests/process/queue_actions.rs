//! Private ACP queue controls against the real host and a scripted provider.

use super::approvals::Stdio as Client;
use super::lifecycle::{prompt_request, queue_basis, queue_ids, task_basis};
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use tokio::sync::oneshot;

const CAPABILITY: &str = "co.grida/session/queue-actions";
const FOLLOW_UP: &str = "co.grida/session/follow-up";
const ENQUEUE: &str = "_co.grida/session/enqueue";
const WINDOW: &str = "co.grida/session/transcript-window";
const QUEUED_IMAGES: &str = "co.grida/session/queued-input-image-chunks";
const MODEL: &str = "gpt-6.1-sol";
const CHECKOUT: &str = "_co.grida/session/queue-checkout";
const REINSERT: &str = "_co.grida/session/queue-reinsert";
const STEER: &str = "_co.grida/session/steer-queued";

async fn call(client: &mut Client, method: &str, params: Value) -> Value {
    let response = client.request(method, params).await;
    assert!(response.get("result").is_some(), "{method}: {response}");
    response["result"].clone()
}

async fn connect(state: &Path, endpoint: &str) -> Client {
    connect_with(state, endpoint, Offers::All).await
}

enum Offers {
    All,
    WithoutFollowUp,
    WithoutSubagents,
}

async fn connect_with(state: &Path, endpoint: &str, offers: Offers) -> Client {
    let subagents = !matches!(offers, Offers::WithoutSubagents);
    let child = executable()
        .args(["serve", "--stdio"])
        .args(subagents.then_some("--subagents"))
        .args(["--provider", "responses", "--state-dir"])
        .arg(state)
        .args(["--endpoint", endpoint, "--model", MODEL])
        .args(["--credential-env", "GRIDA_AGENT_PROCESS_TEST_KEY"])
        .env("GRIDA_AGENT_PROCESS_TEST_KEY", TEST_CREDENTIAL)
        .env("GRIDA_HOME", fixture_config_home(state))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut client = Client::from_child(child);
    let mut initialization = extension_initialize();
    for key in [
        CAPABILITY,
        "co.grida/session/questions",
        "co.grida/session/answer-question",
        "co.grida/session/selected-image",
        "co.grida/session/selection",
        "co.grida/session/updates",
        "co.grida/session/attachment-batches",
        "co.grida/session/file-reference",
        WINDOW,
        QUEUED_IMAGES,
        "co.grida/session/effort",
        "co.grida/goal/start",
        "co.grida/goal/inspect",
    ] {
        initialization["clientCapabilities"]["_meta"][key] = 1.into();
    }
    if !matches!(offers, Offers::WithoutFollowUp) {
        initialization["clientCapabilities"]["_meta"][FOLLOW_UP] = 1.into();
    }
    let result = call(&mut client, "initialize", initialization).await;
    assert_eq!(result["agentCapabilities"]["_meta"][FOLLOW_UP], 1);
    assert_eq!(result["agentCapabilities"]["_meta"][CAPABILITY], 1);
    assert_eq!(
        result["agentCapabilities"]["_meta"]["co.grida/session/effort"] == 1,
        subagents
    );
    client
}

async fn new_session(client: &mut Client, workspace: &Path) -> String {
    call(
        client,
        "session/new",
        json!({"cwd":workspace,"mcpServers":[]}),
    )
    .await["sessionId"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn attach(client: &mut Client, workspace: &Path, session: &str) {
    call(
        client,
        "session/load",
        json!({
            "sessionId":session,"cwd":workspace,"mcpServers":[],
            "_meta":{WINDOW:{"kind":"attach"}},
        }),
    )
    .await;
}

async fn snapshot(client: &mut Client, session: &str) -> Value {
    call(
        client,
        "_co.grida/session/snapshot",
        json!({"sessionId":session}),
    )
    .await
}

async fn wait_snapshot(
    client: &mut Client,
    session: &str,
    condition: impl Fn(&Value) -> bool,
) -> Value {
    timeout(WAIT, async {
        loop {
            let state = snapshot(client, session).await;
            if condition(&state) {
                return state;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap()
}

async fn enqueue(client: &mut Client, input: Value) {
    let accepted = call(client, "_co.grida/session/enqueue", input).await;
    assert_eq!(accepted["disposition"], "queued", "{accepted}");
}

async fn input(client: &mut Client, session: &str, id: &str) -> Value {
    call(
        client,
        "_co.grida/session/input",
        json!({"sessionId":session,"inputId":id}),
    )
    .await
}

async fn receipt(client: &mut Client, session: &str, request: &str) -> Value {
    call(
        client,
        "_co.grida/session/queue-action-receipt",
        json!({"sessionId":session,"requestId":request}),
    )
    .await["receipt"]
        .clone()
}

fn checkout(view: &Value, session: &str, request: &str, input: &str) -> Value {
    let mut params = queue_basis(view, session, request);
    params["inputId"] = input.into();
    params
}

fn steer(view: &Value, session: &str, request: &str, input: &str) -> Value {
    json!({"task":task_basis(view,session,request),"inputId":input})
}

fn goal_request(session: &str, id: &str) -> Value {
    json!({
        "sessionId":session,"inputId":id,"prompt":[{"type":"text","text":"Prepare the export."}],
        "goal":{"objective":{"description":"Prepare the export.","criteria":["The export opens."]},
        "allowance":{"work_turns":1,"inference_steps":4},"automatic":false}
    })
}

fn raster() -> String {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, 1, 1);
    encoder.set_color(png::ColorType::Rgb);
    let mut writer = encoder.write_header().unwrap();
    writer.write_image_data(&[3, 29, 217]).unwrap();
    writer.finish().unwrap();
    STANDARD.encode(bytes)
}

fn raster_prompt(session: &str, id: &str, text: &str, data: &str) -> Value {
    json!({"sessionId":session,"inputId":id,"prompt":[
        {"type":"text","text":text},{"type":"image","mimeType":"image/png","data":data}
    ]})
}

fn assert_uses_raster(request: &Value, text: &str, data: &str) {
    let items = request["input"].as_array().unwrap();
    let expected = json!([
        {"type":"input_text","text":text},
        {"type":"input_image","image_url":format!("data:image/png;base64,{data}"),"detail":"auto"},
    ]);
    assert_eq!(
        items
            .iter()
            .filter(|item| item["role"] == "user" && item["content"] == expected)
            .count(),
        1,
        "{request}"
    );
}

#[tokio::test]
async fn checkout_holds_a_slot_while_neighbors_run_and_saving_preserves_the_capture() {
    let temporary = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let (finish_first, first_gate) = oneshot::channel();
    let (finish_a, a_gate) = oneshot::channel();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::Release("First complete.", first_gate),
            Reply::Release("A complete.", a_gate),
            Reply::Finished("Edited image complete."),
            Reply::Finished("D complete."),
            Reply::Finished("C complete."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let mut client = connect(&state, &endpoint.url).await;
    let session = new_session(&mut client, workspace.path()).await;
    call(
        &mut client,
        "_co.grida/session/submit",
        prompt_request(&session, "active", "First request."),
    )
    .await;
    endpoint.request().await;
    enqueue(&mut client, prompt_request(&session, "a", "Run A.")).await;
    let data = raster();
    let mut image = raster_prompt(&session, "b", "Original image caption.", &data);
    image["operatingRegime"] = "plan".into();
    enqueue(&mut client, image).await;
    enqueue(&mut client, prompt_request(&session, "c", "Run C.")).await;
    let original = input(&mut client, &session, "b").await;
    let before = snapshot(&mut client, &session).await;
    assert_eq!(queue_ids(&before), ["a", "b", "c"]);
    assert_eq!(before["queue"][1]["checkoutable"], true);
    assert_eq!(before["queue"][1]["steerable"], false);
    let request = checkout(&before, &session, "checkout-b", "b");
    let checked_out = call(&mut client, CHECKOUT, request.clone()).await;
    let token = checked_out["checkoutId"].as_str().unwrap();
    let editing = snapshot(&mut client, &session).await;
    assert_eq!(
        editing["queueCheckout"],
        json!({"checkoutId":token,"inputId":"b"})
    );
    assert_eq!(queue_ids(&editing), ["a", "c"]);
    let held = call(
        &mut client,
        "_co.grida/session/queued-message",
        json!({"sessionId":session,"inputId":"b","checkoutId":token}),
    )
    .await;
    let attachment = &held["prompt"][1]["uri"];
    assert!(attachment.is_string(), "{held}");
    let preview = call(
        &mut client,
        "_co.grida/session/read-queued-input-image-chunk",
        json!({"sessionId":session,"inputId":"b","checkoutId":token,"attachmentUri":attachment,"offset":0}),
    )
    .await;
    assert_eq!(preview["data"], data);
    assert_eq!(
        input(&mut client, &session, "b").await["receipt"]["disposition"],
        "checked_out"
    );
    assert_eq!(
        call(&mut client, CHECKOUT, request.clone()).await,
        checked_out
    );
    let second_checkout = client
        .request(CHECKOUT, checkout(&editing, &session, "checkout-c", "c"))
        .await;
    assert!(second_checkout["error"].is_object(), "{second_checkout}");

    enqueue(&mut client, prompt_request(&session, "d", "Run D.")).await;
    let editing = snapshot(&mut client, &session).await;
    call(
        &mut client,
        "_co.grida/session/reorder",
        json!({"queue":queue_basis(&editing,&session,"reorder"),"inputIds":["a","d","c"]}),
    )
    .await;
    finish_first.send(()).unwrap();
    assert!(endpoint.request().await.to_string().contains("Run A."));
    let editing = snapshot(&mut client, &session).await;
    assert_eq!(queue_ids(&editing), ["d", "c"]);
    let save = json!({
        "sessionId":session,"requestId":"save-b","checkoutId":token,"text":"Revised image caption.",
    });
    let saved = call(&mut client, REINSERT, save.clone()).await;
    let waiting = snapshot(&mut client, &session).await;
    assert!(waiting["queueCheckout"].is_null());
    let too_late = client
        .request(CHECKOUT, checkout(&waiting, &session, "checkout-a", "a"))
        .await;
    assert!(too_late["error"].is_object(), "{too_late}");
    assert_eq!(
        input(&mut client, &session, "a").await["receipt"]["disposition"],
        "claimed"
    );
    let replacement = waiting["queue"][0]["inputId"].as_str().unwrap();
    assert_ne!(replacement, "b");
    assert_eq!(queue_ids(&waiting), [replacement, "d", "c"]);
    let edited = input(&mut client, &session, replacement).await;
    assert_eq!(edited["settings"], original["settings"]);
    assert_eq!(edited["settings"]["operatingRegime"], "plan");
    assert_eq!(edited["settings"]["model"], MODEL);
    assert_eq!(edited["prompt"][0]["text"], "Revised image caption.");
    let edited_display = call(
        &mut client,
        "_co.grida/session/queued-message",
        json!({"sessionId":session,"inputId":replacement,"expectedSessionRevision":waiting["sessionRevision"]}),
    )
    .await;
    assert_eq!(edited_display["prompt"][1], held["prompt"][1]);
    let expired = client.request(
        "_co.grida/session/read-queued-input-image-chunk",
        json!({"sessionId":session,"inputId":"b","checkoutId":token,"attachmentUri":attachment,"offset":0}),
    ).await;
    assert!(expired["error"].is_object(), "{expired}");

    finish_a.send(()).unwrap();
    let request_for_image = endpoint.request().await;
    assert_eq!(request_for_image["model"], MODEL);
    assert_uses_raster(&request_for_image, "Revised image caption.", &data);
    assert!(endpoint.request().await.to_string().contains("Run D."));
    assert!(endpoint.request().await.to_string().contains("Run C."));
    wait_snapshot(&mut client, &session, |view| {
        view["current"].is_null() && queue_ids(view).is_empty()
    })
    .await;
    client.close().await;

    let mut restored = connect(&state, &endpoint.url).await;
    attach(&mut restored, workspace.path(), &session).await;
    assert_eq!(call(&mut restored, REINSERT, save.clone()).await, saved);
    let observed = receipt(&mut restored, &session, "save-b").await;
    assert_eq!(observed["action"], "reinsert");
    assert_eq!(observed["sessionRevision"], saved["sessionRevision"]);
    assert_eq!(call(&mut restored, CHECKOUT, request).await, checked_out);
    let mut changed = save;
    changed["text"] = "Different revision.".into();
    let conflict = restored.request(REINSERT, changed).await;
    assert!(conflict["error"].is_object(), "{conflict}");
    assert!(queue_ids(&snapshot(&mut restored, &session).await).is_empty());
    restored.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn reopening_discovers_an_unconfirmed_checkout_and_can_restore_the_exact_original() {
    let temporary = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![Reply::Hold("Holding queue admission.")],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let mut client = connect(&state, &endpoint.url).await;
    let session = new_session(&mut client, workspace.path()).await;
    call(
        &mut client,
        "_co.grida/session/submit",
        prompt_request(&session, "active", "Wait."),
    )
    .await;
    endpoint.request().await;
    enqueue(&mut client, prompt_request(&session, "a", "Run A.")).await;
    enqueue(
        &mut client,
        raster_prompt(&session, "b", "Original.", &raster()),
    )
    .await;
    enqueue(&mut client, prompt_request(&session, "c", "Run C.")).await;
    let original = input(&mut client, &session, "b").await;
    let view = snapshot(&mut client, &session).await;
    call(
        &mut client,
        "_co.grida/session/stop",
        task_basis(&view, &session, "hold-queue"),
    )
    .await;
    let held = wait_snapshot(&mut client, &session, |view| view["current"].is_null()).await;
    let checkout_request = checkout(&held, &session, "unconfirmed-checkout", "b");
    let _ = client.send(CHECKOUT, checkout_request.clone()).await;
    let checked_out = wait_snapshot(&mut client, &session, |view| {
        view["queueCheckout"].is_object()
    })
    .await;
    assert_eq!(queue_ids(&checked_out), ["a", "c"]);
    client.close().await;

    let mut restored = connect(&state, &endpoint.url).await;
    let unattached = restored
        .request(
            "_co.grida/session/queue-action-receipt",
            json!({
                "sessionId":session,"requestId":"unconfirmed-checkout"
            }),
        )
        .await;
    assert!(unattached["error"].is_object(), "{unattached}");
    attach(&mut restored, workspace.path(), &session).await;
    let editing = snapshot(&mut restored, &session).await;
    assert_eq!(editing["queueCheckout"], checked_out["queueCheckout"]);
    assert_eq!(editing["admissionPaused"], true);
    let committed = receipt(&mut restored, &session, "unconfirmed-checkout").await;
    assert_eq!(committed["action"], "checkout");
    assert_eq!(committed["inputId"], "b");
    assert_eq!(
        committed["checkoutId"],
        editing["queueCheckout"]["checkoutId"]
    );
    let exact = call(&mut restored, CHECKOUT, checkout_request).await;
    assert_eq!(exact["sessionRevision"], committed["sessionRevision"]);
    call(
        &mut restored,
        REINSERT,
        json!({"sessionId":session,"requestId":"restore-unchanged","checkoutId":committed["checkoutId"]}),
    )
    .await;
    let waiting = snapshot(&mut restored, &session).await;
    assert_eq!(queue_ids(&waiting), ["a", "b", "c"]);
    assert!(waiting["queueCheckout"].is_null());
    assert_eq!(input(&mut restored, &session, "b").await, original);
    restored.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn queued_raster_steers_one_running_plan_turn_and_replays_once() {
    const CORRECTION: &str = "Use the attached raster in the plan.";
    let temporary = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let (finish_first, first_gate) = oneshot::channel();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::Release("A draft plan.", first_gate),
            Reply::Finished("Plan incorporates the image."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let mut client = connect(&state, &endpoint.url).await;
    let session = new_session(&mut client, workspace.path()).await;
    let mut plan = prompt_request(&session, "plan", "Plan the illustration.");
    plan["operatingRegime"] = "plan".into();
    let active = call(&mut client, "_co.grida/session/submit", plan).await;
    let turn = active["turnId"].as_str().unwrap();
    let first = endpoint.request().await;
    let data = raster();
    enqueue(
        &mut client,
        raster_prompt(&session, "correction", CORRECTION, &data),
    )
    .await;
    let view = snapshot(&mut client, &session).await;
    assert_eq!(queue_ids(&view), ["correction"]);
    assert_eq!(view["queue"][0]["steerable"], true, "{view}");
    let request = steer(&view, &session, "apply-correction", "correction");
    let applied = call(&mut client, STEER, request.clone()).await;
    assert_eq!(applied["turnId"], turn);
    assert!(queue_ids(&snapshot(&mut client, &session).await).is_empty());
    let transferred = input(&mut client, &session, "correction").await;
    assert_eq!(transferred["receipt"]["disposition"], "transferred");
    assert_eq!(transferred["receipt"]["turnId"], turn);
    assert_eq!(call(&mut client, STEER, request.clone()).await, applied);
    let hint = follow_up(
        prompt_request(&session, "plan-hint", "Keep the plan short."),
        Some(turn),
    );
    assert_eq!(call(&mut client, ENQUEUE, hint).await["turnId"], turn);
    assert_eq!(
        input(&mut client, &session, "plan-hint").await["settings"]["operatingRegime"],
        "plan"
    );

    finish_first.send(()).unwrap();
    let updated = endpoint.request().await;
    assert_eq!(updated["model"], first["model"]);
    assert_eq!(updated["tools"], first["tools"]);
    assert_uses_raster(&updated, CORRECTION, &data);
    assert!(updated.to_string().contains("Keep the plan short."));
    let settled = wait_snapshot(&mut client, &session, |view| view["current"].is_null()).await;
    assert_eq!(settled["latest"]["turnId"], turn);
    assert_eq!(settled["latest"]["status"], "succeeded");
    client.close().await;

    let mut restored = connect(&state, &endpoint.url).await;
    attach(&mut restored, workspace.path(), &session).await;
    let history_request = restored
        .send(
            "session/load",
            json!({
                "sessionId":session,"cwd":workspace.path(),"mcpServers":[],
                "_meta":{WINDOW:{"kind":"read","requestId":"replay-correction"}},
            }),
        )
        .await;
    let mut correction_id = None;
    let mut image_id = None;
    loop {
        let frame = restored.read_frame().await;
        if frame["id"] == history_request {
            assert!(frame["result"].is_object(), "{frame}");
            break;
        }
        let content = &frame["params"]["update"]["content"];
        let window = &frame["params"]["_meta"][WINDOW];
        if content["text"] == CORRECTION {
            assert_eq!(window["turnId"], turn, "{frame}");
            assert!(
                correction_id
                    .replace(frame["params"]["update"]["messageId"].clone())
                    .is_none()
            );
        }
        if content["mimeType"] == "image/png" && content["type"] == "resource_link" {
            assert_eq!(window["turnId"], turn, "{frame}");
            assert!(
                image_id
                    .replace(frame["params"]["update"]["messageId"].clone())
                    .is_none()
            );
        }
    }
    assert!(correction_id.as_ref().is_some_and(Value::is_string));
    assert_eq!(image_id, correction_id);
    let observed = receipt(&mut restored, &session, "apply-correction").await;
    assert_eq!(observed["action"], "steer");
    assert_eq!(observed["inputId"], "correction");
    assert_eq!(observed["turnId"], turn);
    assert_eq!(call(&mut restored, STEER, request).await, applied);
    restored.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn stale_or_unsupported_steers_leave_the_accepted_messages_waiting() {
    let temporary = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let (finish_first, first_gate) = oneshot::channel();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::Release("Old turn completes.", first_gate),
            Reply::Hold("New turn is running."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let mut client = connect(&state, &endpoint.url).await;
    let session = new_session(&mut client, workspace.path()).await;
    let first = call(
        &mut client,
        "_co.grida/session/submit",
        prompt_request(&session, "first", "First request."),
    )
    .await;
    endpoint.request().await;
    enqueue(
        &mut client,
        prompt_request(&session, "next", "Next request."),
    )
    .await;
    enqueue(
        &mut client,
        prompt_request(&session, "waiting", "Keep me queued."),
    )
    .await;
    let mut plan = prompt_request(&session, "plan", "Start a new plan.");
    plan["operatingRegime"] = "plan".into();
    enqueue(&mut client, plan).await;
    enqueue(
        &mut client,
        raster_prompt(&session, "missing", "Keep my image.", &raster()),
    )
    .await;
    let mut ultra = prompt_request(&session, "ultra", "Run an independent review.");
    ultra["effort"] = "ultra".into();
    enqueue(&mut client, ultra).await;
    let goal = call(
        &mut client,
        "_co.grida/goal/start",
        goal_request(&session, "goal"),
    )
    .await;
    assert_eq!(goal["disposition"], "queued", "{goal}");

    let old_view = snapshot(&mut client, &session).await;
    let stale = steer(&old_view, &session, "old-target", "ultra");
    finish_first.send(()).unwrap();
    assert!(
        endpoint
            .request()
            .await
            .to_string()
            .contains("Next request.")
    );
    let next_view = snapshot(&mut client, &session).await;
    assert_ne!(next_view["current"]["turnId"], first["turnId"]);
    assert_eq!(
        queue_ids(&next_view),
        ["waiting", "plan", "missing", "ultra", "goal"]
    );
    assert_eq!(next_view["queue"][1]["steerable"], false);
    assert_eq!(next_view["queue"][3]["steerable"], true);
    assert_eq!(next_view["queue"][4]["steerable"], false);
    let mut wrong_turn = steer(&next_view, &session, "wrong-target", "waiting");
    wrong_turn["task"]["turnId"] = first["turnId"].clone();
    let mut future_session = steer(&next_view, &session, "future-session", "missing");
    future_session["task"]["expectedSessionRevision"] =
        (next_view["sessionRevision"].as_u64().unwrap() + 1).into();
    let mut future_control = steer(&next_view, &session, "future-control", "missing");
    future_control["task"]["expectedControlRevision"] =
        (next_view["current"]["controlRevision"].as_u64().unwrap() + 1).into();
    // Only one upload was accepted; remove its retained bytes from this test's private state.
    let scope = std::fs::read_dir(state.join("retained-inputs"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let asset = std::fs::read_dir(scope.join("sources"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    std::fs::remove_file(asset).unwrap();

    for (request, expected) in [
        (stale, "queue_steer_target_unavailable"),
        (wrong_turn, "queue_steer_target_unavailable"),
        (future_session, "stale_session_revision"),
        (future_control, "stale_control_revision"),
        (
            steer(&next_view, &session, "cannot-switch-plan", "plan"),
            "queued_input_not_steerable",
        ),
        (
            steer(&next_view, &session, "attachment-unavailable", "missing"),
            "retained_image_unavailable",
        ),
        (
            steer(&next_view, &session, "cannot-switch-goal", "goal"),
            "queued_input_not_steerable",
        ),
    ] {
        let id = request["task"]["requestId"].as_str().unwrap().to_owned();
        let denied = client.request(STEER, request).await;
        assert_eq!(denied["error"]["data"], expected, "{denied}");
        assert!(receipt(&mut client, &session, &id).await.is_null());
        assert_eq!(
            queue_ids(&snapshot(&mut client, &session).await),
            ["waiting", "plan", "missing", "ultra", "goal"]
        );
    }
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn queued_guidance_steers_active_goal_without_replacing_its_objective() {
    const GUIDANCE: &str = "Keep the exported file at its existing size.";
    let temporary = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let (finish_first, first_gate) = oneshot::channel();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::Release("The export is in progress.", first_gate),
            Reply::Hold("Continuing the original goal."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let mut client = connect(&state, &endpoint.url).await;
    let session = new_session(&mut client, workspace.path()).await;
    let accepted = call(
        &mut client,
        "_co.grida/goal/start",
        goal_request(&session, "goal"),
    )
    .await;
    assert_eq!(accepted["inputId"], "goal");
    let first_request = endpoint.request().await;
    assert!(first_request["tools"].to_string().contains("goal_report"));
    let scope = json!({"sessionId":session});
    let starting = call(&mut client, "_co.grida/goal/inspect", scope.clone()).await;
    let turn = starting["goal"]["reservation"]["turn"]
        .as_str()
        .unwrap_or_else(|| panic!("{starting}"));
    enqueue(&mut client, prompt_request(&session, "guidance", GUIDANCE)).await;
    let view = snapshot(&mut client, &session).await;
    assert_eq!(view["current"]["turnId"], turn);
    assert_eq!(view["queue"][0]["steerable"], true);
    let applied = call(
        &mut client,
        STEER,
        steer(&view, &session, "steer-goal", "guidance"),
    )
    .await;
    assert_eq!(applied["turnId"], turn);
    let hint = follow_up(
        prompt_request(&session, "goal-hint", "Use the original colors."),
        Some(turn),
    );
    assert_eq!(call(&mut client, ENQUEUE, hint).await["turnId"], turn);
    finish_first.send(()).unwrap();
    let updated = endpoint.request().await;
    assert!(updated.to_string().contains(GUIDANCE));
    assert!(updated.to_string().contains("Use the original colors."));
    assert_eq!(updated["model"], first_request["model"]);
    assert_eq!(updated["tools"], first_request["tools"]);
    let continued = call(&mut client, "_co.grida/goal/inspect", scope).await;
    for field in ["basis", "objective", "remaining", "reservation"] {
        assert_eq!(continued["goal"][field], starting["goal"][field], "{field}");
    }
    assert!(queue_ids(&snapshot(&mut client, &session).await).is_empty());
    client.close().await;
    endpoint.done().await;
}

fn follow_up(mut request: Value, turn: Option<&str>) -> Value {
    request["destination"] = match turn {
        Some(turn) => json!({"kind":"steer","expectedTurnId":turn}),
        None => json!({"kind":"queue"}),
    };
    request
}

async fn matching_messages(
    client: &mut Client,
    workspace: &Path,
    session: &str,
    text: &str,
) -> Vec<(Value, Value)> {
    let history = client
        .send(
            "session/load",
            json!({
                "sessionId":session,"cwd":workspace,"mcpServers":[],
                "_meta":{WINDOW:{"kind":"read","requestId":"read-identical-messages"}},
            }),
        )
        .await;
    let mut matches = Vec::new();
    loop {
        let frame = client.read_frame().await;
        if frame["id"] == history {
            assert!(frame["result"].is_object(), "{frame}");
            break;
        }
        if frame["params"]["update"]["content"]["text"] == text {
            let meta = &frame["params"]["_meta"][WINDOW];
            matches.push((meta["inputId"].clone(), meta["turnId"].clone()));
        }
    }
    matches
}

#[tokio::test]
async fn ultra_selection_can_steer_the_observed_turn_or_queue_an_independent_run() {
    let temporary = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let (finish, gate) = oneshot::channel();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::StreamThenRelease("A first pass.", gate),
            Reply::Finished("Applied the correction."),
            Reply::Hold("Independent review."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let mut client = connect(&state, &endpoint.url).await;
    let session = new_session(&mut client, workspace.path()).await;
    let submission = client
        .send(
            "_co.grida/session/submit",
            prompt_request(&session, "first", "Draft an itinerary."),
        )
        .await;
    let mut active = None;
    let mut visible = None;
    while active.is_none() || visible.is_none() {
        let frame = client.read_frame().await;
        if frame["id"] == submission {
            active = Some(frame["result"]["turnId"].clone());
        } else if frame["params"]["update"]["content"]["text"] == "A first pass." {
            visible = Some(frame["params"]["_meta"]["co.grida/session/updates"]["turnId"].clone());
        }
    }
    assert_eq!(active, visible);
    let turn = active.as_ref().unwrap().as_str().unwrap();
    let initial = endpoint.request().await;
    let view = snapshot(&mut client, &session).await;
    assert_eq!(view["steerTarget"], json!({"turnId":turn,"images":true}));
    let mut correction = prompt_request(&session, "correction", "Use local trains.");
    correction["effort"] = "ultra".into();
    let request = follow_up(correction.clone(), Some(turn));
    let applied = call(&mut client, ENQUEUE, request.clone()).await;
    assert_eq!(applied["outcome"], json!({"kind":"steered","turnId":turn}));
    assert_eq!(applied["disposition"], "transferred");
    assert!(queue_ids(&snapshot(&mut client, &session).await).is_empty());
    correction["inputId"] = "separate".into();
    let queued = call(&mut client, ENQUEUE, follow_up(correction, None)).await;
    assert_eq!(queued["outcome"], json!({"kind":"queued"}));
    let view = snapshot(&mut client, &session).await;
    assert_eq!(queue_ids(&view), ["separate"]);
    assert_eq!(view["queue"][0]["settings"]["effort"], "ultra");
    assert_eq!(view["queue"][0]["steerable"], true);
    let late_transfer = steer(&view, &session, "after-claim", "separate");
    // While the original answer is still streaming, the running turn
    // already owns the correction. The waiting twin has no message yet.
    assert_eq!(
        matching_messages(&mut client, workspace.path(), &session, "Use local trains.").await,
        vec![(json!("correction"), json!(turn))]
    );
    finish.send(()).unwrap();
    let updated = endpoint.request().await;
    assert_eq!(updated["tools"], initial["tools"]);
    assert_eq!(
        updated["input"]
            .to_string()
            .matches("Use local trains.")
            .count(),
        1
    );
    let independent = endpoint.request().await;
    assert!(independent["tools"].to_string().contains("delegate_review"));
    assert!(!initial["tools"].to_string().contains("delegate_review"));
    let next = snapshot(&mut client, &session).await;
    assert_ne!(next["current"]["turnId"], turn);
    // A row action racing an independent claim cannot redirect the new turn.
    assert_eq!(
        client.request(STEER, late_transfer).await["error"]["data"],
        "queue_steer_target_unavailable"
    );
    let claimed = input(&mut client, &session, "separate").await;
    assert_eq!(claimed["receipt"]["disposition"], "claimed");
    assert_eq!(claimed["receipt"]["turnId"], next["current"]["turnId"]);
    assert_eq!(
        input(&mut client, &session, "correction").await["receipt"],
        applied
    );
    assert_eq!(call(&mut client, ENQUEUE, request.clone()).await, applied);
    client.close().await;

    // Recover the accepted correction even when this launch cannot start Ultra.
    let mut restored = connect_with(&state, &endpoint.url, Offers::WithoutSubagents).await;
    attach(&mut restored, workspace.path(), &session).await;
    assert_eq!(
        input(&mut restored, &session, "correction").await["receipt"],
        applied
    );
    assert_eq!(call(&mut restored, ENQUEUE, request.clone()).await, applied);
    let mut changed = request.clone();
    changed["effort"] = "standard".into();
    assert!(restored.request(ENQUEUE, changed).await["error"].is_object());
    let mut changed = request.clone();
    changed["prompt"][0]["text"] = "Changed.".into();
    assert_eq!(
        restored.request(ENQUEUE, changed).await["error"]["data"],
        "submission_input_changed"
    );
    let mut fresh = request.clone();
    fresh["inputId"] = "new-ultra".into();
    assert_eq!(
        restored.request(ENQUEUE, fresh).await["error"]["code"],
        -32601
    );
    assert!(
        restored
            .request(ENQUEUE, follow_up(request.clone(), None))
            .await["error"]
            .is_object()
    );
    assert!(
        restored
            .request(ENQUEUE, follow_up(request.clone(), Some("different")))
            .await["error"]
            .is_object()
    );
    let correction_turns = matching_messages(
        &mut restored,
        workspace.path(),
        &session,
        "Use local trains.",
    )
    .await;
    assert_eq!(
        correction_turns,
        vec![
            (json!("correction"), json!(turn)),
            (json!("separate"), next["current"]["turnId"].clone())
        ]
    );
    restored.close().await;

    let mut legacy = connect_with(&state, &endpoint.url, Offers::WithoutFollowUp).await;
    attach(&mut legacy, workspace.path(), &session).await;
    assert!(
        snapshot(&mut legacy, &session)
            .await
            .get("steerTarget")
            .is_none()
    );
    assert!(
        input(&mut legacy, &session, "correction").await["receipt"]
            .get("outcome")
            .is_none()
    );
    assert!(legacy.request(ENQUEUE, request).await["error"].is_object());
    legacy.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn completed_target_queues_once_behind_waiting_work_and_replays_after_restart() {
    let temporary = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let (finish, gate) = oneshot::channel();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::Finished("Initial response."),
            Reply::Release("Successor finishes.", gate),
            Reply::Finished("Earlier queue item."),
            Reply::Finished("Independent follow-up."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let mut client = connect(&state, &endpoint.url).await;
    let session = new_session(&mut client, workspace.path()).await;
    let completed = call(
        &mut client,
        "_co.grida/session/submit",
        prompt_request(&session, "one", "First task."),
    )
    .await;
    endpoint.request().await;
    wait_snapshot(&mut client, &session, |view| view["current"].is_null()).await;
    let active = call(
        &mut client,
        "_co.grida/session/submit",
        prompt_request(&session, "two", "Another task."),
    )
    .await;
    endpoint.request().await;
    enqueue(
        &mut client,
        prompt_request(&session, "waiting", "Do this before the follow-up."),
    )
    .await;
    let mut request = follow_up(
        prompt_request(&session, "late", "Make this change."),
        completed["turnId"].as_str(),
    );
    request["effort"] = "ultra".into();
    // Lose the response. Polling by session observes the durable decision.
    client.send(ENQUEUE, request.clone()).await;
    let view = wait_snapshot(&mut client, &session, |view| view["queuedInputs"] == 2).await;
    assert_eq!(view["current"]["turnId"], active["turnId"]);
    assert_eq!(queue_ids(&view), ["waiting", "late"]);
    assert_eq!(view["queue"][1]["settings"]["effort"], "ultra");
    finish.send(()).unwrap();
    let prior = endpoint.request().await;
    assert!(!prior.to_string().contains("Make this change."));
    let separate = endpoint.request().await;
    assert!(separate["tools"].to_string().contains("delegate_review"));
    assert_eq!(
        separate["input"]
            .to_string()
            .matches("Make this change.")
            .count(),
        1
    );
    let settled = wait_snapshot(&mut client, &session, |view| {
        view["current"].is_null() && queue_ids(view).is_empty()
    })
    .await;
    client.close().await;
    let mut restored = connect(&state, &endpoint.url).await;
    attach(&mut restored, workspace.path(), &session).await;
    let inspected = input(&mut restored, &session, "late").await;
    assert_eq!(inspected["receipt"]["turnId"], settled["latest"]["turnId"]);
    assert_eq!(inspected["receipt"]["disposition"], "completed");
    let outcome = json!({"kind":"queued","reason":"target_unavailable"});
    assert_eq!(inspected["receipt"]["outcome"], outcome);
    let original = call(&mut restored, ENQUEUE, request.clone()).await;
    assert_eq!(original["outcome"], outcome);
    assert_eq!(original["disposition"], "queued");
    request.as_object_mut().unwrap().remove("destination");
    assert!(restored.request(ENQUEUE, request).await["error"].is_object());
    assert!(queue_ids(&snapshot(&mut restored, &session).await).is_empty());
    restored.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn corrections_to_running_ultra_keep_its_execution_and_all_selected_parts() {
    use sha2::{Digest, Sha256};
    let temporary = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let (finish, gate) = oneshot::channel();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::Release("First pass.", gate),
            Reply::Finished("Revised."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let mut client = connect(&state, &endpoint.url).await;
    let session = new_session(&mut client, workspace.path()).await;
    let mut first = prompt_request(&session, "first", "Prepare a slide.");
    first["effort"] = "ultra".into();
    let accepted = call(&mut client, "_co.grida/session/submit", first).await;
    let turn = accepted["turnId"].as_str().unwrap();
    let initial = endpoint.request().await;
    assert!(initial["tools"].to_string().contains("delegate_review"));
    let root = workspace.path().canonicalize().unwrap();
    let path = root.join("preview.png");
    let bytes = STANDARD.decode(raster()).unwrap();
    std::fs::write(&path, &bytes).unwrap();
    let mut mixed = follow_up(
        prompt_request(&session, "mixed", "Use this picture and directory."),
        Some(turn),
    );
    mixed["attachments"] = json!([
        {"kind":"image","selection":{"source":"disk","name":"preview.png","path":path,"sha256":Sha256::digest(&bytes).to_vec()}},
        {"kind":"reference","reference":{"name":"source","path":root.join("source"),"mimeType":"inode/directory"}}
    ]);
    let mut invalid = mixed.clone();
    invalid["inputId"] = "invalid".into();
    invalid["attachments"][1]["reference"]["workspacePath"] = "different".into();
    assert!(client.request(ENQUEUE, invalid).await["error"].is_object());
    assert!(
        client
            .request(
                "_co.grida/session/input",
                json!({"sessionId":session,"inputId":"invalid"})
            )
            .await["error"]
            .is_object()
    );
    let mut ultra = follow_up(
        prompt_request(&session, "ultra", "Keep the headline."),
        Some(turn),
    );
    ultra["effort"] = "ultra".into();
    let pending = [
        client.send(ENQUEUE, mixed.clone()).await,
        client.send(ENQUEUE, ultra).await,
    ];
    for _ in pending {
        let reply = client.read_reply().await;
        assert!(pending.contains(&reply["id"].as_u64().unwrap()));
        assert_eq!(
            reply["result"]["outcome"],
            json!({"kind":"steered","turnId":turn}),
            "{reply}"
        );
    }
    std::fs::remove_file(&path).unwrap();
    assert_eq!(call(&mut client, ENQUEUE, mixed).await["turnId"], turn);
    assert_eq!(
        input(&mut client, &session, "mixed").await["settings"]["effort"],
        "ultra"
    );
    finish.send(()).unwrap();
    let revised = endpoint.request().await;
    assert_eq!(revised["tools"], initial["tools"]);
    let body = revised["input"].to_string();
    for needle in [
        "Use this picture and directory.",
        "Keep the headline.",
        "data:image/png;base64,",
        root.join("source").to_str().unwrap(),
    ] {
        assert_eq!(body.matches(needle).count(), 1, "{needle}: {body}");
    }
    let settled = wait_snapshot(&mut client, &session, |view| view["current"].is_null()).await;
    assert_eq!(settled["latest"]["turnId"], turn);
    assert!(queue_ids(&settled).is_empty());
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn open_question_blocks_follow_up_steering_even_while_the_turn_runs() {
    let temporary = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let (ask, gate) = oneshot::channel();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::After(
                gate,
                Box::new(Reply::Tool(
                    "question_async",
                    r#"{"question":"Which edition?", "options":["Screen", "Print"]}"#,
                )),
            ),
            Reply::Hold("Independent progress."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let mut client = connect(&state, &endpoint.url).await;
    let session = new_session(&mut client, workspace.path()).await;
    let started = call(
        &mut client,
        "_co.grida/session/submit",
        prompt_request(&session, "first", "Prepare the export."),
    )
    .await;
    let turn = started["turnId"].as_str().unwrap();
    endpoint.request().await;
    let mut ultra = prompt_request(&session, "waiting", "Check the color palette.");
    ultra["effort"] = "ultra".into();
    enqueue(&mut client, ultra).await;
    let before = snapshot(&mut client, &session).await;
    assert_eq!(before["queue"][0]["steerable"], true);
    ask.send(()).unwrap();
    endpoint.request().await;
    let view = snapshot(&mut client, &session).await;
    assert_eq!(view["current"]["inputNeeded"], true, "{view}");
    assert_eq!(view["current"]["disposition"], "running");
    assert!(view.get("steerTarget").is_none());
    assert_eq!(view["queue"][0]["steerable"], false);
    assert_ne!(
        before["current"]["controlRevision"],
        view["current"]["controlRevision"]
    );
    for (basis, id, code) in [
        (&before, "before-question", "stale_control_revision"),
        (&view, "during-question", "queue_steer_target_unavailable"),
    ] {
        let refused = client
            .request(STEER, steer(basis, &session, id, "waiting"))
            .await;
        assert_eq!(refused["error"]["data"], code, "{refused}");
    }
    let request = follow_up(
        prompt_request(&session, "next", "Use the print edition."),
        Some(turn),
    );
    let receipt = call(&mut client, ENQUEUE, request).await;
    assert_eq!(
        receipt["outcome"],
        json!({"kind":"queued","reason":"target_unavailable"})
    );
    let waiting = snapshot(&mut client, &session).await;
    assert_eq!(waiting["current"]["inputNeeded"], true);
    assert_eq!(queue_ids(&waiting), ["waiting", "next"]);
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn changed_selection_cannot_reroute_a_fallback_or_rebind_a_running_correction() {
    let temporary = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    let state = temporary.path().join("state");
    let (finish, gate) = oneshot::channel();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::Release("Working.", gate),
            Reply::Finished("Updated."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let mut client = connect(&state, &endpoint.url).await;
    let session = new_session(&mut client, workspace.path()).await;
    let first = call(
        &mut client,
        "_co.grida/session/submit",
        prompt_request(&session, "first", "Start."),
    )
    .await;
    let turn = first["turnId"].as_str().unwrap();
    endpoint.request().await;
    let selection = call(
        &mut client,
        "_co.grida/session/selection/update",
        json!({
            "sessionId":session, "cwd":workspace.path(), "operationId":"change",
            "expectedRevision":0,"selection":{"model":"different-model","effort":"medium"}
        }),
    )
    .await;
    assert_eq!(selection["revision"], 1);
    let mut request = follow_up(
        prompt_request(&session, "correction", "Adjust this turn."),
        Some(turn),
    );
    request["_meta"] = json!({"co.grida/selectionRevision":1});
    let accepted = call(&mut client, ENQUEUE, request.clone()).await;
    assert_eq!(accepted["outcome"], json!({"kind":"steered","turnId":turn}));
    finish.send(()).unwrap();
    let revised = endpoint.request().await;
    assert_eq!(revised["model"], MODEL);
    assert!(revised["input"].to_string().contains("Adjust this turn."));
    wait_snapshot(&mut client, &session, |view| view["current"].is_null()).await;
    request["inputId"] = "late".into();
    for (revision, code) in [
        (Some(1), "chat_selection_route_changed"),
        (Some(2), "chat_selection_revision_changed"),
        (None, "chat_selection_revision_changed"),
    ] {
        request["_meta"] = revision.map_or(
            Value::Null,
            |value| json!({"co.grida/selectionRevision":value}),
        );
        let refused = client.request(ENQUEUE, request.clone()).await;
        assert_eq!(refused["error"]["data"], code, "{refused}");
    }
    assert!(queue_ids(&snapshot(&mut client, &session).await).is_empty());
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn queued_ultra_row_steers_once_without_changing_the_running_turn_effort() {
    const CORRECTION: &str = "Keep the draft under 200 words.";
    for running_ultra in [false, true] {
        let temporary = TempDir::new().unwrap();
        let workspace = TempDir::new().unwrap();
        let state = temporary.path().join("state");
        let (finish, gate) = oneshot::channel();
        let mut endpoint = Endpoint::start_protocol(
            ProviderProtocol::Responses,
            vec![
                Reply::Release("Initial draft.", gate),
                Reply::Finished("Revised draft."),
            ],
            Some(TEST_CREDENTIAL),
        )
        .await;
        // The existing row action also works without direct follow-up negotiation.
        let mut client = connect_with(&state, &endpoint.url, Offers::WithoutFollowUp).await;
        let session = new_session(&mut client, workspace.path()).await;
        let mut first = prompt_request(&session, "first", "Draft an article.");
        if running_ultra {
            first["effort"] = "ultra".into();
        }
        let accepted = call(&mut client, "_co.grida/session/submit", first).await;
        let turn = accepted["turnId"].as_str().unwrap();
        let initial = endpoint.request().await;
        assert_eq!(
            initial["tools"].to_string().contains("delegate_review"),
            running_ultra
        );
        let mut queued = prompt_request(&session, "correction", CORRECTION);
        queued["effort"] = "ultra".into();
        enqueue(&mut client, queued).await;
        let view = snapshot(&mut client, &session).await;
        assert_eq!(queue_ids(&view), ["correction"]);
        assert_eq!(view["queue"][0]["settings"]["effort"], "ultra");
        let transfer = steer(&view, &session, "apply-ultra", "correction");
        let response = client.request(STEER, transfer.clone()).await;
        assert_eq!(view["queue"][0]["steerable"], true, "{response}");
        let applied = &response["result"];
        assert_eq!(applied["turnId"], turn, "{response}");
        assert_eq!(applied["inputId"], "correction");
        assert_eq!(&call(&mut client, STEER, transfer).await, applied);
        assert!(queue_ids(&snapshot(&mut client, &session).await).is_empty());
        let source = input(&mut client, &session, "correction").await;
        assert_eq!(source["receipt"]["disposition"], "transferred");
        assert_eq!(source["receipt"]["turnId"], turn);
        finish.send(()).unwrap();
        let revised = endpoint.request().await;
        assert_eq!(revised["model"], initial["model"]);
        assert_eq!(revised["tools"], initial["tools"]);
        assert_eq!(revised["reasoning"], initial["reasoning"]);
        assert_eq!(revised["input"].to_string().matches(CORRECTION).count(), 1);
        let settled = wait_snapshot(&mut client, &session, |view| view["current"].is_null()).await;
        assert_eq!(settled["latest"]["turnId"], turn);
        assert_eq!(
            matching_messages(&mut client, workspace.path(), &session, CORRECTION).await,
            vec![(json!("correction"), json!(turn))]
        );
        client.close().await;
        endpoint.done().await;
    }
}
