//! Staged, unstaged, and untracked changes in the working tree.

use std::collections::HashMap;
use std::path::Path;

use anyhow::Result;

use super::{
    ChangedFile, Content, EAGER_TEXT_FILE_LIMIT, FileStatus, LoadState, Options, PATCH_FLAGS,
    Section, SectionKind, file_sort, is_binary_patch, literal, split_patch_by_path,
};
use crate::git::git;

const MAX_UNTRACKED_ITEMS: usize = 1000;

/// Directories Codiff lists as one collapsed untracked entry instead of file by file.
const GENERATED_DIRECTORY_NAMES: [&str; 13] = [
    ".cache",
    ".next",
    ".parcel-cache",
    ".pnpm-store",
    ".turbo",
    ".yarn",
    "build",
    "coverage",
    "dist",
    "node_modules",
    "out",
    "target",
    "vendor",
];

#[derive(Debug, Clone, Default)]
struct StatusItem {
    path: String,
    old_path: Option<String>,
    status: Option<FileStatus>,
    staged: bool,
    unstaged: bool,
    untracked: bool,
    directory: bool,
    conflict_stage: Option<u8>,
    /// Set for the placeholder that stands in for untracked files past the limit.
    placeholder: Option<String>,
}

pub(super) async fn read(root: &Path, options: Options) -> Result<Vec<ChangedFile>> {
    let (status, untracked, mut staged, mut unstaged) = tokio::try_join!(
        git(root, &["status", "--porcelain=v1", "-z", "-uno"]),
        list_untracked(root),
        read_patch_map(root, SectionKind::Staged, options),
        read_patch_map(root, SectionKind::Unstaged, options),
    )?;
    let mut items = parse_status(&status);
    items.extend(untracked);
    items.sort_by(|left, right| file_sort(&left.path, &right.path));

    let mut files = Vec::with_capacity(items.len());
    for item in items {
        let mut sections = Vec::new();
        if item.staged {
            let patch = staged.remove(&item.path);
            sections.push(create_section(root, &item, SectionKind::Staged, patch, options).await?);
        }
        if item.unstaged {
            let conflicted = item.status == Some(FileStatus::Conflicted);
            let patch = if conflicted { None } else { unstaged.remove(&item.path) };
            sections
                .push(create_section(root, &item, SectionKind::Unstaged, patch, options).await?);
        }
        files.push(ChangedFile {
            path: item.path,
            old_path: item.old_path,
            status: item.status.unwrap_or(FileStatus::Modified),
            generated: false,
            sections,
        });
    }

    // `git rm --cached` leaves a path both staged as deleted and untracked. The sort keeps
    // such entries adjacent, so join them into one file with both sections.
    let mut joined: Vec<ChangedFile> = Vec::with_capacity(files.len());
    for file in files {
        match joined.last_mut() {
            Some(last) if last.path == file.path => last.sections.extend(file.sections),
            _ => joined.push(file),
        }
    }
    Ok(joined)
}

fn parse_status(raw: &str) -> Vec<StatusItem> {
    let parts: Vec<&str> = raw.split('\0').filter(|part| !part.is_empty()).collect();
    let mut order: Vec<String> = Vec::new();
    let mut files: HashMap<String, StatusItem> = HashMap::new();
    let mut index = 0;
    while index < parts.len() {
        let record = parts[index];
        index += 1;
        let (Some(x), Some(y)) = (record.chars().next(), record.chars().nth(1)) else {
            continue;
        };
        let path = record.get(3..).unwrap_or_default().to_owned();
        let old_path = if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
            index += 1;
            parts.get(index - 1).map(|old| (*old).to_owned())
        } else {
            None
        };

        if !files.contains_key(&path) {
            order.push(path.clone());
        }
        let item = files.entry(path.clone()).or_insert_with(|| StatusItem {
            path,
            old_path,
            ..StatusItem::default()
        });
        let code = [x, y];
        if code == ['?', '?'] {
            item.status = Some(FileStatus::Untracked);
            item.unstaged = true;
            item.untracked = true;
        } else if matches!(
            code,
            ['A', 'A']
                | ['A', 'U']
                | ['D', 'D']
                | ['D', 'U']
                | ['U', 'A']
                | ['U', 'D']
                | ['U', 'U']
        ) {
            item.conflict_stage = match code {
                ['D', 'D'] => Some(1),
                ['D', 'U'] | ['U', 'A'] => item.conflict_stage,
                _ => Some(2),
            };
            item.staged = false;
            item.status = Some(FileStatus::Conflicted);
            item.unstaged = true;
        } else {
            item.staged = x != ' ';
            item.unstaged = y != ' ';
            item.status = Some(normalize_status(if item.staged { x } else { y }));
        }
    }
    order.into_iter().filter_map(|path| files.remove(&path)).collect()
}

pub(super) fn normalize_status(code: char) -> FileStatus {
    match code {
        'A' => FileStatus::Added,
        'D' => FileStatus::Deleted,
        'R' | 'C' => FileStatus::Renamed,
        _ => FileStatus::Modified,
    }
}

