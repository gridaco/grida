// GRIDA-SEC-013 — verified ZIP installation with exclusive publication.
#![doc = include_str!("../README.md")]

mod archive;
mod catalog;
mod destination;
#[cfg(test)]
mod tests;
mod transport;

pub use catalog::{Catalog, Entry, valid_digest, valid_id, valid_registry};
pub use destination::Destination;
use destination::Staging;
pub use transport::{Body, Transport, TransportError};

use std::{
    io::{self, Seek},
    path::{Path, PathBuf},
};
use tokio_util::sync::CancellationToken;

const MAX_ZIP_BYTES: u64 = 256 * 1024 * 1024;

/// Verified project contents published at the absolute destination.
#[derive(Debug)]
pub struct Installed {
    pub id: String,
    pub directory: PathBuf,
    /// Optional catalog metadata. No file is opened or required at this path.
    pub entrypoint: Option<String>,
    pub sha256: String,
    pub bytes: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    DestinationExists,
    DestinationUnavailable,
    CatalogUnavailable,
    InvalidCatalog,
    UnknownId,
    PinMismatch,
    ArchiveTooLarge,
    Download,
    Integrity,
    InvalidArchive,
    Cancelled,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::DestinationExists => "destination already exists",
            Self::DestinationUnavailable => "destination unavailable",
            Self::CatalogUnavailable => "catalog unavailable",
            Self::InvalidCatalog => "invalid Registry v1 catalog or URL",
            Self::UnknownId => "unknown project ID",
            Self::PinMismatch => "project digest does not match the requested SHA-256",
            Self::ArchiveTooLarge => "project ZIP exceeds the 256 MiB installation limit",
            Self::Download => "project download failed",
            Self::Integrity => "project download failed its size or SHA-256 check",
            Self::InvalidArchive => "invalid or unsafe project ZIP",
            Self::Cancelled => "registry operation cancelled",
        })
    }
}

impl std::error::Error for Error {}

fn create_private_dir(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().mode(0o700).create(path)
    }
    #[cfg(not(unix))]
    std::fs::create_dir(path)
}

fn check(cancel: &CancellationToken) -> Result<(), Error> {
    if cancel.is_cancelled() {
        Err(Error::Cancelled)
    } else {
        Ok(())
    }
}

/// Fetch and validate a complete snapshot without requesting any artifacts.
pub async fn fetch_catalog(
    transport: &impl Transport,
    registry: &str,
    cancel: &CancellationToken,
) -> Result<Catalog, Error> {
    check(cancel)?;
    if !valid_registry(registry) {
        return Err(Error::InvalidCatalog);
    }
    let data = transport::catalog(transport, registry, cancel).await?;
    let catalog = Catalog::parse(&data)?;
    check(cancel)?;
    Ok(catalog)
}

/// Install an exact ID into a new directory under an existing parent.
///
/// A missing ZIP permits one catalog refresh. A supplied SHA-256 pin applies
/// to both resolutions. No other download failure triggers a retry.
pub async fn install<'a>(
    transport: &impl Transport,
    registry: &str,
    id: &str,
    requested: impl Into<Destination<'a>>,
    expected_sha256: Option<&str>,
    cancel: &CancellationToken,
) -> Result<Installed, Error> {
    check(cancel)?;
    if !valid_id(id) {
        return Err(Error::UnknownId);
    }
    if expected_sha256.is_some_and(|digest| !valid_digest(digest)) {
        return Err(Error::PinMismatch);
    }
    let staging = Staging::create(requested.into())?;
    let mut refreshed = false;
    let (installed, mut file) = loop {
        let catalog = fetch_catalog(transport, registry, cancel).await?;
        let entry = catalog.resolve(id)?;
        if expected_sha256.is_some_and(|pin| pin != entry.sha256) {
            return Err(Error::PinMismatch);
        }
        if entry.bytes > MAX_ZIP_BYTES {
            return Err(Error::ArchiveTooLarge);
        }
        let url = catalog.project_url(entry)?;
        let file = staging.download_file()?;
        let Some(file) =
            transport::download(transport, url.as_str(), entry, file.into(), cancel).await?
        else {
            if refreshed {
                return Err(Error::Download);
            }
            refreshed = true;
            continue;
        };
        break (
            Installed {
                id: entry.id.clone(),
                directory: staging.target.clone(),
                entrypoint: entry.entrypoint.clone(),
                sha256: entry.sha256.clone(),
                bytes: entry.bytes,
            },
            file,
        );
    };

    // Keep publication outside the blocking worker. Dropping the install
    // future during extraction must only leave the worker with cleanup.
    let token = cancel.clone();
    let staging = tokio::task::spawn_blocking(move || {
        check(&token)?;
        file.rewind().map_err(|_| Error::Download)?;
        let project = staging.create_project()?;
        archive::extract(file, &project, &token).map_err(|error| match error {
            archive::Error::Invalid => Error::InvalidArchive,
            archive::Error::Write => Error::DestinationUnavailable,
            archive::Error::Cancelled => Error::Cancelled,
        })?;
        Ok::<_, Error>(staging)
    })
    .await
    .map_err(|_| Error::DestinationUnavailable)??;
    check(cancel)?;
    staging.publish()?;
    Ok(installed)
}
