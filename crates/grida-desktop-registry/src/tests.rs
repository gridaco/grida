// GRIDA-SEC-004 — private protocol, projection, digest pin and cancellation.
use super::*;
use grida_registry::{Body, TransportError};
use sha2::{Digest, Sha256};
use std::{io::Cursor, sync::mpsc, time::Duration};
use zip::{ZipWriter, write::SimpleFileOptions};
#[path = "../tests/support/mod.rs"]
mod support;
use support::install_request;

fn parse(line: &str) -> Result<Request, Error> {
    read_request(&mut line.as_bytes())
}

#[test]
fn accepts_only_one_bounded_frame_and_a_pinned_absolute_destination() {
    let temp = tempfile::tempdir().unwrap();
    let digest = "e".repeat(64);
    let valid = install_request(&temp.path().join("new"), &digest);
    assert!(parse(&valid).is_ok());
    let mut changed: Value = serde_json::from_str(&valid).unwrap();
    for bad in [
        json!("-1"),
        json!("+1"),
        json!("01"),
        json!(12),
        json!("18446744073709551616"),
    ] {
        changed["parent"]["inode"] = bad;
        assert!(matches!(
            parse(&format!("{changed}\n")),
            Err(Error::Invalid)
        ));
    }
    changed.as_object_mut().unwrap().remove("parent");
    assert!(matches!(
        parse(&format!("{changed}\n")),
        Err(Error::Invalid)
    ));
    assert!(parse("{\"action\":\"list\"}\n").is_ok());
    for invalid in [
        "{\"action\":\"list\"}",
        "{\"action\":\"list\",\"url\":\"https://elsewhere.example/\"}\n",
        "{\"action\":\"list\",\"action\":\"install\"}\n",
        "{\"action\":\"install\"}\n",
        &valid.replace("example", "../escape"),
        &valid.replace("example", &"a".repeat(129)),
        &valid.replace(&digest, "BAD"),
        &install_request(std::path::Path::new("relative"), &digest),
        &install_request(&temp.path().join("../outside"), &digest),
        &format!("{}{}\n", " ".repeat(MAX_REQUEST as usize), valid),
    ] {
        assert!(matches!(parse(invalid), Err(Error::Invalid)));
    }
}

struct Fixture {
    catalog: Value,
    archive: Option<Vec<u8>>,
}

impl Fixture {
    fn new(archive: &[u8]) -> Self {
        let hash = format!("{:x}", Sha256::digest(archive));
        Self {
            catalog: json!({
                "assetBase": "https://examples.grida.co/prefix/", "schemaVersion": 1,
                "examples": [{
                    "id": "example", "type": "film", "name": "Example",
                    "thumbnail": "not fetched", "source": "not returned",
                    "project": {
                        "url": format!("assets/{hash}/project.zip"),
                        "contentType": "application/zip", "sha256": hash,
                        "bytes": archive.len()
                    }
                }]
            }),
            archive: None,
        }
    }
}

impl Transport for Fixture {
    async fn get(&self, url: &str, body: &mut Body<'_>) -> Result<(), TransportError> {
        if body.is_catalog() {
            assert_eq!(url, CATALOG);
            body.write_chunk(&serde_json::to_vec(&self.catalog).unwrap())
                .await
        } else {
            let zip = self.archive.as_ref().expect("unexpected artifact request");
            assert_eq!(
                url,
                format!(
                    "https://examples.grida.co/prefix/assets/{:x}/project.zip",
                    Sha256::digest(zip)
                )
            );
            body.write_chunk(zip).await
        }
    }
}

#[tokio::test]
async fn lists_only_films_with_bounded_display_fields_and_digest() {
    let mut fixture = Fixture::new(b"zip");
    let examples = fixture.catalog["examples"].as_array_mut().unwrap();
    let first = examples[0].clone();
    let hash = &first["project"]["sha256"];
    for (id, name, kind) in [
        ("canvas", json!("Canvas"), "canvas"),
        ("blank", Value::Null, "film"),
        ("whitespace", json!("\u{feff} "), "film"),
        ("control", json!("hidden\nname"), "film"),
        ("long", json!("🖌".repeat(129)), "film"),
        (&"a".repeat(129), json!("Oversized"), "film"),
    ] {
        let mut entry = first.clone();
        entry["id"] = json!(id);
        entry["name"] = name;
        entry["type"] = json!(kind);
        examples.push(entry);
    }
    let cancel = CancellationToken::new();
    let response = run(Request::List {}, &fixture, &cancel).await.unwrap();
    assert_eq!(
        response,
        json!({"examples": [
            {"id":"example", "name":"Example", "sha256":hash, "bytes":3},
            {"id":"blank", "name":"blank", "sha256":hash, "bytes":3},
            {"id":"whitespace", "name":"whitespace", "sha256":hash, "bytes":3},
            {"id":"control", "name":"control", "sha256":hash, "bytes":3},
            {"id":"long", "name":"long", "sha256":hash, "bytes":3}
        ]})
    );
    fixture.catalog["assetBase"] = json!("https://other.example/");
    assert_eq!(
        run(Request::List {}, &fixture, &cancel).await,
        Err(Error::Unavailable)
    );
}

