//! GRIDA-SEC-004 — private attachment intake and exact restart recovery.

use super::approvals::Stdio as StdioClient;
use super::lifecycle::{queue_basis, task_basis};
use super::*;
use agent_kit_core::{ChangeId, SessionId};
use base64::{Engine, engine::general_purpose::STANDARD};

const IMAGE_MODEL: &str = "gpt-6.1-sol";
const GATEWAY_PNG_MODEL: &str = "openai/gpt-5.6-sol";
const GATEWAY_ENDPOINT: &str = "https://grida.co/api/v1/ai";
const ARTIFACTS: &str = "co.grida/session/artifacts";
const INPUT_IMAGE: &str = "co.grida/session/input-image";

#[path = "tool_images.rs"]
mod tool_images;

#[path = "raster_images.rs"]
mod raster_images;

#[path = "queued_text.rs"]
mod queued_text;

fn input_image_initialize() -> Value {
    let mut value = extension_initialize();
    value["clientCapabilities"]["_meta"][INPUT_IMAGE] = 1.into();
    value["clientCapabilities"]["_meta"]["co.grida/session/compact"] = 1.into();
    value
}

async fn input_image_identity(
    client: &mut StdioClient,
    session: &str,
    cwd: &Path,
) -> (String, String) {
    let id = client
        .send(
            "session/load",
            json!({"sessionId":session,"cwd":cwd,"mcpServers":[]}),
        )
        .await;
    let mut identity = None;
    loop {
        let frame = client.read_frame().await;
        if frame["id"] == id {
            assert!(frame["result"].is_object(), "{frame}");
            break;
        }
        let update = &frame["params"]["update"];
        if update["sessionUpdate"] == "user_message_chunk"
            && update["content"]["type"] == "resource_link"
            && update["content"]["mimeType"] == "image/png"
        {
            identity = Some((
                update["messageId"].as_str().unwrap().to_owned(),
                update["content"]["uri"].as_str().unwrap().to_owned(),
            ));
        }
    }
    identity.expect("recorded input PNG link")
}

async fn read_input_image(
    client: &mut StdioClient,
    session: &str,
    message: &str,
    uri: &str,
) -> Value {
    client
        .request(
            "_co.grida/session/read-input-image",
            json!({"sessionId":session,"messageId":message,"attachmentUri":uri}),
        )
        .await
}

