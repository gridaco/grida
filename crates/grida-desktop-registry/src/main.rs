// GRIDA-SEC-004 — one request from Desktop Main, no renderer or chat channel.
mod http;
#[cfg(test)]
mod tests;

use grida_registry::{
    Destination, Error as RegistryError, Transport, fetch_catalog, install, valid_digest, valid_id,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    path::{Component, PathBuf},
};
use tokio_util::sync::CancellationToken;

const CATALOG: &str = "https://grida.co/examples/registry/v1/index.json";
const ASSET_HOST: &str = "examples.grida.co";
const MAX_REQUEST: u64 = 64 * 1024;
const MAX_RESPONSE: usize = 2 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    List {},
    Install {
        id: String,
        sha256: String,
        destination: PathBuf,
        parent: Parent,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Parent {
    #[serde(deserialize_with = "decimal")]
    device: u64,
    #[serde(deserialize_with = "decimal")]
    inode: u64,
}

// Node sends the exact decimal representation of each bigint stat field.
fn decimal<'de, D: serde::Deserializer<'de>>(input: D) -> Result<u64, D::Error> {
    let text = String::deserialize(input)?;
    text.parse::<u64>()
        .ok()
        .filter(|value| value.to_string() == text)
        .ok_or_else(|| serde::de::Error::custom("invalid directory identity"))
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Error {
    Invalid,
    DestinationExists,
    Cancelled,
    Unavailable,
}

impl From<RegistryError> for Error {
    fn from(error: RegistryError) -> Self {
        match error {
            RegistryError::DestinationExists => Self::DestinationExists,
            RegistryError::Cancelled => Self::Cancelled,
            RegistryError::UnknownId | RegistryError::PinMismatch => Self::Invalid,
            _ => Self::Unavailable,
        }
    }
}

fn read_request(input: &mut impl BufRead) -> Result<Request, Error> {
    let mut line = Vec::new();
    input
        .take(MAX_REQUEST)
        .read_until(b'\n', &mut line)
        .map_err(|_| Error::Invalid)?;
    if !line.ends_with(b"\n") {
        return Err(Error::Invalid);
    }
    let request = serde_json::from_slice(&line).map_err(|_| Error::Invalid)?;
    if let Request::Install {
        id,
        sha256,
        destination,
        ..
    } = &request
        && (id.len() > 128
            || !valid_id(id)
            || !valid_digest(sha256)
            || !destination.is_absolute()
            || destination.file_name().is_none()
            || destination.as_os_str().as_encoded_bytes().contains(&0)
            || destination.components().any(|c| c == Component::ParentDir))
    {
        return Err(Error::Invalid);
    }
    Ok(request)
}

fn display_text(value: Option<&Value>, max_units: usize) -> Option<&str> {
    value?.as_str().filter(|text| {
        !text
            .trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
            .is_empty()
            && text.encode_utf16().count() <= max_units
            && !text.chars().any(char::is_control)
    })
}

fn positive_integer(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .filter(|n| (1..=9_007_199_254_740_991).contains(n))
}

// Media references cross the Desktop boundary as URLs. Validate each v1
// descriptor independently and never request the media from this helper.
fn media_url(
    base: &reqwest::Url,
    artifact: &Value,
    filename: &str,
    content_type: &str,
) -> Option<String> {
    let digest = artifact["sha256"].as_str()?;
    positive_integer(&artifact["bytes"])?;
    if !valid_digest(digest) || artifact["contentType"] != content_type {
        return None;
    }
    let path = artifact["url"].as_str()?;
    if path != format!("assets/{digest}/{filename}") {
        return None;
    }
    let resolved = base.join(path).ok()?;
    (resolved.as_str() == format!("https://{ASSET_HOST}/{path}")).then(|| resolved.into())
}

fn gallery_entry(entry: &grida_registry::Entry, base: &reqwest::Url) -> Value {
    let metadata = &entry.metadata;
    let name = display_text(metadata.get("name"), 256).unwrap_or(&entry.id);
    let mut result = json!({
        "id": entry.id, "name": name, "sha256": entry.sha256, "bytes": entry.bytes
    });
    if let Some(description) = display_text(metadata.get("description"), 512) {
        result["description"] = json!(description);
    }
    if let Some(tags) = metadata.get("tags").and_then(Value::as_array) {
        let mut labels = Vec::new();
        for tag in tags.iter().filter_map(|tag| display_text(Some(tag), 64)) {
            let label = tag.trim();
            if !labels.contains(&label) {
                labels.push(label);
                if labels.len() == 8 {
                    break;
                }
            }
        }
        if !labels.is_empty() {
            result["tags"] = json!(labels);
        }
    }
    let film = metadata.get("film").unwrap_or(&Value::Null);
    for (field, artifact, filename, mime) in [
        (
            "thumbnailUrl",
            metadata.get("thumbnail"),
            "thumbnail.webp",
            "image/webp",
        ),
        (
            "previewUrl",
            metadata.get("preview"),
            "preview.mp4",
            "video/mp4",
        ),
        ("videoUrl", film.get("video"), "film.mp4", "video/mp4"),
    ] {
        if let Some(url) = artifact.and_then(|value| media_url(base, value, filename, mime)) {
            result[field] = Value::String(url);
        }
    }
    for field in ["width", "height"] {
        if let Some(n) = positive_integer(&film[field]) {
            result[field] = json!(n);
        }
    }
    if let Some(fps) = film["fps"].as_f64().filter(|n| n.is_finite() && *n > 0.0) {
        result["fps"] = json!(fps);
        if let Some(frames) = positive_integer(&film["frames"]) {
            let seconds = frames as f64 / fps;
            if seconds.is_finite() && seconds > 0.0 {
                result["durationSeconds"] = json!(seconds);
            }
        }
    }
    result
}

async fn run(
    request: Request,
    transport: &impl Transport,
    cancel: &CancellationToken,
) -> Result<Value, Error> {
    match request {
        Request::List {} => {
            let catalog = fetch_catalog(transport, CATALOG, cancel).await?;
            if catalog.asset_base().host_str() != Some(ASSET_HOST) {
                return Err(Error::Unavailable);
            }
            let examples: Vec<_> = catalog
                .entries()
                .iter()
                .filter(|entry| {
                    entry.id.len() <= 128
                        && entry.metadata.get("type").and_then(Value::as_str) == Some("film")
                })
                .map(|entry| gallery_entry(entry, catalog.asset_base()))
                .collect();
            Ok(json!({"examples": examples}))
        }
        Request::Install {
            id,
            sha256,
            destination,
            parent,
        } => {
            let target = Destination::in_parent(&destination, parent.device, parent.inode);
            let installed = install(transport, CATALOG, &id, target, Some(&sha256), cancel).await?;
            Ok(json!({"entrypoint": installed.entrypoint}))
        }
    }
}

fn serve(
    mut input: BufReader<impl Read + Send + 'static>,
    transport: &impl Transport,
) -> Result<Value, Error> {
    let request = read_request(&mut input)?;
    if !input.buffer().is_empty() {
        return Err(Error::Cancelled);
    }
    let cancel = CancellationToken::new();
    let parent = cancel.clone();
    // EOF and any further input revoke this operation. A detached reader
    // lets us exit while Main still holds the pipe open on normal completion.
    std::thread::Builder::new()
        .spawn(move || {
            let _ = input.read_exact(&mut [0]);
            parent.cancel();
        })
        .map_err(|_| Error::Unavailable)?;

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| Error::Unavailable)?;
    let result = runtime.block_on(run(request, transport, &cancel));
    // A cancelled DNS lookup can still be blocked in the system resolver.
    // Installation has already finished its staging cleanup at this point.
    runtime.shutdown_background();
    result
}

fn write_response(mut output: impl Write, result: Result<Value, Error>) -> io::Result<()> {
    let line = result
        .unwrap_or_else(|error| json!({"error": error}))
        .to_string();
    if line.len() >= MAX_RESPONSE {
        writeln!(output, "{}", json!({"error": Error::Unavailable}))
    } else {
        writeln!(output, "{line}")
    }
}

fn main() {
    let mut args = std::env::args_os().skip(1);
    let result = match args.next() {
        None => serve(BufReader::new(io::stdin()), &http::Registry::new()),
        Some(arg) if arg == "--version" && args.next().is_none() => {
            let _ = writeln!(
                io::stdout().lock(),
                "{} {}",
                env!("CARGO_PKG_NAME"),
                env!("CARGO_PKG_VERSION")
            );
            return;
        }
        Some(_) => Err(Error::Invalid),
    };
    let _ = write_response(io::stdout().lock(), result);
}
