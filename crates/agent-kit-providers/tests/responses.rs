mod support;

use agent_kit_core::authority::AuthorityBinding;
use agent_kit_core::inference::{
    DispatchEvidence, FailureKind, InferenceFailureSource, InferenceOutcome, InferenceRequest,
    InferenceRetry, InferenceStatus, InferenceUpdate, InputMeasurement, MeasurementKind, Modality,
    ModelCapabilities, PreparedRequest, Provider, ProviderBinding, RetryEligibility,
};
use agent_kit_core::messages::{
    Content, MediaRef, Message, MessagePhase, OutcomeStatus, ResultContent, Retention, Role,
    ToolArguments, ToolCall, ToolResult,
};
use agent_kit_core::{ArtifactId, BindingId, ModelId, PrincipalId, ProviderId, ScopeId};
use agent_kit_providers::{
    InputImageResolver, Responses, ResponsesEndpoint, ResponsesProfile, ResponsesReasoningEffort,
    StreamLimits, TransportFailure, TransportOperation,
};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;
use support::{FixtureTransport, control, frame, limits, message, request, response, tool_request};

fn adapter(
    transport: Arc<FixtureTransport>,
    endpoint: ResponsesEndpoint,
    replay: &str,
    live: &str,
) -> Responses {
    make_adapter(transport, endpoint, replay, live, "wire-model", limits())
}

fn make_adapter(
    transport: Arc<FixtureTransport>,
    endpoint: ResponsesEndpoint,
    replay: &str,
    live: &str,
    wire_model: &str,
    limits: StreamLimits,
) -> Responses {
    let binding = ProviderBinding {
        provider: ProviderId::new("responses").unwrap(),
        authority: AuthorityBinding {
            principal: PrincipalId::new("principal").unwrap(),
            binding: BindingId::new(live).unwrap(),
            scope: ScopeId::new("chat").unwrap(),
        },
    };
    let models = [(
        ModelId::new("model").unwrap(),
        ResponsesProfile {
            wire_model: ModelId::new(wire_model).unwrap(),
            reasoning_effort: Some(ResponsesReasoningEffort::XHigh),
            capabilities: ModelCapabilities {
                revision: BindingId::new("profile").unwrap(),
                input_modalities: [Modality::Text].into(),
                json_tools: true,
                text_tools: false,
                max_output_tokens: None,
                reasoning: Default::default(),
            },
        },
    )]
    .into();
    Responses::new(
        binding,
        BindingId::new(replay).unwrap(),
        endpoint,
        models,
        transport,
        limits,
    )
    .unwrap()
}

fn image_adapter(
    transport: Arc<FixtureTransport>,
    endpoint: ResponsesEndpoint,
    images: Option<Arc<InputImageResolver>>,
) -> agent_kit_core::Result<Responses> {
    Responses::with_image_resolver(
        ProviderBinding {
            provider: ProviderId::new("responses").unwrap(),
            authority: AuthorityBinding {
                principal: PrincipalId::new("principal").unwrap(),
                binding: BindingId::new("live").unwrap(),
                scope: ScopeId::new("chat").unwrap(),
            },
        },
        BindingId::new("replay").unwrap(),
        endpoint,
        [(
            ModelId::new("model").unwrap(),
            ResponsesProfile {
                wire_model: ModelId::new("wire-model").unwrap(),
                reasoning_effort: Some(ResponsesReasoningEffort::XHigh),
                capabilities: ModelCapabilities {
                    revision: BindingId::new("profile").unwrap(),
                    input_modalities: [Modality::Text, Modality::Image].into(),
                    json_tools: true,
                    text_tools: false,
                    max_output_tokens: None,
                    reasoning: Default::default(),
                },
            },
        )]
        .into(),
        transport,
        limits(),
        images,
    )
}

fn image(id: &str) -> MediaRef {
    MediaRef {
        id: ArtifactId::new(id).unwrap(),
        media_type: "image/png".into(),
        locator: format!("retained-{id}"),
        access_scope: BindingId::new("local").unwrap(),
        retention: Retention::Retained,
    }
}

fn completed(output: Option<Value>) -> Value {
    let mut value = json!({
        "type": "response.completed",
        "response": {
            "status": "completed",
            "usage": {
                "input_tokens": 20,
                "input_tokens_details": {"cached_tokens": 8},
                "output_tokens": 12,
                "output_tokens_details": {"reasoning_tokens": 10}
            }
        }
    });
    if let Some(output) = output {
        value["response"]["output"] = output;
    }
    value
}

fn item(index: usize, item: Value) -> Value {
    json!({"type": "response.output_item.done", "output_index": index, "item": item})
}

fn answer(id: &str, text: &str) -> Value {
    item(
        0,
        json!({
            "type": "message", "id": id, "role": "assistant", "status": "completed",
            "phase": "final_answer", "content": [{"type": "output_text", "text": text, "annotations": []}]
        }),
    )
}

fn call(index: usize, id: &str, arguments: &str) -> Value {
    item(
        index,
        json!({
            "type": "function_call", "id": id, "call_id": "call_remote",
            "name": "echo", "arguments": arguments, "status": "completed"
        }),
    )
}

fn text_delta(value: &str) -> Value {
    json!({"type": "response.output_text.delta", "item_id": "msg_1", "delta": value})
}

fn first_call(outcome: &InferenceOutcome) -> &ToolCall {
    outcome
        .messages
        .iter()
        .flat_map(|message| &message.content)
        .find_map(|content| match content {
            Content::ToolCall(call) => Some(call),
            _ => None,
        })
        .expect("finalized function call")
}

fn body(transport: &FixtureTransport, request: usize) -> Value {
    let requests = transport.requests.lock().unwrap();
    assert_eq!(
        requests[request].0.operation,
        TransportOperation::OpenAiResponses
    );
    serde_json::from_slice(&requests[request].0.body).unwrap()
}

async fn run(provider: &Responses, request: InferenceRequest, attempt: &str) -> InferenceOutcome {
    let run = provider
        .start(provider.prepare(request).unwrap(), control(attempt))
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), run.finish())
        .await
        .expect("fixture reached terminal outcome")
}

#[tokio::test]
async fn subscription_replays_completed_encrypted_items_and_remote_call_identity() {
    let events = [
        json!({"type": "response.created", "response": {"id": "resp_first"}}),
        json!({
            "type": "response.output_item.added", "output_index": 0,
            "item": {"type": "reasoning", "id": "rs_1", "encrypted_content": "incomplete-ciphertext"}
        }),
        json!({
            "type": "response.reasoning_summary_text.delta", "item_id": "rs_1", "delta": "Résumé"
        }),
        json!({"type":"response.reasoning_text.delta","item_id":"rs_1","delta":"private-raw-reasoning"}),
        item(
            0,
            json!({
                "type": "reasoning", "id": "rs_1", "encrypted_content": "finished-ciphertext",
                "summary": [{"type": "summary_text", "text": "Résumé"}],
                "content": [{"type": "reasoning_text", "text": "private-raw-reasoning"}]
            }),
        ),
        json!({
            "type": "response.function_call_arguments.delta", "item_id": "fc_1",
            "output_index": 1, "delta": "{"
        }),
        call(1, "fc_1", r#"{"value":"echo"}"#),
        completed(Some(json!([
            {"type": "reasoning", "id": "rs_1"}, {"type": "function_call", "id": "fc_1"}
        ]))),
    ];
    let first_wire: Vec<_> = events.into_iter().flat_map(frame).collect();
    let second_wire = [
        text_delta("Echo"),
        answer("msg_1", "Echo."),
        completed(None),
    ];
    let transport = FixtureTransport::new([
        Ok(response(first_wire.chunks(3).map(<[u8]>::to_vec), true)),
        Ok(response(second_wire.into_iter().map(frame), true)),
    ]);
    let first = adapter(
        transport.clone(),
        ResponsesEndpoint::Restricted,
        "lineage",
        "first",
    );
    let mut request = tool_request();
    request.max_output_tokens = None;
    request.messages.insert(
        0,
        message(
            "instruction",
            Role::System,
            vec![Content::Text("Rules.".into())],
        ),
    );
    let prepared = first.prepare(request.clone()).unwrap();
    let changed_wire = make_adapter(
        transport.clone(),
        ResponsesEndpoint::Restricted,
        "lineage",
        "first",
        "other-model",
        limits(),
    );
    assert!(
        changed_wire
            .start(prepared.clone(), control("changed-wire"))
            .is_err()
    );
    let mut stream = first
        .start(prepared.clone(), control("sample-first"))
        .unwrap();
    let mut summaries = Vec::new();
    tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(update) = stream.next().await {
            match update {
                InferenceUpdate::ReasoningDelta { text, .. } => summaries.push(text),
                InferenceUpdate::Usage(_) => {}
                unexpected => panic!("unexpected visible update: {unexpected:?}"),
            }
        }
    })
    .await
    .expect("fixture reached terminal outcome");
    let outcome = stream.finish().await;
    assert_eq!(outcome.status, InferenceStatus::Completed);
    assert_eq!(summaries, ["Résumé"]);
    assert_eq!(outcome.usage.len(), 4);
    assert!(
        outcome
            .usage
            .iter()
            .all(|usage| usage.attempt.as_str() == "sample-first" && usage.final_value)
    );
    assert_eq!(outcome.receipt.unwrap().bytes(), b"request_123");
    let first_body = body(&transport, 0);
    assert_eq!(first_body["model"], "wire-model");
    assert_eq!(first_body["instructions"], "Rules.");
    assert_eq!(first_body["store"], false);
    assert_eq!(first_body["stream"], true);
    assert_eq!(first_body["reasoning"]["effort"], "xhigh");
    assert_eq!(
        first_body["include"],
        json!(["reasoning.encrypted_content"])
    );
    assert!(first_body.get("max_output_tokens").is_none());
    assert!(first_body.get("previous_response_id").is_none());
    assert_eq!(first_body["input"].as_array().unwrap().len(), 1);
    assert_eq!(first_body["tools"][0]["strict"], false);

    let local_call = outcome.messages[1]
        .content
        .iter()
        .find_map(|content| {
            if let Content::ToolCall(call) = content {
                Some(call)
            } else {
                None
            }
        })
        .unwrap();
    assert_ne!(local_call.id.as_str(), "call_remote");
    let call_id = local_call.id.clone();
    let retained = serde_json::to_vec(&outcome.messages).unwrap();
    let restored: Vec<Message> = serde_json::from_slice(&retained).unwrap();
    request.messages.extend(restored);
    request.messages.push(message(
        "result",
        Role::Tool,
        vec![Content::ToolResult(ToolResult {
            call: call_id,
            status: OutcomeStatus::Succeeded,
            content: vec![ResultContent::Text("echo".into())],
            structured: None,
            truncated: false,
        })],
    ));

    let fresh = adapter(
        transport.clone(),
        ResponsesEndpoint::Restricted,
        "lineage",
        "second",
    );
    assert!(fresh.start(prepared, control("stale")).is_err());
    for rejected in [
        adapter(
            transport.clone(),
            ResponsesEndpoint::Restricted,
            "changed",
            "third",
        ),
        adapter(
            transport.clone(),
            ResponsesEndpoint::Api,
            "lineage",
            "third",
        ),
        make_adapter(
            transport.clone(),
            ResponsesEndpoint::Restricted,
            "lineage",
            "third",
            "other-model",
            limits(),
        ),
    ] {
        assert_eq!(
            rejected.prepare(request.clone()).unwrap_err().code,
            "provider_state_binding_changed"
        );
    }
    let mut edited = request.clone();
    edited.messages[2]
        .content
        .insert(0, Content::Text("edited".into()));
    assert_eq!(
        fresh.prepare(edited).unwrap_err().code,
        "provider_state_binding_changed"
    );
    assert_eq!(transport.requests.lock().unwrap().len(), 1);

    let outcome = run(&fresh, request, "sample-second").await;
    assert_eq!(outcome.status, InferenceStatus::Completed);
    assert_eq!(outcome.messages[0].phase, Some(MessagePhase::Answer));
    assert_eq!(
        outcome.messages[0].content[0],
        Content::Text("Echo.".into())
    );
    let continued = body(&transport, 1);
    assert_eq!(
        continued["input"][1]["encrypted_content"],
        "finished-ciphertext"
    );
    assert_eq!(continued["input"][2]["id"], "fc_1");
    assert_eq!(continued["input"][2]["call_id"], "call_remote");
    assert_eq!(continued["input"][3]["type"], "function_call_output");
    assert_eq!(continued["input"][3]["call_id"], "call_remote");
    assert!(
        continued["input"][3]["output"]
            .as_str()
            .unwrap()
            .contains("echo")
    );
    assert!(!continued.to_string().contains("private-raw-reasoning"));
    assert!(!continued.to_string().contains("incomplete-ciphertext"));
}

