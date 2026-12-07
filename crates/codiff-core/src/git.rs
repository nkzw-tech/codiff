use std::ffi::OsStr;
use std::path::Path;
use std::process::Stdio;

use anyhow::{Context, Result, bail};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

/// Runs `git -C repo args` and returns stdout decoded as lossy UTF-8.
pub async fn git<S: AsRef<OsStr>>(repo: &Path, args: &[S]) -> Result<String> {
    Ok(String::from_utf8_lossy(&git_bytes(repo, args, None).await?).into_owned())
}

/// Runs `git -C repo args`, optionally feeding `input` to stdin, and returns raw stdout.
pub async fn git_bytes<S: AsRef<OsStr>>(
    repo: &Path,
    args: &[S],
    input: Option<&[u8]>,
) -> Result<Vec<u8>> {
    git_bytes_with_index(repo, args, input, None).await
}

pub(crate) async fn git_bytes_with_index<S: AsRef<OsStr>>(
    repo: &Path,
    args: &[S],
    input: Option<&[u8]>,
    index: Option<&Path>,
) -> Result<Vec<u8>> {
    let mut command = Command::new("git");
    if let Some(index) = index {
        command.env("GIT_INDEX_FILE", index);
    }
    let mut child = command
        .arg("-C")
        .arg(repo)
        .args(args)
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("failed to start git")?;

    // Written alongside the reading, so a large stdout can't deadlock the pipe.
    let stdin = child.stdin.take();
    let write = async {
        if let (Some(input), Some(mut stdin)) = (input, stdin) {
            let _ = stdin.write_all(input).await;
        }
    };
    let ((), output) = tokio::join!(write, child.wait_with_output());
    let output = output.context("failed to wait for git")?;

    if !output.status.success() {
        let command = args.iter().map(|arg| arg.as_ref().to_string_lossy()).collect::<Vec<_>>();
        bail!(
            "git {} failed: {}",
            command.join(" "),
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(output.stdout)
}

/// Returns whether `git -C repo args` exits successfully.
pub async fn git_ok<S: AsRef<OsStr>>(repo: &Path, args: &[S]) -> bool {
    Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .status()
        .await
        .is_ok_and(|status| status.success())
}
