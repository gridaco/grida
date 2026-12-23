//! Resolve the private supervisor's provider for one submission or retained turn.
//! The store, scheduler and controls remain shared across these Host clones.
use super::*;
use crate::supervised_provider::{ProviderRoute, RetainedModel, RoutePurpose, SupervisedProvider};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Selection {
    connection_id: Option<String>,
    model: ModelId,
    #[serde(flatten)]
    retained: Option<RetainedModel>,
}

impl From<&ChatSelection> for Selection {
    fn from(choice: &ChatSelection) -> Self {
        Self {
            connection_id: choice.connection_id.clone(),
            model: choice.model.clone(),
            retained: None,
        }
    }
}

impl Selection {
    fn subscription_preference_id(model: &ModelId) -> Result<String> {
        Ok(Fingerprint::of(&("desktop-chatgpt-preference-v1", model))?.to_hex())
    }

    fn is_subscription_preference(&self) -> bool {
        self.connection_id.as_ref().is_some_and(|id| {
            Self::subscription_preference_id(&self.model).is_ok_and(|expected| *id == expected)
        })
    }

    pub(super) fn override_model(choice: &mut ChatSelection, model: &ModelId) -> Result<()> {
        if Self::from(&*choice).is_subscription_preference() {
            choice.connection_id = Some(Self::subscription_preference_id(model)?);
        }
        choice.model = model.clone();
        Ok(())
    }
}

/// The private binding retained between delivery preparation and acceptance.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PreparedSubscription {
    route: Selection,
    configuration: Fingerprint,
    principal: PrincipalId,
    scope: ScopeId,
}

impl PreparedSubscription {
    pub(super) fn route(&self) -> &Selection {
        &self.route
    }
}

pub(super) struct Routes {
    supervisor: SupervisedProvider,
    input_routes: bool,
    prediction_route: bool,
    turn_capabilities: bool,
    image_routes: bool,
    launch: Arc<Execution>,
    tools: Option<Arc<host_tools::HostTools>>,
    media: image_generation::ImageConnection,
}

fn route_changed() -> Error {
    problem(ErrorKind::Conflict, "chat_selection_route_changed")
}

impl Host {
    pub(super) fn captured_selection_route(
        &self,
        snapshot: Option<&SelectionSnapshot>,
    ) -> Option<Selection> {
        let selection = Selection::from(snapshot?.selection.as_ref()?);
        selection
            .is_subscription_preference()
            .then(|| self.selected_route.clone())
            .flatten()
    }

    /// Supply the launch model's verified context capacity.
    pub fn with_model_context_window(mut self, window: NonZeroU64) -> Result<Self> {
        let execution = self
            .execution
            .as_mut()
            .and_then(Arc::get_mut)
            .ok_or_else(route_changed)?;
        execution.context_window_tokens = Some(window);
        Ok(self)
    }

    pub(crate) fn attach_routes(
        &self,
        supervisor: SupervisedProvider,
        input_routes: bool,
        prediction_route: bool,
        turn_capabilities: bool,
        image_routes: bool,
    ) -> Result<()> {
        self.routes
            .set(Routes {
                supervisor,
                input_routes,
                prediction_route,
                turn_capabilities,
                image_routes,
                launch: self.execution.clone().ok_or_else(route_changed)?,
                tools: self.host_tools.clone(),
                media: image_generation::ImageConnection::default(),
            })
            .map_err(|_| problem(ErrorKind::Conflict, "provider_supervisor_attached"))
    }

    pub(crate) fn image_connection(&self) -> Option<image_generation::ImageConnection> {
        self.routes
            .get()
            .filter(|routes| routes.image_routes)
            .map(|routes| routes.media.clone())
    }

    pub(super) fn has_image_routes(&self) -> bool {
        self.routes.get().is_some_and(|routes| routes.image_routes)
    }

    pub(crate) fn supervised_route_id(&self) -> Option<uuid::Uuid> {
        self.route_id
    }

    pub(crate) fn has_routes(&self) -> bool {
        self.routes.get().is_some_and(|routes| routes.input_routes)
    }

    pub(super) async fn for_selection(
        &self,
        session: &SessionId,
        revision: Option<u64>,
    ) -> Result<Self> {
        if !self.has_routes() {
            return Ok(self.clone());
        }
        let view = self.store.inspect(session.clone()).await?;
        if let Some(revision) = revision {
            let selection = self.selected_provider(&view, revision)?;
            self.resolve_route(Some((&selection).into())).await
        } else {
            self.resolve_route(session_configuration(&view)?.inherited_route)
                .await
        }
    }

