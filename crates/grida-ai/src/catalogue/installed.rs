//! Installed native contracts. Membership comes from the frozen SDK inventory
//! and product feature sets. A new public model alone cannot add an operation.

use crate::media::MEDIA_BYTES;
use serde_json::{Value, json};
use std::sync::LazyLock;

const SCHEMA: &str = "https://json-schema.org/draft/2020-12/schema";

pub(super) fn operations() -> Vec<Value> {
    static OPERATIONS: LazyLock<Vec<Value>> = LazyLock::new(|| {
        let read =
            |data: &[u8]| serde_json::from_slice(data).expect("validated native catalogue input");
        build(
            &read(include_bytes!(
                "../../../../packages/grida-ai/node_modules/@grida/ai-models/models.json"
            )),
            &read(include_bytes!("../../../../data/ai/native-inputs.json")),
            &read(include_bytes!("../../../../data/ai/presets.json")),
            &read(include_bytes!(
                "../../../../data/ai/compat/installed-v1.json"
            )),
        )
    });
    // Gateway overlays mutate the caller's copy.
    OPERATIONS.clone()
}

fn ids(value: &Value) -> impl Iterator<Item = &str> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

fn has_binding(value: &Value) -> bool {
    value.as_str().is_some_and(|id| !id.is_empty())
}

fn build(models: &Value, inputs: &Value, presets: &Value, installed: &Value) -> Vec<Value> {
    let mut result = Vec::new();
    for kind in ["image", "video"] {
        let cards = &models[format!("{kind}.models")];
        for id in ids(&installed[kind]) {
            let card = &cards[id];
            if card["id"] != id || (kind == "image" && installed["image_staged"].get(id).is_some())
            {
                continue;
            }
            for provider in ["vercel", "fal", "openrouter"] {
                let route = &card["providers"][provider];
                if route["provider"] != provider || !has_binding(&route["id"]) {
                    continue;
                }
                if kind == "image" {
                    let legacy = ids(&installed["image_legacy"]).any(|legacy| legacy == id);
                    images(&mut result, card, provider, route, legacy, inputs);
                } else {
                    videos(&mut result, card, provider, route, inputs);
                }
            }
        }
    }
    let features = &presets["features"];
    // The specialized adapters implement particular endpoints and input modes.
    // Keep these checks aligned with MediaRoutes before admitting preset IDs.
    for (family, kind, input, id) in [
        (
            "audio.sound_effects",
            "sound-effect",
            "sound_effect",
            "eleven_text_to_sound_v2",
        ),
        (
            "audio.text_to_speech",
            "text-to-speech",
            "speech_json",
            "eleven_v3",
        ),
    ] {
        let card = &models[format!("{family}.models")][id];
        if ids(&features[family]["ids"]).any(|member| member == id)
            && card["id"] == id
            && card["provider"] == "elevenlabs"
            && card["input"]["type"] == "text"
            && card["output"]["default_format"] == "mp3"
        {
            result.push(operation(
                json!({"kind":kind, "model_id":id, "provider_id":"elevenlabs", "binding_id":id}),
                "text",
                &features[family]["status"],
                &inputs[input],
            ));
        }
    }
    for id in ids(&features["three_d"]["ids"]) {
        let card = &models["three_d.models"][id];
        let variant = match id {
            "fal-ai/hunyuan-3d/v3.1/pro/text-to-3d" => "text",
            "fal-ai/hunyuan-3d/v3.1/pro/image-to-3d" | "fal-ai/trellis-2" => "image",
            _ => continue,
        };
        if card["id"] != id
            || card["provider"] != "fal"
            || card["output"]["primary"] != "glb"
            || card["input"]["type"] != variant
        {
            continue;
        }
        result.push(operation(
            json!({"kind":"three-d", "model_id":id, "provider_id":"fal", "binding_id":id}),
            variant,
            &features["three_d"]["status"],
            &inputs[format!("three_d_{variant}")],
        ));
    }
    let generation = &features["three_d.model_generation"];
    for id in ids(&generation["ids"]) {
        let card = &models["three_d.model_generation.models"][id];
        if card["id"] != id || card["provider"] != "tripo" || !has_binding(&card["binding_id"]) {
            continue;
        }
        for variant in ids(&card["inputs"]) {
            let schema = &inputs["model_generation"][id][variant];
            if !schema.is_object() || !matches!(variant, "text" | "image" | "multiview") {
                continue;
            }
            for provider in ["tripo", "gg"] {
                result.push(operation(
                    json!({"kind":"three-d","feature":"model-generation","model_id":id,
                        "provider_id":provider,"binding_id":card["binding_id"]}),
                    variant,
                    &generation["status"],
                    schema,
                ));
            }
        }
    }
    // MediaOperations compares the complete slash-separated selector, then
    // appends RiggingOperations in product order.
    result.sort_by_cached_key(|item| {
        ["kind", "model_id", "provider_id", "variant"]
            .map(|key| item[key].as_str().unwrap_or_default())
            .join("/")
    });
    rigging(&mut result, models, inputs, presets);
    result
}

