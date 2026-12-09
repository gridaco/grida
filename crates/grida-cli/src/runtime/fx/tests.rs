use super::*;
use crate::host::Environment;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::{fs, os::unix::fs::PermissionsExt};

const SQUARE_1024_PNG: &str = "iVBORw0KGgoAAAANSUhEUgAABAAAAAQAAQAAAABXZhYuAAAAlklEQVR42u3BAQEAAACCIP+vbkhAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADvBgQeAAEN3jhkAAAAAElFTkSuQmCC";

const PROMPT: &str = "Draw a pear";
const AUTHORITY: &str = "0123456789abcdef0123456789abcdef";

#[test]
fn only_the_admitted_image_shape_uses_fx() {
    let catalog = grida_ai::Catalog::bundled();
    let selector = grida_ai::Selector {
        kind: "image".into(),
        provider: "openrouter".into(),
        model_id: SUNBURST.into(),
        variant: Some("text".into()),
        feature: None,
    };
    let accepted = catalog
        .parse_input(&selector, json!({"prompt":PROMPT,"quality":"max"}))
        .unwrap();
    assert!(Image::for_operation(&accepted).is_some());
    for input in [
        json!({"prompt":PROMPT}),
        json!({"prompt":PROMPT,"quality":"max","n":2}),
        json!({"prompt":PROMPT,"quality":"max","aspect_ratio":"16:9"}),
        json!({"prompt":PROMPT,"quality":"max","background":"transparent"}),
        json!({"prompt":PROMPT,"quality":"max","size":"1152x2496"}),
    ] {
        let rejected = catalog.parse_input(&selector, input).unwrap();
        assert!(Image::for_operation(&rejected).is_none());
    }
}

#[tokio::test]
#[ignore = "requires the published FX binary and a private Unix socket"]
async fn published_fx_admits_the_production_route_without_provider_credentials() {
    let engine = std::env::var_os("GRIDA_TEST_FX_EXECUTABLE").unwrap();
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("profile");
    let mut env = Environment::from([
        ("HOME".into(), root.path().into()),
        ("GRIDA_HOME".into(), home.as_os_str().to_owned()),
        ("GRIDA_CLI_HOSTED_FX".into(), "/bin/sh".into()),
    ]);
    let cancel = CancellationToken::new();
    assert!(installed::open(&env, &cancel).await.unwrap().is_none());
    assert!(!home.exists());
    env.insert("GRIDA_CLI_HOSTED_FX".into(), engine);
    let installed = installed::open(&env, &cancel).await.unwrap().unwrap();
    let mut image = Image {
        prompt: PROMPT,
        background: None,
        size: None,
    };
    let (_, omitted_ceiling) = installed.host.forecast(&image, &cancel).await.unwrap();
    assert_eq!(omitted_ceiling, "0.7");
    assert!(!installed.host.directory.join(".fx/host-calls").exists());
    image.size = Some("1024x1024");
    let (_, explicit_ceiling) = installed.host.forecast(&image, &cancel).await.unwrap();
    assert_eq!(explicit_ceiling, "0.5");
    let media = installed
        .host
        .generate(image, adapter::Sender::Synthetic(SQUARE_1024_PNG), &cancel)
        .await
        .unwrap_or_else(|error| {
            let record = installed
                .host
                .directory
                .join(run_path(&installed.host.authority));
            let events = fs::read_to_string(record.join("events.jsonl")).unwrap_or_default();
            panic!("{error:?}\n{events}");
        })
        .unwrap();
    let png = STANDARD.decode(SQUARE_1024_PNG).unwrap();
    assert_eq!(media.assets[0].data, png);
    let id = &installed.host.authority;
    let result = installed.host.status(id, id, &cancel).await.unwrap();
    assert_eq!(result.status, "ok");
    assert_eq!(result.route.as_deref(), Some(OPENROUTER));
    assert_eq!(
        fs::read(
            installed
                .host
                .directory
                .join(result.artifact_path(id).unwrap())
        )
        .unwrap(),
        png
    );
}

#[tokio::test]
#[ignore = "requires the published FX binary and a private Unix socket"]
async fn published_fx_recovers_original_image_after_lost_reply() {
    let engine = std::env::var_os("GRIDA_TEST_FX_EXECUTABLE")
        .map(PathBuf::from)
        .unwrap();
    let root = tempfile::Builder::new()
        .prefix("cli-fx-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in("/tmp")
        .unwrap();
    let directory = root.path().canonicalize().unwrap();
    let cancel = CancellationToken::new();

    // Keep the actual engine but deliberately discard start's final reply.
    let wrapper = root.path().join("engine");
    let engine = engine.to_str().unwrap().replace('\'', "'\"'\"'");
    fs::write(
        &wrapper,
        format!(
            r#"#!/bin/sh
set -eu
test "$#" -eq 1 && test "$1" = call-host
test "$GRIDA_FX_NETWORK" = off
test -z "${{OPENROUTER_API_KEY+x}}"
input=$(/bin/cat)
case "$input" in
  *'"kind":"start"'*)
    printf 'start\n' >> trace
    printf '%s\n' "$input" | '{engine}' "$1" > start-reply
    /usr/bin/head -n 1 start-reply;;
  *'"kind":"prepare"'*|*'"kind":"status"'*)
    printf '%s\n' "$input" | '{engine}' "$1";;
  *) exit 2;;
esac
"#
        ),
    )
    .unwrap();
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o700)).unwrap();
    let host = FxHost {
        executable: wrapper,
        directory: directory.clone(),
        socket_directory: directory,
        authority: AUTHORITY.into(),
        offline: true,
    };
    let image = Image {
        prompt: PROMPT,
        background: None,
        size: None,
    };
    let result = host
        .generate(image, adapter::Sender::Synthetic(adapter::PNG), &cancel)
        .await
        .unwrap_or_else(|error| {
            let replies = fs::read_to_string(root.path().join("start-reply")).unwrap_or_default();
            panic!("{error:?}\n{replies}");
        })
        .expect("installed FX prepares the synthetic BYOK request");
    let png = STANDARD.decode(adapter::PNG).unwrap();
    assert_eq!(result.assets.len(), 1);
    assert_eq!(result.assets[0].data, png);
    assert_eq!(result.assets[0].media_type, "image/png");
    let frames = fs::read_to_string(root.path().join("start-reply")).unwrap();
    let accepted: Value = serde_json::from_str(frames.lines().next().unwrap()).unwrap();
    assert_eq!(accepted["kind"], "fx-host-call-accepted-v1");
    let id = accepted["request_id"].as_str().unwrap();
    assert_eq!(id, AUTHORITY);
    let wrong = host.status(id, "other-authority", &cancel).await.unwrap();
    assert_eq!(wrong.status, "refused");
    assert_eq!(wrong.error.unwrap()["code"], "request_unknown");
    let saved = host.status(id, AUTHORITY, &cancel).await.unwrap();
    assert_eq!(
        saved.invocation_id.as_deref(),
        accepted["invocation_id"].as_str()
    );
    assert_eq!(
        saved.attempt.unwrap(),
        accepted["attempt"].as_u64().unwrap()
    );
    assert_eq!(saved.status, "ok");
    let artifact = root.path().join(saved.artifact_path(id).unwrap());
    assert_eq!(fs::read(artifact).unwrap(), png);
    assert_eq!(fs::read(root.path().join("trace")).unwrap(), b"start\n");
}