    /// Resolve an ordinary user turn before taking the admission lock. The
    /// selection revision is checked again when the resulting input is captured.
    pub(super) async fn for_foreground(
        &self,
        session: &SessionId,
        context: &SubmissionContext,
    ) -> Result<(Self, RequestOptions)> {
        let Some(revision) = context.selection_revision else {
            if context.web_search {
                return Err(problem(
                    ErrorKind::Unsupported,
                    "web_search_selection_required",
                ));
            }
            return Ok((
                self.for_selection(session, None).await?,
                RequestOptions::default(),
            ));
        };
        let view = self.store.inspect(session.clone()).await?;
        let selection = self.selected_provider(&view, revision)?;
        self.foreground_on(&view, &selection, context, None).await
    }

    /// Revalidate a prepared delivery's route while taking effort and speed
    /// from the same revision-checked durable preference as ordinary input.
    pub(super) async fn for_prepared_delivery(
        &self,
        view: &SessionView,
        selection: &ChatSelection,
        context: &SubmissionContext,
        prepared: &PreparedSubscription,
    ) -> Result<(Self, RequestOptions)> {
        self.foreground_on(view, selection, context, Some(prepared))
            .await
    }

    async fn foreground_on(
        &self,
        view: &SessionView,
        selection: &ChatSelection,
        context: &SubmissionContext,
        prepared: Option<&PreparedSubscription>,
    ) -> Result<(Self, RequestOptions)> {
        let host = match prepared {
            Some(prepared) => {
                if prepared.route.model != selection.model {
                    return Err(route_changed());
                }
                let host = self.resolve_route(Some(prepared.route.clone())).await?;
                let execution = host.execution()?;
                let live = &execution.authority.inference.authority;
                if prepared.configuration != execution.configuration
                    || prepared.principal != live.principal
                    || prepared.scope != live.scope
                {
                    return Err(route_changed());
                }
                host
            }
            None => self.resolve_route(Some(selection.into())).await?,
        };
        let mut options = RequestOptions {
            speed: selection.speed,
            web_search: context.web_search,
            ..RequestOptions::default()
        };
        if !options.is_default() {
            let config = session_configuration(view)?;
            if config.side.is_some() || config.subagent.is_some() || config.worker.is_some() {
                return Err(problem(
                    ErrorKind::Unsupported,
                    "chat_turn_options_unsupported",
                ));
            }
            let routes = self
                .routes
                .get()
                .filter(|r| r.turn_capabilities)
                .ok_or_else(|| problem(ErrorKind::Unsupported, "chat_turn_options_unsupported"))?;
            let offer = routes
                .supervisor
                .turn_capabilities(host.route_id, selection.model.clone())
                .await?;
            options = offer.resolve(options)?;
            if !options.is_default()
                && !matches!(
                    host.execution()?.authorization.credential,
                    Credential::SupervisedChatGpt(_)
                )
            {
                return Err(problem(
                    ErrorKind::Unsupported,
                    "chat_turn_options_unsupported",
                ));
            }
        }
        Ok((host, options))
    }

    pub(super) async fn prepare_delivery_route(
        &self,
        choice: &ChatSelection,
    ) -> Result<PreparedSubscription> {
        let desired = Selection::from(choice);
        let host = self.resolve_route(Some(desired)).await?;
        let execution = host.execution()?;
        let live = &execution.authority.inference.authority;
        let mut route = host.selected_route.clone().ok_or_else(route_changed)?;
        route.retained = execution
            .model_binding
            .as_ref()
            .map(|binding| binding.retained(choice.speed));
        Ok(PreparedSubscription {
            route,
            configuration: execution.configuration,
            principal: live.principal.clone(),
            scope: live.scope.clone(),
        })
    }

    pub(super) fn requires_delivery_route_capture(&self, choice: &ChatSelection) -> bool {
        self.has_routes() && Selection::from(choice).is_subscription_preference()
    }

