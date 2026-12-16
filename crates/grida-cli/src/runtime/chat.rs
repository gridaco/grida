//! GRIDA-SEC-004 — a same-user client of one private saved-chat owner.
//! No state-directory, raw ACP, credential, or provider transport is available here.
mod reply;

use super::Output;
use crate::{
    ChatAction, ChatCommand, ChatDestination, Options,
    error::{Error, Result},
    files,
    grammar::{CHAT_TEXT_BYTES, valid_chat_text},
};
use agent_kit_core::ChangeId;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    fs,
    io::IsTerminal,
    os::unix::fs::{FileTypeExt, MetadataExt},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
};
use tokio_util::sync::CancellationToken;

const MAX_REQUEST: usize = 256 * 1024;
const MAX_REPLY: usize = 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(65);

fn unavailable() -> Error {
    Error::new(
        "chat_owner_unavailable",
        "Start Desktop with GRIDA_DESKTOP_CHAT_CLI=1 and select its private socket with --socket or GRIDA_DESKTOP_CHAT_SOCKET.",
    )
}

fn incompatible() -> Error {
    Error::new(
        "chat_protocol_error",
        "The selected chat owner returned an incompatible response.",
    )
}

fn unconfirmed() -> Error {
    Error::new(
        "chat_delivery_unconfirmed",
        "Delivery is unconfirmed. Check with --receipt-only using the original request ID and inputs before sending anything else.",
    )
}

