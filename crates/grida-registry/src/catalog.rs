//! GRIDA-SEC-013 — validate the Registry v1 envelope and every project artifact.
use super::{Error, archive};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::HashSet;
use url::Url;

const MAX_URL_BYTES: usize = 16 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Lowercase ASCII letters and digits, with single hyphens between groups.
pub fn valid_id(id: &str) -> bool {
    id.split('-').all(|part| {
        !part.is_empty()
            && part
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    })
}

/// The wire format and caller pins use lowercase hexadecimal SHA-256.
pub fn valid_digest(digest: &str) -> bool {
    digest.len() == 64
        && digest
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

// Stop ambiguous URL spellings before WHATWG normalization. The HTTP owner
// also resolves and admits public addresses at connection time.
fn https(value: &str) -> Option<Url> {
    let tail = value.strip_prefix("https://")?;
    if value.len() > MAX_URL_BYTES
        || tail.starts_with('/')
        || value.contains(['\\', '@', '?', '#'])
        || value.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    let url = Url::parse(value).ok()?;
    url.host_str()
        .is_some_and(|host| !host.ends_with('.'))
        .then_some(url)
}

/// Check catalog URL syntax. The transport must also enforce network policy.
pub fn valid_registry(url: &str) -> bool {
    https(url).is_some_and(|url| url.port().is_none())
}

fn segment(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn asset_base(value: &str) -> Option<Url> {
    let url = https(value)?;
    let (host, path) = value.strip_prefix("https://")?.split_once('/')?;
    if url.port().is_some()
        || !host
            .strip_suffix(":443")
            .unwrap_or(host)
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.'))
        || !(path.is_empty()
            || path
                .strip_suffix('/')
                .is_some_and(|p| p.split('/').all(segment)))
    {
        return None;
    }
    Some(url)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    schema_version: u32,
    asset_base: String,
    examples: Vec<Item>,
}

#[derive(Deserialize)]
struct Item {
    id: String,
    entrypoint: Option<String>,
    project: Artifact,
    #[serde(flatten)]
    metadata: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Artifact {
    url: String,
    bytes: u64,
    sha256: String,
    content_type: String,
}

/// One catalog item. Extra metadata is untrusted and has no installation semantics.
#[derive(Debug)]
pub struct Entry {
    pub id: String,
    pub entrypoint: Option<String>,
    /// Relative to [`Catalog::asset_base`].
    pub url: String,
    pub sha256: String,
    pub bytes: u64,
    pub metadata: Map<String, Value>,
}

/// One validated snapshot in publication order.
#[derive(Debug)]
pub struct Catalog {
    asset_base: Url,
    entries: Vec<Entry>,
}

impl Catalog {
    pub fn entries(&self) -> &[Entry] {
        &self.entries
    }

    pub fn asset_base(&self) -> &Url {
        &self.asset_base
    }

    /// Resolve an exact ID. Duplicate IDs invalidate the entire snapshot.
    pub fn resolve(&self, id: &str) -> Result<&Entry, Error> {
        self.entries
            .iter()
            .find(|entry| entry.id == id)
            .ok_or(Error::UnknownId)
    }

    // Join only the selected item. A long assetBase must not be copied for
    // every entry in the catalog.
    pub(super) fn project_url(&self, entry: &Entry) -> Result<Url, Error> {
        let url = self
            .asset_base
            .join(&entry.url)
            .map_err(|_| Error::InvalidCatalog)?;
        if url.origin() != self.asset_base.origin()
            || !url.path().starts_with(self.asset_base.path())
        {
            return Err(Error::InvalidCatalog);
        }
        Ok(url)
    }

    pub(super) fn parse(data: &[u8]) -> Result<Self, Error> {
        let snapshot: Snapshot = serde_json::from_slice(data).map_err(|_| Error::InvalidCatalog)?;
        let asset_base = asset_base(&snapshot.asset_base).ok_or(Error::InvalidCatalog)?;
        let mut ids = HashSet::new();
        if snapshot.schema_version != 1 || snapshot.examples.is_empty() {
            return Err(Error::InvalidCatalog);
        }
        let mut entries = Vec::with_capacity(snapshot.examples.len());
        for item in snapshot.examples {
            let project = item.project;
            if !valid_id(&item.id)
                || !ids.insert(item.id.clone())
                || item.entrypoint.as_deref().is_some_and(|path| {
                    path.len() > 1024 || !path.split('/').all(archive::valid_component)
                })
                || !(1..=MAX_SAFE_INTEGER).contains(&project.bytes)
                || !valid_digest(&project.sha256)
                || project.content_type != "application/zip"
                || project.url != format!("assets/{}/project.zip", project.sha256)
                || asset_base.as_str().len() + project.url.len() > MAX_URL_BYTES
            {
                return Err(Error::InvalidCatalog);
            }
            entries.push(Entry {
                id: item.id,
                entrypoint: item.entrypoint,
                url: project.url,
                sha256: project.sha256,
                bytes: project.bytes,
                metadata: item.metadata,
            });
        }
        Ok(Self {
            asset_base,
            entries,
        })
    }
}