    /// Choose a route for a new derived session before taking admission. The
    /// caller rechecks the selection revision under admission before creation.
    pub(super) async fn for_derived_session(
        &self,
        parent: &SessionId,
    ) -> Result<(Self, Option<u64>)> {
        if !self.has_routes() {
            return Ok((self.clone(), None));
        }
        let view = self.store.inspect(parent.clone()).await?;
        let configuration = session_configuration(&view)?;
        if configuration.side.is_some() || configuration.subagent.is_some() {
            // These sessions have a frozen route and no editable selection ledger.
            let host = self.resolve_route(configuration.inherited_route).await?;
            return Ok((host, None));
        }
        let snapshot = self
            .chat_selection(configuration.cwd, parent.clone())
            .await?;
        let host = self
            .resolve_route(snapshot.selection.as_ref().map(Selection::from))
            .await?;
        Ok((host, Some(snapshot.revision)))
    }

    async fn resolve_route(&self, selection: Option<Selection>) -> Result<Self> {
        if !self.has_routes() {
            return Ok(self.clone());
        }
        let retained = selection.as_ref().and_then(|route| route.retained.clone());
        let host = self.resolve_for(selection, None, None).await?;
        if let Some(retained) = retained
            && !host
                .execution()?
                .model_binding
                .as_ref()
                .is_some_and(|binding| retained.matches(binding))
        {
            return Err(route_changed());
        }
        Ok(host)
    }

    /// An optional model request inherits the completed turn's credential
    /// owner. A loopback endpoint can serve its own model directly. A hosted
    /// request needs explicit same-owner resolution of the product's economy model.
    pub(super) async fn for_prediction(&self) -> Result<Self> {
        let source = self.execution()?;
        if matches!(&source.authorization.credential, Credential::Http(http) if http.is_loopback() && http.is_direct())
        {
            return Ok(self.clone());
        }
        if !self
            .routes
            .get()
            .is_some_and(|routes| routes.prediction_route)
        {
            return Err(route_changed());
        }
        let selection = self.selected_route.clone().unwrap_or_else(|| Selection {
            connection_id: None,
            model: source.config.model.clone(),
            retained: None,
        });
        let local = matches!(&source.authorization.credential, Credential::Http(http) if http.is_loopback());
        let target = grida_agent_master::prediction::model(&selection.model, local)?;
        self.resolve_for(Some(selection), Some(target), None).await
    }

