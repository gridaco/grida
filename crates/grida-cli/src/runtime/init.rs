// GRIDA-SEC-013 — CLI defaults and public output for anonymous example installs.
use super::{Error, InitArgs, Output, Result, http, unavailable};
use grida_registry::Error as RegistryError;
use serde_json::json;
use std::path::Path;
use tokio_util::sync::CancellationToken;

const EXAMPLES: &str = "https://grida.co/examples/registry/v1/index.json";

#[cfg(test)]
mod tests;

pub(super) async fn run(args: InitArgs, token: &CancellationToken) -> Result<Output> {
    let transport = http::Transport::new(None).map_err(|_| unavailable())?;
    install(args, &transport, token).await
}

async fn install(
    args: InitArgs,
    transport: &http::Transport,
    token: &CancellationToken,
) -> Result<Output> {
    let project = grida_registry::install(
        transport,
        args.registry.as_deref().unwrap_or(EXAMPLES),
        &args.example,
        Path::new(args.directory.as_deref().unwrap_or(&args.example)),
        args.sha256.as_deref(),
        token,
    )
    .await?;

    let mut lines = vec![format!(
        "Installed {} in {}",
        project.id,
        project.directory.display()
    )];
    if let Some(path) = &project.entrypoint {
        lines.push(format!("Entrypoint: {path}"));
    }
    lines.push(format!("ZIP SHA-256: {}", project.sha256));
    Ok(Output::new(
        json!({
            "id": project.id,
            "directory": project.directory,
            "entrypoint": project.entrypoint,
            "sha256": project.sha256,
            "bytes": project.bytes,
        }),
        lines,
    ))
}

impl From<RegistryError> for Error {
    fn from(error: RegistryError) -> Self {
        let (code, message) = match error {
            RegistryError::DestinationExists => (
                "destination_exists",
                "Choose a new folder. The destination already exists.",
            ),
            RegistryError::DestinationUnavailable => (
                "destination_unavailable",
                "Choose a new folder under an existing writable directory with enough space.",
            ),
            RegistryError::CatalogUnavailable => (
                "registry_unavailable",
                "Cannot read the examples catalog. Check the registry URL and connection.",
            ),
            RegistryError::InvalidCatalog => (
                "invalid_registry",
                "Expected a valid Registry v1 catalog with unique example IDs.",
            ),
            RegistryError::UnknownId => (
                "example_not_found",
                "No example has that ID in the selected catalog. Check the full example ID.",
            ),
            RegistryError::PinMismatch => (
                "digest_mismatch",
                "The published ZIP does not match the requested SHA-256.",
            ),
            RegistryError::Download => (
                "download_failed",
                "Cannot download the project ZIP. Check the connection and available disk space.",
            ),
            RegistryError::Integrity => (
                "integrity_failed",
                "The project download failed its size or SHA-256 check.",
            ),
            RegistryError::ArchiveTooLarge => (
                "archive_too_large",
                "The selected project ZIP exceeds the 256 MiB download limit.",
            ),
            RegistryError::InvalidArchive => (
                "invalid_archive",
                "The project ZIP is damaged, unsafe or exceeds installation limits.",
            ),
            RegistryError::Cancelled => ("cancelled", "Project installation interrupted."),
        };
        Self::new(code, message)
    }
}
