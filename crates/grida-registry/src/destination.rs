//! GRIDA-SEC-004 / GRIDA-SEC-013 — bind staging and publication to the chosen parent.
use super::Error::{self, DestinationExists, DestinationUnavailable as Unavailable};
use same_file::Handle;
use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// A host that already approved a directory can bind that decision to the
/// installation. Passing a plain path captures its parent at installation time.
pub struct Destination<'a> {
    path: &'a Path,
    parent: Option<(u64, u64)>,
}

impl<'a> Destination<'a> {
    /// Require a canonical absolute path and the previously selected parent.
    pub fn in_parent(path: &'a Path, device: u64, inode: u64) -> Self {
        Self {
            path,
            parent: Some((device, inode)),
        }
    }
}

impl<'a, P: AsRef<Path> + ?Sized> From<&'a P> for Destination<'a> {
    fn from(path: &'a P) -> Self {
        Self {
            path: path.as_ref(),
            parent: None,
        }
    }
}

fn identity(handle: &Handle) -> Result<(u64, u64), Error> {
    #[cfg(unix)]
    {
        Ok((handle.dev(), handle.ino()))
    }
    #[cfg(windows)]
    {
        let info = winapi_util::file::information(handle.as_file()).map_err(|_| Unavailable)?;
        Ok((info.volume_serial_number(), info.file_index()))
    }
    #[cfg(not(any(unix, windows)))]
    Err(Unavailable)
}

fn canonical(path: &Path) -> Result<Handle, Error> {
    if !path
        .symlink_metadata()
        .is_ok_and(|metadata| metadata.is_dir())
        || path.canonicalize().map_err(|_| Unavailable)? != path
    {
        return Err(Unavailable);
    }
    Handle::from_path(path).map_err(|_| Unavailable)
}

pub(super) struct Staging {
    pub target: PathBuf,
    parent: Handle,
    directory: Handle,
    temp: tempfile::TempDir,
}

impl Staging {
    pub fn create(destination: Destination<'_>) -> Result<Self, Error> {
        let name = destination.path.file_name().ok_or(Unavailable)?;
        let requested = destination
            .path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let path = requested.canonicalize().map_err(|_| Unavailable)?;
        let parent = canonical(&path)?;
        if let Some(expected) = destination.parent {
            // Node normally returns a drive path, Rust a verbatim path.
            #[cfg(windows)]
            let (requested, resolved) = (dunce::simplified(requested), dunce::simplified(&path));
            #[cfg(not(windows))]
            let resolved = path.as_path();
            if requested.as_os_str() != resolved.as_os_str() || identity(&parent)? != expected {
                return Err(Unavailable);
            }
        }
        if path.to_str().is_none() {
            return Err(Unavailable);
        }
        let target = path.join(name);
        match target.symlink_metadata() {
            Ok(_) => return Err(DestinationExists),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Err(Unavailable),
        }

        let mut builder = tempfile::Builder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(0o700));
        }
        let temp = builder
            .prefix(".grida-registry-")
            .tempdir_in(&path)
            .map_err(|_| Unavailable)?;
        let directory = canonical(temp.path())?;
        let stage = Self {
            target,
            parent,
            directory,
            temp,
        };
        stage.check()?;
        Ok(stage)
    }

    fn check(&self) -> Result<(), Error> {
        if canonical(self.target.parent().ok_or(Unavailable)?)? != self.parent
            || canonical(self.temp.path())? != self.directory
        {
            return Err(Unavailable);
        }
        Ok(())
    }

    pub fn download_file(&self) -> Result<fs::File, Error> {
        self.check()?;
        tempfile::tempfile_in(self.temp.path()).map_err(|_| Unavailable)
    }

    pub fn create_project(&self) -> Result<PathBuf, Error> {
        self.check()?;
        let project = self.temp.path().join("project");
        super::create_private_dir(&project).map_err(|_| Unavailable)?;
        Ok(project)
    }

    pub fn publish(&self) -> Result<(), Error> {
        self.check()?;
        // Never fall back to a replacing rename or a recursive copy.
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let result = {
            use rustix::fs::{RenameFlags, renameat_with};
            renameat_with(
                self.directory.as_file(),
                "project",
                self.parent.as_file(),
                self.target.file_name().ok_or(Unavailable)?,
                RenameFlags::NOREPLACE,
            )
            .map_err(io::Error::from)
        };
        #[cfg(windows)]
        let result = tempfile::TempPath::try_from_path(self.temp.path().join("project"))
            .and_then(|path| path.persist_noclobber(&self.target).map_err(|e| e.error));
        #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
        let result = Err::<(), _>(io::Error::from(io::ErrorKind::Unsupported));

        result.map_err(|error| {
            if error.kind() == io::ErrorKind::AlreadyExists
                || self.target.symlink_metadata().is_ok()
            {
                DestinationExists
            } else {
                Unavailable
            }
        })
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        if self.check().is_ok() {
            return;
        }
        // Never recursively delete a replacement at the old staging path.
        self.temp.disable_cleanup(true);
        #[cfg(unix)]
        if let Some(name) = self.temp.path().file_name() {
            // A parent moved during the download still owns the empty staging
            // directory. Remove only that same entry, relative to its handle.
            use rustix::fs::{AtFlags, fstat, statat, unlinkat};
            let parent = self.parent.as_file();
            if let Ok(stat) = statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)
                && let Ok(held) = fstat(self.directory.as_file())
                && stat.st_dev == held.st_dev
                && stat.st_ino == held.st_ino
            {
                let _ = unlinkat(parent, name, AtFlags::REMOVEDIR);
            }
        }
    }
}