fn images(
    result: &mut Vec<Value>,
    card: &Value,
    provider: &str,
    route: &Value,
    legacy: bool,
    inputs: &Value,
) {
    let pricing = &route["pricing"];
    match pricing["type"].as_str() {
        Some("per_image_flat" | "per_image_tiered") => {}
        Some("per_token") if pricing["input"].is_number() && pricing["output"].is_number() => {}
        _ => return,
    }
    let background = route
        .get("transparent_background")
        .unwrap_or(&card["transparent_background"])
        == true;
    for variant in ["text", "references"] {
        let references = variant == "references";
        let binding = if references {
            &route["references"]
        } else {
            route
        };
        let Some(id) = binding["id"].as_str().filter(|id| !id.is_empty()) else {
            continue;
        };
        let mut metadata =
            json!({"kind":"image","model_id":card["id"],"provider_id":provider,"binding_id":id});
        let mut input = inputs["image"].clone();
        let properties = input["properties"]
            .as_object_mut()
            .expect("image properties");
        let fal25 = provider == "fal"
            && matches!(
                id.strip_prefix("openai/gpt-image-2.5/")
                    .and_then(|s| s.split_once('/')),
                Some(("flare" | "sunburst", "text-to-image" | "edit"))
            );
        let router25 = provider == "openrouter"
            && matches!(
                id,
                "openai/gpt-image-2.5-flare" | "openai/gpt-image-2.5-sunburst"
            );
        if fal25 {
            properties.shift_remove("aspect_ratio");
        }
        if fal25 || router25 {
            properties.shift_remove("seed");
        }
        if background {
            properties["background"]["enum"] = json!(["auto", "opaque", "transparent"]);
        }
        if references {
            let Some(max) = binding["max"]
                .as_u64()
                .filter(|n| (1..=9_007_199_254_740_991).contains(n))
            else {
                continue;
            };
            metadata["references_max"] = max.into();
            let mut rule = inputs["image_references"].clone();
            rule["maxItems"] = max.into();
            properties.insert("references".into(), rule);
            input["required"]
                .as_array_mut()
                .expect("required image fields")
                .push("references".into());
        }
        if legacy {
            metadata["deprecated"] = true.into();
        }
        if background {
            metadata["native_background"] = true.into();
        }
        result.push(operation(metadata, variant, &json!("listed"), &input));
    }
}

fn videos(result: &mut Vec<Value>, card: &Value, provider: &str, route: &Value, inputs: &Value) {
    if !matches!(
        route["pricing"]["type"].as_str(),
        Some("per_second" | "provider_skus")
    ) {
        return;
    }
    let binding = &route["id"];
    let mode = route["input"].as_str().or_else(|| {
        if !route["input"].is_null() {
            return None;
        }
        route["endpoints"].as_array()?.iter().find_map(|endpoint| {
            let mode = endpoint["input"].as_str()?;
            (endpoint["id"] == *binding && matches!(mode, "text" | "image" | "text-or-image"))
                .then_some(mode)
        })
    });
    let lite = provider == "fal" && binding == "fal-ai/veo3.1/lite/image-to-video";
    for variant in ["text", "image"] {
        if mode != Some("text-or-image") && mode != Some(variant) {
            continue;
        }
        let mut input = inputs[match (lite, variant) {
            (true, _) => "video_lite",
            (_, "image") => "video_image",
            _ => "video",
        }]
        .clone();
        if provider == "vercel" {
            input["properties"]["seed"]["not"] = json!({"const":0});
        }
        if lite && variant == "text" {
            let properties = input["properties"]
                .as_object_mut()
                .expect("video properties");
            properties.shift_remove("image");
            properties.shift_remove("image_url");
            input
                .as_object_mut()
                .expect("video schema")
                .shift_remove("oneOf");
        }
        result.push(operation(
            json!({"kind":"video","model_id":card["id"],"provider_id":provider,"binding_id":binding}),
            variant, &json!("listed"), &input,
        ));
    }
}

