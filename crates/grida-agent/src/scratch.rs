//! GRIDA-SEC-004 / GRIDA-SEC-014 — private retained inputs and separate working copies.

use crate::workspace::ProtectedRoots;
use agent_kit_core::{ArtifactId, ChangeId, Error, ErrorKind, Fingerprint, Result, SessionId};
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::{Path, PathBuf};

#[cfg(any(target_os = "macos", target_os = "linux"))]
const MAX_ASSETS: usize = 128;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScratchLimits {
    pub max_assets: usize,
    pub max_asset_bytes: u64,
    pub max_source_bytes: u64,
    pub max_work_bytes: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PendingInputAsset {
    pub input: ChangeId,
    pub asset: ArtifactId,
}

/// An exact retained version. File locations are host-owned and stay out of
/// this reference. The original bytes can be checked after a restart.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AssetRef {
    owner: SessionId,
    id: ArtifactId,
    version: u32,
    name: String,
    size: u64,
    digest: [u8; 32],
}

impl AssetRef {
    pub fn owner(&self) -> &SessionId {
        &self.owner
    }

    pub fn id(&self) -> &ArtifactId {
        &self.id
    }

    pub fn version(&self) -> u32 {
        self.version
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn size(&self) -> u64 {
        self.size
    }

    pub fn digest(&self) -> &[u8; 32] {
        &self.digest
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkingCopyReceipt {
    asset: AssetRef,
    id: ArtifactId,
}

#[cfg_attr(not(any(target_os = "macos", target_os = "linux")), allow(dead_code))]
pub(crate) struct WorkingCopyProof {
    pub source_id: ArtifactId,
    pub source_version: u32,
    pub source_digest: [u8; 32],
    pub id: ArtifactId,
    pub size: usize,
    pub digest: [u8; 32],
}

impl WorkingCopyReceipt {
    pub fn asset(&self) -> &AssetRef {
        &self.asset
    }

    pub fn id(&self) -> &ArtifactId {
        &self.id
    }
}

/// A current host location for the exact working copy. Reopen through the
/// scope to validate it again. This is separate from a tool's execution grant.
pub struct WorkingCopy {
    receipt: WorkingCopyReceipt,
    path: PathBuf,
}

impl WorkingCopy {
    pub fn receipt(&self) -> &WorkingCopyReceipt {
        &self.receipt
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// Session-owned private storage. Opening acquires an exclusive owner lock.
/// Limits apply at managed-copy admission. Command disk quotas belong to the executor.
pub struct ScratchScope {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    inner: native::Scope,
}

/// Inspect an owned scope without creating it, and return its cleanup identity.
pub(crate) fn retirement_identity(
    parent: &Path,
    base: &str,
    owner: &SessionId,
) -> Result<Option<[u8; 32]>> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    return native::retirement(parent, base, owner, None);
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (parent, base, owner);
        Err(unsupported())
    }
}

/// Remove only the previously inspected scope of a durably retired owner.
pub(crate) fn retire(
    parent: &Path,
    base: &str,
    owner: &SessionId,
    identity: [u8; 32],
) -> Result<()> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    return native::retirement(parent, base, owner, Some(identity)).map(|_| ());
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (parent, base, owner, identity);
        Err(unsupported())
    }
}

impl ScratchScope {
    /// The host supplies an existing, canonical private base disjoint from
    /// custody and authored workspaces. Only the working copy path is exposed.
    pub fn open(
        base: &Path,
        owner: SessionId,
        limits: ScratchLimits,
        protected: &ProtectedRoots,
    ) -> Result<Self> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return Ok(Self {
            inner: native::Scope::open(base, owner, limits, protected, false)?,
        });
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (base, owner, limits, protected);
            Err(unsupported())
        }
    }

    /// Inspect an existing copy under the owner lock without creating or
    /// repairing the scope, and return only bytes matching the saved proof.
    pub(crate) fn read_working(
        base: &Path,
        owner: SessionId,
        limits: ScratchLimits,
        protected: &ProtectedRoots,
        proof: &WorkingCopyProof,
    ) -> Result<Vec<u8>> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return native::Scope::open(base, owner, limits, protected, true)?.read_working(proof);
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (base, owner, limits, protected, proof);
            Err(unsupported())
        }
    }

    /// Resolve an accepted original under its existing owner lock. Working
    /// storage is independent, and this read creates no files or directories.
    pub(crate) fn read_existing_retained(
        base: &Path,
        limits: ScratchLimits,
        protected: &ProtectedRoots,
        asset: &AssetRef,
        maximum: usize,
    ) -> Result<Vec<u8>> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return native::Sources::open(base, asset.owner.clone(), limits, protected, true)?
            .read_retained(asset, maximum);
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (base, limits, protected, asset, maximum);
            Err(unsupported())
        }
    }

    pub fn retain(
        &mut self,
        id: ArtifactId,
        version: u32,
        name: &str,
        input: impl Read,
    ) -> Result<AssetRef> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return self.inner.retain(id, version, name, input);
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (id, version, name, input);
            Err(unsupported())
        }
    }

    pub(crate) fn mark_input_asset_pending(
        &self,
        input: &ChangeId,
        asset: &ArtifactId,
    ) -> Result<()> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return self.inner.mark_input_asset_pending(input, asset);
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (input, asset);
            Err(unsupported())
        }
    }

    pub(crate) fn pending_input_assets(&self) -> Result<Vec<PendingInputAsset>> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return self.inner.pending_input_assets();
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        Err(unsupported())
    }

    pub(crate) fn resolve_pending_input_asset(
        &mut self,
        pending: &PendingInputAsset,
        keep: bool,
    ) -> Result<()> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return self.inner.resolve_pending_input_asset(pending, keep);
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (pending, keep);
            Err(unsupported())
        }
    }

    pub fn materialize(&mut self, asset: &AssetRef) -> Result<WorkingCopy> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return self.inner.materialize(asset);
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = asset;
            Err(unsupported())
        }
    }

    /// Read and verify the retained original without creating a working copy.
    pub fn read_retained(&self, asset: &AssetRef, maximum: usize) -> Result<Vec<u8>> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return self.inner.read_retained(asset, maximum);
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (asset, maximum);
            Err(unsupported())
        }
    }

    pub(crate) fn replace_working(
        &mut self,
        receipt: &WorkingCopyReceipt,
        bytes: &[u8],
        before_publish: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return self.inner.replace_working(receipt, bytes, before_publish);
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (receipt, bytes, before_publish);
            Err(unsupported())
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) fn check_private_directory(path: &Path) -> Result<()> {
    crate::workspace::validate_absolute(path)?;
    native::check_base(path)
}

