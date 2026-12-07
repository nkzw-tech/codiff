//! Commit, range, and branch comparisons.

use std::collections::HashMap;
use std::path::Path;

use anyhow::{Context, Result, anyhow};

use super::working_tree::normalize_status;
use super::{
    ChangedFile, Content, EAGER_TEXT_FILE_LIMIT, FileStatus, LoadState, PATCH_FLAGS, Section,
    SectionKind, file_sort, is_binary_patch, literal, patch_for_path, split_patch_by_path,
};
use crate::git::{git, git_bytes};
use crate::source::Source;

const PATH_CHUNK: usize = 200;
const CONTENT_BATCH_BYTES: u64 = 32 * 1024 * 1024;

pub(super) struct Comparison {
    /// The full SHA of the new side, which is the scope of every hunk id.
    pub new_ref: String,
    pub old_ref: Option<String>,
    status: Vec<NameStatus>,
}

struct NameStatus {
    path: String,
    old_path: Option<String>,
    status: FileStatus,
}

pub(super) async fn resolve(root: &Path, source: &Source) -> Result<Comparison> {
    let (new_ref, old_ref) = match source {
        Source::Commit(reference) => {
            let commit = rev_parse_commit(root, reference).await?;
            let parents = git(root, &["rev-list", "--parents", "-n", "1", &commit]).await?;
            let first_parent = parents.split_whitespace().nth(1).map(str::to_owned);
            (commit, first_parent)
        }
        Source::Range { base, head, symmetric } => {
            let new_ref = resolve_range_endpoint(root, head).await?;
            let old_ref = if *symmetric {
                merge_base(root, &resolve_range_endpoint(root, base).await?, &new_ref).await?
            } else {
                resolve_range_endpoint(root, base).await?
            };
            (new_ref, Some(old_ref))
        }
        Source::Branch(reference) => return resolve_branch(root, reference).await,
        Source::PullRequest(_) => anyhow::bail!("a pull request has no local comparison"),
    };
    with_status(root, new_ref, old_ref).await
}

pub(super) async fn resolve_branch(root: &Path, reference: &str) -> Result<Comparison> {
    let new_ref = resolve_range_endpoint(root, "HEAD").await?;
    // shortcut: no "did you mean" suggestion for a mistyped branch; add one if users ask.
    let branch_ref = resolve_range_endpoint(root, reference)
        .await
        .map_err(|_| anyhow!("Branch \"{reference}\" does not exist in this repository."))?;
    let old_ref = merge_base(root, &branch_ref, &new_ref).await?;
    with_status(root, new_ref, Some(old_ref)).await
}

async fn with_status(root: &Path, new_ref: String, old_ref: Option<String>) -> Result<Comparison> {
    let raw = match &old_ref {
        Some(old_ref) => {
            git(root, &["diff", "--name-status", "-r", "-z", "-M", old_ref, &new_ref]).await?
        }
        None => {
            git(
                root,
                &[
                    "diff-tree",
                    "--no-commit-id",
                    "--name-status",
                    "-r",
                    "-z",
                    "--root",
                    "-M",
                    &new_ref,
                ],
            )
            .await?
        }
    };
    Ok(Comparison { status: parse_name_status(&raw), new_ref, old_ref })
}

async fn rev_parse_commit(root: &Path, reference: &str) -> Result<String> {
    Ok(git(root, &["rev-parse", "--verify", &format!("{reference}^{{commit}}")])
        .await?
        .trim()
        .to_owned())
}

/// Prefers a local branch over a same-named tag or file, as Codiff does.
async fn resolve_range_endpoint(root: &Path, reference: &str) -> Result<String> {
    if reference != "HEAD"
        && let Ok(commit) = rev_parse_commit(root, &format!("refs/heads/{reference}")).await
    {
        return Ok(commit);
    }
    rev_parse_commit(root, reference).await
}

async fn merge_base(root: &Path, left: &str, right: &str) -> Result<String> {
    Ok(git(root, &["merge-base", left, right]).await?.trim().to_owned())
}

fn parse_name_status(raw: &str) -> Vec<NameStatus> {
    let mut parts = raw.split('\0').filter(|part| !part.is_empty());
    let mut files = Vec::new();
    while let Some(code) = parts.next() {
        let kind = code.chars().next().unwrap_or('M');
        if matches!(kind, 'R' | 'C') {
            let (Some(old_path), Some(path)) = (parts.next(), parts.next()) else {
                break;
            };
            files.push(NameStatus {
                path: path.into(),
                old_path: Some(old_path.into()),
                status: FileStatus::Renamed,
            });
        } else {
            let Some(path) = parts.next() else { break };
            files.push(NameStatus {
                path: path.into(),
                old_path: None,
                status: normalize_status(kind),
            });
        }
    }
    files
}

