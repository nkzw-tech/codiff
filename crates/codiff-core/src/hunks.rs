//! Walkthrough hunks.
//! A hunk id is `<section id>:h<ordinal>`, so `src/a.rs:staged:h2` is the second hunk
//! of the staged patch of `src/a.rs`.

use std::sync::LazyLock;

use regex::Regex;

use crate::repo::{ChangedFile, FileStatus, LoadState, Section, generated_summary};

static HUNK_HEADER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@").unwrap());

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HunkRange {
    pub deletion_start: u32,
    pub deletion_count: u32,
    pub addition_start: u32,
    pub addition_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PatchHunk {
    pub range: HunkRange,
    pub header: String,
    /// The header line and body lines of this hunk.
    pub patch: String,
    pub added: u32,
    pub deleted: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineKind {
    Context,
    Added,
    Deleted,
}

/// One line of a hunk body with its old and new line numbers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffLine {
    pub kind: LineKind,
    pub old: Option<u32>,
    pub new: Option<u32>,
    pub text: String,
}

impl HunkRange {
    /// The first old line this hunk covers. A pure insertion reports the line before it.
    pub fn old_start(&self) -> u32 {
        if self.deletion_count == 0 { self.deletion_start + 1 } else { self.deletion_start }
    }

    /// The old line just past this hunk.
    pub fn old_end(&self) -> u32 {
        self.old_start() + self.deletion_count
    }
}

impl PatchHunk {
    /// Splits the body into numbered lines, skipping `\ No newline at end of file` markers.
    /// It reads as many lines as the header counts, so a blank context line without its
    /// leading space, as `diff.suppressBlankEmpty` prints it, still counts.
    pub fn lines(&self) -> Vec<DiffLine> {
        let mut old = self.range.old_start();
        let mut new = if self.range.addition_count == 0 {
            self.range.addition_start + 1
        } else {
            self.range.addition_start
        };
        let (mut old_left, mut new_left) = (self.range.deletion_count, self.range.addition_count);
        let mut lines = Vec::new();
        for line in self.patch.split('\n').skip(1) {
            if old_left == 0 && new_left == 0 {
                break;
            }
            let (kind, text) = match line.split_at_checked(1) {
                Some(("+", text)) => (LineKind::Added, text),
                Some(("-", text)) => (LineKind::Deleted, text),
                Some((" ", text)) => (LineKind::Context, text),
                None => (LineKind::Context, ""),
                _ => continue,
            };
            if kind != LineKind::Added {
                old_left = old_left.saturating_sub(1);
            }
            if kind != LineKind::Deleted {
                new_left = new_left.saturating_sub(1);
            }
            let old_number = (kind != LineKind::Added).then_some(old);
            let new_number = (kind != LineKind::Deleted).then_some(new);
            old += u32::from(old_number.is_some());
            new += u32::from(new_number.is_some());
            lines.push(DiffLine { kind, old: old_number, new: new_number, text: text.to_owned() });
        }
        lines
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HunkKind {
    Patch,
    /// Stands in for a whole section that has no reviewable text, such as a binary,
    /// generated, too-large, or rename-only change.
    Synthetic,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalkthroughHunk {
    pub id: String,
    pub index: u32,
    pub kind: HunkKind,
    pub path: String,
    pub section_id: String,
    pub added: u32,
    pub deleted: u32,
    /// Present for [`HunkKind::Patch`].
    pub hunk: Option<PatchHunk>,
    /// Present for [`HunkKind::Synthetic`] when Codiff would show a reason.
    pub summary: Option<String>,
}

pub fn parse_hunk_header(line: &str) -> Option<HunkRange> {
    let captures = HUNK_HEADER.captures(line)?;
    let number = |index: usize, default: u32| {
        captures.get(index).map_or(Some(default), |value| value.as_str().parse().ok())
    };
    Some(HunkRange {
        deletion_start: number(1, 0)?,
        deletion_count: number(2, 1)?,
        addition_start: number(3, 0)?,
        addition_count: number(4, 1)?,
    })
}

pub fn extract_patch_hunks(patch: &str) -> Vec<PatchHunk> {
    let lines: Vec<&str> = patch.split('\n').collect();
    let mut hunks = Vec::new();
    let mut index = 0;
    while index < lines.len() {
        let Some(range) = parse_hunk_header(lines[index]) else {
            index += 1;
            continue;
        };
        let start = index;
        let (mut added, mut deleted) = (0, 0);
        index += 1;
        // A type change, such as a file becoming a symlink, puts two `diff --git` blocks in
        // one patch. A hunk ends at the next block so it doesn't take that block's headers.
        while index < lines.len()
            && parse_hunk_header(lines[index]).is_none()
            && !lines[index].starts_with("diff --git ")
        {
            if lines[index].starts_with('+') {
                added += 1;
            } else if lines[index].starts_with('-') {
                deleted += 1;
            }
            index += 1;
        }
        hunks.push(PatchHunk {
            range,
            header: lines[start].to_owned(),
            patch: lines[start..index].join("\n"),
            added,
            deleted,
        });
    }
    hunks
}

/// Returns the walkthrough hunks of one section in source order.
pub fn section_hunks(file: &ChangedFile, section: &Section) -> Vec<WalkthroughHunk> {
    let patch_hunks = extract_patch_hunks(&section.patch);
    let synthetic = |added, deleted| WalkthroughHunk {
        id: format!("{}:h1", section.id),
        index: 1,
        kind: HunkKind::Synthetic,
        path: file.path.clone(),
        section_id: section.id.clone(),
        added,
        deleted,
        hunk: None,
        summary: section
            .summary
            .clone()
            .or_else(|| file.generated.then(|| generated_summary(&file.path).to_owned())),
    };

    if !patch_hunks.is_empty() && file.generated {
        let added = patch_hunks.iter().map(|hunk| hunk.added).sum();
        let deleted = patch_hunks.iter().map(|hunk| hunk.deleted).sum();
        return vec![synthetic(added, deleted)];
    }
    if !patch_hunks.is_empty() {
        return patch_hunks
            .into_iter()
            .enumerate()
            .map(|(index, hunk)| WalkthroughHunk {
                id: format!("{}:h{}", section.id, index + 1),
                index: index as u32 + 1,
                kind: HunkKind::Patch,
                path: file.path.clone(),
                section_id: section.id.clone(),
                added: hunk.added,
                deleted: hunk.deleted,
                hunk: Some(hunk),
                summary: None,
            })
            .collect();
    }

    let renamed = file.old_path.as_ref().is_some_and(|old_path| *old_path != file.path)
        && file.status == FileStatus::Renamed;
    let needs_synthetic = section.binary
        || section.load_state != LoadState::Ready
        || renamed
        || !section.patch.trim().is_empty();
    if needs_synthetic { vec![synthetic(0, 0)] } else { Vec::new() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hunk_headers_with_default_counts() {
        assert_eq!(
            parse_hunk_header("@@ -3 +4,2 @@ fn main()"),
            Some(HunkRange {
                deletion_start: 3,
                deletion_count: 1,
                addition_start: 4,
                addition_count: 2
            })
        );
        assert_eq!(parse_hunk_header("@@@ -1,2 -1,2 +1,3 @@@"), None);
    }

    #[test]
    fn counts_lines_per_hunk() {
        let patch = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n-a\n+b\n c\n@@ -9 +9,2 @@\n x\n+y\n";
        let hunks = extract_patch_hunks(patch);
        assert_eq!(hunks.len(), 2);
        assert_eq!((hunks[0].added, hunks[0].deleted), (1, 1));
        assert_eq!((hunks[1].added, hunks[1].deleted), (1, 0));
        assert_eq!(hunks[1].patch, "@@ -9 +9,2 @@\n x\n+y\n");
    }

    #[test]
    fn numbers_hunk_lines() {
        let hunk =
            &extract_patch_hunks("@@ -3,3 +3,3 @@\n a\n-b\n+B\n c\n\\ No newline at end of file\n")
                [0];
        let numbers: Vec<_> = hunk
            .lines()
            .iter()
            .map(|line| (line.kind, line.old, line.new, line.text.clone()))
            .collect();
        assert_eq!(
            numbers,
            [
                (LineKind::Context, Some(3), Some(3), "a".into()),
                (LineKind::Deleted, Some(4), None, "b".into()),
                (LineKind::Added, None, Some(4), "B".into()),
                (LineKind::Context, Some(5), Some(5), "c".into()),
            ]
        );
        let added = &extract_patch_hunks("@@ -0,0 +1,2 @@\n+x\n+y\n")[0];
        assert_eq!(added.lines()[0].new, Some(1));
        assert_eq!((added.range.old_start(), added.range.old_end()), (1, 1));
    }

    #[test]
    fn ends_hunks_at_the_next_file_block() {
        let patch = "diff --git a/f b/f\ndeleted file mode 100644\n--- a/f\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\ndiff --git a/f b/f\nnew file mode 120000\n--- /dev/null\n+++ b/f\n@@ -0,0 +1 @@\n+target\n\\ No newline at end of file\n";
        let hunks = extract_patch_hunks(patch);
        assert_eq!(hunks.len(), 2);
        assert_eq!((hunks[0].added, hunks[0].deleted), (0, 2));
        assert_eq!(hunks[0].patch, "@@ -1,2 +0,0 @@\n-a\n-b");
        assert_eq!((hunks[1].added, hunks[1].deleted), (1, 0));
    }

    #[test]
    fn counts_blank_context_lines_without_a_leading_space() {
        // `diff.suppressBlankEmpty` drops the space before an empty context line.
        let hunk = &extract_patch_hunks("@@ -1,3 +1,3 @@\n a\n\n-b\n+B\n")[0];
        let numbers: Vec<_> =
            hunk.lines().iter().map(|line| (line.kind, line.old, line.new)).collect();
        assert_eq!(
            numbers,
            [
                (LineKind::Context, Some(1), Some(1)),
                (LineKind::Context, Some(2), Some(2)),
                (LineKind::Deleted, Some(3), None),
                (LineKind::Added, None, Some(3)),
            ]
        );
    }
}
