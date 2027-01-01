// GRIDA-SEC-013 — test the CLI against an anonymous local TLS fixture.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio::{io::AsyncWriteExt, time::timeout};

#[tokio::test]
async fn installs_an_opaque_zip_and_reports_only_declared_metadata() {
    // Stored ZIP with one file, hello.txt containing "hello".
    let zip = STANDARD
        .decode(concat!(
            "UEsDBBQAAAAAAAAAIQCGphA2BQAAAAUAAAAJAAAAaGVsbG8udHh0aGVsbG9QSwECFAMUAAAAAAAAACEA",
            "hqYQNgUAAAAFAAAACQAAAAAAAAAAAAAAgAEAAAAAaGVsbG8udHh0UEsFBgAAAAABAAEANwAAACwAAAAAAA=="
        ))
        .unwrap();
    let digest = format!("{:x}", Sha256::digest(&zip));
    for (entrypoint, missing) in [
        (None, None),
        (Some("nested/absent.data"), Some("404 Not Found")),
        (None, Some("410 Gone")),
    ] {
        let (transport, listener, tls) = http::fixture().await;
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().canonicalize().unwrap().join("my project");
        let args = InitArgs {
            example: "brand-assets-2".into(),
            directory: Some(directory.to_str().unwrap().into()),
            registry: Some("https://grida.co/custom/catalog.json".into()),
            sha256: Some(digest.clone()),
        };
        let path = format!("assets/{digest}/project.zip");
        let mut item = json!({
            "id": args.example,
            "type": "unknown",
            "project": {
                "bytes": zip.len(), "sha256": digest, "url": path, "contentType": "application/zip"
            }
        });
        if let Some(path) = entrypoint {
            item["entrypoint"] = json!(path);
        }
        let catalog = json!({
            "schemaVersion": 1,
            "assetBase": "https://examples.grida.co/releases/",
            "examples": [item]
        })
        .to_string();
        let serve = async {
            let artifact = format!("/releases/{path}");
            let index = ("grida.co", "/custom/catalog.json", catalog.as_bytes(), None);
            let project = |status| {
                (
                    "examples.grida.co",
                    artifact.as_str(),
                    zip.as_slice(),
                    status,
                )
            };
            let mut requests = vec![index, project(missing)];
            if missing.is_some() {
                requests.extend([index, project(None)]);
            }
            for (host, target, data, status) in requests {
                let mut socket = tls
                    .accept(listener.accept().await.unwrap().0)
                    .await
                    .unwrap();
                let request = String::from_utf8(http::received(&mut socket).await)
                    .unwrap()
                    .to_ascii_lowercase();
                assert!(request.starts_with(&format!("get {target} http/1.1\r\n")));
                assert!(request.contains(&format!("host: {host}\r\n")));
                assert!(request.contains("accept-encoding: identity\r\n"));
                assert!(!request.contains("authorization:") && !request.contains("cookie:"));
                if let Some(status) = status {
                    let reply = format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\n\r\n");
                    socket.write_all(reply.as_bytes()).await.unwrap();
                    let _ = socket.shutdown().await;
                    continue;
                }
                let headers = concat!(
                    "HTTP/1.1 200 OK\r\n",
                    "Set-Cookie: secret=value\r\n",
                    "Transfer-Encoding: chunked\r\n\r\n"
                );
                socket.write_all(headers.as_bytes()).await.unwrap();
                for chunk in data.chunks(48) {
                    socket
                        .write_all(format!("{:x}\r\n", chunk.len()).as_bytes())
                        .await
                        .unwrap();
                    socket.write_all(chunk).await.unwrap();
                    socket.write_all(b"\r\n").await.unwrap();
                }
                socket.write_all(b"0\r\n\r\n").await.unwrap();
                let _ = socket.shutdown().await;
            }
        };
        let token = CancellationToken::new();
        let (result, ()) = timeout(Duration::from_secs(5), async {
            tokio::join!(install(args, &transport, &token), serve)
        })
        .await
        .unwrap();
        let output = result.unwrap();
        assert_eq!(
            output.value,
            json!({
                "id": "brand-assets-2", "directory": directory, "entrypoint": entrypoint,
                "sha256": digest, "bytes": zip.len()
            })
        );
        let mut lines = vec![format!(
            "Installed brand-assets-2 in {}",
            directory.display()
        )];
        if let Some(path) = entrypoint {
            lines.push(format!("Entrypoint: {path}"));
        }
        lines.push(format!("ZIP SHA-256: {digest}"));
        assert_eq!(output.lines, lines);
        assert_eq!(
            std::fs::read(directory.join("hello.txt")).unwrap(),
            b"hello"
        );
        assert_eq!(directory.read_dir().unwrap().count(), 1);
    }
}
