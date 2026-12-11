//! The same SQLite operations and patch identities are used by Electron.
use std::collections::HashSet;
use std::fmt::Write;
use std::path::Path;
use std::time::Duration;

use anyhow::Result;
use codiff_core::repo::{ChangedFile, LoadState, SectionKind};
use rusqlite::{Connection, params};
use sha2::{Digest, Sha256};

pub fn digest(parts: &[&str]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part.as_bytes());
    }
    let mut hex = String::with_capacity(64);
    for byte in hash.finalize() {
        write!(hex, "{byte:02x}").expect("writing to a String cannot fail");
    }
    hex
}

/// Only share files for which both readers can identify every section's reviewed content.
pub fn fingerprint(file: &ChangedFile) -> Option<String> {
    let status = format!("{:?}", file.status).to_ascii_lowercase();
    let mut parts = vec![
        "patch-v1",
        &file.path,
        &status,
        file.old_path.as_deref().unwrap_or(""),
        if file.generated { "generated" } else { "ordinary" },
    ];
    for section in &file.sections {
        parts.push(&section.id);
        if section.binary || section.load_state != LoadState::Ready || section.patch.is_empty() {
            let identity = section.identity.as_deref().unwrap_or(&section.patch);
            let immutable = section.kind == SectionKind::Commit && section.identity.is_some();
            if !immutable
                && !identity.lines().any(|line| line.starts_with("index ") && line.contains(".."))
            {
                return None;
            }
            parts.push(match section.load_state {
                LoadState::Ready => "ready",
                LoadState::Binary => "binary",
                LoadState::Deferred => "deferred",
                LoadState::TooLarge => "too-large",
                LoadState::Directory => "directory",
                LoadState::Error => "error",
            });
            parts.push(identity.trim_end_matches('\n'));
        } else {
            parts.push(section.patch.trim_end_matches('\n'));
        }
    }
    Some(digest(&parts))
}

pub fn open(path: &Path) -> Result<Connection> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(2))?;
    db.execute_batch(include_str!("../../../config/review-state/schema.sql"))?;
    Ok(db)
}

pub fn read(
    db: &Connection,
    root: &str,
    path: &str,
    print: &str,
) -> Result<Option<HashSet<String>>> {
    let mut query =
        db.prepare_cached(include_str!("../../../config/review-state/read-viewed.sql"))?;
    let mut rows = query.query(params![root, path, print])?;
    let mut found = None;
    while let Some(row) = rows.next()? {
        let hunks = found.get_or_insert_with(HashSet::new);
        if row.get::<_, bool>(1)? {
            hunks.insert(row.get(0)?);
        }
    }
    Ok(found)
}

pub fn write(
    db: &mut Connection,
    root: &str,
    path: &str,
    print: &str,
    hunks: &[(String, bool, bool)],
) -> Result<()> {
    let tx = db.transaction()?;
    {
        let mut update =
            tx.prepare_cached(include_str!("../../../config/review-state/write-viewed.sql"))?;
        for (id, viewed, changed) in hunks {
            update.execute(params![root, path, print, id, viewed, changed])?;
        }
    }
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::tui::viewed::{Viewed, fingerprint, hunk_ids};
    use codiff_core::repo::{Options, read_state};
    use std::process::Command;

    #[tokio::test]
    async fn partial_progress_round_trips_through_both_clients() {
        let repo = tempfile::tempdir().unwrap();
        let config = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            assert!(
                Command::new("git")
                    .args(args)
                    .env_remove("GIT_INDEX_FILE")
                    .env_remove("GIT_DIR")
                    .env_remove("GIT_WORK_TREE")
                    .env_remove("GIT_OBJECT_DIRECTORY")
                    .env_remove("GIT_COMMON_DIR")
                    .current_dir(repo.path())
                    .status()
                    .unwrap()
                    .success()
            )
        };
        git(&["init", "-q"]);
        std::fs::write(repo.path().join("two  spaces.txt"), "staged\n").unwrap();
        std::fs::write(repo.path().join("z.bin"), [0, 1, 2]).unwrap();
        git(&["add", "."]);
        std::fs::write(repo.path().join("two  spaces.txt"), "unstaged\n").unwrap();
        let state = read_state(repo.path(), None, Options::default()).await.unwrap();
        let file = &state.files[0];
        let ids = hunk_ids(file);
        let print = fingerprint(file);
        let open = || {
            let mut viewed = Viewed::load(None, &state.root);
            viewed.shared = Some(config.path().join("review-state.sqlite"));
            viewed.restore_shared(
                &state.files,
                &state.files.iter().map(fingerprint).collect::<Vec<_>>(),
            );
            viewed
        };
        let binary = state.files.iter().find(|file| file.path == "z.bin").unwrap();
        open().toggle_file(binary, &fingerprint(binary));
        open().toggle_hunks(file, &print, &ids[..1]);
        let output = Command::new("node").args(["-e", r#"
            const assert = require('node:assert/strict');
            const {readRepositoryState} = require('./electron/git-state.cjs');
            const {withReviewProgress, saveReviewProgress} = require('./electron/review-state.cjs');
            (async () => {
                const state = withReviewProgress(await readRepositoryState(process.argv[1]));
                const file = state.files.find(file => file.path === "two  spaces.txt");
                const binary = state.files.find(file => file.path === "z.bin");
                assert.deepEqual(binary.sharedViewedHunks, ["z.bin:staged:h1"]);
                const [first, second] = JSON.parse(process.argv[2]);
                assert.deepEqual(file.sharedViewedHunks, [first]);
                saveReviewProgress({root:state.root, path:file.path, fingerprint:file.reviewFingerprint,
                  hunks:[{id:first,viewed:false,changed:false},{id:second,viewed:true,changed:true}]});
            })().catch(e => {console.error(e); process.exitCode=1;});
        "#]).arg(repo.path()).arg(serde_json::to_string(&ids).unwrap())
            .env("CODIFF_CONFIG_DIR",config.path()).current_dir(concat!(env!("CARGO_MANIFEST_DIR"),"/../..")).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert!(open().file(file, &print));
        open().toggle_file(file, &print);
        assert!(!open().hunks(file, &print, &ids[..1]));
    }
}
