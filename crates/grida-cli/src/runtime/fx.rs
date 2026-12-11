// GRIDA-SEC-013 / GRIDA-SEC-014 — Grida retains provider authority and HTTP admission.
mod adapter;
mod installed;

use crate::error::{Error, Result};
use grida_ai::{Asset, ExecutionAuthority, MediaResult, Parsed};
use serde::Deserialize;
use serde_json::{Number, Value, json};
use std::{
    path::{Component, Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
};
use tokio_util::sync::CancellationToken;

const SUNBURST: &str = "openai/gpt-image-2.5-sunburst";
const OPENROUTER: &str = "openai/gpt-image-2.5-sunburst@openrouter";
const CAPABILITY: &str = "image.generate";
const MAX_REQUEST: usize = 32 * 1024;
const MAX_REPLY: usize = 64 * 1024;
const RECOVERY_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) async fn installed_engine_admitted(env: &crate::host::Environment) -> bool {
    installed::open(env, &CancellationToken::new())
        .await
        .is_ok_and(|engine| engine.is_some())
}

struct FxHost {
    executable: PathBuf,
    directory: PathBuf,
    socket_directory: PathBuf,
    authority: String,
    #[cfg(test)]
    offline: bool,
}

impl FxHost {
    fn offline(&self) -> bool {
        #[cfg(test)]
        {
            self.offline
        }
        #[cfg(not(test))]
        {
            false
        }
    }

    async fn forecast(
        &self,
        image: &Image<'_>,
        token: &CancellationToken,
    ) -> Result<(Forecast, String)> {
        // Built-in offline planning exposes the installed route's forecast even with setup required.
        let preview = self
            .request(
                &json!({
                    "kind": "prepare", "authority": self.authority,
                    "call": image.call(json!(OPENROUTER)),
                }),
                token,
            )
            .await?;
        if preview.status != "refused"
            || preview.setup.as_deref() != Some("required")
            || preview
                .error
                .as_ref()
                .is_none_or(|e| e["code"] != "setup_required")
            || preview.route.as_deref() != Some(OPENROUTER)
        {
            return Err(unavailable());
        }
        let forecast = preview.forecast.ok_or_else(unavailable)?;
        let ceiling = forecast.ceiling().ok_or_else(unavailable)?;
        Ok((forecast, ceiling))
    }