async fn list_untracked(root: &Path) -> Result<Vec<StatusItem>> {
    let base = ["ls-files", "--others", "--exclude-standard", "-z"].map(String::from);
    let mut file_args = [&base[..], &["--".into(), ".".into()]].concat();
    let mut directory_args = [&base[..], &["--directory".into(), "--".into()]].concat();
    for name in GENERATED_DIRECTORY_NAMES {
        file_args.extend([format!(":(exclude){name}/**"), format!(":(exclude)**/{name}/**")]);
        directory_args.extend([name.to_owned(), format!(":(glob)**/{name}/")]);
    }

    // Git marks a collapsed directory with a trailing slash. The directory scan also returns
    // files, such as a file named `build` or `build/out.js` beside a tracked `build/.gitkeep`,
    // so they join the file list before the limit applies.
    let (raw_files, raw_directory_scan) =
        tokio::try_join!(git(root, &file_args), git(root, &directory_args))?;
    let mut directories = Vec::new();
    let mut paths: Vec<&str> = raw_files.split('\0').collect();
    for path in raw_directory_scan.split('\0') {
        match path.strip_suffix('/') {
            Some(directory) => directories.push(directory),
            None => paths.push(path),
        }
    }
    paths.retain(|path| !path.is_empty());
    paths.sort_unstable();
    paths.dedup();

    let untracked = |path: &str, directory: bool| StatusItem {
        path: path.to_owned(),
        status: Some(FileStatus::Untracked),
        unstaged: true,
        untracked: true,
        directory,
        ..StatusItem::default()
    };
    let mut items: Vec<StatusItem> =
        paths.iter().take(MAX_UNTRACKED_ITEMS).map(|path| untracked(path, false)).collect();
    if paths.len() > MAX_UNTRACKED_ITEMS {
        let omitted = paths.len() - MAX_UNTRACKED_ITEMS;
        let mut placeholder =
            untracked(&format!("Untracked files not shown ({omitted} more)"), true);
        placeholder.placeholder = Some(format!("{omitted} untracked files are not shown."));
        items.push(placeholder);
    }
    items.extend(directories.into_iter().map(|directory| untracked(directory, true)));
    Ok(items)
}

fn whitespace_args(options: Options) -> &'static [&'static str] {
    if options.show_whitespace { &[] } else { &["--ignore-all-space"] }
}

async fn read_patch_map(
    root: &Path,
    kind: SectionKind,
    options: Options,
) -> Result<HashMap<String, String>> {
    let mut args = vec!["diff"];
    if kind == SectionKind::Staged {
        args.push("--cached");
    }
    args.extend(PATCH_FLAGS);
    args.extend(whitespace_args(options));
    Ok(split_patch_by_path(&git(root, &args).await?))
}

async fn create_section(
    root: &Path,
    item: &StatusItem,
    kind: SectionKind,
    patch: Option<String>,
    options: Options,
) -> Result<Section> {
    let id = format!(
        "{}:{}",
        item.path,
        if kind == SectionKind::Staged { "staged" } else { "unstaged" }
    );
    let section = |patch: String, binary: bool, load_state: LoadState, summary: Option<String>| {
        Section { id: id.clone(), kind, patch, binary, load_state, summary, identity: None }
    };
    let needs_working_tree_baseline =
        item.status == Some(FileStatus::Conflicted) && item.conflict_stage.is_none();

    if !item.untracked && !needs_working_tree_baseline {
        let patch = match patch {
            Some(patch) => patch,
            None => read_file_patch(root, item, kind, options).await?,
        };
        // Tracked patches skip the size limits on purpose. Codiff keeps them whole too, so a
        // large file still gets the same text hunk ids instead of one synthetic hunk.
        return Ok(if is_binary_patch(&patch) {
            // The binary patch names the old and new blobs, which identify the content.
            let binary = section(
                String::new(),
                true,
                LoadState::Binary,
                Some("Binary file changed.".into()),
            );
            Section { identity: Some(patch), ..binary }
        } else {
            section(patch, false, LoadState::Ready, None)
        });
    }

    let content = if let Some(reason) = &item.placeholder {
        Content::unavailable(LoadState::Directory, reason.clone(), false)
    } else if item.directory {
        Content::unavailable(
            LoadState::Directory,
            "Untracked directory is collapsed by default.".into(),
            false,
        )
    } else {
        // shortcut: a conflict without a stage only checks the working-tree side, not the index side.
        read_working_tree_file(&root.join(&item.path))
    };
    let (binary, load_state, summary) = Content::summarize(&[&content]);
    if load_state != LoadState::Ready {
        let unread = section(String::new(), binary, load_state, summary);
        return Ok(Section { identity: file_identity(&root.join(&item.path)), ..unread });
    }
    let patch = create_patch_for_new_file(&item.path, content.text.as_deref().unwrap_or_default());
    Ok(section(patch, false, LoadState::Ready, None))
}

