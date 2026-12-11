//! GRIDA-SEC-004 — hosted generation is bound to one chat and captured funding.

use super::*;

pub(in crate::host) const VIDEO_TOOL: &str = "generate_video";
pub(in crate::host) const ROUTES_TOOL: &str = "list_media_routes";
const MAX_MODEL_BYTES: usize = 256;
const MAX_RESOLUTION_BYTES: usize = 32;
const ROUTE_RESULT_BYTES: usize = 32 * 1024;
const PAUSE_MARGIN: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(super) enum MediaCapability {
    #[serde(rename = "image.generate")]
    Image,
    #[serde(rename = "video.generate")]
    Video,
}

impl MediaCapability {
    pub(super) fn extension(self, media_type: &str) -> Option<&'static str> {
        match self {
            Self::Image => image_extension(media_type),
            Self::Video => (media_type == "video/mp4").then_some("mp4"),
        }
    }

    pub(super) fn unavailable(self) -> &'static str {
        match self {
            Self::Image => "desktop_image_generation_unavailable",
            Self::Video => "desktop_video_generation_unavailable",
        }
    }

    pub(super) fn noun(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Video => "video",
        }
    }

    pub(super) fn article(self) -> &'static str {
        match self {
            Self::Image => "an",
            Self::Video => "a",
        }
    }
}

pub(super) fn model_property() -> Value {
    json!({"type":"string", "minLength":1, "maxLength":MAX_MODEL_BYTES,
        "description":"A requested model name or exact route selector from list_media_routes. Leave out to use the Desktop default."})
}

pub(super) fn valid_model(value: &str) -> bool {
    valid_label(value, MAX_MODEL_BYTES)
}

fn valid_label(value: &str, maximum: usize) -> bool {
    !value.trim().is_empty() && value.len() <= maximum && !value.chars().any(char::is_control)
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonRpcRequest)]
#[request(method = "_co.grida/media/generate-video", response = Reply)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GenerateVideo {
    session_id: SessionId,
    image_binding: BindingId,
    call_id: OperationId,
    #[serde(flatten)]
    arguments: VideoArguments,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct VideoArguments {
    prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolution: Option<String>,
}

impl VideoArguments {
    fn parse(arguments: &Value) -> Result<Self> {
        let invalid = || {
            problem(
                ErrorKind::InvalidInput,
                "invalid_video_generation_arguments",
            )
        };
        let parsed: Self = serde_json::from_value(arguments.clone()).map_err(|_| invalid())?;
        if !valid_prompt(&parsed.prompt)
            || (arguments.get("model").is_some()
                && !parsed.model.as_deref().is_some_and(valid_model))
            || (arguments.get("duration").is_some()
                && !parsed
                    .duration
                    .is_some_and(|seconds| seconds.is_finite() && seconds > 0.0))
            || (arguments.get("resolution").is_some()
                && !parsed
                    .resolution
                    .as_deref()
                    .is_some_and(|value| valid_label(value, MAX_RESOLUTION_BYTES)))
        {
            return Err(invalid());
        }
        Ok(parsed)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonRpcRequest)]
#[request(method = "_co.grida/media/recover-generation", response = Reply)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecoverGeneration {
    session_id: SessionId,
    image_binding: BindingId,
    call_id: OperationId,
    capability: MediaCapability,
}

impl DispatchImage {
    fn hosted_client(&self) -> Option<ConnectionTo<Client>> {
        if self.hosted.is_none() || self.output_directory.is_none() {
            return None;
        }
        self.owner
            .connection
            .0
            .lock()
            .unwrap()
            .as_ref()
            .filter(|connection| connection.hosted_calls)
            .map(|connection| connection.client.clone())
    }

    pub(super) async fn hosted_reply(
        &self,
        call: &CapabilityCall,
        recovering: bool,
        response: impl Future<Output = agent_client_protocol::Result<Reply>>,
    ) -> Reply {
        let reply = tokio::select! {
            biased;
            () = call.cancellation.cancelled() => return Reply::Uncertain,
            reply = collect_reply(call.deadline, response) => reply,
        };
        let reply = if recovering && matches!(reply, Reply::Unavailable) {
            Reply::Uncertain
        } else {
            reply
        };
        // A dispatched request can outlive this execution, even if Main loses
        // its reply. Continue reconciles only that original operation.
        if matches!(reply, Reply::Pending { .. } | Reply::Uncertain)
            && let Some(hosted) = &self.hosted
        {
            let _ = crate::host::control(
                &hosted.host,
                self.session.clone(),
                hosted.turn.clone(),
                agent_kit_core::turn::ControlDirective::Pause,
            )
            .await;
        }
        reply
    }

