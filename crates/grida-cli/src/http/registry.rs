// GRIDA-SEC-013 — one anonymous GET on a pinned connection, without redirects.
use super::{
    BodyExt, Bytes, ConnectionResponse, Duration, Lane, Method, Request, Transport, admitted_url,
    snapshot, timeout, unsafe_response_body,
};
use grida_registry::{Body, TransportError};

impl Transport {
    async fn registry_response(&self, url: &str) -> super::Result<ConnectionResponse> {
        let target = admitted_url(url)?;
        let mut request = Request::new(Method::GET, url, Bytes::new());
        let route = self.admit(Lane::Download, &target, &request.method)?;
        snapshot(route, &target, &mut request)?;
        let address = self.resolve(&target).await?;
        self.connect(&request.method, &target, address)
            .await?
            .send(&request, &target)
            .await
    }
}

impl grida_registry::Transport for Transport {
    async fn get(&self, url: &str, body: &mut Body<'_>) -> Result<(), TransportError> {
        let lifetime = Duration::from_secs(if body.is_catalog() { 15 } else { 600 });
        let operation = async {
            let mut response = self
                .registry_response(url)
                .await
                .map_err(|_| TransportError::Failed)?;
            match response.status {
                200 => {}
                404 | 410 => return Err(TransportError::Missing),
                _ => return Err(TransportError::Failed),
            }
            if unsafe_response_body(&response.headers, body.limit())
                .map_err(|_| TransportError::InvalidResponse)?
            {
                return Err(TransportError::InvalidResponse);
            }
            while let Some(frame) = response.body.frame().await {
                let frame = frame.map_err(|_| TransportError::InvalidResponse)?;
                if let Some(data) = frame.data_ref() {
                    body.write_chunk(data).await?;
                }
            }
            Ok(())
        };
        timeout(lifetime, operation)
            .await
            .unwrap_or(Err(TransportError::Failed))
    }
}
