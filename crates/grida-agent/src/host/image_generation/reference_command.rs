//! Run the bundled image workflow with a reference resolved by the Desktop host.

use super::*;
use crate::processes::EXEC_COMMAND;
use crate::tool_host::CapabilityGrant;
use agent_kit_core::messages::ToolArguments;
use agent_kit_core::tools::{Invocation, InvocationContext, Tool};

const WORKFLOW: &str = "image-reference";
const RETAINED: u32 = 16;
const PLACEABLE: u32 = 32;
const MAX_INPUT_BYTES: usize = MAX_PROMPT_BYTES * 6 + 2304;
const SOURCES: [&str; 3] = [
    "attached_image",
    "library_reference_id",
    "workspace_reference_id",
];

pub(crate) struct ReferenceWorkflow {
    // This private host owns the grant for as long as the command can use it.
    _host: ToolHost,
    grant: CapabilityGrant,
    schema: Value,
    placeable: bool,
}

impl ReferenceWorkflow {
    pub(super) fn new(dispatch: DispatchImage, mut sources: Sources) -> Result<Option<Arc<Self>>> {
        if !dispatch.edit_enabled() && !dispatch.reference_workflow_enabled() {
            return Ok(None);
        }
        if !dispatch.edit_enabled()
            && dispatch
                .owner
                .hosted_media()
                .is_some_and(|media| media.image == Some(false))
        {
            sources.library = None;
            sources.attachment = None;
        }
        let schema = schema(&sources, dispatch.selects_reference_model());
        let Some(schema) = schema else {
            return Ok(None);
        };
        let placeable = dispatch.placement_turn.is_some();
        let id = ToolId::new(WORKFLOW)?;
        let definition = CapabilityDefinition {
            tool: ToolDefinition {
                id: id.clone(),
                version: 1,
                description:
                    "Run the bundled FX image workflow with one exact reference from this turn."
                        .into(),
                input: InputFormat::Json(schema.clone()),
                max_input_bytes: MAX_INPUT_BYTES,
                max_output_bytes: CHAT_OUTPUT_RESULT_BYTES,
                recovery: RecoveryKind::Reconcile,
            },
            output_schema: generation_output_schema(true, placeable),
            effect: CapabilityEffect::Mutation,
        };
        let executor =
            Arc::new(ReferenceExecutor { dispatch, sources }) as Arc<dyn CapabilityExecutor>;
        let host = ToolHost::new([(definition, executor)])?;
        let grant = host.grant(&id)?;
        Ok(Some(Arc::new(Self {
            _host: host,
            grant,
            schema,
            placeable,
        })))
    }

    pub(crate) fn extend(&self, definition: &mut ToolDefinition) {
        let InputFormat::Json(schema) = &mut definition.input else {
            unreachable!("exec_command uses JSON inputs");
        };
        let shell = schema.clone();
        *schema = json!({
            "type":"object",
            "properties": shell["properties"],
            "additionalProperties": false,
            "oneOf": [
                {"required":shell["required"], "not":{"required":["fx"]}},
                {"required":["fx"], "maxProperties":1}
            ],
        });
        schema["properties"]["fx"] = self.schema.clone();
        definition.version += if self.placeable { PLACEABLE } else { RETAINED };
        definition.max_input_bytes = definition.max_input_bytes.max(MAX_INPUT_BYTES);
        definition.max_output_bytes = definition.max_output_bytes.max(CHAT_OUTPUT_RESULT_BYTES);
        definition.description.push_str(" For an image using a current-turn reference, use the fx workflow input by itself. Desktop supplies the approved image privately to FX without running a shell command.");
    }

    pub(crate) fn validate(&self, value: &ToolArguments) -> Result<()> {
        let fields = fields(value).ok_or_else(invalid)?;
        self.grant
            .validate(&ToolArguments::Json(Value::Object(fields.clone())))
    }

    pub(crate) async fn execute(
        &self,
        invocation: &Invocation,
        context: InvocationContext,
        recover: bool,
    ) -> ToolOutcome {
        let Some(fields) = fields(invocation.arguments()) else {
            return ToolOutcome::failed(&invalid().code);
        };
        self.grant
            .run_journaled(
                invocation.id().clone(),
                Value::Object(fields.clone()),
                context,
                recover,
            )
            .await
    }
}

fn schema(sources: &Sources, selects_model: bool) -> Option<Value> {
    let mut properties = image_properties();
    if sources.library.is_some() {
        properties["library_reference_id"] = library_reference_property();
    }
    if sources.attachment.is_some() {
        properties["attached_image"] = attachment_reference_property();
    }
    if sources.workspace.is_some() {
        properties["workspace_reference_id"] = workspace_reference::reference_property();
    }
    if selects_model {
        properties["model"] = if sources.workspace.is_some() {
            workspace_reference::model_property()
        } else {
            reference_model_property()
        };
    }
    let sources = SOURCES
        .iter()
        .filter(|source| properties.get(**source).is_some())
        .map(|source| json!({"required":[source]}))
        .collect::<Vec<_>>();
    properties["workflow"] = json!({"const": WORKFLOW});
    (!sources.is_empty()).then(|| json!({
        "type":"object", "properties": properties,
        "required": ["workflow", "prompt"], "oneOf": sources,
        "additionalProperties":false,
        "description":"Run the bundled FX image workflow with one exact reference from this turn."
    }))
}

