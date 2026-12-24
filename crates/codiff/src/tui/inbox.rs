//! The terminal Inbox uses the same local actions as the desktop. Editing or
//! confirming pins an item to the revision the user saw, even during a refresh.
use anyhow::{Context, Result, ensure};
use clap::Parser;
use crossterm::event::{Event, EventStream, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use crossterm::execute;
use crossterm::terminal::{BeginSynchronizedUpdate, EndSynchronizedUpdate};
use futures_util::StreamExt;
use ratatui::layout::{Constraint, Layout};
use ratatui::style::Stylize;
use ratatui::text::Line;
use ratatui::widgets::{Block, Clear, Paragraph, Wrap};
use ratatui::{DefaultTerminal, Frame};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::time::Duration;
use unicode_segmentation::UnicodeSegmentation;

use super::{Screen, highlight::Palette, keys, text};
use crate::{
    cli::Cli,
    config,
    inbox::{self as api, execute, snapshot, visible},
};

fn value<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default()
}
fn label(v: &Value, key: &str) -> String {
    text::sanitize(value(v, key))
}
fn items<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v[key].as_array().map_or(&[], Vec::as_slice)
}

#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum Panel {
    #[default]
    Rows,
    Search,
    Help,
    Thread,
    Subscribe,
    Subscriptions,
    Snooze,
    Activity,
    Discuss,
    Reply,
    Review,
    Merge,
    Confirm(&'static str),
}

#[derive(Default)]
struct Inbox {
    snapshot: Value,
    selected: usize,
    query: String,
    all: bool,
    notifications: bool,
    panel: Panel,
    input: String,
    cursor: usize,
    notice: String,
    pinned: Value,
    unsubscribe: bool,
    initial_review: usize,
    method: usize,
    scroll: u16,
}

const METHODS: [&str; 3] = ["squash", "rebase", "merge"];
const HELP: &str = "↑↓ select   Enter diff   / filter   S review   M merge   d discuss   z snooze   x remove   a all   ? help   q back";

