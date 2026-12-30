// GRIDA-SEC-013 — offline checks of the complete registry and installation contract.
use super::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    fs,
    io::{Cursor, Write},
    path::Path,
    sync::Mutex,
};
use zip::{ZipWriter, write::SimpleFileOptions};

const REGISTRY: &str = "https://registry.example/index.json";
const BASE: &str = "https://cdn.example/prefix/releases/";
const ID: &str = "3d-sample-2";
const FILE: &str = "layers/arbitrary file.xyz";

fn zip() -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    for name in [FILE, "tools/setup.py", "LICENSE"] {
        zip.start_file(name, SimpleFileOptions::default()).unwrap();
        zip.write_all(name.as_bytes()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn snapshot(bytes: &[u8]) -> Value {
    let digest = sha256(bytes);
    json!({
        "schemaVersion": 1, "assetBase": BASE,
        "examples": [{
            "id": ID,
            "project": {
                "url": format!("assets/{digest}/project.zip"),
                "sha256": digest, "bytes": bytes.len(), "contentType": "application/zip"
            }
        }]
    })
}

#[test]
fn syntax_is_independent_of_project_type() {
    for id in ["film-example", "canvas", "9", "1-2", ID] {
        assert!(valid_id(id));
    }
    for id in [
        "",
        ".",
        "UPPER",
        "name--two",
        "-a",
        "a-",
        "é",
        "a_b",
        "a/b",
        "a b",
    ] {
        assert!(!valid_id(id));
    }
    assert!(valid_digest(&"a".repeat(64)));
    for digest in [
        "a".repeat(63),
        "a".repeat(65),
        "z".repeat(64),
        "A".repeat(64),
    ] {
        assert!(!valid_digest(&digest));
    }
    assert!(valid_registry(REGISTRY));
    for url in [
        "http://registry.example/",
        "https://registry.example:444/",
        "https://user@registry.example/",
        "https://registry.example/?key",
        "https://registry.example/#fragment",
        "https://registry.example./",
        "https:///registry.example/",
        "https://registry.example/a b",
        r"https://registry.example/a\b",
    ] {
        assert!(!valid_registry(url));
    }
}

#[test]
fn checks_the_whole_snapshot_including_unselected_artifacts() {
    let data = snapshot(b"bytes");
    let parse = |value: &Value| Catalog::parse(&serde_json::to_vec(value).unwrap());
    let mut duplicate = data.clone();
    duplicate["examples"]
        .as_array_mut()
        .unwrap()
        .push(data["examples"][0].clone());
    assert_eq!(parse(&duplicate).unwrap_err(), Error::InvalidCatalog);
    duplicate["examples"][1]["id"] = json!("second");
    duplicate["examples"][1]["project"]["bytes"] = json!(0);
    assert_eq!(parse(&duplicate).unwrap_err(), Error::InvalidCatalog);
    for (pointer, invalid) in [
        ("/schemaVersion", json!(2)),
        ("/examples", json!([])),
        ("/assetBase", json!("https://cdn.example/subfolder")),
        ("/assetBase", json!("https://cdn.example/../")),
        ("/assetBase", json!("https://cdn.example/%2e%2e/")),
        ("/assetBase", json!("http://cdn.example/")),
        ("/assetBase", json!("https://user@cdn.example/")),
        ("/assetBase", json!("https://cdn.example:8443/")),
        ("/examples/0/id", json!("../bad")),
        (
            "/examples/0/project/url",
            json!("//example.org/archive.zip"),
        ),
        ("/examples/0/project/url", json!("assets/../project.zip")),
        ("/examples/0/project/sha256", json!("f".repeat(64))),
        ("/examples/0/project/bytes", json!(0)),
        ("/examples/0/project/bytes", json!(9_007_199_254_740_992u64)),
        ("/examples/0/project/contentType", json!("text/plain")),
    ] {
        let mut edited = data.clone();
        *edited.pointer_mut(pointer).unwrap() = invalid;
        assert_eq!(
            parse(&edited).unwrap_err(),
            Error::InvalidCatalog,
            "{pointer}"
        );
    }
    for path in [
        "",
        "../escape",
        "/absolute",
        r"C:\escape",
        "a//b",
        "a/./b",
        "dir/con",
    ] {
        let mut edited = data.clone();
        edited["examples"][0]["entrypoint"] = json!(path);
        assert_eq!(parse(&edited).unwrap_err(), Error::InvalidCatalog, "{path}");
    }
}

#[test]
fn refuses_existing_and_racing_destinations() {
    let tmp = tempfile::tempdir().unwrap();
    let target = tmp.path().join("occupied");
    let staging = Staging::create((&target).into()).unwrap();
    let staged = staging.create_project().unwrap();
    fs::create_dir(&target).unwrap();
    let refuse = |path: &Path, expected| {
        assert_eq!(Staging::create(path.into()).err(), Some(expected));
    };
    refuse(&target, Error::DestinationExists);
    assert_eq!(staging.publish(), Err(Error::DestinationExists));
    assert!(staged.is_dir());
    let existing = target.join("important");
    fs::write(&existing, "keep").unwrap();
    refuse(&existing, Error::DestinationExists);
    assert_eq!(staging.publish(), Err(Error::DestinationExists));
    assert_eq!(fs::read_to_string(existing).unwrap(), "keep");
    refuse(Path::new("."), Error::DestinationUnavailable);
    refuse(
        &tmp.path().join("missing/target"),
        Error::DestinationUnavailable,
    );
    #[cfg(unix)]
    {
        let dangling = tmp.path().join("link");
        std::os::unix::fs::symlink("absent", &dangling).unwrap();
        refuse(&dangling, Error::DestinationExists);
    }
}

#[cfg(unix)]
#[tokio::test]
async fn replacing_the_parent_during_download_never_extracts_or_deletes_a_replacement() {
    struct Moved(PathBuf, Vec<u8>);

    impl Transport for Moved {
        async fn get(&self, _: &str, body: &mut Body<'_>) -> Result<(), TransportError> {
            if body.is_catalog() {
                return body
                    .write_chunk(&serde_json::to_vec(&snapshot(&self.1)).unwrap())
                    .await;
            }
            body.write_chunk(&self.1).await?;
            let stage = self.0.read_dir().unwrap().next().unwrap().unwrap().path();
            fs::rename(&self.0, self.0.with_file_name("original")).unwrap();
            fs::create_dir_all(&stage).unwrap();
            fs::write(stage.join("important"), "keep").unwrap();
            Ok(())
        }
    }

    let root = tempfile::tempdir().unwrap();
    let parent = root.path().join("chosen");
    fs::create_dir(&parent).unwrap();
    let target = parent.join("project");
    let moved = Moved(parent.clone(), zip());
    assert_eq!(
        install(
            &moved,
            REGISTRY,
            ID,
            &target,
            None,
            &CancellationToken::new()
        )
        .await
        .unwrap_err(),
        Error::DestinationUnavailable
    );
    assert!(!target.exists());
    let replacement = parent.read_dir().unwrap().next().unwrap().unwrap().path();
    assert_eq!(
        fs::read_to_string(replacement.join("important")).unwrap(),
        "keep"
    );
    assert!(!replacement.join("project").exists());
    assert_eq!(root.path().join("original").read_dir().unwrap().count(), 0);
}

#[cfg(unix)]
#[test]
fn publication_refuses_a_parent_redirect_even_to_the_original_directory() {
    let root = tempfile::tempdir().unwrap();
    let parent = root.path().join("chosen");
    let original = root.path().join("original");
    fs::create_dir(&parent).unwrap();
    let target = parent.join("project");
    let stage = Staging::create((&target).into()).unwrap();
    stage.create_project().unwrap();
    fs::rename(&parent, &original).unwrap();
    std::os::unix::fs::symlink(&original, &parent).unwrap();
    assert_eq!(stage.publish(), Err(Error::DestinationUnavailable));
    assert!(!target.exists());
}

enum Reply {
    Data(Vec<u8>),
    Fail(TransportError),
    Cancel,
}

// Every expected URL gets exactly one response. Additional GETs panic.
struct Fake {
    replies: Mutex<VecDeque<(String, Reply)>>,
    cancel: CancellationToken,
}

impl Fake {
    fn new(replies: impl IntoIterator<Item = (String, Reply)>) -> Self {
        Self {
            replies: Mutex::new(replies.into_iter().collect()),
            cancel: CancellationToken::new(),
        }
    }

    fn assert_finished(&self) {
        assert!(self.replies.lock().unwrap().is_empty());
    }
}

impl Transport for Fake {
    async fn get(&self, url: &str, body: &mut Body<'_>) -> Result<(), TransportError> {
        let (expected, reply) = self
            .replies
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected GET");
        assert_eq!(url, expected);
        assert_eq!(body.is_catalog(), url == REGISTRY);
        if body.is_catalog() {
            assert_eq!(body.limit(), 2 * 1024 * 1024);
        }
        match reply {
            Reply::Data(bytes) => {
                for chunk in bytes.chunks(37) {
                    body.write_chunk(chunk).await?;
                }
                Ok(())
            }
            Reply::Fail(error) => Err(error),
            Reply::Cancel => {
                body.write_chunk(b"x").await?;
                self.cancel.cancel();
                // The core must drop a pending GET even if the host doesn't.
                tokio::task::yield_now().await;
                panic!("polled a cancelled request");
            }
        }
    }
}

fn catalog(data: Value) -> (String, Reply) {
    (
        REGISTRY.into(),
        Reply::Data(serde_json::to_vec(&data).unwrap()),
    )
}

fn project(expected: &[u8], reply: Reply) -> (String, Reply) {
    (
        format!("{BASE}assets/{}/project.zip", sha256(expected)),
        reply,
    )
}

async fn run(
    target: &Path,
    pin: Option<&str>,
    replies: Vec<(String, Reply)>,
) -> Result<Installed, Error> {
    let fake = Fake::new(replies);
    let result = install(&fake, REGISTRY, ID, target, pin, &fake.cancel).await;
    fake.assert_finished();
    result
}

#[tokio::test]
async fn lists_in_order_and_resolves_an_exact_id_without_downloading_a_zip() {
    let mut data = snapshot(b"example");
    let mut item = data["examples"][0].clone();
    item["id"] = json!("sample");
    item["type"] = json!("unrecognized");
    item["runtime"] = json!(false);
    item["source"] = json!({"unknown": ["a", "b"]});
    item["thumbnail"] = Value::Null;
    item["entrypoint"] = json!(FILE);
    data["examples"].as_array_mut().unwrap().push(item);
    let fake = Fake::new([catalog(data)]);
    let snapshot = fetch_catalog(&fake, REGISTRY, &CancellationToken::new())
        .await
        .unwrap();
    fake.assert_finished();
    assert_eq!(snapshot.asset_base().as_str(), BASE);
    assert_eq!(snapshot.entries().len(), 2);
    assert_eq!(snapshot.entries()[0].id, ID);
    assert!(snapshot.entries()[0].metadata.is_empty());
    let entry = snapshot.resolve("sample").unwrap();
    assert_eq!(entry.metadata["type"], "unrecognized");
    assert_eq!(entry.metadata["source"]["unknown"][1], "b");
    assert_eq!(entry.metadata["runtime"], false);
    assert!(entry.metadata["thumbnail"].is_null());
    assert_eq!(entry.entrypoint.as_deref(), Some(FILE));
    assert_eq!(snapshot.resolve("sam").unwrap_err(), Error::UnknownId);
}

#[tokio::test]
async fn the_local_zip_limit_applies_only_to_the_selected_project() {
    let tmp = tempfile::tempdir().unwrap();
    let target = tmp.path().join("output");
    let small = zip();
    let mut data = snapshot(&small);
    let mut large = snapshot(b"large")["examples"][0].clone();
    large["id"] = json!("large");
    large["project"]["bytes"] = json!(9_007_199_254_740_991u64);
    data["examples"].as_array_mut().unwrap().push(large);

    let fake = Fake::new([catalog(data.clone()), catalog(data.clone())]);
    let listing = fetch_catalog(&fake, REGISTRY, &fake.cancel).await.unwrap();
    assert_eq!(listing.entries().len(), 2);
    assert_eq!(
        listing.resolve("large").unwrap().bytes,
        9_007_199_254_740_991
    );
    assert_eq!(
        install(&fake, REGISTRY, "large", &target, None, &fake.cancel)
            .await
            .unwrap_err(),
        Error::ArchiveTooLarge
    );
    fake.assert_finished();
    assert_eq!(tmp.path().read_dir().unwrap().count(), 0);

    let installed = run(
        &target,
        None,
        vec![catalog(data), project(&small, Reply::Data(small.clone()))],
    )
    .await
    .unwrap();
    assert_eq!(installed.id, ID);
    assert_eq!(fs::read_to_string(target.join(FILE)).unwrap(), FILE);
}

#[tokio::test]
async fn a_refresh_rechecks_the_zip_limit_before_requesting_the_new_object() {
    let tmp = tempfile::tempdir().unwrap();
    let mut old = snapshot(b"old");
    let mut new = snapshot(b"new");
    old["examples"][0]["project"]["bytes"] = json!(256 * 1024 * 1024);
    new["examples"][0]["project"]["bytes"] = json!(256 * 1024 * 1024 + 1);
    let replies = vec![
        catalog(old),
        project(b"old", Reply::Fail(TransportError::Missing)),
        catalog(new),
    ];
    assert_eq!(
        run(&tmp.path().join("output"), None, replies)
            .await
            .unwrap_err(),
        Error::ArchiveTooLarge
    );
    assert_eq!(tmp.path().read_dir().unwrap().count(), 0);
}

#[tokio::test]
async fn installs_opaque_files_with_absent_or_nonexistent_entrypoints() {
    let bytes = zip();
    let digest = sha256(&bytes);
    for entrypoint in [None, Some("does not exist/未指定.unknown")] {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("My Project");
        let mut data = snapshot(&bytes);
        if let Some(path) = entrypoint {
            data["examples"][0]["entrypoint"] = json!(path);
            data["examples"][0]["type"] = json!("any-new-kind");
        }
        let result = run(
            &target,
            Some(&digest),
            vec![catalog(data), project(&bytes, Reply::Data(bytes.clone()))],
        )
        .await
        .unwrap();
        assert_eq!(result.id, ID);
        assert_eq!(result.directory, target.canonicalize().unwrap());
        assert_eq!(result.entrypoint.as_deref(), entrypoint);
        assert_eq!(result.sha256, digest);
        assert_eq!(result.bytes, bytes.len() as u64);
        for path in [FILE, "tools/setup.py", "LICENSE"] {
            assert_eq!(fs::read_to_string(target.join(path)).unwrap(), path);
        }
        assert_eq!(tmp.path().read_dir().unwrap().count(), 1);
    }
}

#[tokio::test]
async fn refreshes_only_once_on_a_missing_zip_and_preserves_the_pin() {
    let tmp = tempfile::tempdir().unwrap();
    let target = tmp.path().join("output");
    let fresh = zip();
    let replies = || {
        vec![
            catalog(snapshot(b"old")),
            project(b"old", Reply::Fail(TransportError::Missing)),
            catalog(snapshot(&fresh)),
        ]
    };
    assert_eq!(
        run(&target, Some(&sha256(b"old")), replies())
            .await
            .unwrap_err(),
        Error::PinMismatch
    );
    let mut missing = replies();
    missing.push(project(&fresh, Reply::Fail(TransportError::Missing)));
    assert_eq!(
        run(&target, None, missing).await.unwrap_err(),
        Error::Download
    );
    assert_eq!(tmp.path().read_dir().unwrap().count(), 0);
    let mut updated = replies();
    updated.push(project(&fresh, Reply::Data(fresh.clone())));
    assert_eq!(
        run(&target, None, updated).await.unwrap().sha256,
        sha256(&fresh)
    );
}

#[tokio::test]
async fn integrity_is_checked_before_extraction_and_failures_leave_no_files() {
    let tmp = tempfile::tempdir().unwrap();
    let target = tmp.path().join("output");
    for (reply, error) in [
        (Reply::Data(b"xyz".to_vec()), Error::Integrity),
        (Reply::Data(b"a".to_vec()), Error::Integrity),
        (Reply::Data(b"abcd".to_vec()), Error::Integrity),
        (Reply::Data(b"abc".to_vec()), Error::InvalidArchive),
        (
            Reply::Fail(TransportError::InvalidResponse),
            Error::Integrity,
        ),
        (Reply::Fail(TransportError::Failed), Error::Download),
        (Reply::Cancel, Error::Cancelled),
    ] {
        let replies = vec![catalog(snapshot(b"abc")), project(b"abc", reply)];
        assert_eq!(run(&target, None, replies).await.unwrap_err(), error);
        assert_eq!(tmp.path().read_dir().unwrap().count(), 0);
    }
}

#[tokio::test]
async fn catalog_errors_and_cancellation_never_request_artifacts() {
    let tmp = tempfile::tempdir().unwrap();
    let target = tmp.path().join("output");
    for (reply, error) in [
        (
            Reply::Data(vec![b' '; 2 * 1024 * 1024 + 1]),
            Error::CatalogUnavailable,
        ),
        (Reply::Data(b"malformed".to_vec()), Error::InvalidCatalog),
        (
            Reply::Fail(TransportError::Missing),
            Error::CatalogUnavailable,
        ),
        (Reply::Cancel, Error::Cancelled),
    ] {
        assert_eq!(
            run(&target, None, vec![(REGISTRY.into(), reply)])
                .await
                .unwrap_err(),
            error
        );
        assert_eq!(tmp.path().read_dir().unwrap().count(), 0);
    }
    let mut data = snapshot(b"abc");
    data["examples"][0]["id"] = json!("another-id");
    assert_eq!(
        run(&target, None, vec![catalog(data)]).await.unwrap_err(),
        Error::UnknownId
    );
    assert_eq!(
        run(
            &target,
            Some(&sha256(b"pin")),
            vec![catalog(snapshot(b"abc"))]
        )
        .await
        .unwrap_err(),
        Error::PinMismatch
    );
    assert_eq!(tmp.path().read_dir().unwrap().count(), 0);
}

#[tokio::test]
async fn rejects_invalid_inputs_and_existing_destinations_before_network_access() {
    let tmp = tempfile::tempdir().unwrap();
    let target = tmp.path().join("output");
    let fake = Fake::new([]);
    let cancel = CancellationToken::new();
    assert_eq!(
        fetch_catalog(&fake, "http://example.org/", &cancel)
            .await
            .unwrap_err(),
        Error::InvalidCatalog
    );
    assert_eq!(
        install(&fake, REGISTRY, "../bad", &target, None, &cancel)
            .await
            .unwrap_err(),
        Error::UnknownId
    );
    assert_eq!(
        run(&target, Some("invalid"), vec![]).await.unwrap_err(),
        Error::PinMismatch
    );
    cancel.cancel();
    assert_eq!(
        install(&fake, REGISTRY, ID, &target, None, &cancel)
            .await
            .unwrap_err(),
        Error::Cancelled
    );
    fs::create_dir(&target).unwrap();
    assert_eq!(
        run(&target, None, vec![]).await.unwrap_err(),
        Error::DestinationExists
    );
    assert_eq!(tmp.path().read_dir().unwrap().count(), 1);
}
