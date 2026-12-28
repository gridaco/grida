//! Shared by the native build scripts. Setup verifies the upstream ZIP and
//! publishes the release record. Cargo only reads that local snapshot.

use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

const SETUP: &str = "Run `python3 scripts/ai-catalogue/setup.py` from the repository root.";

fn read(path: &Path) -> Vec<u8> {
    println!("cargo::rerun-if-changed={}", path.display());
    fs::read(path).unwrap_or_else(|error| panic!("{}: {error}. {SETUP}", path.display()))
}

fn json(path: &Path) -> Value {
    serde_json::from_slice(&read(path))
        .unwrap_or_else(|error| panic!("{}: {error}. {SETUP}", path.display()))
}

pub fn embed() {
    let cache = Path::new("../../.cache/grida-models");
    let version = read(Path::new("../../data/ai/models.version"));
    let release = json(&cache.join("release.json"));
    let digest = release["sha256"].as_str().unwrap_or_default();
    assert!(
        digest.len() == 64
            && digest
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
        "Invalid Models release digest. {SETUP}"
    );

    let snapshot = cache.join(digest);
    let manifest = json(&snapshot.join("manifest.json"));
    let tag = release["tag"].as_str().unwrap_or_default();
    assert!(
        version.trim_ascii() == b"v2"
            && tag.starts_with("v2.")
            && manifest["name"] == "grida-models"
            && manifest["schema_version"] == 2
            && manifest["version"] == tag,
        "Models manifest does not match the selected V2 release. {SETUP}"
    );

    let models = read(&snapshot.join("models.json"));
    let expected = &manifest["files"]["models.json"];
    let actual: String = Sha256::digest(&models)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    assert!(
        expected["bytes"] == models.len() && expected["sha256"] == actual,
        "models.json does not match the manifest for {tag}. {SETUP}"
    );
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("Cargo output directory"));
    fs::write(out.join("models.json"), models).expect("write verified Models data");
}
