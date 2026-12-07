//! Picks another review without changing the checkout.
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use codiff_core::git::{git, git_ok};
use codiff_core::repo::{Options, ReviewState, pull_request, read_state};
use codiff_core::source::{PullRequestRef, Source, Target, default_github_repository};
use ratatui::Frame;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::layout::{Constraint, Layout};
use ratatui::style::Stylize;
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Clear, Paragraph};
use std::pin::Pin;

use super::highlight::Palette;
use super::text::sanitize;
use crate::watcher::Watcher;

const PAGE_SIZE: usize = 50;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Tab {
    History,
    PullRequests,
}

#[derive(Default)]
struct Entry {
    reference: String,
    subject: String,
    author: String,
    date: String,
    source: Option<Source>,
}

pub struct Opened {
    pub state: ReviewState,
    pub source: Option<Source>,
    pub watcher: Option<Watcher>,
}

enum Loaded {
    Entries {
        entries: Vec<Entry>,
        repository: Option<(String, String)>,
        next_cursor: Option<String>,
    },
    Review(Box<Opened>),
}

pub struct Browser {
    tab: Tab,
    root: PathBuf,
    repository: Option<(String, String)>,
    entries: Vec<Entry>,
    query: String,
    selected: usize,
    page: usize,
    next_cursor: Option<String>,
    more: bool,
    error: Option<String>,
    loading: Option<Pin<Box<dyn Future<Output = Result<Loaded>> + Send>>>,
    opening: Option<Target>,
}

impl Browser {
    pub fn new(state: &ReviewState, tab: Tab) -> Self {
        let mut browser = Self {
            tab,
            root: state.root.clone(),
            repository: state
                .pull_request
                .as_ref()
                .map(|pr| (pr.reference.owner.clone(), pr.reference.repo.clone())),
            entries: Vec::new(),
            query: String::new(),
            selected: 0,
            page: 0,
            next_cursor: None,
            more: true,
            error: None,
            loading: None,
            opening: None,
        };
        browser.start_tab(tab);
        if tab == Tab::History && state.files.is_empty() {
            // Skip the empty "Local changes" row. Loading the first page clamps the
            // selection back to it when the repository has no commits yet.
            browser.selected = 1;
        }
        browser
    }

    fn start_tab(&mut self, tab: Tab) {
        self.tab = tab;
        self.entries.clear();
        self.selected = 0;
        self.query.clear();
        self.page = 0;
        self.next_cursor = None;
        self.more = true;
        self.opening = None;
        if tab == Tab::History {
            self.entries.push(Entry { subject: "Local changes".into(), ..Entry::default() });
        }
        self.load_page(false);
    }

    fn load_page(&mut self, debounce: bool) {
        self.error = None;
        let (tab, root, repo, page) =
            (self.tab, self.root.clone(), self.repository.clone(), self.page);
        let query = self.query.clone();
        let cursor = self.next_cursor.clone();
        // Keep subsequent history pages on the same tip if HEAD moves while browsing.
        let history_head = self.entries.iter().find_map(|entry| match &entry.source {
            Some(Source::Commit(oid)) => Some(oid.clone()),
            _ => None,
        });
        self.loading = Some(Box::pin(async move {
            let (entries, repository, next_cursor) = match tab {
                Tab::History => (history(&root, page, history_head.as_deref()).await?, repo, None),
                Tab::PullRequests => {
                    if debounce {
                        tokio::time::sleep(std::time::Duration::from_millis(220)).await;
                    }
                    let (owner, repo) = match repo {
                        Some(repo) => repo,
                        None => default_github_repository(&root)
                            .await?
                            .context("No GitHub remote in this repository.")?,
                    };
                    let result = pull_request::list_open(
                        &root,
                        &owner,
                        &repo,
                        &query,
                        cursor.as_deref(),
                        PAGE_SIZE,
                    )
                    .await?;
                    let entries = result
                        .entries
                        .into_iter()
                        .map(|pr| Entry {
                            reference: format!("#{}", pr.number),
                            subject: sanitize(&pr.title),
                            source: Some(Source::PullRequest(PullRequestRef {
                                owner: owner.clone(),
                                repo: repo.clone(),
                                number: pr.number,
                            })),
                            ..Entry::default()
                        })
                        .collect();
                    (entries, Some((owner, repo)), result.next_cursor)
                }
            };
            Ok(Loaded::Entries { entries, repository, next_cursor })
        }));
    }

