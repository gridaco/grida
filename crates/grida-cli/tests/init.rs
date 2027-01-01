//! Opt-in release acceptance for the public examples. Keep CI on local fixtures.
use grida_cli::http::Transport;
use serde_json::{Value, json};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

#[tokio::test]
#[ignore = "downloads three published projects from the public examples registry"]
async fn install_published_examples() {
    let root = tempfile::tempdir().unwrap();
    let catalog = grida_registry::fetch_catalog(
        &Transport::new(None).unwrap(),
        "https://grida.co/examples/registry/v1/index.json",
        &CancellationToken::new(),
    )
    .await
    .unwrap();
    for id in [
        "film-grida-logo-motion",
        "film-tom-tom",
        "film-stellar-parallax",
    ] {
        let entry = catalog.resolve(id).unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_grida"))
            .current_dir(root.path())
            .args(["init", "--example", id, "--json", "--no-input"])
            .output()
            .await
            .unwrap();
        assert!(output.status.success(), "{id}: {output:?}");
        assert!(output.stderr.is_empty());
        let result: Value = serde_json::from_slice(&output.stdout).unwrap();
        let directory = root.path().join(id).canonicalize().unwrap();
        assert!(directory.read_dir().unwrap().next().unwrap().is_ok());
        assert_eq!(
            result,
            json!({
                "id": id, "directory": directory, "entrypoint": entry.entrypoint,
                "bytes": entry.bytes, "sha256": entry.sha256,
            })
        );
        println!("{result}");
    }
    assert_eq!(root.path().read_dir().unwrap().count(), 3);
}