/// Exact host-owned storage location for a pending chat deletion.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct GeneratedOutputRetirement {
    directory: PathBuf,
    parent: Fingerprint,
    child: Option<Fingerprint>,
    pub(crate) input_identity: Option<[u8; 32]>,
}

impl GeneratedOutputRetirement {
    const TOKEN_PREFIX: &'static [u8] = b"GRAOUT01";

    pub(crate) fn identifies(identity: &[u8; 32]) -> bool {
        identity.starts_with(Self::TOKEN_PREFIX)
    }

    pub(crate) fn capture(
        state_dir: &Path,
        session: &SessionId,
        directory: &Path,
        input_identity: Option<[u8; 32]>,
    ) -> Result<[u8; 32]> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return native::capture_output_retirement(state_dir, session, directory, input_identity);
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (state_dir, session, directory, input_identity);
            Err(unsupported())
        }
    }

    pub(crate) fn load_and_retire(
        state_dir: &Path,
        session: &SessionId,
        identity: [u8; 32],
    ) -> Result<Self> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return native::load_and_retire_generated_output(state_dir, session, identity);
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (state_dir, session, identity);
            Err(unsupported())
        }
    }

    pub(crate) fn forget(state_dir: &Path, identity: [u8; 32]) -> Result<()> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        return native::forget_generated_output_retirement(state_dir, identity);
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (state_dir, identity);
            Err(unsupported())
        }
    }
}

