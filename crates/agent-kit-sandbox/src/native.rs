//! GRIDA-SEC-004 — native scope preparation, identity capture and launch checks.

use crate::wire::{self, Launch, PathIdentity, Task};
use crate::*;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::sync::Arc;
use tempfile::TempDir;

#[cfg(target_os = "linux")]
mod placeholder;
mod process;
mod reviewed;
mod session;

const MAX_PATHS: usize = 128;
const MAX_INPUT: usize = 1024 * 1024;
const MAX_OUTPUT: usize = 8 * 1024 * 1024;
const MAX_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const MAX_TRUSTED_BINARY: u64 = 128 * 1024 * 1024;

fn refused(kind: ErrorKind, code: &'static str) -> Error {
    Error::new(kind, code)
}

struct Bound {
    identity: PathIdentity,
    directory: bool,
    _pin: File,
}

impl Bound {
    fn new(path: &Path) -> Result<Self> {
        let path = canonical(path)?;
        let expected = fs::symlink_metadata(&path)
            .map_err(|_| refused(ErrorKind::Unavailable, "sandbox_location_unavailable"))?;
        if !expected.is_file() && !expected.is_dir() {
            return Err(refused(ErrorKind::InvalidInput, "sandbox_location_invalid"));
        }
        #[cfg(target_os = "linux")]
        let flags = libc::O_PATH | libc::O_NOFOLLOW;
        #[cfg(target_os = "macos")]
        let flags = libc::O_NONBLOCK | libc::O_NOFOLLOW;
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(flags)
            .open(&path)
            .map_err(|_| refused(ErrorKind::Unavailable, "sandbox_location_unavailable"))?;
        let metadata = file
            .metadata()
            .map_err(|_| refused(ErrorKind::Unavailable, "sandbox_location_unavailable"))?;
        if metadata.dev() != expected.dev() || metadata.ino() != expected.ino() {
            return Err(refused(ErrorKind::Conflict, "sandbox_location_changed"));
        }
        let identity = PathIdentity {
            path,
            device: metadata.dev(),
            inode: metadata.ino(),
        };
        if !identity.matches() {
            return Err(refused(ErrorKind::Conflict, "sandbox_location_changed"));
        }
        Ok(Self {
            identity,
            directory: metadata.is_dir(),
            _pin: file,
        })
    }

    fn captured(&self) -> Result<(&PathIdentity, std::time::SystemTime)> {
        let created = self
            ._pin
            .metadata()
            .and_then(|metadata| metadata.created())
            .map_err(|_| {
                refused(
                    ErrorKind::Unsupported,
                    "sandbox_capture_identity_unavailable",
                )
            })?;
        Ok((&self.identity, created))
    }

    fn includes(&self, path: &Path) -> bool {
        if self.directory {
            path.starts_with(&self.identity.path)
        } else {
            self.identity.path == path
        }
    }

    fn path(&self) -> &Path {
        &self.identity.path
    }
}

fn valid_path(path: &Path) -> bool {
    path.is_absolute()
        && path.to_str().is_some_and(|value| !value.contains('\0'))
        && !path
            .components()
            .any(|part| part == std::path::Component::ParentDir)
}

fn canonical(path: &Path) -> Result<PathBuf> {
    if !valid_path(path) {
        return Err(refused(
            ErrorKind::InvalidInput,
            "sandbox_absolute_path_required",
        ));
    }
    fs::canonicalize(path)
        .map_err(|_| refused(ErrorKind::Unavailable, "sandbox_location_unavailable"))
}

fn protected_path(path: &Path) -> Result<PathBuf> {
    if !valid_path(path) {
        return Err(refused(
            ErrorKind::InvalidInput,
            "sandbox_absolute_path_required",
        ));
    }
    match fs::canonicalize(path) {
        Ok(path) => Ok(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let parent = path.parent().ok_or_else(|| {
                refused(ErrorKind::InvalidInput, "sandbox_protected_path_invalid")
            })?;
            let name = path.file_name().ok_or_else(|| {
                refused(ErrorKind::InvalidInput, "sandbox_protected_path_invalid")
            })?;
            Ok(protected_path(parent)?.join(name))
        }
        Err(_) => Err(refused(
            ErrorKind::Unavailable,
            "sandbox_protected_path_unavailable",
        )),
    }
}

#[cfg(target_os = "macos")]
fn protected_prefix(path: &Path) -> Result<PathBuf> {
    let invalid = || refused(ErrorKind::InvalidInput, "sandbox_protected_prefix_invalid");
    if !valid_path(path) {
        return Err(invalid());
    }
    let prefix = path.file_name().ok_or_else(invalid)?;
    let parent = protected_path(path.parent().ok_or_else(invalid)?)?;
    if fs::metadata(&parent).is_ok_and(|metadata| !metadata.is_dir()) {
        return Err(invalid());
    }
    Ok(parent.join(prefix))
}

#[cfg(target_os = "macos")]
fn matches_protected_prefix(path: &Path, prefix: &Path) -> bool {
    let parent = prefix.parent().expect("validated protected prefix");
    let prefix = prefix.file_name().expect("validated protected prefix");
    path.strip_prefix(parent).is_ok_and(|relative| {
        matches!(relative.components().next(), Some(std::path::Component::Normal(name))
            if name.as_encoded_bytes().starts_with(prefix.as_encoded_bytes()))
    })
}

struct Trusted {
    executable: TrustedExecutable,
    bound: Bound,
}

impl Trusted {
    fn new(executable: TrustedExecutable) -> Result<Self> {
        let bound = Bound::new(&executable.path)?;
        let trusted = Self { executable, bound };
        trusted.check()?;
        Ok(trusted)
    }

    fn check(&self) -> Result<()> {
        check_executable(&self.bound, &self.executable, open_executable(&self.bound)?)
    }
}

fn open_executable(bound: &Bound) -> Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
        .open(bound.path())
        .map_err(|_| refused(ErrorKind::Unavailable, "sandbox_launcher_missing"))
}

