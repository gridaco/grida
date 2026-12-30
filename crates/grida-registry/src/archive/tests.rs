// GRIDA-SEC-013 — reject unsafe ZIPs before publication.
use super::*;
use std::{fs, io::Cursor};
use tempfile::{tempdir, tempfile};
use zip::{ZipWriter, write::SimpleFileOptions};

const FILE: &str = "document.txt";

fn fixture(names: &[&str]) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    for &name in names {
        let options = SimpleFileOptions::default().unix_permissions(0o755);
        if name.ends_with('/') {
            zip.add_directory(name, options).unwrap();
        } else {
            let method = if name.ends_with(".txt") {
                CompressionMethod::Deflated
            } else {
                CompressionMethod::Stored
            };
            zip.start_file(name, options.compression_method(method))
                .unwrap();
            zip.write_all(b"fixture contents").unwrap();
        }
    }
    zip.finish().unwrap().into_inner()
}

fn download(bytes: &[u8]) -> File {
    let mut file = tempfile().unwrap();
    file.write_all(bytes).unwrap();
    file
}

fn rejected(bytes: &[u8]) {
    let parent = tempdir().unwrap();
    let root = parent.path().join("staging");
    fs::create_dir(&root).unwrap();
    let result = extract(download(bytes), &root, &CancellationToken::new());
    assert_eq!(result, Err(Error::Invalid));
    assert!(root.read_dir().unwrap().next().is_none());
    assert_eq!(parent.path().read_dir().unwrap().count(), 1);
}

#[test]
fn keeps_arbitrary_nested_paths_without_restoring_execute_bits() {
    let root = tempdir().unwrap();
    let zip = fixture(&[
        "data/one.bin",
        "data/",
        "data/notes.txt",
        "data/subfolder/LICENSE",
        "script.sh",
    ]);
    extract(download(&zip), root.path(), &CancellationToken::new()).unwrap();
    for file in [
        "data/one.bin",
        "data/notes.txt",
        "data/subfolder/LICENSE",
        "script.sh",
    ] {
        let path = root.path().join(file);
        assert_eq!(fs::read(&path).unwrap(), b"fixture contents");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(path.metadata().unwrap().permissions().mode() & 0o111, 0);
        }
    }
}

#[test]
fn rejects_nonportable_or_escaping_names_before_creating_anything() {
    for name in [
        "../escaped",
        "dir/../escaped",
        "./local",
        "/etc/absolute",
        "a//b",
        "file:stream",
        "C:/drive",
        r"dir\file",
        r"\\host\share",
        "NUL.txt",
        "con .txt",
        "aux",
        "dir/LpT¹",
        "com1",
        "dir/trailing.",
        "trailing ",
        "a\0b",
        "a\nb",
        &"x".repeat(256),
        &"a/".repeat(33),
    ] {
        rejected(&fixture(&[FILE, name]));
    }
}

#[test]
fn rejects_duplicate_and_colliding_paths_even_on_case_sensitive_disks() {
    for (a, b) in [
        ("a", "a/b"),
        ("a/b", "a"),
        ("a/", "a"),
        ("Sub/x", "sub/y"),
        ("Data/One", "Data/one"),
        ("café", "cafe\u{301}"),
        ("ß", "ss"),
    ] {
        rejected(&fixture(&[FILE, a, b]));
    }
    // The writer refuses literal duplicates. Give both headers the same name.
    let mut zip = fixture(&[FILE, "once", "twic"]);
    for _ in 0..2 {
        let pos = offset(&zip, b"twic");
        zip[pos..pos + 4].copy_from_slice(b"once");
    }
    rejected(&zip);
}

fn offset(zip: &[u8], needle: &[u8]) -> usize {
    zip.windows(needle.len()).position(|s| s == needle).unwrap()
}

#[test]
fn rejects_links_devices_encryption_and_header_mismatches() {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    zip.add_symlink(FILE, "../outside", SimpleFileOptions::default())
        .unwrap();
    rejected(&zip.finish().unwrap().into_inner());

    let zip = fixture(&[FILE]);
    let central = offset(&zip, b"PK\x01\x02");
    for attributes in [0o010644u32 << 16, 0o060644 << 16, 0x400] {
        let mut bad = zip.clone();
        bad[central + 38..central + 42].copy_from_slice(&attributes.to_le_bytes());
        rejected(&bad);
    }
    let mut encrypted = zip.clone();
    encrypted[6] |= 1;
    encrypted[central + 8] |= 1;
    rejected(&encrypted);
    let mut mismatched = zip;
    mismatched[30] ^= 1;
    rejected(&mismatched);
    rejected(b"corrupt zip");
}

#[test]
fn rejects_overlaps_and_limits_both_advertised_and_actual_output() {
    let mut zip = fixture(&[FILE, "more"]);
    let central = offset(&zip, b"PK\x01\x02");
    // Extending the first entry by one byte aliases the next local header.
    zip[18] += 1;
    zip[central + 20] += 1;
    rejected(&zip);

    for n in [MAX_FILE_BYTES + 1, 1, 99] {
        let mut zip = fixture(&[FILE]);
        let central = offset(&zip, b"PK\x01\x02");
        let size = (n as u32).to_le_bytes();
        zip[22..26].copy_from_slice(&size);
        zip[central + 24..central + 28].copy_from_slice(&size);
        let root = tempdir().unwrap();
        assert_eq!(
            extract(download(&zip), root.path(), &CancellationToken::new()),
            Err(Error::Invalid)
        );
    }
    let mut zip = fixture(&[FILE, "license"]);
    let start = offset(&zip, b"fixture contents");
    zip[start] ^= 1;
    let root = tempdir().unwrap();
    assert_eq!(
        extract(download(&zip), root.path(), &CancellationToken::new()),
        Err(Error::Invalid)
    );
}

#[test]
fn counts_implicit_directories_and_total_declared_bytes() {
    let mut paths = Paths::default();
    for n in 0..MAX_ENTRIES / 2 {
        paths.insert(&format!("sub{n}/file"), false).unwrap();
    }
    assert_eq!(paths.insert(FILE, false), Err(Error::Invalid));

    let mut zip = fixture(&[FILE, "a.txt", "b.txt", "c.txt", "d.txt"]);
    for (signature, field) in [(b"PK\x03\x04", 22), (b"PK\x01\x02", 24)] {
        let mut pos = 0;
        for _ in 0..5 {
            pos += offset(&zip[pos..], signature);
            zip[pos + field..pos + field + 4]
                .copy_from_slice(&(MAX_FILE_BYTES as u32).to_le_bytes());
            pos += 4;
        }
    }
    rejected(&zip);
}

#[test]
fn refuses_existing_files_and_stops_on_cancellation() {
    let root = tempdir().unwrap();
    let zip = fixture(&[FILE]);
    let cancel = CancellationToken::new();
    fs::write(root.path().join(FILE), "original").unwrap();
    assert_eq!(
        extract(download(&zip), root.path(), &cancel),
        Err(Error::Write)
    );
    assert_eq!(fs::read(root.path().join(FILE)).unwrap(), b"original");
    cancel.cancel();
    assert_eq!(
        extract(download(&zip), root.path(), &cancel),
        Err(Error::Cancelled)
    );
}
