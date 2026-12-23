//! The terminal UI.

mod app;
mod browser;
pub mod comments;
mod drafts;
pub mod highlight;
pub mod inbox;
pub mod keys;
mod markdown;
mod narrative;
mod rows;
mod search;
pub mod store;
pub mod text;
mod tree;
mod view;
pub mod viewed;

use std::io::{Write, stdout};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use codiff_core::repo::pull_request::{send_comment, submit_review};
use codiff_core::repo::{Options, ReviewState, read_state};
use codiff_core::source::Source;
use codiff_core::walkthrough::{self, Walkthrough};
use crossterm::event::EventStream;
use futures_util::StreamExt;
use ratatui::DefaultTerminal;
use ratatui::buffer::Cell;
use ratatui::crossterm::event::{
    DisableBracketedPaste, DisableFocusChange, DisableMouseCapture, EnableBracketedPaste,
    EnableFocusChange, EnableMouseCapture, Event, KeyEventKind,
};
use ratatui::crossterm::execute;
use ratatui::crossterm::terminal::{BeginSynchronizedUpdate, EndSynchronizedUpdate};
use ratatui::layout::{Constraint, Flex, Layout};
use ratatui::style::Stylize;
use ratatui::text::Line;
use tokio::sync::{Notify, oneshot};

pub use rows::DiffStyle;

use self::app::App;
use self::comments::Draft;
use crate::agent::{Agent, Progress, Settings};
use crate::ask::Asking;
use crate::config::Config;
use crate::generation::{Generation, Generator, Update};
use crate::viewed_sync::ViewedSync;
use crate::watcher::{FileWatcher, Watcher};

/// Where the review's walkthrough comes from, which decides what a refresh does to it.
pub enum Narrative {
    None,
    /// A walkthrough file, read again for each diff so the author can update it.
    File(PathBuf),
    /// An agent writes the current walkthrough. A walkthrough session also requests one
    /// when the user opens another review in the browser.
    Agent {
        on_open: bool,
    },
}

/// What is under review, as read from where.
pub struct Review {
    pub state: ReviewState,
    pub source: Option<Source>,
    /// Describes the source for the top bar, such as `Local changes`.
    pub label: String,
    /// The Rex block the review was opened from, which takes its comments when an agent
    /// runs there.
    pub from_block: Option<String>,
}

/// Whether a source can change under the review: only local changes can.
pub fn watched(source: Option<&Source>) -> bool {
    matches!(source, None | Some(Source::Branch(_)))
}

pub struct Setup {
    pub config: Config,
    pub config_path: Option<PathBuf>,
    /// The agent the command line picks over the settings'.
    pub agent: Option<Agent>,
    pub settings: Result<Settings, String>,
    /// What the first screen says, such as why it has no walkthrough.
    pub notice: Option<String>,
    pub handoff: crate::cli::Handoff,
}

/// Woken by whatever the review waits for, once its answer is in, which goes before the
/// wake so the review finds it.
pub static WAKE: Notify = Notify::const_new();

/// The terminal the review shows in, given back when this is dropped.
pub struct Screen {
    terminal: DefaultTerminal,
    mode: highlight::Mode,
}

impl Screen {
    pub fn open(config: &Config) -> Result<Self> {
        // Ask before raw mode starts, so the terminal's answer isn't read as keys.
        let mode = config.theme.mode().unwrap_or_else(highlight::Mode::detect);
        let terminal = ratatui::try_init()?;
        // ratatui's panic hook restores the screen but not mouse reporting or pasting.
        let hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let _ = release_input();
            hook(info);
        }));
        let screen = Self { terminal, mode };
        capture_input()?;
        Ok(screen)
    }

    fn draw_thinking(&mut self) -> Result<()> {
        execute!(stdout(), BeginSynchronizedUpdate)?;
        let drawn = self.terminal.draw(|frame| {
            let [line] =
                Layout::vertical([Constraint::Length(1)]).flex(Flex::Center).areas(frame.area());
            frame.render_widget(Line::from("Thinking…").italic().dim().centered(), line);
        });
        execute!(stdout(), EndSynchronizedUpdate)?;
        drawn?;
        Ok(())
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        let _ = release_input();
        ratatui::restore();
    }
}

/// Waits for `load`, then gives it with the screen the review shows in. Once `load` takes
/// longer than a moment, the screen opens to say so as the app does, so a quick read, or
/// one that fails at once, leaves the terminal alone. Gives `None` when the reviewer quits
/// first.
pub async fn read<T>(
    config: &Config,
    keymap: &keys::Keymap,
    load: impl Future<Output = Result<T>>,
) -> Result<Option<(Screen, T)>> {
    let mut load = std::pin::pin!(load);
    tokio::select! {
        loaded = &mut load => {
            let loaded = loaded?;
            return Ok(Some((Screen::open(config)?, loaded)));
        }
        () = tokio::time::sleep(Duration::from_millis(250)) => {}
    }
    let mut screen = Screen::open(config)?;
    screen.draw_thinking()?;
    let mut keys = EventStream::new();
    loop {
        tokio::select! {
            loaded = &mut load => {
                let loaded = loaded?;
                return Ok(Some((screen, loaded)));
            }
            key = keys.next() => match key {
                Some(Ok(Event::Key(key))) if key.kind == KeyEventKind::Press => {
                    if keys::interrupts(key) || keymap.action(key) == Some(keys::Action::Quit) {
                        return Ok(None);
                    }
                }
                Some(Ok(Event::Resize(..))) => screen.draw_thinking()?,
                Some(Ok(_)) => {}
                Some(Err(error)) => return Err(error.into()),
                None => return Ok(None),
            },
        }
    }
}