    pub(super) async fn recover(
        &self,
        call: &CapabilityCall,
        capability: MediaCapability,
    ) -> ToolOutcome {
        let (Some(call_id), Some(client)) = (call.operation.clone(), self.hosted_client()) else {
            return ToolOutcome::uncertain();
        };
        let request = RecoverGeneration {
            session_id: self.session.clone(),
            image_binding: self.owner.binding.clone(),
            call_id,
            capability,
        };
        let reply = self
            .hosted_reply(call, true, async {
                client.send_request(request).block_task().await
            })
            .await;
        let placement = self
            .placement_turn
            .as_ref()
            .filter(|_| capability == MediaCapability::Image);
        reply.outcome_for(
            placement,
            None,
            self.output_directory.as_deref(),
            capability,
        )
    }
}

async fn collect_reply(
    deadline: Instant,
    response: impl Future<Output = agent_client_protocol::Result<Reply>>,
) -> Reply {
    // Reserve time to persist Pause before ToolHost drops this executor.
    let wait = deadline
        .saturating_duration_since(Instant::now())
        .saturating_sub(PAUSE_MARGIN);
    if wait.is_zero() {
        return Reply::Unavailable;
    }
    match tokio::time::timeout(wait, response).await {
        Ok(Ok(reply)) => reply,
        _ => Reply::Uncertain,
    }
}

pub(super) fn video_tool(
    dispatch: DispatchImage,
) -> Result<(CapabilityDefinition, Arc<dyn CapabilityExecutor>)> {
    let definition = CapabilityDefinition {
        tool: ToolDefinition {
            id: ToolId::new(VIDEO_TOOL)?,
            version: 1,
            description: "Generate one video from a text prompt using the saved Desktop media connection. Use list_media_routes when the user requests a different model. Desktop saves the video with this chat and returns a path readable by workspace commands. Do not repeat an unconfirmed generation.".into(),
            input: InputFormat::Json(json!({"type":"object", "required":["prompt"], "additionalProperties":false,
                "properties":{
                    "prompt":{"type":"string", "minLength":1, "maxLength":MAX_PROMPT_BYTES},
                    "model":model_property(),
                    "duration":{"type":"number", "exclusiveMinimum":0, "description":"Requested clip length in seconds."},
                    "resolution":{"type":"string", "minLength":1, "maxLength":MAX_RESOLUTION_BYTES}
                 }
            })),
            max_input_bytes: MAX_PROMPT_BYTES * 6 + 2048,
            max_output_bytes: CHAT_OUTPUT_RESULT_BYTES,
            recovery: RecoveryKind::Reconcile,
        },
        output_schema: generation_output_schema(false, true, false),
        effect: CapabilityEffect::Mutation,
    };
    Ok((definition, Arc::new(Video(dispatch))))
}

struct Video(DispatchImage);

impl Video {
    async fn generate(&self, call: &CapabilityCall) -> ToolOutcome {
        let capability = MediaCapability::Video;
        let (Some(call_id), Some(client)) = (call.operation.clone(), self.0.hosted_client()) else {
            return ToolOutcome::failed(capability.unavailable());
        };
        let Ok(arguments) = VideoArguments::parse(&call.arguments) else {
            return ToolOutcome::failed("invalid_video_generation_arguments");
        };
        let request = GenerateVideo {
            session_id: self.0.session.clone(),
            image_binding: self.0.owner.binding.clone(),
            call_id,
            arguments,
        };
        let reply = self
            .0
            .hosted_reply(call, false, async {
                client.send_request(request).block_task().await
            })
            .await;
        reply.outcome_for(None, None, self.0.output_directory.as_deref(), capability)
    }
}

impl CapabilityExecutor for Video {
    fn validate(&self, arguments: &Value) -> Result<()> {
        VideoArguments::parse(arguments).map(|_| ())
    }

    fn recovery_kind(&self) -> RecoveryKind {
        RecoveryKind::Reconcile
    }

    fn invoke(&self, call: CapabilityCall) -> BoxFuture<'_, CapabilityReply> {
        Box::pin(async move {
            let outcome = self.generate(&call).await;
            CapabilityReply {
                binding: call.binding,
                outcome,
            }
        })
    }

    fn recover(&self, call: CapabilityCall) -> BoxFuture<'_, CapabilityReply> {
        Box::pin(async move {
            let outcome = self.0.recover(&call, MediaCapability::Video).await;
            CapabilityReply {
                binding: call.binding,
                outcome,
            }
        })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonRpcRequest)]