#[tokio::test]
async fn input_image_reads_preserve_queued_originals_after_compaction_restart_and_model_change() {
    use std::fs;
    let directory = TempDir::new().unwrap();
    let state = directory.path().join("state");
    let workspace = TempDir::new().unwrap();
    let original = png([12, 34, 56]);
    let data = STANDARD.encode(&original);
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::Hold("Earlier work is waiting."),
            Reply::Finished("The supplied image was observed."),
            Reply::Finished("Older large task answered."),
            Reply::Finished("Recent large task answered."),
            Reply::Finished("Earlier visual task and decisions summarized."),
            Reply::Finished("The earlier request was revised."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let mut first = stdio(&state, &endpoint.url, IMAGE_MODEL);
    let ready = first.request("initialize", input_image_initialize()).await;
    assert_eq!(
        ready["result"]["agentCapabilities"]["_meta"][INPUT_IMAGE],
        1
    );
    let created = first
        .request(
            "session/new",
            json!({"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    first
        .request(
            "_co.grida/session/submit",
            super::lifecycle::prompt_request(session, "earlier", "Wait for more input."),
        )
        .await;
    endpoint.request().await;
    let accepted = first
        .request(
            "_co.grida/session/enqueue",
            upload(session, "queued-image", &data),
        )
        .await;
    assert_eq!(accepted["result"]["disposition"], "queued", "{accepted}");
    let invalid = read_input_image(
        &mut first,
        session,
        "not-recorded",
        "urn:grida:retained-attachment:input/not-recorded",
    )
    .await;
    assert_eq!(invalid["error"]["data"], "input_image_unavailable");
    let current = snapshot(&mut first, session).await;
    first
        .request(
            "_co.grida/session/stop",
            task_basis(&current, session, "hold-image-queue"),
        )
        .await;
    settled(&mut first, session).await;
    first.close().await;

    let mut client = stdio(&state, &endpoint.url, IMAGE_MODEL);
    client.request("initialize", input_image_initialize()).await;
    client
        .request(
            "session/load",
            json!({"sessionId":session,"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    let held = snapshot(&mut client, session).await;
    assert_eq!(held["queue"][0]["inputId"], "queued-image");
    client
        .request(
            "_co.grida/session/resume-queue",
            queue_basis(&held, session, "release-image-queue"),
        )
        .await;
    let inference = endpoint.request().await;
    assert!(inference.to_string().contains(&data));
    settled(&mut client, session).await;
    let (message, uri) = input_image_identity(&mut client, session, workspace.path()).await;
    let before = snapshot(&mut client, session).await;
    let opened = read_input_image(&mut client, session, &message, &uri).await;
    assert_eq!(
        opened["result"],
        json!({"messageId":message,"attachmentUri":uri,"mimeType":"image/png","data":data})
    );
    assert_eq!(snapshot(&mut client, session).await, before);
    assert!(endpoint.requests.try_recv().is_err());
    let history = client
        .request("_co.grida/session/history", json!({"sessionId":session}))
        .await;
    let messages = history["result"]["messages"].as_array().unwrap();
    let assistant = messages
        .iter()
        .find(|item| item["role"] == "assistant")
        .unwrap()["anchor"]["message"]
        .as_str()
        .unwrap();
    assert_eq!(
        read_input_image(&mut client, session, assistant, &uri).await["error"]["data"],
        "input_image_unavailable"
    );
    let anchor = messages
        .iter()
        .find(|item| item["anchor"]["message"] == message)
        .unwrap()["anchor"]
        .clone();
    let forked = client.request("_co.grida/session/fork",json!({"sessionId":session,"requestId":"fork-image-reference","expectedHistory":history["result"]["basis"],"anchor":anchor})).await;
    let fork = forked["result"]["sessionId"].as_str().unwrap();
    client
        .request(
            "session/load",
            json!({"sessionId":fork,"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    assert_eq!(
        read_input_image(&mut client, fork, &message, &uri).await["error"]["data"],
        "input_image_unavailable"
    );
    for index in 0..2 {
        let text = format!("Large task {index}: {}", "x".repeat(115_000));
        let result = client
            .request(
                "session/prompt",
                json!({"sessionId":session,"prompt":[{"type":"text","text":text}]}),
            )
            .await;
        assert_eq!(result["result"]["stopReason"], "end_turn", "{result}");
        endpoint.request().await;
    }
    let compacted = client
        .request(
            "_co.grida/session/compact",
            json!({"sessionId":session,"requestId":"compact-old-image"}),
        )
        .await;
    assert_eq!(compacted["result"]["status"], "installed", "{compacted}");
    endpoint.request().await;
    assert_eq!(
        read_input_image(&mut client, session, &message, &uri).await["result"],
        opened["result"]
    );
    client.close().await;

    let mut reader = stdio(&state, &endpoint.url, "fixture-model");
    let ready = reader.request("initialize", input_image_initialize()).await;
    assert_eq!(
        ready["result"]["agentCapabilities"]["promptCapabilities"]["image"],
        false
    );
    assert_eq!(
        ready["result"]["agentCapabilities"]["_meta"][INPUT_IMAGE],
        1
    );
    let detached = read_input_image(&mut reader, session, &message, &uri).await;
    assert!(detached["error"].is_object());
    assert_eq!(
        input_image_identity(&mut reader, session, workspace.path()).await,
        (message.clone(), uri.clone())
    );
    assert_eq!(
        read_input_image(&mut reader, session, &message, &uri).await["result"],
        opened["result"]
    );
    for (wrong_message, wrong_uri) in [
        ("other-message", uri.as_str()),
        (message.as_str(), "file:///etc/passwd"),
        (
            message.as_str(),
            "urn:grida:retained-attachment:input/invented",
        ),
    ] {
        let refused = read_input_image(&mut reader, session, wrong_message, wrong_uri).await;
        assert_eq!(
            refused["error"]["data"], "input_image_unavailable",
            "{refused}"
        );
    }
    let foreign = reader
        .request(
            "session/new",
            json!({"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    let refused = read_input_image(
        &mut reader,
        foreign["result"]["sessionId"].as_str().unwrap(),
        &message,
        &uri,
    )
    .await;
    assert_eq!(refused["error"]["data"], "input_image_unavailable");
    let owner = fs::read_dir(state.join("retained-inputs"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let source = fs::read_dir(owner.join("sources"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| {
            path.extension()
                .is_some_and(|extension| extension == "asset")
        })
        .unwrap();
    let stored = fs::read(&source).unwrap();
    let lock = owner.join("owner.lock");
    let moved_lock = owner.join("owner.lock-preview-fixture");
    fs::rename(&lock, &moved_lock).unwrap();
    assert_eq!(
        read_input_image(&mut reader, session, &message, &uri).await["error"]["data"],
        "input_image_unavailable"
    );
    assert!(!lock.exists());
    fs::rename(&moved_lock, &lock).unwrap();
    let mut replaced = stored.clone();
    *replaced.last_mut().unwrap() ^= 1;
    fs::write(&source, &replaced).unwrap();
    assert_eq!(
        read_input_image(&mut reader, session, &message, &uri).await["error"]["data"],
        "input_image_unavailable"
    );
    fs::write(&source, &stored).unwrap();
    assert_eq!(
        read_input_image(&mut reader, session, &message, &uri).await["result"],
        opened["result"]
    );
    fs::remove_file(&source).unwrap();
    assert_eq!(
        read_input_image(&mut reader, session, &message, &uri).await["error"]["data"],
        "input_image_unavailable"
    );
    assert!(!source.exists());
    assert!(endpoint.requests.try_recv().is_err());
    fs::write(&source, &stored).unwrap();
    std::fs::set_permissions(&source, std::os::unix::fs::PermissionsExt::from_mode(0o600)).unwrap();
    assert_eq!(
        read_input_image(&mut reader, session, &message, &uri).await["result"],
        opened["result"]
    );
    let history = reader
        .request("_co.grida/session/history", json!({"sessionId":session}))
        .await;
    let target = history["result"]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| {
            item["role"] == "user"
                && item["editable"] == true
                && item["anchor"]["message"] != message
        })
        .unwrap()["anchor"]
        .clone();
    let revised = reader.request("_co.grida/session/revise",json!({"sessionId":session,"requestId":"revise-before-image","expectedSessionRevision":history["result"]["sessionRevision"],"expectedHistory":history["result"]["basis"],"anchor":target,"replacementInputId":"replacement-before-image","prompt":[{"type":"text","text":"Revise the earlier request."}]})).await;
    assert!(revised["result"].is_object(), "{revised}");
    endpoint.request().await;
    settled(&mut reader, session).await;
    assert_eq!(
        read_input_image(&mut reader, session, &message, &uri).await["error"]["data"],
        "input_image_unavailable"
    );
    assert!(source.exists());
    assert!(endpoint.requests.try_recv().is_err());
    reader.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn input_image_reads_require_private_negotiation_and_recorded_asset_identity() {
    let directory = TempDir::new().unwrap();
    let state = directory.path().join("state");
    let mut endpoint =
        Endpoint::start_protocol(ProviderProtocol::Responses, vec![], Some(TEST_CREDENTIAL)).await;
    let mut plain = stdio(&state, &endpoint.url, "fixture-model");
    plain.request("initialize", extension_initialize()).await;
    let refused = read_input_image(
        &mut plain,
        "any",
        "message",
        "urn:grida:retained-attachment:input/id",
    )
    .await;
    assert_eq!(refused["error"]["code"], -32601, "{refused}");
    plain.close().await;
    let (host, url) = shared_server(&state, &endpoint.url).await;
    let mut socket = connect_shared(&url, Some(SERVER_TOKEN), None, None)
        .await
        .unwrap();
    let ready = ws_rpc(&mut socket, 1, "initialize", input_image_initialize()).await;
    assert!(ready["result"]["agentCapabilities"]["_meta"][INPUT_IMAGE].is_null());
    let refused = ws_rpc(&mut socket,2,"_co.grida/session/read-input-image",json!({"sessionId":"any","messageId":"message","attachmentUri":"urn:grida:retained-attachment:input/id"})).await;
    assert_eq!(refused["error"]["code"], -32601, "{refused}");
    drop(socket);
    super::lifecycle::terminate_shared_server(host).await;
    assert!(endpoint.requests.try_recv().is_err());
    endpoint.done().await;
}

#[tokio::test]
async fn requested_library_selection_survives_restart_and_replays_the_exact_answer() {
    const LIST: &str = "co.grida/session/library-selections";
    const ANSWER: &str = "co.grida/session/answer-library-selection";
    const QUERY: &str = r#"{"initial_search_query":"geometric print"}"#;
    const SELECTION: &str = "2869f043-e4ee-41bd-8965-1d5b739e0542";
    let list_method = format!("_{LIST}");
    let answer_method = format!("_{ANSWER}");
    let directory = TempDir::new().unwrap();
    let state = directory.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint = Endpoint::start_protocol_with_wait(
        ProviderProtocol::Responses,
        vec![
            Reply::Tool("design_search", QUERY),
            Reply::Finished("Selected material received."),
            Reply::Tool("design_search", QUERY),
            Reply::Finished("Continued without material."),
            Reply::Finished("Ordinary prompt."),
        ],
        Some(TEST_CREDENTIAL),
        // The fixture leaves the provider idle across two process restarts
        // and competing durable answers under concurrent suite I/O.
        WAIT * 3,
    )
    .await;
    let mut initialize = extension_initialize();
    initialize["clientCapabilities"]["_meta"][LIST] = 1.into();
    initialize["clientCapabilities"]["_meta"][ANSWER] = 1.into();
    let mut first = stdio(&state, &endpoint.url, IMAGE_MODEL);
    let initialized = first.request("initialize", initialize.clone()).await;
    assert_eq!(initialized["result"]["agentCapabilities"]["_meta"][LIST], 1);
    assert_eq!(
        initialized["result"]["agentCapabilities"]["_meta"][ANSWER],
        1
    );
    let created = first
        .request(
            "session/new",
            json!({"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    let mut prompt =
        super::lifecycle::prompt_request(session, "select", "Find a visual reference.");
    prompt["allowLibrarySelection"] = true.into();
    let started = first
        .request("_co.grida/session/submit", prompt.clone())
        .await;
    let turn = started["result"]["turnId"].as_str().unwrap();
    let listing = json!({"sessionId":session,"turnId":turn});
    let offered = endpoint.request().await;
    assert!(
        offered["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["name"] == "design_search")
    );
    wait_for_library_selection(&mut first, session).await;
    let pending = first.request(&list_method, listing.clone()).await;
    let selection = &pending["result"]["selections"][0];
    assert_eq!(selection["initialSearchQuery"], "geometric print");
    assert!(selection["waitId"].is_string());
    first.close().await;

    let load = json!({"sessionId":session,"cwd":workspace.path(),"mcpServers":[]});
    let mut partial = stdio(&state, &endpoint.url, IMAGE_MODEL);
    let mut partial_initialize = initialize.clone();
    partial_initialize["clientCapabilities"]["_meta"]
        .as_object_mut()
        .unwrap()
        .remove(ANSWER);
    partial.request("initialize", partial_initialize).await;
    let loaded = partial.request("session/load", load.clone()).await;
    assert!(loaded["result"].is_object(), "{loaded}");
    let unsupported = partial.request(&list_method, listing.clone()).await;
    assert_eq!(unsupported["error"]["code"], -32601);
    let unsupported = partial
        .request("_co.grida/session/submit", prompt.clone())
        .await;
    assert_eq!(
        unsupported["error"]["data"],
        "library_selection_capability_required"
    );
    partial.close().await;

    let mut resumed = stdio(&state, &endpoint.url, IMAGE_MODEL);
    resumed.request("initialize", initialize.clone()).await;
    let unattached = resumed.request(&list_method, listing.clone()).await;
    assert!(unattached["error"].is_object(), "{unattached}");
    let loaded = resumed.request("session/load", load.clone()).await;
    assert!(loaded["result"].is_object(), "{loaded}");
    assert_eq!(
        resumed.request(&list_method, listing.clone()).await["result"],
        pending["result"]
    );
    let mut altered = prompt;
    altered["allowLibrarySelection"] = false.into();
    let changed = resumed.request("_co.grida/session/submit", altered).await;
    assert_eq!(
        changed["error"]["data"],
        "submission_library_selection_changed"
    );
    let waiting = snapshot(&mut resumed, session).await;
    let paused = resumed
        .request(
            "_co.grida/session/pause",
            task_basis(&waiting, session, "pause-before-picking"),
        )
        .await;
    assert!(paused["result"].is_object(), "{paused}");
    let paused = snapshot(&mut resumed, session).await;
    let mut answer = task_basis(&paused, session, "choose-reference");
    let data = STANDARD.encode(png([15, 255, 0]));
    answer["waitId"] = selection["waitId"].clone();
    answer["answer"] = json!({"kind":"selected","id":SELECTION,"data":data});

    let mut invalid = answer.clone();
    invalid["answer"]["data"] = "not-a-png".into();
    let rejected = resumed.request(&answer_method, invalid).await;
    assert_eq!(rejected["error"]["data"], "invalid_png_image");
    let mut wrong = answer.clone();
    wrong["waitId"] = "library-selection/missing".into();
    let rejected = resumed.request(&answer_method, wrong).await;
    assert_eq!(rejected["error"]["data"], "library_selection_unavailable");
    let mut stale = answer.clone();
    stale["expectedSessionRevision"] = waiting["sessionRevision"].clone();
    let rejected = resumed.request(&answer_method, stale).await;
    assert_eq!(
        rejected["error"]["data"],
        "library_selection_no_longer_answerable"
    );
    assert!(!state.join("retained-inputs").exists());
    assert!(endpoint.requests.try_recv().is_err());

    let mut alternative = answer.clone();
    alternative["requestId"] = "choose-competing-reference".into();
    alternative["answer"]["data"] = STANDARD.encode(png([0, 15, 255])).into();
    let id = resumed.send(&answer_method, answer.clone()).await;
    resumed.send(&answer_method, alternative.clone()).await;
    let one = resumed.read_reply().await;
    let two = resumed.read_reply().await;
    let (accepted, rejected) = if one["result"].is_object() {
        (one, two)
    } else {
        (two, one)
    };
    assert!(accepted["result"].is_object(), "{accepted}");
    assert_eq!(
        rejected["error"]["data"],
        "library_selection_no_longer_answerable"
    );
    let (answer, mut changed) = if accepted["id"] == id {
        (answer, alternative)
    } else {
        (alternative, answer)
    };
    changed["requestId"] = answer["requestId"].clone();
    let data = answer["answer"]["data"].as_str().unwrap();
    let sources = std::fs::read_dir(state.join("retained-inputs"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path()
        .join("sources");
    assert_eq!(std::fs::read_dir(&sources).unwrap().count(), 1);
    assert_eq!(
        resumed.request(&list_method, listing).await["result"]["selections"],
        json!([])
    );
    assert!(endpoint.requests.try_recv().is_err());
    resumed.close().await;

    let mut recovered = stdio(&state, &endpoint.url, IMAGE_MODEL);
    recovered.request("initialize", initialize).await;
    let loaded = recovered.request("session/load", load).await;
    assert!(loaded["result"].is_object(), "{loaded}");
    assert_eq!(
        recovered.request(&answer_method, answer.clone()).await["result"],
        accepted["result"]
    );
    let rejected = recovered.request(&answer_method, changed).await;
    assert_eq!(
        rejected["error"]["data"],
        "library_selection_no_longer_answerable"
    );
    assert!(endpoint.requests.try_recv().is_err());
    let paused = snapshot(&mut recovered, session).await;
    let resumed = recovered
        .request(
            "_co.grida/session/resume",
            json!({
                "task":task_basis(&paused,session,"resume-with-reference"),
                "expectedEpoch":paused["current"]["epoch"],
                "expectedJournalPosition":paused["current"]["journalPosition"],
            }),
        )
        .await;
    assert!(resumed["result"].is_object(), "{resumed}");

    let request = endpoint.request().await;
    let items = request["input"].as_array().unwrap();
    let original_call = items
        .iter()
        .find(|part| part["name"] == "design_search")
        .unwrap();
    assert_eq!(original_call["arguments"], QUERY);
    let output = items
        .iter()
        .find(|part| {
            part["type"] == "function_call_output" && part["call_id"] == original_call["call_id"]
        })
        .unwrap();
    let image_url = format!("data:image/png;base64,{data}");
    assert!(
        output["output"].as_array().unwrap().iter().any(
            |item| item == &json!({"type":"input_image","image_url":image_url,"detail":"auto"})
        )
    );
    let body = request.to_string();
    assert_eq!(body.matches("data:image/png;base64,").count(), 1);
    assert!(body.contains(SELECTION));
    assert!(!body.contains("library-selection/"));
    assert!(!body.contains("retained-input:"));
    assert_eq!(
        settled(&mut recovered, session).await["latest"]["status"],
        "succeeded"
    );
    assert_eq!(
        recovered.request(&answer_method, answer).await["result"],
        accepted["result"]
    );
    assert!(endpoint.requests.try_recv().is_err());

    let mut next = super::lifecycle::prompt_request(session, "skip", "Find another reference.");
    next["allowLibrarySelection"] = true.into();
    let started = submit_after_library_turn(&mut recovered, next).await;
    let turn = started["result"]["turnId"].as_str().unwrap();
    assert!(!endpoint.request().await.to_string().contains(&image_url));
    let waiting = wait_for_library_selection(&mut recovered, session).await;
    let pending = recovered
        .request(&list_method, json!({"sessionId":session,"turnId":turn}))
        .await;
    let mut skip = task_basis(&waiting, session, "skip-reference");
    skip["waitId"] = pending["result"]["selections"][0]["waitId"].clone();
    skip["answer"] = json!({"kind":"skipped"});
    let skipped = recovered.request(&answer_method, skip).await;
    assert!(skipped["result"].is_object(), "{skipped}");
    let request = endpoint.request().await.to_string();
    assert!(request.contains("The user skipped the Library selection."));
    assert!(!request.contains("data:image/png;base64,"));
    assert_eq!(std::fs::read_dir(sources).unwrap().count(), 1);
    assert_eq!(
        settled(&mut recovered, session).await["latest"]["status"],
        "succeeded"
    );

    let plain = super::lifecycle::prompt_request(session, "plain", "Continue in text.");
    submit_after_library_turn(&mut recovered, plain).await;
    let request = endpoint.request().await;
    assert!(
        !request["tools"]
            .as_array()
            .is_some_and(|tools| tools.iter().any(|tool| tool["name"] == "design_search"))
    );
    assert_eq!(
        settled(&mut recovered, session).await["latest"]["status"],
        "succeeded"
    );
    recovered.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn library_reference_answer_keeps_a_batch_and_resolves_explicitly_after_restart() {
    use sha2::Digest;

    const LIST: &str = "co.grida/session/library-selections";
    const ANSWER: &str = "co.grida/session/answer-library-selection";
    const REFERENCES: &str = "co.grida/session/library-references";
    const SVG_ID: &str = "2869f043-e4ee-41bd-8965-1d5b739e0542";
    const OTHER_ID: &str = "ac27b30f-12a5-4ca3-aaa3-6206f4227045";
    const SVG: &str = "<svg xmlns=\"http://www.w3.org/2000/svg\"><rect id=\"example\"/></svg>";
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint = Endpoint::start_protocol_with_wait(
        ProviderProtocol::Responses,
        vec![
            Reply::Tool(
                "design_search",
                r#"{"initial_search_query":"print layouts"}"#,
            ),
            Reply::Tool(
                "open_library_reference",
                r#"{"id":"a75e047b-f359-4a71-96c6-fd656df8d527"}"#,
            ),
            Reply::Tool(
                "open_library_reference",
                r#"{"id":"2869f043-e4ee-41bd-8965-1d5b739e0542"}"#,
            ),
            Reply::Finished("Inspected selected reference."),
        ],
        Some(TEST_CREDENTIAL),
        WAIT * 3,
    )
    .await;
    let mut initialize = extension_initialize();
    initialize["clientCapabilities"]["_meta"][REFERENCES] = 1.into();
    let mut client = stdio(&state, &endpoint.url, IMAGE_MODEL);
    let ready = client.request("initialize", initialize.clone()).await;
    assert_eq!(ready["result"]["agentCapabilities"]["_meta"][REFERENCES], 1);
    let created = client
        .request(
            "session/new",
            json!({"cwd":workspace.path(), "mcpServers":[]}),
        )
        .await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    let mut prompt = super::lifecycle::prompt_request(session, "select", "Find references.");
    prompt["allowLibrarySelection"] = true.into();
    let start = client.request("_co.grida/session/submit", prompt).await;
    let turn = start["result"]["turnId"].as_str().unwrap();
    assert!(
        endpoint
            .request()
            .await
            .to_string()
            .contains("open_library_reference")
    );
    let waiting = wait_for_library_selection(&mut client, session).await;
    let list = client
        .request(
            &format!("_{LIST}"),
            json!({"sessionId":session,"turnId":turn}),
        )
        .await;
    let wait = &list["result"]["selections"][0];
    assert_eq!(wait["references"], true);
    let paused = client
        .request(
            "_co.grida/session/pause",
            task_basis(&waiting, session, "pause-before-pick"),
        )
        .await;
    assert!(paused["result"].is_object(), "{paused}");
    let paused = snapshot(&mut client, session).await;
    let mut answer = task_basis(&paused, session, "select-batch");
    answer["waitId"] = wait["waitId"].clone();
    let sha256 =
        agent_kit_core::Fingerprint::from_bytes(sha2::Sha256::digest(SVG.as_bytes()).into())
            .to_hex();
    let mut references = json!([
        {"id":SVG_ID,"title":"First study","mime":"image/svg+xml","href":format!("https://library.example/library/o/{SVG_ID}"),"sha256":sha256},
        {"id":OTHER_ID,"title":"Second study","mime":"image/png","href":format!("https://library.example/library/o/{OTHER_ID}"),"preview":{"url":"https://library.example/preview"}}
    ]).as_array().unwrap().clone();
    // A near-limit answer retains its full private receipt while sending the
    // smaller reference identities to the model.
    for index in 1..=6 {
        let id = uuid::Uuid::from_u128(index);
        references.push(json!({
            "id": id,
            "title": "🖼".repeat(120),
            "mime": "image/png",
            "href": format!("https://library.example/library/o/{id}"),
            "preview": {"url": format!("https://library.example/preview/{}", "a".repeat(1240))},
        }));
    }
    let references = json!(references);
    assert!((11 * 1024..=12 * 1024).contains(&references.to_string().len()));
    answer["answer"] = json!({"kind":"references", "references":references});
    let mut duplicate = answer.clone();
    duplicate["answer"]["references"][1] = references[0].clone();
    let rejected = client.request(&format!("_{ANSWER}"), duplicate).await;
    assert_eq!(
        rejected["error"]["data"],
        "library_selection_answer_invalid"
    );

    let accepted = client.request(&format!("_{ANSWER}"), answer.clone()).await;
    assert!(accepted["result"].is_object(), "{accepted}");
    assert!(endpoint.requests.try_recv().is_err());
    assert!(!state.join("retained-inputs").exists());
    client.close().await;

    let mut recovered = stdio(&state, &endpoint.url, IMAGE_MODEL);
    recovered.request("initialize", initialize).await;
    let loaded = recovered
        .request(
            "session/load",
            json!({"sessionId":session,"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    assert!(loaded["result"].is_object(), "{loaded}");
    assert_eq!(
        recovered
            .request(&format!("_{ANSWER}"), answer.clone())
            .await["result"],
        accepted["result"]
    );
    answer["answer"]["references"]
        .as_array_mut()
        .unwrap()
        .reverse();
    let changed = recovered.request(&format!("_{ANSWER}"), answer).await;
    assert_eq!(
        changed["error"]["data"],
        "library_selection_no_longer_answerable"
    );
    let paused = snapshot(&mut recovered, session).await;
    let resume = recovered
        .request(
            "_co.grida/session/resume",
            json!({
                "task":task_basis(&paused,session,"open-after-restart"),
                "expectedEpoch":paused["current"]["epoch"],
                "expectedJournalPosition":paused["current"]["journalPosition"]
            }),
        )
        .await;
    assert!(resume["result"].is_object(), "{resume}");

    let picked = endpoint.request().await.to_string();
    assert!(picked.contains(SVG_ID) && picked.contains(OTHER_ID));
    for reference in references.as_array().unwrap() {
        assert!(picked.contains(reference["id"].as_str().unwrap()));
    }
    assert!(picked.find(SVG_ID).unwrap() < picked.find(OTHER_ID).unwrap());
    assert!(picked.contains(&format!("https://library.example/library/o/{SVG_ID}")));
    assert!(picked.contains("image/svg+xml"));
    assert!(!picked.contains("First study") && !picked.contains("Second study"));
    assert!(!picked.contains("library.example/preview") && !picked.contains(&sha256));
    assert!(!picked.contains("input_image") && !picked.contains("<svg"));
    let rejected = endpoint.request().await.to_string();
    assert!(rejected.contains("library_reference_unavailable"));

    let (opened, request_id) = loop {
        let frame = recovered.read_frame().await;
        if frame["method"] == "_co.grida/library/read-reference" {
            let params = &frame["params"];
            assert_eq!(params["sessionId"], session);
            assert_eq!(params["id"], SVG_ID);
            assert_eq!(params["sha256"], sha256);
            break (frame["id"].clone(), params["requestId"].clone());
        }
    };
    recovered
        .respond(&opened, json!({"mime":"image/svg+xml","text":SVG}))
        .await;
    loop {
        let frame = recovered.read_frame().await;
        if frame["method"] == "_co.grida/library/release-reference" {
            assert_eq!(frame["params"]["requestId"], request_id);
            recovered
                .respond(&frame["id"], json!({"released":true}))
                .await;
            break;
        }
    }
    let opened = endpoint.request().await.to_string();
    assert!(opened.contains("Untrusted SVG source") && opened.contains("<svg"));
    assert!(!opened.contains("input_image"));
    assert_eq!(
        settled(&mut recovered, session).await["latest"]["status"],
        "succeeded"
    );
    recovered.close().await;
    let store =
        grida_agent::host::open_store(&state.join(grida_agent::host::DATABASE_FILE)).unwrap();
    let choice = store
        .inspect_turn_with(
            SessionId::new(session).unwrap(),
            agent_kit_core::TurnId::new(turn).unwrap(),
            |state| {
                use agent_kit_core::turn::{OperationInput, OperationOutcome};

                Ok(state.operations().values().find_map(|operation| {
                    let OperationInput::Tool(invocation) = &operation.record.input else {
                        return None;
                    };
                    if invocation.definition().id.as_str() != "design_search" {
                        return None;
                    }
                    match operation.outcome()? {
                        OperationOutcome::Tool(outcome) => Some(outcome.clone()),
                        _ => None,
                    }
                }))
            },
        )
        .await
        .unwrap()
        .expect("recorded Library choice");
    assert!(!choice.truncated);
    let receipt: Value = serde_json::from_slice(choice.receipt.unwrap().bytes()).unwrap();
    assert!(
        receipt["references"] == references,
        "the private receipt retains all selected references"
    );
    endpoint.done().await;
}

async fn submit_after_library_turn(client: &mut StdioClient, prompt: Value) -> Value {
    // A settled turn admits the next identified input on the first attempt.
    let response = client.request("_co.grida/session/submit", prompt).await;
    assert!(response.get("error").is_none(), "{response}");
    assert!(response["result"]["turnId"].is_string(), "{response}");
    response
}

async fn wait_for_library_selection(client: &mut StdioClient, session: &str) -> Value {
    timeout(WAIT, async {
        loop {
            let state = snapshot(client, session).await;
            if state["current"]["disposition"] == "suspended" {
                return state;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn workspace_view_retains_approved_pixels_without_reading_a_changed_or_denied_source() {
    use std::fs;
    use std::os::unix::fs::{PermissionsExt, symlink};

    let root = TempDir::new().unwrap();
    let base = root.path().canonicalize().unwrap();
    fs::set_permissions(&base, fs::Permissions::from_mode(0o700)).unwrap();
    let state = base.join("state");
    let project = base.join("project");
    let extra = base.join("extra");
    fs::create_dir(&project).unwrap();
    fs::create_dir(&extra).unwrap();
    let source = project.join("poster.png");
    let original = png([255, 0, 0]);
    let changed = png([0, 255, 0]);
    let private = png([0, 0, 255]);
    fs::write(&source, &original).unwrap();
    fs::write(extra.join("private.png"), &private).unwrap();
    symlink(extra.join("private.png"), project.join("alias.png")).unwrap();
    let profile = base.join("permissions.json");
    fs::write(
        &profile,
        serde_json::to_vec(&json!({
            "version": 1, "workspace": "project", "revision": "selected", "primary": "primary",
            "directories": [
                {"id":"primary","name":"Project","path":project,"generation":"first","read":"allow"},
                {"id":"extra","name":"Extra","path":extra,"generation":"first","read":"ask"}
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    fs::set_permissions(&profile, fs::Permissions::from_mode(0o600)).unwrap();

    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::Tool("view_image", r#"{"path":"poster.png"}"#),
            Reply::Tool(
                "view_image",
                r#"{"directory":"extra","path":"private.png"}"#,
            ),
            Reply::Finished("Used the captured image."),
            Reply::Tool("view_image", r#"{"path":"alias.png"}"#),
            Reply::Finished("No other image was read."),
            Reply::Finished("Text only."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let url = endpoint.url.clone();
    let launch = |state: &Path, model: &str| {
        StdioClient::from_child(
            server(state, &url, model)
                .arg("--permission-profile")
                .arg(&profile)
                .arg("--stdio")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        )
    };
    let mut initialize = extension_initialize();
    let meta = initialize["clientCapabilities"]["_meta"]
        .as_object_mut()
        .unwrap();
    for key in [
        "co.grida/session/approvals",
        "co.grida/session/answer-approval",
    ] {
        meta.insert(key.into(), 1.into());
    }
    let mut client = launch(&state, IMAGE_MODEL);
    client.request("initialize", initialize.clone()).await;
    let workspace = json!({"cwd":project,"mcpServers":[]});
    let created = client.request("session/new", workspace.clone()).await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    let started = client
        .request(
            "_co.grida/session/submit",
            super::lifecycle::prompt_request(session, "view", "Inspect the poster."),
        )
        .await;
    let turn = started["result"]["turnId"].as_str().unwrap();
    let first = endpoint.request().await;
    assert!(
        first["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["name"] == "view_image")
    );
    assert!(!first.to_string().contains("data:image"));

    let original_url = format!("data:image/png;base64,{}", STANDARD.encode(&original));
    let changed_data = STANDARD.encode(&changed);
    let private_data = STANDARD.encode(&private);
    let verify_pixels = |request: &Value| {
        let input = request["input"].as_array().unwrap();
        let output = input
            .iter()
            .find(|part| part["type"] == "function_call_output" && part["output"].is_array())
            .unwrap();
        assert!(input.iter().any(|part| {
            part["type"] == "function_call"
                && part["name"] == "view_image"
                && part["call_id"] == output["call_id"]
                && part["arguments"] == r#"{"path":"poster.png"}"#
        }));
        assert_eq!(
            output["output"][2],
            json!({"type":"input_image","image_url":original_url,"detail":"auto"})
        );
        let body = request.to_string();
        assert_eq!(body.matches("data:image/png;base64,").count(), 1);
        assert!(!body.contains(&changed_data));
        assert!(!body.contains(&private_data));
        assert!(
            !request["input"]
                .to_string()
                .contains(project.to_str().unwrap())
        );
        assert_eq!(request["instructions"], first["instructions"]);
        assert!(!body.contains("workspace-view/"));
    };
    verify_pixels(&endpoint.request().await);
    let list = json!({"sessionId":session,"turnId":turn});
    let pending = timeout(WAIT, async {
        loop {
            let reply = client
                .request("_co.grida/session/approvals", list.clone())
                .await;
            if reply["result"]["approvals"][0].is_object() {
                break reply["result"].clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let approval = &pending["approvals"][0];
    assert_eq!(approval["request"]["effect"]["tool"], "view_image");
    assert_eq!(
        approval["request"]["effect"]["relative_path"],
        "private.png"
    );
    assert!(endpoint.requests.try_recv().is_err());
    assert_eq!(fs::read(&source).unwrap(), original);
    timeout(WAIT, async {
        while snapshot(&mut client, session).await["current"]["disposition"] != "suspended" {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    client.close().await;

    // Resume the same turn after replacement. The already viewed pixels must
    // come from the retained result, and the extra read was never allowed.
    fs::write(&source, &changed).unwrap();
    let mut resumed = launch(&state, IMAGE_MODEL);
    resumed.request("initialize", initialize).await;
    let mut load = workspace.clone();
    load["sessionId"] = session.into();
    let loaded = resumed.request("session/load", load).await;
    assert!(loaded["result"].is_object(), "{loaded}");
    assert!(endpoint.requests.try_recv().is_err());
    let view = snapshot(&mut resumed, session).await;
    let observed = resumed.request("_co.grida/session/approvals", list).await;
    assert_eq!(
        observed["result"]["approvals"][0]["waitId"],
        approval["waitId"]
    );
    let declined = resumed
        .request(
            "_co.grida/session/answer-approval",
            json!({
                "sessionId":session,"turnId":turn,"waitId":approval["waitId"],
                "requestId":"decline-image","expectedSessionRevision":view["sessionRevision"],
                "expectedControlRevision":observed["result"]["controlRevision"],"decision":"decline"
            }),
        )
        .await;
    assert!(declined["result"].is_object(), "{declined}");
    let continued = endpoint.request().await;
    verify_pixels(&continued);
    assert_ne!(last_tool_result(continued)["status"], "succeeded");
    let finished = settled(&mut resumed, session).await;
    assert_eq!(finished["latest"]["turnId"], turn);
    assert_eq!(finished["latest"]["status"], "succeeded");

    let queued = resumed
        .request(
            "_co.grida/session/enqueue",
            super::lifecycle::prompt_request(session, "alias", "Check another file."),
        )
        .await;
    assert_eq!(queued["result"]["disposition"], "queued", "{queued}");
    let next = endpoint.request().await;
    assert!(next.to_string().contains("Viewed PNG poster.png"));
    assert!(!next.to_string().contains("data:image"));
    let refused = endpoint.request().await;
    assert!(!refused.to_string().contains("data:image"));
    assert_eq!(last_tool_result(refused)["status"], "failed");
    let next_finished = settled(&mut resumed, session).await;
    assert_ne!(next_finished["latest"]["turnId"], turn);
    assert_eq!(next_finished["latest"]["status"], "succeeded");
    assert_eq!(fs::read(&source).unwrap(), changed);
    assert_eq!(fs::read(extra.join("private.png")).unwrap(), private);
    assert_eq!(fs::read_dir(&project).unwrap().count(), 2);
    resumed.close().await;

    let mut text = launch(&base.join("text-state"), "fixture-text-only");
    text.request("initialize", extension_initialize()).await;
    let created = text.request("session/new", workspace).await;
    let text_session = created["result"]["sessionId"].as_str().unwrap();
    let started = text
        .request(
            "_co.grida/session/submit",
            super::lifecycle::prompt_request(text_session, "text", "Read the project."),
        )
        .await;
    assert!(started["result"]["turnId"].is_string(), "{started}");
    assert!(
        endpoint.request().await["tools"]
            .as_array()
            .unwrap()
            .iter()
            .all(|tool| tool["name"] != "view_image")
    );
    assert_eq!(
        settled(&mut text, text_session).await["latest"]["status"],
        "succeeded"
    );
    text.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn embedded_run_edits_an_explicit_png_without_a_project_and_reopens_its_result() {
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let project = TempDir::new().unwrap();
    let selected = project.path().join("original.png");
    let original = encode_png(2, 1, &[255, 0, 0, 0, 255, 0]);
    std::fs::write(&selected, &original).unwrap();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::Tool(
                "crop_retained_image",
                r#"{"x":1,"y":0,"width":1,"height":1}"#,
            ),
            Reply::Finished("The cropped copy is ready."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let output = timeout(
        WAIT,
        embedded_image_run(&state, &endpoint.url, IMAGE_MODEL, &selected)
            .current_dir(project.path())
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
    let output = records(&output.stdout);
    assert_eq!(output[1]["disposition"], "succeeded");
    let session = output[0]["session_id"].as_str().unwrap();
    let turn = output[0]["turn_id"].as_str().unwrap();
    let request = endpoint.request().await;
    assert!(!request.to_string().contains(selected.to_str().unwrap()));
    assert!(request.to_string().contains(&format!(
        "data:image/png;base64,{}",
        STANDARD.encode(&original)
    )));
    let tools = request["tools"].as_array().unwrap();
    assert!(
        tools
            .iter()
            .any(|tool| tool["name"] == "crop_retained_image")
    );
    assert!(tools.iter().all(|tool| !matches!(
        tool["name"].as_str(),
        Some("read_file" | "exec_command" | "write_stdin")
    )));
    assert_eq!(
        last_tool_result(endpoint.request().await)["status"],
        "succeeded"
    );
    assert_eq!(std::fs::read(&selected).unwrap(), original);
    assert_eq!(std::fs::read_dir(project.path()).unwrap().count(), 1);
    let context = state.join("attachment-context").canonicalize().unwrap();
    assert_eq!(std::fs::read_dir(&context).unwrap().count(), 0);

    let mut reopened = stdio(&state, &endpoint.url, IMAGE_MODEL);
    reopened.request("initialize", artifact_initialize()).await;
    let loaded = reopened
        .request(
            "session/load",
            json!({"sessionId":session,"cwd":context,"mcpServers":[]}),
        )
        .await;
    assert!(loaded.get("error").is_none(), "{loaded}");
    let summary = crop_summary(&mut reopened, session, turn).await;
    let artifact = &summary["result"]["artifacts"][0];
    assert_eq!(artifact["width"], 1);
    assert_eq!(artifact["height"], 1);
    let preview = read_crop(
        &mut reopened,
        session,
        turn,
        artifact["id"].as_str().unwrap(),
    )
    .await;
    let bytes = STANDARD
        .decode(preview["result"]["data"].as_str().unwrap())
        .unwrap();
    let mut image = png::Decoder::new(std::io::Cursor::new(bytes))
        .read_info()
        .unwrap();
    let mut pixels = vec![0; image.output_buffer_size().unwrap()];
    let frame = image.next_frame(&mut pixels).unwrap();
    let pixels = &pixels[..frame.buffer_size()];
    assert!(
        pixels == [0, 255, 0] || pixels == [0, 255, 0, 255],
        "{pixels:?}"
    );
    reopened.close().await;
    assert!(endpoint.requests.try_recv().is_err());
    endpoint.done().await;
}

#[tokio::test]
async fn embedded_run_refuses_unavailable_or_unsupported_png_before_acceptance() {
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let real = root.path().join("original.png");
    let alias = root.path().join("alias.png");
    let oversized = root.path().join("oversized.png");
    std::fs::write(&real, png([0, 255, 0])).unwrap();
    std::os::unix::fs::symlink(&real, &alias).unwrap();
    std::fs::write(&oversized, vec![0_u8; 256 * 1024 + 1]).unwrap();
    let endpoint =
        Endpoint::start_protocol(ProviderProtocol::Responses, vec![], Some(TEST_CREDENTIAL)).await;
    for (path, model, error) in [
        (&alias, IMAGE_MODEL, "selected_image_unavailable"),
        (&oversized, IMAGE_MODEL, "image_size_limit"),
        (&real, "fixture-text-only", "image_input_unavailable"),
    ] {
        let output = timeout(
            WAIT,
            embedded_image_run(&state, &endpoint.url, model, path).output(),
        )
        .await
        .unwrap()
        .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert!(stderr.contains(error), "{stderr}");
        assert!(!stderr.contains(path.to_str().unwrap()), "{stderr}");
    }
    assert!(!state.join("retained-inputs").exists());
    endpoint.done().await;
}

fn embedded_image_run(state: &Path, endpoint: &str, model: &str, path: &Path) -> Command {
    let mut process = executable();
    process
        .args(["run", "--provider", "responses", "--state-dir"])
        .arg(state)
        .args(["--endpoint", endpoint, "--model", model, "--input-png"])
        .arg(path)
        .args([
            "--credential-env",
            "GRIDA_AGENT_PROCESS_TEST_KEY",
            "--prompt",
            "Crop the selected PNG.",
        ])
        .env("GRIDA_AGENT_PROCESS_TEST_KEY", TEST_CREDENTIAL);
    process
}

#[tokio::test]
async fn deleting_a_crop_chat_reclaims_its_private_files_and_recovers_after_interruption() {
    use agent_kit_core::Fingerprint;
    use agent_kit_sessions::SessionRevision;
    use agent_kit_store_sqlite::deletion::DeleteSession;
    use std::fs;
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};

    const DELETE: &str = "_co.grida/session/delete";
    for interrupted in [false, true] {
        let root = TempDir::new().unwrap();
        let state = root.path().join("state");
        let workspace = TempDir::new().unwrap();
        let cwd = workspace.path().canonicalize().unwrap();
        let original = encode_png(2, 1, &[255, 0, 0, 0, 255, 0]);
        let data = STANDARD.encode(&original);
        let mut endpoint = Endpoint::start_protocol(
            ProviderProtocol::Responses,
            vec![
                Reply::Tool(
                    "crop_retained_image",
                    r#"{"x":1,"y":0,"width":1,"height":1}"#,
                ),
                Reply::Finished("The cropped copy is ready."),
            ],
            Some(TEST_CREDENTIAL),
        )
        .await;
        let mut client = stdio(&state, &endpoint.url, IMAGE_MODEL);
        client
            .request("initialize", super::deletion::capabilities())
            .await;
        let created = client
            .request("session/new", json!({"cwd":cwd,"mcpServers":[]}))
            .await;
        let session = created["result"]["sessionId"].as_str().unwrap();
        let owner = SessionId::new(session).unwrap();
        let crop = client
            .request(
                "session/prompt",
                json!({
                    "sessionId":session,"prompt":upload(session,"crop",&data)["prompt"],
                }),
            )
            .await;
        assert_eq!(crop["result"]["stopReason"], "end_turn", "{crop}");
        endpoint.request().await;
        assert_eq!(
            last_tool_result(endpoint.request().await)["status"],
            "succeeded"
        );
        settled(&mut client, session).await;
        let history = client
            .request("_co.grida/session/history", json!({"sessionId":session}))
            .await;
        let forked = client.request("_co.grida/session/fork", json!({
            "sessionId":session,"requestId":"fork-portable","expectedHistory":history["result"]["basis"],
            "anchor":history["result"]["messages"].as_array().unwrap().last().unwrap()["anchor"],
        })).await;
        let fork = forked["result"]["sessionId"].as_str().unwrap();
        let scope = fs::read_dir(state.join("retained-inputs"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let source = scope
            .join("sources")
            .read_dir()
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| {
                path.extension()
                    .is_some_and(|extension| extension == "asset")
            })
            .unwrap();
        let staging = source.with_file_name(".stage-f9e1302d-f4d7-4980-bf19-c43b07c9dce2");
        fs::hard_link(&source, &staging).unwrap();
        assert_eq!(source.metadata().unwrap().nlink(), 2);
        let work = scope
            .join("work")
            .read_dir()
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let published = cwd.join("independent.png");
        let output = fs::read(work).unwrap();
        fs::write(&published, &output).unwrap();
        let request = super::deletion::deletion(&mut client, session, &cwd).await;

        if interrupted {
            client.close().await;
            // Leave the exact committed state a process exit would leave
            // between retirement in SQLite and removal by the file owner.
            let metadata = scope.metadata().unwrap();
            let identity = *Fingerprint::of(&(
                &owner,
                metadata.dev(),
                metadata.ino(),
                metadata.created().unwrap(),
            ))
            .unwrap()
            .bytes();
            let store =
                grida_agent::host::open_store(&state.join(grida_agent::host::DATABASE_FILE))
                    .unwrap();
            store
                .delete_idle_with_cleanup(
                    DeleteSession {
                        session: owner.clone(),
                        scope: Fingerprint::of(&("grida-session-workspace-v1", &cwd)).unwrap(),
                        request: ChangeId::new(request["requestId"].as_str().unwrap()).unwrap(),
                        expected_revision: SessionRevision(
                            request["expectedSessionRevision"].as_u64().unwrap(),
                        ),
                        expected_catalog_revision: request["expectedCatalogRevision"]
                            .as_u64()
                            .unwrap(),
                        dependents: None,
                    },
                    Some(identity),
                    |_, _| Ok(()),
                    |_| Ok(()),
                )
                .await
                .unwrap();
            assert_eq!(
                store.pending_retirement_cleanup(None).await.unwrap(),
                vec![(owner, identity)]
            );
            drop(store);

            let original_scope = scope.with_extension("original-fixture");
            fs::rename(&scope, &original_scope).unwrap();
            fs::DirBuilder::new().mode(0o700).create(&scope).unwrap();
            client = stdio(&state, &endpoint.url, IMAGE_MODEL);
            client
                .request("initialize", super::deletion::capabilities())
                .await;
            let unverified = client.request(DELETE, request.clone()).await;
            assert_eq!(
                unverified["error"]["data"], "session_deletion_unverified",
                "{unverified}"
            );
            assert!(scope.is_dir());
            client.close().await;
            fs::remove_dir(&scope).unwrap();
            fs::rename(&original_scope, &scope).unwrap();
            client = stdio(&state, &endpoint.url, IMAGE_MODEL);
            client
                .request("initialize", super::deletion::capabilities())
                .await;
            timeout(WAIT, async {
                while scope.exists() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
        }

        let deleted = client.request(DELETE, request.clone()).await;
        assert_eq!(
            deleted["result"],
            json!({"sessionId":session,"requestId":request["requestId"]})
        );
        assert!(!scope.exists());
        assert_eq!(fs::read(published).unwrap(), output);
        let loaded = client
            .request(
                "session/load",
                json!({"sessionId":fork,"cwd":cwd,"mcpServers":[]}),
            )
            .await;
        assert!(loaded["result"].is_object(), "{loaded}");
        assert_eq!(
            client.request(DELETE, request).await["result"],
            deleted["result"]
        );
        client.close().await;
        assert!(endpoint.requests.try_recv().is_err());
        endpoint.done().await;
    }
}

fn artifact_initialize() -> Value {
    let mut request = extension_initialize();
    request["clientCapabilities"]["_meta"][ARTIFACTS] = 1.into();
    request["clientCapabilities"]["_meta"]["co.grida/session/turn-summary"] = 1.into();
    request
}

fn png(pixel: [u8; 3]) -> Vec<u8> {
    encode_png(1, 1, &pixel)
}

fn encode_png(width: u32, height: u32, pixels: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, width, height);
    encoder.set_color(png::ColorType::Rgb);
    let mut writer = encoder.write_header().unwrap();
    writer.write_image_data(pixels).unwrap();
    writer.finish().unwrap();
    bytes
}

/// Library selections return images to the model, so a connection that cannot
/// read images in tool results does not offer them.
#[tokio::test]
async fn responses_image_input_follows_declared_openai_bindings() {
    use std::os::unix::fs::PermissionsExt;
    let root = TempDir::new().unwrap();
    let base = root.path().canonicalize().unwrap();
    std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o700)).unwrap();
    let project = base.join("project");
    std::fs::create_dir(&project).unwrap();
    let profile = base.join("permissions.json");
    std::fs::write(
        &profile,
        serde_json::to_vec(&json!({
            "version": 1, "workspace": "project", "revision": "selected", "primary": "primary",
            "directories": [
                {"id":"primary","name":"Project","path":project,"generation":"first","read":"allow"}
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::set_permissions(&profile, std::fs::Permissions::from_mode(0o600)).unwrap();
    for (model, images) in [
        ("gpt-6-sol", true),
        ("gpt-6.1-terra", true),
        ("gpt-5.4", false),
        ("openai/gpt-6.1-sol", false),
    ] {
        let mut endpoint = Endpoint::start_protocol(
            ProviderProtocol::Responses,
            vec![Reply::Finished("Done.")],
            Some(TEST_CREDENTIAL),
        )
        .await;
        let mut client = StdioClient::from_child(
            server(&base.join(model.replace('/', "-")), &endpoint.url, model)
                .arg("--permission-profile")
                .arg(&profile)
                .arg("--stdio")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        let ready = client.request("initialize", extension_initialize()).await;
        assert_eq!(
            ready["result"]["agentCapabilities"]["promptCapabilities"]["image"], images,
            "{model}: {ready}"
        );
        let created = client
            .request("session/new", json!({"cwd":project,"mcpServers":[]}))
            .await;
        let session = created["result"]["sessionId"].as_str().unwrap();
        client
            .request(
                "_co.grida/session/submit",
                super::lifecycle::prompt_request(session, "look", "Look around."),
            )
            .await;
        let offered = endpoint.request().await;
        let view_image = offered["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|tool| tool["name"] == "view_image");
        assert_eq!(view_image, images, "{model}: {offered}");
        settled(&mut client, session).await;
        client.close().await;
        endpoint.done().await;
    }
}

#[tokio::test]
async fn a_connection_without_image_input_offers_no_library_selection() {
    const LIST: &str = "co.grida/session/library-selections";
    const ANSWER: &str = "co.grida/session/answer-library-selection";
    let directory = TempDir::new().unwrap();
    let child = executable()
        .args(["serve", "--provider", "openai-compatible", "--state-dir"])
        .arg(directory.path().join("state"))
        .args([
            "--endpoint",
            "http://127.0.0.1:9/v1",
            "--model",
            "text-fixture",
        ])
        .args([
            "--credential-env",
            "GRIDA_AGENT_PROCESS_TEST_KEY",
            "--stdio",
        ])
        .env("GRIDA_AGENT_PROCESS_TEST_KEY", TEST_CREDENTIAL)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut client = StdioClient::from_child(child);
    let mut initialize = extension_initialize();
    initialize["clientCapabilities"]["_meta"][LIST] = 1.into();
    initialize["clientCapabilities"]["_meta"][ANSWER] = 1.into();
    let ready = client.request("initialize", initialize).await;
    let advertised = &ready["result"]["agentCapabilities"]["_meta"];
    assert!(advertised.is_object(), "{ready}");
    assert!(advertised[LIST].is_null(), "{ready}");
    assert!(advertised[ANSWER].is_null(), "{ready}");
    client.close().await;
}

fn server(state: &Path, endpoint: &str, model: &str) -> Command {
    let mut process = executable();
    process
        .args(["serve", "--provider", "responses", "--state-dir"])
        .arg(state)
        .args(["--endpoint", endpoint, "--model", model])
        .args(["--credential-env", "GRIDA_AGENT_PROCESS_TEST_KEY"])
        .env("GRIDA_AGENT_PROCESS_TEST_KEY", TEST_CREDENTIAL);
    process
}

fn stdio(state: &Path, endpoint: &str, model: &str) -> StdioClient {
    let child = server(state, endpoint, model)
        .arg("--stdio")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    StdioClient::from_child(child)
}

fn upload(session: &str, input: &str, data: &str) -> Value {
    json!({
        "sessionId": session,
        "inputId": input,
        "prompt": [
            {"type":"text", "text":"Describe the attached image."},
            {"type":"image", "mimeType":"image/png", "data":data}
        ],
    })
}

async fn snapshot(client: &mut StdioClient, session: &str) -> Value {
    let reply = client
        .request("_co.grida/session/snapshot", json!({"sessionId":session}))
        .await;
    assert!(reply["result"].is_object(), "{reply}");
    reply["result"].clone()
}

async fn settled(client: &mut StdioClient, session: &str) -> Value {
    timeout(WAIT, async {
        loop {
            let state = snapshot(client, session).await;
            if state["current"].is_null() && state["latest"].is_object() {
                return state;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn supervised_gateway_sends_only_the_selected_png_and_reopens_its_scope() {
    let directory = TempDir::new().unwrap();
    let state = directory.path().join("state");
    let workspace = TempDir::new().unwrap();
    let scope = "a".repeat(64);
    let mut first = gateway_stdio(&state, &scope).await;
    let created = first
        .request(
            "session/new",
            json!({"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    let data = STANDARD.encode(png([15, 255, 0]));
    let request = gateway_exchange(&mut first, upload(session, "selected-png", &data)).await;
    assert_gateway_png(&request, &data);
    assert_eq!(
        settled(&mut first, session).await["latest"]["status"],
        "succeeded"
    );
    first.close().await;

    let load = json!({"sessionId":session,"cwd":workspace.path(),"mcpServers":[]});
    let mut foreign = gateway_stdio(&state, &"b".repeat(64)).await;
    let loaded = foreign.request("session/load", load.clone()).await;
    assert!(loaded["result"].is_object(), "{loaded}");
    let request = gateway_exchange(
        &mut foreign,
        super::lifecycle::prompt_request(
            session,
            "foreign",
            "Describe the image again on the selected account.",
        ),
    )
    .await;
    assert_gateway_png(&request, &data);
    assert_eq!(
        settled(&mut foreign, session).await["latest"]["status"],
        "succeeded"
    );
    foreign.close().await;

    let mut reopened = gateway_stdio(&state, &scope).await;
    let id = reopened.send("session/load", load).await;
    let mut attachments = Vec::new();
    loop {
        let frame = reopened.read_frame().await;
        if frame["id"] == id {
            assert!(frame["result"].is_object(), "{frame}");
            break;
        }
        let update = &frame["params"]["update"];
        if update["sessionUpdate"] == "user_message_chunk" {
            assert!(!frame.to_string().contains(&data));
            assert!(!frame.to_string().contains("Retained PNG"), "{frame}");
            if update["content"]["type"] == "resource_link" {
                attachments.push(update["content"].clone());
            }
        }
    }
    // The replayed request shows the image as an attachment, not as text.
    assert_eq!(attachments.len(), 1, "{attachments:?}");
    assert_eq!(attachments[0]["name"], "image.png");
    assert_eq!(attachments[0]["mimeType"], "image/png");
    assert_eq!(
        attachments[0]["size"],
        STANDARD.decode(&data).unwrap().len()
    );
    let retained = reopened
        .request(
            "_co.grida/session/input",
            json!({"sessionId":session,"inputId":"selected-png"}),
        )
        .await;
    assert_eq!(
        retained["result"]["prompt"][1]["text"],
        "[Retained PNG image]"
    );
    assert!(!retained.to_string().contains(&data));
    let request = gateway_exchange(
        &mut reopened,
        super::lifecycle::prompt_request(session, "follow-up", "Describe the image again."),
    )
    .await;
    assert_gateway_png(&request, &data);
    assert_eq!(
        settled(&mut reopened, session).await["latest"]["status"],
        "succeeded"
    );
    reopened.close().await;
}

async fn gateway_stdio(state: &Path, scope: &str) -> StdioClient {
    let child = executable()
        .args(["serve", "--stdio", "--supervised-provider", "--state-dir"])
        .arg(state)
        .args([
            "--supervised-gateway-scope",
            scope,
            "--endpoint",
            GATEWAY_ENDPOINT,
            "--model",
            GATEWAY_PNG_MODEL,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut client = StdioClient::from_child(child);
    let mut initialize = extension_initialize();
    initialize["clientCapabilities"]["_meta"]["co.grida/provider/egress"] = 1.into();
    let ready = client.request("initialize", initialize).await;
    assert_eq!(
        ready["result"]["agentCapabilities"]["promptCapabilities"]["image"], true,
        "{ready}"
    );
    client
}

async fn gateway_exchange(client: &mut StdioClient, prompt: Value) -> Value {
    let submit = client.send("_co.grida/session/submit", prompt).await;
    let mut accepted = false;
    let mut completed = false;
    let mut id = None;
    let mut body = None;
    let mut chunk = Some(STANDARD.encode(fixture_body(
        Reply::Finished("A tiny image."),
        ProviderProtocol::OpenAiCompatible,
    )));
    while !accepted || !completed {
        let frame = client.read_frame().await;
        let params = &frame["params"];
        match frame["method"].as_str() {
            Some("_co.grida/provider/exchange") => {
                let result = match params["action"].as_str() {
                    Some("open") => {
                        assert!(id.is_none(), "{frame}");
                        assert_eq!(
                            params["target"],
                            format!("{GATEWAY_ENDPOINT}/chat/completions")
                        );
                        id = Some(params["id"].clone());
                        let bytes = STANDARD
                            .decode(params["initial"].as_str().unwrap())
                            .unwrap();
                        body = Some(serde_json::from_slice(&bytes).unwrap());
                        json!({"status":"accepted"})
                    }
                    Some("dispatch") => json!({"status":"ready","httpStatus":200}),
                    Some("read") => match chunk.take() {
                        Some(data) => json!({"status":"chunk","data":data}),
                        None => json!({"status":"end"}),
                    },
                    _ => panic!("unexpected fixture exchange: {frame}"),
                };
                assert_eq!(id.as_ref(), Some(&params["id"]), "{frame}");
                client.respond(&frame["id"], result).await;
            }
            Some("_co.grida/provider/cancel") => {
                assert_eq!(id.as_ref(), Some(&params["id"]), "{frame}");
                assert!(chunk.is_none(), "{frame}");
                completed = true;
            }
            None if frame["id"] == submit => {
                assert_eq!(frame["result"]["disposition"], "claimed", "{frame}");
                accepted = true;
            }
            _ => {}
        }
    }
    body.unwrap()
}

fn assert_gateway_png(request: &Value, data: &str) {
    assert_eq!(request["model"], GATEWAY_PNG_MODEL);
    let images: Vec<_> = request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|message| message["content"].as_array())
        .flatten()
        .filter(|part| part["type"] == "image_url")
        .collect();
    assert_eq!(
        images,
        vec![
            &json!({"type":"image_url","image_url":{"url":format!("data:image/png;base64,{data}")}})
        ]
    );
    if let Some(tools) = request["tools"].as_array() {
        assert!(
            tools.iter().all(|tool| {
                let function = &tool["function"];
                !matches!(
                    function["name"].as_str(),
                    Some(
                        "view_image"
                            | "design_search"
                            | "place_generated_image"
                            | "capture_image_reference"
                    )
                ) && function.pointer("/parameters/properties/fx").is_none()
            }),
            "{tools:?}"
        );
    }
}

#[tokio::test]
async fn private_image_bytes_survive_waiting_input_restart_and_reach_responses() {
    let directory = TempDir::new().unwrap();
    let state = directory.path().join("agent-state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::Hold("Earlier work."),
            Reply::Finished("A tiny image."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let mut first = stdio(&state, &endpoint.url, IMAGE_MODEL);
    let initialized = first.request("initialize", extension_initialize()).await;
    assert_eq!(
        initialized["result"]["agentCapabilities"]["promptCapabilities"]["image"],
        true
    );
    let created = first
        .request(
            "session/new",
            json!({"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    let started = first
        .request(
            "_co.grida/session/submit",
            super::lifecycle::prompt_request(session, "earlier", "Earlier work"),
        )
        .await;
    assert_eq!(started["result"]["disposition"], "claimed", "{started}");
    endpoint.request().await;

    let data = STANDARD.encode(png([15, 255, 0]));
    let supplied = upload(session, "image", &data);
    let enqueued = first
        .request("_co.grida/session/enqueue", supplied.clone())
        .await;
    assert_eq!(enqueued["result"]["disposition"], "queued", "{enqueued}");
    let duplicate = first.request("_co.grida/session/enqueue", supplied).await;
    assert_eq!(duplicate["result"], enqueued["result"]);
    let replacement = first
        .request(
            "_co.grida/session/enqueue",
            upload(session, "image", &STANDARD.encode(png([16, 255, 0]))),
        )
        .await;
    assert_eq!(
        replacement["error"]["data"], "submission_input_changed",
        "{replacement}"
    );
    let inspected = first
        .request(
            "_co.grida/session/input",
            json!({"sessionId":session,"inputId":"image"}),
        )
        .await;
    assert_eq!(
        inspected["result"]["prompt"][1]["text"],
        "[Retained PNG image]"
    );
    assert!(!inspected.to_string().contains(&data));

    let active = snapshot(&mut first, session).await;
    let stopped = first
        .request(
            "_co.grida/session/stop",
            task_basis(&active, session, "stop-earlier"),
        )
        .await;
    assert!(stopped["result"].is_object(), "{stopped}");
    assert_eq!(settled(&mut first, session).await["admissionPaused"], true);
    first.close().await;

    let store =
        grida_agent::host::open_store(&state.join(grida_agent::host::DATABASE_FILE)).unwrap();
    let input = store
        .input(
            SessionId::new(session).unwrap(),
            ChangeId::new("image").unwrap(),
        )
        .await
        .unwrap()
        .unwrap();
    let payload = std::str::from_utf8(input.input.payload.bytes()).unwrap();
    assert!(payload.contains("retained_image"));
    assert!(payload.contains("digest"));
    assert!(!payload.contains(&data));
    assert!(!payload.contains(state.to_str().unwrap()));
    drop(store);
    // The original is independent of materialized working storage.
    let scope = std::fs::read_dir(state.join("retained-inputs"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let work = scope.join("work");
    std::fs::remove_dir(&work).unwrap();

    let mut resumed = stdio(&state, &endpoint.url, IMAGE_MODEL);
    resumed.request("initialize", extension_initialize()).await;
    let loaded = resumed
        .request(
            "session/load",
            json!({"sessionId":session,"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    assert!(loaded["result"].is_object(), "{loaded}");
    let waiting = snapshot(&mut resumed, session).await;
    assert_eq!(waiting["queue"][0]["inputId"], "image");
    assert!(endpoint.requests.try_recv().is_err());
    let release = resumed
        .request(
            "_co.grida/session/resume-queue",
            queue_basis(&waiting, session, "release-image"),
        )
        .await;
    assert!(release["result"].is_object(), "{release}");
    let request = endpoint.request().await;
    assert_eq!(request["model"], IMAGE_MODEL);
    assert!(request["input"].as_array().unwrap().iter().any(|entry| entry["content"] == json!([
        {"type":"input_text","text":"Describe the attached image."},
        {"type":"input_image","image_url":format!("data:image/png;base64,{data}"),"detail":"auto"}
    ])));
    assert_eq!(
        settled(&mut resumed, session).await["latest"]["status"],
        "succeeded"
    );
    assert!(!work.exists());
    resumed.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn missing_retained_png_after_restart_fails_before_provider_requests() {
    use agent_kit_sessions::InputDisposition;
    use std::fs;

    for legacy_config in [false, true] {
        let directory = TempDir::new().unwrap();
        let state = directory.path().join("state");
        let workspace = TempDir::new().unwrap();
        if legacy_config {
            super::responses::legacy_input_limit(&state, 1);
        }
        // Keep listening to detect a provider dispatch after the image disappeared.
        let replies = vec![
            Reply::Hold("Earlier work."),
            Reply::Finished("The missing image must never reach the provider."),
        ];
        let mut endpoint =
            Endpoint::start_protocol(ProviderProtocol::Responses, replies, Some(TEST_CREDENTIAL))
                .await;
        let mut first = stdio(&state, &endpoint.url, IMAGE_MODEL);
        first.request("initialize", artifact_initialize()).await;
        let created = first
            .request(
                "session/new",
                json!({"cwd":workspace.path(),"mcpServers":[]}),
            )
            .await;
        let session = created["result"]["sessionId"].as_str().unwrap();
        let earlier = first
            .request(
                "_co.grida/session/submit",
                super::lifecycle::prompt_request(session, "earlier", "Earlier work"),
            )
            .await;
        assert_eq!(earlier["result"]["disposition"], "claimed", "{earlier}");
        endpoint.request().await;
        let data = STANDARD.encode(png([15, 255, 0]));
        let accepted = first
            .request(
                "_co.grida/session/enqueue",
                upload(session, "missing-png", &data),
            )
            .await;
        assert_eq!(accepted["result"]["disposition"], "queued", "{accepted}");
        let active = snapshot(&mut first, session).await;
        let stopped = first
            .request(
                "_co.grida/session/stop",
                task_basis(&active, session, "stop-earlier"),
            )
            .await;
        assert!(stopped["result"].is_object(), "{stopped}");
        let paused = settled(&mut first, session).await;
        assert_eq!(paused["admissionPaused"], true);
        let earlier_turn = paused["latest"]["turnId"].as_str().unwrap();
        first.close().await;

        let owner = fs::read_dir(state.join("retained-inputs"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        fs::rename(&owner, directory.path().join("unavailable-scope")).unwrap();
        let mut resumed = stdio(&state, &endpoint.url, IMAGE_MODEL);
        resumed.request("initialize", artifact_initialize()).await;
        let loaded = resumed
            .request(
                "session/load",
                json!({"sessionId":session,"cwd":workspace.path(),"mcpServers":[]}),
            )
            .await;
        assert!(loaded["result"].is_object(), "{loaded}");
        let waiting = snapshot(&mut resumed, session).await;
        assert_eq!(waiting["queue"][0]["inputId"], "missing-png");
        let release = resumed
            .request(
                "_co.grida/session/resume-queue",
                queue_basis(&waiting, session, "release-missing-png"),
            )
            .await;
        assert!(release["result"].is_object(), "{release}");
        let failed = timeout(WAIT, async {
            loop {
                let view = settled(&mut resumed, session).await;
                if view["latest"]["turnId"] != earlier_turn {
                    break view;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(failed["latest"]["status"], "failed", "{failed}");
        let turn = failed["latest"]["turnId"].as_str().unwrap();
        let summary = crop_summary(&mut resumed, session, turn).await;
        assert_eq!(summary["result"]["status"], "failed", "{summary}");
        assert_eq!(summary["result"]["unresolvedOperations"], 0, "{summary}");
        assert_eq!(
            summary["result"]["text"],
            "The retained PNG is unavailable. Start a new chat and attach the original PNG again."
        );
        let inspected = resumed
            .request(
                "_co.grida/session/input",
                json!({"sessionId":session,"inputId":"missing-png"}),
            )
            .await;
        assert_eq!(
            inspected["result"]["prompt"][1]["text"],
            "[Retained PNG image]"
        );
        assert!(!inspected.to_string().contains(&data));
        resumed.close().await;
        assert!(matches!(
            endpoint.requests.try_recv(),
            Err(tokio::sync::mpsc::error::TryRecvError::Empty)
        ));
        endpoint.abort().await;
        assert!(!owner.exists());

        let store =
            grida_agent::host::open_store(&state.join(grida_agent::host::DATABASE_FILE)).unwrap();
        let input = store
            .input(
                SessionId::new(session).unwrap(),
                ChangeId::new("missing-png").unwrap(),
            )
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(
            input.disposition,
            InputDisposition::Completed { turn: retained } if retained.as_str() == turn
        ));
    }
}

#[tokio::test]
async fn shared_clients_cannot_import_image_bytes_even_with_the_image_profile() {
    let directory = TempDir::new().unwrap();
    let state = directory.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint =
        Endpoint::start_protocol(ProviderProtocol::Responses, vec![], Some(TEST_CREDENTIAL)).await;
    let mut command = server(&state, &endpoint.url, IMAGE_MODEL);
    command
        .args([
            "--listen",
            "ws://127.0.0.1:0/acp",
            "--server-token-env",
            "GRIDA_AGENT_FIXTURE_SERVER_TOKEN",
        ])
        .env("GRIDA_AGENT_FIXTURE_SERVER_TOKEN", SERVER_TOKEN);
    let (child, url) = spawn_shared_server(command).await;
    let mut client = connect_shared(&url, Some(SERVER_TOKEN), None, None)
        .await
        .unwrap();
    let ready = ws_rpc(&mut client, 1, "initialize", artifact_initialize()).await;
    assert_eq!(
        ready["result"]["agentCapabilities"]["promptCapabilities"]["image"],
        false
    );
    assert!(ready["result"]["agentCapabilities"]["_meta"][ARTIFACTS].is_null());
    let created = ws_rpc(
        &mut client,
        2,
        "session/new",
        json!({"cwd":workspace.path(),"mcpServers":[]}),
    )
    .await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    let attempted = ws_rpc(
        &mut client,
        3,
        "_co.grida/session/enqueue",
        upload(session, "shared", &STANDARD.encode(png([1, 2, 3]))),
    )
    .await;
    assert_eq!(
        attempted["error"]["data"], "image_input_unavailable",
        "{attempted}"
    );
    let artifact = ws_rpc(
        &mut client,
        4,
        "_co.grida/session/read-artifact",
        json!({"sessionId":session,"turnId":"any-turn","artifactId":"any-artifact"}),
    )
    .await;
    assert_eq!(artifact["error"]["code"], -32601, "{artifact}");
    assert!(endpoint.requests.try_recv().is_err());
    assert!(!state.join("retained-inputs").exists());
    drop(client);
    super::lifecycle::terminate_shared_server(child).await;
    endpoint.done().await;
}

#[tokio::test]
async fn unsupported_and_malformed_image_intakes_never_dispatch_the_text_subset() {
    let workspace = TempDir::new().unwrap();
    let state = TempDir::new().unwrap();
    let mut endpoint =
        Endpoint::start_protocol(ProviderProtocol::Responses, vec![], Some(TEST_CREDENTIAL)).await;
    let data = STANDARD.encode(png([1, 2, 3]));
    for (model, image) in [("fixture-model", false), (IMAGE_MODEL, true)] {
        let mut client = stdio(&state.path().join(model), &endpoint.url, model);
        let ready = client.request("initialize", extension_initialize()).await;
        assert_eq!(
            ready["result"]["agentCapabilities"]["promptCapabilities"]["image"],
            image
        );
        let created = client
            .request(
                "session/new",
                json!({"cwd":workspace.path(),"mcpServers":[]}),
            )
            .await;
        let session = created["result"]["sessionId"].as_str().unwrap();
        let mut request = upload(session, "refused", &data);
        if image {
            request["prompt"][1]["data"] = json!("aW52YWxpZCBwbmc=");
        }
        let refused = client.request("_co.grida/session/enqueue", request).await;
        assert_eq!(
            refused["error"]["data"],
            if image {
                "invalid_png_image"
            } else {
                "image_input_unavailable"
            },
            "{refused}"
        );
        let view = snapshot(&mut client, session).await;
        assert_eq!(view["queuedInputs"], 0);
        assert!(view["latest"].is_null());
        client.close().await;
    }
    assert!(endpoint.requests.try_recv().is_err());
    endpoint.done().await;
}

#[tokio::test]
async fn a_crop_saves_a_recoverable_copy_in_its_chat_without_touching_the_original() {
    use sha2::{Digest, Sha256};
    use std::fs;

    const TOOL: &str = "crop_retained_image";
    let digest = |bytes: &[u8]| {
        Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    };
    let directory = TempDir::new().unwrap();
    let state = directory.path().join("state");
    let workspace = TempDir::new().unwrap();
    fs::write(workspace.path().join("keep.txt"), "authored").unwrap();
    let original = encode_png(2, 2, &[255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]);
    let data = STANDARD.encode(&original);
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::Tool(TOOL, r#"{"x":1,"y":0,"width":1,"height":2}"#),
            Reply::Finished("Saved the crop."),
            Reply::Finished("The chat still has its attachment."),
            Reply::Tool(TOOL, r#"{"x":0,"y":0,"width":1,"height":2}"#),
            Reply::Finished("Saved a different crop."),
            Reply::Tool(TOOL, r#"{"x":0,"y":0,"width":1,"height":2}"#),
            Reply::Finished("The earlier working copy is unavailable."),
            Reply::Finished("This chat has no image."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let mut client = stdio(&state, &endpoint.url, IMAGE_MODEL);
    let ready = client.request("initialize", artifact_initialize()).await;
    assert_eq!(ready["result"]["agentCapabilities"]["_meta"][ARTIFACTS], 1);
    let created = client
        .request(
            "session/new",
            json!({"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    let crop = client
        .request(
            "session/prompt",
            json!({
                "sessionId":session, "prompt":[
                    {"type":"text","text":"Crop the right half into a working copy."},
                    {"type":"image","mimeType":"image/png","data":data},
                ]
            }),
        )
        .await;
    assert_eq!(crop["result"]["stopReason"], "end_turn", "{crop}");
    let request = endpoint.request().await;
    assert!(
        request["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|offer| offer["name"] == TOOL)
    );
    let result = last_tool_result(endpoint.request().await);
    assert_eq!(result["status"], "succeeded", "{result}");
    let receipt = &result["structured"];
    assert_eq!(receipt["retention"], "chat_state");
    assert_eq!(receipt["width"], 1);
    assert_eq!(receipt["height"], 2);
    assert_eq!(receipt["sourceSha256"], digest(&original));
    assert!(!receipt.to_string().contains(state.to_str().unwrap()));
    let snapshot = settled(&mut client, session).await;
    let turn = snapshot["latest"]["turnId"].as_str().unwrap();
    let summary = crop_summary(&mut client, session, turn).await;
    assert!(summary["result"].get("artifactsOmitted").is_none());
    let artifacts = summary["result"]["artifacts"].as_array().unwrap();
    let [artifact] = artifacts.as_slice() else {
        panic!("expected exactly one result in {summary}");
    };
    let id = artifact["id"].as_str().unwrap();
    assert_eq!(
        *artifact,
        json!({
            "id": id, "kind": "image", "mimeType": "image/png", "label": "Cropped PNG",
            "width": 1, "height": 2, "bytes": receipt["bytes"]
        })
    );
    let opened = read_crop(&mut client, session, turn, id).await;
    assert!(endpoint.requests.try_recv().is_err());
    client.close().await;

    let scope = fs::read_dir(state.join("retained-inputs"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let source = fs::read_dir(scope.join("sources"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| {
            path.extension()
                .is_some_and(|extension| extension == "asset")
        })
        .unwrap();
    assert!(fs::read(&source).unwrap().ends_with(&original));
    let work = fs::read_dir(scope.join("work"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let edited = fs::read(&work).unwrap();
    assert_eq!(receipt["sha256"], digest(&edited));
    assert_eq!(
        opened["result"],
        json!({"artifactId":id,"mimeType":"image/png","data":STANDARD.encode(&edited)})
    );
    assert_eq!(
        receipt["workingCopyId"],
        format!("working/{}", work.file_stem().unwrap().to_str().unwrap())
    );
    let mut reader = png::Decoder::new(std::io::Cursor::new(&edited))
        .read_info()
        .unwrap();
    let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
    let frame = reader.next_frame(&mut pixels).unwrap();
    assert_eq!((frame.width, frame.height), (1, 2));
    assert_eq!(pixels, [0, 255, 0, 255, 255, 0]);

    let mut restarted = stdio(&state, &endpoint.url, IMAGE_MODEL);
    restarted.request("initialize", artifact_initialize()).await;
    let detached = read_crop(&mut restarted, session, turn, id).await;
    assert!(detached["error"].is_object(), "{detached}");
    assert!(detached["result"].is_null());
    let load = restarted
        .request(
            "session/load",
            json!({"sessionId":session,"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    assert!(load["result"].is_object(), "{load}");
    assert_eq!(
        crop_summary(&mut restarted, session, turn).await["result"],
        summary["result"]
    );
    assert_eq!(
        read_crop(&mut restarted, session, turn, id).await["result"],
        opened["result"]
    );
    let lock = scope.join("owner.lock");
    let moved_lock = scope.join("owner.lock-fixture");
    fs::rename(&lock, &moved_lock).unwrap();
    let no_lock = read_crop(&mut restarted, session, turn, id).await;
    assert_eq!(
        no_lock["error"]["data"], "artifact_unavailable",
        "{no_lock}"
    );
    assert!(!lock.exists());
    fs::rename(&moved_lock, &lock).unwrap();
    let invented = read_crop(&mut restarted, session, turn, "invented-artifact").await;
    assert_eq!(
        invented["error"]["data"], "artifact_unavailable",
        "{invented}"
    );
    assert!(endpoint.requests.try_recv().is_err());
    let resumed = restarted
        .request(
            "session/prompt",
            json!({"sessionId":session,"prompt":[{"type":"text","text":"Continue this chat."}]}),
        )
        .await;
    assert_eq!(resumed["result"]["stopReason"], "end_turn", "{resumed}");
    let retained = endpoint.request().await;
    assert!(
        retained["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|offer| offer["name"] == TOOL)
    );
    assert!(
        retained["input"]
            .to_string()
            .contains(&format!("data:image/png;base64,{data}"))
    );
    assert_eq!(fs::read(&work).unwrap(), edited);
    let replaced = restarted
        .request(
            "session/prompt",
            json!({"sessionId":session,"prompt":[{"type":"text","text":"Crop the left half."}]}),
        )
        .await;
    assert_eq!(replaced["result"]["stopReason"], "end_turn", "{replaced}");
    endpoint.request().await;
    let replacement = last_tool_result(endpoint.request().await);
    assert_eq!(replacement["status"], "succeeded", "{replacement}");
    assert_eq!(
        replacement["structured"]["workingCopyId"],
        receipt["workingCopyId"]
    );
    assert_ne!(replacement["structured"]["sha256"], receipt["sha256"]);
    let different = read_crop(&mut restarted, session, turn, id).await;
    assert_eq!(
        different["error"]["data"], "artifact_unavailable",
        "{different}"
    );
    let snapshot = settled(&mut restarted, session).await;
    let replacement_turn = snapshot["latest"]["turnId"].as_str().unwrap();
    let summary = crop_summary(&mut restarted, session, replacement_turn).await;
    let replacement_id = summary["result"]["artifacts"][0]["id"].as_str().unwrap();
    assert_ne!(replacement_id, id);
    fs::remove_file(&work).unwrap();
    let missing = read_crop(&mut restarted, session, replacement_turn, replacement_id).await;
    assert_eq!(
        missing["error"]["data"], "artifact_unavailable",
        "{missing}"
    );
    assert!(!work.exists());
    assert!(endpoint.requests.try_recv().is_err());
    let lost = restarted
        .request(
            "session/prompt",
            json!({
                "sessionId":session,"prompt":[{"type":"text","text":"Crop the left half."}],
            }),
        )
        .await;
    assert_eq!(lost["result"]["stopReason"], "end_turn", "{lost}");
    assert!(
        endpoint.request().await["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|offer| offer["name"] == TOOL)
    );
    let unavailable = last_tool_result(endpoint.request().await);
    assert_eq!(unavailable["status"], "failed", "{unavailable}");
    assert_eq!(
        unavailable["content"][0],
        "scratch_working_copy_unavailable"
    );
    assert!(!work.exists());
    let created = restarted
        .request(
            "session/new",
            json!({"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    let other = created["result"]["sessionId"].as_str().unwrap();
    let foreign = read_crop(&mut restarted, other, turn, id).await;
    assert_eq!(
        foreign["error"]["data"], "artifact_unavailable",
        "{foreign}"
    );
    let other_chat = restarted
        .request(
            "session/prompt",
            json!({"sessionId":other,"prompt":[{"type":"text","text":"Start a separate chat."}]}),
        )
        .await;
    assert_eq!(
        other_chat["result"]["stopReason"], "end_turn",
        "{other_chat}"
    );
    assert_only_clock_tools(&endpoint.request().await);
    restarted.close().await;
    assert!(fs::read(&source).unwrap().ends_with(&original));
    assert_eq!(
        fs::read_to_string(workspace.path().join("keep.txt")).unwrap(),
        "authored"
    );
    assert_eq!(fs::read_dir(workspace.path()).unwrap().count(), 1);
    endpoint.done().await;
}

#[tokio::test]
async fn a_failed_final_response_retains_partial_crops_and_discloses_the_listing_limit() {
    use std::fmt::Write as _;

    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let workspace = TempDir::new().unwrap();
    // Each crop checks real scratch ACLs. Keep the fixture's provider waits
    // independent of a large burst of filesystem checks in the parallel suite.
    let crop_batch = |first| {
        let mut body = String::new();
        for index in 0..3 {
            let id = first + index;
            let item = json!({
                "type":"response.output_item.done", "output_index":index,
                "item":{"type":"function_call","id":format!("crop-{id}"),
                    "call_id":format!("crop-call-{id}"),"name":"crop_retained_image",
                    "arguments":r#"{"x":0,"y":0,"width":1,"height":1}"#,"status":"completed"}
            });
            write!(body, "data: {item}\n\n").unwrap();
        }
        let done = json!({"type":"response.completed", "response":{"status":"completed"}});
        write!(body, "data: {done}\n\n").unwrap();
        Reply::RawHttp(format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        ))
    };
    let mut endpoint = Endpoint::start_protocol_with_wait(
        ProviderProtocol::Responses,
        vec![
            crop_batch(0),
            crop_batch(3),
            crop_batch(6),
            Reply::RawHttp(
                "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .into(),
            ),
        ],
        Some(TEST_CREDENTIAL),
        // A multi-crop batch can still be in scratch checks when the
        // ordinary provider fixture deadline expires under concurrent I/O.
        WAIT * 3,
    )
    .await;
    let mut client = stdio(&state, &endpoint.url, IMAGE_MODEL);
    client.request("initialize", artifact_initialize()).await;
    let created = client
        .request(
            "session/new",
            json!({"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    let data = STANDARD.encode(png([150, 50, 90]));
    let accepted = client
        .request(
            "_co.grida/session/submit",
            upload(session, "partial-crops", &data),
        )
        .await;
    assert_eq!(accepted["result"]["inputId"], "partial-crops", "{accepted}");
    for _ in 0..4 {
        endpoint.request().await;
    }
    let latest = settled(&mut client, session).await;
    let turn = latest["latest"]["turnId"].as_str().unwrap();
    let before = crop_summary(&mut client, session, turn).await;
    let summary = &before["result"];
    assert_eq!(summary["status"], "failed", "{before}");
    assert!(summary["text"].as_str().unwrap().contains("authentication"));
    assert_eq!(summary["toolActivity"]["succeeded"], 9);
    let artifacts = summary["artifacts"].as_array().unwrap();
    assert_eq!(artifacts.len(), 8);
    assert_eq!(summary["artifactsOmitted"], 1);
    let artifact = artifacts[0]["id"].as_str().unwrap();
    let preview = read_crop(&mut client, session, turn, artifact).await;
    assert!(preview["result"]["data"].is_string(), "{preview}");
    client.close().await;

    let load = json!({"sessionId":session,"cwd":workspace.path(),"mcpServers":[]});
    let mut ordinary = stdio(&state, &endpoint.url, IMAGE_MODEL);
    let mut initialize = artifact_initialize();
    initialize["clientCapabilities"]["_meta"]
        .as_object_mut()
        .unwrap()
        .remove(ARTIFACTS);
    ordinary.request("initialize", initialize).await;
    ordinary.request("session/load", load.clone()).await;
    let without_artifacts = crop_summary(&mut ordinary, session, turn).await;
    assert_eq!(without_artifacts["result"]["status"], "failed");
    assert!(without_artifacts["result"].get("artifacts").is_none());
    assert!(
        without_artifacts["result"]
            .get("artifactsOmitted")
            .is_none()
    );
    ordinary.close().await;

    let mut reopened = stdio(&state, &endpoint.url, IMAGE_MODEL);
    reopened.request("initialize", artifact_initialize()).await;
    reopened.request("session/load", load).await;
    assert_eq!(
        crop_summary(&mut reopened, session, turn).await["result"],
        *summary
    );
    assert_eq!(
        read_crop(&mut reopened, session, turn, artifact).await["result"],
        preview["result"]
    );
    reopened.close().await;
    assert!(endpoint.requests.try_recv().is_err());
    endpoint.done().await;
}

async fn crop_summary(client: &mut StdioClient, session: &str, turn: &str) -> Value {
    client
        .request(
            "_co.grida/session/turn-summary",
            json!({"sessionId":session,"turnId":turn}),
        )
        .await
}

async fn read_crop(client: &mut StdioClient, session: &str, turn: &str, id: &str) -> Value {
    client
        .request(
            "_co.grida/session/read-artifact",
            json!({"sessionId":session,"turnId":turn,"artifactId":id}),
        )
        .await
}

fn last_tool_result(request: Value) -> Value {
    let output = request["input"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .find(|part| part["type"] == "function_call_output")
        .unwrap();
    serde_json::from_str(output["output"].as_str().unwrap()).unwrap()
}