/// A GitHub 404 on origin is ambiguous. Only load another diff after confirmation.
pub async fn choose_remote(
    config: &Config,
    keymap: &keys::Keymap,
    root: &Path,
    missing: &codiff_core::repo::pull_request::MissingPullRequest,
) -> Result<Option<Source>> {
    use codiff_core::source::{PullRequestRef, github_fetch_remotes};
    use crossterm::event::KeyCode;
    let reference = &missing.0;
    let find = async {
        let mut remotes = github_fetch_remotes(root).await?;
        let original = format!("{}/{}", reference.owner, reference.repo).to_lowercase();
        if !remotes.iter().any(|(name, owner, repo)| {
            name == "origin" && format!("{owner}/{repo}").eq_ignore_ascii_case(&original)
        }) {
            anyhow::bail!("{missing}");
        }
        remotes.sort_by_key(|(name, _, _)| name != "upstream");
        let mut seen = std::collections::HashSet::from([original]);
        let candidates = remotes.into_iter().filter_map(|(_, owner, repo)| {
            if !owner.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                || !repo.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
                || !seen.insert(format!("{owner}/{repo}").to_lowercase())
            {
                return None;
            }
            Some(PullRequestRef { owner, repo, number: reference.number })
        });
        let choices = futures_util::stream::iter(candidates)
            .map(|candidate| async move {
                codiff_core::repo::pull_request::exists(root, &candidate).await.then_some(candidate)
            })
            .buffered(4)
            .filter_map(std::future::ready)
            .collect::<Vec<_>>()
            .await;
        anyhow::ensure!(!choices.is_empty(), "{missing}");
        Ok(choices)
    };
    let Some((mut screen, choices)) = read(config, keymap, find).await? else { return Ok(None) };
    let mut selected = 0;
    let mut keys = EventStream::new();
    loop {
        let candidate = &choices[selected];
        execute!(stdout(), BeginSynchronizedUpdate)?;
        let drawn = screen.terminal.draw(|frame| {
            let [title, action, hint] = Layout::vertical([
                Constraint::Length(2),
                Constraint::Length(2),
                Constraint::Length(1),
            ])
            .flex(Flex::Center)
            .areas(frame.area());
            frame.render_widget(
                Line::from(text::printable(&missing.to_string())).bold().centered(),
                title,
            );
            frame.render_widget(
                Line::from(format!(
                    "Open #{} on {}/{}  ↵",
                    candidate.number, candidate.owner, candidate.repo
                ))
                .centered(),
                action,
            );
            if choices.len() > 1 {
                frame.render_widget(
                    Line::from(format!("↑ ↓  {} of {}", selected + 1, choices.len()))
                        .dim()
                        .centered(),
                    hint,
                );
            }
        });
        execute!(stdout(), EndSynchronizedUpdate)?;
        drawn?;
        let Some(event) = keys.next().await else { return Ok(None) };
        if let Event::Key(key) = event?
            && key.kind == KeyEventKind::Press
        {
            if keys::interrupts(key)
                || keymap.action(key) == Some(keys::Action::Quit)
                || key.code == KeyCode::Esc
            {
                return Ok(None);
            }
            match key.code {
                KeyCode::Enter => return Ok(Some(Source::PullRequest(candidate.clone()))),
                KeyCode::Down | KeyCode::Char('j') => selected = (selected + 1) % choices.len(),
                KeyCode::Up | KeyCode::Char('k') => {
                    selected = (selected + choices.len() - 1) % choices.len()
                }
                _ => {}
            }
        }
    }
}

/// Shows the review until the user quits. `watcher` watches the working tree from when
/// the review was read.
pub async fn run(
    mut screen: Screen,
    review: Review,
    setup: Setup,
    keymap: keys::Keymap,
    narrative: Narrative,
    watcher: Option<Watcher>,
    result_file: &mut Option<PathBuf>,
) -> Result<()> {
    let Setup { config, config_path, agent, mut settings, notice, handoff } = setup;
    let Review { state, source, label, from_block } = review;
    if let Ok(settings) = &mut settings {
        settings.agy_executable =
            handoff.agy_executable_path.as_ref().and_then(|p| std::path::absolute(p).ok());
    }
    let style = config.diff_style;
    let viewed = load_viewed(&state);
    let mut app = App::new(state, label, style, keymap, screen.mode, None, viewed);
    if source.is_none() && app.state.files.is_empty() && !matches!(narrative, Narrative::File(_)) {
        app.browser = Some(browser::Browser::new(&app.state, browser::Tab::History));
    }
    app.notice = app.keymap.left_off().or(notice);
    app.can_regenerate = matches!(narrative, Narrative::Agent { .. });
    app.comments_prefix = config.review_comments_prefix.clone();
    app.author = author(&app.state.root).await;
    app.in_rex = crate::rex::own_block().map(|own| app::InRex { own, from: from_block });
    app.agent = settings.as_ref().map(Settings::label).unwrap_or_default();
    let drafts = restore_drafts(&mut app, source.as_ref());
    let handoff_origin = settings.as_ref().ok().and_then(|settings| {
        let mut selected = settings.clone();
        handoff.apply(&mut selected);
        (selected.session.is_some() || selected.context.is_some())
            .then(|| (selected.agent, drafts::scope(&app.state, source.as_ref())))
    });
    let mut session = Session {
        handoff_origin,
        drafts,
        reservation: None,
        watcher,
        source,
        options: Options { show_whitespace: config.show_whitespace },
        narrative,
        generation: None,
        settings,
        asking: Vec::new(),
        viewed_sync: ViewedSync::start(),
        sending: None,
        refreshing: None,
        marks_sent: 0,
        linked: Vec::new(),
        delivering: None,
        settings_watcher: config_path.clone().map(FileWatcher::start),
        config_path,
        handoff,
        agent,
        config,
    };
    session.narrate(&mut app, None, true).await;
    let (result, failed, comments) =
        event_loop(&mut screen.terminal, app, session, result_file).await;
    drop(screen);
    if let Some(comments) = comments {
        println!("{}", text::printable(&comments));
    }
    // What didn't reach GitHub or the agent shows even when the terminal failed.
    for failure in failed {
        eprintln!("codiff: {}", text::printable(&failure));
    }
    result
}

