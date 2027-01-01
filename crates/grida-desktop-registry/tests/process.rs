// GRIDA-SEC-004 — exercise the packaged helper protocol without network access.
use serde_json::json;
mod support;
use std::{
    io::Write,
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use support::install_request;

const HELPER: &str = env!("CARGO_BIN_EXE_grida-desktop-registry");

#[test]
fn reports_the_packaged_binary_version_without_opening_stdin() {
    let output = Command::new(HELPER).arg("--version").output().unwrap();
    assert!(output.status.success());
    assert_eq!(
        output.stdout,
        concat!("grida-desktop-registry ", env!("CARGO_PKG_VERSION"), "\n").as_bytes()
    );
}

fn exchange(frame: &str, error: &str) {
    let mut child = Command::new(HELPER)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(frame.as_bytes())
        .unwrap();
    // wait_with_output closes stdin, so first require the process to exit
    // with the parent end still open, as it is for a live Desktop window.
    let deadline = Instant::now() + Duration::from_secs(5);
    while child.try_wait().unwrap().is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("helper waited for stdin to close");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
    assert_eq!(
        output.stdout,
        format!("{}\n", json!({"error":error})).as_bytes()
    );
}

#[test]
fn emits_one_response_and_exits_with_stdin_open() {
    let occupied = tempfile::tempdir().unwrap();
    let request = install_request(&occupied.path().canonicalize().unwrap(), &"a".repeat(64));
    exchange(&request, "destination_exists");
    exchange("{\"action\":\"other\"}\n", "invalid");
    exchange(&format!("{request}x"), "cancelled");
}

#[test]
fn mismatched_parent_identity_and_aliases_fail_before_network_access() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let target = root.join("new");
    let frame = install_request(&target, &"a".repeat(64));
    for field in ["device", "inode"] {
        let mut request: serde_json::Value = serde_json::from_str(&frame).unwrap();
        let actual = request["parent"][field]
            .as_str()
            .unwrap()
            .parse::<u64>()
            .unwrap();
        request["parent"][field] = json!((actual ^ 1).to_string());
        exchange(&format!("{request}\n"), "unavailable");
    }
    #[cfg(unix)]
    {
        let alias = root.join("alias");
        std::os::unix::fs::symlink(&root, &alias).unwrap();
        exchange(
            &install_request(&alias.join("new"), &"a".repeat(64)),
            "unavailable",
        );
    }
    assert!(!target.exists());
}
