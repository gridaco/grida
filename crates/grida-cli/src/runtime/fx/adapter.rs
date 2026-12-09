// GRIDA-SEC-013 / GRIDA-SEC-014 — only Grida sends the captured provider request.
use super::super::MediaTransport;
use super::{CAPABILITY, Image, OPENROUTER, unavailable};
use crate::error::{Error, Result};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use grida_ai::{Asset, ExecutionAuthority, MediaClient, Parsed, Transport};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU16, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
};
use tokio_util::sync::CancellationToken;

#[cfg(test)]
pub(super) const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwmODwHwAENAIQE0i8AgAAAABJRU5ErkJggg==";

pub(super) enum Sender<'a> {
    #[cfg(test)]
    Synthetic(&'static str),
    #[cfg(test)]
    SyntheticThenCancel(&'static str),
    #[cfg(test)]
    SyntheticFailure(Option<u16>),
    OpenRouter {
        parsed: &'a Parsed,
        key: &'a str,
    },
}

impl Sender<'_> {
    async fn send(&self, cancel: &CancellationToken) -> std::result::Result<Asset, SendFailure> {
        match self {
            #[cfg(test)]
            Self::Synthetic(image) | Self::SyntheticThenCancel(image) => {
                let asset = Asset {
                    media_type: "image/png".to_owned(),
                    data: STANDARD.decode(image).map_err(|_| unavailable())?,
                };
                if matches!(self, Self::SyntheticThenCancel(_)) {
                    cancel.cancel();
                }
                Ok(asset)
            }
            #[cfg(test)]
            Self::SyntheticFailure(refusal) => Err(SendFailure {
                error: Error::new("generation_failed", "Media operation failed."),
                rejection: *refusal,
            }),
            Self::OpenRouter { parsed, key } => {
                let authority = ExecutionAuthority::Byok {
                    provider: "openrouter".to_owned(),
                    key: (*key).to_owned(),
                };
                let transport = Arc::new(OpenRouterTransport {
                    inner: MediaTransport {
                        http: crate::http::Transport::new(None)
                            .map_err(|_| super::super::unavailable())?,
                        token: cancel.clone(),
                    },
                    rejection: AtomicU16::new(0),
                });
                let mut result = MediaClient::new(transport.clone())
                    .execute(parsed, authority, cancel.clone())
                    .await
                    .map_err(|failure| {
                        let status = transport.rejection.load(Ordering::Relaxed);
                        SendFailure {
                            rejection: (failure.code == "generation_failed" && status != 0)
                                .then_some(status),
                            error: failure.into(),
                        }
                    })?;
                if result.assets.len() != 1 {
                    return Err(unavailable().into());
                }
                result.assets.pop().ok_or_else(|| unavailable().into())
            }
        }
    }
}

struct SendFailure {
    error: Error,
    rejection: Option<u16>,
}

impl From<Error> for SendFailure {
    fn from(error: Error) -> Self {
        Self {
            error,
            rejection: None,
        }
    }
}

struct OpenRouterTransport {
    inner: MediaTransport,
    rejection: AtomicU16,
}

impl Transport for OpenRouterTransport {
    fn request(&self, request: grida_ai::Request) -> grida_ai::HttpFuture<'_> {
        Box::pin(async move {
            let is_image_submission = request.lane == grida_ai::Lane::Provider
                && request.method == "POST"
                && request.url == "https://openrouter.ai/api/v1/images";
            let response = self.inner.request(request).await?;
            if is_image_submission && matches!(response.status, 401 | 402 | 403 | 429) {
                self.rejection.store(response.status, Ordering::Relaxed);
            }
            Ok(response)
        })
    }
}

pub(super) struct Peer<'a> {
    listener: UnixListener,
    path: PathBuf,
    image: &'a Image<'a>,
    sender: Sender<'a>,
    submitted: bool,
    confirmed: Option<Result<Asset>>,
}