    fn matches(&self) -> impl Iterator<Item = &Entry> {
        let query = self.query.trim().to_lowercase();
        self.entries.iter().filter(move |entry| {
            if self.tab == Tab::PullRequests || query.is_empty() {
                return true;
            }
            let Some(Source::Commit(oid)) = &entry.source else { return false };
            oid.contains(&query)
                || entry.subject.to_lowercase().contains(&query)
                || entry.author.to_lowercase().contains(&query)
        })
    }

    fn query_changed(&mut self) {
        self.selected = 0;
        if self.tab == Tab::PullRequests {
            self.entries.clear();
            self.next_cursor = None;
            self.page = 0;
            self.more = true;
            self.load_page(true);
        }
    }

    pub fn filter(&mut self, text: &str) {
        if self.opening.is_some() || text.is_empty() {
            return;
        }
        self.query.push_str(text);
        self.query_changed();
    }

    /// Returns true to dismiss the picker.
    pub fn key(&mut self, key: KeyEvent) -> bool {
        let count = self.matches().count() + usize::from(self.more);
        match key.code {
            KeyCode::Esc => return true,
            KeyCode::Tab | KeyCode::BackTab => self.start_tab(match self.tab {
                Tab::History => Tab::PullRequests,
                Tab::PullRequests => Tab::History,
            }),
            _ if self.opening.is_some() => {}
            KeyCode::Down => self.selected = (self.selected + 1).min(count.saturating_sub(1)),
            KeyCode::Up => self.selected = self.selected.saturating_sub(1),
            KeyCode::Home => self.selected = 0,
            KeyCode::End => self.selected = count.saturating_sub(1),
            KeyCode::Backspace if self.query.pop().is_some() => self.query_changed(),
            KeyCode::Char(c)
                if !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
            {
                self.filter(&c.to_string())
            }
            KeyCode::Enter if self.loading.is_none() => {
                let selected = self.matches().nth(self.selected).map(|entry| entry.source.clone());
                if let Some(source) = selected {
                    self.opening = Some(Target { repo: self.root.clone(), source });
                    self.error = None;
                } else if self.more {
                    self.load_page(false);
                }
            }
            _ => {}
        }
        false
    }

