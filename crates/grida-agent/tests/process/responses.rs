use super::*;

fn run(state: &Path, workspace: &Path, endpoint: &str, prompt: &str) -> Command {
    let mut command = executable();
    command.args(["run", "--provider", "responses"]);
    configured(&mut command, state, endpoint);
    command
        .arg("--cwd")
        .arg(workspace)
        .args(["--prompt", prompt]);
    command
}

pub(super) fn legacy_input_limit(state: &Path, tokens: u64) {
    std::fs::create_dir_all(state).unwrap();
    let path = state.join("config.toml");
    std::fs::write(
        &path,
        format!("schema_version = 1\n[context]\nmax_input_tokens = {tokens}\n"),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(state, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
}

#[tokio::test]
async fn verified_responses_admission_rejection_retries_after_the_advised_delay() {
    let directory = TempDir::new().unwrap();
    let state = directory.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::RateLimited {
                code: "rate_limit_exceeded",
                retry_after: &["1"],
            },
            Reply::Finished("Recovered reply."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let child = tokio::spawn({
        let mut command = run(
            &state,
            workspace.path(),
            &endpoint.url,
            "Retry only on rejection.",
        );
        async move { timeout(WAIT, command.output()).await.unwrap().unwrap() }
    });
    let first = endpoint.request().await;
    let first_seen = tokio::time::Instant::now();
    assert_eq!(endpoint.request().await, first);
    assert!(first_seen.elapsed() >= Duration::from_millis(950));
    let output = child.await.unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let result = records(&output.stdout);
    assert_eq!(result[1]["account"]["text"], "Recovered reply.");
    assert_eq!(result[1]["account"]["steps"], 2);
    assert_eq!(
        result[1]["account"]["inference_usage"]["unreported_attempts"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    endpoint.done().await;
}

#[tokio::test]
async fn responses_rate_limit_exhausts_the_sampling_budget() {
    let directory = TempDir::new().unwrap();
    let state = directory.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        (0..6)
            .map(|_| Reply::RateLimited {
                code: "rate_limit_exceeded",
                retry_after: &["0"],
            })
            .collect(),
        Some(TEST_CREDENTIAL),
    )
    .await;
    let output = timeout(
        WAIT,
        run(
            &state,
            workspace.path(),
            &endpoint.url,
            "Repeated rate limit.",
        )
        .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(output.status.code(), Some(1));
    let result = records(&output.stdout);
    let account = &result[1]["account"];
    assert_eq!(account["steps"], 6);
    assert_eq!(account["inference_failure"]["kind"], "rate_limit");
    assert_eq!(
        account["inference_failure"]["dispatch"],
        "rejected_before_execution"
    );
    let first = endpoint.request().await;
    for _ in 0..5 {
        assert_eq!(endpoint.request().await, first);
    }
    assert!(endpoint.requests.try_recv().is_err());
    endpoint.done().await;
}

#[tokio::test]
async fn responses_leaves_quota_or_unusable_retry_advice_for_the_client() {
    for (code, advice, kind) in [
        ("insufficient_quota", &["0"][..], "quota"),
        ("rate_limit_exceeded", &["121"][..], "rate_limit"),
        (
            "rate_limit_exceeded",
            &["Sun, 06 Nov 2094 08:49:37 GMT"][..],
            "rate_limit",
        ),
        ("rate_limit_exceeded", &[][..], "rate_limit"),
        ("rate_limit_exceeded", &["0", "60"][..], "rate_limit"),
    ] {
        let directory = TempDir::new().unwrap();
        let state = directory.path().join("state");
        let workspace = TempDir::new().unwrap();
        let mut endpoint = Endpoint::start_protocol(
            ProviderProtocol::Responses,
            vec![Reply::RateLimited {
                code,
                retry_after: advice,
            }],
            Some(TEST_CREDENTIAL),
        )
        .await;
        let output = timeout(
            WAIT,
            run(
                &state,
                workspace.path(),
                &endpoint.url,
                "Respect the provider's decision.",
            )
            .output(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(output.status.code(), Some(1));
        let result = records(&output.stdout);
        assert_eq!(result[1]["account"]["steps"], 1);
        assert_eq!(result[1]["account"]["inference_failure"]["kind"], kind);
        endpoint.request().await;
        assert!(endpoint.requests.try_recv().is_err());
        endpoint.done().await;
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn private_client_sees_the_retry_deadline_and_can_stop_before_dispatch() {
    use super::approvals::Stdio as StdioClient;
    use super::lifecycle::{prompt_request, task_basis};

    let directory = TempDir::new().unwrap();
    let state = directory.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![Reply::RateLimited {
            code: "rate_limit_exceeded",
            retry_after: &["5"],
        }],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let mut command = executable();
    command.args(["serve", "--stdio", "--provider", "responses"]);
    configured(&mut command, &state, &endpoint.url);
    let mut client = StdioClient::from_child(
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let ready = client.request("initialize", extension_initialize()).await;
    assert_eq!(ready["result"]["protocolVersion"], 1);
    let created = client
        .request(
            "session/new",
            json!({"cwd":workspace.path(),"mcpServers":[]}),
        )
        .await;
    let session = created["result"]["sessionId"].as_str().unwrap();
    let accepted = client
        .request(
            "_co.grida/session/submit",
            prompt_request(session, "wait", "Wait for the limit."),
        )
        .await;
    let turn = accepted["result"]["turnId"].as_str().unwrap();
    endpoint.request().await;
    let waiting = timeout(Duration::from_secs(3), async {
        loop {
            let response = client
                .request("_co.grida/session/snapshot", json!({"sessionId":session}))
                .await;
            assert!(response["result"].is_object(), "{response}");
            if response["result"]["retryNotBeforeMs"].is_u64() {
                break response["result"].clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("a waiting retry is observable");
    assert_eq!(waiting["current"]["turnId"], turn);
    let stopped = client
        .request(
            "_co.grida/session/stop",
            task_basis(&waiting, session, "stop-backoff"),
        )
        .await;
    assert!(stopped["result"].is_object(), "{stopped}");
    timeout(Duration::from_secs(3), async {
        loop {
            let response = client
                .request("_co.grida/session/snapshot", json!({"sessionId":session}))
                .await;
            assert!(response["result"].is_object(), "{response}");
            if response["result"]["current"].is_null() {
                assert_eq!(response["result"]["latest"]["status"], "cancelled");
                assert!(response["result"].get("retryNotBeforeMs").is_none());
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("Stop settles without waiting for the retry time");
    assert!(endpoint.requests.try_recv().is_err());
    client.close().await;
    endpoint.done().await;
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod subscription_history {
    use super::super::approvals::{Fixture, Stdio as PrivateStdio};
    use super::super::prediction::{ECONOMY_MODEL, ECONOMY_ROUTE};
    use super::*;
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use std::collections::{BTreeMap, VecDeque};

    const FIRST: &str = "openai/gpt-5.6-sol";
    const SECOND: &str = "openai/gpt-5.6-terra";
    const ENDPOINT: &str = "https://chatgpt.com/backend-api/codex";
    const LAUNCH_ROUTE: &str = "419bdebf-c5bd-4bc9-aa5b-371e578a984f";
    const ALTERNATE_ENDPOINT: &str = "http://127.0.0.1:2/v1";
    const RETAINED_FX_IMAGE: &str = "d365c5fb-5833-48e9-a081-ae6d52c9b49c";
    const FX_REFERENCE_PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGPQiFoARAwQCgAd5gSJoVLBMgAAAABJRU5ErkJggg==";
    const FX_REFERENCE_CAPABILITIES: [&str; 8] = [
        "media/generate-image",
        "media/image-route",
        "media/hosted-calls",
        "fx/command-host",
        "media/attachment-reference",
        "media/edit-image",
        "media/reference-workflow",
        "session/input-image",
    ];

    struct Exchange {
        body: Vec<u8>,
        response: VecDeque<Vec<u8>>,
        held: bool,
    }

    /// The product executable's private supervisor: all provider bytes stay
    /// on stdio and every response is synthetic.
    struct Worker {
        client: PrivateStdio,
        model: String,
        protocol: ProviderProtocol,
        endpoint: &'static str,
        alternate_route: Option<String>,
        alternate_account: Option<char>,
        catalog_connection: Option<String>,
        catalog_route: Option<Value>,
        retained_resolutions: Vec<Value>,
        prediction_route: Option<(Value, Option<Value>)>,
        // Saved named key and expected synthetic authorization for the alternate HTTP route.
        alternate_key: Option<(std::path::PathBuf, &'static str)>,
        replies: VecDeque<Reply>,
        exchanges: BTreeMap<String, Exchange>,
        requests: Vec<Value>,
        cancelled: usize,
        updates: Vec<Value>,
        image_offer: Option<&'static str>,
        retained_image_binding: Option<&'static str>,
        image_resolutions: Vec<Value>,
        image_requests: Vec<Value>,
        hosted_media: Option<MediaFixture>,
    }

    #[derive(Default)]
    struct MediaFixture {
        offer: Option<Value>,
        image_output_root: Option<std::path::PathBuf>,
        command_opens: Vec<Value>,
        starts: Vec<Value>,
        start_reply: Option<Value>,
        recoveries: Vec<Value>,
        recovery_reply: Option<Value>,
    }

    impl Worker {
        async fn open(fixture: &Fixture, model: &str, owner: char, replies: Vec<Reply>) -> Self {
            Self::open_route(fixture, model, Some(owner), replies).await
        }

        async fn open_route(
            fixture: &Fixture,
            model: &str,
            owner: Option<char>,
            replies: Vec<Reply>,
        ) -> Self {
            Self::start(fixture, model, owner, replies, &[]).await
        }

        async fn start(
            fixture: &Fixture,
            model: &str,
            owner: Option<char>,
            replies: Vec<Reply>,
            capabilities: &[&str],
        ) -> Self {
            let protocol = if owner.is_some() {
                ProviderProtocol::Responses
            } else {
                ProviderProtocol::OpenAiCompatible
            };
            let endpoint = if owner.is_some() {
                ENDPOINT
            } else {
                "http://127.0.0.1:1/v1"
            };
            let mut command = executable();
            command
                .args([
                    "serve",
                    "--stdio",
                    "--subagents",
                    "--supervised-provider",
                    "--provider",
                    protocol.as_str(),
                ])
                .arg("--state-dir")
                .arg(&fixture.state)
                .args(["--endpoint", endpoint, "--model", model]);
            if let Some(owner) = owner {
                command
                    .arg("--supervised-chatgpt-scope")
                    .arg(owner.to_string().repeat(64));
            }
            let child = command
                .arg("--permission-profile")
                .arg(&fixture.profile)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let mut worker = Self {
                client: PrivateStdio::from_child(child),
                model: model.into(),
                protocol,
                endpoint,
                alternate_route: capabilities
                    .contains(&"provider/routes")
                    .then(|| uuid::Uuid::new_v4().to_string()),
                alternate_account: None,
                catalog_connection: None,
                catalog_route: None,
                retained_resolutions: Vec::new(),
                prediction_route: None,
                alternate_key: None,
                replies: replies.into(),
                exchanges: BTreeMap::new(),
                requests: Vec::new(),
                cancelled: 0,
                updates: Vec::new(),
                image_offer: None,
                retained_image_binding: None,
                image_resolutions: Vec::new(),
                image_requests: Vec::new(),
                hosted_media: capabilities
                    .contains(&"media/hosted-calls")
                    .then(|| MediaFixture {
                        image_output_root: capabilities
                            .contains(&"media/reference-workflow")
                            .then(|| fixture.state.with_file_name("chat-outputs")),
                        ..MediaFixture::default()
                    }),
            };
            let mut initialize = extension_initialize();
            for capability in [
                "provider/egress",
                "session/effort",
                "session/turn-summary",
                "goal/start",
                "goal/inspect",
                "goal/recover",
                "session/model-change",
                "session/selected-image",
                "session/input-image-chunks",
                "goal/funded-review",
                "goal/named-child",
                "goal/confirm-completion",
            ]
            .into_iter()
            .chain(capabilities.iter().copied())
            {
                initialize["clientCapabilities"]["_meta"][format!("co.grida/{capability}")] =
                    1.into();
            }
            if capabilities.contains(&"chat/coordination") {
                initialize["clientCapabilities"]["_meta"]["co.grida/chat/workspaces"] =
                    json!([fixture.primary.canonicalize().unwrap()]);
            }
            let ready = worker.request("initialize", initialize).await;
            assert_eq!(ready["result"]["protocolVersion"], 1, "{ready}");
            assert_eq!(
                ready["result"]["agentCapabilities"]["_meta"]["co.grida/session/effort"], 1,
                "{ready}"
            );
            if capabilities.contains(&"media/image-route") {
                assert_eq!(
                    ready["result"]["agentCapabilities"]["_meta"]["co.grida/media/image-route"], 1,
                    "{ready}"
                );
            }
            if worker.hosted_media.is_some() {
                assert_eq!(
                    ready["result"]["agentCapabilities"]["_meta"]["co.grida/media/hosted-calls"], 1,
                    "{ready}"
                );
            }
            if capabilities.contains(&"fx/command-host") {
                assert_eq!(
                    ready["result"]["agentCapabilities"]["_meta"]["co.grida/fx/command-host"], 1,
                    "{ready}"
                );
            }
            if worker.alternate_route.is_none() {
                assert!(
                    ready["result"]["agentCapabilities"]["_meta"]["co.grida/goal/spending"]
                        .is_null()
                );
            } else {
                assert_eq!(
                    ready["result"]["agentCapabilities"]["_meta"]["co.grida/provider/routes"],
                    1
                );
            }
            worker
        }

        async fn request(&mut self, method: &str, params: Value) -> Value {
            let id = self.client.send(method, params).await;
            loop {
                let frame = self.client.read_frame().await;
                if frame["method"].is_null() && frame["id"] == id {
                    return frame;
                }
                self.on_frame(frame).await;
            }
        }

        async fn on_frame(&mut self, frame: Value) {
            match frame["method"].as_str() {
                Some("_co.grida/fx/open-command") => {
                    self.hosted_media
                        .as_mut()
                        .unwrap()
                        .command_opens
                        .push(frame["params"].clone());
                    self.client
                        .respond(&frame["id"], json!({"attached": false}))
                        .await;
                }
                Some("_co.grida/media/image-route") => {
                    let params = &frame["params"];
                    self.image_resolutions.push(params.clone());
                    let binding = match params["binding"].as_str() {
                        Some(binding) => [self.retained_image_binding, self.image_offer]
                            .into_iter()
                            .flatten()
                            .find(|saved| *saved == binding),
                        None => self.image_offer,
                    };
                    let answer = binding.map_or(Value::Null, |binding| {
                        let mut route = json!({"binding":binding,"references":false});
                        if let Some(media) = &self.hosted_media {
                            route["references"] = json!(media.image_output_root.is_some());
                            route["media"] =
                                media.offer.clone().unwrap_or_else(|| json!({"video":true}));
                        }
                        route
                    });
                    self.client.respond(&frame["id"], answer).await;
                }
                Some("_co.grida/media/generate-video") => {
                    let media = self.hosted_media.as_mut().expect("hosted adapter offered");
                    media.starts.push(frame["params"].clone());
                    self.client
                        .respond(
                            &frame["id"],
                            media
                                .start_reply
                                .clone()
                                .unwrap_or_else(|| json!({"kind":"pending"})),
                        )
                        .await;
                }
                Some("_co.grida/media/recover-generation") => {
                    let media = self.hosted_media.as_mut().expect("hosted adapter offered");
                    media.recoveries.push(frame["params"].clone());
                    self.client
                        .respond(
                            &frame["id"],
                            media
                                .recovery_reply
                                .clone()
                                .expect("explicit recovery fixture"),
                        )
                        .await;
                }
                Some("_co.grida/media/edit-image") => {
                    use sha2::{Digest, Sha256};

                    let root = self
                        .hosted_media
                        .as_ref()
                        .unwrap()
                        .image_output_root
                        .as_ref()
                        .unwrap();
                    let session = frame["params"]["sessionId"].as_str().unwrap();
                    let output_directory = root.join(
                        agent_kit_core::Fingerprint::from_bytes(
                            Sha256::digest(session.as_bytes()).into(),
                        )
                        .to_hex(),
                    );
                    let image = output_directory.join(format!("{RETAINED_FX_IMAGE}.png"));
                    let png = STANDARD.decode(FX_REFERENCE_PNG).unwrap();
                    let sha = agent_kit_core::Fingerprint::from_bytes(Sha256::digest(&png).into())
                        .to_hex();
                    assert_eq!(frame["params"]["reference"]["kind"], "attachment");
                    assert_eq!(frame["params"]["reference"]["png"], FX_REFERENCE_PNG);
                    assert_eq!(frame["params"]["reference"]["sha256"], sha);
                    self.image_requests.push(frame["params"].clone());
                    self.client
                        .respond(
                            &frame["id"],
                            json!({"kind":"retained","id":RETAINED_FX_IMAGE,"mediaType":"image/png","bytes":png.len(),"sha256":sha,"path":image}),
                        )
                        .await;
                }
                Some("_co.grida/provider/resolve") if !frame["params"]["purpose"].is_null() => {
                    let (expected, route) = self
                        .prediction_route
                        .as_ref()
                        .expect("prediction routing was offered");
                    assert_eq!(&frame["params"], expected, "{frame}");
                    if let Some(route) = route {
                        self.client.respond(&frame["id"], route.clone()).await;
                    } else {
                        self.client
                            .reject(&frame["id"], "prediction_model_unavailable")
                            .await;
                    }
                }
                Some("_co.grida/provider/resolve") => {
                    let model = frame["params"]["model"].as_str().unwrap();
                    let route_id = self
                        .alternate_route
                        .as_ref()
                        .expect("negotiated provider routes");
                    if frame["params"]["retainedWireModel"].is_string() {
                        assert!(frame["params"]["retainedImageInput"].is_boolean());
                        self.retained_resolutions.push(frame["params"].clone());
                    } else {
                        assert!(frame["params"].get("retainedImageInput").is_none());
                        assert!(frame["params"].get("retainedSpeed").is_none());
                    }
                    let route = match model {
                        model
                            if self
                                .catalog_route
                                .as_ref()
                                .is_some_and(|r| r["model"] == model)
                                && self.catalog_connection.as_ref().is_none_or(|connection| {
                                    frame["params"]["connectionId"] == connection.as_str()
                                }) =>
                        {
                            let mut route = self.catalog_route.clone().unwrap();
                            route["routeId"] = json!(route_id);
                            route
                        }
                        model if model == self.model => {
                            json!({"kind":"launch","routeId":LAUNCH_ROUTE,"model":model})
                        }
                        "fixture-b" => {
                            let mut route = json!({"kind":"http","routeId":route_id,"model":model,
                            "endpoint":ALTERNATE_ENDPOINT,"protocol":"openai-compatible"});
                            if let Some((home, _)) = &self.alternate_key {
                                route["credentialHome"] = json!(home);
                                route["configuredEndpointKey"] = json!("fixture-byok");
                            }
                            route
                        }
                        SECOND => {
                            json!({"kind":"chatgpt","routeId":route_id,"model":model,
                            "endpoint":ENDPOINT,"scope":self.alternate_account.unwrap().to_string().repeat(64)})
                        }
                        _ => panic!("unexpected model resolution {frame}"),
                    };
                    self.client.respond(&frame["id"], route).await;
                }
                Some("_co.grida/provider/turnCapabilities") => {
                    let expected = match frame["params"]["routeId"].as_str() {
                        Some(route) if Some(route) == self.alternate_route.as_deref() => self
                            .catalog_route
                            .as_ref()
                            .and_then(|r| r["model"].as_str())
                            .unwrap_or(SECOND),
                        None | Some(LAUNCH_ROUTE) => &self.model,
                        _ => panic!("unexpected capability route {frame}"),
                    };
                    assert_eq!(frame["params"]["model"], expected);
                    self.client
                        .respond(
                            &frame["id"],
                            json!({"status":"available","speeds":["fast"],"webSearch":true}),
                        )
                        .await;
                }
                Some("_co.grida/provider/exchange") => self.exchange(frame).await,
                Some("_co.grida/provider/cancel") => {
                    self.cancelled += 1;
                    self.exchanges
                        .remove(frame["params"]["id"].as_str().unwrap());
                }
                Some("session/update") => self.updates.push(frame["params"].clone()),
                _ => {}
            }
        }

        async fn exchange(&mut self, frame: Value) {
            let params = &frame["params"];
            let id = params["id"].as_str().unwrap().to_owned();
            let catalog_route = self.catalog_route.as_ref().filter(|_| {
                self.alternate_route
                    .as_ref()
                    .is_some_and(|id| params["routeId"] == id.as_str())
            });
            let http_protocol = catalog_route
                .and_then(|route| route["protocol"].as_str())
                .map(|protocol| protocol.parse::<ProviderProtocol>().unwrap());
            let protocol = http_protocol.unwrap_or(self.protocol);
            let (model, endpoint) = match params["routeId"].as_str() {
                None | Some(LAUNCH_ROUTE) => (self.model.as_str(), self.endpoint),
                Some(ECONOMY_ROUTE) => (ECONOMY_MODEL, ENDPOINT),
                Some(_) if catalog_route.is_some() => {
                    let descriptor = catalog_route.unwrap();
                    (
                        descriptor["wireModel"].as_str().unwrap(),
                        descriptor["endpoint"].as_str().unwrap(),
                    )
                }
                Some(id)
                    if Some(id) == self.alternate_route.as_deref()
                        && self.alternate_account.is_some() =>
                {
                    (SECOND, ENDPOINT)
                }
                Some(id) if Some(id) == self.alternate_route.as_deref() => {
                    ("fixture-b", ALTERNATE_ENDPOINT)
                }
                Some(route) => panic!("unexpected exchange route {route}"),
            };
            let reply = match params["action"].as_str().unwrap() {
                "open" => {
                    let path = if protocol == ProviderProtocol::Responses {
                        "responses"
                    } else {
                        "chat/completions"
                    };
                    assert_eq!(params["target"], format!("{endpoint}/{path}"));
                    let expected_bearer = self
                        .alternate_key
                        .as_ref()
                        .filter(|_| endpoint == ALTERNATE_ENDPOINT || catalog_route.is_some())
                        .map(|(_, key)| format!("Bearer {key}"));
                    let headers = params["headers"].as_array().unwrap();
                    assert_eq!(headers.len(), 2 + usize::from(expected_bearer.is_some()));
                    let mut headers: BTreeMap<_, _> = headers
                        .iter()
                        .map(|header| (header[0].as_str().unwrap(), header[1].as_str().unwrap()))
                        .collect();
                    assert!(headers.remove("content-type").is_some());
                    assert!(headers.remove("accept").is_some());
                    assert_eq!(headers.remove("authorization"), expected_bearer.as_deref());
                    assert!(headers.is_empty());
                    self.exchanges.insert(
                        id,
                        Exchange {
                            body: STANDARD
                                .decode(params["initial"].as_str().unwrap())
                                .unwrap(),
                            response: VecDeque::new(),
                            held: false,
                        },
                    );
                    json!({"status":"accepted"})
                }
                "append" => {
                    self.exchanges
                        .get_mut(&id)
                        .unwrap()
                        .body
                        .extend(STANDARD.decode(params["data"].as_str().unwrap()).unwrap());
                    json!({"status":"accepted"})
                }
                "dispatch" => {
                    let exchange = self.exchanges.get_mut(&id).unwrap();
                    let request: Value = serde_json::from_slice(&exchange.body).unwrap();
                    let model =
                        if protocol == ProviderProtocol::Responses && catalog_route.is_none() {
                            model.strip_prefix("openai/").unwrap()
                        } else {
                            model
                        };
                    assert_eq!(request["model"], model);
                    assert_eq!(request["stream"], true);
                    if protocol == ProviderProtocol::Responses {
                        assert_eq!(request["store"], false);
                        if http_protocol.is_some() {
                            assert_eq!(request["max_output_tokens"], 4_096);
                        } else {
                            assert!(request.get("max_output_tokens").is_none());
                        }
                    }
                    let mut response = self
                        .replies
                        .pop_front()
                        .expect("only scripted provider work");
                    while let Reply::Choose(choose) = response {
                        response = choose(&request);
                    }
                    let request_id = format!("fixture-subscription-{}", self.requests.len() + 1);
                    self.requests.push(request);
                    let (status, retry_after_ms) = match response {
                        Reply::SupervisedHttpFailure {
                            status,
                            retry_after_ms,
                        } => (status, retry_after_ms),
                        response => {
                            exchange.held = matches!(response, Reply::Hold(_));
                            let body = fixture_body(response, protocol).replace(
                                "retained-private-reasoning",
                                &format!("private-{}", self.model),
                            );
                            exchange.response =
                                body.as_bytes().chunks(32 * 1024).map(Vec::from).collect();
                            (200, None)
                        }
                    };
                    json!({"status":"ready","httpStatus":status,"requestId":request_id,"retryAfterMs":retry_after_ms})
                }
                "read" => match self.exchanges.get_mut(&id).unwrap().response.pop_front() {
                    Some(body) => json!({"status":"chunk","data":STANDARD.encode(body)}),
                    None => {
                        if self.exchanges.get(&id).unwrap().held {
                            return;
                        }
                        self.exchanges.remove(&id);
                        json!({"status":"end"})
                    }
                },
                _ => panic!("unexpected provider exchange {frame}"),
            };
            self.client.respond(&frame["id"], reply).await;
        }

        async fn pause_dispatched(&mut self, session: &str, turn: &str) -> Value {
            use super::super::lifecycle::task_basis;
            while self.requests.is_empty() {
                let frame = self.client.read_frame().await;
                self.on_frame(frame).await;
            }
            let current = self
                .request("_co.grida/session/snapshot", json!({"sessionId":session}))
                .await;
            let paused = self
                .request(
                    "_co.grida/session/pause",
                    task_basis(&current["result"], session, "pause"),
                )
                .await;
            assert_eq!(paused["result"]["turnId"], turn, "{paused}");
            self.wait_for_snapshot(session, |view| {
                view["current"]["disposition"] == "suspended"
            })
            .await
        }

        async fn prompt(&mut self, session: &str, text: &str) {
            let result = self
                .request(
                    "session/prompt",
                    json!({
                        "sessionId":session,"prompt":[{"type":"text","text":text}],
                    }),
                )
                .await;
            assert_eq!(result["result"]["stopReason"], "end_turn", "{result}");
        }

        async fn new_session(&mut self, fixture: &Fixture) -> String {
            let response = self
                .request(
                    "session/new",
                    json!({"cwd":fixture.primary,"mcpServers":[]}),
                )
                .await;
            response["result"]["sessionId"].as_str().unwrap().into()
        }

        async fn load(&mut self, fixture: &Fixture, session: &str) {
            let result = self
                .request(
                    "session/load",
                    json!({
                        "sessionId":session,"cwd":fixture.primary,"mcpServers":[],
                    }),
                )
                .await;
            assert!(result.get("error").is_none(), "{result}");
        }

        async fn close(self) {
            assert!(self.replies.is_empty());
            self.client.close().await;
        }

        async fn idle(&mut self, session: &str) -> Value {
            self.wait_for_snapshot(session, |view| {
                view["current"].is_null() && view["latest"].is_object()
            })
            .await
        }

        async fn wait_for_snapshot(
            &mut self,
            session: &str,
            ready: impl Fn(&Value) -> bool,
        ) -> Value {
            timeout(WAIT, async {
                loop {
                    let view = self
                        .request("_co.grida/session/snapshot", json!({"sessionId":session}))
                        .await;
                    assert!(view.get("error").is_none(), "{view}");
                    if ready(&view["result"]) {
                        break view["result"].clone();
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap()
        }
    }

    #[tokio::test]
    #[ignore = "requires a reviewed native helper and OS confinement"]
    async fn desktop_fx_command_offer_follows_the_captured_shell_grant() {
        use super::super::lifecycle::prompt_request;
        use std::os::unix::fs::DirBuilderExt;
        for (regime, network, image, video, ready_for) in [
            ("plan", true, true, true, None),
            ("act", false, true, true, None),
            ("act", true, true, true, Some("an image or video")),
            ("act", true, true, false, Some("an image")),
            ("act", true, false, true, Some("a video")),
            ("act", false, false, true, None),
        ] {
            let args = if regime == "plan" {
                r#"{"cmd":"/usr/bin/env","access":"read"}"#
            } else {
                r#"{"cmd":"/usr/bin/env","access":"read_write"}"#
            };
            let attached = regime == "act" && network;
            let fixture = Fixture::new(true);
            let outputs = fixture.state.with_file_name("outputs");
            std::fs::DirBuilder::new()
                .mode(0o700)
                .create(&outputs)
                .unwrap();
            let mut profile: Value =
                serde_json::from_slice(&std::fs::read(&fixture.profile).unwrap()).unwrap();
            profile["directories"][0]["commandRead"] = json!("allow");
            profile["directories"][0]["commandReadWrite"] = json!("allow");
            profile["allowCommandNetwork"] = json!(network);
            profile["command"]["bundledSkills"] = json!(["desktop-fx"]);
            profile["generatedOutputRoot"] = json!(outputs);
            std::fs::write(&fixture.profile, serde_json::to_vec(&profile).unwrap()).unwrap();
            let mut worker = Worker::start(
                &fixture,
                FIRST,
                Some('c'),
                vec![
                    Reply::Choose(Box::new(move |request| {
                        let tools = request["tools"].as_array().unwrap();
                        let instructions = request["instructions"].as_str().unwrap();
                        let ready = "Desktop media generation is ready through exec_command.";
                        assert_eq!(instructions.contains(ready), ready_for.is_some());
                        if let Some(requests) = ready_for {
                            let hint = instructions.lines().find(|line| line.starts_with(ready)).unwrap();
                            assert!(hint.starts_with(&format!("{ready} For {requests}, read desktop-fx/generate-media directly with read_skill")), "image {image}, video {video}: {hint}");
                            assert!(tools.iter().any(|tool| tool["name"] == "read_skill"));
                        }
                        let direct = regime == "act" && !network;
                        for (name, expected) in [
                            ("generate_video", direct && video),
                            ("list_media_routes", direct),
                        ] {
                            assert_eq!(tools.iter().any(|tool| tool["name"] == name), expected,
                                "{name} on {regime}, network {network}");
                        }
                        Reply::Tool("exec_command", args)
                    })),
                    Reply::Choose(Box::new(move |request| {
                        let output = request["input"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .find(|item| item["type"] == "function_call_output")
                            .expect("command result");
                        let evidence = output["output"].to_string();
                        if attached {
                            assert!(
                                evidence.contains("fx_command_host_unavailable"),
                                "{evidence}"
                            );
                            assert!(!evidence.contains("TMPDIR="));
                        } else {
                            assert!(
                                evidence.contains("TMPDIR=")
                                    && evidence.contains("Process exited with code 0"),
                                "{evidence}"
                            );
                            assert!(!evidence.contains("GRIDA_FX_HOST="), "{evidence}");
                        }
                        Reply::Finished("Command finished.")
                    })),
                ],
                &[
                    "media/generate-image",
                    "media/image-route",
                    "media/hosted-calls",
                    "fx/command-host",
                ],
            )
            .await;
            worker.image_offer =
                Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
            let mut offer = json!({"video":video});
            if !image {
                offer["image"] = json!(false);
            }
            worker.hosted_media.as_mut().unwrap().offer = Some(offer);
            let session = worker.new_session(&fixture).await;
            let mut prompt = prompt_request(&session, "check", "Inspect the command environment.");
            prompt["operatingRegime"] = json!(regime);
            let submitted = worker.request("_co.grida/session/submit", prompt).await;
            assert_eq!(submitted["result"]["disposition"], "claimed", "{submitted}");
            worker
                .wait_for_snapshot(&session, |view| {
                    view["current"].is_null() && view["latest"].is_object()
                })
                .await;
            assert_eq!(worker.requests.len(), 2);
            assert_eq!(
                worker.hosted_media.as_ref().unwrap().command_opens.len(),
                usize::from(attached)
            );
            worker.close().await;
        }
    }

    #[tokio::test]
    async fn subscription_chat_runs_a_queued_fx_edit_with_its_accepted_media_binding() {
        use super::super::lifecycle::prompt_request;

        const ORIGINAL: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const REPLACEMENT: &str =
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let fixture = hosted_fx_reference_fixture();
        let mut worker = Worker::start(
            &fixture,
            FIRST,
            Some('c'),
            vec![
                Reply::Choose(Box::new(|request| {
                    assert_fx_attachment_offer(request, false);
                    Reply::Finished("No image provider configured.")
                })),
                Reply::Choose(Box::new(|request| {
                    assert_fx_attachment_offer(request, true);
                    Reply::Tool(
                        "exec_command",
                        r#"{"fx":{"workflow":"image-reference","prompt":"A blue square","attached_image":true}}"#,
                    )
                })),
                Reply::Choose(Box::new(|request| {
                    assert!(
                        request["input"]
                            .to_string()
                            .contains(RETAINED_FX_IMAGE),
                        "{request}"
                    );
                    Reply::Finished("Image retained.")
                })),
            ],
            &FX_REFERENCE_CAPABILITIES,
        )
        .await;
        worker.hosted_media.as_mut().unwrap().offer =
            Some(json!({"video":false,"referenceWorkflow":true}));
        let session = worker.new_session(&fixture).await;
        let input = |id, text| {
            let mut input = prompt_request(&session, id, text);
            input["operatingRegime"] = json!("act");
            input
        };
        let running = worker
            .client
            .send("_co.grida/session/submit", input("first", "Say hello."))
            .await;
        let mut running_turn = None;
        let mut held_read = None;
        while running_turn.is_none() || held_read.is_none() {
            let frame = worker.client.read_frame().await;
            if frame["method"].is_null() && frame["id"] == running {
                assert_eq!(frame["result"]["disposition"], "claimed", "{frame}");
                running_turn = Some(frame["result"]["turnId"].clone());
            } else if frame["method"] == "_co.grida/provider/exchange"
                && frame["params"]["action"] == "read"
            {
                held_read = Some(frame);
            } else {
                worker.on_frame(frame).await;
            }
        }
        worker.image_offer = Some(ORIGINAL);
        worker.retained_image_binding = Some(ORIGINAL);
        let mut image = input("image", "Make the attached square blue.");
        add_fx_reference(&mut image);
        let queued = worker.request("_co.grida/session/enqueue", image).await;
        assert_eq!(queued["result"]["disposition"], "queued", "{queued}");
        assert_eq!(
            worker.image_resolutions,
            vec![json!({"sessionId":session}); 2]
        );
        worker.image_offer = Some(REPLACEMENT);
        // The settings change while the accepted edit is still queued.
        let view = worker
            .request("_co.grida/session/snapshot", json!({"sessionId":session}))
            .await;
        assert_eq!(view["result"]["queuedInputs"], 1, "{view}");
        worker.on_frame(held_read.unwrap()).await;
        let edit = timeout(WAIT, async {
            loop {
                let frame = worker.client.read_frame().await;
                if frame["method"] == "_co.grida/media/edit-image" {
                    break frame;
                }
                worker.on_frame(frame).await;
            }
        })
        .await
        .unwrap();
        let view = worker
            .request("_co.grida/session/snapshot", json!({"sessionId":session}))
            .await;
        assert_eq!(
            view["result"]["current"]["turnId"],
            edit["params"]["turnId"]
        );
        worker.on_frame(edit).await;
        let running_turn = running_turn.unwrap();
        let settled = worker
            .wait_for_snapshot(&session, |view| {
                view["current"].is_null()
                    && view["queuedInputs"] == 0
                    && view["latest"]["turnId"].is_string()
                    && view["latest"]["turnId"] != running_turn
            })
            .await;
        assert_eq!(settled["latest"]["status"], "succeeded");
        assert_eq!(worker.image_offer, Some(REPLACEMENT));
        assert_eq!(
            worker.image_resolutions,
            vec![json!({"sessionId":session}); 2]
        );
        let [request] = worker.image_requests.as_slice() else {
            panic!("expected exactly one image request");
        };
        assert_eq!(request["sessionId"], session);
        assert_eq!(request["imageBinding"], ORIGINAL);
        assert_eq!(request["prompt"], "A blue square");
        assert!(request.get("routeId").is_none() && request.get("credential").is_none());
        worker.close().await;
    }

    fn hosted_media_fixture() -> (Fixture, impl Fn(&str) -> std::path::PathBuf) {
        use sha2::{Digest, Sha256};
        use std::fs;
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

        let fixture = Fixture::new(false);
        let state = fixture.state.clone();
        let directory = state.parent().unwrap().to_owned();
        let outputs = directory.join("chat-outputs");
        let private = |path: &Path| fs::DirBuilder::new().mode(0o700).create(path).unwrap();
        private(&outputs);
        private(&state);
        let binary = Path::new("/usr/bin/true").canonicalize().unwrap();
        let helper_bytes = fs::read(&binary).unwrap();
        let helper_digest: [u8; 32] = Sha256::digest(&helper_bytes).into();
        let base_profile: Value =
            serde_json::from_slice(&fs::read(&fixture.profile).unwrap()).unwrap();
        let launch_profile = move |inventory: &str| {
            let revision = agent_kit_core::Fingerprint::of(inventory).unwrap().to_hex();
            let projection = directory.join(format!(
                "grida-command-runtime-{}-{revision}",
                uuid::Uuid::new_v4()
            ));
            private(&projection);
            let bin = projection.join("bin");
            private(&bin);
            let helper = projection.join("agent-kit-sandbox-helper");
            fs::write(&helper, &helper_bytes).unwrap();
            fs::set_permissions(&helper, fs::Permissions::from_mode(0o500)).unwrap();
            let mut profile = base_profile.clone();
            profile["directories"][0]["commandRead"] = json!("allow");
            profile["generatedOutputRoot"] = json!(outputs);
            profile["command"] = json!({
                "helper":{"path":helper,"sha256":helper_digest},
                "runtimePaths":[bin],"temporaryParent":directory.join("temporary"),
                "bundledRuntime":{"directory":projection,"revision":revision}
            });
            if cfg!(target_os = "linux") {
                profile["command"]["bubblewrap"] = json!({"path":binary,"sha256":helper_digest});
            }
            let bytes = serde_json::to_vec(&profile).unwrap();
            let digest = agent_kit_core::Fingerprint::from_bytes(Sha256::digest(&bytes).into());
            let profile = state.join(format!("permissions-{}.json", digest.to_hex()));
            fs::write(&profile, bytes).unwrap();
            fs::set_permissions(&profile, fs::Permissions::from_mode(0o600)).unwrap();
            profile
        };
        (fixture, launch_profile)
    }

    fn hosted_fx_reference_fixture() -> Fixture {
        use sha2::{Digest, Sha256};
        use std::fs;
        use std::os::unix::fs::PermissionsExt;

        let (mut fixture, launch_profile) = hosted_media_fixture();
        let base = launch_profile("image-reference inventory");
        let mut profile: Value = serde_json::from_slice(&fs::read(base).unwrap()).unwrap();
        profile["directories"][0]["commandReadWrite"] = json!("allow");
        profile["allowCommandNetwork"] = json!(true);
        let bytes = serde_json::to_vec(&profile).unwrap();
        let digest = agent_kit_core::Fingerprint::from_bytes(Sha256::digest(&bytes).into());
        fixture.profile = fixture
            .state
            .join(format!("permissions-{}.json", digest.to_hex()));
        fs::write(&fixture.profile, bytes).unwrap();
        fs::set_permissions(&fixture.profile, fs::Permissions::from_mode(0o600)).unwrap();
        fixture
    }

    fn assert_fx_attachment_offer(request: &Value, expected: bool) {
        let tools = request["tools"].as_array().unwrap();
        assert_eq!(
            tools.iter().any(|tool| {
                tool["name"] == "exec_command"
                    && tool
                        .pointer("/parameters/properties/fx/properties/workflow/const")
                        .is_some_and(|workflow| workflow == "image-reference")
                    && tool
                        .pointer("/parameters/properties/fx/properties/attached_image/const")
                        .is_some_and(|attached| attached == true)
            }),
            expected,
            "{tools:?}"
        );
    }

    fn add_fx_reference(prompt: &mut Value) {
        prompt["prompt"].as_array_mut().unwrap().push(json!({
            "type":"image", "mimeType":"image/png", "data":FX_REFERENCE_PNG
        }));
    }

    #[tokio::test]
    async fn hosted_video_without_a_broker_reports_no_dispatch_when_chat_storage_is_unavailable() {
        use super::super::lifecycle::prompt_request;
        let (mut fixture, launch_profile) = hosted_media_fixture();
        fixture.profile = launch_profile("video-only inventory");
        let mut worker = Worker::start(
            &fixture,
            FIRST,
            Some('c'),
            vec![
                Reply::Choose(Box::new(|request| {
                    let tools = request["tools"].as_array().unwrap();
                    for name in ["generate_video", "list_media_routes"] {
                        assert!(tools.iter().any(|tool| tool["name"] == name), "{tools:?}");
                    }
                    Reply::Tool(
                        "generate_video",
                        r#"{"prompt":"A turning lantern","model":"WAN"}"#,
                    )
                })),
                Reply::Choose(Box::new(|request| {
                    assert!(
                        request["input"]
                            .to_string()
                            .contains("No generation was submitted.")
                    );
                    Reply::Finished("Check chat storage before trying again.")
                })),
            ],
            &[
                "media/generate-image",
                "media/image-route",
                "media/hosted-calls",
            ],
        )
        .await;
        worker.image_offer =
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        let media = worker.hosted_media.as_mut().unwrap();
        media.offer = Some(json!({"image":false,"video":true}));
        media.start_reply = Some(json!({"kind":"chat_output_unavailable"}));
        let session = worker.new_session(&fixture).await;
        let mut prompt = prompt_request(&session, "video", "Generate a video with WAN.");
        prompt["operatingRegime"] = json!("act");
        let submitted = worker.request("_co.grida/session/submit", prompt).await;
        assert_eq!(submitted["result"]["disposition"], "claimed", "{submitted}");
        let complete = worker.idle(&session).await;
        assert_eq!(complete["latest"]["status"], "succeeded", "{complete}");
        let media = worker.hosted_media.as_ref().unwrap();
        assert_eq!(media.starts.len(), 1);
        assert!(media.command_opens.is_empty() && media.recoveries.is_empty());
        worker.close().await;
    }

    #[tokio::test]
    async fn hosted_video_continues_the_original_operation_after_reopen() {
        use super::super::lifecycle::{prompt_request, task_basis};
        use sha2::{Digest, Sha256};
        let capabilities = [
            "media/generate-image",
            "media/image-route",
            "media/hosted-calls",
        ];
        let original = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let replacement = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let id = "d365c5fb-5833-48e9-a081-ae6d52c9b49c";
        let (mut fixture, launch_profile) = hosted_media_fixture();
        fixture.profile = launch_profile("original inventory");
        let outputs = fixture.state.with_file_name("chat-outputs");

        // The connection offers a broker but this turn has only read command
        // access. Its hosted video must recover without the broker on reconnect.
        let mut initial_capabilities = capabilities.to_vec();
        initial_capabilities.push("fx/command-host");
        let mut first = Worker::start(&fixture, FIRST, Some('c'), vec![Reply::Choose(Box::new(|request| {
            let offers = request["tools"].as_array().unwrap();
            for name in ["list_media_routes", "generate_video"] {
                assert!(offers.iter().any(|tool| tool["name"] == name), "{offers:?}");
            }
            Reply::Tool("generate_video", r#"{"prompt":"A turning lantern","model":"WAN","duration":5,"resolution":"720p"}"#)
        }))], &initial_capabilities).await;
        first.image_offer = Some(original);
        let session = first.new_session(&fixture).await;
        let mut prompt = prompt_request(&session, "video", "Generate a video with WAN.");
        prompt["operatingRegime"] = json!("act");
        let submitted = first.request("_co.grida/session/submit", prompt).await;
        assert_eq!(submitted["result"]["disposition"], "claimed", "{submitted}");
        let paused = first
            .wait_for_snapshot(&session, |snapshot| {
                snapshot["current"]["disposition"] == "suspended"
            })
            .await;
        let media = first.hosted_media.as_ref().unwrap();
        let [start] = media.starts.as_slice() else {
            panic!("expected one start: {:?}", media.starts)
        };
        let call_id = start["callId"].as_str().unwrap().to_owned();
        assert_eq!(
            *start,
            json!({"sessionId":session,"imageBinding":original,"callId":call_id,
            "prompt":"A turning lantern","model":"WAN","duration":5.0,"resolution":"720p"})
        );
        assert!(media.recoveries.is_empty());
        first.close().await;

        let resume = |paused: &Value, request_id| {
            json!({
                "task":task_basis(paused, &session, request_id), "expectedEpoch":paused["current"]["epoch"],
                "expectedJournalPosition":paused["current"]["journalPosition"]
            })
        };
        fixture.profile = launch_profile("different inventory");
        let mut changed =
            Worker::start(&fixture, FIRST, Some('c'), Vec::new(), &capabilities).await;
        changed.load(&fixture, &session).await;
        let refused = changed
            .request(
                "_co.grida/session/resume",
                resume(&paused, "changed-bundle"),
            )
            .await;
        assert_eq!(
            refused["error"]["data"], "permission_profile_changed",
            "{refused}"
        );
        let media = changed.hosted_media.as_ref().unwrap();
        assert!(media.starts.is_empty() && media.recoveries.is_empty());
        changed.close().await;

        fixture.profile = launch_profile("original inventory");

        let session_directory =
            agent_kit_core::Fingerprint::from_bytes(Sha256::digest(session.as_bytes()).into())
                .to_hex();
        let file = outputs.join(session_directory).join(format!("{id}.mp4"));
        let expected = file.clone();
        let mut reopened = Worker::start(
            &fixture,
            FIRST,
            Some('c'),
            vec![Reply::Choose(Box::new(move |request| {
                let input = request["input"].to_string();
                assert!(
                    input.contains(expected.to_str().unwrap()) && input.contains("video/mp4"),
                    "{input}"
                );
                Reply::Finished("Video retained.")
            }))],
            &capabilities,
        )
        .await;
        reopened.image_offer = Some(replacement);
        reopened.hosted_media.as_mut().unwrap().recovery_reply =
            Some(json!({"kind":"unavailable"}));
        reopened.load(&fixture, &session).await;
        assert!(reopened.image_resolutions.is_empty());
        assert!(
            reopened
                .hosted_media
                .as_ref()
                .unwrap()
                .recoveries
                .is_empty()
        );

        let retried = reopened
            .request(
                "_co.grida/session/resume",
                resume(&paused, "retry-existing-video"),
            )
            .await;
        assert!(retried.get("result").is_some(), "{retried}");
        let paused_again = reopened
            .wait_for_snapshot(&session, |snapshot| {
                snapshot["current"]["disposition"] == "suspended"
            })
            .await;
        assert_eq!(reopened.hosted_media.as_ref().unwrap().recoveries.len(), 1);

        reopened.hosted_media.as_mut().unwrap().recovery_reply =
            Some(json!({"kind":"retained", "id":id,
                "mediaType":"video/mp4", "bytes":128,"sha256":"d".repeat(64),"path":file
            }));
        let resumed = reopened
            .request(
                "_co.grida/session/resume",
                resume(&paused_again, "resume-existing-video"),
            )
            .await;
        assert!(resumed.get("result").is_some(), "{resumed}");
        let complete = reopened.idle(&session).await;
        assert_eq!(complete["latest"]["status"], "succeeded", "{complete}");
        assert!(reopened.image_resolutions.is_empty());
        let recovery = json!({"sessionId":session,"imageBinding":original,"callId":call_id,"capability":"video.generate"});
        let media = reopened.hosted_media.as_ref().unwrap();
        assert_eq!(&media.recoveries, &[recovery.clone(), recovery]);
        assert!(media.starts.is_empty());
        reopened.close().await;
    }

    #[tokio::test]
    async fn compatible_recovery_retains_a_tool_from_the_interrupted_stream() {
        use super::super::lifecycle::prompt_request;

        const PARTIAL: &str = "Provider progress before a declared failure.";
        let fixture = Fixture::new(false);
        let mut profile: Value =
            serde_json::from_slice(&std::fs::read(&fixture.profile).unwrap()).unwrap();
        profile["directories"][0]["write"] = json!("allow");
        std::fs::write(&fixture.profile, serde_json::to_vec(&profile).unwrap()).unwrap();
        let effect = fixture.primary.join("effect.txt");
        std::fs::write(&effect, "marker\n").unwrap();

        let tool = fixture_tool_body(
            "edit_file",
            r#"{"path":"effect.txt","old_string":"marker","new_string":"marker\napplied"}"#,
        );
        let delta = json!({"id":"declared-failure","choices":[{"index":0,"delta":{"content":PARTIAL},"finish_reason":null}]});
        let failure = json!({
            "id":"declared-failure", "object":"chat.completion.chunk",
            "error":{"code":429,"message":"fixture rate limit", "metadata":{"error_type":"rate_limit_exceeded"}},
            "choices":[{"index":0,"delta":{"content":""},"finish_reason":"error"}]
        });
        let mut worker = Worker::open_route(
            &fixture,
            "fixture-a",
            None,
            vec![
                Reply::SseBody(tool.strip_suffix("data: [DONE]\n\n").unwrap().into()),
                Reply::SseBody(format!("data: {delta}\n\ndata: {failure}\n\n")),
                Reply::Finished("Recovered on the first turn."),
            ],
        )
        .await;
        let session = worker.new_session(&fixture).await;
        let accepted = worker
            .request(
                "_co.grida/session/submit",
                prompt_request(
                    &session,
                    "recover",
                    "Edit the marker and report the result.",
                ),
            )
            .await;
        let turn = accepted["result"]["turnId"].as_str().unwrap();
        let settled = worker.idle(&session).await;
        let summary = worker
            .request(
                "_co.grida/session/turn-summary",
                json!({"sessionId":session,"turnId":turn}),
            )
            .await;
        assert_eq!(settled["latest"]["turnId"], turn, "{settled}");
        assert_eq!(settled["latest"]["status"], "succeeded", "{summary}");
        assert_eq!(summary["result"]["steps"], 3, "{summary}");
        assert_eq!(
            summary["result"]["toolActivity"]["succeeded"], 1,
            "{summary}"
        );
        assert_eq!(summary["result"]["unresolvedOperations"], 0, "{summary}");
        assert_eq!(
            std::fs::read_to_string(effect).unwrap(),
            "marker\napplied\n"
        );
        assert_eq!(worker.requests.len(), 3);
        let tool_result = |request: &Value| {
            let results: Vec<_> = request["messages"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|message| message["role"] == "tool")
                .cloned()
                .collect();
            assert_eq!(results.len(), 1, "{request}");
            let call = request["messages"]
                .as_array()
                .unwrap()
                .iter()
                .find_map(|message| message["tool_calls"].as_array())
                .unwrap();
            assert_eq!(call.len(), 1, "{request}");
            assert_eq!(call[0]["id"], results[0]["tool_call_id"]);
            results
        };
        assert_eq!(
            tool_result(&worker.requests[1]),
            tool_result(&worker.requests[2])
        );
        assert!(worker.requests[2]["messages"].to_string().contains(PARTIAL));
        let history = worker
            .request("_co.grida/session/history", json!({"sessionId":session}))
            .await;
        assert_eq!(
            history["result"].to_string().matches(PARTIAL).count(),
            1,
            "{history}"
        );
        worker.close().await;
    }

    #[tokio::test]
    async fn subscription_recovery_continues_the_same_turn_with_the_committed_tool_result() {
        use super::super::lifecycle::prompt_request;

        const PARTIAL: &str = "Progress before the stream closed.";
        for (failed_request, published) in [
            (
                Reply::SupervisedHttpFailure {
                    status: 503,
                    retry_after_ms: Some(0),
                },
                false,
            ),
            (
                Reply::SupervisedHttpFailure {
                    status: 504,
                    retry_after_ms: None,
                },
                false,
            ),
            (
                Reply::ResponsesEvents(vec![json!({
                    "type":"response.created", "response":{"id":"early-close","status":"in_progress"}
                })]),
                false,
            ),
            (
                Reply::ResponsesEvents(vec![json!({
                    "type":"response.output_text.delta", "item_id":"partial", "delta":PARTIAL
                })]),
                true,
            ),
        ] {
            let fixture = Fixture::new(false);
            let mut profile: Value =
                serde_json::from_slice(&std::fs::read(&fixture.profile).unwrap()).unwrap();
            profile["directories"][0]["write"] = json!("allow");
            std::fs::write(&fixture.profile, serde_json::to_vec(&profile).unwrap()).unwrap();
            let effect = fixture.primary.join("effect.txt");
            std::fs::write(&effect, "marker\n").unwrap();
            // Applying this replace twice would add a second line.
            let mut worker = Worker::start(
                &fixture,
                FIRST,
                Some('a'),
                vec![
                    Reply::Choose(Box::new(|request| {
                        assert!(request["tools"].as_array().unwrap().iter().any(|tool| {
                            tool["name"] == "edit_file"
                        }), "{request}");
                        Reply::Tool(
                            "edit_file",
                            r#"{"path":"effect.txt","old_string":"marker","new_string":"marker\napplied"}"#,
                        )
                    })),
                    failed_request,
                    Reply::Finished("Recovered in the same turn."),
                ],
                &["session/lifecycle", "session/updates"],
            )
            .await;
            let session = worker.new_session(&fixture).await;
            let accepted = worker
                .request(
                    "_co.grida/session/submit",
                    prompt_request(
                        &session,
                        "recover",
                        "Edit the marker and report what happened.",
                    ),
                )
                .await;
            let turn = accepted["result"]["turnId"].as_str().unwrap();
            let settled = worker.idle(&session).await;
            assert_eq!(settled["latest"]["turnId"], turn, "{settled}");
            let summary = worker
                .request(
                    "_co.grida/session/turn-summary",
                    json!({"sessionId":session,"turnId":turn}),
                )
                .await;
            assert_eq!(settled["latest"]["status"], "succeeded", "{summary}");
            assert!(settled.get("providerRetry").is_none(), "{settled}");
            assert_eq!(
                std::fs::read_to_string(effect).unwrap(),
                "marker\napplied\n"
            );
            assert_eq!(worker.requests.len(), 3);
            assert_eq!(
                worker.requests[1]["reasoning"],
                worker.requests[2]["reasoning"]
            );
            let result = |request: &Value| {
                let items: Vec<_> = request["input"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|item| item["type"] == "function_call_output")
                    .cloned()
                    .collect();
                assert_eq!(items.len(), 1, "{request}");
                items
            };
            assert_eq!(result(&worker.requests[1]), result(&worker.requests[2]));
            if published {
                let history = worker
                    .request("_co.grida/session/history", json!({"sessionId":session}))
                    .await;
                assert_eq!(
                    history["result"].to_string().matches(PARTIAL).count(),
                    1,
                    "{history}"
                );
                assert!(worker.requests[2]["input"].to_string().contains(PARTIAL));
            }

            let summary = &summary["result"];
            assert_eq!(summary["toolActivity"]["succeeded"], 1, "{summary}");
            assert_eq!(summary["unresolvedOperations"], 0, "{summary}");
            assert_eq!(
                summary["tokenUsage"]["attemptsWithoutCounts"], 1,
                "{summary}"
            );
            let lifecycle =
                |update: &Value| update["_meta"]["co.grida/session/lifecycle"]["kind"] == "settled";
            timeout(WAIT, async {
                while !worker.updates.iter().any(lifecycle) {
                    let frame = worker.client.read_frame().await;
                    worker.on_frame(frame).await;
                }
            })
            .await
            .unwrap();
            let retry_updates: Vec<_> = worker
                .updates
                .iter()
                .map(|update| &update["_meta"]["co.grida/session/lifecycle"])
                .filter(|event| event["kind"] == "provider_retry")
                .collect();
            assert_eq!(retry_updates.len(), 2, "{retry_updates:?}");
            assert_eq!(retry_updates[0]["turnId"], turn);
            assert_eq!(retry_updates[0]["providerRetry"]["attempt"], 1);
            assert!(retry_updates[1]["providerRetry"].is_null());
            assert!(
                retry_updates[1]["journalPosition"].as_u64().unwrap()
                    > retry_updates[0]["journalPosition"].as_u64().unwrap()
            );
            worker.close().await;
        }
    }

    #[tokio::test]
    async fn subscription_overload_requires_advice_on_the_failure_event() {
        use super::super::lifecycle::prompt_request;

        for retry in [false, true] {
            let fixture = Fixture::new(false);
            let mut error = json!({"code":"server_is_overloaded"});
            if retry {
                error["headers"] = json!({"Retry-After":"0"});
            }
            let mut replies = vec![Reply::ResponsesEvents(vec![json!({
                "type":"response.failed", "response":{"id":"overloaded", "status":"failed", "error":error}
            })])];
            if retry {
                replies.push(Reply::Finished("Recovered after provider advice."));
            }
            let mut worker = Worker::open(&fixture, FIRST, 'a', replies).await;
            let session = worker.new_session(&fixture).await;
            let accepted = worker
                .request(
                    "_co.grida/session/submit",
                    prompt_request(&session, "overload", "Answer once."),
                )
                .await;
            let turn = &accepted["result"]["turnId"];
            assert!(turn.is_string(), "{accepted}");
            let settled = worker.idle(&session).await;
            assert_eq!(&settled["latest"]["turnId"], turn, "{settled}");
            assert_eq!(worker.requests.len(), if retry { 2 } else { 1 });
            if retry {
                assert_eq!(settled["latest"]["status"], "succeeded", "{settled}");
            } else {
                let summary = worker
                    .request(
                        "_co.grida/session/turn-summary",
                        json!({"sessionId":session,"turnId":turn}),
                    )
                    .await;
                let result = &summary["result"];
                assert!(
                    result["text"].as_str().unwrap().contains("overloaded"),
                    "{summary}"
                );
                assert_ne!(result["status"], "succeeded");
            }
            worker.close().await;
        }
    }

    #[tokio::test]
    async fn subscription_response_size_limit_preserves_progress_without_retrying() {
        use super::super::lifecycle::prompt_request;

        const PARTIAL: &str = "Saved before the response exceeded the limit.";
        let fixture = Fixture::new(false);
        let mut worker = Worker::open(
            &fixture,
            FIRST,
            'a',
            vec![Reply::ResponsesEvents(vec![
                json!({"type":"response.output_text.delta", "item_id":"partial", "delta":PARTIAL}),
                json!({"type":"response.output_text.delta", "item_id":"partial", "delta":"x".repeat(256 * 1024)}),
            ])],
        ).await;
        let session = worker.new_session(&fixture).await;
        let accepted = worker
            .request(
                "_co.grida/session/submit",
                prompt_request(&session, "oversized", "Answer once."),
            )
            .await;
        let turn = accepted["result"]["turnId"].as_str().unwrap();
        let ended = worker.idle(&session).await;
        assert_eq!(ended["latest"]["turnId"], turn);
        assert_eq!(ended["latest"]["status"], "failed", "{ended}");
        assert!(ended.get("providerRetry").is_none());
        assert_eq!(worker.requests.len(), 1);
        let history = worker
            .request("_co.grida/session/history", json!({"sessionId":session}))
            .await;
        assert_eq!(
            history["result"].to_string().matches(PARTIAL).count(),
            1,
            "{history}"
        );
        let summary = worker
            .request(
                "_co.grida/session/turn-summary",
                json!({"sessionId":session,"turnId":turn}),
            )
            .await;
        assert!(
            summary["result"]["text"]
                .as_str()
                .unwrap()
                .contains("size limit"),
            "{summary}"
        );
        worker.close().await;
    }

    #[tokio::test]
    async fn subscription_recovery_wait_survives_pause_and_reattach_or_ends_on_stop() {
        use super::super::lifecycle::{prompt_request, task_basis};

        async fn check_controls(stop: bool) {
            let fixture = Fixture::new(false);
            let mut worker = Worker::open(
                &fixture,
                FIRST,
                'a',
                vec![Reply::SupervisedHttpFailure {
                    status: 503,
                    retry_after_ms: Some(60_000),
                }],
            )
            .await;
            let session = worker.new_session(&fixture).await;
            let accepted = worker
                .request(
                    "_co.grida/session/submit",
                    prompt_request(&session, "wait", "Keep my prompt."),
                )
                .await;
            let turn = accepted["result"]["turnId"].as_str().unwrap();
            let waiting = worker
                .wait_for_snapshot(&session, |view| view["providerRetry"].is_object())
                .await;
            let progress = &waiting["providerRetry"];
            assert_eq!(progress["notBeforeMs"], waiting["retryNotBeforeMs"]);
            assert_eq!(progress["attempt"], 1);
            assert_eq!(waiting["current"]["turnId"], turn);
            let method = if stop { "stop" } else { "pause" };
            let held = worker
                .request(
                    &format!("_co.grida/session/{method}"),
                    task_basis(&waiting, &session, method),
                )
                .await;
            assert_eq!(held["result"]["turnId"], turn, "{held}");
            if stop {
                let ended = worker.idle(&session).await;
                assert_eq!(ended["latest"]["status"], "cancelled", "{ended}");
                assert!(ended.get("providerRetry").is_none());
                assert_eq!(worker.requests.len(), 1);
                worker.close().await;
                return;
            }
            let paused = worker
                .wait_for_snapshot(&session, |view| {
                    view["current"]["disposition"] == "suspended"
                })
                .await;
            assert_eq!(&paused["providerRetry"], progress);
            assert_eq!(worker.requests.len(), 1);
            worker.close().await;

            let mut reopened = Worker::open(&fixture, FIRST, 'a', vec![]).await;
            reopened.load(&fixture, &session).await;
            let restored = reopened.wait_for_snapshot(&session, |_| true).await;
            assert_eq!(&restored["providerRetry"], progress);
            assert!(reopened.requests.is_empty());
            let resumed = reopened
                .request(
                    "_co.grida/session/resume",
                    json!({
                        "task": task_basis(&restored, &session, "resume"),
                        "expectedEpoch": restored["current"]["epoch"],
                        "expectedJournalPosition": restored["current"]["journalPosition"],
                    }),
                )
                .await;
            assert_eq!(resumed["result"]["turn"]["turnId"], turn, "{resumed}");
            let running = reopened
                .wait_for_snapshot(&session, |view| {
                    view["current"]["disposition"] == "running" && view["providerRetry"].is_object()
                })
                .await;
            assert_eq!(&running["providerRetry"], progress);
            let stopped = reopened
                .request(
                    "_co.grida/session/stop",
                    task_basis(&running, &session, "stop-resumed"),
                )
                .await;
            assert_eq!(stopped["result"]["turnId"], turn);
            let ended = reopened.idle(&session).await;
            assert_eq!(ended["latest"]["status"], "cancelled", "{ended}");
            assert!(reopened.requests.is_empty());
            reopened.close().await;
        }

        // A successful IPC check must finish before the advised retry can run.
        for stop in [true, false] {
            timeout(WAIT, check_controls(stop))
                .await
                .expect("controls settle before the provider retry can be admitted");
        }
    }

    #[tokio::test]
    async fn subscription_recovery_exhaustion_retains_the_final_http_status() {
        use super::super::lifecycle::prompt_request;

        // A 504 can be retried at both scopes. Each of the six sampling
        // requests receives its original dispatch plus four request retries.
        const REQUESTS: usize = 30;
        let fixture = Fixture::new(false);
        let mut worker = Worker::open(
            &fixture,
            FIRST,
            'a',
            (0..REQUESTS)
                .map(|_| Reply::SupervisedHttpFailure {
                    status: 504,
                    retry_after_ms: Some(0),
                })
                .collect(),
        )
        .await;
        let session = worker.new_session(&fixture).await;
        let accepted = worker
            .request(
                "_co.grida/session/submit",
                prompt_request(&session, "exhaust", "Use the original prompt."),
            )
            .await;
        let turn = accepted["result"]["turnId"].as_str().unwrap();
        let ended = worker.idle(&session).await;
        assert_eq!(ended["latest"]["turnId"], turn);
        assert_eq!(ended["latest"]["status"], "uncertain", "{ended}");
        assert!(ended.get("providerRetry").is_none());
        assert_eq!(worker.requests.len(), REQUESTS);
        let summary = worker
            .request(
                "_co.grida/session/turn-summary",
                json!({"sessionId":session,"turnId":turn}),
            )
            .await;
        assert!(
            summary["result"]["text"].as_str().unwrap().contains("504"),
            "{summary}"
        );
        assert_eq!(
            summary["result"]["tokenUsage"]["attemptsWithoutCounts"], REQUESTS,
            "{summary}"
        );
        worker.close().await;
    }

    #[tokio::test]
    async fn a_side_chat_reports_the_image_capability_of_the_route_it_inherited() {
        let fixture = Fixture::new(false);
        let vision_model = "openai/gpt-6.1-sol";
        let mut worker = Worker::start(
            &fixture,
            vision_model,
            Some('a'),
            vec![],
            &[
                "provider/routes",
                "session/selection",
                "side-chat/open",
                "side-chat/close",
            ],
        )
        .await;
        let parent = "side-image-route";
        let selection = |model: &str| json!({"connectionId":null,"model":model,"effort":"medium"});
        let create = worker.request("_co.grida/session/selection/create", json!({
            "cwd":fixture.primary,"sessionId":parent,"requestId":"create","selection":selection("fixture-b")
        })).await;
        assert_eq!(create["result"]["revision"], 1, "{create}");
        worker.load(&fixture, parent).await;
        let open = |id: &str| json!({"sessionId":parent,"requestId":id});
        let text = worker
            .request("_co.grida/side-chat/open", open("text"))
            .await;
        assert_eq!(text["result"]["imageInput"], false, "{text}");
        let update = worker.request("_co.grida/session/selection/update", json!({
            "cwd":fixture.primary,"sessionId":parent,"expectedRevision":1,"operationId":"vision","selection":selection(vision_model)
        })).await;
        assert_eq!(update["result"]["revision"], 2, "{update}");
        let vision = worker
            .request("_co.grida/side-chat/open", open("vision"))
            .await;
        assert_eq!(vision["result"]["imageInput"], true, "{vision}");
        let again = worker
            .request("_co.grida/side-chat/open", open("text"))
            .await;
        assert_eq!(again["result"], text["result"]);
        assert!(worker.requests.is_empty());
        worker.close().await;
    }

    #[tokio::test]
    async fn revising_a_side_message_uses_its_inherited_route_after_the_parent_changes_model() {
        let fixture = Fixture::new(false);
        let mut worker = Worker::start(
            &fixture,
            "fixture-a",
            None,
            vec![
                Reply::Finished("First answer"),
                Reply::Finished("Edited answer"),
            ],
            &[
                "provider/routes",
                "session/selection",
                "side-chat/open",
                "side-chat/close",
                "subagent/create",
            ],
        )
        .await;
        let parent = "side-revision-route";
        let selection = |model: &str| json!({"connectionId":null,"model":model,"effort":"medium"});
        let created = worker.request("_co.grida/session/selection/create", json!({
            "cwd":fixture.primary,"sessionId":parent,"requestId":"create","selection":selection("fixture-b")
        })).await;
        assert_eq!(created["result"]["revision"], 1, "{created}");
        worker.load(&fixture, parent).await;
        let opened = worker
            .request("_co.grida/side-chat/open", json!({"sessionId":parent}))
            .await;
        let side = opened["result"]["sideChatId"].as_str().unwrap();
        let update = worker.request("_co.grida/session/selection/update", json!({
            "cwd":fixture.primary,"sessionId":parent,"expectedRevision":1,"operationId":"switch","selection":selection("fixture-a")
        })).await;
        assert_eq!(update["result"]["revision"], 2, "{update}");
        let submitted = worker
            .request(
                "_co.grida/session/submit",
                super::super::lifecycle::prompt_request(side, "original", "Side question"),
            )
            .await;
        assert_eq!(submitted["result"]["inputId"], "original", "{submitted}");
        let before = worker.idle(side).await;
        let history = worker
            .request("_co.grida/session/history", json!({"sessionId":side}))
            .await;
        let history = &history["result"];
        let revised = worker.request("_co.grida/session/revise", json!({
            "sessionId":side,"requestId":"edit","replacementInputId":"edited",
            "expectedSessionRevision":history["sessionRevision"],"expectedHistory":history["basis"],
            "anchor":history["messages"][0]["anchor"],"prompt":[{"type":"text","text":"Edited question"}]
        })).await;
        assert_eq!(revised["result"]["sessionId"], side, "{revised}");
        let edited = worker
            .wait_for_snapshot(side, |view| {
                view["current"].is_null()
                    && view["latest"]["status"].is_string()
                    && view["latest"]["turnId"] != before["latest"]["turnId"]
            })
            .await;
        assert_eq!(edited["latest"]["status"], "succeeded", "{edited}");
        assert_eq!(worker.requests.len(), 2);
        assert!(
            worker
                .requests
                .iter()
                .all(|request| request["model"] == "fixture-b")
        );
        let nested = worker
            .request("_co.grida/side-chat/open", json!({"sessionId":side}))
            .await;
        assert_eq!(
            nested["error"]["data"], "side_chat_nested_unavailable",
            "{nested}"
        );
        let child = worker
            .request(
                "_co.grida/subagent/create",
                json!({
                    "parentSessionId":side,"requestId":"child","name":"Reader","workTurns":1
                }),
            )
            .await;
        assert_eq!(
            child["error"]["data"], "side_chat_subagents_unavailable",
            "{child}"
        );
        worker.close().await;
    }

    #[tokio::test]
    async fn optional_library_selection_on_a_text_route_accepts_and_replays_the_prompt() {
        use super::super::lifecycle::prompt_request;

        let fixture = Fixture::new(false);
        let mut worker = Worker::start(
            &fixture,
            "fixture-a",
            None,
            vec![Reply::Finished("Text answer")],
            &[
                "provider/routes",
                "session/selection",
                "session/library-selections",
                "session/answer-library-selection",
            ],
        )
        .await;
        let session = "text-route-library";
        let created = worker
            .request(
                "_co.grida/session/selection/create",
                json!({
                    "cwd":fixture.primary,"sessionId":session,"requestId":"create",
                    "selection":{"connectionId":null,"model":"fixture-b","effort":"medium"}
                }),
            )
            .await;
        assert_eq!(created["result"]["revision"], 1, "{created}");
        worker.load(&fixture, session).await;

        let mut prompt = prompt_request(session, "text", "Hello");
        prompt["_meta"] = json!({"co.grida/selectionRevision":1});
        prompt["allowLibrarySelection"] = true.into();
        let accepted = worker
            .request("_co.grida/session/submit", prompt.clone())
            .await;
        assert_eq!(accepted["result"]["inputId"], "text", "{accepted}");
        let settled = worker.idle(session).await;
        assert_eq!(settled["latest"]["status"], "succeeded", "{settled}");
        let replay = worker
            .request("_co.grida/session/submit", prompt.clone())
            .await;
        assert_eq!(replay["result"]["inputId"], "text", "{replay}");
        assert_eq!(worker.requests.len(), 1);
        let request = &worker.requests[0];
        assert_eq!(request["model"], "fixture-b");
        assert!(
            !request["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["function"]["name"] == "design_search")
        );
        prompt["allowLibrarySelection"] = false.into();
        let changed = worker.request("_co.grida/session/submit", prompt).await;
        assert_eq!(
            changed["error"]["data"], "submission_library_selection_changed",
            "{changed}"
        );
        worker.close().await;
    }

    #[tokio::test]
    #[ignore = "requires the current native helper and working Seatbelt or bubblewrap"]
    async fn running_and_queued_turns_keep_the_model_and_permissions_they_were_accepted_with() {
        use super::super::{full_access, lifecycle::prompt_request};

        let fixture = full_access::fixture(true);
        let mut worker = Worker::start(
            &fixture,
            "fixture-a",
            None,
            vec![
                Reply::Tool(
                    "exec_command",
                    r#"{"cmd":"printf captured","access":"read_write"}"#,
                ),
                Reply::Finished("First answer"),
                Reply::Finished("Second answer"),
                Reply::Finished("Third answer"),
            ],
            &[
                "provider/routes",
                "session/selection",
                "session/permission-mode",
                "session/transcript-window",
            ],
        )
        .await;
        let session = "live-settings";
        let select = |model: &str| json!({"connectionId":null,"model":model,"effort":"medium"});
        let input = |id: &str, text: &str, revision: u64| {
            let mut input = prompt_request(session, id, text);
            input["_meta"] = json!({"co.grida/selectionRevision":revision});
            input
        };
        let created = worker.request("_co.grida/session/selection/create", json!({
            "cwd":fixture.primary,"sessionId":session,"requestId":"create","selection":select("fixture-a")
        })).await;
        assert_eq!(created["result"]["revision"], 1, "{created}");
        worker.load(&fixture, session).await;

        // Keep the first response on the supervisor's side until both changes
        // are acknowledged. The provider may open before the submit receipt arrives.
        let id = worker
            .client
            .send("_co.grida/session/submit", input("first", "First input", 1))
            .await;
        let mut accepted = false;
        let mut first_read = None;
        while !accepted || first_read.is_none() {
            let frame = worker.client.read_frame().await;
            if frame["method"].is_null() && frame["id"] == id {
                assert_eq!(frame["result"]["inputId"], "first", "{frame}");
                accepted = true;
            } else if frame["method"] == "_co.grida/provider/exchange"
                && frame["params"]["action"] == "read"
            {
                first_read = Some(frame);
            } else {
                worker.on_frame(frame).await;
            }
        }
        let queued = worker
            .request(
                "_co.grida/session/enqueue",
                input("second", "Second input", 1),
            )
            .await;
        assert_eq!(queued["result"]["disposition"], "queued", "{queued}");
        let model = worker.request("_co.grida/session/selection/update", json!({
            "cwd":fixture.primary,"sessionId":session,"expectedRevision":1,"operationId":"model-b","selection":select("fixture-b")
        })).await;
        assert_eq!(model["result"]["revision"], 2, "{model}");
        let permissions = worker.request("_co.grida/session/permission-mode/update", json!({
            "cwd":fixture.primary,"sessionId":session,"expectedRevision":0,"requestId":"allow-full","mode":"full_access"
        })).await;
        assert_eq!(
            permissions["result"]["mode"], "full_access",
            "{permissions}"
        );
        let queued = worker
            .request(
                "_co.grida/session/enqueue",
                input("third", "Third input", 2),
            )
            .await;
        assert_eq!(queued["result"]["disposition"], "queued", "{queued}");

        let captured = worker
            .request("_co.grida/session/snapshot", json!({"sessionId":session}))
            .await;
        assert_eq!(
            captured["result"]["current"]["modelId"], "fixture-a",
            "{captured}"
        );
        assert_eq!(
            captured["result"]["latest"]["modelId"], "fixture-a",
            "{captured}"
        );

        worker.exchange(first_read.unwrap()).await;
        let settled = worker
            .wait_for_snapshot(session, |view| {
                view["current"].is_null() && view["queuedInputs"] == 0 && view["latest"].is_object()
            })
            .await;
        assert_eq!(settled["latest"]["status"], "succeeded", "{settled}");
        assert_eq!(settled["latest"]["modelId"], "fixture-b", "{settled}");
        let attempts: Vec<_> = worker
            .requests
            .iter()
            .map(|request| {
                let command = request["tools"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|tool| &tool["function"])
                    .find(|tool| tool["name"] == "exec_command")
                    .unwrap();
                let full = command["description"]
                    .as_str()
                    .unwrap()
                    .contains("Full access was explicitly selected");
                (request["model"].as_str().unwrap(), full)
            })
            .collect();
        assert_eq!(
            attempts,
            [
                ("fixture-a", false),
                ("fixture-a", false),
                ("fixture-a", false),
                ("fixture-b", true)
            ]
        );
        let observed = full_access::last_tool(&worker.requests[1]);
        assert_eq!(
            observed["structured"]["completion"]["code"], 0,
            "{observed}"
        );
        assert!(
            matches!(
                observed["structured"]["backend"].as_str(),
                Some("seatbelt" | "bubblewrap")
            ),
            "{observed}"
        );

        worker.updates.clear();
        worker.load(&fixture, session).await;
        let transcript: Vec<_> = worker
            .updates
            .iter()
            .map(|notification| &notification["update"])
            .filter(|update| {
                matches!(
                    update["sessionUpdate"].as_str(),
                    Some("user_message_chunk" | "agent_message_chunk")
                )
            })
            .filter_map(|update| update["content"]["text"].as_str())
            .collect();
        assert_eq!(
            transcript,
            [
                "First input",
                "First answer",
                "Second input",
                "Second answer",
                "Third input",
                "Third answer"
            ]
        );
        let window = "co.grida/session/transcript-window";
        let page = worker.request("session/load",json!({"cwd":fixture.primary,"sessionId":session,"mcpServers":[],"_meta":{window:{"kind":"read","requestId":"captured-models"}}})).await;
        let turns = page["result"]["_meta"][window]["turns"].as_array().unwrap();
        let models: Vec<_> = turns
            .iter()
            .map(|turn| turn["modelId"].as_str().unwrap())
            .collect();
        assert_eq!(models, ["fixture-a", "fixture-a", "fixture-b"]);
        worker.close().await;
    }

    // GRIDA-SEC-004 / GRIDA-SEC-014 — only the destination supplies the connection.
    #[tokio::test]
    async fn saved_chat_overrides_reach_the_receivers_wire_and_sending_preserves_speed() {
        let fixture = Fixture::new(false);
        let cwd = fixture.primary.canonicalize().unwrap();
        let model = "openai/gpt-6.1-sol";
        let mut worker = Worker::start(
            &fixture,
            model,
            Some('a'),
            vec![Reply::Finished("Started."), Reply::Finished("Updated.")],
            &[
                "provider/routes",
                "provider/turn-capabilities",
                "session/selection",
                "session/updates",
                "chat/coordination",
                "chat/routes",
            ],
        )
        .await;
        let peer = |key: &str, write: Value| {
            json!({
                "cwd":cwd,"requestId":key,
                "origin":{"owner":"peer","workspace":cwd,"session":"sender","delivery":key,"temporary":false,"label":"Film master"},
                "write":write
            })
        };
        let mut create = peer(
            "first",
            json!({
                "action":"create","title":"Lighting","message":"Light the sky.",
                "model":model,"reasoningEffort":"high","speed":"fast"
            }),
        );
        let connection = "a".repeat(64);
        create["defaultSelection"] =
            json!({"connectionId":connection,"model":FIRST,"effort":"medium"});
        let ready = worker
            .request("_co.grida/chat/prepare", create.clone())
            .await;
        assert_eq!(ready["result"]["settings"], "applied", "{ready}");
        let session = ready["result"]["threadId"].as_str().unwrap();
        worker.load(&fixture, session).await;
        let accepted = worker.request("_co.grida/chat/commit", create).await;
        assert_eq!(accepted["result"]["status"], "accepted", "{accepted}");
        worker.idle(session).await;
        let send = peer(
            "second",
            json!({
                "action":"send","threadId":session,"message":"Try the evening sky.",
                "model":model,"reasoningEffort":"medium"
            }),
        );
        let updated = worker.request("_co.grida/chat/prepare", send.clone()).await;
        assert_eq!(updated["result"]["settings"], "applied", "{updated}");
        let accepted = worker.request("_co.grida/chat/commit", send).await;
        assert_eq!(accepted["result"]["status"], "accepted", "{accepted}");
        worker.idle(session).await;
        let saved = worker
            .request(
                "_co.grida/session/selection",
                json!({"cwd":cwd,"sessionId":session}),
            )
            .await;
        assert_eq!(
            saved["result"]["selection"],
            json!({
                "connectionId":connection,"model":model,"effort":"medium","speed":"fast"
            })
        );
        assert_eq!(worker.requests.len(), 2);
        for (wire, effort) in worker.requests.iter().zip(["high", "medium"]) {
            assert_eq!(wire["service_tier"], "priority");
            assert_eq!(wire["model"], "gpt-6.1-sol");
            assert_eq!(wire["reasoning"]["effort"], effort);
        }
        worker.close().await;
    }

    #[tokio::test]
    async fn prepared_subscription_delivery_keeps_its_exact_route_after_restart() {
        use agent_kit_core::Fingerprint;

        let fixture = Fixture::new(false);
        let cwd = fixture.primary.canonicalize().unwrap();
        let model = "openai/fixture-delivery-subscription";
        let selector = "fixture-delivery-original";
        let scope = "b".repeat(64);
        let preference = Fingerprint::of(&("desktop-chatgpt-preference-v1", model))
            .unwrap()
            .to_hex();
        let exact = Fingerprint::of(&("desktop-chatgpt-model-chat-v1", &scope, model))
            .unwrap()
            .to_hex();
        let selected = json!({
            "connectionId":preference,"model":model,"effort":"medium","speed":"fast"
        });
        let descriptor = |scope: &str, wire: &str| {
            json!({
                "kind":"chatgpt","model":model,"wireModel":wire,"imageInput":true,
                "endpoint":ENDPOINT,"scope":scope
            })
        };
        let capabilities = &[
            "provider/routes",
            "provider/turn-capabilities",
            "session/selection",
            "chat/coordination",
            "chat/routes",
        ];
        let mutation = json!({
            "cwd":cwd,"requestId":"prepared-subscription",
            "defaultSelection":selected,
            "write":{"action":"create","title":"Original scope","message":"Run the accepted request."}
        });
        let mut first = Worker::start(&fixture, FIRST, Some('a'), vec![], capabilities).await;
        first.catalog_connection = Some(preference.clone());
        let mut authorized = descriptor(&scope, selector);
        authorized["capturedConnectionId"] = json!(exact);
        first.catalog_route = Some(authorized);
        let prepared = first
            .request("_co.grida/chat/prepare", mutation.clone())
            .await;
        assert_eq!(prepared["result"]["settings"], "applied", "{prepared}");
        assert_eq!(prepared["result"]["status"], "prepared", "{prepared}");
        assert!(prepared["result"]["preparedRoute"].is_null());
        let session = prepared["result"]["threadId"].as_str().unwrap();
        assert!(first.requests.is_empty());
        first.close().await;
        let ledger_path = std::fs::read_dir(fixture.state.join("chat-selections"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let prepared_ledger = std::fs::read(&ledger_path).unwrap();

        let mut reopened = Worker::start(
            &fixture,
            FIRST,
            Some('c'),
            vec![Reply::Finished("Finished on the prepared connection.")],
            capabilities,
        )
        .await;
        reopened.load(&fixture, session).await;
        let settings = reopened
            .request(
                "_co.grida/session/selection",
                json!({"cwd":cwd,"sessionId":session}),
            )
            .await;
        assert_eq!(settings["result"]["deliveryPending"], true);
        assert_eq!(settings["result"]["selection"], selected);
        let migration = reopened
            .request(
                "_co.grida/session/selection/update",
                json!({
                    "cwd":cwd,"sessionId":session,"expectedRevision":1,"operationId":"migrate",
                    "selection":selected,"migration":true
                }),
            )
            .await;
        assert_eq!(
            migration["error"]["data"], "chat_selection_delivery_pending",
            "{migration}"
        );

        reopened.catalog_connection = Some(exact.clone());
        for (offered_scope, wire, error) in [
            ("c".repeat(64), selector, "chat_selection_route_changed"),
            (
                scope.clone(),
                "remapped-selector",
                "chat_selection_route_changed",
            ),
        ] {
            reopened.catalog_route = Some(descriptor(&offered_scope, wire));
            let refused = reopened
                .request("_co.grida/chat/commit", mutation.clone())
                .await;
            assert_eq!(refused["result"]["settings"], "applied", "{refused}");
            assert_eq!(refused["result"]["error"], error, "{refused}");
            assert!(reopened.requests.is_empty());
        }
        let receipt = reopened
            .request("_co.grida/chat/receipt", mutation.clone())
            .await;
        assert_eq!(receipt["result"]["settings"], "applied", "{receipt}");
        assert!(receipt["result"]["preparedRoute"].is_null());

        reopened.catalog_route = Some(descriptor(&scope, selector));
        let accepted = reopened
            .request("_co.grida/chat/commit", mutation.clone())
            .await;
        assert_eq!(accepted["result"]["status"], "accepted", "{accepted}");
        assert_eq!(
            reopened.idle(session).await["latest"]["status"],
            "succeeded"
        );
        assert_eq!(reopened.requests.len(), 1);
        assert_eq!(reopened.requests[0]["service_tier"], "priority");
        assert_eq!(reopened.requests[0]["model"], selector);
        let expected = json!({
            "connectionId":exact,"model":model,"retainedWireModel":selector,
            "retainedImageInput":true,"retainedSpeed":"fast"
        });
        assert!(
            reopened.retained_resolutions.len() >= 4
                && reopened
                    .retained_resolutions
                    .iter()
                    .all(|route| route == &expected),
            "{:?}",
            reopened.retained_resolutions
        );
        reopened.close().await;

        // Restore the prepared ledger alone to model an interruption between
        // SQLite input acceptance and acknowledgment of the selection marker.
        // The accepted input and its exact receipt remain in the database.
        std::fs::write(ledger_path, prepared_ledger).unwrap();
        let mut retry = Worker::start(&fixture, FIRST, Some('d'), vec![], capabilities).await;
        retry.load(&fixture, session).await;
        let settings = retry
            .request(
                "_co.grida/session/selection",
                json!({"cwd":cwd,"sessionId":session}),
            )
            .await;
        assert_eq!(settings["result"]["deliveryPending"], true);
        let replay = retry.request("_co.grida/chat/receipt", mutation).await;
        assert_eq!(replay["result"], accepted["result"], "{replay}");
        let migration = retry
            .request(
                "_co.grida/session/selection/update",
                json!({
                    "cwd":cwd,"sessionId":session,"expectedRevision":1,"operationId":"migrate",
                    "selection":selected,"migration":true
                }),
            )
            .await;
        assert_eq!(migration["result"]["revision"], 2, "{migration}");
        assert!(retry.requests.is_empty());
        retry.close().await;
    }

    #[tokio::test]
    async fn subscription_search_streams_activity_then_restores_the_same_cited_answer() {
        use super::super::lifecycle::prompt_request;
        let fixture = Fixture::new(false);
        let model = "openai/gpt-6.1-sol";
        let capabilities = [
            "provider/routes",
            "provider/turn-capabilities",
            "session/selection",
            "session/updates",
            "session/transcript-window",
            "session/activity-order",
        ];
        let reply = Reply::ResponsesEvents(vec![
            json!({"type":"response.web_search_call.searching","item_id":"ws_1"}),
            json!({"type":"response.output_item.done","output_index":1,"item":{"type":"message","id":"msg_1","role":"assistant","status":"completed","phase":"final_answer","content":[{"type":"output_text","text":"Release notes"}]}}),
            json!({"type":"response.completed","response":{"status":"completed","output":[
                {"type":"web_search_call","id":"ws_1","status":"completed","action":{"type":"search","query":"release date"}},
                {"type":"message","id":"msg_1","role":"assistant","status":"completed","phase":"final_answer","content":[{"type":"output_text","text":"Release notes","annotations":[{"type":"url_citation","url":"https://example.org/release","title":"Release notes","start_index":0,"end_index":7}]}]}
            ]}}),
        ]);
        let mut worker =
            Worker::start(&fixture, model, Some('a'), vec![reply], &capabilities).await;
        let session = "search-subscription";
        let created = worker.request("_co.grida/session/selection/create",json!({
            "cwd":fixture.primary,"sessionId":session,"requestId":"create","selection":{"connectionId":"a".repeat(64),"model":model,"effort":"medium","speed":"fast"}
        })).await;
        assert_eq!(created["result"]["revision"], 1, "{created}");
        worker.load(&fixture, session).await;
        let mut input = prompt_request(session, "search", "Find the release notes.");
        input["_meta"] = json!({"co.grida/selectionRevision":1,"co.grida/webSearch":true});
        let accepted = worker.request("_co.grida/session/submit", input).await;
        assert!(accepted.get("error").is_none(), "{accepted}");
        worker.idle(session).await;
        let inspected = worker
            .request(
                "_co.grida/session/input",
                json!({"sessionId":session,"inputId":"search"}),
            )
            .await;
        assert_eq!(
            inspected["result"]["settings"]["webSearch"], true,
            "{inspected}"
        );
        assert!(inspected["result"]["receipt"].get("webSearch").is_none());
        let wire = &worker.requests[0];
        assert_eq!(worker.requests.len(), 1);
        assert_eq!(wire["service_tier"], "priority");
        let tools = wire["tools"].as_array().unwrap();
        assert!(tools.iter().any(|tool| tool["type"] == "function"));
        assert!(tools.contains(&json!({"type":"web_search","external_web_access":true})));
        let assert_evidence = |notifications: &[Value], key: &str| {
            let searches: Vec<_> = notifications
                .iter()
                .filter(|v| v["update"]["title"] == "web_search" && !v["_meta"][key].is_null())
                .collect();
            assert!(!searches.is_empty(), "{notifications:?}");
            let last = searches.last().unwrap();
            assert_eq!(last["_meta"][key]["source"], "provider");
            assert_eq!(last["_meta"][key]["outcome"], "succeeded");
            assert_eq!(last["update"]["rawInput"]["query"], "release date");
            let id = &last["update"]["toolCallId"];
            assert!(
                searches
                    .iter()
                    .all(|item| &item["update"]["toolCallId"] == id)
            );
            let answer = notifications
                .iter()
                .find(|v| v["_meta"][key]["citations"].is_array())
                .expect("a cited answer");
            assert_eq!(answer["update"]["content"]["text"], "Release notes");
            assert_eq!(
                answer["_meta"][key]["citations"],
                json!([{"url":"https://example.org/release","title":"Release notes","startIndex":0,"endIndex":7}])
            );
            id.clone()
        };
        let live_id = assert_evidence(&worker.updates, "co.grida/session/updates");
        worker.close().await;

        let mut restored = Worker::start(&fixture, model, Some('a'), vec![], &capabilities).await;
        let window = "co.grida/session/transcript-window";
        let attached = restored.request("session/load",json!({"cwd":fixture.primary,"sessionId":session,"mcpServers":[],"_meta":{window:{"kind":"attach"}}})).await;
        assert!(attached.get("error").is_none(), "{attached}");
        let page = restored.request("session/load",json!({"cwd":fixture.primary,"sessionId":session,"mcpServers":[],"_meta":{window:{"kind":"read","requestId":"restore"}}})).await;
        assert!(page.get("error").is_none(), "{page}");
        assert_eq!(assert_evidence(&restored.updates, window), live_id);
        assert!(restored.requests.is_empty());
        restored.updates.clear();
        restored.load(&fixture, session).await;
        assert!(
            restored
                .updates
                .iter()
                .any(|frame| frame["update"]["content"]["text"] == "Release notes")
        );
        assert!(
            restored
                .updates
                .iter()
                .all(|frame| frame["update"]["sessionUpdate"] != "tool_call"
                    && !frame.to_string().contains("example.org"))
        );
        restored.close().await;
    }

    enum ReconciliationCase {
        OmittedAnswer,
        TerminalBody,
        ConflictingCall,
    }

    async fn assert_subscription_reconciliation(case: ReconciliationCase) {
        use super::super::lifecycle::prompt_request;
        use agent_kit_core::inference::InferenceStatus;
        use agent_kit_core::messages::{Content, MessagePhase, OutcomeStatus};
        use agent_kit_core::turn::{OperationInput, OperationOutcome};
        use agent_kit_core::{SessionId, TurnId};

        const MODEL: &str = "openai/gpt-6.2-sol";
        const EDIT_ARGUMENTS: &str = r#"{"fx":{"workflow":"image-reference","prompt":"Edit the square","attached_image":true}}"#;
        let after_image = !matches!(case, ReconciliationCase::OmittedAnswer);
        let fixture = if after_image {
            hosted_fx_reference_fixture()
        } else {
            Fixture::new(false)
        };
        let conflict = matches!(case, ReconciliationCase::ConflictingCall);
        let first = if after_image {
            json!({"type":"reasoning","id":"rs_1","summary":[],"encrypted_content":"opaque"})
        } else {
            json!({"type":"message","id":"msg_progress","role":"assistant","status":"completed",
                "phase":"commentary","content":[{"type":"output_text","text":"Checking."}]})
        };
        let text = if after_image {
            "Image saved."
        } else {
            "Ready."
        };
        let final_answer = json!({"type":"message","id":"msg_1","role":"assistant","status":"completed",
            "phase":"final_answer","content":[{"type":"output_text","text":text}]});
        let mut streamed_answer = final_answer.clone();
        if matches!(case, ReconciliationCase::TerminalBody) {
            streamed_answer.as_object_mut().unwrap().remove("content");
        }
        let mut events = vec![
            json!({"type":"response.output_item.done","output_index":0,"item":first}),
            json!({"type":"response.output_item.done","output_index":1,"item":streamed_answer}),
        ];
        let terminal_output = match case {
            ReconciliationCase::OmittedAnswer => json!([first]),
            ReconciliationCase::TerminalBody => json!([first, final_answer]),
            ReconciliationCase::ConflictingCall => {
                events.remove(0);
                let mut pending = json!({"type":"function_call","id":"fc_second","call_id":"call_second",
                    "name":"exec_command","status":"completed","arguments":r#"{"fx":{"workflow":"image-reference","prompt":"Repeat edit","attached_image":true}}"#});
                events.push(
                    json!({"type":"response.output_item.done","output_index":2,"item":pending}),
                );
                pending["arguments"] = json!(
                    r#"{"fx":{"workflow":"image-reference","prompt":"Different edit","attached_image":true}}"#
                );
                json!([
                    {"type":"web_search_call","id":"ws_unverified","status":"completed"},
                    final_answer, pending
                ])
            }
        };
        events.push(json!({"type":"response.completed","response":{"status":"completed","output":terminal_output}}));
        let mut replies = Vec::new();
        if after_image {
            replies.push(Reply::Tool("exec_command", EDIT_ARGUMENTS));
        }
        replies.push(Reply::ResponsesEvents(events));
        let mut capabilities = vec![
            "provider/routes",
            "provider/turn-capabilities",
            "session/selection",
            "session/updates",
        ];
        if after_image {
            capabilities.extend(FX_REFERENCE_CAPABILITIES);
        }
        let mut worker = Worker::start(&fixture, MODEL, Some('a'), replies, &capabilities).await;
        if after_image {
            worker.image_offer =
                Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
            worker.hosted_media.as_mut().unwrap().offer =
                Some(json!({"video":false,"referenceWorkflow":true}));
        }
        let session = "reconcile-subscription";
        let created = worker
            .request(
                "_co.grida/session/selection/create",
                json!({
                    "cwd":fixture.primary,"sessionId":session,"requestId":"create",
                    "selection":{"connectionId":"a".repeat(64),"model":MODEL,"effort":"medium"}
                }),
            )
            .await;
        assert_eq!(created["result"]["revision"], 1, "{created}");
        worker.load(&fixture, session).await;
        let mut input = prompt_request(
            session,
            "input",
            if after_image {
                "Edit the attached square and report the result."
            } else {
                "Report the result."
            },
        );
        input["_meta"] = json!({"co.grida/selectionRevision":1,"co.grida/webSearch":true});
        if after_image {
            input["operatingRegime"] = json!("act");
            add_fx_reference(&mut input);
        }
        let accepted = worker.request("_co.grida/session/submit", input).await;
        let turn = accepted["result"]["turnId"]
            .as_str()
            .unwrap_or_else(|| panic!("{accepted}"));
        let settled = worker.idle(session).await;
        assert_eq!(settled["latest"]["turnId"], turn);
        let attempts = 1 + usize::from(after_image);
        assert_eq!(worker.requests.len(), attempts);
        assert_eq!(worker.image_requests.len(), usize::from(after_image));
        assert_eq!(worker.requests[0]["model"], "gpt-6.2-sol");
        assert!(worker.requests.iter().all(|request| {
            request["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["type"] == "web_search")
        }));
        if after_image {
            assert_fx_attachment_offer(&worker.requests[0], true);
            let continuation = worker.requests[1]["input"].as_array().unwrap();
            let original = continuation
                .iter()
                .find(|item| item["type"] == "function_call")
                .unwrap();
            assert_eq!(original["name"], "exec_command");
            assert_eq!(
                serde_json::from_str::<Value>(original["arguments"].as_str().unwrap()).unwrap(),
                serde_json::from_str::<Value>(EDIT_ARGUMENTS).unwrap()
            );
            let outputs: Vec<_> = continuation
                .iter()
                .filter(|item| item["type"] == "function_call_output")
                .collect();
            assert_eq!(outputs.len(), 1);
            assert_eq!(outputs[0]["call_id"], original["call_id"]);
            assert!(outputs[0]["output"].to_string().contains(RETAINED_FX_IMAGE));
        }
        if conflict {
            let summary = worker
                .request(
                    "_co.grida/session/turn-summary",
                    json!({"sessionId":session,"turnId":turn}),
                )
                .await;
            assert_eq!(
                summary["result"]["toolActivity"]["succeeded"], 1,
                "{summary}"
            );
            assert!(!summary["result"]["text"].as_str().unwrap().contains(text));
            assert!(
                worker
                    .updates
                    .iter()
                    .all(|update| update["update"]["title"] != "web_search")
            );
        }
        worker.close().await;

        let store =
            grida_agent::host::open_store(&fixture.state.join(grida_agent::host::DATABASE_FILE))
                .unwrap();
        let (inferences, tools) = store
            .inspect_turn_with(
                SessionId::new(session).unwrap(),
                TurnId::new(turn).unwrap(),
                |state| {
                    let mut inferences = Vec::new();
                    let mut tools = Vec::new();
                    for operation in state.operations().values() {
                        if let OperationInput::Tool(_) = &operation.record.input {
                            let Some(OperationOutcome::Tool(outcome)) = operation.outcome() else {
                                panic!("tool was not settled");
                            };
                            tools.push(outcome.clone());
                        }
                        if let Some(OperationOutcome::Inference(outcome)) = operation.outcome() {
                            inferences.push(outcome.clone());
                        }
                    }
                    Ok((inferences, tools))
                },
            )
            .await
            .unwrap();
        assert_eq!(inferences.len(), attempts);
        assert_eq!(tools.len(), usize::from(after_image));
        if after_image {
            assert_eq!(tools[0].status, OutcomeStatus::Succeeded);
            assert!(
                serde_json::to_string(&tools[0])
                    .unwrap()
                    .contains(RETAINED_FX_IMAGE)
            );
        }
        if conflict {
            let mut rejected = inferences
                .iter()
                .filter(|outcome| outcome.status != InferenceStatus::Completed);
            let outcome = rejected
                .next()
                .expect("the second inference was interrupted");
            assert!(rejected.next().is_none());
            assert_eq!(outcome.status, InferenceStatus::Interrupted);
            let failure = outcome.failure.as_ref().unwrap();
            assert_eq!(failure.code, "terminal_output_changed");
            assert!(failure.retry.is_none());
            assert_eq!(outcome.messages.len(), 1);
            assert_eq!(outcome.messages[0].phase, Some(MessagePhase::Progress));
            assert_eq!(outcome.messages[0].content, [Content::Text(text.into())]);
            assert_eq!(settled["latest"]["status"], "uncertain");
            return;
        }
        assert!(
            inferences
                .iter()
                .all(|outcome| outcome.status == InferenceStatus::Completed),
            "{:?}",
            inferences
                .iter()
                .filter_map(|outcome| outcome
                    .failure
                    .as_ref()
                    .map(|failure| (failure, outcome.messages.len())))
                .collect::<Vec<_>>()
        );
        assert!(
            inferences
                .iter()
                .flat_map(|outcome| &outcome.messages)
                .any(|message| message.content.contains(&Content::Text(text.into())))
        );
        assert_eq!(settled["latest"]["status"], "succeeded");
    }

    #[tokio::test]
    async fn subscription_reconciles_omitted_finalized_items_with_search_offered() {
        assert_subscription_reconciliation(ReconciliationCase::OmittedAnswer).await;
    }

    #[tokio::test]
    async fn subscription_reconciles_terminal_answer_after_an_image_receipt() {
        assert_subscription_reconciliation(ReconciliationCase::TerminalBody).await;
    }

    #[tokio::test]
    async fn subscription_reconciliation_conflict_keeps_the_image_without_new_tools() {
        assert_subscription_reconciliation(ReconciliationCase::ConflictingCall).await;
    }

    #[tokio::test]
    async fn predictions_resolve_the_economy_model_on_the_selected_subscription_and_use_portable_history()
     {
        use super::super::lifecycle::prompt_request;
        let fixture = Fixture::new(false);
        std::fs::write(
            fixture.primary.join("note.txt"),
            "Use mulberry for the heading.",
        )
        .unwrap();
        let session = "predict-on-selected-subscription";
        let mut worker = Worker::start(
            &fixture,
            FIRST,
            Some('a'),
            vec![
                Reply::Tool("read_file", r#"{"path":"note.txt"}"#),
                Reply::ResponsesSigned("Original response."),
                Reply::Finished("Use the summary."),
                Reply::Finished("A new reply."),
            ],
            &[
                "provider/routes",
                "provider/prediction-route",
                "provider/turn-capabilities",
                "session/selection",
                "session/predict-prompt",
            ],
        )
        .await;
        worker.alternate_account = Some('b');
        let created = worker
            .request(
                "_co.grida/session/selection/create",
                json!({
                    "cwd":fixture.primary,"sessionId":session,"requestId":"create",
                    "selection":{"connectionId":"b".repeat(64),"model":SECOND,"effort":"medium","speed":"fast"}
                }),
            )
            .await;
        assert_eq!(created["result"]["revision"], 1, "{created}");
        worker.load(&fixture, session).await;
        let mut input = prompt_request(session, "source", "Prepare a summary.");
        input["_meta"] = json!({"co.grida/selectionRevision":1,"co.grida/webSearch":true});
        let accepted = worker.request("_co.grida/session/submit", input).await;
        let turn = accepted["result"]["turnId"].as_str().unwrap();
        let before = worker.idle(session).await;
        assert_eq!(worker.requests.len(), 2);
        for foreground in &worker.requests {
            assert_eq!(foreground["service_tier"], "priority");
            assert!(
                foreground["tools"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|tool| tool["type"] == "web_search")
            );
        }
        let request = json!({"sessionId":session,"turnId":turn});
        let source = json!({
            "connectionId": "b".repeat(64), "model": SECOND,
            "purpose": "composerPrediction", "sourceRouteId": worker.alternate_route.as_ref().unwrap()
        });
        let offer = |model: &str, account: char| {
            json!({"kind":"chatgpt","routeId":ECONOMY_ROUTE,"model":model,
                "endpoint":ENDPOINT,"scope":account.to_string().repeat(64)})
        };
        worker.alternate_account = Some('c');
        let refused = worker
            .request("_co.grida/session/predict-prompt", request.clone())
            .await;
        assert!(
            refused["error"].is_null() && refused["result"]["text"].is_null(),
            "{refused}"
        );
        assert_eq!(worker.requests.len(), 2);
        worker.alternate_account = Some('b');
        for denied in [
            None,
            Some(offer(ECONOMY_MODEL, 'c')),
            Some(offer(SECOND, 'b')),
        ] {
            worker.prediction_route = Some((source.clone(), denied));
            let skipped = worker
                .request("_co.grida/session/predict-prompt", request.clone())
                .await;
            assert!(
                skipped["error"].is_null() && skipped["result"]["text"].is_null(),
                "{skipped}"
            );
            assert!(skipped["result"].get("modelId").is_none(), "{skipped}");
            assert_eq!(
                worker.requests.len(),
                2,
                "unavailable, foreign and premium offers spend nothing"
            );
        }
        worker.prediction_route = Some((source, Some(offer(ECONOMY_MODEL, 'b'))));
        let prediction = worker
            .request("_co.grida/session/predict-prompt", request.clone())
            .await;
        let result = &prediction["result"];
        assert_eq!(result["text"], "Use the summary.", "{prediction}");
        assert_eq!(result["modelId"], ECONOMY_MODEL);
        assert!(result.get("gatewayBilling").is_none());
        let counts = result["tokenUsage"]["reported"].as_array().unwrap();
        for (category, tokens) in [("input", "5"), ("output", "3")] {
            assert!(
                counts
                    .iter()
                    .any(|row| row["category"] == category && row["tokens"] == tokens),
                "{counts:?}"
            );
        }
        assert!(!counts.iter().any(|row| row["category"] == "cached_input"));
        assert_eq!(worker.requests.len(), 3);
        let wire = &worker.requests[2];
        assert!(wire.get("service_tier").is_none());
        assert_eq!(
            wire["model"],
            ECONOMY_MODEL.strip_prefix("openai/").unwrap()
        );
        assert!(
            wire["tools"].is_null() || wire["tools"] == json!([]),
            "{wire}"
        );
        let context = wire["input"].to_string();
        assert!(
            context.contains("Original response.")
                && context.contains("Prepare a summary.")
                && context.contains("Earlier tool call (history only)")
                && context.contains("Use mulberry for the heading.")
                && !context.contains("encrypted_content")
                && !context.contains("private-openai"),
            "{context}"
        );
        let duplicate = worker
            .request("_co.grida/session/predict-prompt", request)
            .await;
        assert!(
            duplicate["error"].is_null()
                && duplicate["result"]["text"].is_null()
                && duplicate["result"]["modelId"].is_null()
        );
        assert_eq!(worker.requests.len(), 3);
        assert_eq!(worker.idle(session).await, before);
        let mut second = prompt_request(session, "second", "Review the summary.");
        second["_meta"] = json!({"co.grida/selectionRevision":1});
        let accepted = worker.request("_co.grida/session/submit", second).await;
        let turn = accepted["result"]["turnId"].as_str().unwrap();
        worker.idle(session).await;
        assert_eq!(
            worker.requests[3]["model"],
            SECOND.strip_prefix("openai/").unwrap()
        );
        assert!(
            worker.requests[3]["input"]
                .to_string()
                .contains("encrypted_content")
        );
        let changed = worker.request("_co.grida/session/selection/update", json!({
            "cwd":fixture.primary,"sessionId":session,"expectedRevision":1,"operationId":"switch",
            "selection":{"connectionId":"a".repeat(64),"model":FIRST,"effort":"medium"}
        })).await;
        assert_eq!(changed["result"]["revision"], 2, "{changed}");
        let stale = worker
            .request(
                "_co.grida/session/predict-prompt",
                json!({"sessionId":session,"turnId":turn}),
            )
            .await;
        assert!(
            stale["error"].is_null() && stale["result"]["text"].is_null(),
            "{stale}"
        );
        assert_eq!(worker.requests.len(), 4);
        worker.close().await;
    }

    #[tokio::test]
    async fn a_subscription_prediction_requires_its_route_offer_and_preserves_same_model_reasoning()
    {
        for (model, negotiate) in [(FIRST, false), (ECONOMY_MODEL, true)] {
            let fixture = Fixture::new(false);
            let mut capabilities = vec!["provider/routes", "session/predict-prompt"];
            let mut replies = vec![Reply::ResponsesSigned("Original response.")];
            if negotiate {
                capabilities.push("provider/prediction-route");
                replies.push(Reply::Finished("Review the summary."));
            }
            let mut worker =
                Worker::start(&fixture, model, Some('a'), replies, &capabilities).await;
            let created = worker
                .request(
                    "session/new",
                    json!({"cwd":fixture.primary,"mcpServers":[]}),
                )
                .await;
            let session = created["result"]["sessionId"].as_str().unwrap();
            let reply = worker.request("session/prompt", json!({"sessionId":session,"prompt":[{"type":"text","text":"Prepare a summary."}]})).await;
            assert_eq!(reply["result"]["stopReason"], "end_turn", "{reply}");
            let snapshot = worker.idle(session).await;
            if negotiate {
                worker.prediction_route = Some((
                    json!({"connectionId":null,"model":model,"purpose":"composerPrediction"}),
                    Some(json!({"kind":"launch","routeId":LAUNCH_ROUTE,"model":model})),
                ));
            }
            let request = json!({"sessionId":session,"turnId":snapshot["latest"]["turnId"]});
            let prediction = worker
                .request("_co.grida/session/predict-prompt", request)
                .await;
            let result = &prediction["result"];
            assert!(prediction["error"].is_null(), "{prediction}");
            if negotiate {
                assert_eq!(result["text"], "Review the summary.", "{prediction}");
                assert_eq!(result["modelId"], ECONOMY_MODEL);
                assert_eq!(worker.requests.len(), 2);
                let context = worker.requests[1]["input"].to_string();
                assert!(
                    context.contains("Original response.") && context.contains("encrypted_content"),
                    "{context}"
                );
            } else {
                assert!(
                    result["text"].is_null() && result["modelId"].is_null(),
                    "{prediction}"
                );
                assert_eq!(worker.requests.len(), 1);
            }
            worker.close().await;
        }
    }

    #[tokio::test]
    async fn archiving_a_chat_during_prediction_route_resolution_prevents_dispatch() {
        let fixture = Fixture::new(false);
        let mut worker = Worker::start(
            &fixture,
            FIRST,
            Some('a'),
            vec![Reply::Finished("I prepared the outline.")],
            &[
                "provider/prediction-route",
                "session/predict-prompt",
                "session/organize",
            ],
        )
        .await;
        let created = worker
            .request(
                "session/new",
                json!({"cwd":fixture.primary,"mcpServers":[]}),
            )
            .await;
        let session = created["result"]["sessionId"].as_str().unwrap();
        worker.prompt(session, "Prepare the outline.").await;
        let snapshot = worker.idle(session).await;

        let prediction = worker
            .client
            .send(
                "_co.grida/session/predict-prompt",
                json!({"sessionId":session,"turnId":snapshot["latest"]["turnId"]}),
            )
            .await;
        let resolve = worker.client.read_reply().await;
        assert_eq!(resolve["method"], "_co.grida/provider/resolve");
        assert_eq!(
            resolve["params"],
            json!({"connectionId":null,"model":FIRST,"purpose":"composerPrediction"})
        );

        let archived = worker
            .request(
                "_co.grida/session/organize",
                json!({"sessionId":session,"revision":0,"title":null,"archived":true}),
            )
            .await;
        assert_eq!(archived["result"]["archived"], true, "{archived}");
        worker
            .client
            .respond(
                &resolve["id"],
                json!({
                    "kind": "chatgpt", "model": ECONOMY_MODEL, "routeId": ECONOMY_ROUTE,
                    "endpoint": ENDPOINT, "scope": "a".repeat(64)
                }),
            )
            .await;
        let skipped = worker.client.read_reply().await;
        assert_eq!(
            skipped["id"], prediction,
            "archiving must prevent a provider exchange, received {}",
            skipped["method"]
        );
        assert!(
            skipped["error"].is_null()
                && skipped["result"]["text"].is_null()
                && skipped["result"]["modelId"].is_null(),
            "{skipped}"
        );
        worker.close().await;
    }

    #[tokio::test]
    async fn resuming_a_captured_model_after_restart_requires_its_original_subscription_account() {
        use super::super::lifecycle::{prompt_request, task_basis};
        let fixture = Fixture::new(false);
        let session = "captured-subscription";
        let capabilities = &["provider/routes", "session/selection"];
        let mut first = Worker::start(
            &fixture,
            FIRST,
            Some('a'),
            vec![Reply::Hold("Before pause")],
            capabilities,
        )
        .await;
        first.alternate_account = Some('b');
        let created = first
            .request(
                "_co.grida/session/selection/create",
                json!({
                    "cwd":fixture.primary,"sessionId":session,"requestId":"create",
                    "selection":{"connectionId":"b".repeat(64),"model":SECOND,"effort":"medium"}
                }),
            )
            .await;
        assert_eq!(created["result"]["revision"], 1, "{created}");
        first.load(&fixture, session).await;
        let mut input = prompt_request(session, "held", "Hold this turn.");
        input["_meta"] = json!({"co.grida/selectionRevision":1});
        let accepted = first.request("_co.grida/session/submit", input).await;
        let turn = accepted["result"]["turnId"]
            .as_str()
            .unwrap_or_else(|| panic!("{accepted}"));
        let retained = first.pause_dispatched(session, turn).await;
        first.close().await;

        let mut reopened = Worker::start(
            &fixture,
            FIRST,
            Some('a'),
            vec![Reply::Finished("Resumed original turn")],
            capabilities,
        )
        .await;
        reopened.alternate_account = Some('c');
        reopened.load(&fixture, session).await;
        let resume = json!({
            "task":task_basis(&retained,session,"resume"),
            "expectedEpoch":retained["current"]["epoch"],
            "expectedJournalPosition":retained["current"]["journalPosition"]
        });
        let refused = reopened
            .request("_co.grida/session/resume", resume.clone())
            .await;
        assert_eq!(
            refused["error"]["data"], "session_active_route_changed",
            "{refused}"
        );
        assert!(reopened.requests.is_empty());
        let unchanged = reopened
            .request("_co.grida/session/snapshot", json!({"sessionId":session}))
            .await;
        assert_eq!(unchanged["result"]["current"], retained["current"]);

        // This receipt predates wireModel. Even a supervisor for the right account
        // must recover its historical selector when upgrading to explicit bindings.
        let binding = |wire: &str| {
            json!({
                "kind":"chatgpt","model":SECOND,"wireModel":wire,"imageInput":true,
                "endpoint":ENDPOINT,"scope":"b".repeat(64)
            })
        };
        reopened.catalog_route = Some(binding("fixture-remapped-model"));
        let remapped = reopened
            .request("_co.grida/session/resume", resume.clone())
            .await;
        assert_eq!(
            remapped["error"]["data"], "session_active_route_changed",
            "{remapped}"
        );
        assert!(reopened.requests.is_empty());
        assert!(reopened.retained_resolutions.is_empty());

        reopened.catalog_route = Some(binding(SECOND.strip_prefix("openai/").unwrap()));
        let resumed = reopened.request("_co.grida/session/resume", resume).await;
        assert_eq!(resumed["result"]["turn"]["turnId"], turn, "{resumed}");
        assert_eq!(
            reopened.idle(session).await["latest"]["status"],
            "succeeded"
        );
        assert_eq!(reopened.requests.len(), 1);
        assert_eq!(
            reopened.requests[0]["model"],
            SECOND.strip_prefix("openai/").unwrap()
        );
        reopened.close().await;
    }

    #[tokio::test]
    async fn catalog_selectors_survive_queue_and_restart_and_remaps_require_the_original_selector()
    {
        use super::super::lifecycle::{prompt_request, task_basis};
        use agent_kit_core::Fingerprint;
        let fixture = Fixture::new(false);
        let session = "catalog-queue";
        let model = "openai/fixture-new-public-model";
        let wire = "fixture-subscription-revision";
        let account = "b".repeat(64);
        let preference = Fingerprint::of(&("desktop-chatgpt-preference-v1", model))
            .unwrap()
            .to_hex();
        let exact = Fingerprint::of(&("desktop-chatgpt-model-chat-v1", &account, model))
            .unwrap()
            .to_hex();
        let descriptor = |selector: &str| {
            json!({
                "kind":"chatgpt","model":model,"wireModel":selector,"imageInput":true,
                "endpoint":ENDPOINT,"scope":account,"capturedConnectionId":exact
            })
        };
        let input = |id: &str| {
            let mut request = prompt_request(session, id, "Use the accepted model.");
            request["_meta"] = json!({"co.grida/selectionRevision":1});
            request
        };
        let capabilities = &[
            "provider/routes",
            "session/selection",
            "provider/turn-capabilities",
        ];
        let mut first = Worker::start(
            &fixture,
            FIRST,
            Some('a'),
            vec![Reply::Hold("Before pause")],
            capabilities,
        )
        .await;
        first.catalog_route = Some(descriptor(wire));
        let created = first
            .request(
                "_co.grida/session/selection/create",
                json!({
                    "cwd":fixture.primary,"sessionId":session,"requestId":"create",
                    "selection":{"connectionId":preference,"model":model,"effort":"medium","speed":"fast"}
                }),
            )
            .await;
        assert_eq!(created["result"]["revision"], 1, "{created}");
        first.load(&fixture, session).await;
        let accepted = first
            .request("_co.grida/session/submit", input("held"))
            .await;
        let turn = accepted["result"]["turnId"]
            .as_str()
            .unwrap_or_else(|| panic!("{accepted}"));
        let queued = first
            .request("_co.grida/session/enqueue", input("queued"))
            .await;
        assert_eq!(queued["result"]["disposition"], "queued", "{queued}");
        let paused = first.pause_dispatched(session, turn).await;
        assert_eq!(paused["current"]["modelId"], model);
        assert_eq!(first.requests[0]["model"], wire);
        first.close().await;

        let mut reopened = Worker::start(
            &fixture,
            FIRST,
            Some('a'),
            vec![
                Reply::Finished("Original turn resumed"),
                Reply::Finished("Queued turn finished"),
            ],
            capabilities,
        )
        .await;
        reopened.catalog_connection = Some(exact.clone());
        reopened.catalog_route = Some(descriptor("fixture-remapped"));
        reopened.load(&fixture, session).await;
        let resume = json!({
            "task":task_basis(&paused,session,"resume"),"expectedEpoch":paused["current"]["epoch"],
            "expectedJournalPosition":paused["current"]["journalPosition"]
        });
        let refused = reopened
            .request("_co.grida/session/resume", resume.clone())
            .await;
        assert_eq!(
            refused["error"]["data"], "session_active_route_changed",
            "{refused}"
        );
        assert!(reopened.requests.is_empty());
        assert!(!reopened.retained_resolutions.is_empty());
        let mut changed_image = descriptor(wire);
        changed_image["imageInput"] = false.into();
        reopened.catalog_route = Some(changed_image);
        let refused = reopened
            .request("_co.grida/session/resume", resume.clone())
            .await;
        assert_eq!(
            refused["error"]["data"], "session_active_route_changed",
            "{refused}"
        );
        assert!(reopened.requests.is_empty());

        reopened.catalog_route = Some(descriptor(wire));
        let resumed = reopened.request("_co.grida/session/resume", resume).await;
        assert_eq!(resumed["result"]["turn"]["turnId"], turn, "{resumed}");
        let settled = reopened
            .wait_for_snapshot(session, |view| {
                view["current"].is_null()
                    && view["queuedInputs"] == 0
                    && view["latest"]["turnId"] != turn
                    && view["latest"]["status"] == "succeeded"
            })
            .await;
        assert_eq!(settled["latest"]["modelId"], model);
        assert_eq!(reopened.requests.len(), 2);
        assert!(
            reopened
                .requests
                .iter()
                .all(|request| request["model"] == wire)
        );
        let expected = json!({"connectionId":exact,"model":model,"retainedWireModel":wire,"retainedImageInput":true,"retainedSpeed":"fast"});
        assert!(
            reopened
                .retained_resolutions
                .iter()
                .all(|params| params == &expected),
            "{:?}",
            reopened.retained_resolutions
        );
        assert!(
            reopened
                .requests
                .iter()
                .all(|body| body["service_tier"] == "priority")
        );
        reopened.close().await;
    }

    #[tokio::test]
    async fn catalog_byok_selection_serializes_its_provider_selector_and_keeps_the_public_id() {
        use super::super::lifecycle::prompt_request;
        let fixture = Fixture::new(false);
        let credentials = tempfile::tempdir().unwrap();
        let home = credentials.path().canonicalize().unwrap();
        grida_auth::ProviderStore::new(home.clone())
            .unwrap()
            .set("openrouter", "fixture-key")
            .unwrap();
        let model = "example/fixture-public-model";
        let wire = "provider/fixture-wire-id";
        let session = "catalog-byok";
        let mut worker = Worker::start(
            &fixture,
            "fixture-a",
            None,
            vec![Reply::Finished("Finished")],
            &["provider/routes", "session/selection"],
        )
        .await;
        worker.alternate_key = Some((home.clone(), "fixture-key"));
        worker.catalog_route = Some(
            json!({"kind":"http","model":model,"wireModel":wire,"imageInput":false,
            "protocol":"openai-compatible","endpoint":"https://openrouter.ai/api/v1","credentialHome":home}),
        );
        let created = worker
            .request(
                "_co.grida/session/selection/create",
                json!({
                    "cwd":fixture.primary,"sessionId":session,"requestId":"create",
                    "selection":{"connectionId":"b".repeat(64),"model":model,"effort":"medium"}
                }),
            )
            .await;
        assert_eq!(created["result"]["revision"], 1, "{created}");
        worker.load(&fixture, session).await;
        let mut request = prompt_request(session, "accepted", "Use the selected provider model.");
        request["_meta"] = json!({"co.grida/selectionRevision":1});
        let accepted = worker.request("_co.grida/session/submit", request).await;
        assert!(accepted["result"]["turnId"].is_string(), "{accepted}");
        let settled = worker.idle(session).await;
        assert_eq!(settled["latest"]["status"], "succeeded", "{settled}");
        assert_eq!(settled["latest"]["modelId"], model);
        assert_eq!(worker.requests[0]["model"], wire);
        worker.close().await;
    }

    #[tokio::test]
    async fn a_rotated_named_key_dispatches_new_inputs_but_cannot_resume_the_old_turn() {
        assert_rotated_key_is_refused(false).await;
    }

    #[tokio::test]
    async fn openai_project_dispatches_the_selected_wire_model_and_keeps_key_continuity() {
        assert_rotated_key_is_refused(true).await;
    }

    #[tokio::test]
    async fn switching_funding_for_the_same_model_preserves_already_queued_project_work() {
        use super::super::lifecycle::prompt_request;
        let fixture = Fixture::new(false);
        let credentials = tempfile::tempdir().unwrap();
        let home = credentials.path().canonicalize().unwrap();
        grida_auth::ProviderStore::new(home.clone())
            .unwrap()
            .set("desktop-openai-project-credential", "fixture-project-key")
            .unwrap();
        let session = "funding-switch";
        let project = "b".repeat(64);
        let subscription = "a".repeat(64);
        let wire_model = "fixture-project-wire";
        let capabilities = &["provider/routes", "session/selection"];
        let mut worker = Worker::start(
            &fixture,
            FIRST,
            Some('a'),
            vec![
                Reply::Finished("First project turn"),
                Reply::Finished("Queued project turn"),
                Reply::Finished("Subscription turn"),
            ],
            capabilities,
        )
        .await;
        worker.alternate_key = Some((home.clone(), "fixture-project-key"));
        worker.catalog_connection = Some(project.clone());
        worker.catalog_route = Some(json!({
            "kind":"http","model":FIRST,"wireModel":wire_model,"imageInput":false,
            "endpoint":"https://api.openai.com/v1","protocol":"responses","credentialHome":home
        }));
        let selection =
            |connection: &str| json!({"connectionId":connection,"model":FIRST,"effort":"medium"});
        let created = worker
            .request(
                "_co.grida/session/selection/create",
                json!({
                    "cwd":fixture.primary,"sessionId":session,
                    "requestId":"create","selection":selection(&project)
                }),
            )
            .await;
        assert_eq!(created["result"]["revision"], 1, "{created}");
        worker.load(&fixture, session).await;
        let input = |id: &str, revision: u64| {
            let mut request = prompt_request(session, id, "Use the accepted connection.");
            request["_meta"] = json!({"co.grida/selectionRevision":revision});
            request
        };
        let submit = worker
            .client
            .send("_co.grida/session/submit", input("first", 1))
            .await;
        let mut accepted = false;
        let mut first_read = None;
        while !accepted || first_read.is_none() {
            let frame = worker.client.read_frame().await;
            if frame["method"].is_null() && frame["id"] == submit {
                assert!(frame["result"]["turnId"].is_string(), "{frame}");
                accepted = true;
            } else if frame["method"] == "_co.grida/provider/exchange"
                && frame["params"]["action"] == "read"
            {
                first_read = Some(frame);
            } else {
                worker.on_frame(frame).await;
            }
        }
        let queued = worker
            .request("_co.grida/session/enqueue", input("project", 1))
            .await;
        assert_eq!(queued["result"]["disposition"], "queued", "{queued}");
        let changed = worker
            .request(
                "_co.grida/session/selection/update",
                json!({
                    "cwd":fixture.primary,"sessionId":session,"expectedRevision":1,
                    "operationId":"switch","selection":selection(&subscription)
                }),
            )
            .await;
        assert_eq!(changed["result"]["revision"], 2, "{changed}");
        let queued = worker
            .request("_co.grida/session/enqueue", input("subscription", 2))
            .await;
        assert_eq!(queued["result"]["disposition"], "queued", "{queued}");
        worker.on_frame(first_read.unwrap()).await;
        let settled = worker
            .wait_for_snapshot(session, |view| {
                view["current"].is_null() && view["queuedInputs"] == 0
            })
            .await;
        assert_eq!(settled["latest"]["status"], "succeeded");
        assert_eq!(settled["latest"]["modelId"], FIRST);
        let selectors: Vec<_> = worker
            .requests
            .iter()
            .map(|request| request["model"].as_str().unwrap())
            .collect();
        assert_eq!(
            selectors,
            [
                wire_model,
                wire_model,
                FIRST.strip_prefix("openai/").unwrap()
            ]
        );
        worker.close().await;
    }

    async fn assert_rotated_key_is_refused(openai_project: bool) {
        use super::super::lifecycle::{prompt_request, task_basis};
        let fixture = Fixture::new(false);
        let credentials = tempfile::tempdir().unwrap();
        let home = credentials.path().canonicalize().unwrap();
        let store = grida_auth::ProviderStore::new(home.clone()).unwrap();
        let (key_id, model, wire_model) = if openai_project {
            store.set("openai", "fixture-legacy-openai-key").unwrap();
            (
                "desktop-openai-project-credential",
                "openai/fixture-public-model",
                "fixture-openai-wire-model",
            )
        } else {
            ("fixture-byok", "fixture-b", "fixture-b")
        };
        let configure = |worker: &mut Worker, key| {
            worker.alternate_key = Some((home.clone(), key));
            if openai_project {
                worker.catalog_route = Some(json!({
                    "kind":"http","model":model,"wireModel":wire_model,"imageInput":false,
                    "endpoint":"https://api.openai.com/v1","protocol":"responses","credentialHome":home
                }));
            }
        };
        let session = "old-byok";
        let capabilities = &["provider/routes", "session/selection"];
        let selection = |session: &str| {
            json!({
                "cwd":fixture.primary,"sessionId":session,"requestId":"create",
                "selection":{"connectionId":"b".repeat(64),"model":model,"effort":"medium"}
            })
        };
        let input = |session: &str| {
            let mut input = prompt_request(session, "input", "Run the selected model.");
            input["_meta"] = json!({"co.grida/selectionRevision":1});
            input
        };
        store.set(key_id, "fixture-old-key").unwrap();
        let mut worker = Worker::start(
            &fixture,
            "fixture-a",
            None,
            vec![Reply::Hold("Before pause")],
            capabilities,
        )
        .await;
        configure(&mut worker, "fixture-old-key");
        let created = worker
            .request("_co.grida/session/selection/create", selection(session))
            .await;
        assert_eq!(created["result"]["revision"], 1, "{created}");
        worker.load(&fixture, session).await;
        let accepted = worker
            .request("_co.grida/session/submit", input(session))
            .await;
        let turn = accepted["result"]["turnId"]
            .as_str()
            .unwrap_or_else(|| panic!("{accepted}"));
        let paused = worker.pause_dispatched(session, turn).await;
        assert_eq!(worker.requests[0]["model"], wire_model);
        assert_eq!(paused["current"]["modelId"], model);
        worker.close().await;

        let resume = json!({
            "task":task_basis(&paused,session,"resume"),
            "expectedEpoch":paused["current"]["epoch"],
            "expectedJournalPosition":paused["current"]["journalPosition"]
        });
        if openai_project {
            store.remove(key_id).unwrap();
            let mut worker = Worker::start(&fixture, "fixture-a", None, vec![], capabilities).await;
            configure(&mut worker, "fixture-old-key");
            worker.load(&fixture, session).await;
            let missing = worker
                .request("_co.grida/session/resume", resume.clone())
                .await;
            assert_eq!(
                missing["error"]["data"], "provider_credential_unavailable",
                "{missing}"
            );
            assert!(worker.requests.is_empty());
            worker.close().await;
        }

        store.set(key_id, "fixture-new-key").unwrap();
        let mut worker = Worker::start(
            &fixture,
            "fixture-a",
            None,
            vec![Reply::Finished("New key accepted.")],
            capabilities,
        )
        .await;
        configure(&mut worker, "fixture-new-key");
        worker.load(&fixture, session).await;
        let refuse = worker.request("_co.grida/session/resume", resume).await;
        assert_eq!(
            refuse["error"]["data"], "session_active_route_changed",
            "{refuse}"
        );
        assert!(worker.requests.is_empty());
        let fresh = "fresh-byok";
        let created = worker
            .request("_co.grida/session/selection/create", selection(fresh))
            .await;
        assert_eq!(created["result"]["revision"], 1, "{created}");
        worker.load(&fixture, fresh).await;
        let accepted = worker
            .request("_co.grida/session/submit", input(fresh))
            .await;
        assert!(accepted["result"]["turnId"].is_string(), "{accepted}");
        let latest = worker.idle(fresh).await["latest"].clone();
        assert_eq!(latest["status"], "succeeded");
        assert_eq!(latest["modelId"], model);
        assert_eq!(worker.requests.len(), 1);
        assert_eq!(worker.requests[0]["model"], wire_model);
        worker.close().await;
    }

    #[tokio::test]
    async fn subscription_selected_jpeg_and_webp_tool_supply_actual_pixels_without_output_cap() {
        use image::{DynamicImage, ImageBuffer, ImageFormat, Rgb};
        use sha2::{Digest, Sha256};
        use std::io::Cursor;
        fn encoded(format: ImageFormat, color: [u8; 3]) -> Vec<u8> {
            let image = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(9, 6, Rgb(color)));
            let mut bytes = Cursor::new(Vec::new());
            image.write_to(&mut bytes, format).unwrap();
            bytes.into_inner()
        }
        fn images(value: &Value, output: &mut Vec<Vec<u8>>) {
            match value {
                Value::String(text) => {
                    if let Some(data) = text.strip_prefix("data:image/png;base64,") {
                        output.push(STANDARD.decode(data).unwrap());
                    }
                }
                Value::Array(values) => {
                    for value in values {
                        images(value, output);
                    }
                }
                Value::Object(fields) => {
                    for value in fields.values() {
                        images(value, output);
                    }
                }
                _ => {}
            }
        }
        let fixture = Fixture::new(false);
        let selected = fixture.primary.join("original.jpg");
        let original = encoded(ImageFormat::Jpeg, [210, 30, 15]);
        std::fs::write(&selected, &original).unwrap();
        std::fs::write(
            fixture.primary.join("tool.webp"),
            encoded(ImageFormat::WebP, [15, 210, 30]),
        )
        .unwrap();
        let mut worker = Worker::open(
            &fixture,
            "openai/gpt-6.1-sol",
            'a',
            vec![
                Reply::Tool("view_image", r#"{"path":"tool.webp"}"#),
                Reply::Finished("Observed the eager red image and tool's green image."),
            ],
        )
        .await;
        let created = worker
            .request(
                "session/new",
                json!({"cwd":fixture.primary,"mcpServers":[]}),
            )
            .await;
        let session = created["result"]["sessionId"].as_str().unwrap();
        let digest: [u8; 32] = Sha256::digest(&original).into();
        let accepted = worker.request("_co.grida/session/submit", json!({
            "sessionId":session,"inputId":"subscription-image",
            "prompt":[{"type":"text","text":"Describe this and inspect tool.webp."}],
            "selectedImage":{"path":selected,"sha256":digest,"name":"original.jpg","source":"disk"},
        })).await;
        assert!(accepted["result"].is_object(), "{accepted}");
        assert_eq!(worker.idle(session).await["latest"]["status"], "succeeded");
        assert_eq!(worker.requests.len(), 2);
        let first = &worker.requests[0];
        assert!(first.get("max_output_tokens").is_none());
        assert_eq!(first["store"], false);
        assert!(
            first["input"]
                .to_string()
                .contains(selected.to_str().unwrap())
        );
        assert!(
            first["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["name"] == "view_image")
        );
        let mut first_images = Vec::new();
        images(first, &mut first_images);
        assert_eq!(first_images.len(), 1);
        let first_pixels = image::load_from_memory(&first_images[0]).unwrap().to_rgb8();
        assert!(first_pixels.get_pixel(0, 0)[0] > 190);
        let mut next_images = Vec::new();
        images(&worker.requests[1], &mut next_images);
        assert!(next_images.iter().any(|bytes| {
            image::load_from_memory(bytes)
                .unwrap()
                .to_rgb8()
                .get_pixel(0, 0)[1]
                > 190
        }));
        assert!(
            worker.requests[1]["input"]
                .to_string()
                .contains("Viewed image/webp tool.webp")
        );
        worker.load(&fixture, session).await;
        let attached = worker
            .updates
            .iter()
            .map(|notification| &notification["update"])
            .find(|update| {
                update["sessionUpdate"] == "user_message_chunk"
                    && update["content"]["type"] == "resource_link"
                    && update["content"]["mimeType"] == "image/jpeg"
            })
            .unwrap();
        let message = attached["messageId"].clone();
        let uri = attached["content"]["uri"].clone();
        std::fs::remove_file(&selected).unwrap();
        let preview = worker
            .request(
                "_co.grida/session/read-input-image-chunk",
                json!({
                    "sessionId":session,"messageId":message,"attachmentUri":uri,"offset":0,
                }),
            )
            .await;
        assert_eq!(preview["result"]["mimeType"], "image/jpeg", "{preview}");
        assert_eq!(
            STANDARD
                .decode(preview["result"]["data"].as_str().unwrap())
                .unwrap(),
            original
        );
        assert_eq!(worker.requests.len(), 2, "preview starts no inference");
        worker.close().await;
    }

    #[tokio::test]
    async fn every_subscription_model_uses_its_selected_wire_id() {
        for (model, wire) in [
            ("openai/gpt-6.2-sol", "gpt-6.2-sol"),
            ("openai/gpt-6.2-astra", "gpt-6.2-astra"),
            ("openai/gpt-6.1-sol", "gpt-6.1-sol"),
            ("openai/gpt-6-astra", "gpt-6-astra"),
            ("openai/gpt-6.1-terra", "gpt-6.1-terra"),
            ("openai/gpt-6-luna", "gpt-6-luna"),
            ("openai/gpt-6-sol", "gpt-6-sol"),
            ("openai/gpt-5.6-sol", "gpt-5.6-sol"),
            ("openai/gpt-5.6-terra", "gpt-5.6-terra"),
            ("openai/gpt-5.6-luna", "gpt-5.6-luna"),
        ] {
            let fixture = Fixture::new(false);
            let mut worker = Worker::open(
                &fixture,
                model,
                'a',
                vec![Reply::Finished("The selected subscription model replied.")],
            )
            .await;
            let created = worker
                .request(
                    "session/new",
                    json!({"cwd":fixture.primary,"mcpServers":[]}),
                )
                .await;
            let session = created["result"]["sessionId"].as_str().unwrap();
            worker
                .prompt(session, "Use this selected subscription model.")
                .await;
            assert_eq!(worker.requests.len(), 1);
            assert_eq!(worker.requests[0]["model"], wire);
            assert_eq!(worker.requests[0]["reasoning"], json!({"effort":"medium"}));
            worker.close().await;
        }
    }

    #[tokio::test]
    async fn anonymous_supervised_ultra_runs_and_collects_the_real_reviewer() {
        let fixture = Fixture::new(false);
        let next = || {
            Reply::Choose(Box::new(|request| {
                if request["tools"].as_array().is_some_and(|tools| {
                    tools
                        .iter()
                        .any(|tool| tool["function"]["name"] == "collect_review")
                }) {
                    Reply::Tool("collect_review", "{}")
                } else {
                    Reply::Finished("The anonymous reviewer independently checked the result.")
                }
            }))
        };
        let mut worker = Worker::open_route(
            &fixture,
            "fixture-model",
            None,
            vec![
                Reply::Tool(
                    "delegate_review",
                    r#"{"instructions":"Verify the anonymous result independently."}"#,
                ),
                next(),
                next(),
                Reply::Finished("Integrated the anonymous finding."),
            ],
        )
        .await;
        let created = worker
            .request(
                "session/new",
                json!({"cwd":fixture.primary,"mcpServers":[]}),
            )
            .await;
        let session = created["result"]["sessionId"].as_str().unwrap();
        let accepted = worker
            .request(
                "_co.grida/session/submit",
                json!({
                    "sessionId":session,"inputId":"anonymous-ultra","effort":"ultra",
                    "prompt":[{"type":"text","text":"Parent-only anonymous task context."}],
                }),
            )
            .await;
        assert!(accepted.get("error").is_none(), "{accepted}");
        let view = worker.idle(session).await;
        assert_eq!(view["latest"]["status"], "succeeded", "{view}");
        let summary = worker
            .request(
                "_co.grida/session/turn-summary",
                json!({"sessionId":session,"turnId":view["latest"]["turnId"]}),
            )
            .await;
        assert_eq!(
            summary["result"]["reviewFindingsCollected"], true,
            "{summary}"
        );
        assert_eq!(worker.requests.len(), 4);
        let child = worker
            .requests
            .iter()
            .find(|request| {
                !request["tools"].as_array().is_some_and(|tools| {
                    tools
                        .iter()
                        .any(|tool| tool["function"]["name"] == "collect_review")
                })
            })
            .unwrap();
        assert!(
            child["messages"]
                .to_string()
                .contains("Verify the anonymous result independently.")
        );
        assert!(
            !child["messages"]
                .to_string()
                .contains("Parent-only anonymous task context.")
        );
        assert!(
            worker.requests.last().unwrap()["messages"]
                .to_string()
                .contains("The anonymous reviewer independently checked the result.")
        );
        worker.close().await;
    }

    #[tokio::test]
    async fn subscription_ultra_stop_cancels_parent_and_reviewer_and_survives_restart() {
        let fixture = Fixture::new(false);
        let next = || {
            Reply::Choose(Box::new(|request| {
                if request["tools"]
                    .as_array()
                    .is_some_and(|tools| tools.iter().any(|tool| tool["name"] == "collect_review"))
                {
                    Reply::Hold("Parent is still working.")
                } else {
                    Reply::Hold("Reviewer is still working.")
                }
            }))
        };
        let mut worker = Worker::open(
            &fixture,
            FIRST,
            'a',
            vec![
                Reply::Tool(
                    "delegate_review",
                    r#"{"instructions":"Inspect the result independently."}"#,
                ),
                next(),
                next(),
            ],
        )
        .await;
        let created = worker
            .request(
                "session/new",
                json!({"cwd":fixture.primary,"mcpServers":[]}),
            )
            .await;
        let session = created["result"]["sessionId"].as_str().unwrap().to_owned();
        let accepted = worker
            .request(
                "_co.grida/session/submit",
                json!({
                    "sessionId":session,"inputId":"held-ultra","effort":"ultra",
                    "prompt":[{"type":"text","text":"Work until stopped."}],
                }),
            )
            .await;
        assert!(accepted.get("error").is_none(), "{accepted}");
        let snapshot = timeout(WAIT, async {
            loop {
                let view = worker
                    .request("_co.grida/session/snapshot", json!({"sessionId":session}))
                    .await;
                assert!(view.get("error").is_none(), "{view}");
                if worker.requests.len() == 3 {
                    break view["result"].clone();
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(snapshot["current"].is_object());
        let stopped = worker
            .request(
                "_co.grida/session/stop",
                super::super::lifecycle::task_basis(&snapshot, &session, "stop-ultra-review"),
            )
            .await;
        assert!(stopped.get("error").is_none(), "{stopped}");
        let settled = worker.idle(&session).await;
        assert_eq!(settled["latest"]["status"], "cancelled", "{settled}");
        assert!(worker.cancelled >= 2);
        assert_eq!(worker.requests.len(), 3);
        worker.close().await;

        let mut reopened = Worker::open(&fixture, FIRST, 'a', vec![]).await;
        reopened.load(&fixture, &session).await;
        let view = reopened
            .request("_co.grida/session/snapshot", json!({"sessionId":session}))
            .await;
        assert_eq!(view["result"]["latest"]["status"], "cancelled", "{view}");
        assert!(reopened.requests.is_empty());
        reopened.close().await;
    }

    #[tokio::test]
    async fn subscription_ultra_delegates_and_collects_with_no_wire_token_cap() {
        for goal in [false, true] {
            const FINDING: &str = "The independent subscription reviewer verified the result.";
            let fixture = Fixture::new(false);
            let next = || {
                Reply::Choose(Box::new(|request| {
                    if request["tools"].as_array().is_some_and(|tools| {
                        tools.iter().any(|tool| tool["name"] == "collect_review")
                    }) {
                        Reply::Tool("collect_review", "{}")
                    } else {
                        Reply::ResponsesSigned(FINDING)
                    }
                }))
            };
            let mut replies = vec![
                Reply::Tool(
                    "delegate_review",
                    r#"{"instructions":"Verify the result independently."}"#,
                ),
                next(),
                next(),
            ];
            if goal {
                replies.push(Reply::Tool("goal_report", r#"{"report":{"kind":"ready_for_review","summary":"Independent review is ready."}}"#));
            }
            replies.push(Reply::Finished("Integrated the independent finding."));
            let mut birth = Worker::open(&fixture, FIRST, 'a', vec![]).await;
            let created = birth
                .request(
                    "session/new",
                    json!({"cwd":fixture.primary,"mcpServers":[]}),
                )
                .await;
            let session = created["result"]["sessionId"].as_str().unwrap().to_owned();
            birth.close().await;
            let mut worker = Worker::open(&fixture, SECOND, 'a', replies).await;
            worker.load(&fixture, &session).await;
            let mut input = json!({
                "sessionId":session,"inputId":"ultra-review","effort":"ultra","reasoning":"xhigh",
                "prompt":[{"type":"text","text":"Parent-only subscription task context."}],
            });
            if goal {
                input.as_object_mut().unwrap().remove("reasoning");
                input["goal"] = json!({
                    "objective":{"description":"Verify the result","criteria":["The result was checked"]},
                    "allowance":{"work_turns":1,"inference_steps":8},"user_review":true,
                });
            }
            let accepted = worker
                .request(
                    if goal {
                        "_co.grida/goal/start"
                    } else {
                        "_co.grida/session/submit"
                    },
                    input,
                )
                .await;
            assert!(accepted.get("error").is_none(), "{accepted}");
            let view = worker.idle(&session).await;
            assert_eq!(view["latest"]["status"], "succeeded", "{view}");
            let summary = worker
                .request(
                    "_co.grida/session/turn-summary",
                    json!({
                        "sessionId":session,"turnId":view["latest"]["turnId"],
                    }),
                )
                .await;
            assert_eq!(
                summary["result"]["reviewFindingsCollected"], true,
                "{summary}"
            );
            let child = worker
                .requests
                .iter()
                .find(|request| {
                    !request["tools"].as_array().is_some_and(|tools| {
                        tools.iter().any(|tool| tool["name"] == "collect_review")
                    })
                })
                .unwrap();
            assert!(
                child["input"]
                    .to_string()
                    .contains("Verify the result independently.")
            );
            assert!(
                !child["input"]
                    .to_string()
                    .contains("Parent-only subscription task context.")
            );
            assert!(
                worker.requests.last().unwrap()["input"]
                    .to_string()
                    .contains(FINDING)
            );
            if goal {
                let inspected = worker
                    .request("_co.grida/goal/inspect", json!({"sessionId":session}))
                    .await;
                assert!(inspected.get("error").is_none(), "{inspected}");
                assert!(
                    inspected
                        .to_string()
                        .contains("Independent review is ready."),
                    "{inspected}"
                );
            }
            worker.close().await;

            let mut reopened = Worker::open(&fixture, SECOND, 'a', vec![]).await;
            reopened.load(&fixture, &session).await;
            let retained = reopened
                .request(
                    "_co.grida/session/turn-summary",
                    json!({
                        "sessionId":session,"turnId":view["latest"]["turnId"],
                    }),
                )
                .await;
            assert_eq!(
                retained["result"]["reviewFindingsCollected"], true,
                "{retained}"
            );
            assert!(reopened.requests.is_empty());
            reopened.close().await;
        }
    }

    #[tokio::test]
    async fn an_automatic_goal_after_a_model_change_continues_under_its_accepted_route() {
        let fixture = Fixture::new(false);
        let mut birth = Worker::open(&fixture, FIRST, 'a', vec![]).await;
        let created = birth
            .request(
                "session/new",
                json!({"cwd":fixture.primary,"mcpServers":[]}),
            )
            .await;
        let session = created["result"]["sessionId"].as_str().unwrap().to_owned();
        birth.close().await;
        let mut worker = Worker::open(&fixture, SECOND, 'a', vec![
            Reply::Tool("goal_report", r#"{"report":{"kind":"progress","summary":"First part prepared"}}"#),
            Reply::Finished("First goal turn"),
            Reply::Tool("goal_report", r#"{"report":{"kind":"blocked","reason":"needs_input","summary":"Please review the result"}}"#),
            Reply::Finished("Second goal turn"),
        ]).await;
        worker.load(&fixture, &session).await;
        let accepted = worker.request("_co.grida/goal/start", json!({
            "sessionId":session,"inputId":"goal-b",
            "prompt":[{"type":"text","text":"Prepare both parts"}],
            "goal":{"objective":{"description":"Prepare both parts","criteria":["Both parts exist"]},
                "allowance":{"work_turns":2,"inference_steps":4},"automatic":true}
        })).await;
        assert!(accepted.get("error").is_none(), "{accepted}");
        timeout(WAIT, async {
            loop {
                let inspected = worker
                    .request("_co.grida/goal/inspect", json!({"sessionId":session}))
                    .await;
                if inspected["result"]["goal"]["spent"]["work_turns"] == 2
                    && inspected["result"]["goal"]["reservation"].is_null()
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(worker.requests.len(), 4);
        worker.close().await;
        let mut wrong = Worker::open(&fixture, SECOND, 'b', vec![]).await;
        wrong.load(&fixture, &session).await;
        let denied = wrong
            .request("_co.grida/goal/recover", json!({"sessionId":session}))
            .await;
        assert_eq!(
            denied["error"]["data"], "session_goal_route_changed",
            "{denied}"
        );
        assert!(wrong.requests.is_empty());
        wrong.close().await;
        let mut reopened = Worker::open(&fixture, SECOND, 'a', vec![]).await;
        reopened.load(&fixture, &session).await;
        let recovered = reopened
            .request("_co.grida/goal/recover", json!({"sessionId":session}))
            .await;
        assert!(recovered.get("error").is_none(), "{recovered}");
        let blocked = reopened
            .request("_co.grida/session/model-change", json!({"prepare":true}))
            .await;
        assert_eq!(blocked["result"]["blocker"], "unresolved_goal", "{blocked}");
        assert!(reopened.requests.is_empty());
        reopened.close().await;
    }

    #[tokio::test]
    async fn model_changes_keep_tool_history_without_replaying_another_models_private_state() {
        let fixture = Fixture::new(false);
        std::fs::write(fixture.primary.join("note.txt"), "observed fixture note").unwrap();
        let mut first = Worker::open(
            &fixture,
            FIRST,
            'a',
            vec![
                Reply::Tool("read_file", r#"{"path":"note.txt"}"#),
                Reply::ResponsesSigned("First model answer"),
            ],
        )
        .await;
        let created = first
            .request(
                "session/new",
                json!({
                    "cwd":fixture.primary,"mcpServers":[],
                }),
            )
            .await;
        let session = created["result"]["sessionId"].as_str().unwrap().to_owned();
        first.prompt(&session, "Read the note").await;
        assert!(
            first.requests[1]
                .to_string()
                .contains("observed fixture note")
        );
        let original_call = first.requests[1]["input"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["type"] == "function_call")
            .unwrap()
            .clone();
        first.close().await;

        let mut restarted = Worker::open(
            &fixture,
            FIRST,
            'a',
            vec![Reply::ResponsesSigned("Same route answer")],
        )
        .await;
        restarted.load(&fixture, &session).await;
        restarted
            .prompt(&session, "Continue on the same model")
            .await;
        let replayed = &restarted.requests[0]["input"];
        assert!(replayed.as_array().unwrap().contains(&original_call));
        assert!(replayed.to_string().contains(&format!("private-{FIRST}")));
        restarted.close().await;

        let mut changed = Worker::open(
            &fixture,
            SECOND,
            'a',
            vec![
                Reply::Tool("read_file", r#"{"path":"note.txt"}"#),
                Reply::ResponsesSigned("Second model answer"),
            ],
        )
        .await;
        changed.load(&fixture, &session).await;
        changed
            .prompt(&session, "Continue with another model")
            .await;
        let portable = &changed.requests[0]["input"];
        let text = portable.to_string();
        for fact in [
            "First model answer",
            "Same route answer",
            "Earlier tool call (history only)",
            "Earlier tool result (history only)",
            "read_file",
            "note.txt",
            "observed fixture note",
        ] {
            assert!(text.contains(fact), "missing {fact}: {portable}");
        }
        assert!(!text.contains("encrypted_content"));
        assert!(!text.contains(&format!("private-{FIRST}")));
        assert!(
            portable
                .as_array()
                .unwrap()
                .iter()
                .all(|item| item["type"] == "message")
        );
        assert!(
            changed.requests[1]["input"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["type"] == "function_call_output")
        );
        changed.close().await;

        let mut resumed = Worker::open(
            &fixture,
            SECOND,
            'a',
            vec![Reply::Finished("Resumed second model")],
        )
        .await;
        resumed.load(&fixture, &session).await;
        resumed
            .prompt(&session, "Keep the selected model after restart")
            .await;
        let replayed = resumed.requests[0]["input"].to_string();
        assert!(replayed.contains(&format!("private-{SECOND}")));
        assert!(!replayed.contains(&format!("private-{FIRST}")));
        resumed.close().await;

        let mut foreign = Worker::open(
            &fixture,
            SECOND,
            'b',
            vec![Reply::Finished("Selected new principal")],
        )
        .await;
        foreign.load(&fixture, &session).await;
        foreign
            .prompt(&session, "Continue with the explicitly selected account")
            .await;
        let portable = foreign.requests[0]["input"].to_string();
        assert!(portable.contains("First model answer"));
        assert!(portable.contains("Resumed second model"));
        assert!(!portable.contains("encrypted_content"));
        assert!(!portable.contains(&format!("private-{SECOND}")));
        foreign.close().await;
        let mut another_provider = Worker::open_route(
            &fixture,
            "fixture-model",
            None,
            vec![
                Reply::Finished("Selected another provider"),
                Reply::Finished("Revised under the selected provider"),
            ],
        )
        .await;
        another_provider.load(&fixture, &session).await;
        another_provider
            .prompt(&session, "Continue on the selected compatible provider")
            .await;
        let portable = another_provider.requests[0]["messages"].to_string();
        assert!(portable.contains("First model answer"));
        assert!(portable.contains("Selected new principal"));
        assert!(!portable.contains("encrypted_content"));
        assert!(!portable.contains(&format!("private-{SECOND}")));

        another_provider.idle(&session).await;
        let history = another_provider
            .request("_co.grida/session/history", json!({"sessionId":session}))
            .await;
        let history = &history["result"];
        let target = history["messages"]
            .as_array()
            .unwrap()
            .iter()
            .rfind(|message| message["role"] == "user")
            .expect("prompt on the selected provider");
        let changed = another_provider
            .request(
                "_co.grida/session/revise",
                json!({
                    "sessionId":session,"requestId":"revise-selected-provider",
                    "replacementInputId":"revised-compatible-input",
                    "expectedSessionRevision":history["sessionRevision"],
                    "expectedHistory":history["basis"],"anchor":target["anchor"],
                    "prompt":[{"type":"text","text":"Revise on the selected provider."}],
                }),
            )
            .await;
        assert_eq!(changed["result"]["sessionId"], session, "{changed}");
        assert_eq!(changed["result"]["inputId"], "revised-compatible-input");
        // Rewinding can expose an earlier settled turn before the replacement is claimed.
        timeout(WAIT, async {
            loop {
                let input = another_provider
                    .request(
                        "_co.grida/session/input",
                        json!({"sessionId":session,"inputId":"revised-compatible-input"}),
                    )
                    .await;
                assert!(input.get("error").is_none(), "{input}");
                if input["result"]["receipt"]["disposition"] == "completed" {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the revised input should settle on the selected provider");
        assert_eq!(another_provider.requests.len(), 2);
        let revised = another_provider.requests[1]["messages"].as_array().unwrap();
        assert!(
            revised
                .iter()
                .all(|message| message["role"] != "tool" && !message["tool_calls"].is_array())
        );
        assert_eq!(
            revised.last().unwrap()["content"],
            "Revise on the selected provider."
        );
        let revised = serde_json::to_string(revised).unwrap();
        assert!(revised.contains("Earlier tool result (history only)"));
        assert!(revised.contains("observed fixture note"));
        assert!(!revised.contains("Selected another provider"));
        assert!(!revised.contains("encrypted_content"));
        assert!(!revised.contains(&format!("private-{FIRST}")));
        assert!(!revised.contains(&format!("private-{SECOND}")));
        another_provider.close().await;
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn paused_responses_retry_reopens_under_the_same_credential_only() {
    use super::approvals::Stdio as StdioClient;
    use super::lifecycle::{prompt_request, task_basis};

    async fn start(state: &Path, endpoint: &str, key: &str) -> StdioClient {
        let mut command = executable();
        command.args(["serve", "--stdio", "--provider", "responses"]);
        configured(&mut command, state, endpoint);
        let mut client = StdioClient::from_child(
            command
                .env("GRIDA_AGENT_PROCESS_TEST_KEY", key)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        let mut initialization = extension_initialize();
        initialization["clientCapabilities"]["_meta"]["co.grida/session/turn-summary"] = 1.into();
        let ready = client.request("initialize", initialization).await;
        assert_eq!(ready["result"]["protocolVersion"], 1, "{ready}");
        client
    }

    async fn snapshot(client: &mut StdioClient, session: &str) -> Value {
        let reply = client
            .request("_co.grida/session/snapshot", json!({"sessionId":session}))
            .await;
        reply
            .get("result")
            .unwrap_or_else(|| panic!("{reply}"))
            .clone()
    }

    async fn wait_for(
        client: &mut StdioClient,
        session: &str,
        ready: impl Fn(&Value) -> bool,
    ) -> Value {
        timeout(WAIT, async {
            loop {
                let snapshot = snapshot(client, session).await;
                if ready(&snapshot) {
                    return snapshot;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap()
    }

    for rotated in [false, true] {
        let temp = TempDir::new().unwrap();
        let state = temp.path().join("state");
        let workspace = TempDir::new().unwrap();
        let mut replies = vec![Reply::RateLimited {
            code: "rate_limit_exceeded",
            retry_after: &["5"],
        }];
        if !rotated {
            replies.push(Reply::Finished("Recovered after restart."));
        }
        let mut endpoint =
            Endpoint::start_protocol(ProviderProtocol::Responses, replies, Some(TEST_CREDENTIAL))
                .await;
        let mut first = start(&state, &endpoint.url, TEST_CREDENTIAL).await;
        let attach = json!({"cwd":workspace.path(),"mcpServers":[]});
        let created = first.request("session/new", attach.clone()).await;
        let session = created["result"]["sessionId"].as_str().unwrap();
        let accepted = first
            .request(
                "_co.grida/session/submit",
                prompt_request(session, "retry", "Check the original request."),
            )
            .await;
        let turn = accepted["result"]["turnId"].as_str().unwrap();
        let request = endpoint.request().await;
        let waiting = wait_for(&mut first, session, |view| {
            view["retryNotBeforeMs"].is_u64()
        })
        .await;
        let due = &waiting["retryNotBeforeMs"];
        let held = first
            .request(
                "_co.grida/session/pause",
                task_basis(&waiting, session, "hold-retry"),
            )
            .await;
        assert_eq!(held["result"]["turnId"], turn, "{held}");
        let paused = wait_for(&mut first, session, |view| {
            view["current"]["disposition"] == "suspended"
        })
        .await;
        assert_eq!(&paused["retryNotBeforeMs"], due);
        first.close().await;

        let key = if rotated {
            "rotated-fixture-key"
        } else {
            TEST_CREDENTIAL
        };
        let mut second = start(&state, &endpoint.url, key).await;
        let mut load = attach;
        load["sessionId"] = session.into();
        let loaded = second.request("session/load", load).await;
        assert!(loaded["result"].is_object(), "{loaded}");
        let restored = snapshot(&mut second, session).await;
        assert_eq!(restored, paused);
        assert!(endpoint.requests.try_recv().is_err());
        let resume = json!({
            "task":task_basis(&restored,session,"resume-retry"),
            "expectedEpoch":restored["current"]["epoch"],
            "expectedJournalPosition":restored["current"]["journalPosition"],
        });
        let resumed = second
            .request("_co.grida/session/resume", resume.clone())
            .await;
        if rotated {
            assert_eq!(
                resumed["error"]["data"], "session_active_route_changed",
                "{resumed}"
            );
            assert_eq!(snapshot(&mut second, session).await, paused);
        } else {
            assert_eq!(resumed["result"]["turn"]["turnId"], turn, "{resumed}");
            assert_eq!(
                second.request("_co.grida/session/resume", resume).await["result"],
                resumed["result"]
            );
            let ended = wait_for(&mut second, session, |view| view["current"].is_null()).await;
            assert_eq!(ended["latest"]["status"], "succeeded", "{ended}");
            assert!(ended.get("retryNotBeforeMs").is_none());
            assert_eq!(endpoint.request().await, request);
            let account = second
                .request(
                    "_co.grida/session/turn-summary",
                    json!({"sessionId":session,"turnId":turn}),
                )
                .await;
            assert_eq!(account["result"]["steps"], 2, "{account}");
            assert_eq!(account["result"]["text"], "Recovered after restart.");
        }
        assert!(endpoint.requests.try_recv().is_err());
        second.close().await;
        endpoint.done().await;
    }
}

#[tokio::test]
async fn a_retired_workspace_input_cap_skips_preflight_on_native_responses() {
    let directory = TempDir::new().unwrap();
    let state = directory.path().join("state");
    let workspace = TempDir::new().unwrap();
    legacy_input_limit(&state, 1);
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![Reply::Finished("Generated directly.")],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let output = timeout(
        WAIT,
        run(&state, workspace.path(), &endpoint.url, "Use this input").output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        records(&output.stdout)[1]["account"]["text"],
        "Generated directly."
    );
    let generation = endpoint.request().await;
    assert_eq!(generation["input"][0]["content"], "Use this input");
    assert_eq!(generation["model"], "fixture-model");
    assert_eq!(generation["stream"], true);
    assert_eq!(generation["store"], false);
    assert_eq!(generation["max_output_tokens"], 4096);
    endpoint.done().await;
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test]
async fn responses_history_and_encrypted_reasoning_survive_native_restart() {
    let directory = TempDir::new().unwrap();
    let state = directory.path().join("state");
    let workspace = TempDir::new().unwrap();
    let mut endpoint = Endpoint::start_protocol(
        ProviderProtocol::Responses,
        vec![
            Reply::ResponsesSigned("First reply."),
            Reply::Finished("Continued reply."),
        ],
        Some(TEST_CREDENTIAL),
    )
    .await;
    let first = timeout(
        WAIT,
        run(&state, workspace.path(), &endpoint.url, "First input").output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(
        first.status.success(),
        "{}",
        String::from_utf8_lossy(&first.stderr)
    );
    assert!(!String::from_utf8_lossy(&first.stdout).contains("retained-private-reasoning"));
    let result = records(&first.stdout);
    let session = result[0]["session_id"].as_str().unwrap();
    let mut continuation = run(&state, workspace.path(), &endpoint.url, "Second input");
    continuation.args(["--session", session]);
    let second = timeout(WAIT, continuation.output()).await.unwrap().unwrap();
    assert!(
        second.status.success(),
        "{}",
        String::from_utf8_lossy(&second.stderr)
    );
    assert_eq!(
        records(&second.stdout)[1]["account"]["text"],
        "Continued reply."
    );
    endpoint.request().await;
    let continuation = endpoint.request().await;
    assert_eq!(continuation["store"], false);
    assert!(continuation.get("previous_response_id").is_none());
    let items = continuation["input"].as_array().unwrap();
    assert!(
        items
            .iter()
            .any(|item| item["encrypted_content"] == "retained-private-reasoning")
    );
    assert!(
        items
            .iter()
            .any(|item| item["role"] == "user" && item["content"] == "Second input")
    );
    endpoint.done().await;
}