/// Reads one file's patch when the whole-tree diff didn't yield it.
async fn read_file_patch(
    root: &Path,
    item: &StatusItem,
    kind: SectionKind,
    options: Options,
) -> Result<String> {
    let conflicted = item.status == Some(FileStatus::Conflicted);
    let mut args = vec!["diff"];
    if conflicted {
        args.push(match item.conflict_stage {
            Some(1) => "--base",
            Some(3) => "--theirs",
            _ => "--ours",
        });
    } else if kind == SectionKind::Staged {
        args.push("--cached");
    }
    args.extend(PATCH_FLAGS);
    args.extend(whitespace_args(options));
    args.push("--");
    let mut pathspecs = Vec::new();
    if kind == SectionKind::Staged && !conflicted {
        pathspecs.extend(item.old_path.as_deref().map(literal));
    }
    pathspecs.push(literal(&item.path));
    args.extend(pathspecs.iter().map(String::as_str));

    let raw = git(root, &args).await?;
    if !conflicted {
        return Ok(raw);
    }
    Ok(raw.find("diff --git ").map(|start| raw[start..].to_owned()).unwrap_or_default())
}

/// The size and modification time of a file whose content isn't shown, which change
/// when it does.
fn file_identity(path: &Path) -> Option<String> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    let modified = metadata.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(format!("{} bytes, modified {}", metadata.len(), modified.as_nanos()))
}

fn read_working_tree_file(path: &Path) -> Content {
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return Content::empty();
    };
    if metadata.is_dir() {
        return Content::unavailable(
            LoadState::Directory,
            "Untracked directory is collapsed by default.".into(),
            false,
        );
    }
    if metadata.is_symlink() {
        let Ok(target) = std::fs::read_link(path) else {
            return Content::empty();
        };
        let target = target.to_string_lossy().into_owned();
        if target.len() as u64 > EAGER_TEXT_FILE_LIMIT {
            return Content::large(target.len() as u64, "Symlink target");
        }
        return Content::from_bytes(target.into_bytes());
    }
    if !metadata.is_file() {
        return Content::unavailable(LoadState::Error, "Path is not a regular file.".into(), false);
    }
    if metadata.len() > EAGER_TEXT_FILE_LIMIT {
        return Content::large(metadata.len(), "File");
    }
    std::fs::read(path).map(Content::from_bytes).unwrap_or_else(|error| {
        Content::unavailable(LoadState::Error, format!("Could not read file: {error}."), false)
    })
}

/// Builds the one-hunk patch Codiff shows for an untracked file.
fn create_patch_for_new_file(path: &str, contents: &str) -> String {
    let trimmed = contents.strip_suffix('\n').unwrap_or(contents);
    // Check the original contents so a file holding one blank line keeps that line.
    let lines: Vec<&str> =
        if contents.is_empty() { Vec::new() } else { trimmed.split('\n').collect() };
    let body = lines.iter().map(|line| format!("+{line}")).collect::<Vec<_>>().join("\n");
    let header = format!(
        "diff --git a/{path} b/{path}\nnew file mode 100644\nindex 0000000..0000000\n--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{} @@",
        lines.len()
    );
    let no_newline = if contents.ends_with('\n') { "" } else { "\n\\ No newline at end of file" };
    if body.is_empty() {
        format!("{header}{no_newline}\n")
    } else {
        format!("{header}\n{body}{no_newline}\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_renames_conflicts_and_partial_staging() {
        let raw = "R  new.rs\0old.rs\0MM both.rs\0UU conflict.rs\0DD gone.rs\0 D removed.rs\0";
        let items = parse_status(raw);
        let summary: Vec<_> = items
            .iter()
            .map(|item| {
                (
                    item.path.as_str(),
                    item.old_path.as_deref(),
                    item.status,
                    item.staged,
                    item.unstaged,
                    item.conflict_stage,
                )
            })
            .collect();
        assert_eq!(
            summary,
            [
                ("new.rs", Some("old.rs"), Some(FileStatus::Renamed), true, false, None),
                ("both.rs", None, Some(FileStatus::Modified), true, true, None),
                ("conflict.rs", None, Some(FileStatus::Conflicted), false, true, Some(2)),
                ("gone.rs", None, Some(FileStatus::Conflicted), false, true, Some(1)),
                ("removed.rs", None, Some(FileStatus::Deleted), false, true, None),
            ]
        );
    }

    #[test]
    fn builds_new_file_patches_like_codiff() {
        assert_eq!(
            create_patch_for_new_file("a.txt", "one\ntwo\n"),
            "diff --git a/a.txt b/a.txt\nnew file mode 100644\nindex 0000000..0000000\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n"
        );
        assert!(
            create_patch_for_new_file("a.txt", "x")
                .ends_with("@@ -0,0 +1,1 @@\n+x\n\\ No newline at end of file\n")
        );
        assert!(create_patch_for_new_file("n.txt", "\n").ends_with("@@ -0,0 +1,1 @@\n+\n"));
        assert!(
            create_patch_for_new_file("e.txt", "")
                .ends_with("@@ -0,0 +1,0 @@\n\\ No newline at end of file\n")
        );
    }
}
