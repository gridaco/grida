// GRIDA-SEC-004 — capture the same private parent fields as Desktop Main.
use serde_json::json;
use std::path::Path;

pub fn install_request(destination: &Path, sha256: &str) -> String {
    let parent = destination
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    #[cfg(unix)]
    let (device, inode) = {
        use std::os::unix::fs::MetadataExt;
        let stat = parent.metadata().unwrap();
        (stat.dev(), stat.ino())
    };
    #[cfg(windows)]
    let (device, inode) = {
        let handle = winapi_util::Handle::from_path_any(parent).unwrap();
        let info = winapi_util::file::information(&handle).unwrap();
        (info.volume_serial_number(), info.file_index())
    };
    let request = json!({
        "action": "install", "id": "example", "sha256": sha256, "destination": destination,
        "parent": {"device": device.to_string(), "inode": inode.to_string()}
    });
    format!("{request}\n")
}