fn cancelled() -> Error {
    Error::new("cancelled", "Saved chat request interrupted.")
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Response<T> {
    Result(T),
    Error(Refusal),
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Refusal {
    InvalidRequest,
    ChatScopeUnavailable,
    ChatDeliveryUnconfirmed,
    Busy,
}

impl Refusal {
    fn error(self) -> Error {
        match self {
            Self::InvalidRequest => {
                Error::new("invalid_request", "The chat owner refused this request.")
            }
            Self::ChatScopeUnavailable => Error::new(
                "chat_scope_unavailable",
                "This chat or workspace is unavailable from the selected owner.",
            ),
            Self::ChatDeliveryUnconfirmed => unconfirmed(),
            Self::Busy => Error::new("busy", "The chat owner is busy."),
        }
    }
}

// A connection failure before the first write cannot create work. Once the
// caller hands a frame to the socket, a missing answer proves no such thing.
enum Fault {
    BeforeWrite(Error),
    Lost,
    Invalid,
    Interrupted,
    Refused(Refusal),
}

impl Fault {
    fn read_error(self) -> Error {
        match self {
            Self::BeforeWrite(error) => error,
            Self::Lost => unavailable(),
            Self::Invalid => incompatible(),
            Self::Interrupted => cancelled(),
            Self::Refused(error) => error.error(),
        }
    }
}

#[derive(PartialEq, Eq)]
struct Endpoint {
    directory: (u64, u64),
    socket: (u64, u64),
    changed: (i64, i64),
}

impl Endpoint {
    fn inspect(path: &Path, cwd: &Path) -> Result<Self> {
        let parent = path.parent().ok_or_else(unavailable)?;
        if !path.is_absolute()
            || path.starts_with(cwd)
            || cwd.starts_with(parent)
            || path.canonicalize().map_err(|_| unavailable())?.as_os_str() != path.as_os_str()
        {
            return Err(unavailable());
        }
        let directory = fs::symlink_metadata(parent).map_err(|_| unavailable())?;
        let socket = fs::symlink_metadata(path).map_err(|_| unavailable())?;
        let uid = rustix::process::geteuid().as_raw();
        if !directory.is_dir()
            || directory.mode() & 0o7777 != 0o700
            || directory.uid() != uid
            || !socket.file_type().is_socket()
            || socket.mode() & 0o7777 != 0o600
            || socket.uid() != uid
            || socket.nlink() != 1
        {
            return Err(unavailable());
        }
        Ok(Self {
            directory: (directory.dev(), directory.ino()),
            socket: (socket.dev(), socket.ino()),
            changed: (socket.ctime(), socket.ctime_nsec()),
        })
    }
}

struct Owner {
    cwd: String,
    path: PathBuf,
    endpoint: Endpoint,
    timeout: Duration,
}

impl Owner {
    fn select(cwd: &Path, socket: Option<PathBuf>) -> Result<Self> {
        let cwd = cwd
            .canonicalize()
            .ok()
            .filter(|p| p.is_dir())
            .and_then(|p| p.into_os_string().into_string().ok())
            .filter(|p| p.len() <= 4096 && !p.chars().any(char::is_control))
            .ok_or_else(|| {
                Error::new(
                    "workspace_unavailable",
                    "The project directory is unavailable.",
                )
            })?;
        let path = socket
            .or_else(|| std::env::var_os("GRIDA_DESKTOP_CHAT_SOCKET").map(PathBuf::from))
            .ok_or_else(unavailable)?;
        let endpoint = Endpoint::inspect(&path, Path::new(&cwd))?;
        Ok(Self {
            cwd,
            path,
            endpoint,
            timeout: TIMEOUT,
        })
    }

    async fn connect(&self) -> Result<UnixStream> {
        let unchanged = || {
            Endpoint::inspect(&self.path, Path::new(&self.cwd)).is_ok_and(|id| id == self.endpoint)
        };
        if !unchanged() {
            return Err(unavailable());
        }
        let socket = UnixStream::connect(&self.path)
            .await
            .map_err(|_| unavailable())?;
        if socket.peer_cred().map_err(|_| unavailable())?.uid()
            != rustix::process::geteuid().as_raw()
            || !unchanged()
        {
            return Err(unavailable());
        }
        Ok(socket)
    }

    async fn exchange<T: DeserializeOwned>(
        &self,
        request: &Value,
        token: &CancellationToken,
    ) -> std::result::Result<T, Fault> {
        let mut frame =
            serde_json::to_vec(&json!({"version":1, "cwd":self.cwd, "request":request}))
                .map_err(|_| Fault::BeforeWrite(incompatible()))?;
        frame.push(b'\n');
        if frame.len() > MAX_REQUEST {
            return Err(Fault::BeforeWrite(Error::new(
                "invalid_input",
                "The chat request is too large.",
            )));
        }
        let mut sent = false;
        let result = tokio::select! {
            biased;
            _ = token.cancelled() => Err(Fault::Interrupted),
            _ = tokio::time::sleep(self.timeout) => Err(Fault::Lost),
            result = async {
                let mut socket = self.connect().await.map_err(Fault::BeforeWrite)?;
                if token.is_cancelled() { return Err(Fault::Interrupted); }
                sent = true;
                socket.write_all(&frame).await.map_err(|_| Fault::Lost)?;
                socket.shutdown().await.map_err(|_| Fault::Lost)?;
                let mut bytes = Vec::new();
                socket.take(MAX_REPLY as u64 + 1).read_to_end(&mut bytes).await.map_err(|_| Fault::Lost)?;
                if bytes.len() > MAX_REPLY { return Err(Fault::Invalid); }
                if bytes.pop() != Some(b'\n') { return Err(Fault::Lost); }
                if bytes.contains(&b'\n') || bytes.contains(&b'\r') { return Err(Fault::Invalid); }
                match serde_json::from_slice(&bytes).map_err(|_| Fault::Invalid)? {
                    Response::Result(reply) => Ok(reply),
                    Response::Error(error) => Err(Fault::Refused(error)),
                }
            } => result,
        };
        match result {
            Err(fault) if !sent => Err(Fault::BeforeWrite(fault.read_error())),
            other => other,
        }
    }

    async fn message(
        &self,
        destination: &ChatDestination,
        text: &str,
        request_id: &ChangeId,
        receipt_only: bool,
        token: &CancellationToken,
    ) -> Result<Output> {
        let write = match destination {
            ChatDestination::New { title } => {
                let mut write = json!({"action":"create","message":text});
                insert(&mut write, "title", title);
                write
            }
            ChatDestination::Existing { session, owner_id } => {
                let mut write = json!({"action":"send","threadId":session,"message":text});
                insert(&mut write, "ownerId", owner_id);
                write
            }
        };
        let mut request = json!({
            "kind": if receipt_only { "receipt" } else { "deliver" },
            "mutation":{"cwd":self.cwd, "requestId":request_id, "write":write}
        });
        let receipt: reply::Receipt = match self.exchange(&request, token).await {
            Ok(reply) => reply,
            Err(fault) if receipt_only => return Err(fault.read_error()),
            Err(Fault::Lost | Fault::Refused(Refusal::ChatDeliveryUnconfirmed)) => {
                // Never construct a fresh submission. Even reconciliation must
                // use the very same endpoint and immutable mutation.
                request["kind"] = json!("receipt");
                self.exchange(&request, token)
                    .await
                    .map_err(|_| unconfirmed())?
            }
            Err(Fault::BeforeWrite(error)) => return Err(error),
            Err(Fault::Refused(error)) => return Err(error.error()),
            Err(Fault::Invalid | Fault::Interrupted) => return Err(unconfirmed()),
        };
        receipt.output(&self.cwd, destination, request_id)
    }
}

fn insert<T: serde::Serialize>(value: &mut Value, key: &str, field: &Option<T>) {
    if let Some(field) = field {
        value[key] = json!(field);
    }
}

async fn stdin_text(no_input: bool, token: &CancellationToken) -> Result<String> {
    if no_input && std::io::stdin().is_terminal() {
        return Err(Error::new(
            "interaction_required",
            "Supply --text or pipe a message to stdin.",
        ));
    }
    let bytes = files::read_bytes("-", true, CHAT_TEXT_BYTES, token)
        .await
        .map_err(|error| match error.code {
            "cancelled" => cancelled(),
            "invalid_input" => invalid_input(),
            _ => Error::new(
                "input_unavailable",
                "Send the message and close stdin within 30 seconds.",
            ),
        })?;
    String::from_utf8(bytes)
        .ok()
        .filter(|s| valid_chat_text(s))
        .ok_or_else(invalid_input)
}

fn invalid_input() -> Error {
    Error::new(
        "invalid_input",
        "Supply nonempty UTF-8 text without NUL, up to 32768 bytes.",
    )
}

pub(super) async fn run(
    command: ChatCommand,
    options: Options,
    token: &CancellationToken,
) -> Result<Output> {
    let owner = Owner::select(&command.cwd, command.socket)?;
    match command.action {
        ChatAction::List {
            archived,
            limit,
            cursor,
        } => {
            let mut query = json!({"action":"list"});
            if archived {
                query["archived"] = json!(true);
            }
            insert(&mut query, "limit", &limit);
            insert(&mut query, "cursor", &cursor);
            let page: reply::Page = owner
                .exchange(&json!({"kind":"query","query":query}), token)
                .await
                .map_err(Fault::read_error)?;
            page.output(&owner.cwd, archived, limit.unwrap_or(10))
        }
        ChatAction::Status {
            session,
            owner_id,
            input_id,
            after_cursor,
        } => {
            let mut query = json!({"action":"status","threadId":session});
            insert(&mut query, "ownerId", &owner_id);
            insert(&mut query, "inputId", &input_id);
            insert(&mut query, "afterCursor", &after_cursor);
            let status: reply::Observation = owner
                .exchange(&json!({"kind":"query","query":query}), token)
                .await
                .map_err(Fault::read_error)?;
            status.output(&owner.cwd, &session, owner_id.as_ref(), input_id.as_ref())
        }
        ChatAction::Message {
            destination,
            text,
            request_id,
            receipt_only,
        } => {
            let text = match text {
                Some(text) => text,
                None => stdin_text(options.no_input, token).await?,
            };
            let request_id = match request_id {
                Some(id) => id,
                None if receipt_only => {
                    return Err(Error::usage("Receipt lookup requires --request-id."));
                }
                None => {
                    ChangeId::new(uuid::Uuid::new_v4().to_string()).map_err(|_| incompatible())?
                }
            };
            owner
                .message(&destination, &text, &request_id, receipt_only, token)
                .await
                .map_err(|mut error| {
                    error.value["request_id"] = json!(request_id);
                    error
                })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use tokio::net::UnixListener;

    // Hold an open socket without a response. A socket idle timeout or waiting
    // for EOF forever would both leave the original delivery ambiguous.
    #[tokio::test]
    async fn saved_chat_timeout_permits_only_read_only_reconciliation() {
        let root = tempfile::tempdir().unwrap();
        let base = root.path().canonicalize().unwrap();
        let workspace = base.join("project");
        let directory = base.join("chats");
        fs::create_dir(&workspace).unwrap();
        fs::create_dir(&directory).unwrap();
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        let path = directory.join("cli.sock");
        let listener = UnixListener::bind(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let mut owner = Owner::select(&workspace, Some(path)).unwrap();
        owner.timeout = Duration::from_millis(300);
        let receiver = async {
            let (mut first, _) = listener.accept().await.unwrap();
            let mut frame = Vec::new();
            first.read_to_end(&mut frame).await.unwrap();
            let mut original: Value = serde_json::from_slice(&frame).unwrap();
            assert_eq!(original["request"]["kind"], "deliver");
            let (mut second, _) = listener.accept().await.unwrap();
            frame.clear();
            second.read_to_end(&mut frame).await.unwrap();
            let check: Value = serde_json::from_slice(&frame).unwrap();
            original["request"]["kind"] = json!("receipt");
            assert_eq!(check, original);
            second.write_all(b"{\"error\":\"busy\"}\n").await.unwrap();
            drop(first);
        };
        let client = async {
            let result = owner
                .message(
                    &ChatDestination::New { title: None },
                    "synthetic",
                    &ChangeId::new("original").unwrap(),
                    false,
                    &CancellationToken::new(),
                )
                .await;
            assert_eq!(
                result.err().unwrap().value["code"],
                "chat_delivery_unconfirmed"
            );
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(receiver, client);
        })
        .await
        .unwrap();
    }
}