fn check_executable(bound: &Bound, executable: &TrustedExecutable, file: File) -> Result<()> {
    let metadata = file
        .metadata()
        .map_err(|_| refused(ErrorKind::Unavailable, "sandbox_launcher_missing"))?;
    if !metadata.is_file()
        || metadata.len() > MAX_TRUSTED_BINARY
        || metadata.mode() & 0o6000 != 0
        || metadata.mode() & 0o111 == 0
        || metadata.mode() & 0o022 != 0
        || metadata.dev() != bound.identity.device
        || metadata.ino() != bound.identity.inode
    {
        return Err(refused(ErrorKind::Unavailable, "sandbox_launcher_identity"));
    }
    let mut digest = Sha256::new();
    let mut reader = file.take(MAX_TRUSTED_BINARY + 1);
    let mut bytes = [0; 16 * 1024];
    loop {
        let read = reader
            .read(&mut bytes)
            .map_err(|_| refused(ErrorKind::Unavailable, "sandbox_launcher_identity"))?;
        if read == 0 {
            break;
        }
        digest.update(&bytes[..read]);
    }
    let digest: [u8; 32] = digest.finalize().into();
    if digest != executable.sha256 || !bound.identity.matches() {
        return Err(refused(ErrorKind::Unavailable, "sandbox_launcher_identity"));
    }
    Ok(())
}

pub(super) struct Installation {
    helper: Arc<Trusted>,
    #[cfg(target_os = "linux")]
    bubblewrap: Option<Arc<Trusted>>,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Access {
    Read,
    Write,
    Runtime,
}

struct Location {
    bound: Bound,
    access: Access,
    #[cfg(target_os = "linux")]
    destination: PathBuf,
}

/// The executable and working directory bound by a command preparation.
struct ProcessBinding {
    executable: Bound,
    cwd: Bound,
}

struct BoundScopedRead {
    parent: Bound,
    directory: Bound,
}

impl BoundScopedRead {
    fn new(
        scope: &ScopedReadDirectory,
        protected: &[(PathBuf, DeniedAccess)],
        process: Option<&ProcessBinding>,
    ) -> Result<Self> {
        let invalid = || refused(ErrorKind::InvalidInput, "sandbox_scoped_read_invalid");
        let parent = Bound::new(&scope.parent)?;
        let directory = Bound::new(&scope.directory)?;
        let owns_private_directory = |bound: &Bound| {
            bound.directory
                && bound._pin.metadata().is_ok_and(|metadata| {
                    // The process must be confined to this session's host-owned
                    // data; it can never choose the directories itself.
                    metadata.mode() & 0o077 == 0 && metadata.uid() == current_user_id()
                })
        };
        if parent.path() != scope.parent
            || directory.path() != scope.directory
            || directory.path().parent() != Some(parent.path())
            || !owns_private_directory(&parent)
            || !owns_private_directory(&directory)
            || !protected
                .iter()
                .any(|(path, access)| path == parent.path() && *access == DeniedAccess::ReadWrite)
            || protected.iter().any(|(path, access)| match access {
                #[cfg(target_os = "macos")]
                DeniedAccess::ReadWritePrefix => {
                    matches_protected_prefix(directory.path(), path)
                        || path.starts_with(directory.path())
                }
                _ => {
                    path != parent.path()
                        && (path.starts_with(directory.path())
                            || directory.path().starts_with(path))
                }
            })
            || process.is_some_and(|process| {
                process
                    .bounds()
                    .iter()
                    .any(|bound| parent.includes(bound.path()))
            })
        {
            return Err(invalid());
        }
        Ok(Self { parent, directory })
    }
}

#[allow(unsafe_code)]
fn current_user_id() -> u32 {
    // gets the host process identity without changing credentials.
    unsafe { libc::geteuid() }
}

impl ProcessBinding {
    fn bounds(&self) -> [&Bound; 2] {
        [&self.executable, &self.cwd]
    }
}

pub(super) struct Prepared {
    helper: Arc<Trusted>,
    #[cfg(target_os = "linux")]
    bubblewrap: Option<Arc<Trusted>>,
    locations: Vec<Location>,
    temporary_parent: Bound,
    process: Option<ProcessBinding>,
    temporary: TempDir,
    launch: Launch,
    stdin: Vec<u8>,
    timeout: Duration,
    valid_until: Instant,
    max_output_bytes: usize,
    support: Support,
    grants: GrantSelection,
    revision: BindingId,
    /// Canonical protected paths carved out of the granted locations.
    protected: Vec<(PathBuf, DeniedAccess)>,
    scoped_read: Option<BoundScopedRead>,
    disk_read: bool,
    broker_socket: Option<PathBuf>,
    fx_broker: Option<std::os::unix::net::UnixStream>,
    #[cfg(target_os = "macos")]
    http_proxy_port: Option<u16>,
    listen_port: Option<std::num::NonZeroU16>,
    placeholders: process::Placeholders,
}

impl Installation {
    pub(super) fn new(installation: crate::Installation) -> Result<Self> {
        Self::construct(installation, true)
    }

    pub(super) fn new_unconfined(helper: TrustedExecutable) -> Result<Self> {
        ordinary_user()?;
        Self::construct(
            crate::Installation {
                helper,
                bubblewrap: None,
            },
            false,
        )
    }

    fn construct(installation: crate::Installation, confined: bool) -> Result<Self> {
        #[cfg(target_os = "linux")]
        {
            let release = fs::read_to_string("/proc/sys/kernel/osrelease")
                .map_err(|_| refused(ErrorKind::Unavailable, "sandbox_linux_kernel_unknown"))?;
            if release.to_ascii_lowercase().contains("microsoft") {
                return Err(refused(ErrorKind::Unsupported, "sandbox_wsl_unavailable"));
            }
            match kernel_supported(&release) {
                Some(true) => {}
                Some(false) => {
                    return Err(refused(
                        ErrorKind::Unsupported,
                        "sandbox_linux_kernel_unsupported",
                    ));
                }
                None => {
                    return Err(refused(
                        ErrorKind::Unavailable,
                        "sandbox_linux_kernel_unknown",
                    ));
                }
            }
        }
        let helper = Arc::new(Trusted::new(installation.helper)?);
        #[cfg(target_os = "macos")]
        let _ = confined;
        #[cfg(target_os = "linux")]
        let bubblewrap = if confined {
            Some(Arc::new(Trusted::new(
                installation
                    .bubblewrap
                    .ok_or_else(|| refused(ErrorKind::Unavailable, "sandbox_bubblewrap_missing"))?,
            )?))
        } else {
            None
        };
        Ok(Self {
            helper,
            #[cfg(target_os = "linux")]
            bubblewrap,
        })
    }

