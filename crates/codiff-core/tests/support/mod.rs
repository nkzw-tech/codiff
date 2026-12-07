// Each test crate uses a different subset of these helpers.
#![allow(dead_code)]

use std::path::Path;
use std::process::Command;
use std::sync::Once;

use codiff_core::hunks::section_hunks;
use codiff_core::repo::ReviewState;
use tempfile::TempDir;

/// Isolates Git from the user's config and fixes identities and dates so SHAs are stable.
/// Git takes the variables that name a repository over `-C`, so they go: a test run
/// from a Git hook, which sets GIT_INDEX_FILE, would otherwise write to the real one.
fn isolate_git() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        for key in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_OBJECT_DIRECTORY",
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            "GIT_COMMON_DIR",
            "GIT_NAMESPACE",
        ] {
            // SAFETY: as below, before any Git runs and with the other tests held back.
            unsafe { std::env::remove_var(key) };
        }
        let vars = [
            ("GIT_CONFIG_GLOBAL", "/dev/null"),
            ("GIT_CONFIG_NOSYSTEM", "1"),
            ("GIT_AUTHOR_NAME", "Codiff Test"),
            ("GIT_AUTHOR_EMAIL", "test@codiff.invalid"),
            ("GIT_AUTHOR_DATE", "2026-01-01T00:00:00Z"),
            ("GIT_COMMITTER_NAME", "Codiff Test"),
            ("GIT_COMMITTER_EMAIL", "test@codiff.invalid"),
            ("GIT_COMMITTER_DATE", "2026-01-01T00:00:00Z"),
        ];
        for (key, value) in vars {
            // SAFETY: every test calls this before spawning Git, and `Once` blocks the
            // other test threads until the variables are set.
            unsafe { std::env::set_var(key, value) };
        }
    });
}

pub struct Repo {
    dir: TempDir,
}

impl Repo {
    pub fn new() -> Self {
        isolate_git();
        let repo = Self { dir: TempDir::new().unwrap() };
        repo.git(&["init", "-q", "-b", "main"]);
        repo
    }

    pub fn path(&self) -> &Path {
        self.dir.path()
    }

    pub fn git(&self, args: &[&str]) -> String {
        let output = Command::new("git").arg("-C").arg(self.path()).args(args).output().unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    pub fn write(&self, path: &str, contents: impl AsRef<[u8]>) {
        let path = self.path().join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, contents).unwrap();
    }

    pub fn commit_all(&self, message: &str) -> String {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", message]);
        self.git(&["rev-parse", "HEAD"]).trim().to_owned()
    }
}

/// Numbered lines so edits far apart land in separate hunks.
pub fn lines(count: usize) -> String {
    (1..=count).map(|line| format!("line {line}\n")).collect()
}

pub fn replace_line(text: &str, line: usize, replacement: &str) -> String {
    text.lines()
        .enumerate()
        .map(|(index, current)| if index + 1 == line { replacement } else { current })
        .map(|current| format!("{current}\n"))
        .collect()
}

/// Lists files, sections, and walkthrough hunks in a stable text form.
pub fn render(state: &ReviewState) -> String {
    let mut out = String::new();
    for file in &state.files {
        out.push_str(&format!("{:?} {}", file.status, file.path));
        if let Some(old_path) = &file.old_path {
            out.push_str(&format!(" <- {old_path}"));
        }
        if file.generated {
            out.push_str(" [generated]");
        }
        out.push('\n');
        for section in &file.sections {
            out.push_str(&format!("  {} {:?}\n", section.id, section.load_state));
            for hunk in section_hunks(file, section) {
                out.push_str(&format!(
                    "    {} {:?} +{} -{}",
                    hunk.id, hunk.kind, hunk.added, hunk.deleted
                ));
                if let Some(summary) = &hunk.summary {
                    out.push_str(&format!(" ({summary})"));
                }
                out.push('\n');
            }
        }
    }
    out
}