    async fn resolve_for(
        &self,
        selection: Option<Selection>,
        prediction_model: Option<ModelId>,
        retained: Option<RetainedModel>,
    ) -> Result<Self> {
        let routes = self.routes.get().ok_or_else(route_changed)?;
        let mut host = self.clone();
        host.execution = Some(routes.launch.clone());
        host.host_tools = routes.tools.clone();
        host.selected_route = selection.clone();
        host.route_id = None;
        let Some(selection) = selection else {
            return Ok(host);
        };
        let purpose = prediction_model
            .as_ref()
            .map(|_| RoutePurpose::ComposerPrediction {
                source_route_id: self.route_id,
            });
        let expected_model = prediction_model.unwrap_or_else(|| selection.model.clone());
        let preference = selection.is_subscription_preference();
        let retained_model = if purpose.is_none() {
            retained.or(selection.retained.clone())
        } else {
            None
        };
        let descriptor = routes
            .supervisor
            .resolve(
                selection.connection_id.clone(),
                selection.model,
                purpose,
                retained_model,
            )
            .await?;
        if preference
            && !matches!(
                descriptor,
                ProviderRoute::Chatgpt {
                    captured_connection_id: Some(_),
                    wire_model: Some(_),
                    ..
                }
            )
        {
            return Err(route_changed());
        }
        let retained = routes.launch.retained_inputs.clone();
        let limit = |value: Option<u64>| -> Result<u64> {
            let value = value.unwrap_or(4096);
            if (1..=65_536).contains(&value) {
                Ok(value)
            } else {
                Err(problem(
                    ErrorKind::InvalidInput,
                    "invalid_output_token_limit",
                ))
            }
        };
        let (id, mut execution, context_window_tokens) = match descriptor {
            ProviderRoute::Launch { model, .. }
                if model == expected_model && model == routes.launch.config.model =>
            {
                return Ok(host);
            }
            ProviderRoute::Http {
                wire_model,
                image_input,
                route_id,
                model,
                endpoint,
                protocol,
                context_window_tokens,
                max_output_tokens,
                credential_home,
                configured_endpoint_key,
                compatible_output_limit_field,
                llama_cpp_input_count,
                reasoning,
            } if model == expected_model => {
                let supervisor = routes
                    .supervisor
                    .routed(route_id, configured_endpoint_key.as_deref())?
                    .with_model_binding(wire_model, image_input)?;
                let execution = Execution::new(
                    self.state_dir.as_deref().ok_or_else(route_changed)?,
                    ProviderOptions {
                        model,
                        endpoint,
                        protocol,
                        max_output_tokens: limit(max_output_tokens)?,
                        credential_env: None,
                        credential_home,
                        compatible_output_limit_field,
                        llama_cpp_input_count,
                        reasoning,
                    },
                    Some(supervisor),
                    retained.clone(),
                )?;
                (route_id, execution, context_window_tokens)
            }
            ProviderRoute::Gateway {
                route_id,
                model,
                endpoint,
                scope,
                context_window_tokens,
                max_output_tokens,
                gateway_billing,
            } if model == expected_model => {
                let connection = Arc::new(crate::gg::SupervisedGg::new(
                    &endpoint,
                    &scope,
                    routes.supervisor.routed(route_id, None)?,
                )?);
                let mut execution = Execution::new_gg(
                    GgOptions {
                        model,
                        max_output_tokens: limit(max_output_tokens)?,
                    },
                    connection.scope,
                    connection.binding.clone(),
                    connection.clone(),
                    Credential::SupervisedGg(connection),
                    retained.clone(),
                )?;
                execution.gateway_billing = gateway_billing;
                (route_id, execution, context_window_tokens)
            }
            ProviderRoute::Chatgpt {
                captured_connection_id,
                wire_model,
                image_input,
                route_id,
                model,
                endpoint,
                scope,
                context_window_tokens,
            } if model == expected_model => {
                if let Some(id) = captured_connection_id {
                    let resolved =
                        Fingerprint::of(&("desktop-chatgpt-model-chat-v1", &scope, &model))?
                            .to_hex();
                    if id != resolved
                        || !preference && selection.connection_id.as_deref() != Some(id.as_str())
                    {
                        return Err(route_changed());
                    }
                    host.selected_route = Some(Selection {
                        connection_id: Some(id),
                        model: model.clone(),
                        retained: wire_model.clone().map(|selector| {
                            SupervisedModel {
                                selector,
                                image_input,
                            }
                            .retained(ResponseSpeed::Standard)
                        }),
                    });
                }
                let connection = Arc::new(crate::chatgpt_subscription::SupervisedChatGpt::new(
                    &endpoint,
                    &model,
                    &scope,
                    routes
                        .supervisor
                        .routed(route_id, None)?
                        .with_model_binding(wire_model, image_input)?,
                )?);
                (
                    route_id,
                    Execution::new_chatgpt(model, connection, retained.clone())?,
                    context_window_tokens,
                )
            }
            _ => return Err(route_changed()),
        };
        // Supervised MCP tools are explicitly bound to the launch Gateway;
        // the headless surface has no provider credential.
        if host
            .host_tools
            .as_ref()
            .is_some_and(|tools| tools.has_mcp())
            && !matches!((&routes.launch.authorization.credential, &execution.authorization.credential),
                (Credential::SupervisedGg(a), Credential::SupervisedGg(b)) if a.scope == b.scope)
        {
            host.host_tools = None;
        }
        host.route_id = Some(id);
        execution.context_window_tokens =
            context_window_tokens.filter(|window| window.get() <= 9_007_199_254_740_991);
        execution.retained_inputs = retained;
        host.execution = Some(Arc::new(execution));
        Ok(host)
    }

    pub(super) async fn for_retained_input(
        &self,
        input: &Submission,
        mismatch: &'static str,
    ) -> Result<Self> {
        if !self.has_routes() {
            return Ok(self.clone());
        }
        #[derive(Deserialize)]
        struct Capture {
            model_binding: Option<SupervisedModel>,
            #[serde(default)]
            request_options: RequestOptions,
            selection: Option<SelectionSnapshot>,
            inherited_route: Option<Selection>,
            execution_route: Option<Selection>,
        }
        let capture: Capture = decode_input(input)?;
        let selection = capture
            .execution_route
            .or_else(|| {
                capture
                    .selection
                    .and_then(|s| s.selection.as_ref().map(Selection::from))
            })
            .or(capture.inherited_route);
        let retained = capture
            .model_binding
            .as_ref()
            .map(|binding| binding.retained(capture.request_options.speed));
        let host = self.resolve_for(selection, None, retained).await?;
        let execution = host.execution()?;
        // Explicit selections also carry the credential authority. Verify these
        // on read for queue edits and billing, which do not run admission.
        let matches = if host.selected_route.is_some() {
            CapturedRoute::admits(input, execution, execution.configuration)
        } else {
            execution.matches_model_binding(capture.model_binding.as_ref())
        };
        if !matches {
            return Err(problem(ErrorKind::Conflict, mismatch));
        }
        Ok(host)
    }