fn load_viewed(state: &ReviewState) -> viewed::Viewed {
    let mut viewed = viewed::Viewed::load(
        crate::config::state().map(|path| path.join("viewed.json")),
        &state.root,
    );
    if state.pull_request.is_none() {
        viewed.shared = crate::config::home().map(|home| home.join("review-state.sqlite"));
    }
    viewed
}

fn restore_drafts(app: &mut App, source: Option<&Source>) -> Option<drafts::Store> {
    let mut store =
        drafts::Store::new(crate::config::home()?.join("review-state.sqlite"), &app.state, source);
    if let Err(error) = store.restore(app) {
        app.notice = Some(format!("Could not load drafts: {error}"));
    }
    Some(store)
}

/// What the event loop keeps besides the app: how to read the review again, and the
/// work going on in the background.
struct Session {
    handoff_origin: Option<(Agent, String)>,
    drafts: Option<drafts::Store>,
    reservation: Option<i64>,
    handoff: crate::cli::Handoff,
    /// The links the last frame made the terminal open.
    linked: Vec<view::ShownLink>,
    source: Option<Source>,
    options: Options,
    /// The settings as last applied, so `s` holds until the diff style setting changes,
    /// and a save of the app's own settings changes nothing here.
    config: Config,
    narrative: Narrative,
    generation: Option<Generation>,
    watcher: Option<Watcher>,
    /// The agent that answers questions.
    settings: Result<Settings, String>,
    asking: Vec<Asking>,
    viewed_sync: ViewedSync,
    /// What is on its way to GitHub.
    delivering: Option<Receiver<(app::Outgoing, Delivered)>>,
    config_path: Option<PathBuf>,
    settings_watcher: Option<FileWatcher>,
    agent: Option<Agent>,
    /// What is on its way to GitHub, with the drafts as they went.
    sending: Option<(app::Send, Option<Draft>, oneshot::Receiver<Sent>)>,
    /// The review being read again, with how many viewed marks had gone to GitHub when it
    /// started, and the watcher started before the reading.
    refreshing: Option<(u64, bool, oneshot::Receiver<Reread>)>,
    /// How many viewed marks have gone to GitHub.
    marks_sent: u64,
}

/// The review read again, or why it couldn't be.
type Refreshed = Result<ReviewState, String>;

/// A refresh's reading, with the watcher started before it.
type Reread = (Option<Watcher>, Refreshed);

/// GitHub's answer to what was sent.
type Sent = Result<(), String>;

enum Delivered {
    Pasted(String),
    Choose(Vec<crate::rex::AgentTerminal>),
    /// Why they went nowhere, which the comments stay in codiff for.
    Failed(String),
}

impl Delivered {
    fn tell(self, app: &mut App, outgoing: app::Outgoing) {
        match self {
            Delivered::Pasted(agent) => app.sent_comments(&outgoing, &agent),
            Delivered::Choose(agents) => app.choose_agent(outgoing, agents),
            Delivered::Failed(why) => app.notice = Some(why),
        }
    }
}

impl Session {
    async fn open(&mut self, app: &mut App, opened: browser::Opened) -> Result<()> {
        app.browser = None;
        // The Inbox can reopen this PR after a new push.
        let changed =
            app.state.pull_request.as_ref().zip(opened.state.pull_request.as_ref()).is_some_and(
                |(old, new)| old.head_sha != new.head_sha || old.base_sha != new.base_sha,
            );
        if self.source == opened.source && !changed {
            return Ok(());
        }
        if self.sending.is_some()
            || !app.send.is_empty()
            || self.delivering.is_some()
            || self.viewed_sync.busy()
        {
            anyhow::bail!("A review update is still being sent. Try again when it finishes.");
        }
        if let Some(store) = &mut self.drafts {
            store.sync(app).context("Could not save drafts")?;
        } else if app.drafts.written().next().is_some() || !app.summaries.is_empty() {
            anyhow::bail!("Could not save drafts without a Codiff config directory.");
        }

        let browser::Opened { state, source, watcher } = opened;
        let viewed = load_viewed(&state);
        let label = crate::describe(source.as_ref(), &state);
        let mut next = App::new(
            state,
            label,
            app.style,
            std::mem::take(&mut app.keymap),
            app.mode,
            None,
            viewed,
        );
        next.sidebar_hidden = app.sidebar_hidden;
        next.focus = app.focus;
        next.in_rex = app.in_rex.take();
        next.author = std::mem::take(&mut app.author);
        next.agent = std::mem::take(&mut app.agent);
        next.comments_prefix = app.comments_prefix.take();
        self.drafts = restore_drafts(&mut next, source.as_ref());
        self.source = source;
        self.watcher = watcher;
        self.refreshing = None;
        self.handoff_origin = None;
        self.asking.clear();
        if self.generation.take().is_some() {
            report("idle", "Walkthrough stopped");
        }
        if matches!(self.narrative, Narrative::File(_) | Narrative::Agent { on_open: false }) {
            self.narrative = Narrative::None;
        }
        next.can_regenerate = matches!(self.narrative, Narrative::Agent { .. });
        *app = next;
        self.narrate(app, None, true).await;
        Ok(())
    }