impl Inbox {
    fn rows(&self) -> Vec<&Value> {
        let query = self.query.trim_start_matches('@').to_lowercase();
        if self.notifications {
            return items(&self.snapshot, "notifications")
                .iter()
                .filter(|n| {
                    (n["state"] == "inbox" || self.all && n["state"] != "decision")
                        && (query.is_empty()
                            || ["repo", "author", "title", "summary", "category", "kind"]
                                .iter()
                                .any(|k| value(n, k).to_lowercase().contains(&query)))
                })
                .collect();
        }
        items(&self.snapshot, "items")
            .iter()
            .filter(|item| {
                (self.all
                    || visible(item)
                        && matches!(value(item, "status"), "ready" | "decision" | "feedback"))
                    && (query.is_empty()
                        || ["title", "id", "status", "author", "summary"]
                            .iter()
                            .any(|key| value(item, key).to_lowercase().contains(&query)))
            })
            .collect()
    }
    fn current(&self) -> Value {
        self.rows().get(self.selected).copied().cloned().unwrap_or_default()
    }
    fn refresh(&mut self, db: &Connection) -> Result<()> {
        let old = self.current();
        self.snapshot = snapshot(db)?;
        let rows = self.rows();
        self.selected = rows
            .iter()
            .position(|r| r["id"] == old["id"])
            .unwrap_or_else(|| self.selected.min(rows.len().saturating_sub(1)));
        Ok(())
    }
    fn set(&mut self, panel: Panel) {
        self.panel = panel;
        self.scroll = 0;
        if self.editing() {
            self.cursor = self.input.len();
        }
        self.notice.clear()
    }
    fn render(&self, terminal: &mut DefaultTerminal, palette: Palette) -> Result<()> {
        execute!(std::io::stdout(), BeginSynchronizedUpdate)?;
        let drawn = terminal.draw(|frame| self.draw(frame, palette));
        execute!(std::io::stdout(), EndSynchronizedUpdate)?;
        drawn?;
        Ok(())
    }
    fn draw(&self, frame: &mut Frame, p: Palette) {
        let [bar, content, status, hints] = Layout::vertical([
            Constraint::Length(1),
            Constraint::Min(1),
            Constraint::Length(1),
            Constraint::Length(1),
        ])
        .areas(frame.area());
        let rows = self.rows();
        let selected = rows.get(self.selected).copied().unwrap_or(&Value::Null);
        let state = &self.snapshot["settings"];
        let service = if state["paused"] == true {
            "Paused"
        } else if state["runAtLogin"] == true {
            "Background sync"
        } else {
            "Manual sync"
        };
        let title = format!(
            " Inbox  {}   {}   {} repositories   {}  {}",
            rows.len(),
            if self.notifications {
                if self.all { "All notifications" } else { "Notifications" }
            } else if self.all {
                "All"
            } else {
                "Needs attention"
            },
            items(&self.snapshot, "subscriptions").len(),
            service,
            text::sanitize(&self.query)
        );
        frame.render_widget(Paragraph::new(title).style(p.bar().bold()), bar);
        let narrow = content.width < 77;
        let (left, right) = if narrow {
            let [a, b] = Layout::vertical([Constraint::Percentage(50), Constraint::Percentage(50)])
                .areas(content);
            (a, b)
        } else {
            let [a, b] =
                Layout::horizontal([Constraint::Percentage(52), Constraint::Percentage(48)])
                    .areas(content);
            (a, b)
        };
        let capacity = (left.height as usize / 3).max(1);
        let start = self.selected.saturating_sub(capacity - 1);
        let mut lines = vec![];
        for (i, item) in rows.iter().enumerate().skip(start).take(capacity) {
            let style = if i == self.selected { p.selected() } else { p.code };
            let marker = if self.notifications {
                value(item, if item["state"] == "inbox" { "kind" } else { "state" })
            } else if item["removed"] == true {
                "Removed"
            } else if !visible(item) {
                "Snoozed"
            } else if item["queued"] == true {
                "Queued"
            } else {
                value(item, "status")
            };
            let color = match marker {
                "ready" => p.added_sign,
                "feedback" | "Security" => p.deleted_sign,
                _ => p.reference,
            };
            lines.push(Line::from(format!(" {}", label(item, "title"))).style(style.bold()));
            lines.push(
                Line::from(vec![
                    format!(" {} ", text::sanitize(marker)).fg(color),
                    format!(
                        "{}  @{}",
                        label(item, if self.notifications { "repo" } else { "id" }),
                        label(item, "author")
                    )
                    .into(),
                ])
                .style(style),
            );
            lines.push(Line::default());
        }
        if rows.is_empty() {
            lines.push(
                Line::from(if self.notifications {
                    " No notifications"
                } else if items(&self.snapshot, "subscriptions").is_empty() {
                    " + Subscribe to owner/repo"
                } else {
                    " No pending reviews"
                })
                .bold(),
            );
            lines.push(Line::from(" r Sync   a All   ? Help").dim());
        }
        frame.render_widget(
            Paragraph::new(lines)
                .block(Block::default().padding(ratatui::widgets::Padding::vertical(1))),
            left,
        );
        let mut hints_text =
            if content.width < 100 { "Enter diff   ? help   q back" } else { HELP }.to_owned();
        let mut card = vec![];
        let region = if self.panel == Panel::Rows { right } else { content };
        let mut scroll = self.scroll;
        let item =
            if matches!(self.panel, Panel::Rows | Panel::Search) { selected } else { &self.pinned };
        if !item.is_null() {
            card.push(Line::from(label(item, "title")).bold());
            card.push(
                Line::from(format!(
                    "{}  @{}  {}",
                    label(item, "id"),
                    label(item, "author"),
                    label(item, "headSha").chars().take(8).collect::<String>()
                ))
                .dim(),
            );
            card.push(Line::default());
        }
        if self.notifications
            && let Some(job) = items(&self.snapshot, "jobs")
                .iter()
                .find(|j| j["id"] == "notifications" && j["status"] == "error")
        {
            card.insert(
                0,
                Line::from(format!("Sync failed · {}", label(job, "error"))).fg(p.deleted_sign),
            );
        }
        match self.panel {
            Panel::Rows if self.notifications => {
                hints_text="n pull requests   / filter   a all   Enter diff   x done   i ignore   u restore   z snooze 1h".into();
                if !item.is_null() {
                    card.push(Line::from(label(item, "repo")).bold());
                    if item["reason"] == "review_requested"
                        && let Some(pr) = items(&self.snapshot, "items")
                            .iter()
                            .find(|pr| pr["repo"] == item["repo"] && pr["number"] == item["number"])
                    {
                        card.push(Line::from(label(pr, "status")).fg(p.reference));
                        if pr["agentSummary"].is_string() {
                            card.push(Line::from(label(pr, "agentSummary")));
                        }
                    }
                    card.push(Line::from(label(item, "summary")));
                    card.push(Line::default());
                    if item["state"] == "ignored" {
                        card.push(Line::from(label(item, "category")).bold());
                    }
                    card.push(Line::from(label(item, "explanation")).dim());
                    card.push(Line::from(label(item, "url")).dim());
                }
            }
            Panel::Rows => {
                if state["notificationScope"].is_string() {
                    hints_text = format!("n notifications   {hints_text}");
                }
                if item.is_null() && items(&self.snapshot, "subscriptions").is_empty() {
                    card.extend([
                        Line::from("Inbox").bold(),
                        Line::from("Subscribe to a repository with +."),
                        Line::from("Press e to enable background sync."),
                        Line::from("Press r for an immediate sync."),
                    ]);
                } else if !item.is_null() {
                    card.push(Line::from(label(item, "summary")));
                    for finding in items(item, "findings") {
                        card.push(Line::default());
                        card.push(Line::from(label(finding, "title")).fg(p.deleted_sign));
                        card.push(Line::from(label(finding, "body")));
                        if finding["path"].is_string() {
                            let mut path = label(finding, "path");
                            if let Some(n) = finding["line"].as_u64() {
                                path.push_str(&format!(":{n}"));
                            }
                            card.push(Line::from(path).dim());
                        }
                    }
                    if !visible(item) {
                        hints_text = "u restore   ↑↓ select   a active   q back".into();
                    }
                }
            }
            Panel::Help => {
                card.clear();
                card.push(Line::from("Inbox").bold());
                card.extend(
                    [
                        "↑↓ or j/k     Select a pull request",
                        "Enter         Open review",
                        "n             Notifications / pull requests",
                        "x i z u       Done, ignore, snooze one hour, restore notification",
                        "C             Clone and open",
                        "S             Review",
                        "M             Check CI and merge",
                        "d             Discuss with your agent",
                        "z             Snooze",
                        "x / u         Remove / restore",
                        "a             Switch between active and all",
                        "/             Filter",
                        "PgUp/PgDn     Scroll details",
                        "+ / -         Subscribe / unsubscribe",
                        "b             Repositories",
                        "J             Activity",
                        "e             Start / stop background sync",
                        "r             Sync now",
                        "q             Back",
                    ]
                    .into_iter()
                    .map(Line::from),
                );
                hints_text = "↑↓ scroll   Esc back".into();
            }
            Panel::Thread => {
                card.push(Line::from("Discussion").bold());
                if items(item, "discussion").is_empty() {
                    card.extend(self.input.lines().map(|line| Line::from(text::sanitize(line))));
                } else {
                    for turn in items(item, "discussion").chunks(2).rev() {
                        for message in turn {
                            card.push(Line::default());
                            let who = if message["role"] == "user" {
                                "You"
                            } else {
                                value(item, "threadAgent")
                            };
                            card.push(Line::from(text::sanitize(who)).bold());
                            card.extend(
                                value(message, "text")
                                    .lines()
                                    .map(|line| Line::from(text::sanitize(line))),
                            );
                        }
                    }
                }
                hints_text = "d reply   ↑↓ scroll   Esc back".into();
            }
            Panel::Activity => {
                card.clear();
                card.push(Line::from("Activity").bold());
                for j in items(&self.snapshot, "jobs") {
                    card.push(Line::from(format!(
                        "{}   {}  {}",
                        label(j, "status"),
                        label(j, "label"),
                        label(j, "error")
                    )));
                }
                hints_text = "↑↓ scroll   Esc back".into();
            }
            Panel::Subscriptions => {
                card.clear();
                card.push(Line::from("Subscriptions").bold());
                for repo in items(&self.snapshot, "subscriptions") {
                    card.push(Line::from(label(repo, "repo")));
                }
                hints_text = "+ subscribe   - unsubscribe   Esc back".into();
            }
            Panel::Search | Panel::Subscribe | Panel::Discuss | Panel::Reply => {
                let title = match self.panel {
                    Panel::Search => "Filter by repository, author, status or title",
                    Panel::Subscribe if self.unsubscribe => "Unsubscribe (owner/repo)",
                    Panel::Subscribe => "Subscribe (owner/repo)",
                    Panel::Discuss => "Ask agent",
                    _ => "Review",
                };
                if matches!(self.panel, Panel::Search | Panel::Subscribe) {
                    card.clear();
                }
                card.push(Line::from(title).bold());
                let width = usize::from(content.width.saturating_sub(5)).max(1);
                let mut input = self.input.clone();
                input.insert(self.cursor, '▏');
                let cursor_line = text::break_lines(&self.input[..self.cursor], width).len();
                scroll = (card.len() + cursor_line)
                    .saturating_sub(usize::from(content.height.saturating_sub(3)))
                    as u16;
                card.extend(text::break_lines(&input, width).into_iter().map(Line::from));
                hints_text = if matches!(self.panel, Panel::Discuss | Panel::Reply) {
                    "Enter continue   Alt+Enter newline   Ctrl+U clear   Esc cancel"
                } else {
                    "Enter continue   Ctrl+U clear   Esc cancel"
                }
                .into();
            }
            Panel::Snooze => {
                card.clear();
                card.push(Line::from("Snooze").bold());
                card.extend(
                    [
                        "1  One hour",
                        "2  One day",
                        "3  Next push",
                        "4  Until PR author comments",
                        "5  Until anyone comments",
                    ]
                    .map(Line::from),
                );
                hints_text = "1–5 snooze   Esc back".into()
            }
            Panel::Review => {
                card.extend(self.input.lines().map(|line| Line::from(text::sanitize(line))));
                hints_text = "c comment   r request changes   a approve   e edit   Esc back".into()
            }
            Panel::Merge => {
                card.push(Line::from(format!("Merge · {}", METHODS[self.method])).bold());
                for check in items(item, "checks") {
                    card.push(Line::from(format!(
                        "{}   {}",
                        label(check, "status"),
                        label(check, "name")
                    )));
                }
                if items(item, "checks").is_empty() {
                    card.push(Line::from("No checks reported").dim())
                }
                hints_text = format!(
                    "t method   m merge   {}{}   Esc back",
                    if item["queued"] == true { "c cancel queue" } else { "q queue" },
                    if item["canOverride"] == true { "   o override" } else { "" }
                );
            }
            Panel::Confirm(action) => {
                let summary = match action {
                    "start" => "Enable background sync at login",
                    "stop" => "Stop background sync",
                    "override" => "Override requirements and merge",
                    "queue" => "Queue merge",
                    "cancel" => "Cancel queued merge",
                    "request_changes" => "Request changes",
                    "approve" => "Approve",
                    "comment" => "Post comment",
                    "merge" => "Merge now",
                    "unsubscribe" => "Unsubscribe",
                    "clone" => "Clone repository",
                    _ => action,
                };
                card.push(Line::from(format!("{summary}?")).bold().fg(if action == "override" {
                    p.deleted_sign
                } else {
                    p.focus
                }));
                if matches!(action, "comment" | "approve" | "request_changes") {
                    card.extend(self.input.lines().map(|line| Line::from(text::sanitize(line))));
                }
                if matches!(action, "merge" | "queue" | "override") {
                    card.push(Line::from(format!(
                        "{} → {}",
                        METHODS[self.method],
                        label(item, "baseRef")
                    )));
                }
                if action == "unsubscribe" {
                    card.push(Line::from(text::sanitize(&self.input)));
                }
                hints_text = if action == "start" {
                    card.push(Line::from(format!(
                        "Initial reviews   {}",
                        api::INITIAL_REVIEWS[self.initial_review].1
                    )));
                    "Tab change   y confirm   Esc cancel"
                } else {
                    "y confirm   Esc cancel"
                }
                .into()
            }
        }
        let block = Block::bordered()
            .border_style(p.code.fg(p.muted))
            .padding(ratatui::widgets::Padding::horizontal(1));
        let paragraph = Paragraph::new(card).style(p.code).block(block).wrap(Wrap { trim: false });
        frame.render_widget(Clear, region);
        frame.render_widget(paragraph.scroll((scroll, 0)), region);
        let msg = if self.notice.is_empty() {
            " + subscribe   b repositories   e start/stop   r sync   J activity   a all   u restore   C clone"
        } else {
            &self.notice
        };
        frame.render_widget(
            Paragraph::new(text::sanitize(msg)).style(p.code.fg(p.reference)),
            status,
        );
        frame.render_widget(Paragraph::new(hints_text).style(p.bar()), hints);
    }
}

