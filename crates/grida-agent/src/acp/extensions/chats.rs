//! GRIDA-SEC-004 — private supervisor endpoints. A direct client may enqueue a
//! human message but cannot impersonate the router that supplies peer origins.
use super::*;
use crate::host::chats::{CAPABILITY, Mutation, Query, ROUTES};
use std::path::PathBuf;

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[request(method="_co.grida/chat/query",response=Value)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::acp) struct Inspect {
    pub cwd: PathBuf,
    pub query: Query,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[request(method="_co.grida/chat/prepare",response=Value)]
#[serde(transparent)]
struct Prepare(Mutation);

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[request(method="_co.grida/chat/commit",response=Value)]
#[serde(transparent)]
struct Commit(Mutation);

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[request(method="_co.grida/chat/receipt",response=Value)]
#[serde(transparent)]
pub(in crate::acp) struct Receipt(pub(in crate::acp) Mutation);

fn authorize(sessions: &Mutex<ConnectionSessions>, mutation: &Mutation) -> Result<()> {
    require(sessions, CAPABILITY, None)?;
    if mutation.origin.is_some() || mutation.default_selection.is_some() {
        require(sessions, ROUTES, None)?;
    }
    Ok(())
}

pub(super) fn handlers(host: Arc<Host>, sessions: Arc<Mutex<ConnectionSessions>>) -> RequestRoutes {
    let inspect = (host.clone(), sessions.clone());
    let prepare = (host.clone(), sessions.clone());
    let receipt = (host.clone(), sessions.clone());
    RequestRoutes::default()
        .on_supervised_request(
            async move |request: Inspect, responder, _| {
                let result = async {
                    require(&inspect.1, CAPABILITY, None)?;
                    inspect
                        .0
                        .query_chat(request.cwd, request.query)
                        .await
                        .map_err(host_error)
                }
                .await;
                responder.respond_with_result(result)
            },
            on_receive_request!(),
        )
        .on_supervised_request(
            async move |Prepare(request): Prepare, responder, _| {
                let result = async {
                    authorize(&prepare.1, &request)?;
                    prepare.0.prepare_chat(&request).await.map_err(host_error)
                }
                .await;
                responder.respond_with_result(result)
            },
            on_receive_request!(),
        )
        .on_supervised_request(
            async move |Commit(request): Commit, responder, _| {
                let result = async {
                    authorize(&sessions, &request)?;
                    let session = request.destination().map_err(host_error)?;
                    require(&sessions, CAPABILITY, Some(&session))?;
                    host.commit_chat(request, session).await.map_err(host_error)
                }
                .await;
                responder.respond_with_result(result)
            },
            on_receive_request!(),
        )
        .on_supervised_request(
            async move |Receipt(request): Receipt, responder, _| {
                let result = async {
                    authorize(&receipt.1, &request)?;
                    receipt.0.chat_receipt(&request).await.map_err(host_error)
                }
                .await;
                responder.respond_with_result(result)
            },
            on_receive_request!(),
        )
}
