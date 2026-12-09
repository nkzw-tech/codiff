//! Review comments of a pull request, the reviewer's drafts, the agent's answers, and the
//! rows that show them under their lines.

use std::collections::{HashMap, HashSet};

use codiff_core::hunks::{DiffLine, LineKind};
use codiff_core::repo::pull_request::{NewComment, ReviewComment};
use codiff_core::repo::{ChangedFile, SectionKind};

use super::app::{Asked, Purpose};
use super::markdown::{Shown, SoftBreak, markdown};
use super::rows::{CardLine, Code, CodeLine, Hunk, Row, Rows, side_cells};
use super::text::{break_lines, wrap};

/// What a card's lines start with, under the line they are about.
pub const CARD_BAR: &str = "  ┃ ";

/// A reviewer's draft, shared with the desktop app until submitted or deleted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Draft {
    pub id: u64,
    pub shared_id: String,
    pub section_id: String,
    pub start: Option<(u32, bool)>,
    pub posting: bool,
    pub head_sha: Option<String>,
    pub base_sha: Option<String>,
    pub path: String,
    pub line: u32,
    pub old_side: bool,
    /// The code of the line when the draft was written, which tells whether a later
    /// version of the review still has it there.
    pub text: String,
    pub body: String,
    /// The kind of section a local review's draft is on, since a staged and an unstaged
    /// change may have the same line. A pull request has one section.
    pub section: Option<SectionKind>,
}

impl Draft {
    /// The comment to post for the draft.
    pub fn comment(&self) -> NewComment {
        NewComment {
            path: self.path.clone(),
            line: self.line,
            old_side: self.old_side,
            start: self.start,
            body: self.body.clone(),
        }
    }

    pub fn label(&self) -> String {
        let side = if self.old_side { " (old)" } else { "" };
        format!("{}:{}{side}", self.path, self.line)
    }
}

#[derive(Default)]
pub struct Drafts {
    pub drafts: Vec<Draft>,
}

impl Drafts {
    /// The drafts with something in them, which are the ones to send.
    pub fn written(&self) -> impl Iterator<Item = &Draft> {
        self.drafts.iter().filter(|draft| !draft.body.trim().is_empty())
    }

    pub fn get(&self, id: u64) -> Option<&Draft> {
        self.drafts.iter().find(|draft| draft.id == id)
    }

    pub fn add(&mut self, mut draft: Draft) -> u64 {
        draft.id = self.drafts.iter().map(|draft| draft.id).max().unwrap_or(0) + 1;
        let id = draft.id;
        self.drafts.push(draft);
        id
    }

    pub fn sent(&mut self, sent: &Draft) {
        self.drafts.retain(|kept| kept != sent);
    }

    pub fn remove(&mut self, id: u64) {
        self.drafts.retain(|draft| draft.id != id);
    }
}

/// What a comment row belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CommentRef {
    /// A review thread, by the index of its first comment.
    Thread(usize),
    Draft(u64),
    /// A question to the agent and its answer, by the question's id.
    Answer(u64),
    Input,
}

/// What the cards under the lines show.
pub struct Cards<'a> {
    pub comments: &'a [ReviewComment],
    pub threads: &'a [Thread],
    pub drafts: &'a Drafts,
    pub answers: &'a [Asked],
    /// The agent that answers, as the cards name it.
    pub agent: &'a str,
    pub composing: Option<(&'a Purpose, &'a str)>,
    pub author: &'a str,
}

/// A review thread: its first comment and the replies to it, by index.
pub struct Thread {
    pub first: usize,
    pub replies: Vec<usize>,
}

/// Groups comments into threads, in the order their first comments came.
pub fn threads(comments: &[ReviewComment]) -> Vec<Thread> {
    let ids: HashSet<u64> = comments.iter().map(|comment| comment.id).collect();
    let mut threads: Vec<Thread> = Vec::new();
    for (index, comment) in comments.iter().enumerate() {
        match comment.in_reply_to.filter(|id| ids.contains(id)) {
            Some(parent) => {
                if let Some(thread) =
                    threads.iter_mut().find(|thread| comments[thread.first].id == parent)
                {
                    thread.replies.push(index);
                }
            }
            None => threads.push(Thread { first: index, replies: Vec::new() }),
        }
    }
    threads
}

