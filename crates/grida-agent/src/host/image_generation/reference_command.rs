//! Run the bundled image workflow with a reference resolved by the Desktop host.

use super::*;
use crate::processes::EXEC_COMMAND;
use crate::tool_host::CapabilityGrant;
use agent_kit_core::messages::ToolArguments;
use agent_kit_core::tools::{Invocation, InvocationContext, Tool};

const WORKFLOW: &str = "image-reference";
const RETAINED: u32 = 16;
const PLACEABLE: u32 = 32;
const SOURCES: [&str; 3] = [
    "attached_image",
    "library_reference_id",
    "workspace_reference_id",
];

pub(crate) struct ReferenceWorkflow {
    chat: Option<CapabilityGrant>,
    workspace: Option<CapabilityGrant>,
    schema: Value,
    placeable: bool,
}

impl ReferenceWorkflow {
    pub(super) fn from_host(host: &ToolHost, placement: bool) -> Result<Option<Arc<Self>>> {
        let chat = host.grant(&ToolId::new(TOOL)?).ok();
        let workspace = host.grant(&ToolId::new(WORKSPACE_TOOL)?).ok();
        let mut properties = serde_json::Map::new();
        for grant in [&chat, &workspace].into_iter().flatten() {
            let InputFormat::Json(schema) = &grant.describe()?.tool.input else {
                return Err(invalid());
            };
            let fields = schema["properties"].as_object().ok_or_else(invalid)?;
            properties.extend(
                fields
                    .iter()
                    .filter(|(name, _)| *name != "output_format")
                    .map(|(name, field)| (name.clone(), field.clone())),
            );
        }
        let sources = SOURCES
            .iter()
            .filter(|source| properties.contains_key(**source))
            .map(|source| json!({"required":[source]}))
            .collect::<Vec<_>>();
        if sources.is_empty() {
            return Ok(None);
        }
        properties.insert("workflow".into(), json!({"const": WORKFLOW}));
        Ok(Some(Arc::new(Self {
            chat,
            workspace,
            schema: json!({
                "type":"object", "properties": properties,
                "required": ["workflow", "prompt"], "oneOf": sources,
                "additionalProperties":false,
                "description":"Run the bundled FX image workflow with one exact reference from this turn."
            }),
            placeable: placement,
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
        definition.max_input_bytes = definition.max_input_bytes.max(MAX_PROMPT_BYTES * 6 + 2304);
        definition.max_output_bytes = definition.max_output_bytes.max(CHAT_OUTPUT_RESULT_BYTES);
        definition.description.push_str(" For an image using a current-turn reference, use the fx workflow input by itself. Desktop supplies the approved image privately to FX without running a shell command.");
    }

    fn arguments(&self, value: &ToolArguments) -> Result<(&CapabilityGrant, Value)> {
        let fields = fields(value).ok_or_else(invalid)?;
        if fields.contains_key("output_format") {
            return Err(invalid());
        }
        let grant = if fields.contains_key("workspace_reference_id") {
            self.workspace.as_ref()
        } else {
            self.chat.as_ref()
        }
        .ok_or_else(invalid)?;
        let mut inputs = fields.clone();
        inputs.remove("workflow");
        Ok((grant, Value::Object(inputs)))
    }

    pub(crate) fn validate(&self, value: &ToolArguments) -> Result<()> {
        let (grant, inputs) = self.arguments(value)?;
        grant.validate(&ToolArguments::Json(inputs))
    }

    pub(crate) async fn execute(
        &self,
        invocation: &Invocation,
        context: InvocationContext,
        recover: bool,
    ) -> ToolOutcome {
        let (grant, inputs) = match self.arguments(invocation.arguments()) {
            Ok(request) => request,
            Err(error) => return ToolOutcome::failed(&error.code),
        };
        grant
            .run_journaled(invocation.id().clone(), inputs, context, recover)
            .await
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
