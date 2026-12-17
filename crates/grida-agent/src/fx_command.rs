//! GRIDA-SEC-004 — attach Desktop's captured FX authority to one admitted command.

use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::{Client, JsonRpcNotification, JsonRpcRequest, JsonRpcResponse};
use agent_kit_core::{
    BindingId, CancellationToken, Error, ErrorKind, OperationId, Result, SessionId, ToolCallId,
    TurnId,
};
use rustix::net::{
    RecvAncillaryBuffer, RecvAncillaryMessage, RecvFlags, SendAncillaryBuffer,
    SendAncillaryMessage, SendFlags, recvmsg, sendmsg,
};
use serde::{Deserialize, Serialize};
use std::io::{self, IoSlice, IoSliceMut, Read};
use std::mem::MaybeUninit;
use std::os::fd::AsFd;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt, Interest};
use tokio::net::UnixListener;
use uuid::Uuid;

mod recovery;

pub(crate) const CAPABILITY: &str = "co.grida/fx/command-host";
pub(crate) const AUTHORED_IMAGE_TURN: &str = "co.grida/fx/authored-image-turn";
const TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone)]
pub(crate) struct CommandHost {
    client: ConnectionTo<Client>,
    image_binding: BindingId,
    session_id: SessionId,
    turn_id: TurnId,
    authored_image_turn: Option<Arc<crate::host::image_generation::AuthoredImageTurn>>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcNotification)]
#[notification(method = "_co.grida/fx/close-command")]
#[serde(rename_all = "camelCase")]
struct CommandId {
    session_id: SessionId,
    turn_id: TurnId,
    call_id: OperationId,
}

#[derive(Clone, Serialize, Deserialize, JsonRpcRequest)]
#[request(method = "_co.grida/fx/open-command", response = OpenReply)]
#[serde(rename_all = "camelCase")]
struct Open {
    #[serde(flatten)]
    id: CommandId,
    tool_call_id: ToolCallId,
    image_binding: BindingId,
    socket_path: PathBuf,
    token: Uuid,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    authored: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    image_call: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    image_workflow: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonRpcRequest)]
#[request(method = "_co.grida/fx/check-authored-image-turn", response = AuthoredImageTurnReply)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CheckAuthoredImageTurn {
    pub(crate) session_id: SessionId,
    pub(crate) turn_id: TurnId,
    pub(crate) call_id: OperationId,
    pub(crate) tool_call_id: ToolCallId,
    pub(crate) image_binding: BindingId,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonRpcResponse)]
pub(crate) struct AuthoredImageTurnReply {
    pub(crate) current: bool,
}

impl std::fmt::Debug for Open {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Open")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcResponse)]
struct OpenReply {
    attached: bool,
}

impl OpenReply {
    fn require_attachment(self) -> Result<()> {
        self.attached
            .then_some(())
            .ok_or_else(|| Error::new(ErrorKind::Unavailable, "fx_command_host_unavailable"))
    }
}

/// Drop on every failed launch, and only at process exit or revocation after a successful launch.
pub(crate) struct Lease {
    client: ConnectionTo<Client>,
    id: CommandId,
}
impl Drop for Lease {
    fn drop(&mut self) {
        let _ = self.client.send_notification(self.id.clone());
    }
}

impl CommandHost {
    pub(crate) fn new(
        client: ConnectionTo<Client>,
        image_binding: BindingId,
        session_id: SessionId,
        turn_id: TurnId,
    ) -> Self {
        Self {
            client,
            image_binding,
            session_id,
            turn_id,
            authored_image_turn: None,
        }
    }

    pub(crate) fn bind_authored_image_turn(
        &mut self,
        operations: &agent_kit_runtime::TurnOperations,
    ) -> Arc<crate::host::image_generation::AuthoredImageTurn> {
        let turn = Arc::new(crate::host::image_generation::AuthoredImageTurn {
            image_binding: self.image_binding.clone(),
            operations: operations.downgrade(),
        });
        self.authored_image_turn = Some(turn.clone());
        turn
    }

