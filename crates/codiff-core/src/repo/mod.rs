//! Reads the changed files of a review source with the same Git commands Codiff uses,
//! so section ids and hunk ordinals match Codiff's walkthrough hunk ids.

mod comparison;
mod generated;
pub mod pull_request;
mod working_tree;

use std::cmp::Ordering;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use anyhow::Result;
use regex::Regex;

pub use generated::{generated_summary, is_generated_path};

use crate::git::git;
use crate::source::Source;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileStatus {
    Added,
    Deleted,
    Modified,
    Renamed,
    Untracked,
    Conflicted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoadState {
    Ready,
    Binary,
    Deferred,
    TooLarge,
    Directory,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SectionKind {
    Staged,
    Unstaged,
    Commit,
    PullRequest,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Section {
    /// `<path>:<scope>`, the prefix of every walkthrough hunk id in this section.
    pub id: String,
    pub kind: SectionKind,
    pub patch: String,
    pub binary: bool,
    pub load_state: LoadState,
    pub summary: Option<String>,
    /// Identifies the content when the patch can't, such as a binary file or one too
    /// large to read, so a later change to it still looks different.
    pub identity: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChangedFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: FileStatus,
    pub generated: bool,
    pub sections: Vec<Section>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewState {
    pub root: PathBuf,
    pub files: Vec<ChangedFile>,
    /// The pull request under review, if it is one.
    pub pull_request: Option<pull_request::PullRequest>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Options {
    /// When false, working-tree diffs ignore whitespace, which is Codiff's default.
    pub show_whitespace: bool,
}

/// Reads the review state for `source`, or for local changes when it is `None`.
pub async fn read_state(
    repo: &Path,
    source: Option<&Source>,
    options: Options,
) -> Result<ReviewState> {
    let root = repo_root(repo).await?;
    let mut pull_request = None;
    let files = match source {
        None => generated::annotate(&root, working_tree::read(&root, options).await?, None).await,
        // Codiff marks generated files of a pull request by the working tree's attributes.
        Some(Source::PullRequest(reference)) => {
            let (files, details) = pull_request::read(&root, reference).await?;
            pull_request = Some(details);
            generated::annotate(&root, files, None).await
        }
        Some(Source::Branch(reference)) => {
            let branch = async {
                let comparison = comparison::resolve_branch(&root, reference).await?;
                comparison::read(&root, &comparison).await
            };
            let (branch, local) = tokio::try_join!(branch, working_tree::read(&root, options))?;
            generated::annotate(&root, merge_files(branch, local), None).await
        }
        Some(source) => {
            let comparison = comparison::resolve(&root, source).await?;
            let files = comparison::read(&root, &comparison).await?;
            generated::annotate(&root, files, Some(&comparison.new_ref)).await
        }
    };
    Ok(ReviewState { root, files, pull_request })
}

/// Like [`read_state`], but an implicit source reviews local changes when there are
/// any and otherwise the HEAD commit, as `codiff -w` does. Returns the source it read.
pub async fn read_walkthrough_state(
    repo: &Path,
    source: Option<&Source>,
    options: Options,
) -> Result<(ReviewState, Option<Source>)> {
    if source.is_some() {
        return Ok((read_state(repo, source, options).await?, source.cloned()));
    }
    let root = repo_root(repo).await?;
    if !git(&root, &["status", "--porcelain=v1", "-z", "-uall"]).await?.is_empty() {
        return Ok((read_state(&root, None, options).await?, None));
    }
    match git(&root, &["rev-parse", "--verify", "HEAD^{commit}"]).await {
        Ok(head) => {
            let head = Source::Commit(head.trim().to_owned());
            Ok((read_state(&root, Some(&head), options).await?, Some(head)))
        }
        Err(_) => Ok((ReviewState { pull_request: None, root, files: Vec::new() }, None)),
    }
}

async fn repo_root(repo: &Path) -> Result<PathBuf> {
    let output = git(repo, &["rev-parse", "--show-toplevel"]).await?;
    // Strip only the line ending, because a directory name may end in a space.
    Ok(PathBuf::from(output.strip_suffix('\n').unwrap_or(&output)))
}

/// Joins branch commit sections and local sections per path, branch sections first.
fn merge_files(branch: Vec<ChangedFile>, local: Vec<ChangedFile>) -> Vec<ChangedFile> {
    let mut local: HashMap<String, ChangedFile> =
        local.into_iter().map(|file| (file.path.clone(), file)).collect();
    let mut files: Vec<ChangedFile> = branch
        .into_iter()
        .map(|mut file| {
            if let Some(local_file) = local.remove(&file.path) {
                file.sections.extend(local_file.sections);
                file.old_path = local_file.old_path.or(file.old_path);
                file.status = local_file.status;
            }
            file
        })
        .collect();
    files.extend(local.into_values());
    files.sort_by(|left, right| file_sort(&left.path, &right.path));
    files
}

/// Orders paths like Codiff's file tree: directories before files at each level. Each
/// component counts as a directory or a file even when names match, which keeps the order
/// total when a review holds both `a` and `a/x`.
pub fn file_sort(left: &str, right: &str) -> Ordering {
    // shortcut: approximates JS localeCompare with a case-insensitive compare; display order only.
    let components = |path: &str| {
        let parts: Vec<&str> = path.split('/').collect();
        let last = parts.len() - 1;
        parts
            .into_iter()
            .enumerate()
            .map(move |(index, part)| (index == last, part.to_lowercase(), part.to_owned()))
            .collect::<Vec<_>>()
    };
    components(left).cmp(&components(right))
}

/// Flags for every patch command. User config can turn on color or change the `a/` and `b/`
/// prefixes, and the patch parser relies on neither.
const PATCH_FLAGS: [&str; 5] =
    ["--patch", "--no-ext-diff", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];

const EAGER_TEXT_FILE_LIMIT: u64 = 1024 * 1024;
const MANUAL_TEXT_FILE_LIMIT: u64 = 2 * 1024 * 1024;

// Anchored so a text line that mentions binary files doesn't hide a real text patch.
static BINARY_PATCH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^Binary files .* differ$").unwrap());

/// Matches `path` exactly. Plain pathspecs treat `[id].txt` as a glob and `:(x)` as magic.
fn literal(path: &str) -> String {
    format!(":(literal){path}")
}

fn is_binary_patch(patch: &str) -> bool {
    BINARY_PATCH.is_match(patch)
}

/// One side of a file as far as the diff needs it: whether it can be shown, and why not.
#[derive(Debug, Clone)]
struct Content {
    binary: bool,
    load_state: LoadState,
    summary: Option<String>,
    text: Option<String>,
}

impl Content {
    fn empty() -> Self {
        Self::from_bytes(Vec::new())
    }

    /// Whether `bytes` can be shown, without keeping them, for a side whose patch comes
    /// from Git.
    fn classify(bytes: &[u8]) -> Self {
        match bytes.contains(&0) {
            true => Self::unavailable(LoadState::Binary, "Binary file changed.".into(), true),
            false => {
                Self { binary: false, load_state: LoadState::Ready, summary: None, text: None }
            }
        }
    }

    fn from_bytes(bytes: Vec<u8>) -> Self {
        if bytes.contains(&0) {
            return Self::unavailable(LoadState::Binary, "Binary file changed.".into(), true);
        }
        Self {
            binary: false,
            load_state: LoadState::Ready,
            summary: None,
            text: Some(String::from_utf8_lossy(&bytes).into_owned()),
        }
    }

    fn large(size: u64, subject: &str) -> Self {
        if size > MANUAL_TEXT_FILE_LIMIT {
            let reason =
                format!("{subject} is {}, so codiff skipped rendering it.", format_bytes(size));
            Self::unavailable(LoadState::TooLarge, reason, false)
        } else {
            let reason =
                format!("{subject} is {} and will be loaded on demand.", format_bytes(size));
            Self::unavailable(LoadState::Deferred, reason, false)
        }
    }

    fn unavailable(load_state: LoadState, reason: String, binary: bool) -> Self {
        Self { binary, load_state, summary: Some(reason), text: None }
    }

    /// Combines both sides of a file into one load state, binary first.
    fn summarize(sides: &[&Content]) -> (bool, LoadState, Option<String>) {
        if sides.iter().any(|side| side.binary) {
            return (true, LoadState::Binary, Some("Binary file changed.".into()));
        }
        match sides.iter().find(|side| side.load_state != LoadState::Ready) {
            Some(side) => (false, side.load_state, side.summary.clone()),
            None => (false, LoadState::Ready, None),
        }
    }
}

fn format_bytes(size: u64) -> String {
    if size < 1024 {
        return format!("{size} B");
    }
    let mut value = size as f64 / 1024.0;
    for unit in ["KiB", "MiB", "GiB"] {
        if value < 1024.0 || unit == "GiB" {
            let precision = if value < 10.0 { 1 } else { 0 };
            return format!("{value:.precision$} {unit}");
        }
        value /= 1024.0;
    }
    unreachable!()
}

/// Splits a multi-file patch into `(new path, block)` pairs in output order.
fn patch_blocks(raw: &str) -> Vec<(Option<String>, &str)> {
    let mut starts: Vec<usize> = Vec::new();
    let mut offset = 0;
    for line in raw.split_inclusive('\n') {
        if line.starts_with("diff --git ") {
            starts.push(offset);
        }
        offset += line.len();
    }
    starts
        .iter()
        .enumerate()
        .map(|(index, &start)| {
            let block = &raw[start..starts.get(index + 1).copied().unwrap_or(raw.len())];
            (new_path_from_patch(block), block)
        })
        .collect()
}

/// Splits a multi-file patch into per-file patches keyed by the new path.
fn split_patch_by_path(raw: &str) -> HashMap<String, String> {
    let mut patches = HashMap::new();
    for (path, block) in patch_blocks(raw) {
        if let Some(path) = path {
            // A type change emits a deletion block and then an addition block for one path.
            // Keeping only the last block matches Codiff's working-tree hunk ids.
            patches.insert(path, block.to_owned());
        }
    }
    patches
}

/// Keeps every block of `path`. A pathspec for `foo` also selects `foo/bar`, such as when a
/// file became a directory, and those blocks belong to other files.
fn patch_for_path(raw: &str, path: &str) -> String {
    patch_blocks(raw)
        .into_iter()
        .filter(|(block_path, _)| block_path.as_deref() == Some(path))
        .map(|(_, block)| block)
        .collect()
}

/// Reads the new path of one file's patch. Git leaves paths with spaces unquoted, so
/// `diff --git a/x b b/x b` can't be split on spaces alone.
fn new_path_from_patch(patch: &str) -> Option<String> {
    let mut lines = patch.lines();
    let header = lines.next()?.strip_prefix("diff --git ")?;
    for line in lines.take_while(|line| !line.starts_with("@@")) {
        let renamed = line.strip_prefix("rename to ").or_else(|| line.strip_prefix("copy to "));
        if let Some(path) = renamed {
            return Some(match path.starts_with('"') {
                true => unquote_c_style(path)?.0,
                false => path.to_owned(),
            });
        }
    }
    if header.contains('"') {
        return new_path_from_quoted_header(header);
    }
    // Without a rename both sides name the same path: `a/<path> b/<path>`.
    let half = (header.len().checked_sub(1)?) / 2;
    let (old, new) = (header.get(..half)?, header.get(half + 1..)?);
    let path = new.strip_prefix("b/")?;
    (header.as_bytes()[half] == b' ' && old.strip_prefix("a/")? == path).then(|| path.to_owned())
}

/// Reads `b/<path>` from a header where Git quoted at least one path.
fn new_path_from_quoted_header(mut rest: &str) -> Option<String> {
    let mut paths = Vec::new();
    while paths.len() < 2 && !rest.is_empty() {
        rest = rest.trim_start_matches(' ');
        if rest.starts_with('"') {
            let (path, remainder) = unquote_c_style(rest)?;
            paths.push(path);
            rest = remainder;
        } else if let Some((path, remainder)) = rest.split_once(' ') {
            paths.push(path.to_owned());
            rest = remainder;
        } else {
            paths.push(rest.to_owned());
            rest = "";
        }
    }
    let path = paths.get(1)?;
    Some(path.strip_prefix("a/").or_else(|| path.strip_prefix("b/")).unwrap_or(path).to_owned())
}

/// Decodes a Git C-style quoted path at the start of `value` and returns it with the rest.
fn unquote_c_style(value: &str) -> Option<(String, &str)> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::new();
    let mut index = 1;
    while index < bytes.len() {
        match bytes[index] {
            b'"' => {
                return Some((String::from_utf8_lossy(&decoded).into_owned(), &value[index + 1..]));
            }
            b'\\' => {
                let escaped = *bytes.get(index + 1)?;
                index += 2;
                match escaped {
                    b'0'..=b'7' => {
                        let digits = value.get(index - 1..index + 2)?;
                        decoded.push(u8::from_str_radix(digits, 8).ok()?);
                        index += 2;
                    }
                    b'n' => decoded.push(b'\n'),
                    b't' => decoded.push(b'\t'),
                    b'r' => decoded.push(b'\r'),
                    b'a' => decoded.push(0x07),
                    b'b' => decoded.push(0x08),
                    b'f' => decoded.push(0x0c),
                    b'v' => decoded.push(0x0b),
                    other => decoded.push(other),
                }
            }
            byte => {
                decoded.push(byte);
                index += 1;
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_new_paths_with_spaces_quotes_and_renames() {
        let path = |patch: &str| new_path_from_patch(patch);
        assert_eq!(path("diff --git a/src/a.rs b/src/a.rs\n").as_deref(), Some("src/a.rs"));
        assert_eq!(path("diff --git a/x b b/x b\n--- a/x b\t\n").as_deref(), Some("x b"));
        assert_eq!(
            path("diff --git a/a b b/c d\nsimilarity index 90%\nrename from a b\nrename to c d\n@@ -1 +1 @@\n")
                .as_deref(),
            Some("c d")
        );
        assert_eq!(
            path(r#"diff --git "a/caf\303\251.txt" "b/caf\303\251.txt""#).as_deref(),
            Some("café.txt")
        );
        assert_eq!(path(r#"diff --git a/x "b/tab\there""#).as_deref(), Some("tab\there"));
    }

    #[test]
    fn detects_only_git_binary_diagnostics() {
        assert!(is_binary_patch("diff --git a/x b/x\nBinary files a/x and b/x differ\n"));
        assert!(!is_binary_patch("@@ -1 +1 @@\n+Binary files a/foo and b/foo differ\n"));
    }

    #[test]
    fn sorts_directories_before_files() {
        let mut paths = vec!["b.txt", "a/z.txt", "A.txt", "a/b/c.txt"];
        paths.sort_by(|left, right| file_sort(left, right));
        assert_eq!(paths, ["a/b/c.txt", "a/z.txt", "A.txt", "b.txt"]);

        // A file replaced by a directory puts `a` and `a/x` in one review.
        let mut replaced = vec!["a", "b/y", "a/x", "b"];
        replaced.sort_by(|left, right| file_sort(left, right));
        assert_eq!(replaced, ["a/x", "b/y", "a", "b"]);
    }

    #[test]
    fn file_sort_is_a_total_order() {
        let paths = ["a", "a/x", "a/x/y", "b", "b/y", "A", "a.txt", "a/b.txt"];
        for left in paths {
            for middle in paths {
                for right in paths {
                    if file_sort(left, middle).is_le() && file_sort(middle, right).is_le() {
                        assert!(file_sort(left, right).is_le(), "{left} {middle} {right}");
                    }
                }
            }
        }
    }

    #[test]
    fn formats_sizes_like_codiff() {
        assert_eq!(format_bytes(512), "512 B");
        assert_eq!(format_bytes(1536), "1.5 KiB");
        assert_eq!(format_bytes(3 * 1024 * 1024), "3.0 MiB");
        assert_eq!(format_bytes(20 * 1024 * 1024), "20 MiB");
    }
}