fn schema(input: &Value) -> Value {
    let mut schema = json!({"$schema": SCHEMA});
    schema
        .as_object_mut()
        .unwrap()
        .extend(input.as_object().expect("native input schema").clone());
    schema
}

fn operation(mut metadata: Value, variant: &str, status: &Value, input: &Value) -> Value {
    let (field, mime, max_items, bytes) = match metadata["kind"].as_str() {
        Some("image") => ("images", "image/*", json!("n"), MEDIA_BYTES),
        Some("video") => ("videos", "video/*", json!(16), MEDIA_BYTES),
        Some("three-d") => ("glb", "model/gltf-binary", json!(1), MEDIA_BYTES),
        _ => ("audio", "audio/mpeg", json!(1), 16 * 1024 * 1024),
    };
    metadata["variant"] = variant.into();
    metadata["status"] = status.clone();
    metadata["input_schema"] = schema(input);
    metadata["output"] = json!({
        "representation":"native", "data":"Uint8Array", "field":field,
        "cardinality": if max_items == 1 {"one"} else {"many"},
        "media_types":[mime], "max_items":max_items, "max_total_bytes":bytes,
    });
    metadata
}

fn rigging(result: &mut Vec<Value>, models: &Value, inputs: &Value, presets: &Value) {
    let check = &models["three_d.rig_check.operation"];
    let mut pair = |mut descriptor: Value| {
        result.push(descriptor.clone());
        descriptor["provider_id"] = "gg".into();
        result.push(descriptor);
    };
    if check["provider"] == "tripo" && check["binding_id"] == "rig-check" {
        pair(json!({
            "kind":"three-d","provider_id":"tripo","variant":"mesh","feature":"rig-check",
            "binding_id":check["binding_id"],"status":"listed","input_schema":schema(&inputs["rig_check"]),
            "output":{"representation":"structured","schema":{
                "$schema":SCHEMA,"type":"object","additionalProperties":false,
                "properties":{
                    "riggable":{"type":"boolean"},
                    "rig_type":{"type":"string","enum":check["rig_types"]},
                    "task":{"type":"object","additionalProperties":false,
                        "properties":{
                            "id":{"type":"string","x-grida-nonblank":true,"maxLength":105},
                            "credits_consumed":{"type":"number","minimum":0}
                        },"required":["id"]}
                },"required":["riggable","rig_type","task"]
            }}
        }));
    }
    let feature = &presets["features"]["three_d.rigging"];
    let preferences = &presets["preferences"]["three_d.rigging"];
    let cards = &models["three_d.rigging.models"];
    let mut ordered: Vec<_> = ids(&feature["ids"]).collect();
    ordered.sort_by_key(|&id| {
        (
            preferences["default_id"] != id,
            ids(&preferences["order"])
                .position(|member| member == id)
                .unwrap_or(usize::MAX),
            cards[id]["label"].as_str(),
            id,
        )
    });
    for id in ordered {
        let card = &cards[id];
        if card["id"] != id
            || card["provider"] != "tripo"
            || !has_binding(&card["binding_id"])
            || !inputs["rigging"][id].is_object()
        {
            continue;
        }
        pair(json!({
            "kind":"three-d","provider_id":"tripo","variant":"mesh","feature":"rigging",
            "model_id":id,"binding_id":card["binding_id"],"status":feature["status"],
            "input_schema":schema(&inputs["rigging"][id]),
            "output":{"representation":"native","field":"glb","cardinality":"one","data":"Uint8Array",
                "media_types":["model/gltf-binary"],"max_items":1,"max_total_bytes":MEDIA_BYTES},
        }));
    }
}

#[cfg(test)]
mod tests;
