//! GRIDA-SEC-013 — extract a verified ZIP only into the installer's private staging tree.
use icu_normalizer::ComposingNormalizer;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    io::{BufReader, Read, Seek, Write},
    path::Path,
};
use tokio_util::sync::CancellationToken;
use zip::{
    CompressionMethod, HasZipMetadata,
    read::{ArchiveOffset, Config, ZipFileEntry},
    unstable::read::ZipIterable,
};

#[cfg(test)]
mod tests;

const MAX_ENTRIES: usize = 10_000;
const MAX_DIRECTORY_BYTES: u64 = 16 * 1024 * 1024;
const MAX_FILE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 1024 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Error {
    Invalid,
    Write,
    Cancelled,
}

impl From<zip::result::ZipError> for Error {
    fn from(_: zip::result::ZipError) -> Self {
        Self::Invalid
    }
}

fn check(cancel: &CancellationToken) -> Result<(), Error> {
    if cancel.is_cancelled() {
        Err(Error::Cancelled)
    } else {
        Ok(())
    }
}

// Apply the same portable rules on every host, including Windows device names,
// alternate data streams, and names the filesystem may silently trim.
pub(super) fn valid_component(part: &str) -> bool {
    if part.is_empty()
        || part.len() > 255
        || part.ends_with([' ', '.'])
        || part.contains(['\\', ':', '<', '>', '"', '|', '?', '*'])
        || part.chars().any(char::is_control)
    {
        return false;
    }
    let stem = part
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    !matches!(
        stem.as_str(),
        "CON" | "AUX" | "NUL" | "PRN" | "CONIN$" | "CONOUT$"
    ) && !stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|n| n.chars().count() == 1 && "0123456789¹²³".contains(n))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    File,
    Directory,
    ImplicitDirectory,
}

// Retain the original spelling alongside the collision key. A parent may be
// explicit after being implied by a child, but it cannot change spelling or type.
#[derive(Default)]
struct Paths(BTreeMap<String, (String, Kind)>);

impl Paths {
    fn insert(&mut self, name: &str, directory: bool) -> Result<(), Error> {
        if name.len() > 1024 {
            return Err(Error::Invalid);
        }
        let path = name.strip_suffix('/').unwrap_or(name);
        let mut prefix = String::new();
        for (depth, part) in path.split('/').enumerate() {
            if depth >= 32 || !valid_component(part) {
                return Err(Error::Invalid);
            }
            if depth != 0 {
                prefix.push('/');
            }
            prefix.push_str(part);
            let kind = if prefix != path {
                Kind::ImplicitDirectory
            } else if directory {
                Kind::Directory
            } else {
                Kind::File
            };
            let key = ComposingNormalizer::new_nfc()
                .normalize(&prefix)
                .to_lowercase()
                .to_uppercase();
            if let Some((spelling, previous)) = self.0.get_mut(&key) {
                if spelling != &prefix
                    || *previous == Kind::File
                    || kind == Kind::File
                    || (*previous == Kind::Directory && kind == Kind::Directory)
                {
                    return Err(Error::Invalid);
                }
                if kind == Kind::Directory {
                    *previous = kind;
                }
            } else {
                if self.0.len() >= MAX_ENTRIES {
                    return Err(Error::Invalid);
                }
                self.0.insert(key, (prefix.clone(), kind));
            }
        }
        Ok(())
    }
}