    fn apply_settings(&mut self, app: &mut App) {
        let Some(config_path) = &self.config_path else {
            return;
        };
        // The app writes the file in place, so a look in the middle of a write may find it
        // empty, and the next look, a second later, finds it whole.
        if std::fs::read(config_path).is_ok_and(|text| text.trim_ascii().is_empty()) {
            return;
        }
        let read = crate::config::load(config_path).and_then(|config| {
            let keymap = keys::Keymap::new(&config.keys)?;
            let settings = config.agent_settings(self.agent, crate::agent::available);
            Ok((config, keymap, settings))
        });
        let (config, keymap, settings) = match read {
            Ok(read) => read,
            Err(error) => {
                app.notice = Some(format!("Settings not applied: {error:#}"));
                return;
            }
        };
        if config == self.config {
            return;
        }
        app.keymap = keymap;
        app.comments_prefix = config.review_comments_prefix.clone();
        app.agent = settings.as_ref().map(Settings::label).unwrap_or_default();
        self.settings = settings.map(|mut settings| {
            settings.agy_executable =
                self.handoff.agy_executable_path.as_ref().and_then(|p| std::path::absolute(p).ok());
            settings
        });
        if config.diff_style != self.config.diff_style {
            app.set_style(config.diff_style);
        }
        if config.show_whitespace != self.options.show_whitespace {
            self.options.show_whitespace = config.show_whitespace;
            app.refresh = true;
        }
        // shortcut: "system" keeps the colors in use, since asking the terminal for its
        // background would read its answer as keys; ask before raw mode if that bites.
        if let Some(mode) = config.theme.mode() {
            app.set_mode(mode);
        }
        app.notice = Some(match app.keymap.left_off() {
            Some(left_off) => format!("Settings applied. {left_off}"),
            None => "Settings applied.".to_owned(),
        });
        self.config = config;
    }

    fn generator(&self, state: &ReviewState) -> Option<Generator> {
        let mut settings = self.settings.as_ref().ok()?.clone();
        if self.handoff_origin.as_ref().is_some_and(|(agent, _)| *agent == settings.agent) {
            self.handoff.apply(&mut settings);
        }
        let contextual = settings.session.is_some() || settings.context.is_some();
        let dynamic_agy = settings.agent == Agent::Agy
            && (settings.model.as_deref() == Some("agy-default")
                || settings.agy_executable.is_some()
                || std::env::var_os("CODIFF_AGY_PATH").is_some());
        let cacheable = !contextual && !dynamic_agy;
        let hunks = state.files.iter().map(|file| viewed::hunk_ids(file).len()).sum();
        Some(Generator {
            settings: self.config.walkthrough_settings(settings, hunks),
            source: self.source.clone(),
            custom_prompt: self.config.walkthrough_prompt.clone(),
            cache: cacheable.then(crate::generation::default_cache).flatten(),
            shared_db: cacheable
                .then(crate::config::home)
                .flatten()
                .map(|home| home.join("review-state.sqlite")),
        })
    }

    /// Pastes the comments in the background, as Rex takes a moment.
    fn deliver(&mut self, app: &mut App) {
        if let Some(delivering) = &self.delivering
            && let Ok((outgoing, delivered)) = delivering.try_recv()
        {
            self.delivering = None;
            app.delivering = false;
            delivered.tell(app, outgoing);
        }
        if self.delivering.is_some() {
            return;
        }
        let (Some(in_rex), Some(outgoing)) = (&app.in_rex, app.to_send.take()) else {
            return;
        };
        let (in_rex, root) = (in_rex.clone(), app.state.root.clone());
        let (sender, receiver) = mpsc::channel();
        self.delivering = Some(receiver);
        app.delivering = true;
        std::thread::spawn(move || {
            let delivered = paste_in_rex(&outgoing, &in_rex, &root);
            let _ = sender.send((outgoing, delivered));
            WAKE.notify_one();
        });
    }

    /// Gives the review on screen its walkthrough. An agent gets the one it replaces.
    /// A walkthrough file is checked even against an empty diff, so the reader learns
    /// where its changes went, which Codiff only says at startup. An agent's comes from
    /// the cache unless `cached` is off.
    async fn narrate(&mut self, app: &mut App, previous: Option<Walkthrough>, cached: bool) {
        match &self.narrative {
            Narrative::None => {}
            Narrative::File(path) => match read_walkthrough_file(path, &app.state).await {
                Ok(walkthrough) => app.open_walkthrough(walkthrough),
                Err(error) => app.status = Some(app::Status::Failed(format!("{error:#}"))),
            },
            // An agent has nothing to write about an empty diff.
            Narrative::Agent { .. } if app.state.files.is_empty() => {}
            Narrative::Agent { .. } => {
                let Some(generator) = self.generator(&app.state) else {
                    app.notice = self.settings.clone().err();
                    return;
                };
                match generator.cached(&app.state).filter(|_| cached) {
                    Some(walkthrough) => app.open_walkthrough(walkthrough),
                    None => self.generation = Some(generate(app, &generator, previous.as_ref())),
                }
            }
        }
    }

    /// Reads a walkthrough file again for the same diff, since its author may have changed
    /// it alone. Codiff leaves that to reloading the window, which codiff doesn't have. A
    /// walkthrough that is the same stays where the reader left it.
    async fn reread_file(&self, app: &mut App) {
        let Narrative::File(path) = &self.narrative else {
            return;
        };
        match read_walkthrough_file(path, &app.state).await {
            Ok(walkthrough) => {
                if matches!(app.status, Some(app::Status::Failed(_))) {
                    app.status = None;
                }
                if app.walkthrough.as_ref() != Some(&walkthrough) {
                    app.open_walkthrough(walkthrough);
                }
            }
            Err(error) => app.status = Some(app::Status::Failed(format!("{error:#}"))),
        }
    }

    /// Takes the viewed marks GitHub has saved, and undoes one it couldn't, returning
    /// why for each, since a later mark that works clears the bottom line's error.
    fn take_saved(&mut self, app: &mut App) -> Vec<String> {
        let mut failed = Vec::new();
        while let Some((saved, restore)) = self.viewed_sync.poll() {
            let change = &saved.change;
            match (saved.result, restore) {
                (Ok(()), _) => app.saved_viewed(&change.path, change.viewed),
                (Err(error), Some(marks)) => {
                    app.restore_viewed(&change.path, &marks, error);
                    failed.extend(app.viewed_error.clone());
                }
                // A later mark of the same file decides what it ends up as.
                (Err(_), None) => {}
            }
        }
        failed
    }

    /// Waits for the comments on their way to an agent's terminal, and returns where they
    /// went, which the screen can't show anymore.
    fn settle_delivery(&mut self, app: &mut App) -> Option<String> {
        let (outgoing, delivered) = self.delivering.take()?.recv().ok()?;
        match delivered {
            Delivered::Choose(_) => {
                app.notice = Some(format!(
                    "codiff quit before an agent was chosen, so {} went nowhere.",
                    outgoing.amount()
                ))
            }
            delivered => delivered.tell(app, outgoing),
        }
        app.notice.take()
    }