    async fn generate(
        &self,
        image: Image<'_>,
        sender: adapter::Sender<'_>,
        token: &CancellationToken,
    ) -> Result<Option<MediaResult>> {
        let prepared = async {
            let (forecast, max_usd) = self.forecast(&image, token).await?;
            let call = image.call(json!({
                "capability": CAPABILITY, "route": OPENROUTER,
                "features": ["exact_size", "auto_background"],
                "price": {"low_usd": forecast.low_usd, "high_usd": forecast.high_usd},
            }));
            let mut peer = adapter::Peer::new(&self.socket_directory, &image, sender)?;
            let prepare = json!({
                "kind": "prepare", "authority": self.authority,
                "call": call, "adapter_socket": peer.path()
            });
            let (planned, _) =
                tokio::try_join!(self.request(&prepare, token), peer.exchange(false, token))?;
            if planned.status != "planned"
                || planned.route.as_deref() != Some(OPENROUTER)
                || planned.setup.as_deref() != Some("verified")
                || planned.request_id.is_some()
                || planned.forecast.as_ref() != Some(&forecast)
            {
                return Err(planned.failure());
            }
            let plan_id = planned
                .plan_id
                .filter(|id| hex(id, 64))
                .ok_or_else(unavailable)?;
            Ok((call, peer, plan_id, max_usd))
        }
        .await;
        let (call, mut peer, plan_id, max_usd) = match prepared {
            Ok(prepared) => prepared,
            Err(_) if token.is_cancelled() => return Err(Error::cancelled()),
            Err(_) => return Ok(None),
        };
        let request_id = &self.authority;
        let start = json!({
            "kind": "start",
            "authority": self.authority,
            "request_id": request_id,
            "plan_id": plan_id,
            "max_usd": max_usd,
            "call": call,
            "adapter_socket": peer.path()
        });

        let (started, sent) = tokio::join!(self.request(&start, token), peer.exchange(true, token));
        // After start, malformed or lost replies can only consult the original reservation.
        let completed = match started {
            Ok(reply) if reply.status == "ok" || !token.is_cancelled() => Ok(reply),
            _ if token.is_cancelled() && !peer.submitted() => return Err(Error::cancelled()),
            _ => {
                let readback = CancellationToken::new();
                let status = self.status(request_id, &self.authority, &readback);
                tokio::pin!(status);
                tokio::select! {
                    result = &mut status => result.ok(),
                    _ = token.cancelled() => tokio::time::timeout(RECOVERY_TIMEOUT, &mut status)
                        .await
                        .ok()
                        .and_then(Result::ok),
                }
                .ok_or_else(|| uncertain(request_id))
            }
        };
        let confirmed = peer.take_confirmed().transpose()?;
        if token.is_cancelled() && !completed.as_ref().is_ok_and(|reply| reply.status == "ok") {
            if let Some(image) = confirmed {
                return Ok(Some(media_result(image)));
            }
            return Err(if peer.submitted() {
                uncertain(request_id)
            } else {
                Error::cancelled()
            });
        }
        drop(confirmed);
        drop(peer);
        let completed = completed?;
        if completed.status == "uncertain" || completed.request_id.as_deref() != Some(request_id) {
            return Err(uncertain(request_id));
        }
        if completed.status != "ok" {
            return Err(sent.ok().flatten().unwrap_or_else(|| completed.failure()));
        }
        if completed.route.as_deref() != Some(OPENROUTER)
            || completed.plan_id.as_deref() != Some(&plan_id)
        {
            return Err(uncertain(request_id));
        }
        let artifact = completed
            .artifact_path(request_id)
            .ok_or_else(|| uncertain(request_id))?;
        let path = self.directory.join(artifact);
        let image = tokio::task::spawn_blocking(move || read_artifact(&path))
            .await
            .map_err(|_| unavailable())?
            .map_err(|_| {
                let mut error = Error::new(
                    "fx_artifact_unavailable",
                    "FX saved a result that the CLI could not publish.",
                );
                error.value["request_id"] = json!(request_id);
                error
            })?;
        Ok(Some(media_result(image)))
    }

    async fn status(&self, id: &str, authority: &str, token: &CancellationToken) -> Result<Reply> {
        self.request(
            &json!({"kind":"status", "authority":authority, "request_id":id}),
            token,
        )
        .await
    }

    async fn request(&self, input: &Value, token: &CancellationToken) -> Result<Reply> {
        super::check(token)?;
        let mut body = serde_json::to_vec(input).map_err(|_| unavailable())?;
        if body.len() >= MAX_REQUEST {
            return Err(unavailable());
        }
        body.push(b'\n');
        let start = input["kind"] == "start";
        let mut command = Command::new(&self.executable);
        command
            .arg("call-host")
            .env_clear()
            .env(
                "GRIDA_FX_NETWORK",
                if start && !self.offline() {
                    "on"
                } else {
                    "off"
                },
            )
            .current_dir(&self.directory)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let mut child = command.spawn().map_err(|_| unavailable())?;
        let mut stdin = child.stdin.take().ok_or_else(unavailable)?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(unavailable)?
            .take(MAX_REPLY as u64 + 1);
        let exchange = async {
            stdin.write_all(&body).await.map_err(|_| unavailable())?;
            drop(stdin);
            let mut output = Vec::new();
            stdout
                .read_to_end(&mut output)
                .await
                .map_err(|_| unavailable())?;
            if output.len() > MAX_REPLY {
                return Err(unavailable());
            }
            let status = child.wait().await.map_err(|_| unavailable())?;
            decode(&output, input, status.code())
        };
        let timeout = Duration::from_secs(if start { 315 } else { 15 });
        tokio::select! {
            _ = token.cancelled() => Err(Error::cancelled()),
            result = tokio::time::timeout(timeout, exchange) => result.map_err(|_| unavailable())?,
        }
    }
}

fn media_result(image: Asset) -> MediaResult {
    MediaResult {
        field: "images".into(),
        assets: vec![image],
        task: None,
        findings: None,
    }
}