    pub(super) async fn probe(&self, scope: &ExecutionScope) -> Result<Support> {
        let prepared = self.capture(scope, None, false)?;
        Self::probe_prepared(prepared).await
    }

    async fn probe_prepared(prepared: Prepared) -> Result<Support> {
        // A command's capture fingerprint needs the same identities. Report a
        // filesystem that cannot provide them before any command is admitted.
        for location in &prepared.locations {
            if location.bound.path() != prepared.temporary.path() {
                location.bound.captured()?;
            }
        }
        if let Some(scoped) = &prepared.scoped_read {
            scoped.parent.captured()?;
            scoped.directory.captured()?;
        }
        let support = prepared.support;
        // The probe runs no payload, so a launcher that did not start is a
        // definite probe failure.
        let running =
            prepared
                .spawn(CancellationToken::new())
                .map_err(|error| match error.kind {
                    ErrorKind::Uncertain => refused(ErrorKind::Unavailable, "sandbox_probe_failed"),
                    _ => error,
                })?;
        let evidence = running.finish().await?;
        if evidence.completion != Completion::Exited(0)
            || evidence.stopped.is_some()
            || !evidence.temporary_removed
        {
            return Err(refused(ErrorKind::Unavailable, "sandbox_probe_failed"));
        }
        Ok(support)
    }

    pub(super) fn prepare(&self, spec: ProcessSpec, scope: &ExecutionScope) -> Result<Prepared> {
        self.capture(scope, Some(spec), false)
    }

    pub(super) async fn probe_unconfined(&self, scope: &UnconfinedScope) -> Result<Support> {
        let prepared = self.capture(&unconfined_scope(scope), None, true)?;
        Self::probe_prepared(prepared).await
    }

    pub(super) fn prepare_unconfined(
        &self,
        spec: ProcessSpec,
        scope: &UnconfinedScope,
    ) -> Result<Prepared> {
        self.capture(&unconfined_scope(scope), Some(spec), true)
    }

    fn capture(
        &self,
        scope: &ExecutionScope,
        spec: Option<ProcessSpec>,
        unconfined: bool,
    ) -> Result<Prepared> {
        if scope.listen_port.is_some() && (unconfined || cfg!(not(target_os = "macos"))) {
            return Err(refused(
                ErrorKind::Unsupported,
                "sandbox_tcp_listener_unavailable",
            ));
        }
        let support = if unconfined {
            ordinary_user()?;
            if scope.termination == Termination::AllDescendants {
                return Err(refused(
                    ErrorKind::Unsupported,
                    "sandbox_descendant_guarantee_unavailable",
                ));
            }
            Support {
                backend: Backend::Unconfined,
                termination: Termination::ProcessGroup,
            }
        } else {
            #[cfg(target_os = "linux")]
            if self.bubblewrap.is_none() {
                return Err(refused(
                    ErrorKind::Unavailable,
                    "sandbox_bubblewrap_missing",
                ));
            }
            support(scope.termination)?
        };
        if scope.valid_until <= Instant::now() {
            return Err(refused(ErrorKind::InvalidState, "sandbox_scope_expired"));
        }
        if scope.grants.grants.is_empty() {
            return Err(refused(ErrorKind::InvalidInput, "sandbox_scope_ungranted"));
        }
        if scope.read.len()
            + scope.write.len()
            + scope.runtime.len()
            + scope.protected.len()
            + usize::from(scope.scoped_read.is_some())
            > MAX_PATHS
        {
            return Err(refused(ErrorKind::LimitExceeded, "sandbox_scope_limit"));
        }
        let mut locations = Vec::new();
        for (access, paths) in [
            (Access::Read, &scope.read),
            (Access::Runtime, &scope.runtime),
            (Access::Write, &scope.write),
        ] {
            for path in paths {
                locations.push(Location::new(path, access)?);
            }
        }
        let temporary_parent = Bound::new(&scope.temporary_parent)?;
        let temporary_metadata = temporary_parent
            ._pin
            .metadata()
            .map_err(|_| refused(ErrorKind::Unavailable, "sandbox_temporary_unavailable"))?;
        if !temporary_parent.directory
            || temporary_metadata.mode() & 0o077 != 0
            || locations
                .iter()
                .any(|location| overlaps(&location.bound, temporary_parent.path()))
        {
            return Err(refused(
                ErrorKind::InvalidInput,
                "sandbox_temporary_parent_not_private",
            ));
        }
        let temporary = tempfile::tempdir_in(temporary_parent.path())
            .map_err(|_| refused(ErrorKind::Unavailable, "sandbox_temporary_unavailable"))?;
        locations.push(Location::new(temporary.path(), Access::Write)?);
        let (task, process, stdin, timeout, max_output_bytes) = if let Some(mut spec) = spec {
            if spec.stdin.len() > MAX_INPUT
                || spec.max_output_bytes == 0
                || spec.max_output_bytes > MAX_OUTPUT
                || spec.timeout.is_zero()
                || spec.timeout > MAX_TIMEOUT
            {
                return Err(refused(ErrorKind::LimitExceeded, "sandbox_process_limit"));
            }
            validate_environment(&spec.environment)?;
            if spec
                .arguments
                .iter()
                .any(|argument| argument.contains('\0'))
            {
                return Err(refused(ErrorKind::InvalidInput, "sandbox_argument_invalid"));
            }
            let executable = Bound::new(&spec.executable)?;
            let cwd = Bound::new(&spec.cwd)?;
            if executable.directory
                || !cwd.directory
                || (!scope.disk_read
                    && !locations
                        .iter()
                        .any(|location| location.bound.includes(executable.path())))
                || (!unconfined
                    && !locations
                        .iter()
                        .any(|location| location.bound.includes(cwd.path())))
            {
                return Err(refused(
                    ErrorKind::InvalidInput,
                    "sandbox_process_scope_invalid",
                ));
            }
            let temporary_path = temporary.path().to_string_lossy();
            for key in ["TMPDIR", "TMP", "TEMP"] {
                spec.environment
                    .insert(key.into(), temporary_path.to_string());
            }
            let task = Task::Command {
                executable: executable.path().to_owned(),
                arguments: spec.arguments,
                cwd: cwd.path().to_owned(),
                environment: spec.environment,
                mode: wire::Mode::Finite,
            };
            (
                task,
                Some(ProcessBinding { executable, cwd }),
                spec.stdin,
                spec.timeout,
                spec.max_output_bytes,
            )
        } else {
            (Task::Probe, None, vec![], Duration::from_secs(5), 4096)
        };
        // Under disk read the host's own root is visible read-only, so a
        // runtime path that is a link, such as `/lib`, already resolves to
        // its bound target. A second mount there could only land on the link.
        #[cfg(target_os = "linux")]
        if scope.disk_read {
            for location in &mut locations {
                location.destination = location.bound.path().to_owned();
            }
        }
        let protected = if unconfined {
            vec![]
        } else {
            self.check_locations(&locations, scope)?
        };
        let scoped_read = scope
            .scoped_read
            .as_ref()
            .map(|scope| BoundScopedRead::new(scope, &protected, process.as_ref()))
            .transpose()?;
        let mut roots = Vec::new();
        for location in &locations {
            roots.push(location.bound.identity.clone());
            #[cfg(target_os = "linux")]
            if location.destination != location.bound.path() {
                roots.push(PathIdentity {
                    path: location.destination.clone(),
                    ..location.bound.identity.clone()
                });
            }
        }
        if let Some(process) = &process {
            roots.extend(process.bounds().map(|bound| bound.identity.clone()));
        }
        if let Some(scoped) = &scoped_read {
            // The sandbox exposes the same pinned child on both platforms.
            // Linux masks the parent with tmpfs, so its original identity is
            // checked on the host at spawn instead of by the confined helper.
            roots.push(scoped.directory.identity.clone());
        }
        let launch = Launch {
            enforcement: if unconfined {
                wire::Enforcement::Unconfined
            } else {
                wire::Enforcement::Confined
            },
            roots,
            private_temp: temporary.path().to_owned(),
            task,
            #[cfg(target_os = "linux")]
            broker_password: None,
            #[cfg(target_os = "linux")]
            http_proxy_password: None,
            #[cfg(target_os = "linux")]
            host_namespaces: wire::namespaces()
                .map_err(|_| refused(ErrorKind::Unavailable, "sandbox_namespace_unavailable"))?,
        };
        let mut prepared = Prepared {
            helper: Arc::clone(&self.helper),
            #[cfg(target_os = "linux")]
            bubblewrap: self.bubblewrap.clone(),
            locations,
            temporary_parent,
            process,
            temporary,
            launch,
            stdin,
            timeout,
            max_output_bytes,
            support,
            valid_until: scope.valid_until,
            grants: scope.grants.clone(),
            revision: scope.revision.clone(),
            protected,
            scoped_read,
            disk_read: scope.disk_read,
            broker_socket: None,
            fx_broker: None,
            #[cfg(target_os = "macos")]
            http_proxy_port: None,
            listen_port: scope.listen_port,
            placeholders: process::Placeholders::default(),
        };
        prepared.measure_setup_frame()?;
        Ok(prepared)
    }

