use super::*;
use serde_json::{Value, json};

const ID: &str = "fixture/new";

fn card() -> Value {
    json!({
        "id": ID,
        "reference_provider": "openai",
        "context_window": 64_000,
        "tool_call": true,
        "image_input_mimes": ["image/png"],
        "providers": {
            "openrouter": {
                "provider": "openrouter",
                "id": ID,
                "url": "https://openrouter.ai/fixture/new",
                "capabilities": {"tools": true, "image_input": true}
            },
            "openai": {
                "provider": "openai",
                "id": "wire",
                "capabilities": {"tools": true, "image_input": true}
            }
        }
    })
}

fn read(model: Value, excluded: &[&str]) -> Catalogue {
    Catalogue::read(
        &serde_json::to_vec(&json!({"text.catalog": {ID: model}})).unwrap(),
        &serde_json::to_vec(&json!({"excluded_text_ids": excluded})).unwrap(),
    )
    .unwrap()
}

#[test]
fn bundled_profiles_are_readable() {
    let facts = BUNDLED.as_ref().expect("valid Models V2 and Grida presets");
    assert!(!facts.openrouter_png.is_empty());
    assert!(facts.responses.values().any(|binding| binding.png));
    assert!(
        facts
            .responses
            .values()
            .any(|binding| binding.window.is_some())
    );
}

#[test]
fn ambiguous_or_unreadable_inputs_cannot_grant_capabilities() {
    let presets = br#"{"excluded_text_ids":[]}"#;
    let mut second = card();
    second["id"] = json!("fixture/other");
    second["tool_call"] = json!(false);
    let duplicate = json!({"text.catalog": {ID: card(), "fixture/other": second}});
    let models = serde_json::to_vec(&duplicate).unwrap();
    assert!(Catalogue::read(&models, presets).is_err());
    assert!(Catalogue::read(b"{}", presets).is_err());
    assert!(Catalogue::read(br#"{"text.catalog":{}}"#, b"{}").is_err());
}

#[test]
fn openrouter_requires_an_active_exact_chat_binding() {
    assert!(read(card(), &[]).openrouter_png.contains(ID));
    assert!(read(card(), &[ID]).openrouter_png.is_empty());
    for (field, value) in [
        ("/id", json!("other")),
        ("/deprecated", json!(true)),
        ("/tool_call", json!(false)),
        ("/image_input_mimes", json!(["image/jpeg"])),
        ("/providers/openrouter/id", json!("other")),
        ("/providers/openrouter/provider", json!("other")),
        (
            "/providers/openrouter/url",
            json!("https://openrouter.ai/fixture/other"),
        ),
        ("/providers/openrouter/deprecated", json!(true)),
        ("/providers/openrouter/capabilities/streaming", json!(false)),
        ("/providers/openrouter/capabilities/tools", json!(false)),
        (
            "/providers/openrouter/capabilities/image_input",
            json!(false),
        ),
    ] {
        let mut model = card();
        let (path, name) = field.rsplit_once('/').unwrap();
        model.pointer_mut(path).unwrap()[name] = value;
        assert!(read(model, &[]).openrouter_png.is_empty(), "{field}");
    }
    for id in ["", "/first", "spaces here", &"x".repeat(129)] {
        assert!(!chat_identifier(id));
    }
}

#[test]
fn responses_uses_the_openai_selector_and_separate_capability_and_window_rules() {
    let facts = read(card(), &[ID]);
    assert!(facts.responses["wire"].png);
    assert!(!facts.responses.contains_key(ID));
    assert_eq!(facts.responses["wire"].window.unwrap().get(), 64_000);
    for value in [
        json!(0),
        json!(-1),
        json!(1.5),
        json!(9_007_199_254_740_992_u64),
        Value::Null,
    ] {
        let mut model = card();
        model["context_window"] = value;
        let facts = read(model, &[]);
        assert!(facts.responses["wire"].png);
        assert!(facts.responses["wire"].window.is_none());
    }
    for path in [
        "/tool_call",
        "/providers/openai/capabilities/image_input",
        "/providers/openai/capabilities/tools",
    ] {
        let mut model = card();
        *model.pointer_mut(path).unwrap() = json!(false);
        let facts = read(model, &[]);
        assert!(!facts.responses["wire"].png);
        assert_eq!(facts.responses["wire"].window.unwrap().get(), 64_000);
    }
    for path in [
        "/reference_provider",
        "/providers/openai/provider",
        "/providers/openai/id",
    ] {
        let mut model = card();
        *model.pointer_mut(path).unwrap() = json!("");
        let facts = read(model, &[]);
        assert!(facts.responses.is_empty());
    }
}