    /// Waits for GitHub to answer every viewed mark on its way, takes the answers, and
    /// returns why each that failed did.
    async fn settle_viewed(&mut self, app: &mut App) -> Vec<String> {
        let mut failed = self.take_saved(app);
        while self.viewed_sync.busy() {
            WAKE.notified().await;
            failed.extend(self.take_saved(app));
        }
        failed
    }

    /// Takes GitHub's answer to what was sent, waiting for it when `wait` is set.
    /// Returns why it failed, when it did, which a failure before may have said too.
    async fn take_sent(&mut self, app: &mut App, wait: bool) -> Option<String> {
        let (_, _, sent) = self.sending.as_mut()?;
        let result = match wait {
            true => sent.await.ok(),
            false => match sent.try_recv() {
                Err(oneshot::error::TryRecvError::Empty) => return None,
                answer => answer.ok(),
            },
        };
        let result = result.unwrap_or_else(|| Err("Sending stopped.".to_owned()));
        let (send, draft, _) = self.sending.take().expect("sending");
        app.sending = false;
        let finish_error = self.reservation.take().and_then(|until| {
            self.drafts.as_mut()?.finish(&send.records(draft.as_ref()), until, result.is_ok()).err()
        });
        match result {
            Ok(()) => {
                app.sent(send, draft.as_ref());
                if let Some(error) = finish_error {
                    let reason = format!("Published, but could not clear saved drafts: {error}");
                    app.notice = Some(reason.clone());
                    return Some(reason);
                }
                None
            }
            Err(error) => {
                app.send_failed(send, draft.as_ref(), error.clone());
                Some(error)
            }
        }
    }

    /// Sends the next thing waiting for GitHub, unless something is on its way, and says
    /// whether it did.
    fn start_send(&mut self, app: &mut App) -> bool {
        let Some(mut pull_request) = app.state.pull_request.clone() else {
            return false;
        };
        if self.sending.is_some() {
            return false;
        }
        let Some(send) = app.send.pop_front() else {
            return false;
        };
        let draft = match &send {
            app::Send::Comment(id) => app.drafts.get(*id).cloned(),
            app::Send::Review { .. } => None,
        };
        let publishing = &send.records(draft.as_ref());
        if !publishing.is_empty()
            && let Some(store) = &mut self.drafts
        {
            match store.sync(app).and_then(|()| store.reserve(publishing)) {
                Ok(until) => self.reservation = Some(until),
                Err(error) => {
                    if let Some(draft) = &draft
                        && let Some(local) =
                            app.drafts.drafts.iter_mut().find(|local| local.id == draft.id)
                    {
                        local.posting = false;
                    }
                    app.send_error = Some(error.to_string());
                    app.notice = Some(error.to_string());
                    return false;
                }
            }
        }
        let root = app.state.root.clone();
        let draft_base = draft.as_ref().and_then(|draft| draft.base_sha.clone());
        let draft_head = draft.as_ref().and_then(|draft| draft.head_sha.clone());
        let (job, comment) = (send.clone(), draft.as_ref().map(Draft::comment));
        let (sender, result) = oneshot::channel();
        tokio::spawn(async move {
            let sent = match (&job, &comment) {
                (app::Send::Comment(_), Some(comment)) => {
                    if let Some(head) = draft_head {
                        pull_request.head_sha = head;
                    }
                    if draft_base.is_some() {
                        pull_request.base_sha = draft_base;
                    }
                    send_comment(&root, &pull_request, comment).await
                }
                (app::Send::Comment(_), None) => Ok(()),
                (app::Send::Review { event, body, drafts, head_sha, base_sha }, _) => {
                    pull_request.head_sha.clone_from(head_sha);
                    pull_request.base_sha.clone_from(base_sha);
                    let comments = drafts.iter().map(Draft::comment).collect::<Vec<_>>();
                    submit_review(&root, &pull_request, *event, body, &comments).await
                }
            };
            let _ = sender.send(sent.map_err(|error| format!("{error:#}")));
            WAKE.notify_one();
        });
        app.sending = true;
        self.sending = Some((send, draft, result));
        true
    }

    /// Starts reading the review again while the reviewer goes on, as in Codiff.
    fn start_refresh(&mut self, app: &mut App) {
        let watch = self.watcher.is_some();
        let (root, source, options) = (app.state.root.clone(), self.source.clone(), self.options);
        let (sender, read) = oneshot::channel();
        tokio::spawn(async move {
            // Watching starts before reading, so a change made meanwhile isn't missed.
            let watcher = match watch {
                true => Some(Watcher::start(root.clone()).await),
                false => None,
            };
            let state = read_state(&root, source.as_ref(), options).await;
            let _ = sender.send((watcher, state.map_err(|error| format!("{error:#}"))));
            WAKE.notify_one();
        });
        app.refreshing = true;
        // The walkthrough is written again about what this reading finds.
        let regenerate = std::mem::take(&mut app.regenerate);
        self.refreshing = Some((self.marks_sent, regenerate, read));
    }

