//! Review state and input handling, kept apart from drawing so it can be tested.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use codiff_core::hunks::LineKind;
use codiff_core::repo::{ReviewState, SectionKind};
use codiff_core::summary::{Category, LineCount, category, line_count};
use codiff_core::walkthrough::Walkthrough;
use ratatui::crossterm::event::{
    KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind,
};
use ratatui::layout::{Position, Rect};

use unicode_segmentation::UnicodeSegmentation;

use crate::rex::AgentTerminal;

use super::browser::{Browser, Tab};
use super::comments::{self, CommentRef, Draft, Drafts, Thread};
use super::highlight::{Highlighter, Mode, Palette};
use super::keys::{self, Action, Keymap};
use super::narrative::{self, Outline};
use super::rows::{self, CardLine, Code, DiffStyle, Row, Rows, SideColors};
use super::search::{self, Found, Search};
use super::text;
use super::text::edit_line;
use super::tree::{self, Entry};
use super::view;
use super::viewed::{self, Change, FileMarks, Folds, Marks, Viewed};
use crate::agent::Progress;
use crate::ask::Target;
use crate::generation::Update;
use codiff_core::repo::pull_request::ReviewEvent;

/// Cells per sideways scroll step.
const PAN: isize = 8;
/// Rows kept between the cursor and the edge it moves toward, as vim's scrolloff.
const MARGIN: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Focus {
    Diff,
    Files,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum View {
    Walkthrough,
    Tree,
}

/// What is happening to the walkthrough an agent is writing.
pub enum Status {
    Generating {
        /// The agent and model, such as `claude sonnet`.
        agent: String,
        progress: Progress,
        started: Instant,
    },
    /// What went wrong, in a sentence.
    Failed(String),
}

/// A question being written, and the line it is about.
pub struct Composer {
    pub draft: Option<Draft>,
    pub purpose: Purpose,
    pub title: String,
    pub text: String,
    /// Where the next character goes in `text`, at the start of a character.
    pub cursor: usize,
}

impl Composer {
    /// Puts `typed` where the cursor is, and the cursor after it.
    fn insert(&mut self, typed: &str) {
        self.text.insert_str(self.cursor, typed);
        self.cursor += typed.len();
        self.settle();
    }

    /// Takes away the character before the cursor, or says there is none.
    fn backspace(&mut self) -> bool {
        let Some(start) = self.before() else { return false };
        self.text.replace_range(start..self.cursor, "");
        self.cursor = start;
        self.settle();
        true
    }

    /// Takes away the character after the cursor, or says there is none.
    fn delete(&mut self) -> bool {
        let Some(end) = self.after() else { return false };
        self.text.replace_range(self.cursor..end, "");
        self.settle();
        true
    }

    fn left(&mut self) {
        self.cursor = self.before().unwrap_or(self.cursor);
    }

    fn right(&mut self) {
        self.cursor = self.after().unwrap_or(self.cursor);
    }

    /// Moves to the start of the line the cursor is on.
    fn home(&mut self) {
        self.cursor = self.text[..self.cursor].rfind('\n').map_or(0, |at| at + 1);
    }

    /// Moves to the end of the line the cursor is on.
    fn end(&mut self) {
        self.cursor =
            self.text[self.cursor..].find('\n').map_or(self.text.len(), |at| self.cursor + at);
    }

    /// Where the character before the cursor starts, as the screen shows it as one.
    fn before(&self) -> Option<usize> {
        self.text[..self.cursor].grapheme_indices(true).next_back().map(|(at, _)| at)
    }

    /// Where the character after the cursor ends.
    fn after(&self) -> Option<usize> {
        self.text[self.cursor..].graphemes(true).next().map(|next| self.cursor + next.len())
    }

    /// Text that joins the characters on each side of the cursor into one, as a joiner
    /// between two emoji does, leaves the cursor after the character they make.
    fn settle(&mut self) {
        let joined = self
            .text
            .grapheme_indices(true)
            .find(|(start, character)| start + character.len() > self.cursor);
        if let Some((start, character)) = joined
            && start < self.cursor
        {
            self.cursor = start + character.len();
        }
    }

    /// The line the text is about, unless it is a review's summary.
    #[cfg(test)]
    pub fn target(&self) -> Option<&Target> {
        match &self.purpose {
            Purpose::Ask(target)
            | Purpose::NewDraft(target)
            | Purpose::PostComment(target)
            | Purpose::EditDraft(target, _) => Some(target),
            Purpose::ReviewBody(_) => None,
        }
    }
}

/// What typed text is for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Purpose {
    Ask(Target),
    NewDraft(Target),
    EditDraft(Target, u64),
    PostComment(Target),
    /// The summary of a review, which may be empty.
    ReviewBody(ReviewEvent),
}

impl Purpose {
    /// Whether the text is written under its line. A review's summary has no line, so it
    /// goes in a box at the bottom.
    pub fn inline(&self) -> bool {
        !matches!(self, Purpose::ReviewBody(_))
    }
}