    pub fn draw(&self, frame: &mut Frame, palette: &Palette) {
        let area = frame.area();
        let title = match self.tab {
            Tab::History => " Repository history ".into(),
            Tab::PullRequests => match &self.repository {
                Some((owner, repo)) => {
                    format!(" Open GitHub PRs · {} ", sanitize(&format!("{owner}/{repo}")))
                }
                None => " Open GitHub PRs ".into(),
            },
        };
        frame.render_widget(Clear, area);
        let block = Block::bordered()
            .style(palette.code)
            .border_style(palette.code.fg(palette.muted))
            .title(Span::styled(title, palette.code.bold()));
        let inner = block.inner(area);
        frame.render_widget(block, area);
        let [search, list, status, hints] = Layout::vertical([
            Constraint::Length(1),
            Constraint::Fill(1),
            Constraint::Length(1),
            Constraint::Length(1),
        ])
        .areas(inner);
        frame.render_widget(
            Line::from(vec![
                Span::raw("Filter: ").fg(palette.focus).bold(),
                Span::raw(self.query.as_str()),
            ])
            .style(palette.bar()),
            search,
        );
        let more = (self.more && self.loading.is_none()).then_some(
            if self.error.is_some() && self.page == 0 { "Retry" } else { "Load more…" },
        );
        let more = more.map(|label| Entry { subject: label.to_owned(), ..Entry::default() });
        let entries = self.matches().chain(more.iter());
        let skip = (self.selected + 1).saturating_sub(usize::from(list.height));
        for ((index, entry), row) in entries.enumerate().skip(skip).zip(list.rows()) {
            let selected = index == self.selected;
            let style = if selected { palette.selected() } else { palette.code };
            let marker = if selected { "› " } else { "  " };
            let mut label = Line::from(Span::raw(marker).fg(palette.focus).bold());
            if !entry.reference.is_empty() {
                label.push_span(Span::raw(entry.reference.as_str()).fg(palette.reference));
                label.push_span("  ");
            }
            let subject = Span::raw(entry.subject.as_str());
            label.push_span(if selected { subject.bold() } else { subject });
            if !entry.author.is_empty() {
                label.push_span(Span::raw(format!("  ·  {}", entry.author)).fg(palette.muted));
            }
            // Give the subject priority in a narrow pane. With room, dates line up
            // along the right edge even when a subject or author is unusually long.
            if !entry.date.is_empty() && row.width >= 60 {
                let [body, date] =
                    Layout::horizontal([Constraint::Fill(1), Constraint::Length(12)]).areas(row);
                frame.render_widget(label.style(style), body);
                frame.render_widget(
                    Line::from(entry.date.as_str()).right_aligned().style(style.fg(palette.muted)),
                    date,
                );
            } else {
                if !entry.date.is_empty() {
                    label.push_span(Span::raw(format!("  ·  {}", entry.date)).fg(palette.muted));
                }
                frame.render_widget(label.style(style), row);
            }
        }
        let message = if let Some(error) = &self.error {
            error.as_str()
        } else if self.opening.is_some() {
            "Opening review…"
        } else if self.loading.is_some() {
            "Loading…"
        } else if self.tab == Tab::History && !self.more && self.entries.len() == 1 {
            "No commits yet."
        } else if !self.more && self.matches().next().is_none() {
            if self.query.is_empty() { "No open pull requests." } else { "No matching entries." }
        } else {
            ""
        };
        frame.render_widget(
            Paragraph::new(message).fg(if self.error.is_some() {
                palette.deleted_sign
            } else {
                palette.muted
            }),
            status,
        );
        let other = if self.tab == Tab::History { "PRs" } else { "history" };
        frame.render_widget(
            Paragraph::new(format!("↑/↓ select · enter open · tab {other} · esc back"))
                .fg(palette.muted),
            hints,
        );
    }

    /// The future stays in the picker between keystrokes. Closing or replacing it
    /// drops the in-flight Git or GitHub command along with its results.
    pub async fn next(browser: &mut Option<Self>, options: Options) -> Option<Opened> {
        let Some(browser) = browser else { return std::future::pending().await };
        if browser.loading.is_none()
            && let Some(Target { repo: root, source }) = browser.opening.clone()
        {
            browser.loading = Some(Box::pin(async move {
                let watcher = if super::watched(source.as_ref()) {
                    Some(Watcher::start(root.clone()).await)
                } else {
                    None
                };
                let state = read_state(&root, source.as_ref(), options).await?;
                Ok(Loaded::Review(Box::new(Opened { state, source, watcher })))
            }));
        }
        let Some(work) = &mut browser.loading else { return std::future::pending().await };
        let result = work.await;
        browser.loading = None;
        browser.opening = None;
        match result {
            Ok(Loaded::Review(review)) => return Some(*review),
            Ok(Loaded::Entries { entries, repository, next_cursor }) => {
                browser.repository = repository;
                browser.more = match browser.tab {
                    Tab::History => entries.len() == PAGE_SIZE,
                    Tab::PullRequests => next_cursor.is_some(),
                };
                browser.next_cursor = next_cursor;
                browser.entries.extend(entries);
                browser.page += 1;
                let count = browser.matches().count() + usize::from(browser.more);
                browser.selected = browser.selected.min(count.saturating_sub(1));
            }
            Err(error) => browser.error = Some(sanitize(&format!("{error:#}"))),
        }
        None
    }
}