/// The cells a card's text takes on its side: the diff's less the card's bar, or a guess
/// before the first frame.
pub fn card_cells(wrap_width: u16, old_side: Option<bool>) -> usize {
    let full = match wrap_width {
        0 => 80,
        width => usize::from(width),
    };
    side_cells(full, old_side).saturating_sub(super::text::width(CARD_BAR)).max(1)
}

/// The lines of a card `width` cells wide, as Codiff shows them: each comment with who
/// wrote it above all of its text, the comments of a thread apart, and an answer with
/// the agent above it.
pub fn card(cards: &Cards, reference: CommentRef, width: usize) -> Vec<(String, CardLine)> {
    let text = |body: &str, soft_break: SoftBreak| -> Vec<(String, CardLine)> {
        markdown(body, width, soft_break)
            .into_iter()
            .map(|line| match line {
                Shown::Code(code) => (code, CardLine::Code),
                Shown::Text(parts) => {
                    let text = parts.iter().map(|part| part.text.as_str()).collect();
                    (text, CardLine::Text(parts))
                }
            })
            .collect()
    };
    let said = |author: &str, body: &str| {
        std::iter::once((author.to_owned(), CardLine::Author)).chain(text(body, SoftBreak::NewLine))
    };
    match reference {
        CommentRef::Thread(index) => {
            let thread = &cards.threads[index];
            let mut card = Vec::new();
            for index in std::iter::once(thread.first).chain(thread.replies.iter().copied()) {
                if !card.is_empty() {
                    card.push((String::new(), CardLine::Gap));
                }
                let comment = &cards.comments[index];
                card.extend(said(&comment.author, &comment.body));
            }
            card
        }
        CommentRef::Draft(id) => cards
            .drafts
            .get(id)
            .map(|draft| {
                let state = if draft.posting { "sending" } else { "draft" };
                said(&format!("{} · {state}", cards.author), &draft.body).collect()
            })
            .unwrap_or_default(),
        CommentRef::Input => {
            let Some((_, typed)) = cards.composing else {
                return Vec::new();
            };
            std::iter::once((cards.author.to_owned(), CardLine::Author))
                .chain(break_lines(typed, width).into_iter().map(|line| (line, CardLine::Input)))
                .collect()
        }
        CommentRef::Answer(id) => {
            let Some(asked) = cards.answers.iter().find(|asked| asked.id == id) else {
                return Vec::new();
            };
            // A question about a line shows as asked, and one about a draft is the draft.
            let mut card: Vec<(String, CardLine)> = Vec::new();
            if asked.draft.is_none() {
                card.push((cards.author.to_owned(), CardLine::Author));
                card.extend(
                    wrap(&asked.question, width).into_iter().map(|line| (line, CardLine::Question)),
                );
            }
            card.push((format!("◆ {}", cards.agent), CardLine::Agent));
            match &asked.answer {
                None => card.push((format!("Waiting for {}…", cards.agent), CardLine::Waiting)),
                Some(Ok(reply)) => card.extend(text(reply, SoftBreak::Space)),
                Some(Err(error)) => {
                    card.extend(wrap(error, width).into_iter().map(|line| (line, CardLine::Failed)))
                }
            }
            card
        }
    }
}

/// The lines of a row a comment can sit under: the old side's line number unless the
/// line was added, and the new side's unless it was deleted.
fn anchors(line: &DiffLine, old: bool) -> Option<(bool, u32)> {
    match old {
        true if line.kind != LineKind::Added => line.old.map(|number| (true, number)),
        false if line.kind != LineKind::Deleted => line.new.map(|number| (false, number)),
        _ => None,
    }
}

fn on_line(code_line: &CodeLine, old_side: bool, line: u32) -> bool {
    anchors(&code_line.line, old_side).is_some_and(|(_, number)| number == line)
}