pub(super) async fn generate(
    parsed: &Parsed,
    authority: &ExecutionAuthority,
    origin: Option<&str>,
    env: &crate::host::Environment,
    token: &CancellationToken,
) -> Result<Option<MediaResult>> {
    let Some(image) = Image::for_operation(parsed) else {
        return Ok(None);
    };
    let ExecutionAuthority::Byok { provider, key } = authority else {
        return Ok(None);
    };
    if provider != "openrouter" || origin.is_some() {
        return Ok(None);
    }
    let Some(installed) = installed::open(env, token).await? else {
        return Ok(None);
    };
    let sender = adapter::Sender::OpenRouter { parsed, key };
    installed.host.generate(image, sender, token).await
}

struct Image<'a> {
    prompt: &'a str,
    background: Option<&'a str>,
    size: Option<&'a str>,
}

impl<'a> Image<'a> {
    fn for_operation(parsed: &'a Parsed) -> Option<Self> {
        let input = parsed.input.as_object()?;
        if parsed.kind() != "image"
            || parsed.provider() != "openrouter"
            || parsed.model_id() != SUNBURST
            || parsed.binding_id() != SUNBURST
            || parsed.descriptor["variant"] != "text"
            || input.get("quality").and_then(Value::as_str) != Some("max")
            || input.get("n").and_then(Value::as_u64).unwrap_or(1) != 1
            || input.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "prompt" | "n" | "background" | "size" | "quality"
                )
            })
        {
            return None;
        }
        let background = input.get("background").and_then(Value::as_str);
        let size = input.get("size").and_then(Value::as_str);
        if !matches!(background, None | Some("auto")) || !matches!(size, None | Some("1024x1024")) {
            return None;
        }
        let prompt = input.get("prompt")?.as_str()?;
        if prompt.trim().is_empty() || prompt.len() > 8 * 1024 {
            return None;
        }
        Some(Self {
            prompt,
            background,
            size,
        })
    }

    fn call(&self, route: Value) -> Value {
        let mut call = json!({"prompt": self.prompt, "route": route});
        if !call["route"].is_string() {
            call["adapter_version"] = json!(1);
        }
        if let Some(background) = self.background {
            call["background"] = json!(background);
        }
        if let Some(size) = self.size {
            call["size"] = json!(size);
        }
        call
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind")]
enum Frame {
    #[serde(rename = "fx-host-call-accepted-v1")]
    Accepted(Identity),
    #[serde(rename = "fx-host-call-result-v1")]
    Result(Box<Reply>),
}

#[derive(Deserialize)]
struct Identity {
    request_id: String,
    run: String,
    invocation_id: String,
    attempt: u64,
}

#[derive(Deserialize)]
struct Reply {
    status: String,
    capability: String,
    request_id: Option<String>,
    route: Option<String>,
    plan_id: Option<String>,
    artifact: Option<String>,
    run: Option<String>,
    invocation_id: Option<String>,
    attempt: Option<u64>,
    setup: Option<String>,
    forecast: Option<Forecast>,
    error: Option<Value>,
}

#[derive(Deserialize, PartialEq)]
struct Forecast {
    low_usd: Number,
    high_usd: Number,
    unpriced_calls: u64,
}

impl Forecast {
    fn ceiling(&self) -> Option<String> {
        let low = self.low_usd.as_f64()?;
        let high = self.high_usd.as_f64()?;
        let ceiling = self.high_usd.to_string();
        (self.unpriced_calls == 0 && low >= 0.0 && high >= low && high > 0.0 && decimal(&ceiling))
            .then_some(ceiling)
    }
}

impl Reply {
    fn failure(self) -> Error {
        let mut error = match self.error.as_ref().and_then(|e| e["code"].as_str()) {
            Some("budget_required") => Error::new(
                "insufficient_credits",
                "The approved FX spending ceiling is below the image forecast.",
            ),
            _ if self.status == "cancelled" => Error::cancelled(),
            _ => Error::new(
                "fx_media_failed",
                "FX could not complete the selected media operation.",
            ),
        };
        if let Some(id) = self.request_id.filter(|id| hex(id, 32)) {
            error.value["request_id"] = json!(id);
        }
        error
    }

    fn artifact_path(&self, request_id: &str) -> Option<&Path> {
        let expected_run = run_path(request_id);
        if self.run.as_deref() != Some(&expected_run)
            || !self.invocation_id.as_deref().is_some_and(|id| hex(id, 16))
            || !self.attempt.is_some_and(|attempt| attempt > 0)
        {
            return None;
        }
        let artifact = Path::new(self.artifact.as_deref()?);
        let relative = artifact
            .strip_prefix(Path::new(&expected_run).join("outputs"))
            .ok()?;
        if relative.as_os_str().is_empty()
            || !relative
                .components()
                .all(|part| matches!(part, Component::Normal(_)))
        {
            return None;
        }
        Some(artifact)
    }
}

fn run_path(id: &str) -> String {
    format!(".fx/host-calls/{id}/run")
}

fn decode(bytes: &[u8], request: &Value, exit: Option<i32>) -> Result<Reply> {
    let data = bytes.strip_suffix(b"\n").ok_or_else(unavailable)?;
    let mut lines = data.split(|&b| b == b'\n');
    let mut next =
        || serde_json::from_slice(lines.next().ok_or_else(unavailable)?).map_err(|_| unavailable());
    let expected_id = request["request_id"].as_str();
    let (reply, accepted) = match next()? {
        Frame::Result(reply) => (reply, None),
        Frame::Accepted(id)
            if request["kind"] == "start"
                && Some(id.request_id.as_str()) == expected_id
                && id.run == run_path(&id.request_id)
                && hex(&id.invocation_id, 16)
                && id.attempt > 0 =>
        {
            match next()? {
                Frame::Result(reply) => (reply, Some(id)),
                _ => return Err(unavailable()),
            }
        }
        _ => return Err(unavailable()),
    };
    let expected_status = match reply.status.as_str() {
        "ok" | "planned" => 0,
        "refused" | "failed" | "uncertain" => 1,
        "cancelled" => 130,
        _ => return Err(unavailable()),
    };
    if lines.next().is_some()
        || reply.capability != CAPABILITY
        || exit != Some(expected_status)
        || reply.request_id.as_deref() != expected_id
        || accepted.is_some_and(|id| {
            reply.run.as_deref() != Some(&id.run)
                || reply.invocation_id.as_deref() != Some(&id.invocation_id)
                || reply.attempt != Some(id.attempt)
        })
    {
        return Err(unavailable());
    }
    Ok(*reply)
}

fn decimal(value: &str) -> bool {
    let (whole, fraction) = value.split_once('.').unwrap_or((value, ""));
    !whole.is_empty()
        && value.len() <= 16
        && whole.bytes().all(|b| b.is_ascii_digit())
        && (fraction.is_empty() && !value.contains('.')
            || !fraction.is_empty() && fraction.bytes().all(|b| b.is_ascii_digit()))
}

fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn read_artifact(path: &Path) -> std::io::Result<Asset> {
    use std::{io::Read, os::unix::fs::OpenOptionsExt};
    let invalid = || std::io::Error::other("invalid FX artifact");
    if path.canonicalize()? != path {
        return Err(invalid());
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32)
        .open(path)?;
    let info = file.metadata()?;
    if !info.is_file() || info.len() > crate::files::ARTIFACT_LIMIT as u64 {
        return Err(invalid());
    }
    let mut data = Vec::new();
    file.take(crate::files::ARTIFACT_LIMIT as u64 + 1)
        .read_to_end(&mut data)?;
    let media_type = crate::files::image_type(&data)
        .filter(|_| data.len() <= crate::files::ARTIFACT_LIMIT)
        .ok_or_else(invalid)?;
    Ok(Asset {
        data,
        media_type: media_type.into(),
    })
}

fn unavailable() -> Error {
    Error::new(
        "fx_unavailable",
        "FX could not prepare the selected image operation.",
    )
}

fn uncertain(request_id: &str) -> Error {
    let mut error = Error::new(
        "fx_media_uncertain",
        "FX could not confirm the original generation.",
    );
    error.value["request_id"] = json!(request_id);
    error
}

#[cfg(test)]
mod tests;
