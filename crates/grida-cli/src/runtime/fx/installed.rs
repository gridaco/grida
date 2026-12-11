// GRIDA-SEC-013 — only a verified installed FX executable receives a hosted request.
use super::{FxHost, Result};
use crate::{
    error::Error,
    host::{Environment, Host},
};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, DirBuilder, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

const LOCATOR: &str = "GRIDA_CLI_HOSTED_FX";

// FX 0.15.0 npm platform artifacts, not the SDK tarball hashes. Verify the
// exact released bytes before using an executable supplied by the launcher.
fn engine_digest() -> Option<(usize, &'static str)> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some((
            29_671_264,
            "4b4f64e12b2b7b7e21ce9e3eaf157666b5f77fbb2bd13f6bb1a2728b5dc20927",
        )),
        ("macos", "x86_64") => Some((
            31_297_056,
            "77ec98bfdf198e9bb9faefc3cac15ec143564340faf44bc770a2925781a4ca88",
        )),
        ("linux", "aarch64") if cfg!(target_env = "gnu") => Some((
            29_948_752,
            "66baf77ddd97cbdd1c81a1e2806a62a3e20ba1ecf5ccfa835de89eb6dcffd429",
        )),
        ("linux", "x86_64") if cfg!(target_env = "gnu") => Some((
            33_471_112,
            "d7c85eef5b918b845f46768f400193792c52b4a6ae22281035a5f217e573434b",
        )),
        _ => None,
    }
}

pub(super) struct Installed {
    pub host: FxHost,
    // Hold the verified executable and socket directory through recovery.
    _working: TempDir,
}

pub(super) async fn open(
    env: &Environment,
    token: &CancellationToken,
) -> Result<Option<Installed>> {
    let Some(located) = env.get(LOCATOR).map(PathBuf::from) else {
        return Ok(None);
    };
    let Some((bytes, hash)) = engine_digest() else {
        return Ok(None);
    };
    if !located.is_absolute() {
        return Ok(None);
    }
    let Ok(profile) = Host::open(env) else {
        return Ok(None);
    };
    let opened = tokio::task::spawn_blocking(move || stage(&located, &profile.home, bytes, hash));
    tokio::select! {
        _ = token.cancelled() => Err(Error::cancelled()),
        result = opened => Ok(result.ok().flatten()),
    }
}

fn stage(located: &Path, home: &Path, bytes: usize, hash: &str) -> Option<Installed> {
    let working = tempfile::Builder::new()
        .prefix("gfx-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()
        .ok()?;
    let socket_directory = working.path().canonicalize().ok()?;
    owned_directory(&socket_directory, 0o077)?;
    let executable = socket_directory.join("grida-fx");
    verified_copy(located, &executable, bytes, hash)?;

    let authority = uuid::Uuid::new_v4().simple().to_string();
    let cli_state = home.join("cli");
    let state = cli_state.join("hosted-fx");
    let directory = state.join(&authority);
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(home)
        .ok()?;
    owned_directory(home, 0o022)?;
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&cli_state)
        .ok()?;
    owned_directory(&cli_state, 0o022)?;
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&state)
        .ok()?;
    owned_directory(&state, 0o077)?;
    DirBuilder::new().mode(0o700).create(&directory).ok()?;
    owned_directory(&directory, 0o077)?;

    Some(Installed {
        host: FxHost {
            executable,
            directory,
            socket_directory,
            authority,
            #[cfg(test)]
            offline: false,
        },
        _working: working,
    })
}

fn verified_copy(located: &Path, executable: &Path, bytes: usize, digest: &str) -> Option<()> {
    let source = OpenOptions::new()
        .read(true)
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32)
        .open(located)
        .ok()?;
    let metadata = source.metadata().ok()?;
    if !metadata.is_file() || metadata.len() != bytes as u64 {
        return None;
    }
    let mut source = source.take(bytes as u64 + 1);
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(executable)
        .ok()?;
    let mut sha = Sha256::new();
    let mut length = 0;
    let mut buffer = [0_u8; 16 * 1024];
    loop {
        let count = source.read(&mut buffer).ok()?;
        if count == 0 {
            break;
        }
        length += count;
        let data = &buffer[..count];
        sha.update(data);
        output.write_all(data).ok()?;
    }
    if length != bytes || format!("{:x}", sha.finalize()) != digest {
        return None;
    }
    drop(output);
    fs::set_permissions(executable, fs::Permissions::from_mode(0o500)).ok()
}

fn owned_directory(path: &Path, forbidden_mode: u32) -> Option<()> {
    let metadata = path.symlink_metadata().ok()?;
    (metadata.is_dir()
        && metadata.uid() == rustix::process::getuid().as_raw()
        && metadata.mode() & forbidden_mode == 0
        && path.canonicalize().ok()?.as_path() == path)
        .then_some(())
}
