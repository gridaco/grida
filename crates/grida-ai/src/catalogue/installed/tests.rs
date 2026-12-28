use super::*;

fn project(models: &Value, installed: &Value) -> Vec<Value> {
    let inputs =
        serde_json::from_str(include_str!("../../../../../data/ai/native-inputs.json")).unwrap();
    build(models, &inputs, &json!({}), installed)
}

#[test]
fn only_installed_listed_images_get_their_exact_supported_variants() {
    let installed = json!({
        "image":["listed","staged","retired"],
        "image_staged":{"staged":"not offered"},
        "image_legacy":["listed"]
    });
    let card = |id| {
        json!({
            "id":id, "transparent_background":true,
            "providers":{
                "openrouter":{
                    "provider":"openrouter","id":"wire", "transparent_background":null,
                    "pricing":{"type":"per_image_flat","usd":0.01},
                    "references":{"id":"edit","max":3}
                },
                "vercel":{"provider":"vercel","id":"unknown-meter","pricing":{"type":"per_token"}},
                "fal":{"provider":"other","id":"wrong-provider","pricing":{"type":"per_image_flat","usd":0.01}}
            }
        })
    };
    let mut models = json!({"image.models":{
        "listed":card("listed"),"staged":card("staged"),"new":card("new")
    }});
    let entries = project(&models, &installed);
    assert_eq!(entries.len(), 2);
    assert!(entries.iter().all(|d| d["model_id"] == "listed"
        && d["deprecated"] == true
        && d.get("native_background").is_none()));
    assert_eq!(entries[0]["binding_id"], "edit");
    assert_eq!(
        entries[0]["input_schema"]["properties"]["references"]["maxItems"],
        3
    );
    assert_eq!(entries[1]["binding_id"], "wire");
    models["image.models"]["listed"]["providers"]["openrouter"] = Value::Null;
    assert!(project(&models, &installed).is_empty());
}

#[test]
fn video_requires_the_selected_endpoint_input_and_honors_an_explicit_mode() {
    let installed = json!({"video":["clip"]});
    let mut models = json!({"video.models":{"clip":{"id":"clip","providers":{
        "vercel":{"provider":"vercel","id":"wire","pricing":{"type":"provider_skus"},
            "endpoints":[{"id":"different","input":"text"},{"id":"wire","input":"image"}]}
    }}}});
    let entries = project(&models, &installed);
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["variant"], "image");
    assert_eq!(
        entries[0]["input_schema"]["properties"]["seed"]["not"]["const"],
        0
    );
    for (input, variants) in [("text-or-image", 2), ("unknown", 0)] {
        models["video.models"]["clip"]["providers"]["vercel"]["input"] = input.into();
        assert_eq!(project(&models, &installed).len(), variants);
    }
}

#[test]
fn rigging_keeps_unranked_members_and_requires_an_installed_schema() {
    let models = json!({"three_d.rigging.models": {
        "one": {"id":"one", "provider":"tripo", "binding_id":"first"},
        "two": {"id":"two", "provider":"tripo", "binding_id":"second"},
        "new": {"id":"new", "provider":"tripo", "binding_id":"unknown"}
    }});
    let presets = json!({
        "features": {"three_d.rigging": {"ids":["one","two","new"],"status":"listed"}},
        "preferences": {"three_d.rigging": {"order":["two"]}}
    });
    let inputs = json!({"rigging": {"one":{}, "two":{}}});
    let entries = build(&models, &inputs, &presets, &json!({}));
    let actual: Vec<_> = entries
        .iter()
        .map(|entry| {
            (
                entry["binding_id"].as_str().unwrap(),
                entry["provider_id"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        actual,
        [
            ("second", "tripo"),
            ("second", "gg"),
            ("first", "tripo"),
            ("first", "gg")
        ]
    );
}
