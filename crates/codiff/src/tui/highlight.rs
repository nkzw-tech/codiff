//! Syntax colors, word-level change marks, and the diff palette for dark and light
//! terminals.

use std::io::Cursor;
use std::ops::Range;
use std::path::Path;
use std::sync::LazyLock;

use ratatui::style::{Color, Modifier, Style};
use similar::{ChangeTag, TextDiff};
use syntect::easy::HighlightLines;
use syntect::highlighting::{self, FontStyle, Theme, ThemeSet};
use syntect::parsing::{SyntaxReference, SyntaxSet};

static SYNTAXES: LazyLock<SyntaxSet> = LazyLock::new(two_face::syntax::extra_newlines);
static LICHT: LazyLock<Theme> = LazyLock::new(|| {
    ThemeSet::load_from_reader(&mut Cursor::new(include_bytes!(
        "../../../../core/themes/Licht.tmTheme"
    )))
    .expect("bundled Licht theme")
});
static DUNKEL: LazyLock<Theme> = LazyLock::new(|| {
    ThemeSet::load_from_reader(&mut Cursor::new(include_bytes!(
        "../../../../core/themes/Dunkel.tmTheme"
    )))
    .expect("bundled Dunkel theme")
});

fn terminal_color(color: highlighting::Color) -> Color {
    Color::Rgb(color.r, color.g, color.b)
}

/// Below this similarity two paired lines count as rewritten, and marking their
/// changed words would only add noise.
const MIN_WORD_SIMILARITY: f32 = 0.5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Dark,
    Light,
}

impl Mode {
    fn theme(self) -> &'static Theme {
        match self {
            Self::Light => &LICHT,
            Self::Dark => &DUNKEL,
        }
    }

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
    pub code: Style,
    pub added_sign: Color,
    pub deleted_sign: Color,
    pub added_line: Color,
    pub deleted_line: Color,
    pub added_word: Color,
    pub deleted_word: Color,
    /// The band behind file and card headers.
    pub header: Color,
    pub selection: Color,
    pub muted: Color,
    pub reference: Color,
    pub focus: Color,
    pub search_match: Style,
}

impl Palette {
    pub fn bar(&self) -> Style {
        self.code.bg(self.header)
    }

    pub fn selected(&self) -> Style {
        self.code.bg(self.selection).remove_modifier(Modifier::DIM)
    }

    pub fn found(&self, current: bool) -> Style {
        if current { self.search_match } else { Style::new().add_modifier(Modifier::UNDERLINED) }
    }

    pub fn new(mode: Mode) -> Self {
        let settings = &mode.theme().settings;
        let code = Style::new()
            .fg(terminal_color(settings.foreground.expect("bundled theme foreground")))
            .bg(terminal_color(settings.background.expect("bundled theme background")));
        // The desktop's diff signs use --diff-addition/deletion (App.css).
        // Pierre mixes its diff colors into the code background in Lab (12% light,
        // 20% dark), then overlays changed words (15% light, 20% dark).
        let rgb = Color::from_u32;
        match mode {
            Mode::Dark => Self {
                code,
                added_sign: rgb(0x6fd094),
                deleted_sign: rgb(0xee7e7e),
                added_line: rgb(0x243425),
                deleted_line: rgb(0x3e2522),
                added_word: rgb(0x305234),
                deleted_word: rgb(0x65322f),
                header: rgb(0x2a2a2a),
                selection: rgb(0x24374f),
                muted: rgb(0xa8afb8),
                reference: rgb(0xeb9a3d),
                focus: rgb(0x90baff),
                search_match: Style::new().bg(rgb(0x5e542f)).fg(rgb(0xffedb0)),
            },
            Mode::Light => Self {
                code,
                added_sign: rgb(0x1f7a44),
                deleted_sign: rgb(0xb8312f),
                added_line: rgb(0xe9f7e7),
                deleted_line: rgb(0xffe9e3),
                added_word: rgb(0xc8eed0),
                deleted_word: rgb(0xffcdca),
                header: rgb(0xeeeeee),
                selection: rgb(0xdfeefb),
                muted: rgb(0x596571),
                reference: rgb(0x9d550b),
                focus: rgb(0x285cac),
                search_match: Style::new().bg(rgb(0xffe792)).fg(rgb(0x41320d)),
            },
        }
    }
}

/// Syntax foreground and font style by byte range of one line.
pub type LineColors = Vec<(Range<usize>, Style)>;

pub struct Highlighter {
    theme: &'static Theme,
}

impl Highlighter {
    pub fn new(mode: Mode) -> Self {
        Self { theme: mode.theme() }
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
                        let mut token = Style::new().fg(terminal_color(style.foreground));
                        for (font, modifier) in [
                            (FontStyle::BOLD, Modifier::BOLD),
                            (FontStyle::ITALIC, Modifier::ITALIC),
                            (FontStyle::UNDERLINE, Modifier::UNDERLINED),
                        ] {
                            if style.font_style.contains(font) {
                                token = token.add_modifier(modifier);
                            }
                        }
                        // Neighbors of one style, such as a word and the space after it,
                        // keep one range.
                        match colors.last_mut() {
                            Some((range, last)) if *last == token && range.end == start => {
                                range.end = end;
                            }
                            _ => colors.push((start..end, token)),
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
    fn uses_the_bat_theme_colors_and_font_styles() {
        let source = r#"let s = "hello\n"; // comment"#;
        for (mode, keyword, string) in
            [(Mode::Light, 0xc56e0e, 0x00a33f), (Mode::Dark, 0xeb9a3d, 0x52ce81)]
        {
            let lines = Highlighter::new(mode).lines("main.rs", [source]);
            for (token, color, bold) in [
                ("let", keyword, false),
                ("hello", string, false),
                (r"\n", string, true),
                ("comment", 0x919191, false),
            ] {
                let start = source.find(token).unwrap();
                let (_, style) = lines[0].iter().find(|(range, _)| range.contains(&start)).unwrap();
                assert_eq!(style.fg, Some(Color::from_u32(color)), "{mode:?} {token}");
                assert_eq!(style.add_modifier.contains(Modifier::BOLD), bold, "{mode:?} {token}");
            }
        }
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
