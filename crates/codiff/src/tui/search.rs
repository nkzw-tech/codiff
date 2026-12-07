//! Finds text in the diff, as Codiff's search does: in each file's path and in every
//! line of its hunks, ignoring case, and in a walkthrough's prose too.

use std::ops::Range;

use codiff_core::hunks::LineKind;
use codiff_core::repo::ChangedFile;

use super::rows::{Hunk, Row, Rows, card_title, file_title};

#[derive(Debug, Default)]
pub struct Search {
    pub query: String,
    pub found: Vec<Found>,
    pub current: usize,
}

/// A line with matches, which Codiff counts and moves between as one: its row, the side
/// of a split row it is on, and where each match is in its text, or in the title of the
/// file's header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub row: usize,
    pub old_side: bool,
    pub at: Vec<Range<usize>>,
}

impl Search {
    pub fn is_blank(&self) -> bool {
        self.query.trim().is_empty()
    }

    /// The query as it matches: without the spaces around it, and in lowercase.
    pub fn needle(&self) -> Vec<char> {
        lowercase(self.query.trim()).map(|(_, letter)| letter).collect()
    }

    /// Finds the matches in the rows on screen, keeping the current one in range. A line
    /// both sides of a split row show is counted once, on its new side, so the count is
    /// the same in either style.
    pub fn find_in(&mut self, rows: &Rows, files: &[ChangedFile]) {
        let needle = self.needle();
        let mut found = Vec::new();
        if !needle.is_empty() {
            for (row, shown) in rows.rows.iter().enumerate() {
                let mut take = |text: &str, old_side: bool| {
                    let at = find(text, &needle);
                    if !at.is_empty() {
                        found.push(Found { row, old_side, at });
                    }
                };
                match shown {
                    Row::File(index) => take(&file_title(&files[*index]), false),
                    Row::Card { file, section, .. } => {
                        take(&card_title(&files[*file], *section), false)
                    }
                    // Prose shows without the backticks around its code spans.
                    Row::Prose(text) => take(&text.replace('`', ""), false),
                    Row::Line(line) => take(&line.line.text, line.line.kind == LineKind::Deleted),
                    Row::Pair(old, new) => {
                        if let Some(old) =
                            old.as_ref().filter(|old| old.line.kind == LineKind::Deleted)
                        {
                            take(&old.line.text, true);
                        }
                        if let Some(new) = new {
                            take(&new.line.text, false);
                        }
                    }
                    _ => {}
                }
            }
        }
        self.found = found;
        self.current = self.current.min(self.found.len().saturating_sub(1));
    }

    pub fn on_row(&self, row: usize) -> impl Iterator<Item = (&Found, bool)> {
        let first = self.found.partition_point(|found| found.row < row);
        self.found[first..]
            .iter()
            .take_while(move |found| found.row == row)
            .enumerate()
            .map(move |(at, found)| (found, first + at == self.current))
    }
}

pub fn in_file(needle: &[char], file: &ChangedFile, code: &[Vec<Hunk>]) -> bool {
    contains(&file_title(file), needle) || in_hunks(needle, code.iter().flatten())
}

pub fn in_hunks<'a>(needle: &[char], hunks: impl IntoIterator<Item = &'a Hunk>) -> bool {
    hunks.into_iter().flat_map(|hunk| &hunk.lines).any(|line| contains(&line.line.text, needle))
}

fn contains(text: &str, needle: &[char]) -> bool {
    !needle.is_empty()
        && text.char_indices().any(|(at, _)| {
            lowercase(&text[at..])
                .map(|(_, letter)| letter)
                .take(needle.len())
                .eq(needle.iter().copied())
        })
}

fn lowercase(text: &str) -> impl Iterator<Item = (usize, char)> + '_ {
    text.char_indices().map(|(at, letter)| (at, letter.to_lowercase().next().unwrap_or(letter)))
}

fn find(text: &str, needle: &[char]) -> Vec<Range<usize>> {
    if needle.is_empty() {
        return Vec::new();
    }
    let letters: Vec<(usize, char)> = lowercase(text).collect();
    let mut found = Vec::new();
    let mut at = 0;
    while at + needle.len() <= letters.len() {
        if letters[at..at + needle.len()].iter().map(|(_, letter)| letter).eq(needle) {
            let end = letters.get(at + needle.len()).map_or(text.len(), |(end, _)| *end);
            found.push(letters[at].0..end);
            at += needle.len();
        } else {
            at += 1;
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_every_match_ignoring_case_by_where_it_is() {
        let at = |text: &str, needle: &str| -> Vec<(usize, usize)> {
            let needle: Vec<char> = needle.chars().collect();
            find(text, &needle).into_iter().map(|range| (range.start, range.end)).collect()
        };
        assert_eq!(at("xAbabab", "ab"), [(1, 3), (3, 5), (5, 7)]);
        assert_eq!(at("éAB", "ab"), [(2, 4)], "by byte, after a letter of two");
        assert_eq!(at("aaa", "aa"), [(0, 2)], "matches don't overlap");
        assert!(at("abc", "").is_empty());
        // A letter whose lowercase is two letters stays one, so ranges stay on the text.
        assert_eq!(at("İx", "i"), [(0, 2)]);
        assert!(contains("xAbab", &['a', 'b']) && !contains("bca", &['a', 'b']));
    }
}