async fn history(root: &Path, page: usize, head: Option<&str>) -> Result<Vec<Entry>> {
    if head.is_none() && !git_ok(root, &["rev-parse", "--verify", "HEAD"]).await {
        return Ok(Vec::new());
    }
    let log = git(
        root,
        &[
            "log",
            "--no-color",
            "--no-show-signature",
            "--no-notes",
            "-z",
            "--format=%H%x00%h%x00%as%x00%s%x00%aN",
            &format!("-{PAGE_SIZE}"),
            &format!("--skip={}", page * PAGE_SIZE),
            head.unwrap_or("HEAD"),
            "--",
        ],
    )
    .await?;
    let mut fields = log.split_terminator('\0');
    let mut entries = Vec::new();
    while let [Some(oid), Some(short), Some(date), Some(subject), Some(author)] =
        std::array::from_fn(|_| fields.next())
    {
        entries.push(Entry {
            reference: sanitize(short),
            subject: sanitize(subject),
            author: sanitize(author),
            date: sanitize(date),
            source: Some(Source::Commit(oid.into())),
        });
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tui::highlight::Mode;
    use ratatui::{Terminal, backend::TestBackend, style::Modifier};

    #[test]
    fn history_filters_subject_author_and_full_hash() {
        let state = ReviewState { root: PathBuf::new(), files: vec![], pull_request: None };
        let mut browser = Browser::new(&state, Tab::History);
        browser.entries.push(Entry {
            reference: "abcd123".into(),
            subject: "Fix colors".into(),
            author: "Zoë".into(),
            date: "2026-12-07".into(),
            source: Some(Source::Commit("abcd1234567890".into())),
        });
        for (query, count) in [
            ("  ", 2),
            (" FIX ", 1),
            ("4567890", 1),
            ("zOË", 1),
            ("local changes", 0),
            ("2026-12", 0),
            ("fxclr", 0),
        ] {
            browser.query = query.into();
            assert_eq!(browser.matches().count(), count, "{query}");
        }
    }

    #[test]
    fn selected_history_rows_keep_their_reference_and_metadata_colors() {
        let state = ReviewState { root: PathBuf::new(), files: vec![], pull_request: None };
        let mut browser = Browser::new(&state, Tab::History);
        browser.entries.push(Entry {
            reference: "abcd123".into(),
            subject: "Fix colors".into(),
            author: "Zoë".into(),
            date: "2026-12-07".into(),
            source: Some(Source::Commit("abcd123".into())),
        });
        browser.selected = 1;
        let mut terminal = Terminal::new(TestBackend::new(80, 10)).unwrap();
        for mode in [Mode::Light, Mode::Dark] {
            let palette = Palette::new(mode);
            terminal.draw(|frame| browser.draw(frame, &palette)).unwrap();
            let row = &terminal.backend().buffer();
            for (x, symbol, color) in [
                (1, "›", palette.focus),
                (3, "a", palette.reference),
                (12, "F", palette.code.fg.unwrap()),
                (27, "Z", palette.muted),
                (69, "2", palette.muted),
            ] {
                let cell = &row[(x, 3)];
                assert_eq!(cell.symbol(), symbol);
                assert_eq!((cell.fg, cell.bg), (color, palette.selection));
                assert!(!cell.modifier.contains(Modifier::REVERSED));
            }
            assert_eq!(row[(40, 3)].bg, palette.selection);
            assert_eq!(Some(row[(40, 2)].bg), palette.code.bg);
        }
    }
}