/// Whether `hunk` has the line with this number on this side, with `text` as its code
/// when given.
fn hunk_has(hunk: &Hunk, old_side: bool, line: u32, text: Option<&str>) -> bool {
    hunk.lines.iter().any(|code_line| {
        on_line(code_line, old_side, line) && text.is_none_or(|text| text == code_line.line.text)
    })
}

/// The hunks of the file at `at` that `draft` can be on: those of its section, when it has
/// one.
fn draft_hunks<'a>(
    files: &'a [ChangedFile],
    code: &'a Code,
    at: usize,
    draft: &'a Draft,
) -> impl Iterator<Item = &'a Hunk> {
    let sections = &files[at].sections;
    code.get(at)
        .into_iter()
        .flatten()
        .enumerate()
        .filter(move |(index, _)| {
            sections.get(*index).is_some_and(|section| section.id == draft.section_id)
                && draft.section.is_none_or(|kind| {
                    sections.get(*index).is_some_and(|section| section.kind == kind)
                })
        })
        .flat_map(|(_, hunks)| hunks)
}

/// Whether section `section` of the file at `at`, shown or not, still has the line with
/// this number, on this side, with this code.
pub fn has_line(
    code: &Code,
    (at, section): (usize, usize),
    old_side: bool,
    line: u32,
    text: &str,
) -> bool {
    code.get(at)
        .and_then(|sections| sections.get(section))
        .into_iter()
        .flatten()
        .any(|hunk| hunk_has(hunk, old_side, line, Some(text)))
}

/// Whether `draft` fits a line of the diff of the file at `at`, shown or not: a line with
/// its number, on its side, with the code it was written on.
pub fn fits(files: &[ChangedFile], code: &Code, at: usize, draft: &Draft) -> bool {
    draft_hunks(files, code, at, draft)
        .any(|hunk| hunk_has(hunk, draft.old_side, draft.line, Some(&draft.text)))
}

/// What heads the comments for an agent unless the settings say otherwise, as in Codiff.
pub const DEFAULT_PREFIX: &str = "# Address these Review Comments";

/// The drafts as markdown for an agent to address, with how many there are, as Codiff
/// copies a review's comments: each with where it is and the diff around it, in the
/// files' order. `prefix` heads it, with Codiff's heading when there is none and no
/// heading when it is empty.
pub fn review_comments(
    files: &[ChangedFile],
    code: &Code,
    drafts: &Drafts,
    prefix: Option<&str>,
) -> Option<(usize, String)> {
    let mut written: Vec<&Draft> = drafts.written().collect();
    if written.is_empty() {
        return None;
    }
    // A draft whose file left the review comes first, as Codiff sorts it.
    written.sort_by_cached_key(|draft| {
        let place = files.iter().position(|file| file.path == draft.path);
        (place, draft.line, draft.id)
    });
    let indent = |text: &str| {
        text.split('\n').map(|line| format!("   {line}")).collect::<Vec<_>>().join("\n")
    };
    let items: Vec<String> = written
        .iter()
        .enumerate()
        .map(|(index, draft)| {
            let excerpt = excerpt(files, code, draft);
            let mut fence = "```".to_owned();
            while excerpt.contains(&fence) {
                fence.push('`');
            }
            let block = format!("{fence}diff\n{excerpt}\n{fence}");
            format!(
                "{}. **{}** ({})\n\n{}\n\n{}",
                index + 1,
                draft.path,
                location(draft),
                indent(&block),
                indent(draft.body.trim())
            )
        })
        .collect();
    let heading = match prefix {
        None => format!("{DEFAULT_PREFIX}\n\n"),
        Some("") => String::new(),
        Some(prefix) => format!("{prefix}\n\n"),
    };
    Some((written.len(), format!("{heading}{}", items.join("\n\n"))))
}

fn location(draft: &Draft) -> String {
    let side = if draft.old_side { "Old" } else { "New" };
    if let Some((start, old)) = draft.start {
        if old == draft.old_side {
            return format!("{side} lines {start}-{}", draft.line);
        }
        let first = if old { "Old" } else { "New" };
        return format!("{first} line {start} to {side} line {}", draft.line);
    }
    format!("{side} line {}", draft.line)
}

