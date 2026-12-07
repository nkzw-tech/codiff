//! Terminal-safe text: file content with control characters replaced, measured and cut
//! in terminal cells.

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

/// Replaces tabs and control characters so file content can't move the cursor or
/// send escape sequences to the terminal.
pub fn sanitize(text: &str) -> String {
    let text = text.strip_suffix('\r').unwrap_or(text);
    let mut out = String::with_capacity(text.len());
    for character in text.chars() {
        let (shown, count) = shown(character);
        out.extend(&shown[..count]);
    }
    out
}

/// What one character of file content looks like on screen: a tab becomes four
/// spaces and any other control character, including a carriage return inside a
/// line, becomes `·`.
pub fn shown(character: char) -> ([char; 4], usize) {
    match character {
        '\t' => ([' '; 4], 4),
        character if character.is_control() => (['·'; 4], 1),
        character => ([character; 4], 1),
    }
}

/// `text` for a message printed to the terminal, with control characters other than
/// line breaks and tabs written out, such as `\u{1b}`, so text from a file or another
/// program can't send escape sequences.
pub fn printable(text: &str) -> String {
    text.chars()
        .map(|character| match character {
            '\n' | '\t' => character.to_string(),
            character if character.is_control() => character.escape_default().to_string(),
            character => character.to_string(),
        })
        .collect()
}

/// The number of terminal cells `text` takes. Characters joined into one, such as an
/// emoji with a skin tone, take the cells of one, as ratatui draws them.
pub fn width(text: &str) -> usize {
    text.graphemes(true).map(UnicodeWidthStr::width).sum()
}

/// Cuts `text` to `width` terminal cells and pads it with spaces to exactly that width.
pub fn fit(text: &str, width: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    for character in text.graphemes(true) {
        let cells = character.width();
        if used + cells > width {
            break;
        }
        out.push_str(character);
        used += cells;
    }
    out.extend(std::iter::repeat_n(' ', width - used));
    out
}

/// Breaks `text` into lines of at most `cells` cells at spaces. Each line of `text`
/// starts a new paragraph, and a word longer than a line is cut.
pub fn wrap(text: &str, cells: usize) -> Vec<String> {
    let cells = cells.max(1);
    let mut lines = Vec::new();
    for paragraph in text.lines() {
        let first = lines.len();
        let mut line = String::new();
        for word in paragraph.split_whitespace() {
            let word = sanitize(word);
            let needed =
                if line.is_empty() { width(&word) } else { width(&line) + 1 + width(&word) };
            if needed > cells && !line.is_empty() {
                lines.push(std::mem::take(&mut line));
            }
            if !line.is_empty() {
                line.push(' ');
            }
            line.push_str(&word);
            while width(&line) > cells {
                let mut cut = fit(&line, cells).trim_end().len();
                // A character wider than the whole line still takes a line of its own.
                if cut == 0 {
                    cut = line.graphemes(true).next().map_or(line.len(), str::len);
                }
                lines.push(line[..cut].to_owned());
                line = line[cut..].to_owned();
            }
        }
        // An empty paragraph keeps its blank line, but a cut that ended a line adds none.
        if !line.is_empty() || lines.len() == first {
            lines.push(line);
        }
    }
    lines
}

/// Breaks text being typed into lines of at most `cells` cells at any character, so its
/// spaces stay as typed and the cursor goes where the next character will. Each line
/// break starts a line, and a full last line has an empty one after it for the cursor.
pub fn break_lines(text: &str, cells: usize) -> Vec<String> {
    let cells = cells.max(1);
    let mut lines = Vec::new();
    let mut used = 0;
    for paragraph in text.split('\n') {
        let mut line = String::new();
        used = 0;
        for character in sanitize(paragraph).graphemes(true) {
            let cells_of = character.width();
            if used + cells_of > cells && !line.is_empty() {
                lines.push(std::mem::take(&mut line));
                used = 0;
            }
            line.push_str(character);
            used += cells_of;
        }
        lines.push(line);
    }
    if used >= cells {
        lines.push(String::new());
    }
    lines
}

/// `text` cut to its last `cells` terminal cells, starting with `…` when it was cut.
pub fn keep_end(text: &str, cells: usize) -> String {
    if width(text) <= cells {
        return text.to_owned();
    }
    let mut kept: Vec<&str> = Vec::new();
    let mut used = 1;
    for character in text.graphemes(true).rev() {
        let wide = character.width();
        if used + wide > cells {
            break;
        }
        kept.push(character);
        used += wide;
    }
    std::iter::once("…").chain(kept.into_iter().rev()).collect()
}

/// Edits a line of text with a key, a plain character typed or Backspace, and says whether
/// the text changed.
pub fn edit_line(text: &mut String, key: KeyEvent) -> bool {
    match key.code {
        KeyCode::Backspace => text.pop().is_some(),
        KeyCode::Char(character)
            if !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER) =>
        {
            text.push(character);
            true
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_text_breaks_at_any_character_and_keeps_its_spaces() {
        assert_eq!(break_lines("ab cd", 3), ["ab ", "cd"]);
        assert_eq!(break_lines("🙂🙃😉", 4), ["🙂🙃", "😉"]);
        assert_eq!(break_lines("a\n", 3), ["a", ""]);
        assert_eq!(break_lines("abc", 3), ["abc", ""]);
    }

    #[test]
    fn fits_and_measures_by_cells() {
        assert_eq!(fit("🙂🙃😉", 5), "🙂🙃 ");
        assert_eq!(wrap("one two three four", 9), ["one two", "three", "four"]);
        assert_eq!(wrap("first\n\nsecond", 20), ["first", "", "second"]);
        assert_eq!(wrap("abcdefghij", 4), ["abcd", "efgh", "ij"]);
        assert_eq!(wrap("🙂🙃", 1), ["🙂", "🙃"], "a character wider than the line still moves on");
        assert_eq!(width(&sanitize("\tx\u{1b}")), 6);
    }

    #[test]
    fn joined_characters_take_the_cells_the_terminal_gives_them() {
        // A thumb with a skin tone, a family, and a heart drawn as an emoji.
        let (thumb, family, heart) = ("👍🏽", "👨\u{200d}👩\u{200d}👧", "❤\u{fe0f}");
        for joined in [thumb, family, heart] {
            assert_eq!(width(joined), 2, "{joined:?}");
        }
        assert_eq!(fit(&format!("{thumb}a"), 4), format!("{thumb}a "));
        assert_eq!(fit(&format!("{heart}{heart}"), 3), format!("{heart} "));
        assert_eq!(keep_end(&format!("ab{family}"), 3), format!("…{family}"));
        assert_eq!(break_lines(&format!("{thumb}{thumb}"), 2), [thumb, thumb, ""]);
        assert_eq!(wrap(&format!("{thumb}{heart}"), 1), [thumb, heart]);
    }
}
