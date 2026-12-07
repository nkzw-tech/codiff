//! Syntax colors, word-level change marks, and the diff palette for dark and light
//! terminals.

use std::ops::Range;
use std::path::Path;
use std::sync::LazyLock;

use ratatui::style::Color;
use similar::{ChangeTag, TextDiff};
use syntect::easy::HighlightLines;
use syntect::highlighting::Theme;
use syntect::parsing::{SyntaxReference, SyntaxSet};
use two_face::theme::{EmbeddedLazyThemeSet, EmbeddedThemeName};

static SYNTAXES: LazyLock<SyntaxSet> = LazyLock::new(two_face::syntax::extra_newlines);
static THEMES: LazyLock<EmbeddedLazyThemeSet> = LazyLock::new(two_face::theme::extra);

/// Below this similarity two paired lines count as rewritten, and marking their
/// changed words would only add noise.
const MIN_WORD_SIMILARITY: f32 = 0.5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Dark,
    Light,
}

impl Mode {
    /// Asks the terminal for its colors, and assumes dark when it doesn't answer.
    pub fn detect() -> Self {
        match terminal_colorsaurus::theme_mode(terminal_colorsaurus::QueryOptions::default()) {
            Ok(terminal_colorsaurus::ThemeMode::Light) => Mode::Light,
            _ => Mode::Dark,
        }
    }
}

/// Colors of changed lines, tuned for the terminal background.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Palette {
    pub added_sign: Color,
    pub deleted_sign: Color,
    pub added_line: Color,
    pub deleted_line: Color,
    pub added_word: Color,
    pub deleted_word: Color,
    /// The band behind file and card headers.
    pub header: Color,
}

impl Palette {
    pub fn new(mode: Mode) -> Self {
        let rgb = |value: u32| Color::Rgb((value >> 16) as u8, (value >> 8) as u8, value as u8);
        match mode {
            Mode::Dark => Self {
                added_sign: rgb(0x3fb950),
                deleted_sign: rgb(0xf85149),
                added_line: rgb(0x12261e),
                deleted_line: rgb(0x2d1214),
                added_word: rgb(0x1e5a37),
                deleted_word: rgb(0x6e1e24),
                header: rgb(0x2a2a2a),
            },
            Mode::Light => Self {
                added_sign: rgb(0x1a7f37),
                deleted_sign: rgb(0xcf222e),
                added_line: rgb(0xe6ffec),
                deleted_line: rgb(0xffebe9),
                added_word: rgb(0xabf2bc),
                deleted_word: rgb(0xffc1c0),
                header: rgb(0xeeeeee),
            },
        }
    }
}

/// Foreground colors by byte range of one line.
pub type LineColors = Vec<(Range<usize>, Color)>;

pub struct Highlighter {
    theme: &'static Theme,
}

impl Highlighter {
    pub fn new(mode: Mode) -> Self {
        let name = match mode {
            Mode::Dark => EmbeddedThemeName::OneHalfDark,
            Mode::Light => EmbeddedThemeName::Github,
        };
        Self { theme: THEMES.get(name) }
    }

    /// Colors consecutive lines of one file, carrying parser state from line to line so
    /// a block comment or string that spans lines keeps its color. Unknown file types
    /// get no colors.
    pub fn lines<'a>(
        &self,
        path: &str,
        lines: impl IntoIterator<Item = &'a str>,
    ) -> Vec<LineColors> {
        let Some(syntax) = syntax_for(path) else {
            return lines.into_iter().map(|_| Vec::new()).collect();
        };
        let mut highlighter = HighlightLines::new(syntax, self.theme);
        lines
            .into_iter()
            .map(|line| {
                let with_newline = format!("{line}\n");
                let Ok(regions) = highlighter.highlight_line(&with_newline, &SYNTAXES) else {
                    return Vec::new();
                };
                let mut start = 0;
                let mut colors: LineColors = Vec::new();
                for (style, text) in regions {
                    let end = (start + text.len()).min(line.len());
                    if start < end {
                        let color = style.foreground;
                        let color = Color::Rgb(color.r, color.g, color.b);
                        // Neighbors of one color, such as a word and the space after it,
                        // keep one range.
                        match colors.last_mut() {
                            Some((range, last)) if *last == color && range.end == start => {
                                range.end = end;
                            }
                            _ => colors.push((start..end, color)),
                        }
                    }
                    start += text.len();
                }
                colors
            })
            .collect()
    }
}

fn syntax_for(path: &str) -> Option<&'static SyntaxReference> {
    let path = Path::new(path);
    let name = path.file_name()?.to_str()?;
    let by_extension = path
        .extension()
        .and_then(|extension| SYNTAXES.find_syntax_by_extension(extension.to_str()?));
    // Sublime syntaxes list names such as `Makefile` among their extensions.
    by_extension.or_else(|| SYNTAXES.find_syntax_by_extension(name))
}

/// The byte ranges of words that differ between a deleted line and the added line
/// paired with it, or nothing when the lines are mostly rewritten.
pub fn changed_words(old: &str, new: &str) -> (Vec<Range<usize>>, Vec<Range<usize>>) {
    let diff = TextDiff::from_unicode_words(old, new);
    if diff.ratio() < MIN_WORD_SIMILARITY {
        return (Vec::new(), Vec::new());
    }
    let (mut old_at, mut new_at) = (0, 0);
    let (mut old_ranges, mut new_ranges): (Vec<Range<usize>>, Vec<Range<usize>>) =
        (Vec::new(), Vec::new());
    let push = |ranges: &mut Vec<Range<usize>>, range: Range<usize>| match ranges.last_mut() {
        Some(last) if last.end == range.start => last.end = range.end,
        _ => ranges.push(range),
    };
    for change in diff.iter_all_changes() {
        let length = change.value().len();
        match change.tag() {
            ChangeTag::Equal => {
                old_at += length;
                new_at += length;
            }
            ChangeTag::Delete => {
                push(&mut old_ranges, old_at..old_at + length);
                old_at += length;
            }
            ChangeTag::Insert => {
                push(&mut new_ranges, new_at..new_at + length);
                new_at += length;
            }
        }
    }
    (old_ranges, new_ranges)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colors_known_languages_and_carries_state_across_lines() {
        let highlighter = Highlighter::new(Mode::Dark);
        let rust = highlighter
            .lines("src/main.rs", ["fn main() {", "    /* open", "    still a comment */", "}"]);
        assert!(rust[0].len() > 1, "a keyword and a name get different colors");
        let comment = rust[1].last().unwrap().1;
        assert_eq!(rust[2][0].1, comment, "the block comment keeps its color on the next line");

        assert!(
            highlighter.lines("web/App.tsx", ["const a = <div />;"])[0].len() > 1,
            "TSX is known"
        );
        assert!(
            highlighter.lines("Makefile", ["all:", "\techo hi"])[0].len() > 1,
            "file names work too"
        );
        assert!(highlighter.lines("notes.unknown", ["plain"])[0].is_empty());
    }

    #[test]
    fn marks_changed_words_of_similar_lines() {
        let (old, new) = changed_words("let total = price * 2;", "let total = price * quantity;");
        assert_eq!(
            (
                &"let total = price * 2;"[old[0].clone()],
                &"let total = price * quantity;"[new[0].clone()]
            ),
            ("2", "quantity")
        );
        assert_eq!(
            changed_words("fn a() {}", "struct Completely { different: u8 }"),
            (Vec::new(), Vec::new())
        );
    }
}