#[tokio::test]
async fn only_api_profile_accepts_explicit_output_bound() {
    let transport = FixtureTransport::new([Ok(response(
        [answer("msg_1", "Hello"), completed(None)]
            .into_iter()
            .map(frame),
        true,
    ))]);
    let subscription = adapter(
        transport.clone(),
        ResponsesEndpoint::Restricted,
        "lineage",
        "live",
    );
    assert_eq!(
        subscription.prepare(request()).unwrap_err().code,
        "responses_output_limit_unsupported"
    );
    assert!(transport.requests.lock().unwrap().is_empty());
    let api = adapter(transport.clone(), ResponsesEndpoint::Api, "lineage", "live");
    assert_eq!(
        run(&api, request(), "attempt").await.status,
        InferenceStatus::Completed
    );
    assert_eq!(body(&transport, 0)["max_output_tokens"], 32);
    assert_eq!(body(&transport, 0)["instructions"], "");
}

#[test]
fn endpoint_identities_preserve_original_profile_meanings() {
    let transport = FixtureTransport::new([]);
    for (endpoint, identity, revision) in [
        (
            ResponsesEndpoint::Api,
            "api",
            "responses_bdc085bd56a128336951cb9ab8e3f834",
        ),
        (
            ResponsesEndpoint::Restricted,
            "subscription",
            "responses_24faa98e088bb181b98857bccb2f5308",
        ),
        (
            ResponsesEndpoint::RestrictedImages,
            "restricted_images",
            "responses_9f3885877fbfd30424aa7b319f915856",
        ),
    ] {
        assert_eq!(serde_json::to_value(endpoint).unwrap(), identity);
        let provider = adapter(transport.clone(), endpoint, "replay", "live");
        assert_eq!(
            provider
                .capabilities(&ModelId::new("model").unwrap())
                .unwrap()
                .revision
                .as_str(),
            revision
        );
    }

    let resolver: Arc<InputImageResolver> = Arc::new(|_, _| panic!("preparation performs no I/O"));
    // Supplying a resolver cannot opt a text-only endpoint into image input.
    assert_eq!(
        image_adapter(
            transport.clone(),
            ResponsesEndpoint::Restricted,
            Some(resolver),
        )
        .err()
        .unwrap()
        .code,
        "unsupported_model_profile"
    );
    for endpoint in [ResponsesEndpoint::Api, ResponsesEndpoint::RestrictedImages] {
        assert_eq!(
            image_adapter(transport.clone(), endpoint, None)
                .err()
                .unwrap()
                .code,
            "unsupported_model_profile"
        );
    }
    assert!(transport.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn restricted_images_preserve_bounds_and_send_resolved_user_and_tool_media() {
    let transport = FixtureTransport::new([
        Ok(response(
            [call(0, "fc_image", "{}"), completed(None)]
                .into_iter()
                .map(frame),
            false,
        )),
        Ok(response(
            [answer("msg_image", "Observed pixels."), completed(None)]
                .into_iter()
                .map(frame),
            false,
        )),
    ]);
    let calls = Arc::new(AtomicUsize::new(0));
    let oversized = Arc::new(AtomicBool::new(false));
    let user = image("user");
    let view = image("view");
    let provider = image_adapter(
        transport.clone(),
        ResponsesEndpoint::RestrictedImages,
        Some(Arc::new({
            let calls = calls.clone();
            let oversized = oversized.clone();
            let user = user.clone();
            let view = view.clone();
            move |reference, maximum| {
                calls.fetch_add(1, Ordering::SeqCst);
                let budget = limits().max_request_bytes / 4 * 3;
                if reference == &user {
                    assert_eq!(maximum, budget);
                    Ok(b"original".to_vec())
                } else {
                    assert_eq!(reference, &view);
                    assert_eq!(maximum, budget - b"original".len());
                    if oversized.load(Ordering::SeqCst) {
                        return Ok(vec![0; maximum + 1]);
                    }
                    Ok(b"pixels".to_vec())
                }
            }
        })),
    )
    .unwrap();
    let mut input = tool_request();
    input.messages[0].content.push(Content::Media(user));
    assert_eq!(
        provider.prepare(input.clone()).unwrap_err().code,
        "responses_output_limit_unsupported"
    );
    input.max_output_tokens = None;
    let mut unsupported = input.clone();
    let Content::Media(media) = unsupported.messages[0].content.last_mut().unwrap() else {
        unreachable!()
    };
    media.media_type = "image/svg+xml".into();
    assert_eq!(
        provider.prepare(unsupported).unwrap_err().code,
        "unsupported_responses_input_image"
    );
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    let earlier = run(&provider, input.clone(), "image-call").await;
    let call_id = first_call(&earlier).id.clone();
    input.messages.extend(earlier.messages);
    input.messages.push(message(
        "view-result",
        Role::Tool,
        vec![Content::ToolResult(ToolResult {
            call: call_id,
            status: OutcomeStatus::Succeeded,
            content: vec![
                ResultContent::Text("Observed pixels".into()),
                ResultContent::Media(view),
            ],
            structured: None,
            truncated: false,
        })],
    ));
    let mut unsupported = input.clone();
    let Content::ToolResult(result) = unsupported
        .messages
        .last_mut()
        .unwrap()
        .content
        .last_mut()
        .unwrap()
    else {
        unreachable!()
    };
    let ResultContent::Media(media) = result.content.last_mut().unwrap() else {
        unreachable!()
    };
    media.media_type = "image/jpeg".into();
    assert_eq!(
        provider.prepare(unsupported).unwrap_err().code,
        "unsupported_tool_media"
    );
    let prepared = provider.prepare(input).unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let retained = serde_json::to_string(&prepared).unwrap();
    assert!(retained.contains("retained-user"));
    assert!(retained.contains("retained-view"));
    assert!(!retained.contains("b3JpZ2luYWw="));
    assert!(!retained.contains("cGl4ZWxz"));
    assert_eq!(
        provider
            .measure_input_async(&prepared, control("count").request_control())
            .await
            .unwrap_err()
            .code,
        "input_measurement_unavailable"
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        provider
            .start(prepared.clone(), control("image"))
            .unwrap()
            .finish()
            .await
            .status,
        InferenceStatus::Completed
    );
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    let generation = body(&transport, 1);
    assert!(generation.get("max_output_tokens").is_none());
    assert_eq!(
        generation["input"][0]["content"][1],
        json!({"type": "input_image", "image_url": "data:image/png;base64,b3JpZ2luYWw=", "detail": "auto"})
    );
    assert_eq!(generation["input"][2]["call_id"], "call_remote");
    assert_eq!(
        generation["input"][2]["output"][2],
        json!({"type": "input_image", "image_url": "data:image/png;base64,cGl4ZWxz", "detail": "auto"})
    );
    assert!(!generation.to_string().contains("retained-"));
    oversized.store(true, Ordering::SeqCst);
    assert_eq!(
        provider
            .start(prepared, control("oversized"))
            .err()
            .unwrap()
            .code,
        "request_byte_limit"
    );
    assert_eq!(transport.requests.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn image_expansion_replays_legacy_history_without_reinterpreting_prepared_work() {
    let transport = FixtureTransport::new([
        Ok(response(
            [call(0, "fc_legacy", "{}"), completed(None)]
                .into_iter()
                .map(frame),
            false,
        )),
        Ok(response(
            [answer("msg_expanded", "Continued."), completed(None)]
                .into_iter()
                .map(frame),
            false,
        )),
    ]);
    let legacy = adapter(
        transport.clone(),
        ResponsesEndpoint::Restricted,
        "replay",
        "live",
    );
    let expanded = adapter(
        transport.clone(),
        ResponsesEndpoint::RestrictedImages,
        "replay",
        "live",
    );
    let mut input = tool_request();
    input.max_output_tokens = None;
    let prepared = legacy.prepare(input.clone()).unwrap();
    let prepared: PreparedRequest =
        serde_json::from_slice(&serde_json::to_vec(&prepared).unwrap()).unwrap();
    assert_eq!(
        expanded
            .start(prepared.clone(), control("wrong-profile"))
            .err()
            .unwrap()
            .code,
        "prepared_provider_binding_changed"
    );
    // The original constructor still recovers accepted captures as before.
    let restored = adapter(
        transport.clone(),
        ResponsesEndpoint::Restricted,
        "replay",
        "live",
    );
    let earlier = restored
        .start(prepared, control("legacy"))
        .unwrap()
        .finish()
        .await;
    assert_eq!(earlier.status, InferenceStatus::Completed);
    let call_id = first_call(&earlier).id.clone();
    input.messages.extend(earlier.messages);
    input.messages.push(message(
        "legacy-result",
        Role::Tool,
        vec![Content::ToolResult(ToolResult {
            call: call_id,
            status: OutcomeStatus::Succeeded,
            content: vec![ResultContent::Text("Done.".into())],
            structured: None,
            truncated: false,
        })],
    ));
    let mut edited = input.clone();
    edited.messages[1]
        .content
        .insert(0, Content::Text("edited".into()));
    assert_eq!(
        expanded.prepare(edited).unwrap_err().code,
        "provider_state_binding_changed"
    );
    for rejected in [
        adapter(
            transport.clone(),
            ResponsesEndpoint::RestrictedImages,
            "changed",
            "live",
        ),
        make_adapter(
            transport.clone(),
            ResponsesEndpoint::RestrictedImages,
            "replay",
            "live",
            "other-model",
            limits(),
        ),
    ] {
        assert_eq!(
            rejected.prepare(input.clone()).unwrap_err().code,
            "provider_state_binding_changed"
        );
    }
    let continued = run(&expanded, input.clone(), "expanded").await;
    assert_eq!(continued.status, InferenceStatus::Completed);
    input.messages.extend(continued.messages);
    // Expansion is one-way: fresh state retains its distinct profile identity.
    for rejected in [
        legacy,
        adapter(transport.clone(), ResponsesEndpoint::Api, "replay", "live"),
    ] {
        assert_eq!(
            rejected.prepare(input.clone()).unwrap_err().code,
            "provider_state_binding_changed"
        );
    }
    assert!(expanded.prepare(input).is_ok());
    assert_eq!(body(&transport, 1)["input"][1]["id"], "fc_legacy");
    assert_eq!(body(&transport, 1)["input"][2]["call_id"], "call_remote");
}

#[tokio::test]
async fn incomplete_and_failed_streams_preserve_prefix_usage_and_classify_safe_codes() {
    let secret = "provider-details-to-redact";
    let cases = [
        (
            json!({"type": "response.incomplete", "response": {
                "incomplete_details": {"reason": "max_output_tokens"},
                "usage": {"input_tokens": 7}
            }}),
            InferenceStatus::Limited,
            Some(FailureKind::OutputLimit),
        ),
        (
            json!({"type": "response.incomplete", "response": {
                "incomplete_details": {"reason": "content_filter"},
                "usage": {"input_tokens": 7}
            }}),
            InferenceStatus::Refused,
            None,
        ),
        (
            json!({"type": "response.failed", "response": {
                "id": "response_failed", "status": "failed",
                "error": {"code": "context_length_exceeded", "message": secret},
                "usage": {"input_tokens": 7}
            }}),
            InferenceStatus::Limited,
            Some(FailureKind::ContextLimit),
        ),
        (
            json!({"type": "response.failed", "response": {
                "id": "response_failed", "status": "failed",
                "error": {"type": "usage_limit_reached", "message": secret},
                "usage": {"input_tokens": 7}
            }}),
            InferenceStatus::Failed,
            Some(FailureKind::Quota),
        ),
        (
            json!({"type": "response.failed", "response": {
                "id": "response_failed", "status": "failed",
                "error": {"code": "rate_limit_exceeded", "message": secret},
                "usage": {"input_tokens": 7}
            }}),
            InferenceStatus::Failed,
            Some(FailureKind::RateLimit),
        ),
    ];
    for (terminal, status, failure_kind) in cases {
        let transport = FixtureTransport::new([Ok(response(
            [text_delta("A prefix"), call(1, "fc_1", "{}"), terminal]
                .into_iter()
                .map(frame),
            true,
        ))]);
        let provider = adapter(transport, ResponsesEndpoint::Api, "lineage", "live");
        let outcome = run(&provider, tool_request(), "attempt").await;
        assert_eq!(outcome.status, status);
        assert_eq!(outcome.messages.len(), 1);
        assert_eq!(
            outcome.messages[0].content,
            [Content::Text("A prefix".into())]
        );
        assert_eq!(
            outcome.failure.as_ref().map(|failure| failure.kind),
            failure_kind
        );
        assert_eq!(
            outcome.failure.as_ref().and_then(|failure| failure.source),
            failure_kind.map(|_| InferenceFailureSource::StreamError)
        );
        assert_eq!(outcome.usage.len(), 1);
        assert_eq!(outcome.usage[0].quantity, 7);
        assert!(outcome.usage[0].final_value);
        assert!(!serde_json::to_string(&outcome).unwrap().contains(secret));
    }
}

#[tokio::test]
async fn responses_stream_errors_without_verified_terminal_keep_the_attempt_interrupted() {
    let private = "private-provider-diagnostic";
    let cases = [
        (
            json!({"type":"error","code":"rate_limit_exceeded","message":private}),
            "provider_stream_rate_limit",
        ),
        (
            json!({"type":"response.failed","response":{"error":{"code":"server_error","message":private}}}),
            "provider_unavailable",
        ),
        (
            json!({"type":"response.failed","response":{"id":"response_failed","status":"completed","error":{"code":"server_error","message":private}}}),
            "inconsistent_terminal_status",
        ),
    ];
    for (terminal, code) in cases {
        let transport = FixtureTransport::new([Ok(response(
            [
                text_delta("Visible prefix"),
                call(1, "fc_1", "{}"),
                terminal,
            ]
            .into_iter()
            .map(frame),
            true,
        ))]);
        let provider = adapter(transport.clone(), ResponsesEndpoint::Api, "lineage", "live");
        let outcome = run(&provider, tool_request(), "attempt").await;
        assert_eq!(outcome.status, InferenceStatus::Interrupted);
        assert_eq!(outcome.failure.as_ref().unwrap().code, code);
        assert_eq!(outcome.messages.len(), 1);
        assert_eq!(
            outcome.messages[0].content,
            [Content::Text("Visible prefix".into())]
        );
        assert!(!serde_json::to_string(&outcome).unwrap().contains(private));
        assert_eq!(transport.requests.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn responses_generation_preserves_http_rejection_and_dispatch_uncertainty() {
    for (status, code, disposition, failure) in [
        (
            400,
            "context_length_exceeded",
            InferenceStatus::Limited,
            FailureKind::ContextLimit,
        ),
        (
            404,
            "model_not_found",
            InferenceStatus::Failed,
            FailureKind::Configuration,
        ),
        (
            429,
            "credit_balance_exhausted",
            InferenceStatus::Failed,
            FailureKind::Quota,
        ),
        (
            503,
            "server_is_overloaded",
            InferenceStatus::Interrupted,
            FailureKind::Transient,
        ),
        (
            429,
            "slow_down",
            InferenceStatus::Failed,
            FailureKind::RateLimit,
        ),
        (
            504,
            "unknown",
            InferenceStatus::Interrupted,
            FailureKind::Transient,
        ),
        (
            503,
            "invalid_prompt",
            InferenceStatus::Interrupted,
            FailureKind::Configuration,
        ),
    ] {
        let mut reply = response(
            [serde_json::to_vec(&json!({"error":{"code":code}})).unwrap()],
            false,
        );
        reply.status = status;
        reply.retry_after_ms = Some(500);
        let transport = FixtureTransport::new([Ok(reply)]);
        let provider = adapter(transport.clone(), ResponsesEndpoint::Api, "lineage", "live");
        let outcome = run(&provider, request(), "attempt").await;
        assert_eq!(outcome.status, disposition);
        let error = outcome.failure.unwrap();
        assert_eq!(error.kind, failure);
        assert_eq!(error.retry_after_ms, Some(500));
        assert_eq!(error.source, Some(InferenceFailureSource::Http { status }));
        assert_eq!(error.dispatch, None);
        use RetryEligibility::{Backoff, ServerDirected};
        assert_eq!(
            error.retry,
            match code {
                "server_is_overloaded" => Some(InferenceRetry {
                    request: Some(Backoff),
                    sampling: Some(ServerDirected)
                }),
                "slow_down" => Some(InferenceRetry {
                    request: None,
                    sampling: Some(ServerDirected)
                }),
                "unknown" => Some(InferenceRetry {
                    request: Some(Backoff),
                    sampling: Some(Backoff)
                }),
                _ => None,
            }
        );
        let requests = transport.requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].0.operation, TransportOperation::OpenAiResponses);
    }
}

#[tokio::test]
async fn redacted_rate_response_does_not_prove_eligibility_even_with_retry_advice() {
    for retry_after_ms in [None, Some(500)] {
        let mut reply = response([], false);
        reply.status = 429;
        reply.retry_after_ms = retry_after_ms;
        let transport = FixtureTransport::new([Ok(reply)]);
        let provider = adapter(
            transport.clone(),
            ResponsesEndpoint::RestrictedImages,
            "lineage",
            "live",
        );
        let mut input = request();
        input.max_output_tokens = None;
        let outcome = run(&provider, input, "redacted-rate").await;
        assert_eq!(outcome.status, InferenceStatus::Failed);
        let failure = outcome.failure.unwrap();
        assert_eq!(failure.kind, FailureKind::RateLimit);
        assert_eq!(
            failure.source,
            Some(InferenceFailureSource::Http { status: 429 })
        );
        assert_eq!(failure.retry_after_ms, retry_after_ms);
        assert!(failure.dispatch.is_none());
        assert!(failure.retry.is_none());
        assert_eq!(transport.requests.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn streamed_overload_uses_only_retry_advice_from_the_declared_failure() {
    let cases = [
        (json!({}), None),
        (json!({"rEtRy-AfTeR": "2"}), Some(2000)),
        (
            json!({"Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT"}),
            Some(0),
        ),
        (json!({"Retry-After": "-1"}), None),
        (
            json!({"Retry-After": "18446744073709551615"}),
            Some(u64::MAX),
        ),
        (json!({"Retry-After": "1", "retry-after": "2"}), None),
    ];
    for (headers, expected_advice) in cases {
        let error = json!({
            "code": "server_is_overloaded",
            "headers": headers,
            "message": "Private details. Please try again in 10 seconds."
        });
        let mut reply = response(
            [frame(json!({
                "type": "response.failed",
                "response": {"id": "failed", "status": "failed", "error": error}
            }))],
            true,
        );
        reply.retry_after_ms = Some(9000);
        let transport = FixtureTransport::new([Ok(reply)]);
        let provider = adapter(
            transport.clone(),
            ResponsesEndpoint::RestrictedImages,
            "lineage",
            "live",
        );
        let mut input = request();
        input.max_output_tokens = None;
        let outcome = run(&provider, input, "attempt").await;
        assert_eq!(outcome.status, InferenceStatus::Failed);
        assert!(outcome.usage.is_empty());
        assert!(
            !serde_json::to_string(&outcome)
                .unwrap()
                .contains("Private details")
        );
        let failure = outcome.failure.unwrap();
        assert_eq!(failure.kind, FailureKind::Transient);
        assert_eq!(failure.code, "provider_overloaded");
        assert_eq!(failure.retry_after_ms, expected_advice);
        assert_eq!(failure.source, Some(InferenceFailureSource::StreamError));
        assert_eq!(
            failure.retry,
            Some(InferenceRetry {
                request: None,
                sampling: Some(RetryEligibility::ServerDirected)
            })
        );
        assert_eq!(failure.dispatch, None);
        assert_eq!(transport.requests.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn responses_identifies_a_declared_stream_rate_limit() {
    for (error, expected_code, expected_advice) in [
        (
            json!({"code": "rate_limit_exceeded", "message": "Please try again in 1.250s."}),
            "provider_stream_rate_limit",
            Some(1250),
        ),
        (
            json!({"code": "slow_down", "headers": {"Retry-After": "1"}, "message": "Please try again in 3 seconds."}),
            "provider_stream_rate_limit",
            Some(1000),
        ),
        (
            json!({"code": "slow_down", "message": "Please try again in 850 ms."}),
            "provider_stream_rate_limit",
            Some(850),
        ),
        (
            json!({"code": "slow_down", "message": "Please try again in 2 secondsomething."}),
            "provider_stream_rate_limit",
            None,
        ),
        (json!({"type": "rate_limit_error"}), "rate_limit", None),
    ] {
        let reply = response(
            [frame(json!({"type": "response.failed", "response": {
                "id": "failed", "status": "failed", "error": error
            }}))],
            true,
        );
        let transport = FixtureTransport::new([Ok(reply)]);
        let provider = adapter(transport, ResponsesEndpoint::Api, "lineage", "live");
        let outcome = run(&provider, request(), "attempt").await;
        assert_eq!(outcome.status, InferenceStatus::Failed);
        let failure = outcome.failure.unwrap();
        assert_eq!(failure.kind, FailureKind::RateLimit);
        assert_eq!(failure.code, expected_code);
        assert_eq!(failure.retry_after_ms, expected_advice);
        assert_eq!(failure.source, Some(InferenceFailureSource::StreamError));
        assert_eq!(
            failure.retry,
            (expected_code == "provider_stream_rate_limit").then_some(InferenceRetry {
                request: None,
                sampling: Some(RetryEligibility::Backoff)
            })
        );
        assert_eq!(failure.dispatch, None);
    }
}

#[tokio::test]
async fn premature_responses_body_end_preserves_only_the_published_prefix() {
    let prefix = frame(text_delta("Visible prefix"));
    let tool = frame(call(1, "fc_1", "{}"));
    let incomplete = b"data: {\"type\": \"response.complete".to_vec();
    let cases = [
        (
            vec![],
            None,
            false,
            "missing_terminal_event",
            InferenceFailureSource::StreamClosed,
        ),
        (
            vec![prefix.clone(), tool.clone()],
            None,
            true,
            "missing_terminal_event",
            InferenceFailureSource::StreamClosed,
        ),
        (
            vec![prefix.clone(), tool.clone(), incomplete],
            None,
            true,
            "incomplete_event",
            InferenceFailureSource::StreamClosed,
        ),
        (
            vec![prefix.clone(), tool.clone()],
            Some(TransportFailure::ResponseBodyDisconnected),
            true,
            "provider_stream_disconnected",
            InferenceFailureSource::StreamClosed,
        ),
        (
            vec![prefix, tool],
            Some(TransportFailure::Interrupted),
            true,
            "transport_interrupted",
            InferenceFailureSource::Transport,
        ),
    ];
    for (chunks, body_error, visible, code, source) in cases {
        let mut reply = response([], false);
        reply.body = Box::pin(futures_util::stream::iter(
            chunks.into_iter().map(Ok).chain(body_error.map(Err)),
        ));
        let transport = FixtureTransport::new([Ok(reply)]);
        let provider = adapter(
            transport.clone(),
            ResponsesEndpoint::RestrictedImages,
            "lineage",
            "live",
        );
        let mut input = tool_request();
        input.max_output_tokens = None;
        let outcome = run(&provider, input, "attempt").await;
        assert_eq!(outcome.status, InferenceStatus::Interrupted);
        assert!(outcome.usage.is_empty());
        assert!(outcome.terminal_receipt.is_none());
        assert_eq!(outcome.messages.len(), usize::from(visible));
        if visible {
            assert_eq!(
                outcome.messages[0].content,
                [Content::Text("Visible prefix".into())]
            );
        }
        let failure = outcome.failure.unwrap();
        assert_eq!(failure.code, code);
        assert_eq!(failure.source, Some(source));
        assert_eq!(
            failure.retry,
            (source == InferenceFailureSource::StreamClosed).then_some(InferenceRetry {
                request: None,
                sampling: Some(RetryEligibility::Backoff)
            })
        );
        assert_eq!(failure.dispatch, None);
        assert_eq!(transport.requests.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn a_responses_refusal_before_body_end_is_retained_without_retry() {
    for disconnected in [false, true] {
        let refusal = frame(json!({
            "type": "response.refusal.delta", "item_id": "refusal", "delta": "I declined the request."
        }));
        let mut reply = response([], false);
        reply.body = Box::pin(futures_util::stream::iter(
            std::iter::once(Ok(refusal))
                .chain(disconnected.then_some(Err(TransportFailure::ResponseBodyDisconnected))),
        ));
        let transport = FixtureTransport::new([Ok(reply)]);
        let provider = adapter(transport, ResponsesEndpoint::Api, "lineage", "live");
        let outcome = run(&provider, request(), "refusal").await;
        assert_eq!(outcome.status, InferenceStatus::Interrupted);
        assert_eq!(
            outcome.messages[0].content,
            [Content::Text("I declined the request.".into())]
        );
        assert!(outcome.failure.unwrap().retry.is_none());
    }
}

#[tokio::test]
async fn only_a_complete_typed_api_rate_rejection_proves_no_generation() {
    for (endpoint, body_failed, code_key, expected) in [
        (
            ResponsesEndpoint::Api,
            false,
            "code",
            Some(DispatchEvidence::RejectedBeforeExecution),
        ),
        (ResponsesEndpoint::Api, true, "code", None),
        (ResponsesEndpoint::Api, false, "type", None),
        (ResponsesEndpoint::Restricted, false, "code", None),
        (ResponsesEndpoint::RestrictedImages, false, "code", None),
    ] {
        let body =
            serde_json::to_vec(&json!({"error":{(code_key):"rate_limit_exceeded"}})).unwrap();
        let mut reply = response([body.clone()], false);
        reply.status = 429;
        reply.retry_after_ms = Some(500);
        if body_failed {
            reply.body = Box::pin(futures_util::stream::iter([
                Ok(body),
                Err(TransportFailure::Interrupted),
            ]));
        }
        let transport = FixtureTransport::new([Ok(reply)]);
        let provider = adapter(transport.clone(), endpoint, "lineage", "live");
        let mut input = request();
        if endpoint != ResponsesEndpoint::Api {
            input.max_output_tokens = None;
        }
        let outcome = run(&provider, input, "attempt").await;
        assert_eq!(outcome.status, InferenceStatus::Failed);
        let failure = outcome.failure.unwrap();
        assert_eq!(failure.kind, FailureKind::RateLimit);
        assert_eq!(failure.dispatch, expected);
        assert_eq!(transport.requests.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn tool_calls_require_verified_terminal_and_use_attempt_scoped_identity() {
    let one_call = call(0, "fc_1", "{}");
    let valid = [one_call.clone(), completed(None)];
    let transport = FixtureTransport::new([
        Ok(response(valid.clone().into_iter().map(frame), true)),
        Ok(response(valid.into_iter().map(frame), true)),
        Ok(response([frame(one_call.clone())], false)),
        Ok(response(
            [
                one_call.clone(),
                completed(Some(json!([
                    {"type": "function_call", "id": "fc_mismatched"}
                ]))),
            ]
            .into_iter()
            .map(frame),
            true,
        )),
        Ok(response(
            [one_call, call(1, "fc_2", "{}"), completed(None)]
                .into_iter()
                .map(frame),
            true,
        )),
    ]);
    let provider = adapter(transport, ResponsesEndpoint::Api, "lineage", "live");
    let a = run(&provider, tool_request(), "attempt-a").await;
    let b = run(&provider, tool_request(), "attempt-b").await;
    assert_ne!(first_call(&a).id, first_call(&b).id);
    for (attempt, code) in [
        ("no-terminal", "missing_terminal_event"),
        ("wrong-terminal", "terminal_output_changed"),
        ("duplicate", "invalid_tool_call_identity"),
    ] {
        let outcome = run(&provider, tool_request(), attempt).await;
        assert_eq!(outcome.status, InferenceStatus::Interrupted);
        assert!(outcome.messages.is_empty());
        assert_eq!(outcome.failure.unwrap().code, code);
    }
}

#[tokio::test]
async fn subscription_completion_can_omit_its_output_array_contents() {
    use agent_kit_core::inference::RequestOptions;

    let mut commentary = answer("msg_1", "I’ll use the slides skill.");
    commentary["item"]["phase"] = json!("commentary");
    let read = call(1, "fc_1", r#"{"value":"slides"}"#);
    let empty = completed(Some(json!([])));
    let wrong = completed(Some(json!([{"type":"message","id":"msg_replaced"}])));
    let unfinished = text_delta("Unfinished.");
    for endpoint in [
        ResponsesEndpoint::Api,
        ResponsesEndpoint::Restricted,
        ResponsesEndpoint::RestrictedImages,
    ] {
        let transport = FixtureTransport::new([
            Ok(response(
                [commentary.clone(), read.clone(), empty.clone()].map(frame),
                true,
            )),
            Ok(response(
                [commentary.clone(), read.clone(), wrong.clone()].map(frame),
                true,
            )),
            Ok(response(
                [unfinished.clone(), empty.clone()].map(frame),
                true,
            )),
            Ok(response(
                [commentary.clone(), empty.clone()].map(frame),
                true,
            )),
            Ok(response(
                [answer("msg_1", "Ready."), empty.clone()].map(frame),
                true,
            )),
        ]);
        let provider = adapter(transport, endpoint, "lineage", "live");
        let mut input = tool_request();
        if endpoint != ResponsesEndpoint::Api {
            input.max_output_tokens = None;
            input.extension = RequestOptions {
                web_search: true,
                ..Default::default()
            }
            .extension()
            .unwrap();
        }
        let outcome = run(&provider, input.clone(), "empty-terminal").await;
        if endpoint == ResponsesEndpoint::Api {
            assert_eq!(outcome.status, InferenceStatus::Interrupted);
            assert_eq!(outcome.failure.unwrap().code, "terminal_output_changed");
        } else {
            assert_eq!(outcome.status, InferenceStatus::Completed, "{outcome:?}");
            assert_eq!(outcome.messages[0].phase, Some(MessagePhase::Progress));
            assert_eq!(
                first_call(&outcome).arguments,
                ToolArguments::Json(json!({"value":"slides"}))
            );
        }
        let mismatch = run(&provider, input.clone(), "mismatched-terminal").await;
        assert_eq!(mismatch.status, InferenceStatus::Interrupted);
        assert_eq!(mismatch.failure.unwrap().code, "terminal_output_changed");
        assert!(!mismatch.messages.iter().any(|message| {
            message
                .content
                .iter()
                .any(|item| matches!(item, Content::ToolCall(_)))
        }));

        let incomplete = run(&provider, input.clone(), "unfinished-item").await;
        assert_eq!(incomplete.status, InferenceStatus::Interrupted);
        assert_eq!(incomplete.failure.unwrap().code, "output_items_incomplete");

        let progress_only = run(&provider, input.clone(), "progress-only").await;
        assert_eq!(progress_only.status, InferenceStatus::Interrupted);
        assert_eq!(
            progress_only.failure.unwrap().code,
            "terminal_output_changed"
        );
        assert_eq!(
            progress_only.messages[0].phase,
            Some(MessagePhase::Progress)
        );

        let answer_only = run(&provider, input, "answer-only").await;
        if endpoint == ResponsesEndpoint::Api {
            assert_eq!(answer_only.status, InferenceStatus::Interrupted);
        } else {
            assert_eq!(answer_only.status, InferenceStatus::Completed);
            assert!(
                answer_only.messages[0]
                    .content
                    .contains(&Content::Text("Ready.".into()))
            );
        }
    }
}

#[tokio::test]
async fn subscription_reconciles_omitted_finalized_items_with_search_offered() {
    use agent_kit_core::inference::RequestOptions;

    let mut commentary = answer("msg_progress", "Checking.");
    commentary["item"]["phase"] = json!("commentary");
    let mut final_answer = answer("msg_1", "Ready.");
    final_answer["output_index"] = json!(1);
    let terminal = completed(Some(json!([commentary["item"]])));
    let events = [commentary, final_answer, terminal].map(frame);
    let api = adapter(
        FixtureTransport::new([Ok(response(events.clone(), true))]),
        ResponsesEndpoint::Api,
        "lineage",
        "live",
    );
    let transport = FixtureTransport::new([Ok(response(events, true))]);
    let provider = adapter(
        transport.clone(),
        ResponsesEndpoint::RestrictedImages,
        "lineage",
        "live",
    );
    let mut input = request();
    input.max_output_tokens = None;
    input.extension = RequestOptions {
        web_search: true,
        ..Default::default()
    }
    .extension()
    .unwrap();
    let outcome = run(&provider, input, "search-offered").await;
    assert_eq!(
        outcome.status,
        InferenceStatus::Completed,
        "{:?}",
        outcome.failure
    );
    assert!(
        outcome.messages[1]
            .content
            .contains(&Content::Text("Ready.".into()))
    );
    assert_eq!(transport.requests.lock().unwrap().len(), 1);
    assert_eq!(body(&transport, 0)["tools"][0]["type"], "web_search");
    let api_outcome = run(&api, request(), "api-prefix").await;
    assert_eq!(api_outcome.status, InferenceStatus::Interrupted);
    assert_eq!(api_outcome.failure.unwrap().code, "terminal_output_changed");
}

#[tokio::test]
async fn subscription_reconciles_terminal_answer_after_a_tool_receipt() {
    use agent_kit_core::inference::RequestOptions;

    let final_answer = answer("msg_1", "Image saved.")["item"].clone();
    let mut sparse = final_answer.clone();
    sparse.as_object_mut().unwrap().remove("content");
    let reasoning =
        json!({"type":"reasoning","id":"rs_1","summary":[],"encrypted_content":"opaque"});
    let transport = FixtureTransport::new([
        Ok(response(
            [call(0, "fc_image", "{}"), completed(None)].map(frame),
            true,
        )),
        Ok(response(
            [
                item(0, reasoning.clone()),
                item(1, sparse),
                completed(Some(json!([reasoning, final_answer]))),
            ]
            .map(frame),
            true,
        )),
    ]);
    let provider = adapter(
        transport.clone(),
        ResponsesEndpoint::RestrictedImages,
        "lineage",
        "live",
    );
    let mut input = tool_request();
    input.max_output_tokens = None;
    input.extension = RequestOptions {
        web_search: true,
        ..Default::default()
    }
    .extension()
    .unwrap();
    let output = run(&provider, input.clone(), "tool").await;
    let tool_call = first_call(&output).id.clone();
    input.messages.extend(output.messages);
    input.messages.push(message(
        "image-receipt",
        Role::Tool,
        vec![Content::ToolResult(ToolResult {
            call: tool_call,
            status: OutcomeStatus::Succeeded,
            content: vec![ResultContent::Text("Retained image fixture.".into())],
            structured: None,
            truncated: false,
        })],
    ));
    let outcome = run(&provider, input, "after-tool").await;
    assert_eq!(
        outcome.status,
        InferenceStatus::Completed,
        "{:?}",
        outcome.failure
    );
    assert!(
        outcome.messages[1]
            .content
            .contains(&Content::Text("Image saved.".into()))
    );
    assert_eq!(transport.requests.lock().unwrap().len(), 2);
    assert_eq!(
        body(&transport, 1)["input"][2]["type"],
        "function_call_output"
    );
}

#[tokio::test]
async fn terminal_conflicts_never_release_local_functions() {
    let answer = answer("msg_1", "Streamed.");
    let reasoning = item(
        1,
        json!({
            "type":"reasoning","id":"rs_1","summary":[{"type":"summary_text","text":"Checking."}]
        }),
    );
    let tool = call(2, "fc_1", r#"{"value":"original"}"#);
    let original = json!([answer["item"], reasoning["item"], tool["item"]]);

    for endpoint in [ResponsesEndpoint::RestrictedImages, ResponsesEndpoint::Api] {
        let mut input = tool_request();
        if endpoint != ResponsesEndpoint::Api {
            input.max_output_tokens = None;
        }
        let mut reordered = original.clone();
        reordered.as_array_mut().unwrap().swap(0, 1);
        let mut omitted_tool = original.clone();
        omitted_tool.as_array_mut().unwrap().pop();
        let mut terminals = vec![reordered, omitted_tool];
        for (path, replacement) in [
            ("/0/id", json!("msg_other")),
            ("/0/type", json!("reasoning")),
            ("/0/role", json!("user")),
            ("/0/phase", json!("commentary")),
            (
                "/0/content",
                json!([{"type":"refusal","refusal":"Streamed."}]),
            ),
            ("/0/content/0/text", json!("Replaced.")),
            ("/1/summary/0/text", json!("Changed.")),
            ("/2/call_id", json!("call_other")),
            ("/2/name", json!("other_tool")),
            ("/2/arguments", json!(r#"{"value":"changed"}"#)),
            ("/2/status", json!("incomplete")),
        ] {
            let mut changed = original.clone();
            *changed.pointer_mut(path).unwrap() = replacement;
            terminals.push(changed);
        }
        for (index, terminal) in terminals.into_iter().enumerate() {
            let provider = adapter(
                FixtureTransport::new([Ok(response(
                    [
                        answer.clone(),
                        reasoning.clone(),
                        tool.clone(),
                        completed(Some(terminal)),
                    ]
                    .map(frame),
                    true,
                ))]),
                endpoint,
                "lineage",
                "live",
            );
            let outcome = run(&provider, input.clone(), "conflicting-terminal").await;
            assert_eq!(outcome.status, InferenceStatus::Interrupted, "{index}");
            assert_eq!(
                outcome.failure.unwrap().code,
                "terminal_output_changed",
                "{index}"
            );
            assert_eq!(outcome.messages[0].phase, Some(MessagePhase::Progress));
            assert_eq!(
                outcome.messages[0].content,
                [Content::Text("Streamed.".into())]
            );
            assert!(
                outcome
                    .messages
                    .iter()
                    .flat_map(|message| &message.content)
                    .all(|content| !matches!(
                        content,
                        Content::ToolCall(_) | Content::ProviderState(_)
                    ))
            );
        }
    }
}

#[tokio::test]
async fn subscription_cannot_release_a_repeated_function_in_an_abbreviated_snapshot() {
    let tool = call(0, "fc_1", "{}");
    let mut text = answer("msg_1", "Streamed.");
    text["output_index"] = json!(1);
    let terminal = completed(Some(json!([tool["item"]])));
    let provider = adapter(
        FixtureTransport::new([Ok(response([tool, text, terminal].map(frame), true))]),
        ResponsesEndpoint::RestrictedImages,
        "lineage",
        "live",
    );
    let mut input = tool_request();
    input.max_output_tokens = None;
    let outcome = run(&provider, input, "abbreviated-tool").await;
    assert_eq!(outcome.status, InferenceStatus::Interrupted);
    assert_eq!(outcome.failure.unwrap().code, "terminal_output_changed");
    assert_eq!(outcome.messages.len(), 1);
    assert_eq!(
        outcome.messages[0].content,
        [Content::Text("Streamed.".into())]
    );
}

#[tokio::test]
async fn terminal_only_evidence_is_published_only_after_the_entire_output_agrees() {
    use agent_kit_core::inference::RequestOptions;

    let mut answer = answer("msg_1", "Streamed.");
    answer["output_index"] = json!(2);
    answer["item"].as_object_mut().unwrap().remove("phase");
    let tool = call(3, "fc_1", "{}");
    let mut cited = answer["item"].clone();
    cited["content"][0]["annotations"] = json!([{
        "type":"url_citation","url":"https://example.org/","start_index":0,"end_index":8
    }]);
    for expected in ["terminal_output_changed", "unoffered_tool_call"] {
        let mut streamed = tool.clone();
        let mut terminal = tool["item"].clone();
        if expected == "unoffered_tool_call" {
            streamed["item"]["name"] = json!("unoffered");
            terminal = streamed["item"].clone();
        } else {
            terminal["arguments"] = json!(r#"{"value":"changed"}"#);
        }
        let terminal = completed(Some(json!([
            {"type":"web_search_call","id":"ws_1","status":"completed"},
            {"type":"message","id":"msg_unverified","role":"assistant","status":"completed",
             "content":[{"type":"output_text","text":"Rejected terminal text."}]},
            cited,
            terminal
        ])));
        let provider = adapter(
            FixtureTransport::new([Ok(response(
                [answer.clone(), streamed, terminal].map(frame),
                true,
            ))]),
            ResponsesEndpoint::RestrictedImages,
            "lineage",
            "live",
        );
        let mut input = tool_request();
        input.max_output_tokens = None;
        input.extension = RequestOptions {
            web_search: true,
            ..Default::default()
        }
        .extension()
        .unwrap();
        let mut stream = provider
            .start(provider.prepare(input).unwrap(), control("late-conflict"))
            .unwrap();
        while let Some(update) = stream.next().await {
            assert!(!matches!(update, InferenceUpdate::ProviderEvidence { .. }));
            if let InferenceUpdate::TextDelta { text, .. } = update {
                assert_eq!(text, "Streamed.");
            }
        }
        let outcome = stream.finish().await;
        assert_eq!(outcome.status, InferenceStatus::Interrupted);
        assert_eq!(outcome.failure.unwrap().code, expected);
        assert_eq!(outcome.messages.len(), 1);
        assert_eq!(outcome.messages[0].phase, Some(MessagePhase::Progress));
        assert_eq!(
            outcome.messages[0].content,
            [Content::Text("Streamed.".into())]
        );
    }
}

#[tokio::test]
async fn malformed_arguments_complete_and_replay_as_the_model_wrote_them() {
    let transport = FixtureTransport::new([
        Ok(response(
            [call(0, "fc_1", r#"{"value":"#), completed(None)]
                .into_iter()
                .map(frame),
            true,
        )),
        Ok(response(
            [answer("msg_1", "Retried."), completed(None)]
                .into_iter()
                .map(frame),
            true,
        )),
    ]);
    let provider = adapter(transport.clone(), ResponsesEndpoint::Api, "lineage", "live");
    let mut request = tool_request();
    let outcome = run(&provider, request.clone(), "malformed").await;
    assert_eq!(outcome.status, InferenceStatus::Completed);
    assert!(outcome.failure.is_none());
    let malformed = first_call(&outcome).clone();
    assert_eq!(
        malformed.arguments,
        ToolArguments::Malformed(r#"{"value":"#.into())
    );
    request.messages.extend(outcome.messages);
    request.messages.push(message(
        "result",
        Role::Tool,
        vec![Content::ToolResult(ToolResult {
            call: malformed.id,
            status: OutcomeStatus::Failed,
            content: vec![ResultContent::Text("tool_arguments_malformed".into())],
            structured: None,
            truncated: false,
        })],
    ));
    let retried = run(&provider, request, "retried").await;
    assert_eq!(retried.status, InferenceStatus::Completed);
    let input = body(&transport, 1)["input"].clone();
    let replayed = input
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "function_call")
        .unwrap();
    assert_eq!(replayed["arguments"], r#"{"value":"#);
    assert!(
        input
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["type"] == "function_call_output" && item["call_id"] == "call_remote")
    );
}

#[tokio::test]
async fn cancelled_stream_releases_partial_text_without_exposing_completed_tool_or_state() {
    let transport = FixtureTransport::new([Ok(response(
        [call(0, "fc_1", "{}"), text_delta("Visible prefix")]
            .into_iter()
            .map(frame),
        true,
    ))]);
    let provider = adapter(transport, ResponsesEndpoint::Api, "lineage", "live");
    let control = control("cancelled");
    let cancel = control.cancellation.clone();
    let mut stream = provider
        .start(provider.prepare(tool_request()).unwrap(), control)
        .unwrap();
    assert!(matches!(
        stream.next().await,
        Some(InferenceUpdate::TextDelta { text, .. }) if text == "Visible prefix"
    ));
    cancel.cancel();
    let outcome = stream.finish().await;
    assert_eq!(outcome.status, InferenceStatus::Interrupted);
    assert_eq!(
        outcome.messages[0].content,
        [Content::Text("Visible prefix".into())]
    );
    assert_eq!(outcome.messages.len(), 1);
    assert_eq!(outcome.receipt.unwrap().bytes(), b"request_123");
}

#[tokio::test]
async fn bounded_arguments_and_unoffered_tools_never_enter_the_outcome() {
    let transport = FixtureTransport::new([
        Ok(response(
            [
                call(0, "fc_1", r#"{"value":"over-limit"}"#),
                completed(None),
            ]
            .into_iter()
            .map(frame),
            true,
        )),
        Ok(response(
            [call(0, "fc_1", "{}"), completed(None)]
                .into_iter()
                .map(frame),
            true,
        )),
    ]);
    let provider = make_adapter(
        transport,
        ResponsesEndpoint::Api,
        "lineage",
        "live",
        "wire-model",
        StreamLimits {
            max_tool_argument_bytes: 8,
            ..limits()
        },
    );
    let limited = run(&provider, tool_request(), "oversized").await;
    assert_eq!(limited.status, InferenceStatus::Limited);
    assert_eq!(limited.failure.unwrap().code, "tool_argument_limit");
    assert!(limited.messages.is_empty());
    let unoffered = run(&provider, request(), "unoffered").await;
    assert_eq!(unoffered.status, InferenceStatus::Interrupted);
    assert_eq!(unoffered.failure.unwrap().code, "unoffered_tool_call");
    assert!(unoffered.messages.is_empty());
}

#[tokio::test]
async fn api_counts_the_same_prepared_input_used_for_generation() {
    let prior = [
        item(
            0,
            json!({
                "type": "reasoning",
                "id": "rs_seed",
                "encrypted_content": "retained-ciphertext",
                "summary": []
            }),
        ),
        call(1, "fc_seed", r#"{"value":"echo"}"#),
        completed(None),
    ];
    let measured = br#"{"object":"response.input_tokens","input_tokens":143}"#;
    let transport = FixtureTransport::new([
        Ok(response(prior.into_iter().map(frame), false)),
        Ok(response(measured.chunks(3).map(<[u8]>::to_vec), false)),
        Ok(response(
            [answer("msg_2", "Echo."), completed(None)]
                .into_iter()
                .map(frame),
            false,
        )),
    ]);
    let provider = adapter(transport.clone(), ResponsesEndpoint::Api, "replay", "live");
    let mut input = tool_request();
    input.messages.insert(
        0,
        message(
            "rules",
            Role::System,
            vec![Content::Text("Preserve the tool exchange.".into())],
        ),
    );
    let earlier = run(&provider, input.clone(), "earlier").await;
    assert_eq!(earlier.status, InferenceStatus::Completed);
    let call_id = first_call(&earlier).id.clone();
    input.messages.extend(earlier.messages);
    input.messages.push(message(
        "result",
        Role::Tool,
        vec![Content::ToolResult(ToolResult {
            call: call_id,
            status: OutcomeStatus::Succeeded,
            content: vec![ResultContent::Text("echo".into())],
            structured: None,
            truncated: false,
        })],
    ));

    let prepared = provider.prepare(input).unwrap();
    let mut lifetime = control("next");
    lifetime.deadline = Some(std::time::Instant::now() + Duration::from_secs(10));
    assert_eq!(
        provider
            .measure_input_async(&prepared, lifetime.request_control())
            .await
            .unwrap(),
        InputMeasurement {
            tokens: 143,
            kind: MeasurementKind::Exact
        },
    );
    let deadline = lifetime.deadline;
    assert_eq!(
        provider
            .start(prepared, lifetime)
            .unwrap()
            .finish()
            .await
            .status,
        InferenceStatus::Completed,
    );

    let sent = transport.requests.lock().unwrap();
    assert_eq!(
        sent[1].0.operation,
        TransportOperation::OpenAiResponsesInputTokens
    );
    assert_eq!(sent[2].0.operation, TransportOperation::OpenAiResponses);
    assert_eq!(sent[1].0.binding, sent[2].0.binding);
    assert_eq!(sent[1].1.deadline, deadline);
    assert_eq!(sent[2].1.deadline, deadline);
    assert!(sent[1].0.max_response_bytes <= 4096);
    let count: Value = serde_json::from_slice(&sent[1].0.body).unwrap();
    let mut generation: Value = serde_json::from_slice(&sent[2].0.body).unwrap();
    let generation = generation.as_object_mut().unwrap();
    for field in ["stream", "store", "include", "max_output_tokens"] {
        assert!(generation.remove(field).is_some());
    }
    assert_eq!(count.as_object().unwrap(), generation);
    assert_eq!(count["model"], "wire-model");
    assert_eq!(count["instructions"], "Preserve the tool exchange.");
    assert_eq!(count["tools"][0]["name"], "echo");
    assert_eq!(count["reasoning"]["effort"], "xhigh");
    assert_eq!(
        count["input"][1]["encrypted_content"],
        "retained-ciphertext"
    );
    assert_eq!(count["input"][2]["call_id"], "call_remote");
    assert_eq!(count["input"][3]["call_id"], "call_remote");
}

#[tokio::test]
async fn user_and_tool_images_share_the_same_resolved_count_and_generation_input() {
    let measured = br#"{"object":"response.input_tokens","input_tokens":7}"#;
    let transport = FixtureTransport::new([
        Ok(response(
            [call(0, "fc_image", r#"{"value":"image"}"#), completed(None)]
                .into_iter()
                .map(frame),
            false,
        )),
        Ok(response([measured.to_vec()], false)),
        Ok(response(
            [answer("msg_image", "A fixture."), completed(None)]
                .into_iter()
                .map(frame),
            false,
        )),
    ]);
    let text = adapter(transport.clone(), ResponsesEndpoint::Api, "replay", "live");
    let mut input = tool_request();
    let media = MediaRef {
        id: ArtifactId::new("fixture").unwrap(),
        media_type: "image/png".into(),
        locator: "opaque-reference".into(),
        access_scope: BindingId::new("local").unwrap(),
        retention: Retention::Retained,
    };
    input.messages[0]
        .content
        .push(Content::Media(media.clone()));
    assert_eq!(
        text.prepare(input.clone()).unwrap_err().code,
        "unsupported_input_modality"
    );
    input.messages[0].content.pop();
    let earlier = run(&text, input.clone(), "image-call").await;
    let call_id = first_call(&earlier).id.clone();
    input.messages.extend(earlier.messages);
    let view = MediaRef {
        id: ArtifactId::new("view").unwrap(),
        locator: "retained-view".into(),
        ..media.clone()
    };
    let output = |reference| {
        message(
            "view-result",
            Role::Tool,
            vec![Content::ToolResult(ToolResult {
                call: call_id.clone(),
                status: OutcomeStatus::Succeeded,
                content: vec![
                    ResultContent::Text("Observed pixels".into()),
                    ResultContent::Media(reference),
                    ResultContent::Text("End of view".into()),
                ],
                structured: Some(json!({"width": 1, "height": 1})),
                truncated: false,
            })],
        )
    };
    // A text-only model refuses tool-returned images like any image input.
    let mut unsupported = input.clone();
    unsupported.messages.push(output(view.clone()));
    assert_eq!(
        text.prepare(unsupported).unwrap_err().code,
        "unsupported_input_modality"
    );

    let mut capabilities = text.capabilities(&input.model).unwrap();
    capabilities.input_modalities.insert(Modality::Image);
    let calls = Arc::new(AtomicUsize::new(0));
    let oversized = Arc::new(AtomicBool::new(false));
    let provider = Responses::with_image_resolver(
        ProviderBinding {
            provider: ProviderId::new("responses").unwrap(),
            authority: AuthorityBinding {
                principal: PrincipalId::new("principal").unwrap(),
                binding: BindingId::new("live").unwrap(),
                scope: ScopeId::new("chat").unwrap(),
            },
        },
        BindingId::new("replay").unwrap(),
        ResponsesEndpoint::Api,
        [(
            input.model.clone(),
            ResponsesProfile {
                capabilities,
                wire_model: ModelId::new("wire-model").unwrap(),
                reasoning_effort: Some(ResponsesReasoningEffort::XHigh),
            },
        )]
        .into(),
        transport.clone(),
        limits(),
        Some(Arc::new({
            let calls = calls.clone();
            let oversized = oversized.clone();
            let view = view.clone();
            let media = media.clone();
            move |reference, maximum| {
                calls.fetch_add(1, Ordering::SeqCst);
                let budget = limits().max_request_bytes / 4 * 3;
                if reference == &media {
                    assert_eq!(maximum, budget);
                    Ok(b"bytes".to_vec())
                } else {
                    assert_eq!(reference, &view);
                    assert_eq!(maximum, budget - b"bytes".len());
                    if oversized.load(Ordering::SeqCst) {
                        return Ok(vec![0; maximum + 1]);
                    }
                    Ok(b"pixels".to_vec())
                }
            }
        })),
    )
    .unwrap();
    input.messages[0].content.push(Content::Media(media));
    let mut unsupported = input.clone();
    unsupported.messages.push(output(MediaRef {
        media_type: "image/jpeg".into(),
        ..view.clone()
    }));
    assert_eq!(
        provider.prepare(unsupported).unwrap_err().code,
        "unsupported_tool_media"
    );
    input.messages.push(output(view));
    let prepared = provider.prepare(input).unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    let recorded = serde_json::to_string(&prepared).unwrap();
    assert!(recorded.contains("opaque-reference"));
    assert!(recorded.contains("retained-view"));
    assert!(!recorded.contains("Ynl0ZXM="));
    assert!(!recorded.contains("cGl4ZWxz"));
    assert_eq!(
        provider
            .measure_input_async(&prepared, control("image").request_control())
            .await
            .unwrap()
            .tokens,
        7
    );
    assert_eq!(
        provider
            .start(prepared.clone(), control("image"))
            .unwrap()
            .finish()
            .await
            .status,
        InferenceStatus::Completed
    );
    assert_eq!(calls.load(Ordering::SeqCst), 4);
    let count: Value = {
        let sent = transport.requests.lock().unwrap();
        assert_eq!(
            sent[1].0.operation,
            TransportOperation::OpenAiResponsesInputTokens
        );
        serde_json::from_slice(&sent[1].0.body).unwrap()
    };
    let generation = body(&transport, 2);
    assert_eq!(count["input"], generation["input"]);
    assert_eq!(
        count["input"][0]["content"][1],
        json!({
            "type": "input_image", "image_url": "data:image/png;base64,Ynl0ZXM=", "detail": "auto"
        })
    );
    let result = &count["input"][2];
    assert_eq!(result["type"], "function_call_output");
    assert_eq!(result["call_id"], "call_remote");
    assert_eq!(
        serde_json::from_str::<Value>(result["output"][0]["text"].as_str().unwrap()).unwrap(),
        json!({"status": "succeeded", "structured": {"width": 1, "height": 1}, "truncated": false})
    );
    assert_eq!(
        result["output"].as_array().unwrap()[1..],
        [
            json!({"type": "input_text", "text": "Observed pixels"}),
            json!({"type": "input_image", "image_url": "data:image/png;base64,cGl4ZWxz", "detail": "auto"}),
            json!({"type": "input_text", "text": "End of view"})
        ]
    );
    assert!(!generation.to_string().contains("retained-view"));

    oversized.store(true, Ordering::SeqCst);
    assert_eq!(
        provider
            .measure_input_async(&prepared, control("image").request_control())
            .await
            .unwrap_err()
            .code,
        "request_byte_limit"
    );
    assert_eq!(
        provider
            .start(prepared, control("image"))
            .err()
            .unwrap()
            .code,
        "request_byte_limit"
    );
    assert_eq!(transport.requests.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn count_requires_the_api_profile_and_the_original_binding() {
    let transport = FixtureTransport::new([]);
    let subscription = adapter(
        transport.clone(),
        ResponsesEndpoint::Restricted,
        "replay",
        "live",
    );
    let mut input = request();
    input.max_output_tokens = None;
    let prepared = subscription.prepare(input).unwrap();
    let lifetime = control("fixture").request_control();
    let failure = subscription
        .measure_input_async(&prepared, lifetime.clone())
        .await
        .unwrap_err();
    assert_eq!(failure.kind, FailureKind::Configuration);
    assert_eq!(failure.code, "input_measurement_unavailable");

    let api = adapter(transport.clone(), ResponsesEndpoint::Api, "replay", "live");
    assert_eq!(
        api.measure_input_async(&prepared, lifetime.clone())
            .await
            .unwrap_err()
            .code,
        "prepared_provider_binding_changed",
    );
    let prepared = api.prepare(request()).unwrap();
    lifetime.cancellation.cancel();
    assert_eq!(
        api.measure_input_async(&prepared, lifetime)
            .await
            .unwrap_err()
            .kind,
        FailureKind::Cancelled,
    );
    assert!(transport.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn count_preserves_typed_http_failures_and_rejects_invalid_counts() {
    for (status, body, kind, code) in [
        (
            401,
            r#"{"error":{"code":"authentication_error"}}"#,
            FailureKind::Authentication,
            "authentication_required",
        ),
        (
            429,
            r#"{"error":{"code":"rate_limit_error"}}"#,
            FailureKind::RateLimit,
            "rate_limit",
        ),
        (
            429,
            r#"{"error":{"code":"insufficient_quota"}}"#,
            FailureKind::Quota,
            "quota_exhausted",
        ),
        (
            200,
            r#"{"object":"response.input_tokens","input_tokens":-1}"#,
            FailureKind::Protocol,
            "input_measurement_invalid",
        ),
        (
            200,
            r#"{"object":"other","input_tokens":4}"#,
            FailureKind::Protocol,
            "input_measurement_invalid",
        ),
    ] {
        let mut reply = response([body.as_bytes().to_vec()], false);
        reply.status = status;
        reply.retry_after_ms = Some(750);
        let transport = FixtureTransport::new([Ok(reply)]);
        let provider = adapter(transport, ResponsesEndpoint::Api, "replay", "live");
        let failure = provider
            .measure_input_async(
                &provider.prepare(request()).unwrap(),
                control("fixture").request_control(),
            )
            .await
            .unwrap_err();
        assert_eq!(failure.kind, kind);
        assert_eq!(failure.code, code);
        assert_eq!(failure.retry_after_ms, (status != 200).then_some(750));
    }

    let transport = FixtureTransport::new([Ok(response([vec![b' '; 4097]], false))]);
    let provider = adapter(transport, ResponsesEndpoint::Api, "replay", "live");
    let failure = provider
        .measure_input_async(
            &provider.prepare(request()).unwrap(),
            control("fixture").request_control(),
        )
        .await
        .unwrap_err();
    assert_eq!(failure.kind, FailureKind::Protocol);
    assert_eq!(failure.code, "input_measurement_invalid");
}

#[tokio::test]
async fn hosted_search_and_local_function_share_one_bound_subscription_request() {
    use agent_kit_core::inference::{RequestOptions, ResponseSpeed};
    use agent_kit_core::messages::{ProviderEvidence, SearchAction, SearchStatus};

    let search = json!({"type":"web_search_call","id":"ws_1","status":"completed"});
    let action = json!({"type":"search","query":"rust release"});
    let citation = json!({"type":"url_citation","url":"https://example.org/release","title":"Release notes","start_index":1,"end_index":5});
    let cited_answer = json!({"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[
        {"type":"output_text","text":"🌈Rust release", "annotations":[citation.clone(),{"type":"url_citation","url":"javascript:alert(1)","title":"Bad","start_index":0,"end_index":1}]}
    ]});
    let events = [
        json!({"type":"response.output_item.added","item":{"type":"web_search_call","id":"ws_1","status":"in_progress","action":action}}),
        json!({"type":"response.web_search_call.searching","item_id":"ws_1"}),
        json!({"type":"response.web_search_call.completed","item_id":"ws_1"}),
        item(0, search.clone()),
        text_delta("🌈Rust release"),
        json!({"type":"response.output_text.annotation.added","item_id":"msg_1","annotation":citation}),
        json!({"type":"response.output_text.annotation.added","item_id":"msg_1","content_index":0,"annotation_index":0,"annotation":citation}),
        item(1, cited_answer.clone()),
        call(2, "fc_1", r#"{"value":"echo"}"#),
        completed(Some(
            json!([search,cited_answer,{"type":"function_call","id":"fc_1"}]),
        )),
    ];
    let transport = FixtureTransport::new([
        Ok(response(events.into_iter().map(frame), true)),
        Ok(response(
            [
                frame(text_delta("OK")),
                frame(answer("msg_1", "OK")),
                frame(completed(None)),
            ],
            true,
        )),
    ]);
    let provider = adapter(
        transport.clone(),
        ResponsesEndpoint::RestrictedImages,
        "lineage",
        "live",
    );
    let mut input = tool_request();
    input.max_output_tokens = None;
    input.extension = RequestOptions {
        speed: ResponseSpeed::Ultrafast,
        web_search: true,
        ..Default::default()
    }
    .extension()
    .unwrap();
    let mut stream = provider
        .start(
            provider.prepare(input.clone()).unwrap(),
            control("hosted-search"),
        )
        .unwrap();
    let mut statuses = Vec::new();
    let mut citations = Vec::new();
    while let Some(update) = stream.next().await {
        if let InferenceUpdate::ProviderEvidence { evidence, .. } = update {
            match evidence {
                ProviderEvidence::WebSearch { status, action } => statuses.push((status, action)),
                ProviderEvidence::UrlCitation(citation) => citations.push(citation),
            }
        }
    }
    let outcome = stream.finish().await;
    assert_eq!(outcome.status, InferenceStatus::Completed);
    let observed = Some(SearchAction::Search {
        query: Some("rust release".into()),
        queries: vec![],
    });
    assert_eq!(
        statuses,
        [
            (SearchStatus::InProgress, observed.clone()),
            (SearchStatus::Completed, observed)
        ]
    );
    assert_eq!(citations.len(), 1);
    assert_eq!((citations[0].start_index, citations[0].end_index), (1, 5));
    assert_eq!(outcome.messages[0].content.len(), 2); // One observation and its private replay state.
    assert_eq!(outcome.messages[1].content.len(), 3); // Text, one source, replay state.
    assert_eq!(body(&transport, 0)["service_tier"], "ultrafast");
    assert_eq!(
        body(&transport, 0)["tools"][1],
        json!({"type":"web_search","external_web_access":true})
    );
    assert_eq!(body(&transport, 0)["tools"][0]["type"], "function");
    let local = first_call(&outcome).clone();
    input.messages.extend(
        serde_json::from_value::<Vec<Message>>(serde_json::to_value(outcome.messages).unwrap())
            .unwrap(),
    );
    input.messages.push(message(
        "result",
        Role::Tool,
        vec![Content::ToolResult(ToolResult {
            call: local.id,
            status: OutcomeStatus::Succeeded,
            content: vec![ResultContent::Text("echo".into())],
            structured: None,
            truncated: false,
        })],
    ));
    input.extension = None;
    let next = run(&provider, input, "next-turn").await;
    assert_eq!(next.status, InferenceStatus::Completed);
    let wire = body(&transport, 1);
    assert!(wire.get("service_tier").is_none());
    assert_eq!(wire["tools"].as_array().unwrap().len(), 1);
    let history = wire["input"].as_array().unwrap();
    let replayed_search = history.iter().find(|item| item["id"] == "ws_1").unwrap();
    assert_eq!(replayed_search["action"], action);
    let replayed_answer = history.iter().find(|item| item["id"] == "msg_1").unwrap();
    assert_eq!(
        replayed_answer["content"][0]["annotations"],
        json!([citation])
    );
    assert_eq!(
        history
            .iter()
            .filter(|item| item["type"] == "web_search_call")
            .count(),
        1
    );
    assert_eq!(
        history
            .iter()
            .filter(|item| item["type"] == "function_call_output")
            .count(),
        1
    );
}

#[tokio::test]
async fn hosted_search_evidence_survives_interruption_without_dispatching_a_function() {
    use agent_kit_core::inference::{RequestOptions, ResponseSpeed};
    use agent_kit_core::messages::{ProviderEvidence, SearchStatus};
    let events = [
        json!({"type":"response.web_search_call.in_progress","item_id":"ws_1"}),
        json!({"type":"response.web_search_call.completed","item_id":"ws_1"}),
    ];
    let transport = FixtureTransport::new([Ok(response(events.into_iter().map(frame), false))]);
    let provider = adapter(
        transport.clone(),
        ResponsesEndpoint::Restricted,
        "lineage",
        "live",
    );
    let mut input = request();
    input.max_output_tokens = None;
    input.extension = RequestOptions {
        speed: ResponseSpeed::Fast,
        web_search: true,
        ..Default::default()
    }
    .extension()
    .unwrap();
    let outcome = run(&provider, input.clone(), "interrupted-search").await;
    assert_eq!(outcome.status, InferenceStatus::Interrupted);
    assert!(matches!(
        outcome.messages[0].content.as_slice(),
        [Content::ProviderEvidence(ProviderEvidence::WebSearch {
            status: SearchStatus::Completed,
            ..
        })]
    ));
    assert_eq!(body(&transport, 0)["service_tier"], "priority");
    assert_eq!(transport.requests.lock().unwrap().len(), 1);
    assert_eq!(
        adapter(transport, ResponsesEndpoint::Api, "api", "live")
            .prepare(input)
            .unwrap_err()
            .code,
        "unsupported_request_extension"
    );
}

#[tokio::test]
async fn terminal_only_search_reports_the_provider_action_and_sources_on_the_correct_text_part() {
    use agent_kit_core::inference::RequestOptions;
    use agent_kit_core::messages::{ProviderEvidence, SearchAction, SearchStatus};
    let output = json!([
        {"type":"web_search_call","id":"ws_full","status":"completed","action":{"type":"open_page","url":"https://example.org/"}},
        {"type":"message","id":"msg_1","role":"assistant","content":[
            {"type":"output_text","text":"😀 ", "annotations":null},
            {"type":"output_text","text":"Release notes","annotations":[
                {"type":"url_citation","url":"https://example.org/","start_index":0,"end_index":7},
                {"type":"url_citation","url":"https://user:password@example.org/","start_index":0,"end_index":7},
                {"type":"url_citation","url":"https://example.org/missing","start_index":10,"end_index":70}
            ]}
        ]}
    ]);
    let transport = FixtureTransport::new([Ok(response([frame(completed(Some(output)))], false))]);
    let provider = adapter(
        transport,
        ResponsesEndpoint::RestrictedImages,
        "lineage",
        "live",
    );
    let mut input = request();
    input.max_output_tokens = None;
    input.extension = RequestOptions {
        web_search: true,
        ..Default::default()
    }
    .extension()
    .unwrap();
    let outcome = run(&provider, input, "terminal-only").await;
    assert_eq!(outcome.status, InferenceStatus::Completed);
    assert!(
        matches!(&outcome.messages[0].content[0],Content::ProviderEvidence(ProviderEvidence::WebSearch{status:SearchStatus::Completed,action:Some(SearchAction::OpenPage{url:Some(url)})}) if url == "https://example.org/")
    );
    let links: Vec<_> = outcome.messages[1]
        .content
        .iter()
        .filter_map(|part| match part {
            Content::ProviderEvidence(ProviderEvidence::UrlCitation(citation)) => Some(citation),
            _ => None,
        })
        .collect();
    assert_eq!(links.len(), 1);
    assert_eq!((links[0].start_index, links[0].end_index), (2, 9));
}

#[tokio::test]
async fn unsuccessful_terminal_search_retains_only_visible_evidence() {
    use agent_kit_core::inference::RequestOptions;
    use agent_kit_core::messages::{ProviderEvidence, SearchStatus};

    for (event, status) in [
        ("response.failed", InferenceStatus::Failed),
        ("response.incomplete", InferenceStatus::Limited),
    ] {
        let mut terminal = json!({"type":event,"response":{"id":"r","output":[
            {"type":"web_search_call","id":"ws","status":"completed"},
            {"type":"message","id":"msg_1","role":"assistant","content":[
                {"type":"output_text","text":"Rust","annotations":[
                    {"type":"url_citation","url":"https://example.org/","start_index":0,"end_index":4}
                ]}
            ]},
            {"type":"function_call","id":"fc_1"}
        ]}});
        if event == "response.incomplete" {
            terminal["response"]["incomplete_details"] = json!({"reason":"max_output_tokens"});
        } else {
            terminal["response"]["error"] = json!({"code":"server_error"});
        }
        let transport = FixtureTransport::new([Ok(response(
            [call(2, "fc_1", "{}"), terminal].into_iter().map(frame),
            true,
        ))]);
        let provider = adapter(
            transport.clone(),
            ResponsesEndpoint::Restricted,
            "lineage",
            "live",
        );
        let mut input = tool_request();
        input.max_output_tokens = None;
        input.extension = RequestOptions {
            web_search: true,
            ..Default::default()
        }
        .extension()
        .unwrap();
        let outcome = run(&provider, input, "unsuccessful-search").await;
        assert_eq!(outcome.status, status);
        assert_eq!(outcome.messages.len(), 2);
        assert!(matches!(
            outcome.messages[0].content.as_slice(),
            [Content::ProviderEvidence(ProviderEvidence::WebSearch {
                status: SearchStatus::Completed,
                ..
            })]
        ));
        assert!(matches!(outcome.messages[1].content.as_slice(), [
            Content::Text(text), Content::ProviderEvidence(ProviderEvidence::UrlCitation(c))
        ] if text == "Rust" && c.url == "https://example.org/"));
        assert_eq!(transport.requests.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn conflicting_partial_output_keeps_the_declared_failure() {
    use agent_kit_core::inference::RequestOptions;

    for (event, detail, status, code, retry_after_ms) in [
        (
            "response.failed",
            json!({"error":{"code":"server_is_overloaded","headers":{"Retry-After":"2"}}}),
            InferenceStatus::Failed,
            "provider_overloaded",
            Some(2000),
        ),
        (
            "response.incomplete",
            json!({"incomplete_details":{"reason":"max_output_tokens"}}),
            InferenceStatus::Limited,
            "output_limit",
            None,
        ),
    ] {
        let mut terminal = detail;
        terminal["id"] = json!("failed-attempt");
        terminal["output"] = json!([
            {"type":"message","id":"msg_1","role":"assistant","content":[
                {"type":"output_text","text":"Unverified terminal evidence."}
            ]},
            {"type":"function_call","id":"fc_1","status":"incomplete"}
        ]);
        let transport = FixtureTransport::new([Ok(response(
            [
                call(1, "fc_1", "{}"),
                json!({"type":event,"response":terminal}),
            ]
            .map(frame),
            true,
        ))]);
        let provider = adapter(transport, ResponsesEndpoint::Restricted, "lineage", "live");
        let mut input = tool_request();
        input.max_output_tokens = None;
        input.extension = RequestOptions {
            web_search: true,
            ..Default::default()
        }
        .extension()
        .unwrap();
        let outcome = run(&provider, input, "partial-conflict").await;
        assert_eq!(outcome.status, status);
        assert!(outcome.messages.is_empty());
        let failure = outcome.failure.unwrap();
        assert_eq!(failure.code, code);
        assert_eq!(failure.retry_after_ms, retry_after_ms);
        assert_eq!(failure.source, Some(InferenceFailureSource::StreamError));
    }
}

#[tokio::test]
async fn unoffered_hosted_activity_is_a_protocol_failure_without_a_local_dispatch() {
    let transport = FixtureTransport::new([Ok(response(
        [frame(
            json!({"type":"response.web_search_call.completed","item_id":"ws_unknown"}),
        )],
        false,
    ))]);
    let provider = adapter(
        transport.clone(),
        ResponsesEndpoint::Restricted,
        "lineage",
        "live",
    );
    let mut input = request();
    input.max_output_tokens = None;
    let outcome = run(&provider, input, "unoffered").await;
    assert_eq!(outcome.status, InferenceStatus::Interrupted);
    assert_eq!(outcome.failure.unwrap().code, "unoffered_hosted_search");
    assert!(outcome.messages.is_empty());
    assert!(body(&transport, 0).get("tools").is_none());
}