    fn check_locations(
        &self,
        locations: &[Location],
        scope: &ExecutionScope,
    ) -> Result<Vec<(PathBuf, DeniedAccess)>> {
        let mut launchers = vec![self.helper.bound.path()];
        #[cfg(target_os = "macos")]
        launchers.push(Path::new("/usr/bin/sandbox-exec"));
        #[cfg(target_os = "linux")]
        if let Some(bubblewrap) = &self.bubblewrap {
            launchers.push(bubblewrap.bound.path());
        }
        if locations.iter().any(|location| {
            location.access == Access::Write
                && launchers
                    .iter()
                    .any(|launcher| location.bound.includes(launcher))
        }) {
            return Err(refused(
                ErrorKind::InvalidInput,
                "sandbox_launcher_is_writable",
            ));
        }
        let mut carved = Vec::new();
        for protected in &scope.protected {
            if protected.access == DeniedAccess::ReadWritePrefix {
                #[cfg(target_os = "linux")]
                return Err(refused(
                    ErrorKind::Unsupported,
                    "sandbox_protected_prefix_unsupported",
                ));
                #[cfg(target_os = "macos")]
                {
                    // Bind the directory and preserve the basename as a literal
                    // prefix, even if an entry with that exact name exists.
                    let canonical = protected_prefix(&protected.path)?;
                    if locations
                        .iter()
                        .map(|location| location.bound.path())
                        .chain(launchers.iter().copied())
                        .any(|path| {
                            matches_protected_prefix(path, &canonical)
                                || matches_protected_prefix(path, &protected.path)
                        })
                    {
                        return Err(refused(ErrorKind::Unsupported, "sandbox_protected_overlap"));
                    }
                    if canonical != protected.path {
                        carved.push((protected.path.clone(), protected.access));
                    }
                    carved.push((canonical, protected.access));
                    continue;
                }
            }
            let path = protected_path(&protected.path)?;
            // A protected path inside a granted location is carved out of it.
            // A granted location at or inside a protected path conflicts only
            // when the location grants what the path denies: any access to an
            // unreadable path, or writing an unwritable one. A read or runtime
            // location inside an unwritable path, such as a reviewed program
            // that is also run, grants nothing the denial forbids.
            let denied = locations.iter().any(|location| {
                (protected.access == DeniedAccess::ReadWrite || location.access == Access::Write)
                    && [path.as_path(), protected.path.as_path()]
                        .into_iter()
                        .any(|protected| location.bound.path().starts_with(protected))
            });
            if denied
                || (protected.access == DeniedAccess::ReadWrite
                    && launchers.iter().any(|launcher| launcher.starts_with(&path)))
            {
                return Err(refused(ErrorKind::Unsupported, "sandbox_protected_overlap"));
            }
            carved.push((path, protected.access));
        }
        Ok(carved)
    }
}

/// A private conversion shares command validation without pretending that
/// unconfined authority carries enforceable path grants or protected paths.
fn unconfined_scope(scope: &UnconfinedScope) -> ExecutionScope {
    ExecutionScope {
        grants: scope.grants.clone(),
        revision: scope.revision.clone(),
        valid_until: scope.valid_until,
        read: vec![],
        write: vec![],
        runtime: vec![],
        protected: vec![],
        scoped_read: None,
        temporary_parent: scope.temporary_parent.clone(),
        termination: scope.termination,
        disk_read: true,
        listen_port: None,
    }
}

#[allow(unsafe_code)]
fn ordinary_user() -> Result<()> {
    if unsafe {
        libc::geteuid() == 0
            || libc::geteuid() != libc::getuid()
            || libc::getegid() != libc::getgid()
    } {
        Err(refused(
            ErrorKind::Unsupported,
            "sandbox_ordinary_user_required",
        ))
    } else {
        Ok(())
    }
}

fn overlaps(location: &Bound, path: &Path) -> bool {
    location.includes(path) || location.path().starts_with(path)
}

impl Location {
    fn new(path: &Path, access: Access) -> Result<Self> {
        let bound = Bound::new(path)?;
        if bound.path() == Path::new("/") {
            return Err(refused(
                ErrorKind::Unsupported,
                "sandbox_root_grant_unavailable",
            ));
        }
        #[cfg(target_os = "linux")]
        let destination = if access == Access::Runtime {
            path.to_owned()
        } else {
            bound.path().to_owned()
        };
        #[cfg(target_os = "linux")]
        for reserved in ["/proc", "/dev"] {
            if overlaps(&bound, Path::new(reserved)) || destination.starts_with(reserved) {
                return Err(refused(ErrorKind::Unsupported, "sandbox_reserved_location"));
            }
        }
        Ok(Self {
            bound,
            access,
            #[cfg(target_os = "linux")]
            destination,
        })
    }
}

fn validate_environment(environment: &BTreeMap<String, String>) -> Result<()> {
    if environment
        .iter()
        .any(|(key, value)| key.is_empty() || key.contains(['=', '\0']) || value.contains('\0'))
    {
        return Err(refused(
            ErrorKind::InvalidInput,
            "sandbox_environment_invalid",
        ));
    }
    Ok(())
}

/// Linux 5.11 added `close_range(CLOSE_RANGE_CLOEXEC)`, which the launch
/// uses to keep host descriptors out of the sandbox.
#[cfg(any(test, target_os = "linux"))]
fn kernel_supported(release: &str) -> Option<bool> {
    let mut parts = release.trim().split(['.', '-']);
    let major: u32 = parts.next()?.parse().ok()?;
    let minor: u32 = parts
        .next()?
        .chars()
        .take_while(char::is_ascii_digit)
        .collect::<String>()
        .parse()
        .ok()?;
    Some((major, minor) >= (5, 11))
}

fn support(termination: Termination) -> Result<Support> {
    #[cfg(target_os = "macos")]
    {
        if termination == Termination::AllDescendants {
            return Err(refused(
                ErrorKind::Unsupported,
                "sandbox_descendant_guarantee_unavailable",
            ));
        }
        Ok(Support {
            backend: Backend::Seatbelt,
            termination,
        })
    }
    #[cfg(target_os = "linux")]
    {
        if !cfg!(any(target_arch = "x86_64", target_arch = "aarch64")) {
            return Err(crate::unavailable());
        }
        let _ = termination;
        Ok(Support {
            backend: Backend::Bubblewrap,
            termination: Termination::AllDescendants,
        })
    }
}

pub(super) use process::Running;
pub(super) use session::Session;

impl Prepared {
    pub(super) fn attach_fx_broker(
        &mut self,
        socket: std::os::unix::net::UnixStream,
    ) -> Result<()> {
        use std::os::fd::AsRawFd;
        if self.fx_broker.is_some() || socket.as_raw_fd() < 3 || socket.peer_addr().is_err() {
            return Err(refused(
                ErrorKind::InvalidInput,
                "sandbox_fx_broker_invalid",
            ));
        }
        self.fx_broker = Some(socket);
        Ok(())
    }