fn media(file: &str, mime: &str, digest: &str) -> Value {
    json!({
        "url": format!("assets/{digest}/{file}"),
        "sha256": digest, "contentType": mime, "bytes": 123
    })
}

#[tokio::test]
async fn gallery_projects_media_and_fractional_frame_rates_without_fetching_assets() {
    let mut fixture = Fixture::new(b"project");
    fixture.catalog["assetBase"] = json!("https://examples.grida.co/");
    let item = &mut fixture.catalog["examples"][0];
    let thumbnail = "a".repeat(64);
    let preview = "b".repeat(64);
    let film = "c".repeat(64);
    item["description"] = json!("🖌".repeat(256));
    item["tags"] = json!([" title-sequence ", "night", "night", "", 12, "x".repeat(65)]);
    item["thumbnail"] = media("thumbnail.webp", "image/webp", &thumbnail);
    item["preview"] = media("preview.mp4", "video/mp4", &preview);
    item["film"] = json!({
        "width": 1920, "height": 1080, "fps": 23.976, "frames": 123,
        "video": media("film.mp4", "video/mp4", &film)
    });
    let cancel = CancellationToken::new();
    let response = run(Request::List {}, &fixture, &cancel).await.unwrap();
    assert_eq!(
        response,
        json!({"examples": [{
            "id":"example", "name":"Example", "sha256":fixture.catalog["examples"][0]["project"]["sha256"],
            "bytes":7, "description":"🖌".repeat(256), "tags":["title-sequence", "night"],
            "thumbnailUrl":format!("https://examples.grida.co/assets/{thumbnail}/thumbnail.webp"),
            "previewUrl":format!("https://examples.grida.co/assets/{preview}/preview.mp4"),
            "videoUrl":format!("https://examples.grida.co/assets/{film}/film.mp4"),
            "width":1920, "height":1080, "fps":23.976, "durationSeconds":123.0 / 23.976
        }]})
    );

    // ZIPs may use a prefix, but the gallery's media policy allows /assets/ only.
    fixture.catalog["assetBase"] = json!("https://examples.grida.co/other/");
    let response = run(Request::List {}, &fixture, &cancel).await.unwrap();
    for key in ["thumbnailUrl", "previewUrl", "videoUrl"] {
        assert!(response["examples"][0].get(key).is_none());
    }
}

#[test]
fn media_requires_a_matching_content_address_filename_type_and_size() {
    let base = reqwest::Url::parse("https://examples.grida.co/").unwrap();
    let digest = "d".repeat(64);
    let valid = media("thumbnail.webp", "image/webp", &digest);
    let resolve = |artifact: &Value| media_url(&base, artifact, "thumbnail.webp", "image/webp");
    assert!(resolve(&valid).is_some());
    for (field, value) in [
        ("sha256", json!("a".repeat(64))),
        ("bytes", json!(0)),
        ("bytes", json!(1.5)),
        ("bytes", json!(9_007_199_254_740_992u64)),
        ("contentType", json!("video/mp4")),
        ("url", json!(format!("assets/{digest}/film.mp4"))),
        (
            "url",
            json!(format!("assets/{digest}/thumbnail.webp?query")),
        ),
        ("url", json!(format!("/assets/{digest}/thumbnail.webp"))),
        (
            "url",
            json!(format!(
                "https://examples.grida.co/assets/{digest}/thumbnail.webp"
            )),
        ),
        (
            "url",
            json!(format!("//other.example/assets/{digest}/thumbnail.webp")),
        ),
    ] {
        let mut bad = valid.clone();
        bad[field] = value;
        assert!(resolve(&bad).is_none(), "{bad}");
    }
    assert!(resolve(&media("thumbnail.webp", "image/webp", &"A".repeat(64))).is_none());
}