pub(super) async fn read(root: &Path, comparison: &Comparison) -> Result<Vec<ChangedFile>> {
    let new_paths: Vec<&str> = comparison.status.iter().map(|item| item.path.as_str()).collect();
    let old_paths: Vec<&str> = comparison
        .status
        .iter()
        .map(|item| item.old_path.as_deref().unwrap_or(&item.path))
        .collect();
    let old_files = async {
        match &comparison.old_ref {
            Some(old_ref) => read_git_files(root, old_ref, &old_paths).await,
            None => Ok(HashMap::new()),
        }
    };
    let (new_files, old_files) =
        tokio::try_join!(read_git_files(root, &comparison.new_ref, &new_paths), old_files)?;

    let empty = Content::empty();
    let summaries: Vec<_> = comparison
        .status
        .iter()
        .map(|item| {
            // Without an old ref the old side is empty, like a root commit.
            let old = comparison
                .old_ref
                .as_ref()
                .and_then(|_| old_files.get(item.old_path.as_deref().unwrap_or(&item.path)))
                .unwrap_or(&empty);
            let new = new_files.get(&item.path).unwrap_or(&empty);
            Content::summarize(&[old, new])
        })
        .collect();

    let ready: Vec<&str> = comparison
        .status
        .iter()
        .zip(&summaries)
        .filter(|(_, (_, load_state, _))| *load_state == LoadState::Ready)
        .map(|(item, _)| item.path.as_str())
        .collect();
    let mut patches = read_patches(root, comparison, &ready).await?;

    let mut files: Vec<ChangedFile> = comparison
        .status
        .iter()
        .zip(summaries)
        .map(|(item, (binary, load_state, summary))| {
            let patch = patches.remove(&item.path).unwrap_or_default();
            ChangedFile {
                path: item.path.clone(),
                old_path: item.old_path.clone(),
                status: item.status,
                generated: false,
                sections: vec![Section {
                    id: format!("{}:{}", item.path, comparison.new_ref),
                    kind: SectionKind::Commit,
                    binary: binary || is_binary_patch(&patch),
                    load_state,
                    // The id names only the new side, so content without a patch is told
                    // apart by both commits. Different bases may then hold the same bytes,
                    // which only errs toward review.
                    identity: patch.is_empty().then(|| {
                        format!(
                            "{}..{}",
                            comparison.old_ref.as_deref().unwrap_or_default(),
                            comparison.new_ref
                        )
                    }),
                    patch,
                    summary,
                }],
            }
        })
        .collect();
    files.sort_by(|left, right| file_sort(&left.path, &right.path));
    Ok(files)
}

fn patch_args(comparison: &Comparison, paths: &[&str]) -> Vec<String> {
    let mut args: Vec<String> = match &comparison.old_ref {
        Some(_) => vec!["diff".into()],
        None => vec!["show".into(), "--format=".into()],
    };
    args.extend(PATCH_FLAGS.map(String::from));
    args.push("--find-renames".into());
    args.extend(comparison.old_ref.iter().cloned());
    args.push(comparison.new_ref.clone());
    args.push("--".into());
    args.extend(paths.iter().map(|path| literal(path)));
    args
}

/// Reads patches in path chunks. Each file's patch must match a single-path diff, where a
/// rename shows as an added file, because that is what Codiff anchors its hunk ids against.
async fn read_patches(
    root: &Path,
    comparison: &Comparison,
    paths: &[&str],
) -> Result<HashMap<String, String>> {
    let mut patches = HashMap::new();
    for chunk in paths.chunks(PATH_CHUNK) {
        let raw = git(root, &patch_args(comparison, chunk)).await?;
        // A batch can pair two of its paths into a rename that a single-path diff wouldn't,
        // which leaves fewer patches than paths. Read each path on its own then.
        let file_count = raw.lines().filter(|line| line.starts_with("diff --git ")).count();
        let mut split =
            if file_count == chunk.len() { split_patch_by_path(&raw) } else { HashMap::new() };
        for &path in chunk {
            let patch = match split.remove(path) {
                Some(patch) => patch,
                None => patch_for_path(&git(root, &patch_args(comparison, &[path])).await?, path),
            };
            // Codiff trims each file's patch and ends it with one newline.
            patches.insert(path.to_owned(), format!("{}\n", patch.trim_end()));
        }
    }
    Ok(patches)
}

struct TreeEntry {
    object: String,
    kind: String,
}

