//! Passive context supplied with a user message at the native chat boundary.

use super::{PromptPart, problem};
use agent_kit_core::messages::{Content, Message, Provenance, ProvenanceKind, Role};
use agent_kit_core::{ErrorKind, MessageId, Result};
use grida_agent_master::conversation_seed::MESSAGE_CONTEXT_SOURCE as SOURCE;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub(crate) const MAX_BYTES: usize = 16 * 1024;
const MAX_PARTS: usize = 16;
const MAX_DEPTH: usize = 8;
// GRIDA-SEC-007: accepted skill provenance is projected by the host.
const SKILL_DISPLAY_KIND: &str = "skill";
const LIBRARY_DISPLAY_KIND: &str = "library.references";
pub(super) const SUPPLIED_SOURCE: &str = "native-client-with-message-context";

/// The client supplies an inference view and an opaque presentation view.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MessageContext {
    model_text: String,
    pub(crate) display_parts: Vec<DisplayPart>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) library_references: Vec<super::library::Reference>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DisplayPart {
    kind: String,
    version: u16,
    data: Map<String, Value>,
}

impl MessageContext {
    fn validate(&self) -> Result<()> {
        if (self.model_text.trim().is_empty() && self.library_references.is_empty())
            || self.display_parts.iter().any(|part| {
                !identifier(&part.kind)
                    || part.version == 0
                    || !part.data.values().all(|value| bounded_depth(value, 1))
            })
        {
            return Err(problem(ErrorKind::InvalidInput, "message_context_invalid"));
        }
        if !self.library_references.is_empty() {
            super::library::validate_references(&self.library_references)?;
        }
        if self.display_parts.len() > MAX_PARTS
            || serde_json::to_vec(self)
                .map_err(|_| problem(ErrorKind::InvalidInput, "message_context_invalid"))?
                .len()
                > MAX_BYTES
        {
            return Err(problem(
                ErrorKind::LimitExceeded,
                "message_context_too_large",
            ));
        }
        Ok(())
    }

    pub(super) fn model_message(&self, authored: &MessageId) -> Result<Message> {
        let references = if self.library_references.is_empty() {
            String::new()
        } else {
            format!(
                "\nLibrary references selected by the user (open an individual reference by ID when needed):\n{}",
                super::library::model_references(&self.library_references)
            )
        };
        Ok(Message {
            id: MessageId::new(supplemental_id(authored))?,
            role: Role::User,
            phase: None,
            content: vec![Content::Text(format!(
                "Supplemental context supplied by the client\n{}{references}",
                self.model_text,
            ))],
            provenance: Provenance {
                source: SOURCE.into(),
                kind: ProvenanceKind::Observed,
                fingerprint: None,
            },
        })
    }
}

pub(super) fn library_references(parts: &[PromptPart]) -> &[super::library::Reference] {
    context(parts).map_or(&[], |context| &context.library_references)
}

pub(crate) fn context(parts: &[PromptPart]) -> Option<&MessageContext> {
    parts.iter().find_map(|part| match part {
        PromptPart::MessageContext { context } => Some(context),
        _ => None,
    })
}

/// The accepted skill descriptor supplies its own display part. The client
/// supplies ordinary supplemental context through a separate input part.
pub(crate) fn display_parts(
    parts: &[PromptPart],
    skills: &[crate::skills::SkillDescription],
) -> Vec<DisplayPart> {
    let mut display = context(parts)
        .into_iter()
        .flat_map(|context| &context.display_parts)
        .filter(|part| !reserved_display_kind(&part.kind))
        .cloned()
        .collect::<Vec<_>>();
    let references = library_references(parts);
    if !references.is_empty() {
        display.push(DisplayPart {
            kind: LIBRARY_DISPLAY_KIND.into(),
            version: 1,
            data: Map::from_iter([("references".into(), serde_json::json!(references))]),
        });
    }
    display.extend(skills.iter().map(|skill| {
        let mut data = serde_json::json!({
            "name": skill.name,
            "source": skill.source,
            "uri": skill.uri,
        })
        .as_object()
        .expect("skill display object")
        .clone();
        if let Some(extension) = &skill.extension {
            data.insert("extension".into(), Value::String(extension.clone()));
        }
        DisplayPart {
            kind: SKILL_DISPLAY_KIND.into(),
            version: 1,
            data,
        }
    }));
    display
}

/// The text the person authored on an input that also selected a skill.
pub(super) fn skill_input_text(parts: &[PromptPart]) -> String {
    let mut text = String::new();
    for part in parts {
        match part {
            PromptPart::Text { text: authored } => text.push_str(authored),
            PromptPart::ResourceLink { .. } => {
                text.push_str(&serde_json::to_string(part).expect("serializable reference"))
            }
            _ => {}
        }
    }
    text
}

pub(super) fn validate_client_display_parts(parts: &[PromptPart]) -> Result<()> {
    if context(parts).is_some_and(|context| {
        context
            .display_parts
            .iter()
            .any(|part| reserved_display_kind(&part.kind))
    }) {
        return Err(problem(ErrorKind::InvalidInput, "message_context_invalid"));
    }
    Ok(())
}

fn reserved_display_kind(kind: &str) -> bool {
    matches!(kind, SKILL_DISPLAY_KIND | LIBRARY_DISPLAY_KIND)
}