    pub(super) fn verify_executable(&self, executable: &TrustedExecutable) -> Result<()> {
        let changed = || refused(ErrorKind::Conflict, "reviewed_executable_changed");
        let bound = &self
            .process
            .as_ref()
            .ok_or_else(|| refused(ErrorKind::InvalidState, "sandbox_capture_process_required"))?
            .executable;
        if bound.path() != executable.path {
            return Err(changed());
        }
        let file = open_executable(bound).map_err(|_| changed())?;
        reviewed::require_system_installation(bound.path(), &file)?;
        check_executable(bound, executable, file).map_err(|_| changed())
    }

    fn resolved_command_paths(&self) -> Result<(&Path, &Path)> {
        let process = self
            .process
            .as_ref()
            .ok_or_else(|| refused(ErrorKind::InvalidState, "sandbox_capture_process_required"))?;
        Ok((process.executable.path(), process.cwd.path()))
    }

    pub(super) fn filesystem_grants(&self) -> Result<FilesystemGrants> {
        if self.support.backend == Backend::Unconfined {
            return Err(refused(
                ErrorKind::Unsupported,
                "sandbox_unconfined_filesystem",
            ));
        }
        let (executable, cwd) = self.resolved_command_paths()?;
        let mut grants = FilesystemGrants {
            disk_read: self.disk_read,
            read_roots: Vec::new(),
            write_roots: Vec::new(),
            runtime_roots: Vec::new(),
            resolved_executable: executable.to_owned(),
            resolved_cwd: cwd.to_owned(),
        };
        for location in &self.locations {
            let bound = location.bound.path();
            if bound == self.temporary.path() {
                continue;
            }
            let paths = match location.access {
                Access::Read => &mut grants.read_roots,
                Access::Write => &mut grants.write_roots,
                Access::Runtime => &mut grants.runtime_roots,
            };
            paths.push(bound.to_owned());
            #[cfg(target_os = "linux")]
            if bound != location.destination {
                paths.push(location.destination.clone());
            }
        }
        if let Some(scoped) = &self.scoped_read {
            grants.read_roots.push(scoped.directory.path().to_owned());
        }
        for paths in [
            &mut grants.read_roots,
            &mut grants.write_roots,
            &mut grants.runtime_roots,
        ] {
            paths.sort();
            paths.dedup();
        }
        Ok(grants)
    }