enum Action {
    Back,
    Call(&'static str, Value),
    Redraw,
}

impl Inbox {
    fn key(&mut self, key: KeyEvent) -> Action {
        use Action::{Back, Call, Redraw};
        use KeyCode::{Char, Down, Enter, Esc, PageDown, PageUp, Tab, Up};
        if keys::interrupts(key) {
            return Back;
        }
        let selected = self.current();
        let id = &selected["id"];
        self.notice.clear();
        if key.code == Esc {
            match self.panel {
                Panel::Rows if self.query.is_empty() => return Back,
                Panel::Rows => {
                    self.query.clear();
                    self.selected = 0;
                }
                Panel::Confirm("comment" | "approve" | "request_changes") => {
                    self.set(Panel::Review)
                }
                Panel::Confirm("merge" | "override" | "queue" | "cancel") => self.set(Panel::Merge),
                _ => self.set(Panel::Rows),
            }
            return Redraw;
        }
        if self.editing() {
            if matches!(self.panel, Panel::Reply | Panel::Discuss)
                && key.code == Enter
                && key.modifiers.intersects(KeyModifiers::ALT | KeyModifiers::SHIFT)
            {
                self.insert("\n");
            } else if key.code == Enter {
                match self.panel {
                    Panel::Reply => self.set(Panel::Review),
                    Panel::Search => {
                        self.query = self.input.trim().to_owned();
                        self.selected = 0;
                        self.set(Panel::Rows);
                    }
                    Panel::Subscribe if self.unsubscribe => self.set(Panel::Confirm("unsubscribe")),
                    Panel::Subscribe => {
                        return Call("subscribe", json!({"repo":self.input.trim()}));
                    }
                    Panel::Discuss if !self.input.trim().is_empty() => {
                        return Call("discuss", json!({"id":self.pinned["id"],"body":self.input}));
                    }
                    _ => {}
                }
            } else if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == Char('u') {
                self.input.clear();
                self.cursor = 0;
            } else {
                self.edit(key);
            }
            return Redraw;
        }
        if key.code == PageDown || self.panel != Panel::Rows && key.code == Down {
            self.scroll = self.scroll.saturating_add(if key.code == PageDown { 5 } else { 1 });
            return Redraw;
        }
        if key.code == PageUp || self.panel != Panel::Rows && key.code == Up {
            self.scroll = self.scroll.saturating_sub(if key.code == PageUp { 5 } else { 1 });
            return Redraw;
        }
        match (self.panel, key.code) {
            (Panel::Rows, Char('q')) => return Back,
            (Panel::Rows, Down | Char('j')) => {
                self.selected = (self.selected + 1).min(self.rows().len().saturating_sub(1));
                self.scroll = 0
            }
            (Panel::Rows, Up | Char('k')) => {
                self.selected = self.selected.saturating_sub(1);
                self.scroll = 0
            }
            (Panel::Rows, Char('/')) => {
                self.input = self.query.clone();
                self.set(Panel::Search)
            }
            (Panel::Rows, Char('a') | Tab) => {
                self.all = !self.all;
                self.selected = 0;
                self.scroll = 0;
            }
            (Panel::Rows | Panel::Subscriptions, Char('+' | '-')) => {
                self.input.clear();
                self.pinned = Value::Null;
                self.unsubscribe = key.code == Char('-');
                self.set(Panel::Subscribe)
            }
            (Panel::Rows, Char('b')) => self.set(Panel::Subscriptions),
            (Panel::Rows, Char('J')) => self.set(Panel::Activity),
            (Panel::Rows, Char('r')) => {
                return Call(
                    if self.notifications { "notification-sync" } else { "sync" },
                    json!({}),
                );
            }
            (Panel::Rows, Char('e')) => {
                self.pinned = Value::Null;
                self.initial_review = api::INITIAL_REVIEWS
                    .iter()
                    .position(|(mode, _)| self.snapshot["settings"]["initialReview"] == *mode)
                    .unwrap_or_default();
                self.set(Panel::Confirm(if self.snapshot["settings"]["runAtLogin"] == true {
                    "stop"
                } else {
                    "start"
                }));
            }
            (Panel::Confirm("start"), Tab) => {
                self.initial_review = (self.initial_review + 1) % api::INITIAL_REVIEWS.len()
            }
            (Panel::Confirm("start"), Char('y')) => {
                return Call(
                    "start",
                    json!({"initialReview":api::INITIAL_REVIEWS[self.initial_review].0}),
                );
            }
            (Panel::Confirm("stop"), Char('y')) => return Call("stop", json!({})),
            (Panel::Rows, Char('?')) => self.set(Panel::Help),
            (Panel::Thread, Char('d')) => {
                self.input.clear();
                self.set(Panel::Discuss);
            }
            (Panel::Rows, Char('n')) => {
                if self.snapshot["settings"]["notificationScope"].is_string() || self.notifications
                {
                    self.notifications = !self.notifications;
                    self.all = false;
                    self.selected = 0;
                    self.scroll = 0;
                    self.query.clear()
                } else {
                    self.notice = "Enable imports in Settings → Notifications".into();
                }
            }
            (Panel::Rows, _) if id.is_null() => {}
            (Panel::Rows, code) if self.notifications => {
                if code == Enter && selected["pr"] == true && selected["number"].is_number() {
                    return Call(
                        "open",
                        json!({"id":format!("{}#{}",value(&selected,"repo"),selected["number"])}),
                    );
                }
                let action = match code {
                    Char('x') => "done",
                    Char('i') => "ignore",
                    Char('u') => "restore",
                    Char('z') => "snooze",
                    _ => return Redraw,
                };
                return Call(
                    "notification-action",
                    json!({"id":id,"version":selected["version"],"action":action,"minutes":60}),
                );
            }
            (Panel::Rows, Enter) => return Call("open", json!({"id":id})),
            (Panel::Rows, Char('C')) => {
                self.pinned = selected;
                self.set(Panel::Confirm("clone"))
            }
            (Panel::Rows, Char('u')) => return Call("restore", json!({"id":id})),
            (Panel::Rows, Char('x')) => return Call("remove", json!({"id":id})),
            (Panel::Rows, Char('z')) => {
                self.pinned = selected;
                self.set(Panel::Snooze)
            }
            (Panel::Rows, Char('S' | 'd')) => {
                let review = key.code == Char('S');
                self.input =
                    if review { value(&selected, "feedback").to_owned() } else { String::new() };
                self.pinned = selected;
                self.set(if review {
                    Panel::Reply
                } else if items(&self.pinned, "discussion").is_empty() {
                    Panel::Discuss
                } else {
                    Panel::Thread
                });
            }
            (Panel::Rows, Char('M')) => {
                return Call("checks", json!({"id":id,"headSha":selected["headSha"]}));
            }
            (Panel::Review, Char('e')) => self.set(Panel::Reply),
            (Panel::Review, Char('a')) => self.set(Panel::Confirm("approve")),
            (Panel::Review, Char('r' | 'c')) if !self.input.trim().is_empty() => {
                self.set(Panel::Confirm(if key.code == Char('r') {
                    "request_changes"
                } else {
                    "comment"
                }))
            }
            (Panel::Review, Char('r' | 'c')) => {
                self.notice = "Edit the review to add text first.".into()
            }
            (Panel::Merge, Char('t')) => self.method = (self.method + 1) % METHODS.len(),
            (Panel::Merge, Char('q')) if self.pinned["queued"] != true => {
                self.set(Panel::Confirm("queue"))
            }
            (Panel::Merge, Char('c')) if self.pinned["queued"] == true => {
                self.set(Panel::Confirm("cancel"))
            }
            (Panel::Merge, Char('m')) => self.set(Panel::Confirm("merge")),
            (Panel::Merge, Char('o')) if self.pinned["canOverride"] == true => {
                self.set(Panel::Confirm("override"))
            }
            (Panel::Confirm("clone"), Char('y')) => {
                return Call("open", json!({"id":self.pinned["id"],"clone":true}));
            }
            (Panel::Confirm("unsubscribe"), Char('y')) => {
                return Call("unsubscribe", json!({"repo":self.input.trim()}));
            }
            (Panel::Confirm(action), Char('y')) => {
                let mut input = json!({"id":self.pinned["id"],"headSha":self.pinned["headSha"],"action":action});
                if matches!(action, "comment" | "request_changes" | "approve") {
                    input["body"] = json!(self.input);
                    return Call("review", input);
                }
                input["method"] = json!(METHODS[self.method]);
                return Call("merge", input);
            }
            (Panel::Snooze, Char(n @ '1'..='5')) => {
                let mut input = json!({"id":self.pinned["id"]});
                match n {
                    '3' => input["nextPush"] = json!(true),
                    '4' => input["nextComment"] = json!("author"),
                    '5' => input["nextComment"] = json!("any"),
                    _ => input["minutes"] = json!(if n == '1' { 60 } else { 1440 }),
                }
                return Call("snooze", input);
            }
            _ => {}
        }
        Redraw
    }
    fn insert(&mut self, text: &str) {
        self.input.insert_str(self.cursor, text);
        self.cursor += text.len();
    }

