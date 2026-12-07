//! Exercise the native console, including ConPTY on Windows.
#[path = "../../codiff-core/tests/support/mod.rs"]
mod support;

use std::io::{Read, Write};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use support::Repo;

fn review() -> Repo {
    let repo = Repo::new();
    repo.write("console-review.txt", "before\n");
    repo.commit_all("Original");
    repo.write("console-review.txt", "after\n");
    repo
}

#[test]
fn opens_a_local_diff_and_quits_from_the_keyboard() {
    let repo = review();
    let home = tempfile::tempdir().unwrap();
    std::fs::write(home.path().join("codiff.jsonc"), r#"{"settings":{"theme":"dark"}}"#).unwrap();
    open(&repo, home.path(), &["--here"], None);
}

#[test]
fn choosing_app_changes_future_launches_and_never_interrupts_the_requested_review() {
    let repo = review();
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("codiff.jsonc");
    std::fs::write(&path, r#"{"settings":{"theme":"dark"}}"#).unwrap();
    open(&repo, home.path(), &["--tui", "--here"], Some(b"a\r"));
    let config: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(config["settings"]["interface"], "app");
    open(&repo, home.path(), &["--tui", "--here"], None);
}

fn open(repo: &Repo, home: &std::path::Path, args: &[&str], answer: Option<&[u8]>) {
    let pair = native_pty_system()
        .openpty(PtySize { rows: 30, cols: 100, pixel_width: 0, pixel_height: 0 })
        .unwrap();
    let mut command = CommandBuilder::new(env!("CARGO_BIN_EXE_codiff"));
    command.args(args);
    command.env("CODIFF_APP_PATH", "unused-desktop-for-this-review");
    command.cwd(repo.path());
    command.env("CODIFF_CONFIG_DIR", home);
    let writer = Arc::new(Mutex::new(pair.master.take_writer().unwrap()));
    let response = Arc::clone(&writer);
    let mut reader = pair.master.try_clone_reader().unwrap();
    let (send, recv) = mpsc::channel();
    std::thread::spawn(move || {
        // ConPTY inherits the terminal cursor and can wait for its position
        // during spawn. Service that request even if it spans two pipe reads.
        let mut cursor_request = 0;
        let mut buffer = [0; 4096];
        while let Ok(n) = reader.read(&mut buffer) {
            if n == 0 {
                break;
            }
            for &byte in &buffer[..n] {
                if byte == b"\x1b[6n"[cursor_request] {
                    cursor_request += 1;
                    if cursor_request == 4 {
                        let mut input = response.lock().unwrap();
                        input.write_all(b"\x1b[1;1R").unwrap();
                        input.flush().unwrap();
                        cursor_request = 0;
                    }
                } else {
                    cursor_request = usize::from(byte == 0x1b);
                }
            }
            // Keep draining until EOF so closing ConPTY can flush its output.
            let _ = send.send(buffer[..n].to_vec());
        }
    });
    let mut child = pair.slave.spawn_command(command).unwrap();
    drop(pair.slave);
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut output = Vec::new();
    let mut prompted = false;
    while let Ok(bytes) = recv.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        output.extend(bytes);
        let text = String::from_utf8_lossy(&output);
        if !prompted && text.contains("When typing codiff next time without flags, do you want to open the [A]pp or [t]ui? (default: app)") {
            let mut writer = writer.lock().unwrap();
            writer.write_all(answer.expect("unexpected interface prompt")).unwrap();
            writer.flush().unwrap();
            prompted = true;
        }
        if text.contains("console-review.txt") {
            assert_eq!(prompted, answer.is_some());
            {
                let mut writer = writer.lock().unwrap();
                writer.write_all(b"q").unwrap();
                writer.flush().unwrap();
            }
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