    pub(crate) async fn open(
        &self,
        operation: &OperationId,
        tool_call: &ToolCallId,
        command: &str,
        stop: &CancellationToken,
    ) -> Result<(UnixStream, Lease)> {
        let unavailable = || Error::new(ErrorKind::Unavailable, "fx_command_host_unavailable");
        // Use a short path for sockaddr_un on both platforms. Authentication does
        // not depend on the pathname: the helper verifies the worker's kernel PID
        // and the worker authenticates the helper's per-operation secret.
        let directory = tempfile::Builder::new()
            .prefix("grida-fx-")
            .permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700))
            .tempdir_in("/tmp")
            .map_err(|_| unavailable())?;
        let path = directory.path().join("socket");
        let listener = UnixListener::bind(&path).map_err(|_| unavailable())?;
        let id = CommandId {
            session_id: self.session_id.clone(),
            turn_id: self.turn_id.clone(),
            call_id: operation.clone(),
        };
        let lease = Lease {
            client: self.client.clone(),
            id: id.clone(),
        };
        let token = Uuid::new_v4();
        let authored = self
            .authored_image_turn
            .as_ref()
            .is_some_and(|turn| turn.admits(operation, tool_call));
        let route_hint = authored.then(|| image_route_hint(command)).flatten();
        let open = Open {
            id,
            image_binding: self.image_binding.clone(),
            tool_call_id: tool_call.clone(),
            socket_path: path,
            token,
            authored,
            image_call: route_hint == Some(ImageRouteHint::Call),
            image_workflow: route_hint == Some(ImageRouteHint::Workflow),
        };
        let handshake = async {
            // The helper sends once into the listener backlog. The supervisor's
            // acknowledgement is necessary even if the descriptor arrived first.
            let reply = self
                .client
                .send_request(open)
                .block_task()
                .await
                .map_err(|_| unavailable())?;
            reply.require_attachment()?;
            let socket = receive(&listener, token).await.map_err(|_| unavailable())?;
            Ok((socket, lease))
        };
        tokio::select! {
            biased;
            () = stop.cancelled() => Err(Error::new(ErrorKind::Unavailable, "command_cancelled")),
            reply = tokio::time::timeout(TIMEOUT, handshake) => reply.map_err(|_| unavailable())?,
        }
    }
}

/// Only a routing hint for FX's default model. The command still requires
/// normal authorization after FX has planned an exact call.
#[derive(Debug, PartialEq, Eq)]
enum ImageRouteHint {
    Call,
    Workflow,
}

fn image_route_hint(command: &str) -> Option<ImageRouteHint> {
    let mut words = command.split([' ', '\t']).filter(|word| !word.is_empty());
    if words.next() != Some("grida-fx") {
        return None;
    }
    match words.next() {
        Some("nodes") => Some(ImageRouteHint::Call),
        Some("call") if words.next() == Some("image.generate") => Some(ImageRouteHint::Call),
        Some("plan" | "run") => Some(ImageRouteHint::Workflow),
        _ => None,
    }
}

async fn receive(listener: &UnixListener, token: Uuid) -> io::Result<UnixStream> {
    let (mut peer, _) = listener.accept().await?;
    let mut expected = [0; 16];
    peer.read_exact(&mut expected).await?;
    if &expected != token.as_bytes() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    loop {
        peer.readable().await?;
        match peer.try_io(Interest::READABLE, || receive_socket(&peer)) {
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => continue,
            result => return result,
        }
    }
}

fn receive_socket(peer: impl AsFd) -> io::Result<UnixStream> {
    let mut marker = [0];
    let mut space = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(1))];
    let mut ancillary = RecvAncillaryBuffer::new(&mut space);
    #[cfg(target_os = "linux")]
    let flags = RecvFlags::CMSG_CLOEXEC;
    #[cfg(target_os = "macos")]
    let flags = RecvFlags::empty();
    let received = recvmsg(
        peer,
        &mut [IoSliceMut::new(&mut marker)],
        &mut ancillary,
        flags,
    )?;
    if received.bytes != 1
        || marker != [1]
        || received.flags.contains(rustix::net::ReturnFlags::CTRUNC)
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let Some(RecvAncillaryMessage::ScmRights(mut rights)) = ancillary.drain().next() else {
        return Err(io::ErrorKind::InvalidData.into());
    };
    let fd = rights.next().ok_or(io::ErrorKind::InvalidData)?;
    if rights.next().is_some() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    #[cfg(target_os = "macos")]
    rustix::io::fcntl_setfd(&fd, rustix::io::FdFlags::CLOEXEC)?;
    Ok(UnixStream::from(fd))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Handoff {
    socket_path: PathBuf,
    token: Uuid,
    worker_pid: u32,
}