    fn edit(&mut self, key: KeyEvent) {
        use KeyCode::*;
        let previous =
            self.input[..self.cursor].grapheme_indices(true).next_back().map_or(0, |(i, _)| i);
        let next =
            self.cursor + self.input[self.cursor..].graphemes(true).next().map_or(0, str::len);
        match key.code {
            Left => self.cursor = previous,
            Right => self.cursor = next,
            Home => self.cursor = 0,
            End => self.cursor = self.input.len(),
            Backspace => {
                self.input.replace_range(previous..self.cursor, "");
                self.cursor = previous;
            }
            Delete => self.input.replace_range(self.cursor..next, ""),
            Char(c)
                if !key.modifiers.intersects(
                    KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER,
                ) =>
            {
                self.input.insert(self.cursor, c);
                self.cursor += c.len_utf8();
            }
            _ => {}
        }
    }

    fn editing(&self) -> bool {
        matches!(self.panel, Panel::Search | Panel::Subscribe | Panel::Discuss | Panel::Reply)
    }
}

pub async fn run() -> Result<()> {
    let cfg = config::location().as_deref().map(config::load).transpose()?.unwrap_or_default();
    let mut ui = Inbox::default();
    loop {
        let opened = {
            let mut screen = Screen::open(&cfg)?;
            browse(
                &mut screen.terminal,
                &mut EventStream::new(),
                Palette::new(screen.mode),
                &mut ui,
                None,
            )
            .await?
        };
        let Some((url, path)) = opened else { return Ok(()) };
        let cli = Cli::try_parse_from(["codiff", "--tui", "--here", &url, &path])?;
        if let Err(err) = crate::run_review(cli, &mut None).await {
            ui.notice = format!("{err:#}")
        }
    }
}

async fn browse(
    terminal: &mut DefaultTerminal,
    keys: &mut EventStream,
    palette: Palette,
    ui: &mut Inbox,
    merge: Option<Value>,
) -> Result<Option<(String, String)>> {
    let db = api::open()?;
    ui.refresh(&db)?;
    let direct = merge.is_some();
    let mut pending = merge.map(|data| Action::Call("checks", data));
    loop {
        ui.render(terminal, palette)?;
        let action = if let Some(next) = pending.take() {
            next
        } else {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(2)) => {
                    if matches!(ui.panel, Panel::Rows | Panel::Activity | Panel::Subscriptions) {
                        ui.refresh(&db)?;
                    }
                    continue
                },
                event = keys.next() => match event.transpose()? {
                    None => return Ok(None),
                    Some(Event::Key(key)) if key.kind == KeyEventKind::Press => ui.key(key),
                    Some(Event::Paste(data)) if ui.editing() => {
                        ui.insert(&data);
                        continue
                    }
                    _ => continue
                }
            }
        };
        match action {
            Action::Back => return Ok(None),
            Action::Redraw if direct && ui.panel == Panel::Rows => return Ok(None),
            Action::Redraw => continue,
            Action::Call(verb, input) => {
                ui.notice = format!("{verb}…");
                ui.render(terminal, palette)?;
                let head = input["headSha"].clone();
                match execute(&db, verb, input).await {
                    Err(e) if direct => return Err(e),
                    Err(e) => {
                        ui.notice = format!("{e:#}");
                        continue;
                    }
                    Ok(reply) => match verb {
                        "open" => {
                            let path = reply["path"].as_str().context("No local checkout")?;
                            let url = reply["url"].as_str().context("No pull request URL")?;
                            ui.set(Panel::Rows);
                            return Ok(Some((url.into(), path.into())));
                        }
                        "discuss" => {
                            if let Ok(item) = api::show(&db, value(&ui.pinned, "id")) {
                                ui.pinned = item;
                            }
                            ui.input = value(&reply, "text").to_owned();
                            ui.set(Panel::Thread);
                        }
                        "checks" => {
                            if head.is_string() && reply["headSha"] != head {
                                if direct {
                                    anyhow::bail!("PR changed. Refresh the diff before merging.")
                                }
                                ui.notice =
                                    "New revision. Refresh and review it before merging.".into();
                                ui.refresh(&db)?;
                                continue;
                            }
                            ui.pinned = reply;
                            ui.set(Panel::Merge)
                        }
                        _ => {
                            ui.set(Panel::Rows);
                            ui.refresh(&db)?;
                            ui.notice = match verb {
                                "remove" => {
                                    "Removed. Use a to view all, then u to restore.".to_owned()
                                }
                                "subscribe" => "Subscribed. Press r to sync.".to_owned(),
                                "review" => "Review submitted.".to_owned(),
                                "merge" => "Merge updated.".to_owned(),
                                _ => String::new(),
                            };
                            if direct {
                                return Ok(None);
                            }
                        }
                    },
                }
            }
        }
    }
}