/// Reads each path's blob at `reference` into a [`Content`], skipping large blobs.
async fn read_git_files(
    root: &Path,
    reference: &str,
    paths: &[&str],
) -> Result<HashMap<String, Content>> {
    let mut entries: HashMap<String, TreeEntry> = HashMap::new();
    let mut unique = paths.to_vec();
    unique.sort_unstable();
    unique.dedup();
    for chunk in unique.chunks(PATH_CHUNK) {
        let mut args = vec!["ls-tree".to_owned(), "-rz".into(), reference.into(), "--".into()];
        args.extend(chunk.iter().map(|path| literal(path)));
        for record in git(root, &args).await?.split('\0') {
            let Some((meta, path)) = record.split_once('\t') else {
                continue;
            };
            let mut fields = meta.split(' ');
            if let (Some(_mode), Some(kind), Some(object)) =
                (fields.next(), fields.next(), fields.next())
            {
                entries.insert(path.into(), TreeEntry { object: object.into(), kind: kind.into() });
            }
        }
    }

    let blobs: Vec<&str> = entries
        .values()
        .filter(|entry| entry.kind == "blob")
        .map(|entry| entry.object.as_str())
        .collect();
    let sizes = read_object_sizes(root, &blobs).await?;
    let readable: Vec<(&str, u64)> = sizes
        .iter()
        .filter(|(_, (kind, size))| kind == "blob" && *size <= EAGER_TEXT_FILE_LIMIT)
        .map(|(object, (_, size))| (object.as_str(), *size))
        .collect();
    let contents = classify_objects(root, &readable).await?;

    Ok(paths
        .iter()
        .map(|&path| {
            let content = entries
                .get(path)
                .and_then(|entry| Some((entry, sizes.get(&entry.object)?)))
                .filter(|(_, (kind, _))| kind == "blob")
                .map(|(entry, (_, size))| match *size > EAGER_TEXT_FILE_LIMIT {
                    true => Content::large(*size, "File"),
                    false => contents.get(&entry.object).cloned().unwrap_or_else(Content::empty),
                })
                .unwrap_or_else(Content::empty);
            (path.to_owned(), content)
        })
        .collect())
}

async fn read_object_sizes(
    root: &Path,
    objects: &[&str],
) -> Result<HashMap<String, (String, u64)>> {
    if objects.is_empty() {
        return Ok(HashMap::new());
    }
    let input = format!("{}\n", objects.join("\n"));
    let output = git_bytes(
        root,
        &["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
        Some(input.as_bytes()),
    )
    .await?;
    Ok(String::from_utf8_lossy(&output)
        .lines()
        .filter_map(|line| {
            let mut fields = line.split(' ');
            let (object, kind, size) = (fields.next()?, fields.next()?, fields.next()?);
            Some((object.to_owned(), (kind.to_owned(), size.parse().ok()?)))
        })
        .collect())
}

/// Whether each object can be shown, read in batches and kept as no more than that,
/// since the patches come from Git.
async fn classify_objects(
    root: &Path,
    objects: &[(&str, u64)],
) -> Result<HashMap<String, Content>> {
    let mut contents = HashMap::new();
    let mut batch: Vec<&str> = Vec::new();
    let mut batch_size = 0;
    for (index, &(object, size)) in objects.iter().enumerate() {
        batch.push(object);
        batch_size += size;
        let next_overflows =
            objects.get(index + 1).is_some_and(|(_, next)| batch_size + next > CONTENT_BATCH_BYTES);
        if next_overflows || index + 1 == objects.len() {
            read_content_batch(root, &batch, &mut contents).await?;
            batch.clear();
            batch_size = 0;
        }
    }
    Ok(contents)
}

async fn read_content_batch(
    root: &Path,
    objects: &[&str],
    contents: &mut HashMap<String, Content>,
) -> Result<()> {
    let input = format!("{}\n", objects.join("\n"));
    let output = git_bytes(root, &["cat-file", "--batch"], Some(input.as_bytes())).await?;
    let mut offset = 0;
    for object in objects {
        let header_end = offset
            + output[offset..]
                .iter()
                .position(|&byte| byte == b'\n')
                .context("truncated cat-file output")?;
        let header = String::from_utf8_lossy(&output[offset..header_end]).into_owned();
        let mut fields = header.split(' ').skip(1);
        let (kind, size) =
            (fields.next(), fields.next().and_then(|size| size.parse::<usize>().ok()));
        let start = header_end + 1;
        let Some(size) = size else { break };
        if kind == Some("blob") {
            let bytes = &output[start..start + size];
            contents.insert((*object).to_owned(), Content::classify(bytes));
        }
        offset = start + size + 1;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_renames_and_plain_changes() {
        let parsed = parse_name_status("M\0a.rs\0R100\0old.rs\0new.rs\0D\0gone.rs\0");
        let summary: Vec<_> = parsed
            .iter()
            .map(|item| (item.path.as_str(), item.old_path.as_deref(), item.status))
            .collect();
        assert_eq!(
            summary,
            [
                ("a.rs", None, FileStatus::Modified),
                ("new.rs", Some("old.rs"), FileStatus::Renamed),
                ("gone.rs", None, FileStatus::Deleted),
            ]
        );
    }
}
