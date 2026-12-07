//! A cheap summary of a working tree, compared over time to notice local changes.

use std::collections::BTreeSet;
use std::hash::{DefaultHasher, Hash, Hasher};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use anyhow::Result;

use crate::git::git_bytes;

/// Summarizes the working tree under `root`: Git's status, which names HEAD, the branch,
/// and what is staged, and the file metadata of every path in it. Equal signatures mean
/// nothing changed that a refresh would show.
///
/// A branch review's comparison branch isn't watched, as in Codiff, so moving it shows no
/// notice until something in the working tree changes too.
pub async fn signature(root: &Path) -> Result<u64> {
    // Polling must not take `index.lock`, or a Git command the user runs meanwhile fails.
    let status = git_bytes(
        root,
        &["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-z", "-uall"],
        None,
    )
    .await?;
    let mut paths = BTreeSet::new();
    let mut submodules = BTreeSet::new();
    let mut records = status.split(|byte| *byte == 0);
    while let Some(record) = records.next() {
        let path = match record {
            [b'?', b' ', path @ ..] => path,
            [b'1', b' ', ..] => after_fields(record, 8),
            [b'2', b' ', ..] => {
                // A rename's old path is the next record.
                paths.extend(records.next().map(<[u8]>::to_vec));
                after_fields(record, 9)
            }
            [b'u', b' ', ..] => after_fields(record, 10),
            _ => continue,
        };
        // The third field starts with S for a submodule.
        if after_fields(record, 2).starts_with(b"S") {
            submodules.insert(path.to_vec());
        }
        paths.insert(path.to_vec());
    }

    let mut hasher = DefaultHasher::new();
    status.hash(&mut hasher);
    for path in paths {
        path.hash(&mut hasher);
        let full = root.join(String::from_utf8_lossy(&path).as_ref());
        match std::fs::symlink_metadata(full) {
            #[cfg(windows)]
            Ok(metadata) => {
                use std::os::windows::fs::MetadataExt;
                (
                    metadata.file_attributes(),
                    metadata.len(),
                    metadata.creation_time(),
                    metadata.last_write_time(),
                )
                    .hash(&mut hasher);
            }
            #[cfg(unix)]
            Ok(metadata) => (
                metadata.mode(),
                metadata.len(),
                metadata.mtime(),
                metadata.mtime_nsec(),
                metadata.ctime(),
                metadata.ctime_nsec(),
                metadata.ino(),
            )
                .hash(&mut hasher),
            Err(_) => "missing".hash(&mut hasher),
        }
    }
    // Status shows a submodule's recorded commits and whether it moved, not where it is
    // now, so a second commit inside it would go unnoticed.
    for path in submodules {
        let full = root.join(String::from_utf8_lossy(&path).as_ref());
        git_bytes(&full, &["rev-parse", "HEAD"], None).await.unwrap_or_default().hash(&mut hasher);
    }
    Ok(hasher.finish())
}

/// The part of a status record after its first `count` space-separated fields.
fn after_fields(record: &[u8], count: usize) -> &[u8] {
    let mut rest = record;
    for _ in 0..count {
        match rest.iter().position(|byte| *byte == b' ') {
            Some(space) => rest = &rest[space + 1..],
            None => return &[],
        }
    }
    rest
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_paths_after_their_fields() {
        let record = b"1 .M N... 100644 100644 100644 abc def a b.txt";
        assert_eq!(after_fields(record, 8), b"a b.txt");
        assert_eq!(after_fields(b"1 short", 8), b"");
    }
}