    /// Takes the review read again, if it is in, and shows it when it changed, with a
    /// walkthrough for it.
    async fn take_refreshed(&mut self, app: &mut App) {
        let Some((_, _, read)) = &mut self.refreshing else {
            return;
        };
        let (watcher, read) = match read.try_recv() {
            Err(oneshot::error::TryRecvError::Empty) => return,
            answer => answer.unwrap_or_else(|_| (None, Err("reading stopped".to_owned()))),
        };
        let (marks_sent, regenerate, _) = self.refreshing.take().expect("refreshing");
        app.refreshing = false;
        // A mark made meanwhile may be missing from what GitHub said it had viewed, so the
        // reading is dropped for another once the marks are in, as Codiff drops a stale one.
        if marks_sent != self.marks_sent {
            app.refresh = true;
            app.regenerate |= regenerate;
            return;
        }
        let state = match read {
            Ok(state) => state,
            Err(error) => {
                app.refresh_error = Some(format!("Could not refresh: {error}"));
                return;
            }
        };
        if self
            .handoff_origin
            .as_ref()
            .is_some_and(|(_, origin)| *origin != drafts::scope(&state, self.source.as_ref()))
        {
            self.handoff_origin = None;
            self.generation = None;
            app.walkthrough = None;
        }
        // An agent that started meanwhile, for another `r`, writes on.
        let agent = match &self.narrative {
            Narrative::Agent { .. } if regenerate && self.generation.is_none() => {
                self.generator(&state)
            }
            _ => None,
        };
        self.watcher = watcher;
        // A change the new watcher found while the review was read has woken the loop
        // already, so it shows now.
        app.changed = self.watcher.as_ref().is_some_and(Watcher::changed);
        app.refresh_error = None;
        if state == app.state {
            self.reread_file(app).await;
            if let Some(generator) = agent {
                let previous = app.walkthrough.clone();
                self.generation = Some(generate(app, &generator, previous.as_ref()));
            }
            return;
        }
        // A walkthrough is about the files, so when they are the same it stays, and so does
        // an agent still writing one, as in Codiff. A new title, description, comment, or
        // viewed mark only shows.
        if state.files == app.state.files {
            app.reload_details(state);
            self.reread_file(app).await;
            if let Some(generator) = agent {
                let previous = app.walkthrough.clone();
                self.generation = Some(generate(app, &generator, previous.as_ref()));
            }
            return;
        }
        // An agent still writing about the old diff stops.
        let stopped = self.generation.is_some();
        self.generation = None;
        let previous = app.walkthrough.take();
        app.reload(state);
        if app.resume_stop.is_none() {
            self.narrate(app, previous, !regenerate).await;
        }
        // The terminal heard the agent start, so it hears that it stopped, unless another
        // took its place.
        if stopped && self.generation.is_none() {
            report("idle", "Walkthrough stopped");
        }
    }
}

/// Runs the review until the reviewer quits, and returns what went wrong with GitHub on
/// the way out, which the terminal shows once it is back.
async fn event_loop(
    terminal: &mut DefaultTerminal,
    mut app: App,
    mut session: Session,
    result_file: &mut Option<PathBuf>,
) -> (Result<()>, Vec<String>, Option<String>) {
    // What is on its way to GitHub is settled even when the review stops on an error.
    let reviewed = review(terminal, &mut app, &mut session, result_file).await;
    // A mark GitHub refuses after the reviewer quit is still undone, so it isn't saved.
    let mut failed = session.settle_viewed(&mut app).await;
    // Finish queued GitHub requests in order and report any rejected comments.
    loop {
        // The comment itself comes back to be written again, which `unsent` prints.
        if let Some(error) = session.take_sent(&mut app, true).await {
            failed.push(format!("Could not send to GitHub: {error}."));
        }
        if !session.start_send(&mut app) {
            break;
        }
    }
    if let Some(store) = &mut session.drafts
        && let Err(error) = store.sync(&app)
    {
        failed.push(format!("Could not save drafts: {error}"));
    }
    failed.extend(app.unsent());
    // Report whether comments already sent to the agent were delivered.
    failed.extend(session.settle_delivery(&mut app));
    // Quitting stops the agent, which the terminal hears about as an interruption.
    if session.generation.is_some() {
        report("idle", "Walkthrough stopped");
    }
    let comments = if app.state.pull_request.is_none() && app.in_rex.is_none() {
        app.review_comments().map(|(_, text)| text)
    } else {
        None
    };
    (reviewed, failed, comments)
}