    pub(super) fn capture_fingerprint(&self) -> Result<Fingerprint> {
        let Task::Command {
            executable,
            arguments,
            cwd,
            environment,
            ..
        } = &self.launch.task
        else {
            return Err(refused(
                ErrorKind::InvalidState,
                "sandbox_capture_process_required",
            ));
        };
        let environment: BTreeMap<_, _> = environment
            .iter()
            .filter(|(name, _)| !matches!(name.as_str(), "TMPDIR" | "TMP" | "TEMP"))
            .collect();
        let semantic_input =
            Fingerprint::of(&(executable, arguments, cwd, environment, &self.stdin))?;
        let roots = self
            .locations
            .iter()
            .filter(|location| location.bound.path() != self.temporary.path())
            .map(|location| {
                let access = match location.access {
                    Access::Read => "read",
                    Access::Write => "write",
                    Access::Runtime => "runtime",
                };
                #[cfg(target_os = "linux")]
                let destination = location.destination.as_path();
                #[cfg(target_os = "macos")]
                let destination = location.bound.path();
                Ok((access, destination, location.bound.captured()?))
            })
            .collect::<Result<Vec<_>>>()?;
        let process = self
            .process
            .as_ref()
            .ok_or_else(|| refused(ErrorKind::InvalidState, "sandbox_capture_process_required"))?
            .bounds()
            .map(Bound::captured)
            .into_iter()
            .collect::<Result<Vec<_>>>()?;
        let termination = match self.support.termination {
            Termination::ProcessGroup => "process_group",
            Termination::AllDescendants => "all_descendants",
        };
        let launchers = vec![self.helper.executable.sha256];
        #[cfg(target_os = "linux")]
        let launchers = {
            let mut launchers = launchers;
            if self.support.backend == Backend::Bubblewrap
                && let Some(bubblewrap) = &self.bubblewrap
            {
                launchers.push(bubblewrap.executable.sha256);
            }
            launchers
        };
        let posture = match self.support.backend {
            Backend::Seatbelt => "seatbelt",
            Backend::Bubblewrap => "bubblewrap",
            Backend::Unconfined => "unconfined",
        };
        let capture = Fingerprint::of(&(
            semantic_input,
            posture,
            self.disk_read,
            &self
                .protected
                .iter()
                .map(|(path, access)| {
                    (
                        path,
                        match access {
                            DeniedAccess::ReadWrite => "read_write",
                            DeniedAccess::Write => "write",
                            DeniedAccess::ReadWritePrefix => "read_write_prefix",
                        },
                    )
                })
                .collect::<Vec<_>>(),
            roots,
            process,
            termination,
            launchers,
            &self.grants,
            &self.revision,
        ))?;
        let capture = if let Some(scoped) = &self.scoped_read {
            Fingerprint::of(&(
                capture,
                "scoped-read-directory",
                scoped.parent.captured()?,
                scoped.directory.captured()?,
            ))?
        } else {
            capture
        };
        match self.listen_port {
            Some(port) => Fingerprint::of(&(capture, "tcp-service-v1", port)),
            None => Ok(capture),
        }
    }

    pub(super) fn validate_working_root(&self, root: &File) -> Result<()> {
        if self.support.backend == Backend::Unconfined {
            return self.validate_working_directory(root);
        }
        let Task::Command { cwd, .. } = &self.launch.task else {
            return Err(refused(
                ErrorKind::InvalidState,
                "sandbox_capture_process_required",
            ));
        };
        let metadata = root
            .metadata()
            .map_err(|_| refused(ErrorKind::Unavailable, "sandbox_working_root_unavailable"))?;
        if metadata.is_dir()
            && self.locations.iter().any(|location| {
                location.access != Access::Runtime
                    && location.bound.path() != self.temporary.path()
                    && location.bound.identity.device == metadata.dev()
                    && location.bound.identity.inode == metadata.ino()
                    && location.bound.includes(cwd)
            })
        {
            Ok(())
        } else {
            Err(refused(ErrorKind::Conflict, "sandbox_working_root_changed"))
        }
    }

    pub(super) fn validate_working_directory(&self, directory: &File) -> Result<()> {
        let process = self
            .process
            .as_ref()
            .ok_or_else(|| refused(ErrorKind::InvalidState, "sandbox_capture_process_required"))?;
        let metadata = directory
            .metadata()
            .map_err(|_| refused(ErrorKind::Unavailable, "sandbox_working_root_unavailable"))?;
        if metadata.is_dir()
            && process.cwd.identity.device == metadata.dev()
            && process.cwd.identity.inode == metadata.ino()
        {
            Ok(())
        } else {
            Err(refused(ErrorKind::Conflict, "sandbox_working_root_changed"))
        }
    }