struct ReferenceExecutor {
    dispatch: DispatchImage,
    sources: Sources,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Arguments {
    workflow: String,
    prompt: String,
    background: Option<Background>,
    model: Option<String>,
    attached_image: Option<bool>,
    library_reference_id: Option<String>,
    workspace_reference_id: Option<OperationId>,
}

enum Source<'a> {
    Attachment(&'a AttachmentScope),
    Library(&'a ReferenceScope, String),
    Workspace(&'a workspace_reference::Scope, OperationId),
}

struct Request<'a> {
    prompt: String,
    background: Option<Background>,
    model: Option<String>,
    source: Source<'a>,
}

impl ReferenceExecutor {
    fn parse(&self, value: &Value) -> Result<Request<'_>> {
        let args: Arguments = serde_json::from_value(value.clone()).map_err(|_| invalid())?;
        if args.workflow != WORKFLOW
            || !valid_prompt(&args.prompt)
            || (value.get("model").is_some()
                && (!self.dispatch.selects_reference_model()
                    || !args.model.as_deref().is_some_and(hosted::valid_model)))
        {
            return Err(invalid());
        }
        let source = match (
            args.attached_image,
            args.library_reference_id,
            args.workspace_reference_id,
        ) {
            (Some(true), None, None) => {
                Source::Attachment(self.sources.attachment.as_ref().ok_or_else(invalid)?)
            }
            (None, Some(id), None)
                if Uuid::parse_str(&id).is_ok_and(|uuid| uuid.to_string() == id) =>
            {
                Source::Library(self.sources.library.as_ref().ok_or_else(invalid)?, id)
            }
            (None, None, Some(id)) => {
                Source::Workspace(self.sources.workspace.as_ref().ok_or_else(invalid)?, id)
            }
            _ => return Err(invalid()),
        };
        Ok(Request {
            prompt: args.prompt,
            background: args.background,
            model: args.model,
            source,
        })
    }
}

impl CapabilityExecutor for ReferenceExecutor {
    fn validate(&self, arguments: &Value) -> Result<()> {
        self.parse(arguments).map(|_| ())
    }

    fn recovery_kind(&self) -> RecoveryKind {
        RecoveryKind::Reconcile
    }

    fn invoke(&self, call: CapabilityCall) -> BoxFuture<'_, CapabilityReply> {
        Box::pin(async move {
            let outcome = match self.parse(&call.arguments) {
                Ok(request) => {
                    let resolved = match request.source {
                        Source::Attachment(scope) => scope.resolve(&call.cancellation).await,
                        Source::Library(scope, id) => scope.resolve(id, &call.cancellation).await,
                        Source::Workspace(scope, id) => scope.resolve(id, &call.cancellation).await,
                    };
                    match resolved {
                        Ok(reference) => {
                            self.dispatch
                                .edit(
                                    &call,
                                    request.prompt,
                                    request.model,
                                    request.background,
                                    reference,
                                )
                                .await
                        }
                        Err(error) => ToolOutcome::failed(&error.code),
                    }
                }
                Err(error) => ToolOutcome::failed(&error.code),
            };
            CapabilityReply {
                binding: call.binding,
                outcome,
            }
        })
    }

    fn recover(&self, call: CapabilityCall) -> BoxFuture<'_, CapabilityReply> {
        Box::pin(async move {
            let outcome = match self.parse(&call.arguments) {
                Ok(request) => {
                    let origin = match request.source {
                        Source::Attachment(_) => Some(ReferenceOrigin::Attachment),
                        Source::Library(..) => None,
                        Source::Workspace(..) => Some(ReferenceOrigin::Workspace),
                    };
                    self.dispatch.recover_edit(&call, origin).await
                }
                Err(_) => ToolOutcome::uncertain(),
            };
            CapabilityReply {
                binding: call.binding,
                outcome,
            }
        })
    }
}

fn fields(arguments: &ToolArguments) -> Option<&serde_json::Map<String, Value>> {
    let ToolArguments::Json(value) = arguments else {
        return None;
    };
    let root = value.as_object()?;
    let fx = root.get("fx")?.as_object()?;
    (root.len() == 1
        && fx.get("workflow")?.as_str() == Some(WORKFLOW)
        && SOURCES
            .iter()
            .filter(|field| fx.contains_key(**field))
            .count()
            == 1)
        .then_some(fx)
}

pub(crate) fn is_reference_command_input(arguments: &ToolArguments) -> bool {
    fields(arguments).is_some()
}

pub(crate) fn has_fx_input(arguments: &ToolArguments) -> bool {
    matches!(arguments, ToolArguments::Json(value) if value.get("fx").is_some())
}

pub(super) fn operation(
    invocation: &Invocation,
    grants: &GrantSelection,
) -> Option<GenerationReceipt> {
    if invocation.definition().id.as_str() != EXEC_COMMAND
        || !is_reference_command_input(invocation.arguments())
        || !matches!(&invocation.definition().input, InputFormat::Json(schema) if schema.pointer("/properties/fx/properties/workflow/const").and_then(Value::as_str) == Some(WORKFLOW))
        || grants.authority.principal.as_str() != "grida-local"
        || !grants
            .authority
            .binding
            .as_str()
            .starts_with("native-permissions/")
        || !matches!(grants.grants.as_slice(), [grant] if grant.as_str() == "workspace-command")
    {
        return None;
    }
    match invocation.definition().version {
        17 | 21 | 23 => Some(GenerationReceipt::Retained),
        33 | 37 | 39 => Some(GenerationReceipt::Placeable),
        _ => None,
    }
}

fn invalid() -> agent_kit_core::Error {
    problem(ErrorKind::InvalidInput, "invalid_fx_reference_workflow")
}
