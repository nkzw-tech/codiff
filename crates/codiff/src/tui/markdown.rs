use std::sync::Arc;

use pulldown_cmark::{Event, Parser, Tag, TagEnd};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

use super::text::{sanitize, width, wrap};

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Look {
    pub code: bool,
    pub bold: bool,
    pub italic: bool,
    /// Where the text links to.
    pub link: Option<Arc<str>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Part {
    pub text: String,
    pub look: Look,
}

impl Part {
    fn plain(text: String) -> Self {
        Self { text, look: Look::default() }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Shown {
    Text(Vec<Part>),
    Code(String),
}

/// What a line break within a paragraph shows as.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum SoftBreak {
    /// A new line, as GitHub shows a comment.
    NewLine,
    /// A space, as markdown has it.
    #[default]
    Space,
}

/// `text` as lines `cells` wide.
pub fn markdown(text: &str, cells: usize, soft_break: SoftBreak) -> Vec<Shown> {
    let mut writer = Writer { cells, soft_break, ..Writer::default() };
    for event in Parser::new(text) {
        writer.take(event);
    }
    writer.flush();
    writer.lines
}

#[derive(Default)]
struct Writer {
    cells: usize,
    soft_break: SoftBreak,
    /// Where each link being read goes, when it may.
    links: Vec<Option<Arc<str>>>,
    lines: Vec<Shown>,
    line: Vec<Part>,
    pending_marker: Option<String>,
    indents: Vec<String>,
    lists: Vec<Option<u64>>,
    bold: usize,
    italic: usize,
    code_block: bool,
}

fn push(line: &mut Vec<Part>, text: &str, look: Look) {
    match line.last_mut() {
        Some(last) if last.look == look => last.text.push_str(text),
        _ if text.is_empty() => {}
        _ => line.push(Part { text: text.to_owned(), look }),
    }
}

impl Writer {
    fn look(&self) -> Look {
        Look {
            code: false,
            bold: self.bold > 0,
            italic: self.italic > 0,
            link: self.links.last().cloned().flatten(),
        }
    }

    fn indent(&self) -> String {
        self.indents.concat()
    }

    fn text(&mut self, text: &str, look: Look) {
        push(&mut self.line, text, look);
    }

    fn flush(&mut self) {
        if self.line.is_empty() {
            return;
        }
        let rest = self.indent();
        let first = self.pending_marker.take().unwrap_or_else(|| rest.clone());
        let parts = std::mem::take(&mut self.line);
        let room = self.cells.saturating_sub(width(&rest)).max(1);
        for (index, mut line) in wrap_parts(&parts, room).into_iter().enumerate() {
            let prefix = if index == 0 { &first } else { &rest };
            if !prefix.is_empty() {
                line.insert(0, Part::plain(prefix.clone()));
            }
            self.lines.push(Shown::Text(line));
        }
    }

    fn push_marker(&mut self) {
        if let Some(marker) = self.pending_marker.take() {
            self.lines.push(Shown::Text(vec![Part::plain(marker)]));
        }
    }

    fn gap(&mut self) {
        self.flush();
        let blank = matches!(self.lines.last(), Some(Shown::Text(line)) if line.is_empty());
        if self.lists.is_empty() && !self.lines.is_empty() && !blank {
            self.lines.push(Shown::Text(Vec::new()));
        }
    }

    fn take(&mut self, event: Event) {
        match event {
            Event::Start(Tag::Paragraph | Tag::HtmlBlock) => self.gap(),
            Event::End(TagEnd::Paragraph | TagEnd::HtmlBlock) => self.flush(),
            Event::Start(Tag::Heading { .. }) => {
                self.gap();
                self.bold += 1;
            }
            Event::End(TagEnd::Heading(_)) => {
                self.flush();
                self.bold -= 1;
            }
            Event::Start(Tag::BlockQuote(_)) => {
                self.gap();
                self.indents.push("> ".to_owned());
            }
            Event::End(TagEnd::BlockQuote(_)) => {
                self.flush();
                self.indents.pop();
            }
            Event::Start(Tag::CodeBlock(_)) => {
                self.gap();
                self.push_marker();
                self.code_block = true;
            }
            Event::End(TagEnd::CodeBlock) => self.code_block = false,
            Event::Start(Tag::List(start)) => {
                self.gap();
                self.lists.push(start);
            }
            Event::End(TagEnd::List(_)) => {
                self.flush();
                self.lists.pop();
            }
            Event::Start(Tag::Item) => {
                self.flush();
                self.push_marker();
                let marker = match self.lists.last_mut() {
                    Some(Some(number)) => {
                        let marker = format!("{number}. ");
                        *number += 1;
                        marker
                    }
                    _ => "- ".to_owned(),
                };
                self.pending_marker = Some(format!("{}{marker}", self.indent()));
                self.indents.push(" ".repeat(width(&marker)));
            }
            Event::End(TagEnd::Item) => {
                self.flush();
                self.push_marker();
                self.indents.pop();
            }
            // A link shows only its text, which the terminal opens when clicked, so only a
            // secure web address links. Any other could open a file or an app unseen.
            Event::Start(Tag::Link { dest_url, .. } | Tag::Image { dest_url, .. }) => {
                let secure =
                    dest_url.get(..8).is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"));
                self.links.push(secure.then(|| Arc::from(dest_url.as_ref())))
            }
            Event::End(TagEnd::Link | TagEnd::Image) => {
                self.links.pop();
            }
            Event::Start(Tag::Strong) => self.bold += 1,
            Event::End(TagEnd::Strong) => self.bold -= 1,
            Event::Start(Tag::Emphasis) => self.italic += 1,
            Event::End(TagEnd::Emphasis) => self.italic -= 1,
            Event::Text(text) if self.code_block => {
                let indent = self.indent();
                let room = self.cells.saturating_sub(2).max(1);
                for line in text.lines() {
                    for piece in cut(&sanitize(&format!("{indent}{line}")), room) {
                        self.lines.push(Shown::Code(format!("  {piece}")));
                    }
                }
            }
            Event::Text(text) | Event::Html(text) | Event::InlineHtml(text) => {
                let mut lines = text.split('\n').peekable();
                while let Some(line) = lines.next() {
                    self.text(line, self.look());
                    if lines.peek().is_some() {
                        self.flush();
                    }
                }
            }
            Event::Code(code) => {
                let look = Look { code: true, ..self.look() };
                self.text(&code, look);
            }
            Event::SoftBreak if self.soft_break == SoftBreak::NewLine => self.flush(),
            Event::SoftBreak => self.text(" ", self.look()),
            Event::HardBreak => self.flush(),
            Event::Rule => {
                self.gap();
                self.lines.push(Shown::Text(vec![Part::plain("───".to_owned())]));
            }
            _ => {}
        }
    }
}

fn cut(line: &str, cells: usize) -> Vec<String> {
    let mut pieces = vec![String::new()];
    let mut used = 0;
    for character in line.graphemes(true) {
        let size = character.width();
        if used + size > cells && pieces.last().is_some_and(|last| !last.is_empty()) {
            pieces.push(String::new());
            used = 0;
        }
        if let Some(last) = pieces.last_mut() {
            last.push_str(character);
        }
        used += size;
    }
    pieces
}

fn wrap_parts(parts: &[Part], cells: usize) -> Vec<Vec<Part>> {
    // Code's spaces at its ends and in runs are its own, which wrapping must neither
    // break at nor fold, so they stand in as a character it takes for a letter.
    const KEPT_SPACE: char = '\u{E000}';
    let styled: Vec<(char, Look)> = parts
        .iter()
        .flat_map(|part| {
            let text: Vec<char> = sanitize(&part.text).chars().collect();
            let kept = |at: usize| {
                part.look.code
                    && text[at] == ' '
                    && (at == 0
                        || at + 1 == text.len()
                        || text[at - 1] == ' '
                        || text[at + 1] == ' ')
            };
            (0..text.len())
                .map(|at| {
                    let character = if kept(at) { KEPT_SPACE } else { text[at] };
                    (character, part.look.clone())
                })
                .collect::<Vec<_>>()
        })
        .collect();
    let text: String = styled.iter().map(|(character, _)| character).collect();
    let mut at = 0;
    let mut lines = Vec::new();
    for piece in wrap(&text, cells) {
        let mut line: Vec<Part> = Vec::new();
        for character in piece.chars() {
            if character == ' '
                && let Some((_, look)) = styled.get(at).cloned()
            {
                while styled.get(at).is_some_and(|(character, _)| character.is_whitespace()) {
                    at += 1;
                }
                push(&mut line, " ", look);
                continue;
            }
            while styled.get(at).is_some_and(|(other, _)| *other != character) {
                at += 1;
            }
            if let Some((character, look)) = styled.get(at).cloned() {
                let character = if character == KEPT_SPACE { ' ' } else { character };
                push(&mut line, character.encode_utf8(&mut [0; 4]), look);
                at += 1;
            }
        }
        lines.push(line);
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shown(text: &str, cells: usize) -> Vec<String> {
        markdown(text, cells, SoftBreak::Space)
            .into_iter()
            .map(|line| match line {
                Shown::Code(code) => format!("|{code}"),
                Shown::Text(parts) => parts
                    .iter()
                    .map(|part| {
                        let mut text = part.text.clone();
                        if part.look.code {
                            text = format!("`{text}`");
                        }
                        if part.look.italic {
                            text = format!("_{text}_");
                        }
                        if part.look.bold {
                            text = format!("*{text}*");
                        }
                        if let Some(link) = &part.look.link {
                            text = format!("<{text}|{link}>");
                        }
                        text
                    })
                    .collect(),
            })
            .collect()
    }

    #[test]
    fn a_link_shows_its_text_and_keeps_where_it_goes() {
        assert_eq!(
            shown(
                "See [the repro](https://e.com/r), <https://e.com/a>, and ![shot](https://e.com/s.png).",
                200
            ),
            [
                "See <the repro|https://e.com/r>, <https://e.com/a|https://e.com/a>, and <shot|https://e.com/s.png>."
            ]
        );
    }

    #[test]
    fn only_a_secure_web_address_links() {
        assert_eq!(
            shown(
                "[a](https://e.com) [b](HTTPS://e.com) [c](http://e.com) [d](file:///etc) [e](vscode://x) [f](rel/path)",
                200
            ),
            ["<a|https://e.com> <b|HTTPS://e.com> c d e f"]
        );
    }

    #[test]
    fn reads_headings_paragraphs_lists_and_code_blocks() {
        assert_eq!(
            shown(
                "## Why\nRun `cargo test -q` first.\n**very long bold text**\n\n```rust\nfn x() {\n\trun();\n}\n```\n- one\n  - two\n3. three\n\n> quoted *here*",
                12
            ),
            [
                "*Why*",
                "",
                "Run `cargo`",
                "`test -q`",
                "first. *very*",
                "*long bold*",
                "*text*",
                "",
                "|  fn x() {",
                "|      run();",
                "|  }",
                "",
                "- one",
                "  - two",
                "",
                "3. three",
                "",
                "> quoted",
                "> _here_",
            ]
        );
    }

    #[test]
    fn items_keep_their_markers_with_blank_lines_between_them() {
        assert_eq!(
            shown("1. First\n\n2. Second\n   more\n\n- \n- ```\n  code\n  ```\n- - nested", 20),
            ["1. First", "2. Second more", "", "- ", "- ", "|    code", "- ", "  - nested"]
        );
    }

    #[test]
    fn keeps_what_commonmark_takes_as_it_is() {
        assert_eq!(
            shown("2 ** 10 + 3 ** 2, 2**10, and a **b** c", 60),
            ["2 ** 10 + 3 ** 2, 2**10, and a *b* c"]
        );
        assert_eq!(
            shown(r"`\*` and `\\srv`, `**kwargs`, `` `name` ``", 60),
            [r"`\*` and `\\srv`, `**kwargs`, ``name``"]
        );
        assert_eq!(shown("# Pass `**kwargs`", 30), ["*Pass **`**kwargs`*"]);
        assert_eq!(shown("Set it to ` `, or `a  b`.", 40), ["Set it to ` `, or `a  b`."]);
    }

    #[test]
    fn wraps_by_what_shows() {
        assert_eq!(shown("abcd**efgh**", 5), ["abcd*e*", "*fgh*"]);
        assert_eq!(shown("ab `cd` ef", 8), ["ab `cd` ef"]);
        assert_eq!(shown("a   b", 10), ["a b"]);
        assert_eq!(
            shown("<pre>\nfirst\nsecond\n</pre>", 30),
            ["<pre>", "first", "second", "</pre>"]
        );
    }

    #[test]
    fn code_blocks_keep_their_text_and_fences() {
        assert_eq!(shown("```\n0123456789abcdef\n```", 12), ["|  0123456789", "|  abcdef"]);
        assert_eq!(shown("~~~\n`x` and **y**\n~~~", 20), ["|  `x` and **y**"]);
        assert_eq!(shown("````\n```\nin\n````\nout", 20), ["|  ```", "|  in", "", "out"]);
        assert_eq!(
            shown("```py\ns = \"\"\"\n    ```\n\"\"\"\n```\nafter", 30),
            ["|  s = \"\"\"", "|      ```", "|  \"\"\"", "", "after"]
        );
    }
}