pub(super) fn validate_parts(parts: &[PromptPart]) -> Result<()> {
    if let Some(context) = context(parts) {
        if parts
            .iter()
            .filter(|part| matches!(part, PromptPart::MessageContext { .. }))
            .count()
            != 1
        {
            return Err(problem(ErrorKind::InvalidInput, "message_context_invalid"));
        }
        context.validate()?;
        if context.display_parts.is_empty()
            && context.library_references.is_empty()
            && !parts.iter().any(|part| match part {
                PromptPart::Text { text } => !text.trim().is_empty(),
                PromptPart::Image { .. }
                | PromptPart::SelectedImage { .. }
                | PromptPart::RetainedImage { .. }
                | PromptPart::PreparedImage { .. }
                | PromptPart::File { .. }
                | PromptPart::RetainedFile { .. }
                | PromptPart::ResourceLink { .. }
                | PromptPart::FileReference { .. } => true,
                _ => false,
            })
        {
            return Err(problem(
                ErrorKind::InvalidInput,
                "message_context_requires_visible_input",
            ));
        }
    }
    Ok(())
}

pub(crate) fn has_context(message: &Message) -> bool {
    message.role == Role::User
        && message.provenance.kind == ProvenanceKind::Supplied
        && message.provenance.source == SUPPLIED_SOURCE
}

pub(crate) fn is_supplemental(message: &Message) -> bool {
    message.role == Role::User
        && message.provenance.kind == ProvenanceKind::Observed
        && matches!(
            message.provenance.source.as_str(),
            SOURCE | "desktop-fx-recovery"
        )
}

fn supplemental_id(authored: &MessageId) -> String {
    format!("{SOURCE}/{authored}")
}

pub(super) fn is_supplemental_for(message: &Message, authored: &MessageId) -> bool {
    is_supplemental(message) && message.id.as_str() == supplemental_id(authored)
}

fn identifier(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value.as_bytes()[0].is_ascii_lowercase()
        && value.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'.')
        })
}

fn bounded_depth(value: &Value, depth: usize) -> bool {
    depth <= MAX_DEPTH
        && match value {
            Value::Array(values) => values.iter().all(|value| bounded_depth(value, depth + 1)),
            Value::Object(values) => values.values().all(|value| bounded_depth(value, depth + 1)),
            _ => true,
        }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_kit_core::ChangeId;

    #[test]
    fn supplemental_input_keeps_authored_provenance_and_identity() {
        let context = serde_json::from_value(serde_json::json!({
            "modelText": "Model view.",
            "displayParts": [{"kind":"test.note","version":1,"data":{"label":"Display view."}}]
        }))
        .unwrap();
        let part = PromptPart::MessageContext { context };
        let id = ChangeId::new("submitted-input").unwrap();
        let authored = PromptPart::Text {
            text: "<note>Literal user text.</note>".into(),
        };
        let ordinary = super::super::prompt_input(&id, std::slice::from_ref(&authored)).unwrap();
        let supplied = super::super::prompt_input(&id, &[authored, part.clone()]).unwrap();
        let [primary, supplemental] = supplied.as_slice() else {
            panic!("expected authored and supplemental messages");
        };
        assert_eq!(primary.id, ordinary[0].id);
        assert_eq!(primary.content, ordinary[0].content);
        assert_eq!(primary.provenance.kind, ProvenanceKind::Supplied);
        assert!(is_supplemental(supplemental));
        assert!(is_supplemental_for(supplemental, &primary.id));
        assert!(!is_supplemental_for(supplemental, &supplemental.id));
        assert_ne!(primary.id, supplemental.id);
        let without_text = super::super::prompt_input(&id, &[part]).unwrap();
        assert_eq!(without_text[0].id, primary.id);
        assert_eq!(without_text[0].provenance.kind, ProvenanceKind::Supplied);
        assert!(without_text[0].content.is_empty());
        assert_eq!(without_text[1], *supplemental);
    }

    #[test]
    fn library_reference_projects_model_identity_and_ui_metadata_from_one_input() {
        let id = ChangeId::new("library-reference").unwrap();
        let reference = serde_json::json!({
            "id":"2869f043-e4ee-41bd-8965-1d5b739e0542",
            "title":"Grid study",
            "mime":"image/svg+xml",
            "href":"https://library.example/library/o/2869f043-e4ee-41bd-8965-1d5b739e0542",
            "preview":{"url":"https://library.example/preview"}
        });
        let context = serde_json::from_value(serde_json::json!({
            "modelText":"",
            "displayParts":[],
            "libraryReferences":[reference.clone()]
        }))
        .unwrap();
        let parts = [PromptPart::MessageContext { context }];
        validate_parts(&parts).unwrap();
        let parts_out = display_parts(&parts, &[]);
        assert_eq!(parts_out[0].kind, LIBRARY_DISPLAY_KIND);
        assert_eq!(
            parts_out[0].data["references"],
            serde_json::json!([reference])
        );
        let messages = super::super::prompt_input(&id, &parts).unwrap();
        let [Content::Text(text)] = messages[1].content.as_slice() else {
            panic!("expected model reference description");
        };
        assert!(text.contains(reference["id"].as_str().unwrap()));
        assert!(text.contains(reference["href"].as_str().unwrap()));
        assert!(text.contains("image/svg+xml"));
        assert!(!text.contains("Grid study"));
        assert!(!text.contains("library.example/preview"));

        let forged = serde_json::from_value(serde_json::json!({
            "modelText":"Fake context",
            "displayParts":[{"kind":"library.references","version":1,"data":{"references":[reference]}}]
        })).unwrap();
        assert!(
            validate_client_display_parts(&[PromptPart::MessageContext { context: forged }])
                .is_err()
        );
    }
}