    pub(crate) async fn for_turn(&self, session: &SessionId, turn: &TurnId) -> Result<Self> {
        self.route_turn(session, turn, false).await
    }

    async fn route_turn(
        &self,
        session: &SessionId,
        turn: &TurnId,
        load_image: bool,
    ) -> Result<Self> {
        if !(self.has_routes() || load_image && self.has_image_routes()) {
            return Ok(self.clone());
        }
        let inputs = self
            .store
            .turn_submissions(session.clone(), turn.clone())
            .await?;
        if let Some(input) = inputs
            .iter()
            .rev()
            .find(|input| !subagents::is_message(input))
        {
            let mut host = self
                .for_retained_input(input, "session_active_route_changed")
                .await?;
            if load_image {
                host.load_retained_image(session, input).await?;
            }
            return Ok(host);
        }
        let plan = self.compaction_plan(session.clone(), turn.clone()).await?;
        self.resolve_route(plan.and_then(|plan| plan.route)).await
    }

    /// Recheck the queue revision under admission after the supervisor replies.
    pub(super) async fn for_launch(
        &self,
        session: &SessionId,
        turn: &TurnId,
        launch: &Launch,
    ) -> Result<(Self, Option<SessionRevision>)> {
        if !self.has_routes() && !self.has_image_routes() {
            return Ok((self.clone(), None));
        }
        match launch {
            Launch::Queued(..) => {
                let view = self.store.inspect(session.clone()).await?;
                let host = if let Some(input) = subagents::queued_work(&view) {
                    let mut host = self
                        .for_retained_input(input, "session_queued_route_changed")
                        .await?;
                    host.load_retained_image(session, input).await?;
                    host
                } else if let Some(input) = self.goal_continuation(&view).await? {
                    self.for_retained_input(&input, "session_goal_route_changed")
                        .await?
                } else {
                    self.clone()
                };
                Ok((host, Some(view.revision)))
            }

            Launch::Resume(_) | Launch::ResumeAnswered(_) | Launch::ResumeSponsored(_) => {
                Ok((self.route_turn(session, turn, true).await?, None))
            }
            Launch::RecoverCompaction(_) => Ok((self.for_turn(session, turn).await?, None)),
            _ => Ok((self.clone(), None)),
        }
    }

    pub(super) async fn check_new_submission(&self, view: &SessionView) -> Result<()> {
        self.require_chat_admission(&view.session).await?;
        if self.has_routes()
            && self.selected_route.is_some()
            && session_configuration(view)?.subagent.is_none()
        {
            return Ok(());
        }
        self.check_execution(view).await
    }
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
#[tokio::test]
async fn supervised_responses_window_precedes_the_bundled_wire_selector_capacity() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path().canonicalize().unwrap();
    let home = root.join("credentials");
    grida_auth::ProviderStore::new(home.clone())
        .unwrap()
        .set(crate::custody::DESKTOP_OPENAI_PROJECT, "fixture-key")
        .unwrap();
    let provider = ProviderOptions {
        endpoint: "https://api.openai.com/v1".into(),
        protocol: ProviderProtocol::Responses,
        model: ModelId::new("openai/gpt-6.1-sol").unwrap(),
        credential_home: Some(home),
        credential_env: None,
        max_output_tokens: 1024,
        compatible_output_limit_field: None,
        llama_cpp_input_count: false,
        reasoning: false,
    };
    let supervisor = SupervisedProvider::default()
        .with_model_binding(Some(ModelId::new("gpt-6.1-sol").unwrap()), false)
        .unwrap();
    let host = Host::open_supervised(&root.join("state"), provider, supervisor).unwrap();
    let window = |host: &Host| {
        let config = Configuration::check(&root).unwrap().active;
        host.execution()
            .unwrap()
            .context_limits(&config)
            .window
            .unwrap()
            .get()
    };
    assert_eq!(window(&host), 272_000);
    std::fs::write(
        root.join(crate::configuration::SOURCE_FILE),
        "schema_version = 1\nmodel_context_window = 1200000\n",
    )
    .unwrap();
    assert_eq!(window(&host), 1_050_000);
    let host = host
        .with_model_context_window(NonZeroU64::new(64_000).unwrap())
        .unwrap();
    assert_eq!(window(&host), 64_000);
}