/// Shows the review and takes its keys until the reviewer quits.
async fn review(
    terminal: &mut DefaultTerminal,
    app: &mut App,
    session: &mut Session,
    result_file: &mut Option<PathBuf>,
) -> Result<()> {
    let mut keys = EventStream::new();
    while !app.quit {
        if let Some(store) = &mut session.drafts
            && let Err(error) = store.sync(app)
        {
            app.notice = Some(format!("Could not save drafts: {error}"));
        }
        if let Some(action) = app.inbox_request.take() {
            let merge = action == keys::Action::MergePullRequest;
            if session.sending.is_some() || !app.send.is_empty() {
                app.notice = Some("Review submission in progress.".into());
            } else {
                match inbox::from_review(terminal, &mut keys, app, session.options, merge).await {
                    Ok(Some(opened)) => {
                        if let Err(error) = session.open(app, opened).await {
                            app.notice = Some(format!("{error:#}"));
                        }
                    }
                    Ok(None) => {}
                    Err(error) => app.notice = Some(format!("{error:#}")),
                }
            }
        }
        if std::mem::take(&mut app.request_walkthrough) && session.generation.is_none() {
            if matches!(session.narrative, Narrative::None) {
                session.narrative = Narrative::Agent { on_open: false };
                app.can_regenerate = true;
            }
            app.status = None;
            session.narrate(app, None, true).await;
        }
        while let Some(update) = session.generation.as_mut().and_then(Generation::poll) {
            if matches!(update, Update::Done(_)) {
                session.generation = None;
            }
            match &update {
                Update::Done(Ok(walkthrough)) => {
                    report("done", &format!("Walkthrough ready: {}", walkthrough.title));
                }
                Update::Done(Err(error)) => {
                    report("error", &format!("Walkthrough failed: {error}"))
                }
                Update::Progress(_) => {}
            }
            app.update(update);
        }
        session.start_send(app);
        session.take_sent(app, false).await;
        // A question replaced or deleted stops its agent, so an answer that just came in
        // for it is dropped with it.
        session.asking.retain(|asking| app.waiting(asking.id()));
        for id in std::mem::take(&mut app.to_ask) {
            if let Some(asked) = app.answers.iter().find(|asked| asked.id == id) {
                let settings = match &session.settings {
                    Ok(settings) => settings,
                    Err(reason) => {
                        app.answer(id, Err(reason.clone()));
                        continue;
                    }
                };
                let mut settings = settings.clone();
                if settings.agent == Agent::Agy
                    && session
                        .handoff_origin
                        .as_ref()
                        .is_some_and(|(agent, _)| *agent == Agent::Agy)
                {
                    session.handoff.apply(&mut settings);
                    settings.context = None;
                }
                session.asking.push(Asking::start(
                    &settings,
                    &app.state,
                    session.source.as_ref(),
                    &asked.target,
                    &asked.question,
                    id,
                ));
            }
        }
        session.asking.retain_mut(|asking| match asking.poll() {
            Some((id, answer)) => {
                app.answer(id, answer);
                false
            }
            None => true,
        });
        if let Some(pull_request) = &app.state.pull_request {
            for change in app.viewed_sync.drain(..) {
                let root = app.state.root.clone();
                session.viewed_sync.send(root, pull_request, change);
                session.marks_sent += 1;
            }
        }
        session.take_saved(app);
        if session.watcher.as_ref().is_some_and(Watcher::changed) {
            app.changed = true;
        }
        // A refresh, or a theme from the settings, builds the review anew, which would drop
        // text being written or a choice being made, so they wait for them.
        let typing = app.composer.is_some() || app.chooser.is_some() || app.browser.is_some();
        if !typing && session.settings_watcher.as_ref().is_some_and(FileWatcher::changed) {
            session.apply_settings(app);
        }
        // A reading that is in goes first, so a refresh asked for meanwhile can start now.
        if !typing && session.sending.is_none() && app.send.is_empty() {
            let refreshing = session.refreshing.is_some();
            session.take_refreshed(app).await;
            if refreshing
                && session.refreshing.is_none()
                && app.refresh_error.is_none()
                && let Some(store) = &mut session.drafts
                && let Err(error) = store.refresh(app, session.source.as_ref())
            {
                app.notice = Some(format!("Could not reload drafts: {error}"));
            }
        }
        // GitHub must have the marks the reviewer made before it is asked for them again,
        // and one reading at a time is enough.
        let refreshable =
            app.refresh && !typing && session.refreshing.is_none() && !session.viewed_sync.busy();
        if refreshable {
            app.refresh = false;
            session.start_refresh(app);
        }
        session.deliver(app);
        app.take_colors();
        // Synchronized output shows each frame at once instead of line by line.
        execute!(stdout(), BeginSynchronizedUpdate)?;
        let drawn = terminal.draw(|frame| view::draw(frame, app)).map(|frame| {
            let cells = |link: &view::ShownLink| link_cells(frame.buffer, link);
            let unlinked: Vec<_> = session.linked.iter().flat_map(cells).collect();
            let linked: Vec<_> =
                app.links.iter().map(|link| (cells(link), link.to.clone())).collect();
            (unlinked, linked)
        });
        if let Ok((unlinked, linked)) = &drawn {
            hyperlink(terminal.backend_mut(), unlinked, linked)?;
        }
        session.linked = std::mem::take(&mut app.links);
        execute!(stdout(), EndSynchronizedUpdate)?;
        drawn?;
        if let Some(path) = result_file.as_ref() {
            if let Some(app::Status::Failed(reason)) = &app.status {
                anyhow::bail!("{reason}");
            }
            crate::report_walkthrough(path, "ready\n")?;
            result_file.take();
        }
        let startable = !app.to_ask.is_empty()
            || refreshable
            || (session.delivering.is_none() && app.to_send.is_some())
            || (session.sending.is_none()
                && !app.send.is_empty()
                && app.state.pull_request.is_some());
        if startable {
            continue;
        }
        // An agent's time at work shows in seconds as it passes, so the loop redraws each
        // second then.
        let agent_working = session.generation.is_some() || !session.asking.is_empty();
        tokio::select! {
            key = keys.next() => match key {
                Some(Ok(Event::Key(key))) if key.kind == KeyEventKind::Press => app.handle_key(key),
                Some(Ok(Event::Mouse(mouse))) => app.handle_mouse(mouse),
                Some(Ok(Event::FocusGained)) if !typing && session.sending.is_none() && app.send.is_empty() && app.refused.is_empty() => {
                    if let Some(store) = &mut session.drafts && let Err(error) = store.restore(app) {
                        app.notice = Some(format!("Could not reload drafts: {error}"));
                    }
                }
                Some(Ok(Event::Paste(text))) => app.paste(&text),
                Some(Ok(_)) => {}
                Some(Err(error)) => return Err(error.into()),
                None => app.quit = true,
            },
            opened = browser::Browser::next(&mut app.browser, session.options) => {
                if let Some(opened) = opened && let Err(error) = session.open(app, opened).await {
                    app.notice = Some(format!("{error:#}"));
                }
            }
            () = WAKE.notified() => {}
            () = tokio::time::sleep(Duration::from_secs(1)), if agent_working => {}
        }
    }
    Ok(())
}

/// Pastes the comments into the agent's terminal they go to, or the one Rex finds: the
/// one codiff was opened from, or the only one running in the repository.
fn paste_in_rex(outgoing: &app::Outgoing, in_rex: &app::InRex, root: &Path) -> Delivered {
    let to = match &outgoing.to {
        Some(to) => to.clone(),
        None => match crate::rex::agents(in_rex.from.as_deref(), root, &in_rex.own) {
            Err(error) => {
                return Delivered::Failed(format!("Rex couldn't find the agents: {error}."));
            }
            Ok(mut agents) if agents.len() == 1 => agents.remove(0),
            Ok(agents) if agents.is_empty() => {
                return Delivered::Failed("No agent runs in this repository in Rex.".to_owned());
            }
            Ok(agents) => return Delivered::Choose(agents),
        },
    };
    match crate::rex::send(&to, &outgoing.text) {
        Ok(()) => Delivered::Pasted(to.agent),
        Err(error) => {
            Delivered::Failed(format!("{} couldn't take the comments: {error}.", to.agent))
        }
    }
}