/// The lines of the hunk around a draft's lines, each with its sign and number, under the
/// hunk's own first line, or the summary or patch of the draft's section when the diff
/// doesn't have its lines.
fn excerpt(files: &[ChangedFile], code: &Code, draft: &Draft) -> String {
    const CONTEXT: usize = 3;
    let at = files.iter().position(|file| file.path == draft.path);
    for hunk in at.into_iter().flat_map(|at| draft_hunks(files, code, at, draft)) {
        let lines = &hunk.lines;
        // A line whose code changed since the comment isn't what it was written on.
        let Some(at) = lines.iter().position(|code_line| {
            on_line(code_line, draft.old_side, draft.line) && draft.text == code_line.line.text
        }) else {
            continue;
        };
        let from = at.saturating_sub(CONTEXT);
        let to = (at + 1 + CONTEXT).min(lines.len());
        let digits = |number: Option<u32>| number.map_or_else(String::new, |n| n.to_string());
        let shown = lines[from..to].iter().map(|code_line| {
            let line = &code_line.line;
            let (sign, number) = match line.kind {
                LineKind::Added => ('+', digits(line.new)),
                LineKind::Deleted => ('-', digits(line.old)),
                LineKind::Context => (' ', format!("{}/{}", digits(line.old), digits(line.new))),
            };
            let text = line.text.strip_suffix('\r').unwrap_or(&line.text);
            format!("{sign}{number:>4} | {text}")
        });
        let header = Some(hunk.header.trim().to_owned()).filter(|header| !header.is_empty());
        return header.into_iter().chain(shown).collect::<Vec<_>>().join("\n");
    }
    let sections = at.map(|at| &files[at].sections[..]).unwrap_or_default();
    let section =
        sections.iter().find(|section| draft.section.is_none_or(|kind| section.kind == kind));
    section
        .and_then(|section| section.summary.clone())
        .or_else(|| section.map(|section| section.patch.trim().to_owned()))
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| "No patch context available.".to_owned())
}

/// The lines a row shows, by side, with their code: both sides of a unified line, and
/// each half of a split one.
fn row_lines(row: &Row) -> Vec<(bool, u32, &str)> {
    fn line(code: &CodeLine, old: bool) -> Option<(bool, u32, &str)> {
        anchors(&code.line, old).map(|(side, number)| (side, number, code.line.text.as_str()))
    }
    match row {
        Row::Line(code) => [true, false].iter().filter_map(|old| line(code, *old)).collect(),
        Row::Pair(left, right) => left
            .as_ref()
            .and_then(|code| line(code, true))
            .into_iter()
            .chain(right.as_ref().and_then(|code| line(code, false)))
            .collect(),
        _ => Vec::new(),
    }
}

/// A line of a file by its path, its side, and its number.
type LineOf<'a> = (&'a str, bool, u32);

/// A card for a line, with the code it was written on if it keeps it, and the kind of
/// section the line is in.
type SectionCard<'a> = (CommentRef, Option<&'a str>, SectionKind);