pub struct Choice {
    pub title: String,
    /// Each option's key, what it chooses, and its label.
    pub options: Vec<(char, Chosen, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Chosen {
    Review(ReviewEvent),
    Agent(Outgoing),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outgoing {
    pub count: usize,
    pub text: String,
    pub to: Option<AgentTerminal>,
}

impl Outgoing {
    pub fn amount(&self) -> String {
        match self.count {
            1 => "1 comment".to_owned(),
            count => format!("{count} comments"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InRex {
    pub own: String,
    pub from: Option<String>,
}

/// Who writes comments when git names nobody, as Codiff calls them.
pub const UNNAMED_AUTHOR: &str = "Git user";

/// Something to send to GitHub, which the event loop sends.
#[derive(Debug, Clone, PartialEq)]
pub enum Send {
    /// A comment, by its draft's id.
    Comment(u64),
    Review {
        event: ReviewEvent,
        body: String,
        drafts: Vec<Draft>,
        head_sha: String,
        base_sha: Option<String>,
    },
}

impl Send {
    pub fn records(&self, single: Option<&Draft>) -> Vec<(String, String)> {
        let drafts: &[Draft] = match self {
            Self::Comment(_) => single.map_or(&[], std::slice::from_ref),
            Self::Review { drafts, .. } => drafts,
        };
        let mut items: Vec<_> =
            drafts.iter().map(|draft| (draft.shared_id.clone(), draft.body.clone())).collect();
        if let Self::Review { event, body, .. } = self
            && !body.is_empty()
        {
            items.push((format!("summary:{}", event.name()), body.clone()));
        }
        items
    }
}

/// A question asked this session, and its answer once it comes, which a card under its
/// line shows.
pub struct Asked {
    /// Tells this question's answer from a late one to a question it replaced.
    pub id: u64,
    pub target: Target,
    /// The kind of the section the line is in, which a refresh may move.
    pub section: SectionKind,
    pub draft: Option<u64>,
    pub question: String,
    /// The reply, or why there is none.
    pub answer: Option<Result<String, String>>,
    pub started: Instant,
}

/// A file's index and the colors of its lines by id, as the coloring thread sends them.
type FileColors = (usize, Vec<(usize, SideColors)>);

pub struct App {
    pub state: ReviewState,
    pub keymap: Keymap,
    /// Describes what is under review, such as `Local changes`.
    pub label: String,
    pub style: DiffStyle,
    pub palette: Palette,
    /// The hunks, kept so switching styles only regroups them, and shared with the thread
    /// that colors them.
    pub code: Arc<Code>,
    /// The syntax colors of the lines by id, which stay empty until a thread works them
    /// out, so the review shows at once.
    pub colors: Vec<SideColors>,
    /// Whether each file has its colors for the current theme.
    colored: Vec<bool>,
    coloring: Option<mpsc::Receiver<FileColors>>,
    pub walkthrough: Option<Walkthrough>,
    pub view: View,
    /// The stop to resume when the reviewer has switched back to the file tree.
    pub(super) resume_stop: Option<usize>,
    /// The rows of the view that is showing.
    pub rows: Rows,
    /// The walkthrough sidebar and the width its text wraps to.
    pub outline: Vec<Outline>,
    pub outline_width: u16,
    /// Which walkthrough items, stops then support, have been shown.
    pub visited: Vec<bool>,
    /// The first file each stop shows, worked out once for the next-stop footer.
    pub first_files: Vec<String>,
    pub viewed: Viewed,
    /// Each file's fingerprint, which viewed marks are checked against.
    fingerprints: Vec<String>,
    hunk_ids: Vec<Vec<String>>,
    pub marks: Marks,
    pub folds: Folds,
    pub tree: Vec<Entry>,
    pub counts: Vec<LineCount>,
    /// Prod, tests, other, and total line counts.
    pub totals: [LineCount; 4],
    /// The first diff row on screen.
    pub scroll: usize,
    /// The diff row under the cursor, and whether the cursor is on the old side of a
    /// split diff.
    pub cursor: usize,
    pub cursor_old: bool,
    /// Whether the wheel scrolled away from the cursor, over rows that don't take it, so
    /// the view stays until the cursor moves.
    cursor_away: bool,
    /// How many cells the code is scrolled sideways.
    pub scroll_x: usize,
    /// The item highlighted in the sidebar: a file in the tree, a stop in the walkthrough.
    pub selected: usize,
    pub focus: Focus,
    pub sidebar_hidden: bool,
    pub show_help: bool,
    /// The first help line on screen, for terminals too short to show all of it.
    pub help_scroll: usize,
    pub quit: bool,
    /// Where the last frame put the sidebar list and the diff, for scrolling and clicks.
    pub files_area: Rect,
    pub diff_area: Rect,
    pub links: Vec<view::ShownLink>,
    /// The first sidebar line on screen.
    pub tree_scroll: usize,
    /// Set when the selection changes, so the next frame scrolls the tree to it. Wheel
    /// scrolling leaves it alone so the tree can move away from the selection.
    pub reveal_selection: bool,
    pub status: Option<Status>,
    /// Whether an agent can write the walkthrough again, and whether the user asked.
    pub can_regenerate: bool,
    pub regenerate: bool,
    pub request_walkthrough: bool,
    /// Whether the working tree changed since the review was read, and whether the user
    /// asked to read it again.
    pub changed: bool,
    pub refresh: bool,
    /// Why the last refresh failed, kept apart from the agent's status so neither hides
    /// the other and a refresh that works again clears it.
    pub refresh_error: Option<String>,
    /// Whether the review is being read again.
    pub refreshing: bool,
    /// Pull request files whose viewed mark the reviewer changed, waiting to go to
    /// GitHub, and why the last one couldn't.
    pub viewed_sync: Vec<Change>,
    pub viewed_error: Option<String>,
    /// The agent and model that answer questions, such as `claude sonnet`.
    pub agent: String,
    pub composer: Option<Composer>,
    pub search: Option<Search>,
    pub author: String,
    /// The pull request's review threads, and the reviewer's drafts.
    pub threads: Vec<Thread>,
    pub drafts: Drafts,
    pub notice: Option<String>,
    pub chooser: Option<Choice>,
    pub browser: Option<Browser>,
    pub inbox_request: Option<Action>,
    /// What to send to GitHub in turn, whether something is on its way, and why the last
    /// sending failed.
    pub send: VecDeque<Send>,
    /// Comments GitHub refused, with why, waiting for the text being written to finish
    /// before they are written again.
    pub(super) refused: VecDeque<(Draft, String)>,
    pub sending: bool,
    pub send_error: Option<String>,
    /// The summary of a review GitHub refused, to start the next try with.
    pub(super) summaries: HashMap<String, super::drafts::Summary>,
    pub answers: Vec<Asked>,
    pub to_send: Option<Outgoing>,
    pub delivering: bool,
    pub in_rex: Option<InRex>,
    pub comments_prefix: Option<String>,
    /// The questions no agent has taken yet, by id.
    pub to_ask: Vec<u64>,
    questions: u64,
    pub(super) mode: Mode,
}

/// How many of a row's lines keep to themselves when the width changes or an answer
/// comes. Each comment's and draft's first line, which names who wrote it, keeps to
/// itself, but nothing else of a card does, since its
/// text wraps and an answer grows. Nor does a walkthrough's prose or notes. Cards side
/// by side keep what each does. The file tree's notes don't wrap, but they never sit by
/// an answer.
fn kept(row: &Row) -> usize {
    match row {
        Row::Prose(_) | Row::Note(_) => 0,
        Row::Comment {
            reference: CommentRef::Thread(_) | CommentRef::Draft(_),
            kind: CardLine::Author,
            ..
        } => 1,
        Row::Comment { .. } => 0,
        Row::Beside(pair) => kept(&pair.0) + kept(&pair.1),
        _ => 1,
    }
}

/// A row's place among the lines that keep to themselves, and whether the row is all
/// lines that wrap.
fn place(rows: &Rows, row: usize) -> (usize, bool) {
    let before = rows.rows.iter().take(row).map(kept).sum();
    (before, rows.rows.get(row).is_some_and(|row| kept(row) == 0))
}

/// The row at a place again, or the first of the wrapping rows just above it, where a
/// row of them goes.
fn row_at(rows: &Rows, (place, wrapping): (usize, bool)) -> usize {
    let mut before = 0;
    let mut row = rows.rows.len();
    for (at, line) in rows.rows.iter().enumerate() {
        before += kept(line);
        if before > place {
            row = at;
            break;
        }
    }
    while wrapping && row > 0 && kept(&rows.rows[row - 1]) == 0 {
        row -= 1;
    }
    row.min(rows.rows.len().saturating_sub(1))
}

/// The header a file's or card's rows belong to, if `row` is in one.
fn header_in(rows: &Rows, row: usize) -> Option<usize> {
    rows.rows.get(..=row)?.iter().enumerate().rev().find_map(|(above, row)| match row {
        Row::File(_) | Row::Card { .. } => Some(Some(above)),
        Row::StopTitle(_) | Row::SupportTitle | Row::Prose(_) => Some(None),
        _ => None,
    })?
}

/// Whether two rows show the same thing, a card whether it is folded or not.
fn same_row(a: &Row, b: &Row) -> bool {
    match (a, b) {
        (
            Row::Card { file, section, hunks, .. },
            Row::Card { file: other_file, section: other_section, hunks: other_hunks, .. },
        ) => (file, section, hunks) == (other_file, other_section, other_hunks),
        _ => a == b,
    }
}

/// What folds the file or card whose header is at `header`: its path, its hunks, and
/// whether it is viewed.
fn fold_key<'a>(
    rows: &'a Rows,
    files: &'a [codiff_core::repo::ChangedFile],
    marks: &Marks,
    header: usize,
) -> Option<(&'a str, &'a [String], bool)> {
    match rows.rows.get(header)? {
        Row::File(file) => Some((&files[*file].path, &[], marks.files[*file])),
        Row::Card { file, hunks, viewed, .. } => Some((&files[*file].path, hunks, *viewed)),
        _ => None,
    }
}

/// Moves a scroll position from `old` rows to `new` ones, keeping its offset within the
/// selected item and staying inside that item.
fn rebase(old: &Rows, new: &Rows, scroll: usize, selected: usize) -> usize {
    let offset = old.item_starts.get(selected).map_or(0, |&start| scroll.saturating_sub(start));
    let start = new.item_starts.get(selected).copied().unwrap_or(0);
    let end = new.item_starts.get(selected + 1).copied().unwrap_or(new.rows.len());
    (start + offset).min(end.saturating_sub(1).max(start))
}

impl App {
    pub fn new(
        state: ReviewState,
        label: String,
        style: DiffStyle,
        keymap: Keymap,
        mode: Mode,
        walkthrough: Option<Walkthrough>,
        mut viewed: Viewed,
    ) -> Self {
        let code = Arc::new(rows::code(&state.files));
        let lines = code.iter().flatten().flatten().map(|hunk| hunk.lines.len()).sum();
        let fingerprints: Vec<String> = state.files.iter().map(viewed::fingerprint).collect();
        viewed.restore_shared(&state.files, &fingerprints);
        // GitHub knows which files of a pull request the reviewer has viewed.
        if let Some(on_github) =
            state.pull_request.as_ref().and_then(|pull_request| pull_request.viewed.as_ref())
        {
            viewed.set_files(state.files.iter().zip(&fingerprints).map(|(file, fingerprint)| {
                (file, fingerprint.as_str(), on_github.contains(&file.path))
            }));
        }
        let hunk_ids: Vec<Vec<String>> = state.files.iter().map(viewed::hunk_ids).collect();
        let marks = Marks::new(&viewed, &state.files, &fingerprints, &hunk_ids);
        let counts: Vec<LineCount> = state.files.iter().map(line_count).collect();
        let mut totals = [LineCount::default(); 4];
        for (file, count) in state.files.iter().zip(&counts) {
            let slot = match category(&file.path) {
                Category::Prod => 0,
                Category::Tests => 1,
                Category::Other => 2,
            };
            totals[slot] += *count;
            totals[3] += *count;
        }
        let comments =
            state.pull_request.as_ref().map_or(&[][..], |pull_request| &pull_request.comments[..]);
        let threads = comments::threads(comments);
        let mut rows =
            rows::build(&state.files, &code, style, &marks, &Folds::default(), &[], false);
        let cards = comments::Cards {
            comments,
            threads: &threads,
            drafts: &Drafts::default(),
            answers: &[],
            agent: "",
            composing: None,
            author: "",
        };
        comments::attach(&mut rows, &state.files, &code, &cards, true);
        let mut app = Self {
            rows,
            view: View::Tree,
            resume_stop: None,
            walkthrough: None,
            outline: Vec::new(),
            outline_width: 0,
            visited: Vec::new(),
            first_files: Vec::new(),
            viewed,
            fingerprints,
            hunk_ids,
            marks,
            folds: Folds::default(),
            code,
            colors: vec![SideColors::default(); lines],
            colored: vec![false; state.files.len()],
            coloring: None,
            palette: Palette::new(mode),
            tree: tree::build(&state.files, &[]),
            search: None,
            counts,
            totals,
            state,
            keymap,
            label,
            style,
            scroll: 0,
            cursor: 0,
            cursor_away: false,
            cursor_old: false,
            scroll_x: 0,
            selected: 0,
            focus: Focus::Diff,
            sidebar_hidden: false,
            show_help: false,
            help_scroll: 0,
            quit: false,
            files_area: Rect::default(),
            diff_area: Rect::default(),
            links: Vec::new(),
            tree_scroll: 0,
            reveal_selection: false,
            status: None,
            can_regenerate: false,
            regenerate: false,
            request_walkthrough: false,
            changed: false,
            refresh: false,
            refresh_error: None,
            refreshing: false,
            viewed_sync: Vec::new(),
            viewed_error: None,
            agent: String::new(),
            composer: None,
            author: UNNAMED_AUTHOR.to_owned(),
            threads,
            drafts: Drafts::default(),
            notice: None,
            chooser: None,
            browser: None,
            inbox_request: None,
            send: VecDeque::new(),
            refused: VecDeque::new(),
            sending: false,
            send_error: None,
            summaries: HashMap::new(),
            answers: Vec::new(),
            to_send: None,
            delivering: false,
            in_rex: None,
            comments_prefix: None,
            to_ask: Vec::new(),
            questions: 0,
            mode,
        };
        if let Some(walkthrough) = walkthrough {
            app.open_walkthrough(walkthrough);
        }
        app.start_coloring(vec![true; app.state.files.len()]);
        app
    }

    /// Starts a thread on the syntax colors of the `wanted` files, a file at a time, from
    /// the one on screen. Colors from an earlier thread stay until new ones replace them.
    fn start_coloring(&mut self, mut wanted: Vec<bool>) {
        for (colored, wanted) in self.colored.iter_mut().zip(&wanted) {
            *colored &= !wanted;
        }
        let rows = &self.rows.rows;
        let on_screen = self.header_of(self.scroll).into_iter().chain(self.scroll..rows.len());
        let mut order = Vec::new();
        for row in on_screen.chain(0..self.scroll).map(|at| &rows[at]) {
            if let Row::File(file) | Row::Card { file, .. } = row
                && std::mem::take(&mut wanted[*file])
            {
                order.push(*file);
            }
        }
        order.extend((0..wanted.len()).filter(|&file| wanted[file]));
        let paths: Vec<String> = self.state.files.iter().map(|file| file.path.clone()).collect();
        let (code, mode) = (self.code.clone(), self.mode);
        let (sender, receiver) = mpsc::channel();
        // shortcut: a thread no longer wanted stops only once its file is done, which for
        // a file of many thousand lines holds a second copy of the code; add a flag it
        // checks per hunk if reloads of such files pile up.
        std::thread::spawn(move || {
            let highlighter = Highlighter::new(mode);
            // The loop draws again at most this often, rather than once per file.
            let mut woke: Option<Instant> = None;
            for file in order {
                // The review that asked for them is gone.
                let colors = rows::colors(&paths[file], &code[file], &highlighter);
                if sender.send((file, colors)).is_err() {
                    return;
                }
                if woke.is_none_or(|woke| woke.elapsed() >= Duration::from_millis(33)) {
                    super::WAKE.notify_one();
                    woke = Some(Instant::now());
                }
            }
            super::WAKE.notify_one();
        });
        self.coloring = Some(receiver);
    }

    /// The ids of `file`'s lines, which follow one another.
    fn line_ids(&self, file: usize) -> std::ops::Range<usize> {
        let mut ids =
            self.code[file].iter().flatten().flat_map(|hunk| &hunk.lines).map(|line| line.id);
        let Some(first) = ids.next() else {
            return 0..0;
        };
        first..ids.next_back().unwrap_or(first) + 1
    }

    /// Takes the syntax colors the thread has worked out so far.
    pub fn take_colors(&mut self) {
        for (file, colors) in self.coloring.iter().flat_map(mpsc::Receiver::try_iter) {
            for (id, colors) in colors {
                self.colors[id] = colors;
            }
            self.colored[file] = true;
        }
    }

    pub fn set_mode(&mut self, mode: Mode) {
        if mode == self.mode {
            return;
        }
        self.mode = mode;
        // Only the colors change, so the rows, the place, and the search stay as they are.
        self.palette = Palette::new(mode);
        self.colors.fill(SideColors::default());
        self.start_coloring(vec![true; self.state.files.len()]);
    }

    /// Shows `state`, whose files are the ones on screen, with its new details: a pull
    /// request's title, description, comments, and viewed marks. The view, its place, and
    /// the search stay.
    pub fn reload_details(&mut self, state: ReviewState) {
        let line = self.target_at(self.cursor, self.cursor_old);
        // The header of the file or card the cursor is inside, which a new viewed mark may fold.
        let header = self
            .header_of(self.cursor)
            .filter(|&at| at != self.cursor)
            .map(|at| self.rows.rows[at].clone());
        // The view a reader wheeled away from the cursor, such as into long prose, stays,
        // down to the wrapped row it shows first.
        let away = self.cursor_away.then(|| {
            let rows = self.rows.rows.get(..=self.scroll).unwrap_or_default();
            let wrapped = rows.last().is_some_and(|row| kept(row) == 0);
            rows.iter().rev().skip(1).take_while(|row| wrapped && kept(row) == 0).count()
        });
        let pull_request = state.pull_request.as_ref();
        if let Some(on_github) = pull_request.and_then(|pull_request| pull_request.viewed.as_ref())
        {
            let files = state.files.iter().zip(&self.fingerprints);
            self.viewed.set_files(files.map(|(file, fingerprint)| {
                (file, fingerprint.as_str(), on_github.contains(&file.path))
            }));
        }
        self.threads = comments::threads(
            pull_request.map_or(&[][..], |pull_request| &pull_request.comments[..]),
        );
        self.state = state;
        self.marks = self.marks();
        self.rebuild_keeping_lines();
        let scroll = self.scroll;
        // New comments above it move the rows, not the line, and a file or card a new viewed
        // mark folds keeps the cursor on its header. Anything else stays where it was put back.
        if !line.is_some_and(|line| self.go_to(&line))
            && let Some(header) = header
            && let Some(row) = self.rows.rows.iter().position(|row| same_row(row, &header))
            && fold_key(&self.rows, &self.state.files, &self.marks, row)
                .is_some_and(|(path, hunks, viewed)| self.folds.folded(path, hunks, viewed))
        {
            self.move_cursor(row);
        }
        if let Some(wrapped) = away {
            self.scroll = (scroll + wrapped).min(self.max_scroll());
            self.cursor_away = !(self.scroll..self.scroll + self.page()).contains(&self.cursor);
        }
    }

    /// Shows `state` in place of the review, with no walkthrough. The diff style, focus,
    /// sidebar, keys, and viewed marks stay, and so does the selected file in the tree.
    pub fn reload(&mut self, state: ReviewState) {
        let selected = (self.view == View::Tree)
            .then_some(self.selected)
            .and_then(|index| self.state.files.get(index))
            .map(|file| file.path.clone());
        let keymap = std::mem::take(&mut self.keymap);
        let viewed = std::mem::replace(&mut self.viewed, Viewed::in_memory());
        let label = std::mem::take(&mut self.label);
        let mut next = App::new(state, label, self.style, keymap, self.mode, None, viewed);
        next.focus = self.focus;
        next.sidebar_hidden = self.sidebar_hidden;
        next.can_regenerate = self.can_regenerate;
        next.regenerate = self.regenerate;
        next.resume_stop = self.resume_stop.map(|_| 0);
        // A refresh asked for while this one was being read still runs, and a change found
        // meanwhile still shows.
        next.refresh = self.refresh;
        next.changed = self.changed;
        // The questions stay, since their answers may still be on their way, and so do the
        // drafts, which may sit on lines the new diff still has.
        next.agent = std::mem::take(&mut self.agent);
        next.author = std::mem::take(&mut self.author);
        next.comments_prefix = self.comments_prefix.take();
        next.to_send = self.to_send.take();
        next.delivering = self.delivering;
        next.in_rex = self.in_rex.take();
        next.sending = self.sending;
        next.send = std::mem::take(&mut self.send);
        next.refused = std::mem::take(&mut self.refused);
        next.summaries = std::mem::take(&mut self.summaries);
        // A message such as "Review submitted." outlives the refresh it asked for.
        next.notice = self.notice.take();
        next.drafts = std::mem::take(&mut self.drafts);
        next.search = self.search.take();
        // A file that changed unfolds, as in Codiff.
        let was: HashMap<&str, &str> = self
            .state
            .files
            .iter()
            .zip(&self.fingerprints)
            .map(|(file, fingerprint)| (file.path.as_str(), fingerprint.as_str()))
            .collect();
        let now: HashMap<&str, &str> = next
            .state
            .files
            .iter()
            .zip(&next.fingerprints)
            .map(|(file, fingerprint)| (file.path.as_str(), fingerprint.as_str()))
            .collect();
        next.folds = std::mem::take(&mut self.folds);
        next.folds.retain(|path| was.get(path).is_some_and(|was| now.get(path) == Some(was)));
        next.answers = std::mem::take(&mut self.answers);
        next.to_ask = std::mem::take(&mut self.to_ask);
        next.questions = self.questions;
        next.diff_area = self.diff_area;
        next.rows.wrap_width = self.diff_area.width;
        next.rebuild();
        if let Some(index) =
            selected.and_then(|path| next.state.files.iter().position(|file| file.path == path))
        {
            next.select_file(index);
        }
        // A search open through the refresh goes back to its current match.
        next.show_found();
        // A file that didn't change keeps its colors, so only the changed ones wait for them,
        // and those still on their way when the reload came.
        let mut wanted = vec![true; next.state.files.len()];
        let at: HashMap<&str, usize> = next
            .state
            .files
            .iter()
            .enumerate()
            .map(|(at, file)| (file.path.as_str(), at))
            .collect();
        for (old, (file, fingerprint)) in
            self.state.files.iter().zip(&self.fingerprints).enumerate()
        {
            let Some(&new) = at.get(file.path.as_str()) else {
                continue;
            };
            let (from, to) = (self.line_ids(old), next.line_ids(new));
            // The fingerprint leaves out whether a file is binary, which decides its lines.
            if self.colored[old] && &next.fingerprints[new] == fingerprint && from.len() == to.len()
            {
                next.colors[to].clone_from_slice(&self.colors[from]);
                next.colored[new] = true;
                wanted[new] = false;
            }
        }
        next.start_coloring(wanted);
        *self = next;
        // A refresh closes the help, which a refused comment may wait for.
        self.write_refused();
    }

    /// Shows `walkthrough` in place of the file tree.
    pub fn open_walkthrough(&mut self, walkthrough: Walkthrough) {
        self.first_files = narrative::first_files(&self.state.files, &walkthrough);
        self.walkthrough = Some(walkthrough);
        self.visited.clear();
        if self.resume_stop.is_some() {
            // A replacement document can arrive while the reviewer is reading the tree.
            self.resume_stop = Some(0);
        } else {
            self.show_walkthrough(0);
        }
    }

    fn show_walkthrough(&mut self, stop: usize) {
        self.search = None;
        let width = if self.diff_area.width > 0 { self.diff_area.width } else { 80 };
        self.rows = self.build_walkthrough_rows(width).unwrap_or_default();
        self.view = View::Walkthrough;
        self.visited.resize(self.items(), false);
        self.selected = stop.min(self.items().saturating_sub(1));
        self.mark_visited();
        self.outline_width = 0;
        self.tree_scroll = 0;
        self.scroll_x = 0;
        self.cursor_away = false;
        let start = self.rows.item_starts.get(self.selected).copied().unwrap_or(0);
        self.scroll = start.min(self.max_scroll());
        self.cursor = self.snap(start, true);
        self.reveal_selection = true;
        self.write_refused();
    }

    fn toggle_walkthrough(&mut self) {
        if self.view == View::Walkthrough {
            let file = self
                .header_of(self.cursor)
                .and_then(|header| match self.rows.rows[header] {
                    Row::Card { file, .. } => Some(file),
                    _ => None,
                })
                .unwrap_or(0);
            self.resume_stop = Some(self.selected);
            self.view = View::Tree;
            self.tree_scroll = 0;
            self.scroll_x = 0;
            self.rebuild();
            self.select_file(file);
        } else if self.walkthrough.is_some() {
            let stop = self.resume_stop.take().unwrap_or(0);
            self.show_walkthrough(stop);
        } else if self.state.files.is_empty() {
            self.notice = Some("No changes to walk through.".into());
        } else if !self.generating() {
            self.resume_stop = None;
            self.request_walkthrough = true;
        }
    }

    /// Whether an agent may start on the walkthrough again: one is set up, there are
    /// changes to write about, and it isn't already at work.
    pub fn may_regenerate(&self) -> bool {
        self.can_regenerate
            && self.resume_stop.is_none()
            && !self.state.files.is_empty()
            && !self.generating()
    }

    pub fn open_composer(&mut self, purpose: Purpose, title: String, text: String) {
        let inline = purpose.inline();
        let draft = match &purpose {
            Purpose::NewDraft(target) | Purpose::PostComment(target) => {
                let section = self
                    .state
                    .files
                    .iter()
                    .find(|file| file.path == target.path)
                    .and_then(|file| file.sections.get(target.section));
                Some(Draft {
                    id: 0,
                    shared_id: uuid::Uuid::new_v4().to_string(),
                    section_id: section.map(|section| section.id.clone()).unwrap_or_default(),
                    posting: matches!(purpose, Purpose::PostComment(_)),
                    head_sha: self.state.pull_request.as_ref().map(|pr| pr.head_sha.clone()),
                    base_sha: self.state.pull_request.as_ref().and_then(|pr| pr.base_sha.clone()),
                    path: target.path.clone(),
                    line: target.line,
                    old_side: target.old_side,
                    text: target.text.clone(),
                    body: text.clone(),
                    start: None,
                    section: self.state.pull_request.is_none().then(|| self.section_of(target)),
                })
            }
            Purpose::EditDraft(_, id) => self.drafts.get(*id).cloned(),
            _ => None,
        };
        let cursor = text.len();
        self.composer = Some(Composer { purpose, title, text, cursor, draft });
        self.rebuild_if_inline(inline);
    }

    fn rebuild_if_inline(&mut self, inline: bool) {
        if inline {
            self.rebuild_keeping_lines();
        }
    }

    /// Takes pasted text into the text box, without control characters other than tabs
    /// and line breaks, as typing gives it. Pasted anywhere else, it does nothing, so its
    /// letters can't act as keys.
    pub fn paste(&mut self, text: &str) {
        let line: String = text
            .chars()
            .map(|character| match character {
                '\r' | '\n' => ' ',
                character => character,
            })
            .filter(|character| !character.is_control())
            .collect();
        if let Some(browser) = &mut self.browser {
            browser.filter(&line);
            return;
        }
        if let Some(search) = &mut self.search {
            search.query.push_str(&line);
            self.find_from_cursor();
            return;
        }
        if let Some(composer) = &mut self.composer {
            let text = text.replace("\r\n", "\n").replace('\r', "\n");
            let typed: String =
                text.chars().filter(|c| matches!(c, '\t' | '\n') || !c.is_control()).collect();
            composer.insert(&typed);
            let inline = composer.purpose.inline();
            self.rebuild_if_inline(inline);
        }
    }

    /// Takes a key while a question is being written.
    fn compose(&mut self, key: KeyEvent) {
        let Some(composer) = &mut self.composer else {
            return;
        };
        let inline = composer.purpose.inline();
        match key.code {
            KeyCode::Esc => self.composer = None,
            // Alt+enter breaks the line too, where the terminal can't tell shift+enter.
            KeyCode::Enter if key.modifiers.intersects(KeyModifiers::SHIFT | KeyModifiers::ALT) => {
                composer.insert("\n")
            }
            // A review's summary may be empty.
            KeyCode::Enter if !composer.text.trim().is_empty() || !inline => {
                let Composer { purpose, text, draft, .. } =
                    self.composer.take().expect("composing");
                self.finish_input(purpose, text, draft);
            }
            KeyCode::Backspace => {
                if !composer.backspace() {
                    return;
                }
            }
            KeyCode::Delete => {
                if !composer.delete() {
                    return;
                }
            }
            // Moving changes no text, so the review stays as it is.
            KeyCode::Left => return composer.left(),
            KeyCode::Right => return composer.right(),
            KeyCode::Home => return composer.home(),
            KeyCode::End => return composer.end(),
            KeyCode::Char(character)
                if !key.modifiers.intersects(
                    KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER,
                ) =>
            {
                composer.insert(character.encode_utf8(&mut [0; 4]));
            }
            _ => return,
        }
        self.rebuild_if_inline(inline);
        self.write_refused();
    }

    /// Takes the answer to question `id`, unless a newer question replaced it or its card
    /// was deleted.
    pub fn answer(&mut self, id: u64, answer: Result<String, String>) {
        let Some(asked) = self.answers.iter_mut().find(|asked| asked.id == id) else {
            return;
        };
        asked.answer = Some(answer);
        self.rebuild_keeping_lines();
    }

    pub fn waiting(&self, id: u64) -> bool {
        self.answers.iter().any(|asked| asked.id == id && asked.answer.is_none())
    }

    /// The code line in `row`, preferring the old side of a split pair when `old` is
    /// set, with the file and section named by the nearest header above it.
    pub fn target_at(&self, row: usize, old: bool) -> Option<Target> {
        // A split row's side is the column the line sits in, so an unchanged line on the
        // left keeps its old number. A unified line is on the old side when deleted.
        let (line, old_side) = match self.rows.rows.get(row)? {
            Row::Line(code) => (&code.line, code.line.kind == LineKind::Deleted),
            Row::Pair(Some(left), _) if old => (&left.line, true),
            Row::Pair(_, Some(right)) => (&right.line, false),
            Row::Pair(Some(left), None) => (&left.line, true),
            _ => return None,
        };
        let number = if old_side { line.old? } else { line.new? };
        let target = |file: usize, section: usize| Target {
            path: self.state.files[file].path.clone(),
            section,
            line: number,
            old_side,
            text: line.text.clone(),
        };
        let mut kind = None;
        for above in self.rows.rows[..row].iter().rev() {
            match above {
                Row::Card { file, section, .. } => return Some(target(*file, *section)),
                Row::Section(section_kind) => {
                    kind.get_or_insert(*section_kind);
                }
                Row::File(file) => {
                    let sections = &self.state.files[*file].sections;
                    let section = kind
                        .and_then(|kind| sections.iter().position(|section| section.kind == kind))
                        .unwrap_or(0);
                    return Some(target(*file, section));
                }
                _ => {}
            }
        }
        None
    }

    pub fn generating(&self) -> bool {
        matches!(self.status, Some(Status::Generating { .. }))
    }

    /// Takes news of the walkthrough an agent is writing.
    pub fn update(&mut self, update: Update) {
        match update {
            Update::Progress(progress) => {
                if let Some(Status::Generating { progress: now, .. }) = &mut self.status {
                    *now = progress;
                }
            }
            Update::Done(Ok(walkthrough)) => {
                self.status = None;
                self.open_walkthrough(walkthrough);
            }
            Update::Done(Err(error)) => {
                self.status = Some(Status::Failed(format!("Walkthrough failed: {error}")));
            }
        }
    }

    fn page(&self) -> usize {
        usize::from(self.diff_area.height).max(1)
    }

    fn max_scroll(&self) -> usize {
        self.rows.rows.len().saturating_sub(self.page())
    }

    fn last_row(&self) -> usize {
        self.rows.rows.len().saturating_sub(1)
    }

    fn margin(&self) -> usize {
        MARGIN.min(self.page().saturating_sub(1) / 2)
    }

    /// Selects the item under the cursor, which the sidebar shows.
    fn follow_cursor(&mut self) {
        let item = self.file_at(self.cursor).unwrap_or(0);
        if item != self.selected {
            self.reveal_selection = true;
        }
        self.selected = item;
        self.mark_visited();
    }

    /// Scrolls just enough to show the cursor, as after a resize or a rebuild.
    pub fn reveal_cursor(&mut self) {
        self.cursor = self.cursor.min(self.last_row());
        if self.cursor_away {
            self.scroll = self.scroll.min(self.max_scroll());
            return;
        }
        self.reveal_row(self.cursor);
        // The header held at the top covers the first row.
        if self.cursor == self.scroll && self.sticky().is_some() {
            self.scroll -= 1;
        }
    }

    /// Scrolls just enough to show `row`.
    pub(super) fn reveal_row(&mut self, row: usize) {
        if row < self.scroll {
            self.scroll = row;
        }
        if row >= self.scroll + self.page() {
            self.scroll = row + 1 - self.page();
        }
        self.scroll = self.scroll.min(self.max_scroll());
    }

    /// The header a file's or card's rows belong to, if `row` is in one.
    pub fn header_of(&self, row: usize) -> Option<usize> {
        header_in(&self.rows, row)
    }

    /// The header held at the top of the diff while its file or card scrolls under it,
    /// as in Codiff, when the first row on screen isn't a header.
    pub fn sticky(&self) -> Option<usize> {
        self.header_of(self.scroll).filter(|header| *header != self.scroll)
    }

    /// The row a cursor moved onto new rows rests on: the nearest one at or above `row`
    /// that takes it within the selected item, or else its first, so it stays in the item
    /// the sidebar shows.
    fn settle(&self, row: usize) -> usize {
        let start = self.rows.item_starts.get(self.selected).copied().unwrap_or(0);
        let end =
            self.rows.item_starts.get(self.selected + 1).copied().unwrap_or(self.rows.rows.len());
        match self.snap(row, false) {
            at if (start..end).contains(&at) => at,
            _ => self.snap(start, true),
        }
    }

    /// The row nearest `row` that the cursor can rest on, looking forward first or
    /// backward first. Only headers, code, and comments take the cursor, since nothing
    /// can be done on the rest, such as a walkthrough's prose or the space between cards.
    fn snap(&self, row: usize, forward: bool) -> usize {
        let takes = |at: &usize| match &self.rows.rows[*at] {
            Row::File(_) | Row::Card { .. } | Row::Line(_) | Row::Pair(..) => true,
            row @ (Row::Comment { .. } | Row::Beside(_)) => {
                row.card_lines().any(|card| !card.is_gap())
            }
            _ => false,
        };
        let row = row.min(self.last_row());
        if self.rows.rows.is_empty() {
            return row;
        }
        let ahead = || (row..self.rows.rows.len()).find(takes);
        let behind = || (0..=row).rev().find(takes);
        match forward {
            true => ahead().or_else(behind),
            false => behind().or_else(ahead),
        }
        .unwrap_or(row)
    }

    /// Puts the cursor on `row`, or the next row that takes it, without keeping a
    /// margin, as a click does.
    fn move_cursor(&mut self, row: usize) {
        self.cursor_away = false;
        let row = self.snap(row, true);
        self.cursor = row;
        self.reveal_cursor();
        self.follow_cursor();
    }

    /// Moves the cursor by `delta` rows, keeping a margin toward the edge it moves to.
    fn step_cursor(&mut self, delta: isize) {
        let next =
            self.snap(self.cursor.saturating_add_signed(delta).min(self.last_row()), delta > 0);
        let delta = next as isize - self.cursor as isize;
        self.cursor = next;
        let (page, margin) = (self.page(), self.margin());
        if delta < 0 && self.cursor < self.scroll + margin {
            self.scroll = self.cursor.saturating_sub(margin);
        }
        if delta > 0 && self.cursor + margin >= self.scroll + page {
            self.scroll = (self.cursor + margin + 1).saturating_sub(page);
        }
        self.scroll = self.scroll.min(self.max_scroll());
        self.move_cursor(self.cursor);
    }

    /// Moves the view and the cursor together, as half and whole pages do.
    fn page_by(&mut self, delta: isize) {
        self.scroll = self.scroll.saturating_add_signed(delta).min(self.max_scroll());
        // Up stays up, so a page of prose between two cards doesn't send it back.
        let row = self.snap(self.cursor.saturating_add_signed(delta), delta > 0);
        self.move_cursor(row);
    }

    /// Scrolls the view alone, as the wheel does, and pulls the cursor back on screen
    /// inside the margin.
    fn scroll_view(&mut self, delta: isize) {
        self.scroll = self.scroll.saturating_add_signed(delta).min(self.max_scroll());
        let margin = self.margin();
        let low = match self.scroll {
            0 => 0,
            scroll => scroll + margin,
        };
        let high = match self.scroll >= self.max_scroll() {
            true => self.last_row(),
            false => (self.scroll + self.page()).saturating_sub(margin + 1),
        };
        let high = high.max(low);
        let row = self.cursor.clamp(low, high);
        // Over rows that don't take the cursor, such as long prose, it stays behind
        // rather than pull the view back.
        let row = self.snap(row, row > self.cursor);
        match (low..=high).contains(&row) {
            true => self.move_cursor(row),
            false => self.cursor_away = true,
        }
    }

    /// Puts `row` at the top of the screen with the cursor on it, as moving to a file,
    /// stop, or hunk does.
    fn jump_to(&mut self, row: usize) {
        self.scroll = row.min(self.max_scroll());
        self.move_cursor(row);
    }

    /// Records that the selected walkthrough item has been shown.
    fn mark_visited(&mut self) {
        if self.view == View::Walkthrough
            && let Some(visited) = self.visited.get_mut(self.selected)
        {
            *visited = true;
        }
    }

    fn items(&self) -> usize {
        self.rows.item_starts.len()
    }

    /// The file whose rows contain `row`, if there is one, which a search that finds no
    /// file leaves none of.
    fn file_at(&self, row: usize) -> Option<usize> {
        if row >= self.rows.rows.len() {
            return None;
        }
        self.rows.item_starts.partition_point(|&start| start <= row).checked_sub(1)
    }

    fn select_file(&mut self, index: usize) {
        let Some(&start) = self.rows.item_starts.get(index) else {
            return;
        };
        self.jump_to(start);
        self.reveal_selection = true;
    }

    fn step_file(&mut self, forward: bool) {
        let current = self.selected;
        match forward {
            true => self.select_first(current + 1..self.items()),
            false if self.item_scrolled() => self.select_file(current),
            false => self.select_first((0..current).rev()),
        }
    }

    /// Selects the first of `items` with rows, which a file the search leaves out has none
    /// of.
    fn select_first(&mut self, mut items: impl Iterator<Item = usize>) {
        let starts = &self.rows.item_starts;
        let first = items.find(|&item| {
            let end = starts.get(item + 1).copied().unwrap_or(self.rows.rows.len());
            starts.get(item).is_some_and(|&start| start < end)
        });
        if let Some(item) = first {
            self.select_file(item);
        }
    }

    /// Whether the search finds each file of the tree, or nothing when it shows them all.
    fn shown(&self) -> Vec<bool> {
        let Some(needle) = self.searching().map(Search::needle) else {
            return Vec::new();
        };
        self.state
            .files
            .iter()
            .zip(self.code.iter())
            .map(|(file, code)| search::in_file(&needle, file, code))
            .collect()
    }

    /// The search, once it has something to find.
    fn searching(&self) -> Option<&Search> {
        self.search.as_ref().filter(|search| !search.is_blank())
    }

    fn type_search(&mut self, key: KeyEvent) {
        let Some(search) = &mut self.search else {
            return;
        };
        match key.code {
            KeyCode::Esc => self.close_search(),
            // Alt+enter goes back too, where the terminal can't tell shift+enter.
            KeyCode::Enter if key.modifiers.intersects(KeyModifiers::SHIFT | KeyModifiers::ALT) => {
                self.step_found(false)
            }
            KeyCode::Enter => self.step_found(true),
            _ if edit_line(&mut search.query, key) => self.find_from_cursor(),
            _ => {}
        }
    }

    /// Shows the files with matches for the search as it now is, and goes to the first
    /// match at or after the cursor.
    fn find_from_cursor(&mut self) {
        // A match in a walkthrough's prose leaves the cursor on the next line it can rest
        // on, so the search goes on from the match instead, found by what its row shows,
        // since cards that fold again move the rows.
        let at_match = self
            .search
            .as_ref()
            .and_then(|search| search.found.get(search.current))
            .filter(|_| self.view == View::Walkthrough)
            .map(|found| {
                let shown = |row: usize| self.rows.rows[row].clone();
                let card = self.header_of(found.row).map(shown);
                (shown(found.row), card, found.old_side, self.file_at(found.row))
            });
        self.rebuild();
        let cursor = self.cursor;
        if let Some(search) = &mut self.search {
            let rows = &self.rows;
            let again = at_match.and_then(|(shown, card, old_side, item)| {
                let from = item.and_then(|item| rows.item_starts.get(item)).copied();
                // A line of code is the same in its own card, as two files may share one.
                let in_card = |row: usize| match (&card, header_in(rows, row)) {
                    (Some(card), Some(header)) => same_row(&rows.rows[header], card),
                    (None, None) => true,
                    _ => false,
                };
                search.found.iter().position(|found| {
                    found.row >= from.unwrap_or(0)
                        && found.old_side == old_side
                        && same_row(&rows.rows[found.row], &shown)
                        && in_card(found.row)
                })
            });
            search.current = again.unwrap_or_else(|| {
                search.found.iter().position(|found| found.row >= cursor).unwrap_or(0)
            });
        }
        self.show_found();
    }

    fn step_found(&mut self, forward: bool) {
        let Some(search) = self.search.as_mut().filter(|search| !search.found.is_empty()) else {
            return;
        };
        let count = search.found.len();
        search.current = match forward {
            true => (search.current + 1) % count,
            false => (search.current + count - 1) % count,
        };
        self.show_found();
    }

    fn show_found(&mut self) {
        let Some(found) =
            self.search.as_ref().and_then(|search| search.found.get(search.current)).cloned()
        else {
            return;
        };
        self.cursor_old = self.style == DiffStyle::Split && found.old_side;
        self.move_cursor(found.row);
        // A match in a walkthrough's prose, which the cursor can't rest on, shows too, and
        // the cursor stays off the screen when the prose is taller than it.
        self.reveal_row(found.row);
        self.cursor_away = !(self.scroll..self.scroll + self.page()).contains(&self.cursor);
        self.scroll_to_found(&found);
    }

    fn scroll_to_found(&mut self, found: &Found) {
        let text = match &self.rows.rows[found.row] {
            Row::Line(code) => Some(&code.line.text),
            Row::Pair(old, new) => match found.old_side {
                true => old.as_ref(),
                false => new.as_ref(),
            }
            .map(|code| &code.line.text),
            _ => None,
        };
        let (Some(text), Some(at)) = (text, found.at.first()) else {
            return;
        };
        let start = text::width(&text::sanitize(&text[..at.start]));
        let end = start + text::width(&text::sanitize(&text[at.clone()]));
        let room = self.code_width();
        if start < self.scroll_x || end > self.scroll_x + room {
            self.scroll_x = start.saturating_sub(room / 4).min(self.max_scroll_x());
        }
    }

    fn close_search(&mut self) {
        let line = self.target_at(self.cursor, self.cursor_old);
        let shown = self.rows.rows.get(self.cursor).cloned();
        // A match in prose taller than the screen stays in view, with the cursor below it.
        let away = self.cursor_away;
        // The file in the tree, or the stop in a walkthrough.
        let item = self.file_at(self.cursor);
        // A folded file or card the search opened stays open while the cursor is on its line.
        let header = self.header_of(self.cursor).filter(|_| line.is_some());
        if let Some((path, hunks, viewed)) =
            header.and_then(|at| fold_key(&self.rows, &self.state.files, &self.marks, at))
            && self.folds.folded(path, hunks, viewed)
        {
            self.folds.open(path, hunks);
        }
        self.search = None;
        self.rebuild();
        let Some(item) = item.filter(|_| !away) else {
            return;
        };
        let starts = &self.rows.item_starts;
        let rows = starts.get(item).copied().unwrap_or(0)
            ..starts.get(item + 1).copied().unwrap_or(self.rows.rows.len());
        // The cursor's line, or else the header it was on, such as a card's whose path
        // matched.
        let row = match (line, shown) {
            (Some(line), _) => rows
                .into_iter()
                .find(|&row| self.target_at(row, line.old_side).as_ref() == Some(&line)),
            (None, Some(shown)) => {
                rows.into_iter().find(|&row| same_row(&self.rows.rows[row], &shown))
            }
            (None, None) => None,
        };
        match row {
            Some(row) => self.move_cursor(row),
            None => self.select_file(item),
        }
    }

    /// The cells left for code on one side, after the line numbers and the sign.
    fn code_width(&self) -> usize {
        let width = usize::from(self.diff_area.width);
        let numbers = self.rows.number_width;
        match self.style {
            DiffStyle::Unified => width.saturating_sub(2 * numbers + 3),
            DiffStyle::Split => (width.saturating_sub(1) / 2).saturating_sub(numbers + 2),
        }
    }

    /// The farthest sideways scroll, which puts the end of the longest line at the edge.
    pub fn max_scroll_x(&self) -> usize {
        self.rows.longest_line.saturating_sub(self.code_width())
    }

    fn pan(&mut self, delta: isize) {
        self.scroll_x = self.scroll_x.saturating_add_signed(delta).min(self.max_scroll_x());
    }

    fn step_hunk(&mut self, forward: bool) {
        let starts = &self.rows.hunk_starts;
        let target = match forward {
            true => starts.iter().find(|&&start| start > self.cursor),
            false => starts.iter().rev().find(|&&start| start < self.cursor),
        };
        if let Some(&target) = target {
            self.jump_to(target);
        }
    }

    /// Whether the cursor is past the first row of the selected item it can rest on.
    fn item_scrolled(&self) -> bool {
        self.rows
            .item_starts
            .get(self.selected)
            .is_some_and(|&start| self.snap(start, true) < self.cursor)
    }

    fn build_walkthrough_rows(&self, width: u16) -> Option<Rows> {
        let walkthrough = self.walkthrough.as_ref()?;
        let search = self.searching().map(Search::needle);
        let folding = narrative::Folding { folds: &self.folds, search: search.as_deref() };
        let mut rows = narrative::build(
            &self.state.files,
            &self.code,
            walkthrough,
            self.style,
            width,
            &self.marks,
            folding,
        );
        self.attach_comments(&mut rows, false);
        Some(rows)
    }

    /// Puts review threads, drafts, and answers under their lines; `tree` also shows
    /// drafts whose line is gone under their file.
    fn attach_comments(&self, rows: &mut Rows, tree: bool) {
        let comments = self
            .state
            .pull_request
            .as_ref()
            .map_or(&[][..], |pull_request| &pull_request.comments[..]);
        let cards = comments::Cards {
            comments,
            threads: &self.threads,
            drafts: &self.drafts,
            answers: &self.answers,
            agent: &self.agent,
            composing: self
                .composer
                .as_ref()
                .map(|composer| (&composer.purpose, composer.text.as_str())),
            author: &self.author,
        };
        comments::attach(rows, &self.state.files, &self.code, &cards, tree);
    }

    /// The line of a card the cursor is on, which beside another card is the one on the
    /// cursor's side.
    fn card_at_cursor(&self) -> Option<&Row> {
        let card = match self.rows.rows.get(self.cursor)? {
            row @ Row::Comment { .. } => row,
            Row::Beside(pair) if self.cursor_old => &pair.0,
            Row::Beside(pair) => &pair.1,
            _ => return None,
        };
        // The space between cards belongs to none of them.
        Some(card).filter(|card| !card.is_gap())
    }

    /// The comment card the cursor is on, if any.
    fn comment_at_cursor(&self) -> Option<CommentRef> {
        match self.card_at_cursor()? {
            Row::Comment { reference, .. } => Some(*reference),
            _ => None,
        }
    }

    /// Asks which review to submit.
    fn choose_review(&mut self) {
        let choice = Choice {
            title: "Submit a review".to_owned(),
            options: vec![
                ('c', Chosen::Review(ReviewEvent::Comment), "Comment".into()),
                ('a', Chosen::Review(ReviewEvent::Approve), "Approve".into()),
                ('r', Chosen::Review(ReviewEvent::RequestChanges), "Request changes".into()),
            ],
        };
        self.chooser = Some(choice);
    }

    /// Takes what GitHub accepted: the comment it has shows once a refresh reads it.
    pub fn sent(&mut self, send: Send, draft: Option<&Draft>) {
        self.send_error = None;
        if let Some(draft) = draft {
            self.drafts.sent(draft);
        }
        self.notice = Some(match send {
            Send::Comment(_) => "Comment sent.".to_owned(),
            Send::Review { event, drafts, .. } => {
                for draft in drafts {
                    self.drafts.sent(&draft);
                }
                self.summaries.remove(&format!("summary:{}", event.name()));
                "Review submitted.".to_owned()
            }
        });
        self.refresh = true;
        self.rebuild();
    }

    /// Takes what GitHub refused: a review's summary stays for the next try, and a
    /// comment goes back to being written under its line, to send again with Enter.
    pub fn send_failed(&mut self, send: Send, draft: Option<&Draft>, error: String) {
        match (send, draft) {
            (Send::Review { event, body, head_sha, base_sha, .. }, _) => {
                if !body.is_empty() {
                    let id = format!("summary:{}", event.name());
                    self.summaries.insert(
                        id.clone(),
                        super::drafts::Summary {
                            id,
                            body,
                            reviewed_head: head_sha,
                            reviewed_base: base_sha,
                        },
                    );
                }
            }
            (Send::Comment(_), Some(draft)) => {
                self.drafts.remove(draft.id);
                self.refused.push_back((draft.clone(), error.clone()));
                // Text being written, a search, or a choice stays, and the comment comes back
                // once it is done, so the keys meant for it don't go to the comment.
                match self.taking_input() {
                    true => self.rebuild_keeping_lines(),
                    false => self.write_refused(),
                }
            }
            (Send::Comment(_), None) => {}
        }
        self.send_error = Some(error);
    }

    /// Text to print on exit for unfinished pull request comments and review summaries.
    pub fn unsent(&self) -> Vec<String> {
        let writing = self
            .composer
            .as_ref()
            .filter(|composer| {
                matches!(
                    composer.purpose,
                    Purpose::NewDraft(_) | Purpose::PostComment(_) | Purpose::EditDraft(_, _)
                )
            })
            .filter(|_| self.state.pull_request.is_some())
            .map(|composer| composer.text.trim().to_owned())
            .filter(|text| !text.is_empty());
        let refused = self.refused.iter().map(|(draft, _)| draft.body.clone());
        let pending = self
            .drafts
            .written()
            .filter(|draft| draft.head_sha.is_some() && !draft.posting)
            .map(|draft| format!("{}: {}", draft.label(), draft.body));
        let comments = writing.into_iter().chain(refused).chain(pending);
        let editing = self.composer.as_ref().and_then(|composer| match composer.purpose {
            Purpose::ReviewBody(event) => {
                Some((format!("summary:{}", event.name()), composer.text.as_str()))
            }
            _ => None,
        });
        let review = self
            .summaries
            .values()
            .filter(|summary| editing.as_ref().is_none_or(|(id, _)| id != &summary.id))
            .map(|s| s.body.as_str())
            .chain(editing.as_ref().map(|(_, body)| *body))
            .filter(|text| !text.trim().is_empty())
            .map(|text| format!("A review wasn't sent to GitHub. Its summary was:\n{text}"));
        comments
            .map(|text| format!("A comment wasn't sent to GitHub:\n{text}"))
            .chain(review)
            .collect()
    }

    fn taking_input(&self) -> bool {
        self.browser.is_some()
            || self.composer.is_some()
            || self.search.is_some()
            || self.chooser.is_some()
            || self.show_help
    }

    /// Writes the next comment GitHub refused under its line again, to send with Enter.
    fn write_refused(&mut self) {
        if self.taking_input() {
            return;
        }
        let Some((draft, error)) = self.refused.pop_front() else {
            return;
        };
        if self.state.pull_request.as_ref().map(|pr| &pr.head_sha) != draft.head_sha.as_ref()
            || draft.base_sha.as_ref().is_some_and(|base| {
                self.state.pull_request.as_ref().and_then(|pr| pr.base_sha.as_ref()) != Some(base)
            })
        {
            self.drafts.add(Draft { posting: false, ..draft });
            self.rebuild_keeping_lines();
            self.notice =
                Some("The PR changed. Review the draft on the new diff before posting.".into());
            return;
        }
        let target = self.draft_target(&draft);
        // Its line comes into view, as it is written under it.
        self.go_to(&target);
        let title = format!("Comment on {}", target.label());
        self.open_composer(Purpose::PostComment(target), title, draft.body.clone());
        if let Some(composer) = &mut self.composer {
            composer.draft = Some(draft);
        }
        // The text being written hides the bottom line's error, so it shows beside it.
        self.notice = Some(format!("Not sent: {error}"));
    }

    /// Moves the cursor to `target`'s line, when the diff shows it.
    /// Moves the cursor to `target`'s line, when the diff shows it, and says whether it did.
    fn go_to(&mut self, target: &Target) -> bool {
        let line = (0..self.rows.rows.len())
            .find(|&row| self.target_at(row, target.old_side).as_ref() == Some(target));
        if let Some(row) = line {
            self.cursor_old = self.style == DiffStyle::Split && target.old_side;
            self.move_cursor(row);
        }
        line.is_some()
    }

    /// The line `draft` is on, as the cursor would have it.
    fn draft_target(&self, draft: &Draft) -> Target {
        let sections = self
            .state
            .files
            .iter()
            .find(|file| file.path == draft.path)
            .map(|file| &file.sections[..])
            .unwrap_or_default();
        let section = sections
            .iter()
            .position(|section| Some(section.kind) == draft.section)
            .unwrap_or_default();
        Target {
            path: draft.path.clone(),
            section,
            line: draft.line,
            old_side: draft.old_side,
            text: draft.text.clone(),
        }
    }

    /// Takes the review chosen, and asks for its summary.
    fn finish_pick(&mut self, chosen: Chosen) {
        match chosen {
            Chosen::Review(event) => {
                let title = "Review summary, which may be empty".to_owned();
                let summary = self
                    .summaries
                    .get(&format!("summary:{}", event.name()))
                    .map(|draft| draft.body.clone())
                    .unwrap_or_default();
                self.open_composer(Purpose::ReviewBody(event), title, summary);
            }
            Chosen::Agent(outgoing) => self.to_send = Some(outgoing),
        }
    }

    /// Asks which agent's terminal takes the comments, when there are several.
    pub fn choose_agent(&mut self, outgoing: Outgoing, agents: Vec<AgentTerminal>) {
        let title = format!("Send {} to", outgoing.amount());
        let options = ('1'..='9')
            .zip(agents)
            .map(|(key, agent)| {
                let block = agent.block.as_str();
                let id_tail = block.get(block.len().saturating_sub(4)..).unwrap_or(block);
                let label = format!("{} …{id_tail}", agent.agent);
                let outgoing = Outgoing { to: Some(agent), ..outgoing.clone() };
                (key, Chosen::Agent(outgoing), label)
            })
            .collect();
        self.chooser = Some(Choice { title, options });
    }

    pub fn review_comments(&self) -> Option<(usize, String)> {
        comments::review_comments(
            &self.state.files,
            &self.code,
            &self.drafts,
            self.comments_prefix.as_deref(),
        )
    }

    pub fn sent_comments(&mut self, outgoing: &Outgoing, agent: &str) {
        self.notice =
            Some(format!("Pasted {} into {agent}, to send from there.", outgoing.amount()));
    }

    /// Whether the cursor is on a pull request's comment on its way to GitHub, which
    /// stays as it went, and says so.
    fn on_its_way(&mut self) -> bool {
        let on_its_way = self
            .draft_at_cursor()
            .and_then(|id| self.drafts.get(id))
            .is_some_and(|draft| draft.posting || self.sending);
        if on_its_way {
            self.notice = Some("This comment is on its way to GitHub.".to_owned());
        }
        on_its_way
    }

    fn outdated_at_cursor(&self) -> bool {
        matches!(self.card_at_cursor(), Some(Row::Comment { outdated: true, .. }))
    }

    fn draft_at_cursor(&self) -> Option<u64> {
        match self.comment_at_cursor()? {
            CommentRef::Draft(id) => Some(id),
            CommentRef::Thread(_) | CommentRef::Answer(_) | CommentRef::Input => None,
        }
    }

    pub(super) fn summary(&self, event: ReviewEvent, body: &str) -> Option<super::drafts::Summary> {
        let id = format!("summary:{}", event.name());
        let pr = self.state.pull_request.as_ref()?;
        let previous = self.summaries.get(&id).filter(|s| s.body.trim() == body.trim());
        let reviewed_head =
            previous.map_or_else(|| pr.head_sha.clone(), |s| s.reviewed_head.clone());
        Some(super::drafts::Summary {
            id,
            body: body.into(),
            reviewed_head,
            reviewed_base: previous
                .map_or_else(|| pr.base_sha.clone(), |s| s.reviewed_base.clone()),
        })
    }

    /// Takes the text asked for.
    fn finish_input(&mut self, purpose: Purpose, text: String, draft: Option<Draft>) {
        let text = text.trim().to_owned();
        if let Purpose::ReviewBody(event) = purpose {
            let Some(summary) = self.summary(event, &text) else { return };
            if text.is_empty() {
                self.summaries.remove(&summary.id);
            } else {
                self.summaries.insert(summary.id.clone(), summary.clone());
            }
            let Some(pr) = &self.state.pull_request else { return };
            let drafts: Vec<_> =
                self.drafts.written().filter(|draft| !draft.posting).cloned().collect();
            if (!text.is_empty()
                && (summary.reviewed_head != pr.head_sha
                    || summary.reviewed_base.is_some() && summary.reviewed_base != pr.base_sha))
                || drafts.iter().any(|draft| {
                    draft.head_sha.as_ref() != Some(&pr.head_sha)
                        || draft.base_sha.is_some() && draft.base_sha != pr.base_sha
                })
            {
                self.notice =
                    Some("The PR changed. Remove or edit older drafts before submitting.".into());
                return;
            }
            self.send.push_back(Send::Review {
                event,
                body: text,
                drafts,
                head_sha: pr.head_sha.clone(),
                base_sha: pr.base_sha.clone(),
            });
            return;
        }
        if text.is_empty() {
            return;
        }
        let posting = matches!(purpose, Purpose::PostComment(_));
        match purpose {
            Purpose::Ask(target) => self.ask_about(target, None, text),
            Purpose::EditDraft(_, id) => {
                if let Some(draft) = self.drafts.drafts.iter_mut().find(|draft| draft.id == id) {
                    draft.body = text;
                    draft.head_sha = self.state.pull_request.as_ref().map(|pr| pr.head_sha.clone());
                    draft.base_sha =
                        self.state.pull_request.as_ref().and_then(|pr| pr.base_sha.clone());
                }
                self.rebuild_keeping_lines();
            }
            Purpose::NewDraft(_) | Purpose::PostComment(_) => {
                let Some(draft) = draft else {
                    return;
                };
                let id = self.drafts.add(Draft { body: text, posting, ..draft });
                if posting {
                    self.send.push_back(Send::Comment(id));
                }
                self.rebuild_keeping_lines();
            }
            Purpose::ReviewBody(_) => {}
        }
    }

    /// The kind of the section `target` is in.
    fn section_of(&self, target: &Target) -> SectionKind {
        self.state
            .files
            .iter()
            .find(|file| file.path == target.path)
            .and_then(|file| file.sections.get(target.section))
            .map_or(SectionKind::Unstaged, |section| section.kind)
    }

    /// The question asked about `target`, or about `draft`, which a new one replaces.
    fn asked_about(&self, target: &Target, draft: Option<u64>) -> Option<&Asked> {
        let section = self.section_of(target);
        self.answers.iter().find(|asked| match draft {
            Some(_) => asked.draft == draft,
            None => {
                asked.draft.is_none()
                    && (&asked.target.path, asked.target.old_side, asked.target.line)
                        == (&target.path, target.old_side, target.line)
                    && asked.section == section
            }
        })
    }

    /// Asks for a question about `target`, unless one about it still waits.
    fn ask_line(&mut self, target: Target) {
        if !self.still_waiting(&target, None) {
            let title = format!("Ask {} about {}", self.agent, target.label());
            self.open_composer(Purpose::Ask(target), title, String::new());
        }
    }

    /// Whether a question about `target` or `draft` still waits, which says so.
    fn still_waiting(&mut self, target: &Target, draft: Option<u64>) -> bool {
        let waiting = self.asked_about(target, draft).is_some_and(|asked| asked.answer.is_none());
        if waiting {
            self.notice = Some(format!("Still waiting for {}.", self.agent));
        }
        waiting
    }

    /// Asks the agent `question` about `target` or `draft`, in place of what was asked
    /// about it before, as Codiff keeps one answer to a note, unless that still waits.
    fn ask_about(&mut self, target: Target, draft: Option<u64>, question: String) {
        if self.still_waiting(&target, draft) {
            return;
        }
        if let Some(id) = self.asked_about(&target, draft).map(|asked| asked.id) {
            self.answers.retain(|asked| asked.id != id);
        }
        self.questions += 1;
        let section = self.section_of(&target);
        self.answers.push(Asked {
            id: self.questions,
            target,
            section,
            draft,
            question,
            answer: None,
            started: Instant::now(),
        });
        self.to_ask.push(self.questions);
        self.rebuild_keeping_lines();
    }

    pub fn rewrap(&mut self, width: u16) {
        if self.rows.wrap_width == width {
            return;
        }
        self.rows.wrap_width = width;
        let cards = !self.threads.is_empty()
            || !self.drafts.drafts.is_empty()
            || !self.answers.is_empty()
            || self.composer.is_some();
        if self.view == View::Walkthrough || cards {
            self.rebuild_keeping_lines();
        }
    }

    pub fn set_style(&mut self, style: DiffStyle) {
        if style == self.style {
            return;
        }
        self.style = style;
        self.rebuild();
    }

    /// Marks or unmarks what the cursor is on: a file in the tree, or a card in the
    /// walkthrough.
    fn toggle_viewed(&mut self) {
        match self.view {
            View::Tree => {
                let Some(file) = self.file_at(self.cursor) else {
                    return;
                };
                // The cursor rests on the header, which stays when the file collapses.
                self.cursor = self.rows.item_starts[file];
                self.toggle_file_viewed(file);
            }
            View::Walkthrough => {
                if let Some(header) = self.card_at(self.cursor) {
                    self.cursor = header;
                    self.toggle_header_viewed(header);
                }
            }
        }
    }

    /// The header row of the walkthrough card that `row` is in, if any.
    fn card_at(&self, row: usize) -> Option<usize> {
        self.header_of(row).filter(|header| matches!(self.rows.rows[*header], Row::Card { .. }))
    }

    fn toggle_file_viewed(&mut self, file: usize) {
        self.folds.clear(&self.state.files[file].path, &[]);
        let before = self.viewed.clone();
        self.viewed.toggle_file(&self.state.files[file], &self.fingerprints[file]);
        self.refresh_marks(&before);
    }

    fn marks(&self) -> Marks {
        Marks::new(&self.viewed, &self.state.files, &self.fingerprints, &self.hunk_ids)
    }

    /// Recomputes the marks after the reviewer changed them from `before`, and queues
    /// each file whose whole-file mark flipped for GitHub when this is a pull request,
    /// with its own marks before and after, so a failure can bring back card marks too.
    fn refresh_marks(&mut self, before: &Viewed) {
        let was = std::mem::take(&mut self.marks.files);
        self.marks = self.marks();
        if self.state.pull_request.is_some() {
            for ((file, was), now) in self.state.files.iter().zip(was).zip(&self.marks.files) {
                if was != *now {
                    self.viewed_sync.push(Change {
                        path: file.path.clone(),
                        viewed: *now,
                        before: before.file_marks(file),
                        after: self.viewed.file_marks(file),
                    });
                }
            }
        }
        self.rebuild();
    }

    /// Notes a mark GitHub saved, so a refresh can tell when GitHub changes it again.
    pub fn saved_viewed(&mut self, path: &str, viewed: bool) {
        self.viewed_error = None;
        if let Some(on_github) =
            self.state.pull_request.as_mut().and_then(|pull_request| pull_request.viewed.as_mut())
        {
            match viewed {
                true => on_github.insert(path.to_owned()),
                false => on_github.remove(path),
            };
        }
    }

    /// Puts a file's marks back as GitHub last had them after saving the reviewer's mark
    /// failed. GitHub keeps only whether the whole file is viewed, so card marks made
    /// since then stay when the file shows as GitHub has it.
    pub fn restore_viewed(&mut self, path: &str, marks: &FileMarks, error: String) {
        if let Some(index) = self.state.files.iter().position(|file| file.path == path) {
            let (file, fingerprint) = (&self.state.files[index], &self.fingerprints[index]);
            if viewed::marks_file(marks, file, fingerprint) != self.viewed.file(file, fingerprint) {
                self.viewed.put_file_marks(file, marks);
                self.marks = self.marks();
                self.rebuild();
            }
        }
        self.viewed_error = Some(format!("Could not sync Viewed for {path} with GitHub: {error}"));
    }

    /// Marks or unmarks the file or card whose header is `row`, as its checkbox does.
    fn toggle_header_viewed(&mut self, row: usize) {
        match self.rows.rows.get(row).cloned() {
            Some(Row::File(file)) => self.toggle_file_viewed(file),
            Some(Row::Card { file, hunks, .. }) => {
                self.folds.clear(&self.state.files[file].path, &hunks);
                let before = self.viewed.clone();
                self.viewed.toggle_hunks(&self.state.files[file], &self.fingerprints[file], &hunks);
                self.refresh_marks(&before);
            }
            _ => {}
        }
    }

    /// Folds or unfolds the file or card the cursor is in, from its header.
    fn toggle_fold(&mut self) {
        let Some(header) = self.header_of(self.cursor) else {
            return;
        };
        self.cursor = header;
        let Some((path, hunks, viewed)) =
            fold_key(&self.rows, &self.state.files, &self.marks, header)
        else {
            return;
        };
        self.folds.toggle(path, hunks, viewed);
        self.rebuild();
    }

    /// Rebuilds the rows after only the rows that wrap changed, as when the width changes
    /// or an answer comes in, keeping the cursor and the view on their lines.
    pub(super) fn rebuild_keeping_lines(&mut self) {
        let (cursor, scroll) = (place(&self.rows, self.cursor), place(&self.rows, self.scroll));
        self.rebuild();
        self.cursor = row_at(&self.rows, cursor);
        self.scroll = row_at(&self.rows, scroll);
    }

    /// Rebuilds the rows of the view that shows after the style or the viewed marks change.
    fn rebuild(&mut self) {
        // An answer stays while its draft does, or while its line keeps its number and code.
        let (files, code, drafts) = (&self.state.files, &self.code, &self.drafts);
        self.answers.retain(|asked| match asked.draft {
            Some(id) => drafts.get(id).is_some(),
            None => {
                let target = &asked.target;
                let at = files.iter().position(|file| file.path == target.path);
                let section = at.and_then(|at| {
                    let sections = &files[at].sections;
                    sections.iter().position(|section| section.kind == asked.section)
                });
                at.zip(section).is_some_and(|place| {
                    comments::has_line(code, place, target.old_side, target.line, &target.text)
                })
            }
        });
        let active = match self.view {
            View::Tree => {
                let shown = self.shown();
                self.tree = tree::build(&self.state.files, &shown);
                // A file with matches opens, as in Codiff.
                let unfold = self.searching().is_some();
                let mut tree = rows::build(
                    &self.state.files,
                    &self.code,
                    self.style,
                    &self.marks,
                    &self.folds,
                    &shown,
                    unfold,
                );
                tree.wrap_width = self.rows.wrap_width;
                self.attach_comments(&mut tree, true);
                tree
            }
            View::Walkthrough => {
                self.build_walkthrough_rows(self.rows.wrap_width).unwrap_or_default()
            }
        };
        self.scroll = rebase(&self.rows, &active, self.scroll, self.selected);
        self.cursor = rebase(&self.rows, &active, self.cursor, self.selected);
        self.rows = active;
        self.cursor = self.settle(self.cursor);
        self.reveal_cursor();
        if let Some(search) = &mut self.search {
            search.find_in(&self.rows, &self.state.files);
        }
    }

    pub fn handle_key(&mut self, key: KeyEvent) {
        if keys::interrupts(key) {
            self.quit = true;
            return;
        }
        self.notice = None;
        if let Some(browser) = &mut self.browser {
            if browser.key(key) {
                self.browser = None;
                self.write_refused();
            }
            return;
        }
        if self.composer.is_some() {
            self.compose(key);
            return;
        }
        if self.search.is_some() {
            self.type_search(key);
            self.write_refused();
            return;
        }
        if let Some(chooser) = &self.chooser {
            let chosen = match key.code {
                KeyCode::Char(character) => chooser
                    .options
                    .iter()
                    .find(|(key, ..)| *key == character)
                    .map(|(_, chosen, _)| chosen.clone()),
                _ => None,
            };
            if chosen.is_some() || key.code == KeyCode::Esc {
                self.chooser = None;
            }
            if let Some(chosen) = chosen {
                self.finish_pick(chosen);
            }
            self.write_refused();
            return;
        }
        if self.show_help {
            // The scrolling keys move through a help too tall for the screen; others close it.
            match self.keymap.action(key) {
                Some(Action::MoveDown) => self.help_scroll += 1,
                Some(Action::MoveUp) => self.help_scroll = self.help_scroll.saturating_sub(1),
                _ => {
                    self.show_help = false;
                    self.write_refused();
                }
            }
            return;
        }
        let Some(action) = self.keymap.action(key) else {
            return;
        };
        // A key acts on the cursor, so it comes back into view to show what it acted on.
        self.cursor_away = false;
        let half_page = (self.page() / 2) as isize;
        match action {
            Action::Quit => self.quit = true,
            Action::OpenWalkthrough => self.toggle_walkthrough(),
            Action::History | Action::PullRequests => {
                let tab = if action == Action::History { Tab::History } else { Tab::PullRequests };
                self.browser = Some(Browser::new(&self.state, tab));
            }
            Action::OpenInbox | Action::MergePullRequest => self.inbox_request = Some(action),
            Action::SearchDiffs => self.search = Some(Search::default()),
            Action::Help => {
                self.show_help = true;
                self.help_scroll = 0;
            }
            Action::ToggleFocus => {
                if self.focus == Focus::Diff {
                    self.focus = Focus::Files;
                    self.sidebar_hidden = false;
                } else {
                    self.focus = Focus::Diff;
                }
            }
            Action::ToggleSidebar => {
                self.sidebar_hidden = !self.sidebar_hidden;
                if self.sidebar_hidden {
                    self.focus = Focus::Diff;
                }
            }
            Action::ToggleViewed => self.toggle_viewed(),
            Action::ToggleCollapse => self.toggle_fold(),
            Action::Refresh => {
                self.refresh = true;
                self.regenerate = self.may_regenerate();
            }
            Action::Ask => {
                if self.on_its_way() {
                    return;
                }
                // A draft is asked about as it is, as Codiff's Ask does, unless its line is gone.
                if self.outdated_at_cursor() {
                    self.notice = Some("This draft's line is gone; delete it.".to_owned());
                    return;
                }
                let asking = match self.draft_at_cursor().and_then(|id| self.drafts.get(id)) {
                    Some(draft) => {
                        Some((self.draft_target(draft), Some((draft.id, draft.body.clone()))))
                    }
                    None => {
                        self.target_at(self.cursor, self.cursor_old).map(|target| (target, None))
                    }
                };
                let Some((target, draft)) = asking else {
                    return;
                };
                match draft {
                    Some((id, question)) => self.ask_about(target, Some(id), question),
                    None => self.ask_line(target),
                }
            }
            Action::PostComment if self.state.pull_request.is_none() => {
                self.notice = Some("Posting a comment requires a pull request.".into());
            }
            Action::Comment | Action::PostComment => {
                if let Some(id) = self.draft_at_cursor() {
                    if self.on_its_way() || self.outdated_at_cursor() {
                        return;
                    }
                    if action == Action::PostComment {
                        let draft = self
                            .drafts
                            .drafts
                            .iter_mut()
                            .find(|draft| draft.id == id)
                            .expect("selected draft");
                        draft.posting = true;
                        self.send.push_back(Send::Comment(id));
                        self.rebuild_keeping_lines();
                        return;
                    }
                    let draft = self.drafts.get(id).expect("selected draft");
                    let target = self.draft_target(draft);
                    self.open_composer(
                        Purpose::EditDraft(target, id),
                        format!("Edit {}", draft.label()),
                        draft.body.clone(),
                    );
                    return;
                }
                if let Some(target) = self.target_at(self.cursor, self.cursor_old) {
                    let title = format!("Comment on {}", target.label());
                    let purpose = if action == Action::PostComment {
                        Purpose::PostComment(target)
                    } else {
                        Purpose::NewDraft(target)
                    };
                    self.open_composer(purpose, title, String::new());
                }
            }
            Action::SubmitReview => match &self.state.pull_request {
                None => self.notice = Some("Reviews are for pull requests.".to_owned()),
                Some(_) if self.sending => self.notice = Some("Still sending.".to_owned()),
                Some(_) => self.choose_review(),
            },
            Action::SendComments => {
                if self.state.pull_request.is_some() {
                    self.notice = Some("Comments on a pull request go to GitHub.".to_owned());
                    return;
                }
                if self.to_send.is_some() || self.delivering {
                    self.notice = Some("Still sending the comments.".to_owned());
                    return;
                }
                let Some((count, text)) = self.review_comments() else {
                    self.notice = Some("No comments to send.".to_owned());
                    return;
                };
                if self.in_rex.is_none() {
                    self.quit = true;
                } else {
                    self.to_send = Some(Outgoing { count, text, to: None });
                }
            }
            Action::DeleteComment => match self.comment_at_cursor() {
                Some(CommentRef::Draft(_)) if self.on_its_way() => {}
                Some(CommentRef::Draft(id)) => {
                    self.drafts.remove(id);
                    self.rebuild();
                }
                Some(CommentRef::Answer(id)) => {
                    self.answers.retain(|asked| asked.id != id);
                    self.rebuild();
                }
                _ => {}
            },
            Action::ToggleDiffStyle => {
                // Unified knows an unchanged line by its new number, whichever side split
                // had the cursor on.
                let deleted = matches!(
                    self.rows.rows.get(self.cursor),
                    Some(Row::Pair(Some(left), _)) if left.line.kind == LineKind::Deleted
                );
                let line = self.target_at(self.cursor, self.cursor_old && deleted);
                self.set_style(match self.style {
                    DiffStyle::Split => DiffStyle::Unified,
                    DiffStyle::Unified => DiffStyle::Split,
                });
                self.cursor_old &= self.style == DiffStyle::Split;
                if let Some(line) = line {
                    self.go_to(&line);
                }
            }
            Action::SwitchSide => {
                if self.style == DiffStyle::Split {
                    self.cursor_old = !self.cursor_old;
                }
            }
            _ if self.focus == Focus::Files => self.handle_files_action(action),
            Action::MoveDown => self.step_cursor(1),
            Action::MoveUp => self.step_cursor(-1),
            Action::ScrollLeft => self.pan(-PAN),
            Action::ScrollRight => self.pan(PAN),
            Action::HalfPageDown => self.page_by(half_page),
            Action::HalfPageUp => self.page_by(-half_page),
            Action::PageDown => self.page_by(self.page() as isize),
            Action::PageUp => self.page_by(-(self.page() as isize)),
            Action::Top => self.jump_to(0),
            Action::Bottom => {
                self.scroll = self.max_scroll();
                self.move_cursor(self.last_row());
            }
            Action::NextFile => self.step_file(true),
            Action::PreviousFile => self.step_file(false),
            Action::NextHunk => self.step_hunk(true),
            Action::PreviousHunk => self.step_hunk(false),
        }
    }

    /// In the file tree, moving keys move the selection instead of the diff.
    fn handle_files_action(&mut self, action: Action) {
        let (selected, items) = (self.selected, self.items());
        match action {
            Action::MoveDown => self.select_first(selected + 1..items),
            Action::MoveUp => self.select_first((0..selected).rev()),
            Action::Top => self.select_first(0..items),
            Action::Bottom => self.select_first((0..items).rev()),
            _ => {}
        }
    }

    pub fn handle_mouse(&mut self, mouse: MouseEvent) {
        // The help or text being written takes the mouse, so nothing reaches the diff
        // beneath. The wheel scrolls the help, as its keys do.
        if self.show_help {
            match mouse.kind {
                MouseEventKind::ScrollDown => self.help_scroll += 1,
                MouseEventKind::ScrollUp => self.help_scroll = self.help_scroll.saturating_sub(1),
                _ => {}
            }
            return;
        }
        // A choice takes no clicks, so nothing under it is pressed.
        if self.taking_input() {
            return;
        }
        let position = Position::new(mouse.column, mouse.row);
        let in_files = self.files_area.contains(position);
        match mouse.kind {
            MouseEventKind::ScrollDown if in_files => {
                self.tree_scroll = self.tree_scroll.saturating_add(3)
            }
            MouseEventKind::ScrollUp if in_files => {
                self.tree_scroll = self.tree_scroll.saturating_sub(3)
            }
            MouseEventKind::ScrollRight => self.pan(PAN),
            MouseEventKind::ScrollLeft => self.pan(-PAN),
            // Many terminals send Shift with the wheel for sideways scrolling.
            MouseEventKind::ScrollDown if mouse.modifiers.contains(KeyModifiers::SHIFT) => {
                self.pan(PAN)
            }
            MouseEventKind::ScrollUp if mouse.modifiers.contains(KeyModifiers::SHIFT) => {
                self.pan(-PAN)
            }
            MouseEventKind::ScrollDown => self.scroll_view(3),
            MouseEventKind::ScrollUp => self.scroll_view(-3),
            MouseEventKind::Down(MouseButton::Left) if in_files => {
                let entry = self.tree_scroll + usize::from(mouse.row - self.files_area.y);
                let item = match self.view {
                    View::Tree => match self.tree.get(entry) {
                        Some(Entry::File { index, .. }) => Some(*index),
                        _ => None,
                    },
                    View::Walkthrough => self.outline.get(entry).and_then(Outline::item),
                };
                if let Some(item) = item {
                    self.select_file(item);
                    self.focus = Focus::Files;
                }
            }
            MouseEventKind::Down(MouseButton::Left) if self.diff_area.contains(position) => {
                self.focus = Focus::Diff;
                let row = match (mouse.row == self.diff_area.y, self.sticky()) {
                    (true, Some(header)) => header,
                    _ => self.scroll + usize::from(mouse.row - self.diff_area.y),
                };
                if row >= self.rows.rows.len() || self.snap(row, true) != row {
                    return;
                }
                // A header's checkbox marks it viewed, and the rest of it folds it.
                if matches!(self.rows.rows[row], Row::File(_) | Row::Card { .. }) {
                    self.move_cursor(row);
                    match view::on_checkbox(self.diff_area.right() - mouse.column) {
                        true => self.toggle_header_viewed(row),
                        false => self.toggle_fold(),
                    }
                    return;
                }
                self.cursor_old = self.style == DiffStyle::Split
                    && mouse.column < self.diff_area.x + self.diff_area.width / 2;
                self.move_cursor(row);
                // A click on code asks about that line, on the side clicked.
                if let Some(target) = self.target_at(row, self.cursor_old) {
                    self.ask_line(target);
                }
            }
            _ => {}
        }
    }
}
