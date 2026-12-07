//! Exercise the native console, including ConPTY on Windows.
#[path = "../../codiff-core/tests/support/mod.rs"]
mod support;

use std::io::{Read, Write};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use support::Repo;

#[test]
fn opens_a_local_diff_and_quits_from_the_keyboard() {
    let repo = Repo::new();
    repo.write("console-review.txt", "before\n");
    repo.commit_all("Original");
    repo.write("console-review.txt", "after\n");
    let home = tempfile::tempdir().unwrap();
    std::fs::write(home.path().join("codiff.jsonc"), r#"{"settings":{"theme":"dark"}}"#).unwrap();
    let pair = native_pty_system()
        .openpty(PtySize { rows: 30, cols: 100, pixel_width: 0, pixel_height: 0 })
        .unwrap();
    let mut command = CommandBuilder::new(env!("CARGO_BIN_EXE_codiff"));
    command.arg("--here");
    command.cwd(repo.path());
    command.env("CODIFF_CONFIG_DIR", home.path());
    let mut child = pair.slave.spawn_command(command).unwrap();
    drop(pair.slave);
    let mut writer = pair.master.take_writer().unwrap();
    let mut reader = pair.master.try_clone_reader().unwrap();
    let (send, recv) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = [0; 4096];
        while let Ok(n) = reader.read(&mut buffer) {
            if n == 0 || send.send(buffer[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut output = Vec::new();
    while let Ok(bytes) = recv.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        output.extend(bytes);
        if String::from_utf8_lossy(&output).contains("console-review.txt") {
            writer.write_all(b"q").unwrap();
            writer.flush().unwrap();
            while Instant::now() < deadline {
                if let Some(status) = child.try_wait().unwrap() {
                    assert!(status.success(), "{status}");
                    return;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            break;
        }
    }
    let _ = child.kill();
    panic!("Console failed to render or quit: {}", String::from_utf8_lossy(&output));
}
