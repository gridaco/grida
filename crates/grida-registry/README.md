# grida-registry

The CLI's [`grida init`](../grida-cli/src/runtime/init.rs) and the
[bundled Desktop helper](../grida-desktop-registry/src/main.rs) use this
internal Rust library to read Registry v1 catalogs and install verified ZIPs.
The API is unstable.

## Host contract

Choose the trusted catalog URL, project ID and destination in the host.
Use `fetch_catalog` to list `Catalog::entries()` in publication order or
`Catalog::resolve(id)` for one exact ID. Listing fetches only the catalog.
Treat `Entry::metadata` as untrusted JSON. A host can pass the selected SHA-256
to `install` to require the same ZIP even if the catalog changes.

```rust
use grida_registry::{Error, Installed, Transport, fetch_catalog, install};
use std::path::Path;
use tokio_util::sync::CancellationToken;

async fn install_selection(
    transport: &impl Transport,
    url: &str,
    id: &str,
    destination: &Path,
    cancel: &CancellationToken,
) -> Result<Installed, Error> {
    let catalog = fetch_catalog(transport, url, cancel).await?;
    let selected = catalog.resolve(id)?;
    install(transport, url, id, destination, Some(&selected.sha256), cancel).await
}
```

For a direct install, call `install` with the caller's optional pin. Each
install reads a fresh catalog. A ZIP response of HTTP 404 or 410 permits
one refresh and a second resolution of the same ID with the original pin.

Pass a plain path to capture its parent at install time. A host that collected
the user's choice earlier can pass `Destination::in_parent(path, device, inode)`
to require the original canonical parent. The installer checks the parent and
staging directory again before extraction and publication.

> **GRIDA-SEC-013** — Implement `Transport::get` as one anonymous HTTPS GET
> with public-address validation, address pinning, verified TLS, bounded
> framing and timeouts. Reject redirects and credentials. Stream each 200
> response through `Body::write_chunk` and propagate errors. Dropping the
> request future must stop the transfer. A catalog digest alone cannot
> authenticate a publisher.

## Registry v1 subset

The library reads only the fields needed for discovery and installation.
It checks `schemaVersion: 1`, an HTTPS `assetBase` directory, and a nonempty
`examples` array of unique IDs. Each `project` supplies an `application/zip`
artifact, a lowercase SHA-256 and a byte count from 1 to 9,007,199,254,740,991.
The relative URL `assets/<sha256>/project.zip` resolves against `assetBase`.
An optional `entrypoint` is relative path metadata.

Catalogs are limited to 2 MiB. Projects over 256 MiB remain visible and
do not block smaller installs. Selecting one returns `Error::ArchiveTooLarge`
before any ZIP request. The installer verifies the streamed length and SHA-256,
extracts in private staging, then publishes by exclusive rename into a new
directory under an existing parent.

## Anti-goals

The registry has no default catalog, UI, credentials, or project-specific
validation. It never fetches media, interprets project files, checks that an
entrypoint exists, runs setup code, or opens the installed directory.

## Check offline

```sh
cargo test --offline --locked -p grida-registry
```