fn validate(entry: &ZipFileEntry<'_>, remaining: &mut u64) -> Result<(), Error> {
    let attrs = entry.external_attributes();
    let unix_type = (attrs >> 16) & 0o170000;
    let expected = if entry.is_dir() { 0o040000 } else { 0o100000 };
    // Never restore modes, owners or special attributes. Reject link and special
    // file types even if the producer labels their originating OS incorrectly.
    const WINDOWS_SPECIAL: u32 = 0x400 | 0x40 | 0x08; // reparse point, device, volume label
    // Only UTF-8, a data descriptor and the two Deflate option bits are allowed.
    const ALLOWED_FLAGS: u16 = 0x800 | 0x08 | 0x06;
    if (unix_type != 0 && unix_type != expected)
        || attrs & WINDOWS_SPECIAL != 0
        || (!entry.is_dir() && attrs & 0x10 != 0)
        || (entry.is_dir() && entry.size() != 0)
        || entry.flags().as_u16() & !ALLOWED_FLAGS != 0
        || !matches!(
            entry.compression(),
            CompressionMethod::Stored | CompressionMethod::Deflated
        )
        || (entry.compression() == CompressionMethod::Stored
            && entry.compressed_size() != entry.size())
        || entry.size() > MAX_FILE_BYTES
    {
        return Err(Error::Invalid);
    }
    *remaining = remaining.checked_sub(entry.size()).ok_or(Error::Invalid)?;
    Ok(())
}

pub(super) fn extract(file: File, root: &Path, cancel: &CancellationToken) -> Result<(), Error> {
    check(cancel)?;
    let length = file.metadata().map_err(|_| Error::Invalid)?.len();
    let mut reader = BufReader::new(file);
    // The iterator reads the footer before allocating an index and preserves
    // duplicate names, so both the raw count and directory bytes can be capped.
    let mut archive = ZipIterable::try_new(
        &mut reader,
        Config {
            archive_offset: ArchiveOffset::Known(0),
        },
    )?
    .enforce_header_consistency(true);
    let files = archive.files()?;
    let start = files
        .reader_mut()
        .stream_position()
        .map_err(|_| Error::Invalid)?;
    if files.len() > MAX_ENTRIES
        || length
            .checked_sub(start)
            .is_none_or(|n| n > MAX_DIRECTORY_BYTES)
    {
        return Err(Error::Invalid);
    }
    let mut paths = Paths::default();
    let mut entries = Vec::with_capacity(files.len());
    let mut ranges = Vec::with_capacity(files.len());
    let mut remaining = MAX_TOTAL_BYTES;
    while let Some(entry) = files.next() {
        check(cancel)?;
        let entry = entry?;
        validate(&entry, &mut remaining)?;
        let name = entry.name()?;
        if name.as_bytes() != entry.name_raw() {
            return Err(Error::Invalid);
        }
        paths.insert(&name, entry.is_dir())?;
        let end = entry
            .get_metadata()
            .data_start(files.reader_mut())?
            .checked_add(entry.compressed_size())
            .ok_or(Error::Invalid)?;
        if end > start {
            return Err(Error::Invalid);
        }
        ranges.push((entry.header_start(), end));
        entries.push(entry);
    }
    ranges.sort_unstable();
    if ranges.windows(2).any(|pair| pair[0].1 > pair[1].0) {
        return Err(Error::Invalid);
    }
    // Prefix ordering creates parents first. Exclusive creation also rejects
    // any additional aliases imposed by the destination filesystem.
    if !root.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return Err(Error::Write);
    }
    for (name, kind) in paths.0.values() {
        if *kind != Kind::File {
            check(cancel)?;
            super::create_private_dir(&root.join(name)).map_err(|_| Error::Write)?;
        }
    }
    let mut buf = [0u8; 64 * 1024];
    for entry in entries {
        check(cancel)?;
        let mut input = entry.with_reader(&mut reader, Default::default())?;
        if input.is_dir() {
            if input.read(&mut buf).map_err(|_| Error::Invalid)? != 0 {
                return Err(Error::Invalid);
            }
            continue;
        }
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options
            .mode(0o600)
            .custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
        let mut output = options
            .open(root.join(input.name()?.as_ref()))
            .map_err(|_| Error::Write)?;
        // Require exactly the preflighted size, including a final read for CRC.
        let mut left = input.size();
        loop {
            check(cancel)?;
            let n = input.read(&mut buf).map_err(|_| Error::Invalid)?;
            if n == 0 {
                break;
            }
            left = left.checked_sub(n as u64).ok_or(Error::Invalid)?;
            output.write_all(&buf[..n]).map_err(|_| Error::Write)?;
        }
        if left != 0 {
            return Err(Error::Invalid);
        }
    }
    check(cancel)
}
