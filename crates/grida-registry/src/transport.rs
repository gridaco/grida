//! GRIDA-SEC-013 — hosts supply response bytes, the registry verifies them.
use super::{Error, check};
use sha2::{Digest, Sha256};
use tokio::{
    fs::File,
    io::{AsyncWrite, AsyncWriteExt},
};
use tokio_util::sync::CancellationToken;

const MAX_CATALOG_BYTES: usize = 2 * 1024 * 1024;

/// One anonymous HTTPS GET. Hosts must admit only public addresses, verify TLS
/// against the original host, reject redirects, and bound framing and duration.
/// Stream a 200 body through [`Body::write_chunk`], propagating every error.
/// Never forward credentials. Dropping the future must cancel the request.
pub trait Transport: Sync {
    fn get(
        &self,
        url: &str,
        body: &mut Body<'_>,
    ) -> impl Future<Output = Result<(), TransportError>> + Send;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportError {
    /// Only HTTP 404 and 410, before writing a response body.
    Missing,
    /// Malformed, truncated, or oversized response.
    InvalidResponse,
    /// Other HTTP statuses, I/O failures, timeouts, or rejected destinations.
    Failed,
}

/// A single bounded response sink. Only the registry can create or finish it.
pub struct Body<'a> {
    output: &'a mut (dyn AsyncWrite + Unpin + Send),
    limit: usize,
    size: usize,
    digest: Option<Sha256>,
    failure: Option<TransportError>,
}

impl Body<'_> {
    /// Reject a larger declared content length before streaming.
    pub fn limit(&self) -> usize {
        self.limit
    }

    /// A host can give small catalogs a shorter deadline than ZIPs.
    pub fn is_catalog(&self) -> bool {
        self.digest.is_none()
    }

    /// Send one chunk of the response, in order. A failure ends the transfer.
    pub async fn write_chunk(&mut self, chunk: &[u8]) -> Result<(), TransportError> {
        if let Some(failure) = self.failure {
            return Err(failure);
        }
        if chunk.len() > self.limit - self.size {
            self.failure = Some(TransportError::InvalidResponse);
            return Err(TransportError::InvalidResponse);
        }
        // An interrupted or partially failed write must never be accepted,
        // even if a host accidentally discards this future or its error.
        self.failure = Some(TransportError::Failed);
        self.output
            .write_all(chunk)
            .await
            .map_err(|_| TransportError::Failed)?;
        if let Some(digest) = &mut self.digest {
            digest.update(chunk);
        }
        self.size += chunk.len();
        self.failure = None;
        Ok(())
    }

    async fn receive(
        &mut self,
        transport: &impl Transport,
        url: &str,
        cancel: &CancellationToken,
    ) -> Result<bool, Error> {
        let outcome = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(Error::Cancelled),
            result = transport.get(url, self) => result,
        };
        check(cancel)?;
        match self.failure.map_or(outcome, Err) {
            Ok(()) => Ok(true),
            Err(_) if self.is_catalog() => Err(Error::CatalogUnavailable),
            Err(TransportError::Missing) if self.size == 0 => Ok(false),
            Err(TransportError::InvalidResponse) => Err(Error::Integrity),
            Err(_) => Err(Error::Download),
        }
    }
}

pub(super) async fn catalog(
    transport: &impl Transport,
    url: &str,
    cancel: &CancellationToken,
) -> Result<Vec<u8>, Error> {
    let mut data = Vec::new();
    Body {
        output: &mut data,
        limit: MAX_CATALOG_BYTES,
        size: 0,
        digest: None,
        failure: None,
    }
    .receive(transport, url, cancel)
    .await?;
    Ok(data)
}

pub(super) async fn download(
    transport: &impl Transport,
    url: &str,
    entry: &super::Entry,
    mut file: File,
    cancel: &CancellationToken,
) -> Result<Option<std::fs::File>, Error> {
    let mut body = Body {
        output: &mut file,
        limit: entry.bytes as usize,
        size: 0,
        digest: Some(Sha256::new()),
        failure: None,
    };
    if !body.receive(transport, url, cancel).await? {
        return Ok(None);
    }
    if body.size != body.limit
        || body
            .digest
            .is_none_or(|digest| format!("{:x}", digest.finalize()) != entry.sha256)
    {
        return Err(Error::Integrity);
    }
    file.flush().await.map_err(|_| Error::Download)?;
    Ok(Some(file.into_std().await))
}