#[tokio::test]
async fn bad_optional_fields_are_omitted_without_hiding_valid_film_metadata() {
    let mut fixture = Fixture::new(b"zip");
    fixture.catalog["assetBase"] = json!("https://examples.grida.co/");
    let digest = "a".repeat(64);
    let item = &mut fixture.catalog["examples"][0];
    item["description"] = json!("🖌".repeat(257));
    item["tags"] = json!(["   ", "a\nb", null]);
    item["thumbnail"] = media("thumbnail.webp", "image/webp", &digest);
    item["preview"] = media("film.mp4", "video/mp4", &digest);
    item["film"] = json!({
        "width": 3.5, "height": 720, "frames": -1, "fps": 0, "video": false
    });
    let cancel = CancellationToken::new();
    let result = run(Request::List {}, &fixture, &cancel).await.unwrap();
    assert_eq!(
        result["examples"][0],
        json!({
            "id":"example", "name":"Example", "sha256":fixture.catalog["examples"][0]["project"]["sha256"],
            "bytes":3, "height":720,
            "thumbnailUrl":format!("https://examples.grida.co/assets/{digest}/thumbnail.webp")
        })
    );

    let item = &mut fixture.catalog["examples"][0];
    item["description"] = json!("contains\ncontrol");
    item["tags"] = json!(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
    item["film"] = json!({"fps":1e-300, "frames":9_007_199_254_740_991u64});
    let result = run(Request::List {}, &fixture, &cancel).await.unwrap();
    assert!(result["examples"][0].get("description").is_none());
    assert_eq!(
        result["examples"][0]["tags"],
        json!(["a", "b", "c", "d", "e", "f", "g", "h"])
    );
    assert!(result["examples"][0].get("durationSeconds").is_none());
}

#[tokio::test]
async fn installation_enforces_the_selection_pin_and_returns_only_the_declared_path() {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    zip.start_file("README", SimpleFileOptions::default())
        .unwrap();
    zip.write_all(b"contents").unwrap();
    let bytes = zip.finish().unwrap().into_inner();
    let digest = format!("{:x}", Sha256::digest(&bytes));
    let mut fixture = Fixture::new(&bytes);
    let temp = tempfile::tempdir().unwrap();
    let cancel = CancellationToken::new();
    let canonical = temp.path().canonicalize().unwrap();
    let dest = canonical.join("mismatch");
    let wrong = parse(&install_request(&dest, &"0".repeat(64))).unwrap();
    assert_eq!(run(wrong, &fixture, &cancel).await, Err(Error::Invalid));
    assert!(!dest.exists());
    fixture.archive = Some(bytes);
    for (directory, entrypoint) in [
        ("one", Value::Null),
        ("two", json!("film/composition.timeline")),
    ] {
        let destination = canonical.join(directory);
        fixture.catalog["examples"][0]["entrypoint"] = entrypoint.clone();
        let request = parse(&install_request(&destination, &digest)).unwrap();
        let result = run(request, &fixture, &cancel).await.unwrap();
        assert_eq!(result, json!({"entrypoint": entrypoint}));
        assert_eq!(
            std::fs::read(destination.join("README")).unwrap(),
            b"contents"
        );
    }
}

#[test]
fn closing_the_parent_pipe_during_an_install_cancels_and_removes_staging() {
    struct Parent(mpsc::Receiver<()>);
    impl Read for Parent {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            self.0.recv_timeout(Duration::from_secs(5)).unwrap();
            Ok(0)
        }
    }

    struct Pending(mpsc::Sender<()>);
    impl Transport for Pending {
        async fn get(&self, _: &str, body: &mut Body<'_>) -> Result<(), TransportError> {
            body.write_chunk(b"x").await?;
            self.0.send(()).unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
            Err(TransportError::Failed)
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let request = install_request(
        &tmp.path().canonicalize().unwrap().join("new"),
        &"a".repeat(64),
    );
    let (tx, rx) = mpsc::channel();
    let input = BufReader::new(Cursor::new(request).chain(Parent(rx)));
    assert_eq!(serve(input, &Pending(tx)), Err(Error::Cancelled));
    assert_eq!(tmp.path().read_dir().unwrap().count(), 0);
}

#[test]
fn response_bound_includes_the_frame_terminator() {
    let mut output = Vec::new();
    write_response(&mut output, Ok(json!("x".repeat(MAX_RESPONSE - 2)))).unwrap();
    assert_eq!(output, b"{\"error\":\"unavailable\"}\n");
}