/// Private Desktop subprocess. Its stdout slot is the broker socket.
pub fn handoff() -> io::Result<()> {
    let handoff: Handoff = serde_json::from_reader(io::stdin().lock().take(4096))?;
    tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .enable_time()
        .build()?
        .block_on(async {
            tokio::time::timeout(TIMEOUT, send_socket(&handoff, io::stdout())).await?
        })
}

async fn send_socket(handoff: &Handoff, broker: impl AsFd) -> io::Result<()> {
    let mut peer = tokio::net::UnixStream::connect(&handoff.socket_path).await?;
    let pid = peer
        .peer_cred()?
        .pid()
        .and_then(|pid| u32::try_from(pid).ok());
    if pid != Some(handoff.worker_pid) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    peer.write_all(handoff.token.as_bytes()).await?;
    peer.writable().await?;
    let rights = [broker.as_fd()];
    let mut space = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(1))];
    let mut ancillary = SendAncillaryBuffer::new(&mut space);
    if !ancillary.push(SendAncillaryMessage::ScmRights(&rights)) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    if sendmsg(
        peer,
        &[IoSlice::new(&[1])],
        &mut ancillary,
        SendFlags::empty(),
    )? != 1
    {
        return Err(io::ErrorKind::WriteZero.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn routes_direct_image_calls_and_discovery_without_marking_workflows() {
        for command in [
            "grida-fx call image.generate --prompt 'blue square'",
            "  grida-fx\tcall image.generate --route gpt-image-2@chatgpt-subscription",
            "grida-fx nodes image.generate",
        ] {
            assert_eq!(
                image_route_hint(command),
                Some(ImageRouteHint::Call),
                "{command}"
            );
        }
        assert_eq!(
            image_route_hint("grida-fx run poster"),
            Some(ImageRouteHint::Workflow)
        );
        for command in [
            "grida-fx call video.generate",
            "grida-fx call image.generate-other",
            "echo 'grida-fx call image.generate'",
        ] {
            assert_eq!(image_route_hint(command), None, "{command}");
        }
    }

    #[test]
    fn unauthored_open_keeps_the_legacy_command_wire() {
        let wire = serde_json::to_value(Open {
            id: CommandId {
                session_id: SessionId::new("chat").unwrap(),
                turn_id: TurnId::new("turn").unwrap(),
                call_id: OperationId::new("operation").unwrap(),
            },
            tool_call_id: ToolCallId::new("command").unwrap(),
            image_binding: BindingId::new("binding").unwrap(),
            socket_path: PathBuf::from("/tmp/fx/socket"),
            token: Uuid::new_v4(),
            authored: false,
            image_call: false,
            image_workflow: false,
        })
        .unwrap();
        assert!(wire.get("authored").is_none());
        assert!(wire.get("imageCall").is_none());
        assert!(wire.get("imageWorkflow").is_none());
    }

    #[test]
    fn captured_command_cannot_fall_back_when_desktop_refuses_attachment() {
        assert_eq!(
            OpenReply { attached: false }
                .require_attachment()
                .unwrap_err()
                .code,
            "fx_command_host_unavailable"
        );
    }

    #[tokio::test]
    async fn handoff_transfers_the_live_socket_and_authenticates_both_ends() {
        let directory = tempfile::tempdir_in("/tmp").unwrap();
        let socket_path = directory.path().join("socket");
        let listener = UnixListener::bind(&socket_path).unwrap();
        let token = Uuid::new_v4();
        let mut request = Handoff {
            socket_path,
            token,
            worker_pid: std::process::id(),
        };
        let (broker, mut original) = UnixStream::pair().unwrap();
        // Main waits for its helper before acknowledging the request.
        send_socket(&request, &broker).await.unwrap();
        let mut received = receive(&listener, token).await.unwrap();
        drop(broker);
        received.write_all(b"fx").unwrap();
        let mut bytes = [0; 2];
        original.read_exact(&mut bytes).unwrap();
        assert_eq!(&bytes, b"fx");

        let (other, _) = UnixStream::pair().unwrap();
        send_socket(&request, &other).await.unwrap();
        assert_eq!(
            receive(&listener, Uuid::new_v4()).await.unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
        request.worker_pid = 0;
        assert_eq!(
            send_socket(&request, &other).await.unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
    }
}