/// Re-use the same Inbox controls from a regular PR review. The viewer keeps
/// its session open until the user explicitly chooses another PR.
pub(super) async fn from_review(
    terminal: &mut DefaultTerminal,
    keys: &mut EventStream,
    app: &mut super::App,
    options: super::Options,
    merge: bool,
) -> Result<Option<super::browser::Opened>> {
    let request = if merge {
        let pr = app.state.pull_request.as_ref().context("Only pull requests can be merged")?;
        let r = &pr.reference;
        Some(
            json!({"id":format!("{}/{}#{}",r.owner,r.repo,r.number),"headSha":pr.head_sha,"title":pr.title,"author":pr.author}),
        )
    } else {
        None
    };
    let mut ui = Inbox::default();
    if let Some(request) = &request {
        ui.pinned = request.clone();
        ui.set(Panel::Merge);
    }
    let Some((url, path)) =
        browse(terminal, keys, Palette::new(app.mode), &mut ui, request).await?
    else {
        if merge && !ui.notice.is_empty() {
            app.notice = Some(ui.notice);
        }
        return Ok(None);
    };
    let target = codiff_core::source::parse_target(&[url, path], &std::env::current_dir()?).await?;
    ensure!(
        matches!(target.source, Some(codiff_core::source::Source::PullRequest(_))),
        "Missing pull request"
    );
    let state =
        codiff_core::repo::read_state(&target.repo, target.source.as_ref(), options).await?;
    Ok(Some(super::browser::Opened { state, source: target.source, watcher: None }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use KeyCode::{Char, Enter, Esc, Home, Right};

    fn fixture() -> Inbox {
        Inbox {
            snapshot: json!({"items":[
              {"id":"org/repo#1","title":"Unicode 雪", "author":"Sam","headSha":"seen","status":"feedback","feedback":"☃雪"},
              {"id":"org/repo#2","status":"waiting"},
              {"id":"org/repo#3","status":"ready","removed":true}
            ]}),
            ..Default::default()
        }
    }

    #[test]
    fn notification_keys_do_not_trigger_pr_actions() {
        let mut ui = fixture();
        ui.snapshot["settings"] = json!({"notificationScope":"all"});
        ui.snapshot["notifications"] = json!([
            {"id":"1","state":"decision"},
            {"id":"2","state":"ignored"},
            {"id":"3","state":"inbox","version":"v1","pr":false}
        ]);
        for key in [Char('n'), Char('S'), Char('M'), Enter] {
            assert!(matches!(ui.key(key.into()), Action::Redraw));
        }
        let Action::Call("notification-action", data) = ui.key(Char('x').into()) else {
            panic!("expected notification action")
        };
        assert_eq!(data, json!({"id":"3","version":"v1","action":"done","minutes":60}));
        ui.key(Char('n').into());
        assert!(matches!(ui.key(Enter.into()), Action::Call("open", _)));
    }

    #[test]
    fn start_confirms_initial_reviews_and_cancel_discards_the_choice() {
        let mut ui = fixture();
        for key in [Char('e'), KeyCode::Tab, Esc, Char('e')] {
            assert!(matches!(ui.key(key.into()), Action::Redraw));
        }
        assert_eq!(ui.initial_review, 0);
        ui.key(KeyCode::Tab.into());
        ui.key(KeyCode::Tab.into());
        let Action::Call("start", data) = ui.key(Char('y').into()) else {
            panic!("expected start")
        };
        assert_eq!(data, json!({"initialReview":"all"}));
    }

    #[test]
    fn snooze_until_a_comment_pins_the_selected_pr() {
        for (key, audience) in [('4', "author"), ('5', "any")] {
            let mut ui = fixture();
            ui.key(Char('z').into());
            let Action::Call("snooze", data) = ui.key(Char(key).into()) else {
                panic!("expected snooze")
            };
            assert_eq!(data, json!({"id":"org/repo#1", "nextComment":audience}));
        }
    }

    #[test]
    fn review_requires_confirmation_and_pins_the_displayed_revision() {
        let mut ui = fixture();
        for key in [Char('S'), Home, Right, Char('✈'), Enter, Char('r'), Esc, Char('c')] {
            assert!(matches!(ui.key(key.into()), Action::Redraw));
        }
        ui.snapshot["items"][0]["headSha"] = json!("new");
        let Action::Call("review", data) = ui.key(Char('y').into()) else {
            panic!("expected submission")
        };
        assert_eq!(
            data,
            json!({"id":"org/repo#1","action":"comment","headSha":"seen","body":"☃✈雪"})
        );
    }

    #[test]
    fn merge_override_is_permission_gated_and_queue_is_explicit() {
        let mut ui = fixture();
        ui.pinned = ui.current();
        ui.set(Panel::Merge);
        ui.key(Char('o').into());
        assert!(ui.panel == Panel::Merge);
        ui.pinned["canOverride"] = json!(true);
        ui.key(Char('o').into());
        assert!(ui.panel == Panel::Confirm("override"));
        ui.key(Esc.into());
        ui.key(Char('t').into());
        ui.key(Char('q').into());
        let Action::Call("merge", data) = ui.key(Char('y').into()) else {
            panic!("expected queue")
        };
        assert_eq!(
            data,
            json!({"id":"org/repo#1","action":"queue","headSha":"seen","method":"rebase"})
        );
    }

    #[test]
    fn filter_and_restore_work_on_narrow_and_wide_screens() -> Result<()> {
        let mut ui = fixture();
        assert_eq!(ui.rows().len(), 1);
        ui.key(Char('a').into());
        assert_eq!(ui.rows().len(), 3);
        ui.key(Char('/').into());
        ui.insert("@sam");
        ui.key(Enter.into());
        assert_eq!(ui.rows().len(), 1);
        for (w, h) in [(8, 4), (64, 15), (120, 35)] {
            let mut term = ratatui::Terminal::new(ratatui::backend::TestBackend::new(w, h))?;
            term.draw(|frame| ui.draw(frame, Palette::new(super::super::highlight::Mode::Dark)))?;
        }
        ui.key(Esc.into());
        ui.key(Char('j').into());
        ui.key(Char('j').into());
        let Action::Call("restore", data) = ui.key(Char('u').into()) else {
            panic!("expected restore")
        };
        assert_eq!(data["id"], "org/repo#3");
        Ok(())
    }
}