/// Cells of a frame, by where they are.
type Cells = Vec<(u16, u16, Cell)>;

/// The cells `link` covers where a character starts. The cells a wide one hides hold a
/// space, which drawn again would cover its second half.
fn link_cells(buffer: &ratatui::buffer::Buffer, link: &view::ShownLink) -> Cells {
    let mut cells = Vec::new();
    let mut x = link.x;
    while x < link.x.saturating_add(link.width)
        && let Some(cell) = buffer.cell((x, link.y))
    {
        cells.push((x, link.y, cell.clone()));
        let cells_wide = unicode_width::UnicodeWidthStr::width(cell.symbol()).max(1);
        x = x.saturating_add(u16::try_from(cells_wide).unwrap_or(u16::MAX));
    }
    cells
}

/// Makes the links on screen open when clicked, with OSC 8, by writing their cells again
/// within a link. ratatui only writes cells that change, so the last frame's links are
/// written again without one first, or a cell that kept its letter would keep its link.
/// The cursor goes back where the frame put it.
fn hyperlink(
    out: &mut ratatui::backend::CrosstermBackend<std::io::Stdout>,
    unlinked: &[(u16, u16, Cell)],
    linked: &[(Cells, std::sync::Arc<str>)],
) -> std::io::Result<()> {
    use ratatui::backend::Backend;
    if unlinked.is_empty() && linked.is_empty() {
        return Ok(());
    }
    let draw = |out: &mut ratatui::backend::CrosstermBackend<std::io::Stdout>,
                cells: &[(u16, u16, Cell)]| {
        out.draw(cells.iter().map(|(x, y, cell)| (*x, *y, cell)))
    };
    write!(out, "\x1b7")?;
    draw(out, unlinked)?;
    // A link from a comment goes to the terminal only if nothing in it can end the
    // sequence early.
    for (cells, to) in linked.iter().filter(|(_, to)| !to.chars().any(char::is_control)) {
        write!(out, "\x1b]8;;{to}\x1b\\")?;
        draw(out, cells)?;
        write!(out, "\x1b]8;;\x1b\\")?;
    }
    write!(out, "\x1b8")?;
    Backend::flush(out)
}

/// Codiff's name for who writes comments: git's user name, or else its email.
async fn author(root: &Path) -> String {
    for key in ["user.name", "user.email"] {
        if let Ok(value) = codiff_core::git::git(root, &["config", "--get", key]).await
            && !value.trim().is_empty()
        {
            return value.trim().to_owned();
        }
    }
    app::UNNAMED_AUTHOR.to_owned()
}

/// Reads the walkthrough file at `path` and applies it to `state`, with Codiff's errors:
/// for an empty diff, why the changes it was written for are gone.
pub async fn read_walkthrough_file(path: &Path, state: &ReviewState) -> Result<Walkthrough> {
    let text = std::fs::read_to_string(path).context("Could not read walkthrough file")?;
    let input: serde_json::Value =
        serde_json::from_str(&text).context("Could not read walkthrough file")?;
    let error = match walkthrough::check_hunk_ids(&input, &state.files)
        .and_then(|()| walkthrough::normalize(&input, &state.files))
    {
        Ok(walkthrough) => return Ok(walkthrough),
        Err(error) => error,
    };
    let has_files = !state.files.is_empty();
    match walkthrough::diagnose_mismatch(&state.root, &input, has_files).await {
        Some(diagnosis) => Err(anyhow::anyhow!(diagnosis)),
        None => Err(error.context("Walkthrough file could not be applied to this diff")),
    }
}

/// Asks the terminal for the mouse, for pastes marked so their lines can't act as keys,
/// and for keys told apart where it can, so shift+enter isn't enter, all of which
/// ratatui's restoring leaves on.
fn capture_input() -> std::io::Result<()> {
    execute!(stdout(), EnableMouseCapture, EnableFocusChange)?;
    // Win32 delivers pasted input as key events in consoles without VT support.
    #[cfg(windows)]
    if !crossterm::ansi_support::supports_ansi() {
        return Ok(());
    }
    execute!(stdout(), EnableBracketedPaste)?;
    #[cfg(unix)]
    {
        use crossterm::event::{KeyboardEnhancementFlags, PushKeyboardEnhancementFlags};
        execute!(
            stdout(),
            PushKeyboardEnhancementFlags(KeyboardEnhancementFlags::DISAMBIGUATE_ESCAPE_CODES)
        )?;
    }
    Ok(())
}

fn release_input() -> std::io::Result<()> {
    #[cfg(unix)]
    execute!(stdout(), crossterm::event::PopKeyboardEnhancementFlags)?;
    execute!(stdout(), DisableFocusChange, DisableMouseCapture, DisableBracketedPaste)
}

/// Starts an agent on the review, handing it `previous` to update.
fn generate(app: &mut App, generator: &Generator, previous: Option<&Walkthrough>) -> Generation {
    let agent = generator.label();
    report("working", &format!("Writing a walkthrough with {agent}"));
    app.status = Some(app::Status::Generating {
        agent,
        progress: Progress::Waiting,
        started: Instant::now(),
    });
    generator.start(&app.state, previous)
}

/// Tells the terminal what codiff is doing with Rex's program status protocol, OSC 7501,
/// which other terminals ignore.
fn report(state: &str, message: &str) {
    let _ = stdout().write_all(status_report(state, message).as_bytes());
    let _ = stdout().flush();
}

fn status_report(state: &str, message: &str) -> String {
    use base64::Engine;
    // The message must be one line without control characters, within 2048 bytes.
    let message: String = message
        .chars()
        .map(|character| if character.is_control() { ' ' } else { character })
        .take(500)
        .collect();
    let message = base64::engine::general_purpose::STANDARD.encode(message);
    format!("\x1b]7501;state={state}:app=codiff:msg={message}\x1b\\")
}

#[cfg(test)]
mod tests;