impl<'a> Peer<'a> {
    pub(super) fn new(directory: &Path, image: &'a Image<'a>, sender: Sender<'a>) -> Result<Self> {
        let path = directory.join("adapter.sock");
        let listener = UnixListener::bind(&path).map_err(|_| unavailable())?;
        Ok(Self {
            listener,
            path,
            image,
            sender,
            submitted: false,
            confirmed: None,
        })
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    pub(super) fn submitted(&self) -> bool {
        self.submitted
    }

    pub(super) fn take_confirmed(&mut self) -> Option<Result<Asset>> {
        self.confirmed.take()
    }

    pub(super) async fn exchange(
        &mut self,
        start: bool,
        token: &CancellationToken,
    ) -> Result<Option<Error>> {
        let exchange = self.serve(start, token);
        tokio::select! {
            _ = token.cancelled() => Err(Error::cancelled()),
            result = tokio::time::timeout(Duration::from_secs(if start { 310 } else { 10 }), exchange) => result.map_err(|_| unavailable())?,
        }
    }

    async fn serve(&mut self, start: bool, token: &CancellationToken) -> Result<Option<Error>> {
        let (mut stream, _) = tokio::time::timeout(Duration::from_secs(6), self.listener.accept())
            .await
            .map_err(|_| unavailable())?
            .map_err(|_| unavailable())?;
        if stream.peer_cred().map_err(|_| unavailable())?.uid()
            != rustix::process::getuid().as_raw()
        {
            return Err(unavailable());
        }
        let load = read(&mut stream).await?;
        if load["method"] != "adapter.load"
            || load["params"] != json!({"path":"host","attribute":"adapter"})
        {
            return Err(unavailable());
        }
        reply(
            &mut stream,
            &load,
            json!({
                "adapter": {"version": 1, "capabilities": {CAPABILITY:"request"}},
                "closure": []
            }),
        )
        .await?;

        let mut next = read(&mut stream).await?;
        let error = if next["method"] == "adapter.send" {
            let params = &next["params"];
            let request = &params["request"];
            if !start
                || self.submitted
                || params["capability"] != CAPABILITY
                || params["route"]["id"] != OPENROUTER
                || params["attempt"] != 1
                || request["prompt"] != self.image.prompt
                || request["background"].as_str() != Some(self.image.background.unwrap_or("auto"))
                || request["size"].as_str() != self.image.size
                || params["take"] != json!([1])
                || params["files"]
                    .as_object()
                    .is_none_or(|files| !files.is_empty())
            {
                #[cfg(test)]
                eprintln!("Unexpected synthetic FX request: {params}");
                return Err(unavailable());
            }
            self.submitted = true;
            let error = match self.sender.send(token).await {
                Ok(asset) => {
                    let answer = json!({
                        "outcome":"answered", "data":null,
                        "files":{"image":{"kind":asset.media_type,"base64":STANDARD.encode(&asset.data)}}
                    });
                    // Retain the paid result before the cancellable socket reply.
                    self.confirmed = Some(Ok(asset));
                    reply(&mut stream, &next, answer).await?;
                    None
                }
                Err(SendFailure { error, rejection }) => {
                    let (outcome, error) = if let Some(status) = rejection {
                        self.confirmed = Some(Err(error));
                        (
                            json!({"outcome":"refused","reason":"The provider rejected the request.",
                            "diagnostic":{"source":"provider","phase":"send","http_status":status}}),
                            None,
                        )
                    } else if error.value["code"] == "insufficient_credits" {
                        (
                            json!({"outcome":"refused","reason":"The provider refused the credit charge."}),
                            Some(error),
                        )
                    } else {
                        (
                            json!({"outcome":"failed","reason":"The provider did not confirm the result.","retryable":false}),
                            Some(error),
                        )
                    };
                    reply(&mut stream, &next, outcome).await?;
                    error
                }
            };
            next = read(&mut stream).await?;
            error
        } else {
            None
        };
        if next["method"] != "shutdown" {
            return Err(unavailable());
        }
        reply(&mut stream, &next, Value::Null).await?;
        if read(&mut stream).await?["method"] != "exit" {
            return Err(unavailable());
        }
        Ok(error)
    }
}

impl Drop for Peer<'_> {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

async fn read(stream: &mut UnixStream) -> Result<Value> {
    let mut header = Vec::new();
    while !header.ends_with(b"\r\n\r\n") {
        if header.len() >= 128 {
            return Err(unavailable());
        }
        header.push(stream.read_u8().await.map_err(|_| unavailable())?);
    }
    let length = std::str::from_utf8(&header)
        .ok()
        .and_then(|s| s.strip_prefix("Content-Length: "))
        .and_then(|s| s.strip_suffix("\r\n\r\n"))
        .and_then(|s| s.parse::<usize>().ok())
        .filter(|n| (1..=128 * 1024).contains(n))
        .ok_or_else(unavailable)?;
    let mut bytes = vec![0; length];
    stream
        .read_exact(&mut bytes)
        .await
        .map_err(|_| unavailable())?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| unavailable())?;
    if value["jsonrpc"] != "2.0" {
        return Err(unavailable());
    }
    Ok(value)
}

async fn reply(stream: &mut UnixStream, request: &Value, result: Value) -> Result<()> {
    if !request["id"].is_number() && !request["id"].is_string() {
        return Err(unavailable());
    }
    let bytes = serde_json::to_vec(&json!({"jsonrpc":"2.0", "id":request["id"], "result":result}))
        .map_err(|_| unavailable())?;
    stream
        .write_all(format!("Content-Length: {}\r\n\r\n", bytes.len()).as_bytes())
        .await
        .map_err(|_| unavailable())?;
    stream.write_all(&bytes).await.map_err(|_| unavailable())?;
    Ok(())
}