#[request(method = "_co.grida/media/routes", response = MediaRoutes)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListRoutes {
    session_id: SessionId,
    image_binding: BindingId,
    #[serde(skip_serializing_if = "Option::is_none")]
    capability: Option<MediaCapability>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonRpcResponse)]
#[serde(deny_unknown_fields)]
struct MediaRoutes {
    routes: Vec<MediaRoute>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct MediaRoute {
    capability: MediaCapability,
    model: String,
    route: String,
    formats: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RouteArguments {
    capability: Option<MediaCapability>,
}

fn route_arguments(arguments: &Value) -> Result<RouteArguments> {
    serde_json::from_value(arguments.clone())
        .map_err(|_| problem(ErrorKind::InvalidInput, "invalid_media_route_arguments"))
}

pub(super) fn routes_tool(
    dispatch: DispatchImage,
) -> Result<(CapabilityDefinition, Arc<dyn CapabilityExecutor>)> {
    let definition = CapabilityDefinition {
        tool: ToolDefinition {
            id: ToolId::new(ROUTES_TOOL)?,
            version: 1,
            description: "List media models and formats available through the captured Desktop funding. Optionally filter by capability. This spends no credits.".into(),
            input: InputFormat::Json(json!({"type":"object", "additionalProperties":false,
                "properties":{"capability":{"enum":["image.generate", "video.generate"]}}
            })),
            max_input_bytes: 128,
            max_output_bytes: ROUTE_RESULT_BYTES,
            recovery: RecoveryKind::Unavailable,
        },
        output_schema: json!({"type":"object", "required":["routes"], "additionalProperties":false,
            "properties":{"routes":{"type":"array", "items":{"type":"object"}}}
        }),
        effect: CapabilityEffect::Read,
    };
    Ok((definition, Arc::new(Routes(dispatch))))
}

struct Routes(DispatchImage);

impl Routes {
    async fn list(&self, call: &CapabilityCall) -> ToolOutcome {
        let unavailable = || ToolOutcome::failed("desktop_media_routes_unavailable");
        let (Some(client), Ok(arguments)) =
            (self.0.hosted_client(), route_arguments(&call.arguments))
        else {
            return unavailable();
        };
        let request = ListRoutes {
            session_id: self.0.session.clone(),
            image_binding: self.0.owner.binding.clone(),
            capability: arguments.capability,
        };
        let reply = tokio::select! {
            biased;
            () = call.cancellation.cancelled() => return unavailable(),
            reply = client.send_request(request).block_task() => reply,
        };
        let Ok(mut reply) = reply else {
            return unavailable();
        };
        reply.routes.retain(|entry| {
            arguments
                .capability
                .is_none_or(|capability| capability == entry.capability)
                && self
                    .0
                    .owner
                    .hosted_media()
                    .is_some_and(|media| match entry.capability {
                        MediaCapability::Image => media.image != Some(false),
                        MediaCapability::Video => media.video,
                    })
                && valid_model(&entry.model)
                && valid_model(&entry.route)
                && entry.formats.len() <= 4
                && entry.formats.iter().all(|format| valid_label(format, 8))
        });
        reply.routes.truncate(48);
        ToolOutcome {
            status: OutcomeStatus::Succeeded,
            content: vec![ResultContent::Text("Available Desktop media routes".into())],
            structured: Some(json!(reply)),
            receipt: None,
            truncated: false,
        }
    }
}

impl CapabilityExecutor for Routes {
    fn validate(&self, arguments: &Value) -> Result<()> {
        route_arguments(arguments).map(|_| ())
    }

    fn invoke(&self, call: CapabilityCall) -> BoxFuture<'_, CapabilityReply> {
        Box::pin(async move {
            let outcome = self.list(&call).await;
            CapabilityReply {
                binding: call.binding,
                outcome,
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_silent_hosted_call_leaves_time_to_pause_the_turn() {
        let window = Duration::from_secs(12);
        let start = tokio::time::Instant::now();
        let reply = collect_reply(Instant::now() + window, std::future::pending()).await;
        assert!(matches!(reply, Reply::Uncertain));
        assert!(start.elapsed() < window);
        assert!(matches!(
            collect_reply(Instant::now(), async {
                panic!("a spent budget must not dispatch")
            })
            .await,
            Reply::Unavailable
        ));
    }
}