    // Only the trusted host can add this broker after its admission barrier.
    // Retain every filesystem denial and grant connect only to its exact vnode path.
    pub(super) fn spawn_with_proxy(
        mut self,
        socket: &Path,
        expected_socket: &Path,
        password: &str,
        cancellation: CancellationToken,
    ) -> Result<Running> {
        use std::os::unix::fs::FileTypeExt;
        let invalid = || refused(ErrorKind::Unavailable, "sandbox_network_broker_unavailable");
        let target = socket.canonicalize().map_err(|_| invalid())?;
        if self.support.backend == Backend::Unconfined
            || self.listen_port.is_some()
            || target != expected_socket
            || !self
                .protected
                .iter()
                .any(|(p, access)| *access == DeniedAccess::ReadWrite && target.starts_with(p))
            || !fs::symlink_metadata(&target).is_ok_and(|m| m.file_type().is_socket())
            || !socket.to_str().is_some_and(|s| {
                s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"/_-.".contains(&b))
            })
            || password.len() != 32
            || !password.bytes().all(|v| v.is_ascii_hexdigit())
        {
            return Err(invalid());
        }
        #[cfg(target_os = "macos")]
        {
            let Task::Command { environment, .. } = &mut self.launch.task else {
                return Err(invalid());
            };
            let url = format!("socks5h://grida:{password}@localhost{}", socket.display());
            environment.retain(|key, _| !key.to_ascii_lowercase().ends_with("_proxy"));
            for key in [
                "all_proxy",
                "ALL_PROXY",
                "http_proxy",
                "HTTPS_PROXY",
                "https_proxy",
            ] {
                environment.insert(key.into(), url.clone());
            }
        }
        #[cfg(target_os = "linux")]
        {
            self.launch.broker_password = Some(password.to_owned());
        }
        self.broker_socket = Some(target);
        self.measure_setup_frame()?;
        self.spawn(cancellation)
    }

    pub(super) fn spawn(self, cancellation: CancellationToken) -> Result<Running> {
        self.validate_spawn(&cancellation)?;
        process::spawn(self, cancellation, process::Supervision::Finite(None))
    }

    pub(super) fn with_http_proxy(mut self, proxy: &HttpProxy) -> Result<Self> {
        let invalid = || refused(ErrorKind::Unavailable, "sandbox_network_broker_unavailable");
        if self.support.backend == Backend::Unconfined || self.listen_port.is_some() {
            return Err(invalid());
        }
        let password = match proxy {
            #[cfg(target_os = "macos")]
            HttpProxy::Loopback { password, .. } => password,
            #[cfg(target_os = "linux")]
            HttpProxy::Unix { password, .. } => password,
        };
        if password.len() != 32 || !password.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(invalid());
        }
        match proxy {
            #[cfg(target_os = "macos")]
            HttpProxy::Loopback { port, .. } => {
                let Task::Command { environment, .. } = &mut self.launch.task else {
                    return Err(invalid());
                };
                if *port == 0 {
                    return Err(invalid());
                }
                crate::proxy_environment::configure(environment, *port, password);
                self.http_proxy_port = Some(*port);
            }
            #[cfg(target_os = "linux")]
            HttpProxy::Unix { socket, .. } => {
                use std::os::unix::fs::FileTypeExt;
                let target = socket.canonicalize().map_err(|_| invalid())?;
                if !matches!(self.launch.task, Task::Command { .. })
                    || &target != socket
                    || !self.protected.iter().any(|(path, access)| {
                        *access == DeniedAccess::ReadWrite && target.starts_with(path)
                    })
                    || !fs::symlink_metadata(&target).is_ok_and(|m| m.file_type().is_socket())
                {
                    return Err(invalid());
                }
                self.launch.http_proxy_password = Some(password.clone());
                self.broker_socket = Some(target);
            }
        }
        self.measure_setup_frame()?;
        Ok(self)
    }

    pub(super) fn spawn_with_input(
        mut self,
        input: Vec<u8>,
        cancellation: CancellationToken,
    ) -> Result<Running> {
        if input.len() > MAX_INPUT {
            return Err(refused(ErrorKind::LimitExceeded, "sandbox_process_limit"));
        }
        if self.support.backend == Backend::Unconfined
            || self.process.is_none()
            || self.disk_read
            || self.broker_socket.is_some()
            || self.fx_broker.is_some()
            || !self.stdin.is_empty()
            || self.locations.iter().any(|location| {
                location.access == Access::Write && location.bound.path() != self.temporary.path()
            })
        {
            return Err(refused(
                ErrorKind::InvalidInput,
                "sandbox_scoped_input_requires_read_only_pipes",
            ));
        }
        self.stdin = input;
        self.spawn(cancellation)
    }

    pub(super) fn spawn_session(
        mut self,
        options: SessionOptions,
        cancellation: CancellationToken,
    ) -> Result<session::Session> {
        if !(session::MIN_RETAINED..=session::MAX_RETAINED).contains(&options.retained_output_bytes)
        {
            return Err(refused(ErrorKind::LimitExceeded, "sandbox_session_limit"));
        }
        if !self.stdin.is_empty() {
            return Err(refused(
                ErrorKind::InvalidInput,
                "sandbox_fixed_stdin_present",
            ));
        }
        let Task::Command { mode, .. } = &mut self.launch.task else {
            return Err(refused(
                ErrorKind::InvalidState,
                "sandbox_capture_process_required",
            ));
        };
        *mode = if options.terminal {
            wire::Mode::Terminal
        } else {
            wire::Mode::Pipe
        };
        self.validate_spawn(&cancellation)?;
        session::spawn(self, options, cancellation)
    }

    pub(super) fn spawn_streaming(
        self,
        executable: &TrustedExecutable,
        cancellation: CancellationToken,
    ) -> Result<(Running, tokio::io::DuplexStream)> {
        if !self.stdin.is_empty() {
            return Err(refused(
                ErrorKind::InvalidInput,
                "sandbox_fixed_stdin_present",
            ));
        }
        self.validate_spawn(&cancellation)?;
        self.verify_executable(executable)?;
        let (client, supervisor) = tokio::io::duplex(16 * 1024);
        let running = process::spawn(
            self,
            cancellation,
            process::Supervision::Finite(Some(supervisor)),
        )?;
        Ok((running, client))
    }

    fn validate_spawn(&self, cancellation: &CancellationToken) -> Result<()> {
        if self.valid_until <= Instant::now() || cancellation.is_cancelled() {
            return Err(refused(ErrorKind::InvalidState, "sandbox_admission_closed"));
        }
        self.helper.check()?;
        if self.support.backend == Backend::Unconfined {
            ordinary_user()?;
        }
        #[cfg(target_os = "linux")]
        if self.support.backend == Backend::Bubblewrap {
            self.bubblewrap
                .as_ref()
                .ok_or_else(|| refused(ErrorKind::Unavailable, "sandbox_bubblewrap_missing"))?
                .check()?;
        }
        if self
            .locations
            .iter()
            .map(|location| &location.bound)
            .chain([&self.temporary_parent])
            .chain(self.process.iter().flat_map(ProcessBinding::bounds))
            .chain(
                self.scoped_read
                    .iter()
                    .flat_map(|scoped| [&scoped.parent, &scoped.directory]),
            )
            .any(|bound| !bound.identity.matches())
        {
            return Err(refused(ErrorKind::Conflict, "sandbox_location_changed"));
        }
        Ok(())
    }

    /// Refuse a setup frame the helper would reject, before admission. On
    /// Linux the frame later also carries the identity of each placeholder
    /// for a missing protected path, so those are counted at their largest.
    fn measure_setup_frame(&mut self) -> Result<()> {
        let roots = self.launch.roots.len();
        // A session launch names the longest mode.
        let mode = match &mut self.launch.task {
            Task::Command { mode, .. } => Some(std::mem::replace(mode, wire::Mode::Terminal)),
            Task::Probe => None,
        };
        #[cfg(target_os = "linux")]
        {
            let missing = self.placeholder_candidates()?;
            self.launch
                .roots
                .extend(missing.into_iter().map(|(path, _)| PathIdentity {
                    path,
                    device: u64::MAX,
                    inode: u64::MAX,
                }));
        }
        let frame = serde_json::to_vec(&self.launch).map(|frame| frame.len());
        self.launch.roots.truncate(roots);
        if let (Task::Command { mode, .. }, Some(original)) = (&mut self.launch.task, mode) {
            *mode = original;
        }
        let frame =
            frame.map_err(|_| refused(ErrorKind::InvalidInput, "sandbox_setup_encoding"))?;
        if frame > wire::MAX_FRAME_BYTES {
            return Err(refused(ErrorKind::LimitExceeded, "sandbox_setup_limit"));
        }
        Ok(())
    }
}

