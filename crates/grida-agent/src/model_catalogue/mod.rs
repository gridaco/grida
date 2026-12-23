//! Public Models V2 facts for native HTTP profiles. The transport checks the
//! endpoint and credential, and supervised launches carry their own binding.

use agent_kit_core::ModelId;
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroU64;
use std::sync::LazyLock;

// A malformed pin must fail the catalogue tests. At runtime it cannot grant
// an image capability or raise a context ceiling.
static BUNDLED: LazyLock<serde_json::Result<Catalogue>> = LazyLock::new(|| {
    Catalogue::read(
        include_bytes!("../../../../packages/grida-ai/node_modules/@grida/ai-models/models.json"),
        include_bytes!("../../../../data/ai/presets.json"),
    )
});

pub(crate) fn openrouter_png_model(model: &ModelId) -> bool {
    BUNDLED
        .as_ref()
        .is_ok_and(|facts| facts.openrouter_png.contains(model.as_str()))
}

pub(crate) fn responses_png_model(model: &ModelId) -> bool {
    responses(model).is_some_and(|binding| binding.png)
}

pub(crate) fn responses_window(model: &ModelId) -> Option<NonZeroU64> {
    responses(model)?.window
}

fn responses(model: &ModelId) -> Option<&'static Responses> {
    BUNDLED.as_ref().ok()?.responses.get(model.as_str())
}

#[derive(Default)]
struct Catalogue {
    openrouter_png: BTreeSet<String>,
    responses: BTreeMap<String, Responses>,
}

struct Responses {
    png: bool,
    window: Option<NonZeroU64>,
}

#[derive(Deserialize)]
struct Models {
    #[serde(rename = "text.catalog")]
    text: BTreeMap<String, TextModel>,
}

#[derive(Deserialize)]
struct Presets {
    excluded_text_ids: BTreeSet<String>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct TextModel {
    id: String,
    reference_provider: String,
    deprecated: bool,
    tool_call: bool,
    image_input_mimes: Vec<String>,
    context_window: Option<serde_json::Number>,
    providers: Providers,
}

#[derive(Default, Deserialize)]
struct Providers {
    openai: Option<Binding>,
    openrouter: Option<Binding>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Binding {
    id: String,
    provider: String,
    url: String,
    deprecated: bool,
    capabilities: Capabilities,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Capabilities {
    tools: bool,
    image_input: bool,
    streaming: Option<bool>,
}

impl Catalogue {
    fn read(models: &[u8], presets: &[u8]) -> serde_json::Result<Self> {
        let Models { text } = serde_json::from_slice(models)?;
        let Presets { excluded_text_ids } = serde_json::from_slice(presets)?;
        let mut catalogue = Self::default();
        for (id, model) in text {
            let png = |binding: &Binding| {
                model.tool_call
                    && model
                        .image_input_mimes
                        .iter()
                        .any(|mime| mime == "image/png")
                    && binding.capabilities.tools
                    && binding.capabilities.image_input
            };
            if let Some(binding) = model.providers.openrouter
                && chat_identifier(&id)
                && model.id == id
                && !excluded_text_ids.contains(&id)
                && !model.deprecated
                && binding.provider == "openrouter"
                && !binding.deprecated
                && binding.id == id
                && binding.url == format!("https://openrouter.ai/{id}")
                && binding.capabilities.streaming != Some(false)
                && png(&binding)
            {
                catalogue.openrouter_png.insert(id);
            }
            // Responses uses the exact wire selector. Its context capacity
            // applies independently of PNG support and Desktop exclusions.
            if let Some(binding) = model.providers.openai
                && model.reference_provider == "openai"
                && binding.provider == "openai"
                && !binding.id.is_empty()
            {
                let facts = Responses {
                    png: png(&binding),
                    window: model
                        .context_window
                        .and_then(|n| n.as_u64())
                        .filter(|&n| n <= 9_007_199_254_740_991)
                        .and_then(NonZeroU64::new),
                };
                if catalogue
                    .responses
                    .insert(binding.id.clone(), facts)
                    .is_some()
                {
                    return Err(serde::de::Error::custom(format!(
                        "duplicate OpenAI binding: {}",
                        binding.id
                    )));
                }
            }
        }
        Ok(catalogue)
    }
}

// Same selector grammar as Desktop's isChatModelIdentifier.
fn chat_identifier(id: &str) -> bool {
    id.len() <= 128
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:@/-".contains(&b))
}

#[cfg(test)]
mod tests;