/// Puts each thread, draft, and answer under the first row of its line, and an answer
/// about a draft under the draft. A draft fits a line only with the code it was written on, in the diff whether or not it is on screen, so one
/// whose code moved or whose line is gone shows, in the file tree, under its file's header
/// as outdated, and one whose file left the pull request at the top. A draft that fits
/// a hidden line, such as in a collapsed file, hides with it. The item and hunk starts
/// move with their rows.
pub fn attach(rows: &mut Rows, files: &[ChangedFile], code: &Code, cards: &Cards, tree: bool) {
    let Cards { comments, threads, drafts, answers, .. } = *cards;
    if comments.is_empty()
        && drafts.drafts.is_empty()
        && answers.is_empty()
        && cards.composing.is_none()
    {
        return;
    }
    let width = |old_side: Option<bool>| card_cells(rows.wrap_width, old_side);
    // Whether each draft fits its lines, decided once, so a draft goes either under its
    // line or with its file as outdated, and sending it agrees.
    let file_at: HashMap<&str, usize> =
        files.iter().enumerate().map(|(at, file)| (file.path.as_str(), at)).collect();
    let fitting: HashSet<u64> = drafts
        .drafts
        .iter()
        .filter(|draft| {
            file_at.get(draft.path.as_str()).is_some_and(|&at| fits(files, code, at, draft))
        })
        .map(|draft| draft.id)
        .collect();

    // The cards by the line they go under, and for a draft, the code it was written on.
    let mut by_line: HashMap<LineOf, Vec<(CommentRef, Option<&str>)>> = HashMap::new();
    for (at_thread, thread) in threads.iter().enumerate() {
        let first = &comments[thread.first];
        by_line
            .entry((first.path.as_str(), first.old_side, first.line))
            .or_default()
            .push((CommentRef::Thread(at_thread), None));
    }
    // A local review's drafts and a line's answers also go by section, since a staged and
    // an unstaged change may have the same line.
    let mut by_section: HashMap<LineOf, Vec<SectionCard>> = HashMap::new();
    for draft in drafts.drafts.iter().filter(|draft| fitting.contains(&draft.id)) {
        let line = (draft.path.as_str(), draft.old_side, draft.line);
        let card = (CommentRef::Draft(draft.id), Some(draft.text.as_str()));
        match draft.section {
            Some(kind) => by_section.entry(line).or_default().push((card.0, card.1, kind)),
            None => by_line.entry(line).or_default().push(card),
        }
    }
    for asked in answers.iter().filter(|asked| asked.draft.is_none()) {
        let target = &asked.target;
        by_section.entry((target.path.as_str(), target.old_side, target.line)).or_default().push((
            CommentRef::Answer(asked.id),
            Some(target.text.as_str()),
            asked.section,
        ));
    }
    let composing = match cards.composing {
        Some((
            Purpose::Ask(target)
            | Purpose::NewDraft(target)
            | Purpose::PostComment(target)
            | Purpose::EditDraft(target, _),
            _,
        )) => Some(target),
        _ => None,
    };
    if let Some(target) = composing
        && let Some(&at) = file_at.get(target.path.as_str())
        && let Some(section) = files[at].sections.get(target.section)
    {
        by_section.entry((target.path.as_str(), target.old_side, target.line)).or_default().push((
            CommentRef::Input,
            Some(target.text.as_str()),
            section.kind,
        ));
    }

    // Then where each card goes: under the first row with its line.
    let mut under: HashMap<usize, Vec<(CommentRef, Option<bool>)>> = HashMap::new();
    let mut placed: HashSet<CommentRef> = HashSet::new();
    let mut file: Option<usize> = None;
    let mut section: Option<SectionKind> = None;
    for (index, row) in rows.rows.iter().enumerate() {
        match row {
            Row::File(at) => {
                file = Some(*at);
                section = files[*at].sections.first().map(|section| section.kind);
            }
            Row::Card { file: at, section: of, .. } => {
                file = Some(*at);
                section = files[*at].sections.get(*of).map(|section| section.kind);
            }
            Row::Section(kind) => section = Some(*kind),
            _ => {}
        }
        let Some(path) = file.map(|at| files[at].path.as_str()) else {
            continue;
        };
        for (old_side, line, text) in row_lines(row) {
            let side = matches!(row, Row::Pair(..)).then_some(old_side);
            let comments = by_line.get(&(path, old_side, line)).into_iter().flatten();
            let sectioned = by_section
                .get(&(path, old_side, line))
                .into_iter()
                .flatten()
                .filter(|(_, _, kind)| Some(*kind) == section)
                .map(|&(reference, code, _)| (reference, code));
            for (reference, code) in comments.copied().chain(sectioned) {
                if code.is_none_or(|code| code == text) && placed.insert(reference) {
                    under.entry(index).or_default().push((reference, side));
                }
            }
        }
    }
    let outdated = |at: usize| -> Vec<&Draft> {
        drafts
            .drafts
            .iter()
            .filter(|draft| draft.path == files[at].path && !fitting.contains(&draft.id))
            .collect()
    };

    // Then the rows with the cards among them.
    let push_lines = |rows: &mut Vec<Row>,
                      reference: CommentRef,
                      outdated: &Option<String>,
                      old_side: Option<bool>| {
        let lines = card(cards, reference, width(old_side));
        for (index, (text, kind)) in lines.into_iter().enumerate() {
            let text = match (outdated, index) {
                (Some(note), 0) => format!("{text}  ({note})"),
                _ => text,
            };
            rows.push(Row::Comment {
                reference,
                text,
                kind,
                outdated: outdated.is_some(),
                old_side,
            });
        }
    };
    let push_card = |rows: &mut Vec<Row>,
                     reference: CommentRef,
                     outdated: Option<String>,
                     old_side: Option<bool>| {
        // Cards under one line keep apart, as Codiff's do.
        if matches!(rows.last(), Some(Row::Comment { .. })) {
            rows.push(Row::Comment {
                reference,
                text: String::new(),
                kind: CardLine::Gap,
                outdated: false,
                old_side,
            });
        }
        push_lines(rows, reference, &outdated, old_side);
        if let CommentRef::Draft(id) = reference
            && let Some(asked) = answers.iter().find(|asked| asked.draft == Some(id))
        {
            push_lines(rows, CommentRef::Answer(asked.id), &None, old_side);
        }
    };
    let old_rows = std::mem::take(&mut rows.rows);
    let mut moved = Vec::with_capacity(old_rows.len());
    if tree {
        let in_review: HashSet<&str> = files.iter().map(|file| file.path.as_str()).collect();
        for draft in drafts.drafts.iter().filter(|draft| !in_review.contains(draft.path.as_str())) {
            let note = format!("outdated, {}", draft.label());
            push_card(&mut rows.rows, CommentRef::Draft(draft.id), Some(note), None);
        }
    }
    for (index, row) in old_rows.into_iter().enumerate() {
        moved.push(rows.rows.len());
        let header = match &row {
            Row::File(at) if tree => Some(*at),
            _ => None,
        };
        rows.rows.push(row);
        if let Some(at) = header {
            for draft in outdated(at) {
                push_card(
                    &mut rows.rows,
                    CommentRef::Draft(draft.id),
                    Some("outdated".into()),
                    None,
                );
            }
        }
        // The lines of a split line's cards on each side go side by side.
        let (mut left, mut right) = (Vec::new(), Vec::new());
        for (reference, old_side) in under.remove(&index).unwrap_or_default() {
            match old_side {
                Some(true) => push_card(&mut left, reference, None, old_side),
                Some(false) => push_card(&mut right, reference, None, old_side),
                None => push_card(&mut rows.rows, reference, None, old_side),
            }
        }
        let (mut left, mut right) = (left.into_iter(), right.into_iter());
        loop {
            rows.rows.push(match (left.next(), right.next()) {
                (Some(old), Some(new)) => Row::Beside(Box::new((old, new))),
                (Some(row), None) | (None, Some(row)) => row,
                (None, None) => break,
            });
        }
    }
    for start in rows.item_starts.iter_mut().chain(rows.hunk_starts.iter_mut()) {
        *start = moved.get(*start).copied().unwrap_or(rows.rows.len());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn comment(id: u64, reply: Option<u64>, body: &str) -> ReviewComment {
        ReviewComment {
            id,
            in_reply_to: reply,
            author: format!("user{id}"),
            body: body.into(),
            path: "a.rs".into(),
            line: 1,
            old_side: false,
            start_line: None,
        }
    }

    #[test]
    fn groups_threads_and_shows_each_comment_whole_with_its_line_breaks() {
        let comments = [
            comment(1, None, "one\n\ntwo\nthree\nfour"),
            comment(2, Some(1), "agreed\nmore"),
            comment(3, Some(99), "a reply to a resolved thread starts its own"),
        ];
        let threads = threads(&comments);
        assert_eq!(threads.len(), 2);
        let cards = Cards {
            comments: &comments,
            threads: &threads,
            drafts: &Drafts::default(),
            answers: &[],
            agent: "codex",
            composing: None,
            author: "",
        };
        let card: Vec<String> =
            card(&cards, CommentRef::Thread(0), 80).into_iter().map(|(line, _)| line).collect();
        assert_eq!(
            card,
            ["user1", "one", "", "two", "three", "four", "", "user2", "agreed", "more"]
        );
    }
}