/// How bubblewrap carves protected paths out of the location mounts.
#[cfg(target_os = "linux")]
impl Prepared {
    /// The deepest location mount covering `path`, and whether it is writable.
    /// Mounts are applied outermost first, so the deepest one decides.
    fn covering_mount(&self, path: &Path) -> Option<bool> {
        let mut deepest: Option<(usize, bool)> = None;
        for location in &self.locations {
            for destination in [location.bound.path(), location.destination.as_path()] {
                let covers = if location.bound.directory {
                    path.starts_with(destination)
                } else {
                    path == destination
                };
                if !covers {
                    continue;
                }
                let depth = destination.components().count();
                let write = location.access == Access::Write;
                deepest = match deepest {
                    Some((current, writable)) if current > depth => Some((current, writable)),
                    Some((current, writable)) if current == depth => {
                        Some((current, writable || write))
                    }
                    _ => Some((depth, write)),
                };
            }
        }
        deepest.map(|(_, write)| write)
    }

    /// Protected paths that need a mount of their own, outermost first. One
    /// path protected twice keeps the stronger denial. A path inside an
    /// unreadable protected path, or an unwritable path inside an unwritable
    /// one, is already covered. A `Write` denial matters only where a
    /// writable mount would expose it, and a `ReadWrite` denial only where
    /// the path is visible at all.
    fn carve_outs(&self) -> Vec<(&Path, DeniedAccess)> {
        let mut merged = BTreeMap::new();
        for (path, access) in &self.protected {
            let entry = merged.entry(path.as_path()).or_insert(*access);
            if *access == DeniedAccess::ReadWrite {
                *entry = DeniedAccess::ReadWrite;
            }
        }
        merged
            .iter()
            .filter(|&(path, access)| {
                !merged.iter().any(|(other, other_access)| {
                    other != path
                        && path.starts_with(other)
                        && (*other_access == DeniedAccess::ReadWrite
                            || *access == DeniedAccess::Write)
                })
            })
            .filter(|&(path, access)| match access {
                DeniedAccess::Write => self.covering_mount(path) == Some(true),
                DeniedAccess::ReadWrite => {
                    self.disk_read
                        || self.covering_mount(path).is_some()
                        || self
                            .scoped_read
                            .as_ref()
                            .is_some_and(|scope| scope.parent.path() == *path)
                }
                DeniedAccess::ReadWritePrefix => {
                    unreachable!("bubblewrap capture rejects prefixes")
                }
            })
            .map(|(path, access)| (*path, *access))
            .collect()
    }

    /// Carved paths that a writable mount would let the payload create. A
    /// missing one gets a read-only placeholder for the launch. One whose
    /// parent is also missing cannot be held that way and refuses the scope.
    fn placeholder_candidates(&self) -> Result<Vec<(PathBuf, DeniedAccess)>> {
        let carved = self.carve_outs();
        let mut candidates = Vec::new();
        for (path, access) in &carved {
            let nested = self
                .protected
                .iter()
                .any(|(other, _)| other.as_path() != *path && path.starts_with(other));
            if nested || self.covering_mount(path) != Some(true) {
                continue;
            }
            if fs::symlink_metadata(path).is_err()
                && !path
                    .parent()
                    .is_some_and(|parent| fs::symlink_metadata(parent).is_ok_and(|m| m.is_dir()))
            {
                return Err(refused(ErrorKind::Unsupported, "sandbox_protected_overlap"));
            }
            candidates.push((path.to_path_buf(), *access));
        }
        Ok(candidates)
    }
}

#[cfg(test)]
mod tests {
    use super::kernel_supported;

    #[test]
    fn linux_requires_descriptor_range_closing() {
        assert_eq!(kernel_supported("6.12.54-linuxkit\n"), Some(true));
        assert_eq!(kernel_supported("5.11.0"), Some(true));
        assert_eq!(kernel_supported("5.15.0-91-generic"), Some(true));
        assert_eq!(kernel_supported("5.10.0-28-amd64"), Some(false));
        assert_eq!(kernel_supported("4.19.0"), Some(false));
        assert_eq!(kernel_supported("6.1+rpt"), Some(true));
        assert_eq!(kernel_supported("unknown"), None);
    }
}
