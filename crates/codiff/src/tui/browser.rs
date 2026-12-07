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
use ratatui::text::Line;
use ratatui::widgets::{Block, Clear, Paragraph};
use std::pin::Pin;

use super::text::sanitize;
use crate::watcher::Watcher;

const PAGE_SIZE: usize = 50;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Tab {
    History,
    PullRequests,
}

struct Entry {
    label: String,
    source: Option<Source>,
}

pub struct Opened {
    pub state: ReviewState,
    pub source: Option<Source>,
    pub watcher: Option<Watcher>,
}

enum Loaded {
    Entries { entries: Vec<Entry>, repository: Option<(String, String)> },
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
            more: true,
            error: None,
            loading: None,
            opening: None,
        };
        browser.start_tab(tab);
        browser
    }

    fn start_tab(&mut self, tab: Tab) {
        self.tab = tab;
        self.entries.clear();
        self.selected = 0;
        self.query.clear();
        self.page = 0;
        self.more = true;
        self.opening = None;
        if tab == Tab::History {
            self.entries.push(Entry { label: "Local changes".into(), source: None });
        }
        self.load_page();
    }

    fn load_page(&mut self) {
        self.error = None;
        let (tab, root, repo, page) =
            (self.tab, self.root.clone(), self.repository.clone(), self.page);
        // Keep subsequent history pages on the same tip if HEAD moves while browsing.
        let history_head = self.entries.iter().find_map(|entry| match &entry.source {
            Some(Source::Commit(oid)) => Some(oid.clone()),
            _ => None,
        });
        self.loading = Some(Box::pin(async move {
            let (entries, repository) = match tab {
                Tab::History => (history(&root, page, history_head.as_deref()).await?, repo),
                Tab::PullRequests => {
                    let (owner, repo) = match repo {
                        Some(repo) => repo,
                        None => default_github_repository(&root)
                            .await?
                            .context("No GitHub remote in this repository.")?,
                    };
                    let entries =
                        pull_request::list_open(&root, &owner, &repo, page + 1, PAGE_SIZE)
                            .await?
                            .into_iter()
                            .map(|pr| Entry {
                                label: format!("#{}  {}", pr.number, sanitize(&pr.title)),
                                source: Some(Source::PullRequest(PullRequestRef {
                                    owner: owner.clone(),
                                    repo: repo.clone(),
                                    number: pr.number,
                                })),
                            })
                            .collect();
                    (entries, Some((owner, repo)))
                }
            };
            Ok(Loaded::Entries { entries, repository })
        }));
    }

    fn matches(&self) -> impl Iterator<Item = &Entry> {
        let query = self.query.to_lowercase();
        self.entries
            .iter()
            .filter(move |entry| query.is_empty() || entry.label.to_lowercase().contains(&query))
    }

    pub fn filter(&mut self, text: &str) {
        if self.opening.is_some() {
            return;
        }
        self.query.push_str(text);
        self.selected = 0;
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
            KeyCode::Backspace => {
                self.query.pop();
                self.selected = 0;
            }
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
                    self.load_page();
                }
            }
            _ => {}
        }
        false
    }

    pub fn draw(&self, frame: &mut Frame) {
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
        let block = Block::bordered().title(title);
        let inner = block.inner(area);
        frame.render_widget(block, area);
        let [search, list, status, hints] = Layout::vertical([
            Constraint::Length(1),
            Constraint::Fill(1),
            Constraint::Length(1),
            Constraint::Length(1),
        ])
        .areas(inner);
        frame.render_widget(Paragraph::new(format!("Filter: {}", self.query)), search);
        let more = self.more.then_some(if self.error.is_some() && self.page == 0 {
            "Retry"
        } else {
            "Load more…"
        });
        let labels = self.matches().map(|entry| entry.label.as_str()).chain(more);
        let skip = (self.selected + 1).saturating_sub(usize::from(list.height));
        let lines = labels
            .enumerate()
            .skip(skip)
            .take(usize::from(list.height))
            .map(|(index, label)| {
                if index == self.selected {
                    Line::from(format!("› {label}")).reversed()
                } else {
                    Line::from(format!("  {label}"))
                }
            })
            .collect::<Vec<_>>();
        frame.render_widget(Paragraph::new(lines), list);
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
        frame.render_widget(Paragraph::new(message), status);
        let other = if self.tab == Tab::History { "PRs" } else { "history" };
        frame.render_widget(
            Paragraph::new(format!("↑/↓ select · enter open · tab {other} · esc back")),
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
            Ok(Loaded::Entries { entries, repository }) => {
                browser.repository = repository;
                browser.more = entries.len() == PAGE_SIZE;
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
            "--format=%H%x00%h  %as  %s  ·  %aN",
            &format!("-{PAGE_SIZE}"),
            &format!("--skip={}", page * PAGE_SIZE),
            head.unwrap_or("HEAD"),
            "--",
        ],
    )
    .await?;
    let mut fields = log.split_terminator('\0');
    let mut entries = Vec::new();
    while let (Some(oid), Some(label)) = (fields.next(), fields.next()) {
        entries.push(Entry { label: sanitize(label), source: Some(Source::Commit(oid.into())) });
    }
    Ok(entries)
}