/// Establish a command's chat output directory before recording its scope.
pub(crate) fn prepare_generated_output_directory(directory: &Path) -> Result<()> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    return native::prepare_generated_output_directory(directory);
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = directory;
        Err(unsupported())
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn check_private_directory(_: &Path) -> Result<()> {
    Err(unsupported())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn unsupported() -> Error {
    Error::new(ErrorKind::Unsupported, "scratch_platform_unsupported")
}

#[cfg(all(test, not(any(target_os = "macos", target_os = "linux"))))]
#[test]
fn private_directory_validation_requires_a_supported_platform() {
    let directory = tempfile::tempdir().unwrap();
    let error = check_private_directory(directory.path()).unwrap_err();
    assert_eq!(error.kind, ErrorKind::Unsupported);
    assert_eq!(error.code, "scratch_platform_unsupported");
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod native {
    use super::*;
    use crate::workspace::validate_absolute;
    use agent_kit_core::Fingerprint;
    use rustix::fs::{self as unix, AtFlags, Dir, Mode, OFlags};
    use rustix::io::Errno;
    use sha2::{Digest, Sha256};
    use std::ffi::OsStr;
    use std::fs::{self, File, Metadata};
    use std::io::{self, Seek, SeekFrom, Write};
    use std::os::unix::fs::MetadataExt;
    use uuid::Uuid;

    const HEADER_BYTES: usize = 2048;
    const MAGIC: &[u8; 8] = b"GRSRC001";

    pub(super) struct Scope {
        sources: Sources,
        work: Directory,
    }

    pub(super) struct Sources {
        owner: SessionId,
        limits: ScratchLimits,
        protected: ProtectedRoots,
        base: Directory,
        scope: Directory,
        files: Directory,
        lock: OwnerLock,
    }

    struct OwnerLock {
        file: File,
    }

    impl Drop for OwnerLock {
        fn drop(&mut self) {
            // A child between fork and exec may retain this file description.
            // Closing the owner's handle must still release its ownership.
            let _ = self.file.unlock();
        }
    }

    struct Directory {
        path: PathBuf,
        file: File,
    }

    const OUTPUT_RETIREMENTS: &str = "generated-output-retirements";
    const MAX_OUTPUT_RETIREMENT_BYTES: u64 = 16 * 1024;

    fn output_retirement_token(
        session: &SessionId,
        retirement: &GeneratedOutputRetirement,
    ) -> Result<[u8; 32]> {
        let mut token = *Fingerprint::of(&(session, retirement))?.bytes();
        token[..GeneratedOutputRetirement::TOKEN_PREFIX.len()]
            .copy_from_slice(GeneratedOutputRetirement::TOKEN_PREFIX);
        Ok(token)
    }

    fn generated_output_location(directory: &Path) -> Result<(&Path, &str)> {
        validate_absolute(directory)?;
        let parent = directory.parent().ok_or_else(invalid_storage)?;
        let name = directory
            .file_name()
            .and_then(OsStr::to_str)
            .ok_or_else(invalid_storage)?;
        if !is_key(name) {
            return Err(invalid_storage());
        }
        Ok((parent, name))
    }

    pub(super) fn prepare_generated_output_directory(directory: &Path) -> Result<()> {
        let (parent, name) = generated_output_location(directory)?;
        check_base(parent)?;
        let parent = Directory::open(parent)?;
        parent.child(name, false)?;
        parent.validate()
    }

    pub(super) fn capture_output_retirement(
        state_dir: &Path,
        session: &SessionId,
        directory: &Path,
        input_identity: Option<[u8; 32]>,
    ) -> Result<[u8; 32]> {
        let (parent, name) = generated_output_location(directory)?;
        check_base(parent)?;
        let parent = Directory::open(parent)?;
        let retirement = GeneratedOutputRetirement {
            directory: directory.to_owned(),
            parent: parent.identity()?,
            child: parent
                .existing_child(name)?
                .as_ref()
                .map(Directory::identity)
                .transpose()?,
            input_identity,
        };
        let bytes = serde_json::to_vec(&retirement).map_err(|_| invalid_storage())?;
        if bytes.len() as u64 > MAX_OUTPUT_RETIREMENT_BYTES {
            return Err(invalid_storage());
        }
        let state = Directory::open(state_dir)?;
        let records = state.child(OUTPUT_RETIREMENTS, false)?;
        let token = output_retirement_token(session, &retirement)?;
        let marker = Fingerprint::from_bytes(token).to_hex();
        records.stage(
            |file| file.write_all(&bytes).map_err(io_failure),
            |stage| {
                unix::renameat(&records.file, stage, &records.file, marker.as_str())
                    .map_err(io_failure)
            },
        )?;
        Ok(token)
    }

    pub(super) fn load_and_retire_generated_output(
        state_dir: &Path,
        session: &SessionId,
        identity: [u8; 32],
    ) -> Result<GeneratedOutputRetirement> {
        let records = Directory::open(state_dir)?.child(OUTPUT_RETIREMENTS, true)?;
        let marker = Fingerprint::from_bytes(identity).to_hex();
        let file = records.read(&marker)?.ok_or_else(invalid_storage)?;
        let mut bytes = Vec::new();
        file.take(MAX_OUTPUT_RETIREMENT_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(io_failure)?;
        if bytes.len() as u64 > MAX_OUTPUT_RETIREMENT_BYTES {
            return Err(invalid_storage());
        }
        let retirement = serde_json::from_slice(&bytes).map_err(|_| invalid_storage())?;
        if output_retirement_token(session, &retirement)? != identity {
            return Err(invalid_storage());
        }
        retire_generated_output(&retirement)?;
        Ok(retirement)
    }

    pub(super) fn forget_generated_output_retirement(
        state_dir: &Path,
        identity: [u8; 32],
    ) -> Result<()> {
        let records = Directory::open(state_dir)?.child(OUTPUT_RETIREMENTS, true)?;
        let marker = Fingerprint::from_bytes(identity).to_hex();
        match unix::unlinkat(&records.file, marker.as_str(), AtFlags::empty()) {
            Ok(()) | Err(Errno::NOENT) => records.sync(),
            Err(error) => Err(io_failure(error)),
        }
    }

    fn retire_generated_output(retirement: &GeneratedOutputRetirement) -> Result<()> {
        let (parent, name) = generated_output_location(&retirement.directory)?;
        check_base(parent)?;
        let parent = Directory::open(parent)?;
        if parent.identity()? != retirement.parent {
            return Err(invalid_storage());
        }
        let Some(child) = parent.existing_child(name)? else {
            // A prior attempt may have unlinked the directory before syncing it.
            return parent.sync();
        };
        if Some(child.identity()?) != retirement.child {
            return Err(invalid_storage());
        }
        // Do not use the retained-input iterator's smaller item budget. Chat
        // output retention has its own limits and removal needs no file buffer.
        for entry in Dir::read_from(&child.file).map_err(io_failure)? {
            let entry = entry.map_err(io_failure)?;
            let name = entry.file_name().to_str().map_err(|_| invalid_storage())?;
            if name == "." || name == ".." {
                continue;
            }
            let (id, suffix) = name.rsplit_once('.').ok_or_else(invalid_storage)?;
            let id = match suffix {
                "png" | "jpg" | "webp" | "gif" | "mp4" => id,
                "tmp" => id
                    .strip_prefix(".grida-export-")
                    .ok_or_else(invalid_storage)?,
                _ => return Err(invalid_storage()),
            };
            if !Uuid::parse_str(id).is_ok_and(|parsed| parsed.to_string() == id) {
                return Err(invalid_storage());
            }
            // Unlink relative to the held directory. In-progress create-only
            // publication may have left both its staging name and hard link.
            match unix::unlinkat(&child.file, name, AtFlags::empty()) {
                Ok(()) | Err(Errno::NOENT) => {}
                Err(error) => return Err(io_failure(error)),
            }
        }
        child.sync()?;
        child.validate()?;
        parent.validate()?;
        unix::unlinkat(&parent.file, name, AtFlags::REMOVEDIR).map_err(io_failure)?;
        parent.sync()
    }

    pub(super) fn retirement(
        parent: &Path,
        base: &str,
        owner: &SessionId,
        expected: Option<[u8; 32]>,
    ) -> Result<Option<[u8; 32]>> {
        validate_absolute(parent)?;
        let parent = Directory::open(parent)?;
        let Some(base) = parent.existing_child(base)? else {
            if expected.is_some() {
                parent.sync()?;
            }
            return Ok(None);
        };
        check_base(&base.path)?;
        let name = key(owner)?;
        let Some(scope) = base.existing_child(&name)? else {
            if expected.is_some() {
                base.sync()?;
            }
            return Ok(None);
        };
        let metadata = scope.file.metadata().map_err(io_failure)?;
        let created = metadata.created().map_err(io_failure)?;
        let identity = *Fingerprint::of(&(owner, metadata.dev(), metadata.ino(), created))?.bytes();
        if expected.is_some_and(|expected| expected != identity) {
            return Err(invalid_storage());
        }

        // The lock is removed after all children. An empty scope without it
        // can be left by interrupted creation or retirement.
        let lock = scope
            .read("owner.lock")?
            .map(|_| scope.lock(true))
            .transpose()?;
        let mut parts = Vec::new();
        scope.entries(|part| {
            if part == "owner.lock" && lock.is_some() {
                return Ok(());
            }
            if !matches!(part, "sources" | "work" | "pending-input") || lock.is_none() {
                return Err(invalid_storage());
            }
            let directory = scope.existing_child(part)?.ok_or_else(invalid_storage)?;
            // A crash after linkat can leave the published name and its
            // temporary link. Use the same staging recovery as normal open.
            directory.remove_staging()?;
            let mut files = Vec::new();
            directory.entries(|entry| {
                let (key, suffix) = entry.split_once('.').unwrap_or((entry, ""));
                let valid = match part {
                    "sources" => matches!(suffix, "asset" | "working"),
                    "pending-input" => suffix == "intake",
                    _ => suffix.is_empty() || safe_extension(suffix),
                };
                if !is_key(key) || !valid {
                    return Err(invalid_storage());
                }
                let file = directory.read(entry)?.ok_or_else(invalid_storage)?;
                let item = file.metadata().map_err(io_failure)?;
                if item.dev() != metadata.dev() {
                    return Err(invalid_storage());
                }
                files.push((entry.to_owned(), item));
                Ok(())
            })?;
            parts.push((part.to_owned(), directory, files));
            Ok(())
        })?;

        if expected.is_some() {
            for (part, directory, files) in parts {
                scope.validate()?;
                directory.validate()?;
                for (name, captured) in files {
                    let current =
                        fs::symlink_metadata(directory.path.join(&name)).map_err(io_failure)?;
                    private_metadata(&current, false)?;
                    if !same(&captured, &current) {
                        return Err(invalid_storage());
                    }
                    unix::unlinkat(&directory.file, name.as_str(), AtFlags::empty())
                        .map_err(io_failure)?;
                }
                directory.sync()?;
                directory.validate()?;
                unix::unlinkat(&scope.file, part.as_str(), AtFlags::REMOVEDIR)
                    .map_err(io_failure)?;
            }
            scope.validate()?;
            if lock.is_some() {
                // Commit the child removals before dropping the owner lock.
                scope.sync()?;
                unix::unlinkat(&scope.file, "owner.lock", AtFlags::empty()).map_err(io_failure)?;
            }
            scope.sync()?;
            scope.validate()?;
            base.validate()?;
            unix::unlinkat(&base.file, name.as_str(), AtFlags::REMOVEDIR).map_err(io_failure)?;
            base.sync()?;
        }
        Ok(Some(identity))
    }

    #[derive(Default)]
    struct Occupancy {
        files: usize,
        bytes: u64,
    }

    impl Scope {
        pub(super) fn open(
            base: &Path,
            owner: SessionId,
            limits: ScratchLimits,
            protected: &ProtectedRoots,
            existing_only: bool,
        ) -> Result<Self> {
            let sources = Sources::open(base, owner, limits, protected, existing_only)?;
            let work = sources.scope.child("work", existing_only)?;
            let scope = Self { sources, work };
            scope.validate()?;
            if !existing_only {
                scope.sources.files.remove_staging()?;
                scope.work.remove_staging()?;
                scope.occupancy()?;
            }
            Ok(scope)
        }

        pub(super) fn retain(
            &mut self,
            id: ArtifactId,
            version: u32,
            name: &str,
            mut input: impl Read,
        ) -> Result<AssetRef> {
            validate_asset(version, name)?;
            self.validate()?;
            let (sources, _) = self.occupancy()?;
            let key = self.sources.asset_key(&id, version)?;
            let source_name = format!("{key}.asset");
            if let Some(mut source) = self.sources.files.read(&source_name)? {
                let asset = self.sources.read_asset(&mut source, &key)?;
                if asset.name != name {
                    return Err(conflict());
                }
                verify(&mut source, &asset, &mut io::sink())?;
                let (size, digest) =
                    transfer(&mut input, &mut io::sink(), asset.size).map_err(|error| {
                        if error.kind == ErrorKind::LimitExceeded {
                            conflict()
                        } else {
                            error
                        }
                    })?;
                if size != asset.size || digest != asset.digest {
                    return Err(conflict());
                }
                self.sources.files.sync()?;
                self.validate()?;
                return Ok(asset);
            }
            if self
                .sources
                .files
                .read(&format!("{key}.working"))?
                .is_some()
            {
                return Err(source_unavailable());
            }
            if sources.files >= self.sources.limits.max_assets {
                return Err(limit());
            }
            let allowed = (self.sources.limits.max_source_bytes - sources.bytes)
                .min(self.sources.limits.max_asset_bytes);
            let asset = self.sources.files.publish(&source_name, |file| {
                file.write_all(&[0; HEADER_BYTES]).map_err(io_failure)?;
                let (size, digest) = transfer(&mut input, file, allowed)?;
                let asset = AssetRef {
                    owner: self.sources.owner.clone(),
                    id,
                    version,
                    name: name.to_owned(),
                    size,
                    digest,
                };
                write_header(file, &asset)?;
                Ok(asset)
            })?;
            self.validate().map_err(|_| uncertain())?;
            Ok(asset)
        }

        fn discard_created(&mut self, asset: &AssetRef) -> Result<()> {
            let (key, _) = self.open_asset(asset)?;
            let working = working_name(&key, asset.name());
            if self.work.read(&working)?.is_some() {
                unix::unlinkat(&self.work.file, working.as_str(), AtFlags::empty())
                    .map_err(io_failure)?;
                self.work.sync()?;
            }
            let marker = format!("{key}.working");
            if self.sources.files.read(&marker)?.is_some() {
                unix::unlinkat(&self.sources.files.file, marker.as_str(), AtFlags::empty())
                    .map_err(io_failure)?;
            }
            let source = format!("{key}.asset");
            unix::unlinkat(&self.sources.files.file, source.as_str(), AtFlags::empty())
                .map_err(io_failure)?;
            self.sources.files.sync()?;
            self.validate()
        }

        fn input_asset_key(&self, asset: &ArtifactId) -> Result<String> {
            if !asset.as_str().starts_with("input/") {
                return Err(invalid_storage());
            }
            self.sources.asset_key(asset, 1)
        }

        pub(super) fn mark_input_asset_pending(
            &self,
            input: &ChangeId,
            asset: &ArtifactId,
        ) -> Result<()> {
            self.validate()?;
            let key = self.input_asset_key(asset)?;
            if self.sources.files.read(&format!("{key}.asset"))?.is_some() {
                // Only mark allocations whose exact source has yet to be published.
                return Ok(());
            }
            let pending = self.sources.scope.child("pending-input", false)?;
            pending.publish(&format!("{key}.intake"), |file| {
                serde_json::to_writer(
                    file,
                    &PendingInputAsset {
                        input: input.clone(),
                        asset: asset.clone(),
                    },
                )
                .map_err(|_| invalid_storage())
            })
        }

        pub(super) fn pending_input_assets(&self) -> Result<Vec<PendingInputAsset>> {
            self.validate()?;
            let Some(pending) = self.sources.scope.existing_child("pending-input")? else {
                return Ok(Vec::new());
            };
            pending.remove_staging()?;
            let mut records = Vec::new();
            pending.entries(|name| {
                let key = name
                    .strip_suffix(".intake")
                    .filter(|key| is_key(key))
                    .ok_or_else(invalid_storage)?;
                let file = pending.read(name)?.ok_or_else(invalid_storage)?;
                let record: PendingInputAsset =
                    serde_json::from_reader(file.take(4096)).map_err(|_| invalid_storage())?;
                if self.input_asset_key(&record.asset)? != key {
                    return Err(invalid_storage());
                }
                records.push(record);
                Ok(())
            })?;
            Ok(records)
        }

        pub(super) fn resolve_pending_input_asset(
            &mut self,
            record: &PendingInputAsset,
            keep: bool,
        ) -> Result<()> {
            self.validate()?;
            let key = self.input_asset_key(&record.asset)?;
            let Some(pending) = self.sources.scope.existing_child("pending-input")? else {
                return Ok(());
            };
            let name = format!("{key}.intake");
            let Some(file) = pending.read(&name)? else {
                return Ok(());
            };
            let stored: PendingInputAsset =
                serde_json::from_reader(file.take(4096)).map_err(|_| invalid_storage())?;
            if stored.asset != record.asset || stored.input != record.input {
                return Err(invalid_storage());
            }
            if !keep && let Some(mut source) = self.sources.files.read(&format!("{key}.asset"))? {
                let asset = self.sources.read_asset(&mut source, &key)?;
                self.discard_created(&asset)?;
            }
            unix::unlinkat(&pending.file, name.as_str(), AtFlags::empty()).map_err(io_failure)?;
            pending.sync()
        }

        pub(super) fn read_retained(&self, asset: &AssetRef, maximum: usize) -> Result<Vec<u8>> {
            self.sources.read_retained(asset, maximum)
        }

        pub(super) fn read_working(&self, proof: &WorkingCopyProof) -> Result<Vec<u8>> {
            if proof.size as u64 > self.sources.limits.max_asset_bytes {
                return Err(limit());
            }
            let key = self
                .sources
                .asset_key(&proof.source_id, proof.source_version)?;
            if proof.id.as_str() != format!("working/{key}") {
                return Err(working_unavailable());
            }
            let mut source = self
                .sources
                .files
                .read(&format!("{key}.asset"))?
                .ok_or_else(source_unavailable)?;
            let asset = self.sources.read_asset(&mut source, &key)?;
            if asset.id != proof.source_id
                || asset.version != proof.source_version
                || asset.digest != proof.source_digest
            {
                return Err(working_unavailable());
            }
            verify(&mut source, &asset, &mut io::sink())?;
            let marker = self
                .sources
                .files
                .read(&format!("{key}.working"))?
                .ok_or_else(working_unavailable)?;
            if marker.metadata().map_err(io_failure)?.len() != 0 {
                return Err(invalid_storage());
            }
            let name = working_name(&key, &asset.name);
            let mut work = self.work.read(&name)?.ok_or_else(working_unavailable)?;
            let mut bytes = Vec::with_capacity(proof.size);
            let (size, digest) = transfer(&mut work, &mut bytes, proof.size as u64)?;
            if size != proof.size as u64 || digest != proof.digest {
                return Err(working_unavailable());
            }
            self.work.check_file(&name, &work)?;
            self.validate()?;
            Ok(bytes)
        }

        fn open_asset(&self, asset: &AssetRef) -> Result<(String, File)> {
            self.work.validate()?;
            self.sources.open_asset(asset)
        }

        pub(super) fn materialize(&mut self, asset: &AssetRef) -> Result<WorkingCopy> {
            let (key, mut source) = self.open_asset(asset)?;
            let (_, work) = self.occupancy()?;
            let work_name = working_name(&key, &asset.name);
            let marker_name = format!("{key}.working");
            let marker = self.sources.files.read(&marker_name)?;
            let existing = self.work.read(&work_name)?;
            match (marker, existing) {
                (Some(marker), Some(_)) => {
                    if marker.metadata().map_err(io_failure)?.len() != 0 {
                        return Err(invalid_storage());
                    }
                    verify(&mut source, asset, &mut io::sink())?;
                    self.work.sync()?;
                    self.sources.files.sync()?;
                }
                (Some(_), None) => return Err(working_unavailable()),
                (None, Some(mut existing)) => {
                    // A crash can leave the copy before its first receipt.
                    // Only an exact original is safe to adopt.
                    verify(&mut source, asset, &mut io::sink())?;
                    verify(&mut existing, asset, &mut io::sink())?;
                    existing.sync_all().map_err(io_failure)?;
                    self.work.sync()?;
                    self.sources.files.publish(&marker_name, |_| Ok(()))?;
                }
                (None, None) => {
                    if work.files >= self.sources.limits.max_assets
                        || asset.size > self.sources.limits.max_work_bytes - work.bytes
                    {
                        return Err(limit());
                    }
                    self.work
                        .publish(&work_name, |file| verify(&mut source, asset, file))?;
                    self.sources.files.publish(&marker_name, |_| Ok(()))?;
                }
            }
            self.validate()?;
            self.work
                .read(&work_name)?
                .ok_or_else(working_unavailable)?;
            Ok(WorkingCopy {
                receipt: WorkingCopyReceipt {
                    asset: asset.clone(),
                    id: ArtifactId::new(format!("working/{key}"))?,
                },
                path: self.work.path.join(work_name),
            })
        }

        pub(super) fn replace_working(
            &mut self,
            receipt: &WorkingCopyReceipt,
            bytes: &[u8],
            before_publish: impl FnOnce() -> Result<()>,
        ) -> Result<()> {
            let (key, mut source) = self.open_asset(&receipt.asset)?;
            if receipt.id.as_str() != format!("working/{key}") {
                return Err(working_unavailable());
            }
            let marker = self
                .sources
                .files
                .read(&format!("{key}.working"))?
                .ok_or_else(working_unavailable)?;
            if marker.metadata().map_err(io_failure)?.len() != 0 {
                return Err(invalid_storage());
            }
            verify(&mut source, &receipt.asset, &mut io::sink())?;
            let name = working_name(&key, &receipt.asset.name);
            let current = self.work.read(&name)?.ok_or_else(working_unavailable)?;
            let (_, usage) = self.occupancy()?;
            let current_size = current.metadata().map_err(io_failure)?.len();
            let other_bytes = usage
                .bytes
                .checked_sub(current_size)
                .ok_or_else(invalid_storage)?;
            if bytes.len() as u64 > self.sources.limits.max_work_bytes - other_bytes {
                return Err(limit());
            }
            self.work.stage(
                |file| file.write_all(bytes).map_err(io_failure),
                |temp| {
                    self.validate()?;
                    self.work.check_file(&name, &current)?;
                    before_publish()?;
                    unix::renameat(&self.work.file, temp, &self.work.file, name.as_str())
                        .map_err(io_failure)
                },
            )
        }

        fn validate(&self) -> Result<()> {
            self.sources.validate()?;
            self.work.validate()
        }

        fn occupancy(&self) -> Result<(Occupancy, Occupancy)> {
            let source = self.sources.files.occupancy(self.sources.limits, true)?;
            let work = self.work.occupancy(self.sources.limits, false)?;
            Ok((source, work))
        }
    }

    impl Sources {
        pub(super) fn open(
            base: &Path,
            owner: SessionId,
            limits: ScratchLimits,
            protected: &ProtectedRoots,
            existing_only: bool,
        ) -> Result<Self> {
            if limits.max_assets == 0
                || limits.max_assets > MAX_ASSETS
                || limits.max_asset_bytes == 0
                || limits.max_asset_bytes > limits.max_source_bytes
                || limits.max_work_bytes == 0
            {
                return Err(Error::new(
                    ErrorKind::InvalidInput,
                    "scratch_limits_invalid",
                ));
            }
            validate_absolute(base)?;
            protected.check(base)?;
            check_base(base)?;
            let base = Directory::open(base)?;
            let scope = base.child(&key(&owner)?, existing_only)?;
            let lock = scope.lock(existing_only)?;
            let files = scope.child("sources", existing_only)?;
            Ok(Self {
                owner,
                limits,
                protected: protected.clone(),
                base,
                scope,
                files,
                lock,
            })
        }

        pub(super) fn read_retained(&self, asset: &AssetRef, maximum: usize) -> Result<Vec<u8>> {
            let size = usize::try_from(asset.size).map_err(|_| limit())?;
            if size > maximum || asset.size > self.limits.max_asset_bytes {
                return Err(limit());
            }
            let (_, mut source) = self.open_asset(asset)?;
            let mut bytes = Vec::with_capacity(size);
            verify(&mut source, asset, &mut bytes)?;
            self.validate()?;
            Ok(bytes)
        }

        fn open_asset(&self, asset: &AssetRef) -> Result<(String, File)> {
            validate_asset(asset.version, &asset.name)?;
            if asset.owner != self.owner {
                return Err(source_unavailable());
            }
            self.validate()?;
            let key = self.asset_key(&asset.id, asset.version)?;
            let mut source = self
                .files
                .read(&format!("{key}.asset"))?
                .ok_or_else(source_unavailable)?;
            if self.read_asset(&mut source, &key)? != *asset {
                return Err(conflict());
            }
            Ok((key, source))
        }

        fn validate(&self) -> Result<()> {
            self.protected.check(&self.base.path)?;
            check_base(&self.base.path)?;
            self.base.validate()?;
            self.scope.validate()?;
            self.files.validate()?;
            let current = self.scope.read("owner.lock")?.ok_or_else(invalid_storage)?;
            if !same(
                &current.metadata().map_err(io_failure)?,
                &self.lock.file.metadata().map_err(io_failure)?,
            ) {
                return Err(invalid_storage());
            }
            Ok(())
        }

        fn asset_key(&self, id: &ArtifactId, version: u32) -> Result<String> {
            key(&(&self.owner, id, version))
        }

        fn read_asset(&self, file: &mut File, expected_key: &str) -> Result<AssetRef> {
            let mut header = [0; HEADER_BYTES];
            file.read_exact(&mut header)
                .map_err(|_| invalid_storage())?;
            if &header[..8] != MAGIC {
                return Err(invalid_storage());
            }
            let size = u32::from_be_bytes(header[8..12].try_into().map_err(|_| invalid_storage())?)
                as usize;
            let data = header[12..].get(..size).ok_or_else(invalid_storage)?;
            let asset: AssetRef = serde_json::from_slice(data).map_err(|_| invalid_storage())?;
            if asset.owner != self.owner
                || validate_asset(asset.version, &asset.name).is_err()
                || self.asset_key(&asset.id, asset.version)? != expected_key
                || asset.size > self.limits.max_asset_bytes
                || Some(file.metadata().map_err(io_failure)?.len())
                    != (HEADER_BYTES as u64).checked_add(asset.size)
            {
                return Err(invalid_storage());
            }
            Ok(asset)
        }
    }

    impl Directory {
        fn identity(&self) -> Result<Fingerprint> {
            let metadata = self.file.metadata().map_err(io_failure)?;
            let created = metadata.created().map_err(io_failure)?;
            Fingerprint::of(&(metadata.dev(), metadata.ino(), created))
        }

        fn open(path: &Path) -> Result<Self> {
            let file = unix::open(path, directory_flags(), Mode::empty())
                .map_err(io_failure)?
                .into();
            let directory = Self {
                path: path.to_owned(),
                file,
            };
            directory.validate()?;
            Ok(directory)
        }

        fn child(&self, name: &str, existing_only: bool) -> Result<Self> {
            if !existing_only {
                match unix::mkdirat(&self.file, name, Mode::from_bits_truncate(0o700)) {
                    Ok(()) => unix::fsync(&self.file).map_err(io_failure)?,
                    Err(Errno::EXIST) => {}
                    Err(error) => return Err(io_failure(error)),
                }
            }
            let file = unix::openat(&self.file, name, directory_flags(), Mode::empty())
                .map_err(io_failure)?
                .into();
            let directory = Self {
                path: self.path.join(name),
                file,
            };
            directory.validate()?;
            Ok(directory)
        }

        fn existing_child(&self, name: &str) -> Result<Option<Self>> {
            let file = match unix::openat(&self.file, name, directory_flags(), Mode::empty()) {
                Ok(file) => File::from(file),
                Err(Errno::NOENT) => return Ok(None),
                Err(error) => return Err(io_failure(error)),
            };
            if file.metadata().map_err(io_failure)?.dev()
                != self.file.metadata().map_err(io_failure)?.dev()
            {
                return Err(invalid_storage());
            }
            let child = Self {
                path: self.path.join(name),
                file,
            };
            child.validate()?;
            Ok(Some(child))
        }

        fn validate(&self) -> Result<()> {
            let observed = fs::symlink_metadata(&self.path).map_err(io_failure)?;
            let held = self.file.metadata().map_err(io_failure)?;
            if !same(&held, &observed) {
                return Err(invalid_storage());
            }
            private_metadata(&observed, true)?;
            check_acl(&self.path)
        }

        fn lock(&self, existing_only: bool) -> Result<OwnerLock> {
            let flags = OFlags::RDWR | file_flags();
            let file: File = if existing_only {
                unix::openat(&self.file, "owner.lock", flags, Mode::empty())
                    .map_err(io_failure)?
                    .into()
            } else {
                match unix::openat(
                    &self.file,
                    "owner.lock",
                    flags | OFlags::CREATE | OFlags::EXCL,
                    Mode::from_bits_truncate(0o600),
                ) {
                    Ok(fd) => {
                        unix::fsync(&self.file).map_err(io_failure)?;
                        fd.into()
                    }
                    Err(Errno::EXIST) => {
                        unix::openat(&self.file, "owner.lock", flags, Mode::empty())
                            .map_err(io_failure)?
                            .into()
                    }
                    Err(error) => return Err(io_failure(error)),
                }
            };
            self.check_file("owner.lock", &file)?;
            file.try_lock().map_err(|error| match error {
                fs::TryLockError::WouldBlock => {
                    Error::new(ErrorKind::Conflict, "scratch_owner_in_use")
                }
                fs::TryLockError::Error(error) => io_failure(error),
            })?;
            Ok(OwnerLock { file })
        }

        fn read(&self, name: &str) -> Result<Option<File>> {
            match unix::openat(
                &self.file,
                name,
                OFlags::RDONLY | file_flags(),
                Mode::empty(),
            ) {
                Ok(fd) => {
                    let file = fd.into();
                    self.check_file(name, &file)?;
                    Ok(Some(file))
                }
                Err(Errno::NOENT) => Ok(None),
                Err(error) => Err(io_failure(error)),
            }
        }

        fn check_file(&self, name: &str, file: &File) -> Result<()> {
            let metadata = file.metadata().map_err(io_failure)?;
            private_metadata(&metadata, false)?;
            let path = self.path.join(name);
            let observed = fs::symlink_metadata(&path).map_err(io_failure)?;
            if !same(&metadata, &observed) {
                return Err(invalid_storage());
            }
            check_acl(&path)
        }

        fn publish<T>(&self, name: &str, write: impl FnOnce(&mut File) -> Result<T>) -> Result<T> {
            self.stage(write, |temp| {
                unix::linkat(&self.file, temp, &self.file, name, AtFlags::empty()).map_err(
                    |error| {
                        if error == Errno::EXIST {
                            conflict()
                        } else {
                            io_failure(error)
                        }
                    },
                )
            })
        }

        fn stage<T>(
            &self,
            write: impl FnOnce(&mut File) -> Result<T>,
            publish: impl FnOnce(&str) -> Result<()>,
        ) -> Result<T> {
            let temp = format!(".stage-{}", Uuid::new_v4());
            let mut file: File = unix::openat(
                &self.file,
                temp.as_str(),
                OFlags::RDWR | OFlags::CREATE | OFlags::EXCL | file_flags(),
                Mode::from_bits_truncate(0o600),
            )
            .map_err(io_failure)?
            .into();
            let prepared = (|| {
                self.check_file(&temp, &file)?;
                let value = write(&mut file)?;
                file.sync_all().map_err(io_failure)?;
                Ok(value)
            })();
            let published = prepared.and_then(|value| {
                publish(&temp)?;
                Ok(value)
            });
            let cleanup = unix::unlinkat(&self.file, temp.as_str(), AtFlags::empty());
            match published {
                Ok(value) => {
                    if let Err(error) = cleanup
                        && error != Errno::NOENT
                    {
                        return Err(uncertain());
                    }
                    unix::fsync(&self.file).map_err(|_| uncertain())?;
                    Ok(value)
                }
                Err(error) => {
                    cleanup.map_err(io_failure)?;
                    Err(error)
                }
            }
        }

        fn remove_staging(&self) -> Result<()> {
            let mut removed = false;
            self.entries(|name| {
                if let Some(suffix) = name.strip_prefix(".stage-") {
                    Uuid::parse_str(suffix).map_err(|_| invalid_storage())?;
                    let stat = unix::statat(&self.file, name, AtFlags::SYMLINK_NOFOLLOW)
                        .map_err(io_failure)?;
                    if stat.st_uid != uid()
                        || unix::FileType::from_raw_mode(stat.st_mode)
                            != unix::FileType::RegularFile
                        || stat.st_mode & 0o7777 != 0o600
                    {
                        return Err(invalid_storage());
                    }
                    unix::unlinkat(&self.file, name, AtFlags::empty()).map_err(io_failure)?;
                    removed = true;
                }
                Ok(())
            })?;
            if removed {
                unix::fsync(&self.file).map_err(io_failure)?;
            }
            Ok(())
        }

        fn sync(&self) -> Result<()> {
            unix::fsync(&self.file).map_err(|_| uncertain())
        }

        fn occupancy(&self, limits: ScratchLimits, sources: bool) -> Result<Occupancy> {
            let mut usage = Occupancy::default();
            let mut markers = 0;
            self.entries(|name| {
                let stat = unix::statat(&self.file, name, AtFlags::SYMLINK_NOFOLLOW)
                    .map_err(io_failure)?;
                if stat.st_uid != uid()
                    || unix::FileType::from_raw_mode(stat.st_mode) != unix::FileType::RegularFile
                    || stat.st_mode & 0o7777 != 0o600
                    || stat.st_nlink != 1
                {
                    return Err(invalid_storage());
                }
                let len = u64::try_from(stat.st_size).map_err(|_| invalid_storage())?;
                let (key, suffix) = name.split_once('.').unwrap_or((name, ""));
                if !is_key(key) {
                    return Err(invalid_storage());
                }
                let size = if sources {
                    match suffix {
                        "asset" => len
                            .checked_sub(HEADER_BYTES as u64)
                            .filter(|size| *size <= limits.max_asset_bytes)
                            .ok_or_else(invalid_storage)?,
                        "working" if len == 0 => {
                            markers += 1;
                            if markers > limits.max_assets {
                                return Err(limit());
                            }
                            return Ok(());
                        }
                        _ => return Err(invalid_storage()),
                    }
                } else {
                    if !suffix.is_empty() && !safe_extension(suffix) {
                        return Err(invalid_storage());
                    }
                    len
                };
                usage.files += 1;
                usage.bytes = usage.bytes.checked_add(size).ok_or_else(limit)?;
                let max_bytes = if sources {
                    limits.max_source_bytes
                } else {
                    limits.max_work_bytes
                };
                if usage.files > limits.max_assets || usage.bytes > max_bytes {
                    return Err(limit());
                }
                Ok(())
            })?;
            Ok(usage)
        }

        fn entries(&self, mut handle: impl FnMut(&str) -> Result<()>) -> Result<()> {
            let entries = Dir::read_from(&self.file).map_err(io_failure)?;
            for (index, entry) in entries.enumerate() {
                if index >= MAX_ASSETS * 3 + 2 {
                    return Err(limit());
                }
                let entry = entry.map_err(io_failure)?;
                let name = entry.file_name().to_str().map_err(|_| invalid_storage())?;
                if name != "." && name != ".." {
                    handle(name)?;
                }
            }
            Ok(())
        }
    }

    fn write_header(file: &mut File, asset: &AssetRef) -> Result<()> {
        let data = serde_json::to_vec(asset).map_err(|_| invalid_storage())?;
        if data.len() > HEADER_BYTES - 12 {
            return Err(invalid_storage());
        }
        file.seek(SeekFrom::Start(0)).map_err(io_failure)?;
        file.write_all(MAGIC).map_err(io_failure)?;
        file.write_all(&(data.len() as u32).to_be_bytes())
            .map_err(io_failure)?;
        file.write_all(&data).map_err(io_failure)
    }

    fn verify(read: &mut File, asset: &AssetRef, output: &mut impl Write) -> Result<()> {
        let (size, digest) = transfer(read, output, asset.size).map_err(|error| {
            if error.kind == ErrorKind::LimitExceeded {
                invalid_storage()
            } else {
                error
            }
        })?;
        if size != asset.size || digest != asset.digest {
            return Err(invalid_storage());
        }
        Ok(())
    }

    fn transfer(
        input: &mut impl Read,
        output: &mut impl Write,
        max: u64,
    ) -> Result<(u64, [u8; 32])> {
        let mut hash = Sha256::new();
        let mut total = 0;
        let mut buffer = [0; 16 * 1024];
        loop {
            let want = (max - total).saturating_add(1).min(buffer.len() as u64) as usize;
            let size = match input.read(&mut buffer[..want]) {
                Ok(size) => size,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(io_failure(error)),
            };
            if size == 0 {
                return Ok((total, hash.finalize().into()));
            }
            if size > want || size as u64 > max - total {
                return Err(limit());
            }
            output.write_all(&buffer[..size]).map_err(io_failure)?;
            hash.update(&buffer[..size]);
            total += size as u64;
        }
    }

    fn key(value: &impl Serialize) -> Result<String> {
        use std::fmt::Write as _;
        let digest = Fingerprint::of(value)?;
        let mut key = String::with_capacity(64);
        for byte in digest.bytes() {
            write!(key, "{byte:02x}").map_err(|_| invalid_storage())?;
        }
        Ok(key)
    }

    fn is_key(key: &str) -> bool {
        key.len() == 64
            && key
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    }

    fn working_name(key: &str, name: &str) -> String {
        match Path::new(name)
            .extension()
            .and_then(OsStr::to_str)
            .filter(|ext| safe_extension(ext))
        {
            Some(ext) => format!("{key}.{ext}"),
            None => key.to_owned(),
        }
    }

    fn safe_extension(ext: &str) -> bool {
        !ext.is_empty() && ext.len() <= 16 && ext.bytes().all(|byte| byte.is_ascii_alphanumeric())
    }

    fn validate_asset(version: u32, name: &str) -> Result<()> {
        if version == 0
            || name.trim().is_empty()
            || name.len() > 255
            || name == "."
            || name == ".."
            || name.contains(['/', '\\'])
            || name.chars().any(char::is_control)
        {
            return Err(Error::new(ErrorKind::InvalidInput, "scratch_asset_invalid"));
        }
        Ok(())
    }

    pub(super) fn check_base(base: &Path) -> Result<()> {
        if base.parent().is_none() || fs::canonicalize(base).map_err(io_failure)? != base {
            return Err(invalid_storage());
        }
        for path in base.ancestors() {
            let metadata = fs::symlink_metadata(path).map_err(io_failure)?;
            if path == base {
                private_metadata(&metadata, true)?;
            } else if !metadata.is_dir()
                || (metadata.uid() != uid() && metadata.uid() != 0)
                || (metadata.mode() & 0o022 != 0
                    && !(metadata.uid() == 0 && metadata.mode() & 0o1000 != 0))
            {
                return Err(invalid_storage());
            }
            check_acl(path)?;
        }
        Ok(())
    }

    fn directory_flags() -> OFlags {
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC
    }

    fn file_flags() -> OFlags {
        OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK
    }

    fn same(left: &Metadata, right: &Metadata) -> bool {
        left.dev() == right.dev() && left.ino() == right.ino()
    }

    fn uid() -> u32 {
        rustix::process::geteuid().as_raw()
    }

    fn private_metadata(metadata: &Metadata, directory: bool) -> Result<()> {
        if metadata.uid() != uid()
            || metadata.mode() & 0o7777 != if directory { 0o700 } else { 0o600 }
            || if directory {
                !metadata.is_dir()
            } else {
                !metadata.is_file() || metadata.nlink() != 1
            }
        {
            return Err(invalid_storage());
        }
        Ok(())
    }

    /// An "allow" entry in an extended access control list would grant
    /// access the mode checks cannot see. On Linux, POSIX ACL user/group
    /// permissions are bounded by the group mask, which the mode checks on
    /// private directories and files include.
    fn check_acl(path: &Path) -> Result<()> {
        grida_auth::refuse_granting_acl(path).map_err(|_| invalid_storage())
    }

    fn source_unavailable() -> Error {
        Error::new(ErrorKind::Unavailable, "scratch_source_unavailable")
    }

    fn working_unavailable() -> Error {
        Error::new(ErrorKind::Unavailable, "scratch_working_copy_unavailable")
    }

    fn invalid_storage() -> Error {
        Error::new(ErrorKind::InvalidState, "scratch_storage_invalid")
    }

    fn conflict() -> Error {
        Error::new(ErrorKind::Conflict, "scratch_identity_conflict")
    }

    fn limit() -> Error {
        Error::new(ErrorKind::LimitExceeded, "scratch_limit")
    }

    fn uncertain() -> Error {
        Error::new(ErrorKind::Uncertain, "scratch_publication_uncertain")
    }

    fn io_failure(_: impl std::fmt::Display) -> Error {
        Error::new(ErrorKind::Unavailable, "scratch_storage_unavailable")
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::os::unix::fs::PermissionsExt;

        #[test]
        fn closing_a_scope_releases_an_inherited_owner_lock() {
            let directory = tempfile::tempdir().unwrap();
            let base = directory.path().canonicalize().unwrap();
            fs::set_permissions(&base, fs::Permissions::from_mode(0o700)).unwrap();
            let owner = SessionId::new("owner").unwrap();
            let limits = ScratchLimits {
                max_assets: 4,
                max_asset_bytes: 64,
                max_source_bytes: 128,
                max_work_bytes: 128,
            };
            let protected = ProtectedRoots::new(vec![]).unwrap();
            let open = || Scope::open(&base, owner.clone(), limits, &protected, false);
            let original = open().unwrap();
            // A child between fork and exec holds this same file description.
            let inherited = original.sources.lock.file.try_clone().unwrap();
            assert_eq!(open().err().unwrap().code, "scratch_owner_in_use");
            drop(original);

            let reopened = open().unwrap();
            drop(inherited);
            assert_eq!(open().err().unwrap().code, "scratch_owner_in_use");
            drop(reopened);
            assert!(open().is_ok());
        }

        #[test]
        fn pending_input_assets_survive_reopen_and_resolve_independently() {
            let directory = tempfile::tempdir().unwrap();
            let base = directory.path().canonicalize().unwrap();
            fs::set_permissions(&base, fs::Permissions::from_mode(0o700)).unwrap();
            let owner = SessionId::new("owner").unwrap();
            let limits = ScratchLimits {
                max_assets: 4,
                max_asset_bytes: 64,
                max_source_bytes: 128,
                max_work_bytes: 128,
            };
            let protected = ProtectedRoots::new(vec![]).unwrap();
            let open = || Scope::open(&base, owner.clone(), limits, &protected, false);
            let input = ChangeId::new("input").unwrap();
            let accepted = ArtifactId::new("input/accepted").unwrap();
            let refused = ArtifactId::new("input/refused").unwrap();
            let never_published = ArtifactId::new("input/not-published").unwrap();
            let mut scope = open().unwrap();
            for id in [&accepted, &refused, &never_published] {
                scope.mark_input_asset_pending(&input, id).unwrap();
            }
            let keep = scope
                .retain(accepted.clone(), 1, "same.txt", &b"keep"[..])
                .unwrap();
            let remove = scope
                .retain(refused, 1, "same.txt", &b"remove"[..])
                .unwrap();
            scope.materialize(&remove).unwrap();
            drop(scope);

            let mut scope = open().unwrap();
            let pending = scope.pending_input_assets().unwrap();
            assert_eq!(pending.len(), 3);
            for record in pending {
                scope
                    .resolve_pending_input_asset(&record, record.asset == accepted)
                    .unwrap();
            }
            assert!(scope.pending_input_assets().unwrap().is_empty());
            assert_eq!(scope.read_retained(&keep, 64).unwrap(), b"keep");
            assert!(scope.read_retained(&remove, 64).is_err());
            assert_eq!(scope.occupancy().unwrap().1.files, 0);
        }
    }
}
