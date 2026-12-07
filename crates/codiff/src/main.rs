mod agent;
mod ask;
mod cli;
mod config;
mod gateway;
mod generation;
mod rex;
mod targets;
mod tui;
mod viewed_sync;
mod watcher;

use std::process::ExitCode;

use anyhow::{Context, Result};
use clap::Parser;
use codiff_core::repo::{Options, read_state, read_walkthrough_state};
use codiff_core::source::{Source, parse_target};

use crate::cli::Cli;

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().collect();
    let result = gateway::route(&args).and_then(|route| match route {
        gateway::Route::App(app, args) => gateway::open_app(&app, &args),
        gateway::Route::Terminal => {
            let cli = Cli::parse_from(&args);
            let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
            runtime.block_on(run(cli)).map(|()| ExitCode::SUCCESS)
        }
    });
    match result {
        Ok(code) => code,
        Err(error) => {
            eprintln!("codiff: {}", tui::text::printable(&format!("{error:#}")));
            ExitCode::FAILURE
        }
    }
}

async fn run(cli: Cli) -> Result<()> {
    if cli.walkthrough_guide {
        print!("{}", include_str!("walkthrough-guide.md"));
        return Ok(());
    }
    if cli.targets {
        let targets = targets::list(&std::env::current_dir()?).await?;
        println!("{}", serde_json::to_string(&targets)?);
        return Ok(());
    }
    // Run in a terminal of Rex, the review opens in a pane of its own, as Rex's action
    // opens it, and this terminal is free again. A pane the action opened says so with
    // --here, or with --from-block from an older action, and a Rex without the action
    // leaves the review here.
    let cwd = std::env::current_dir()?;
    if rex::own_block().is_some()
        && !cli.here
        && !cli.check
        && cli.from_block.is_none()
        && rex::open_review(&cwd).is_ok()
    {
        return Ok(());
    }
    let target = parse_target(&cli.target, &cwd).await?;
    let location = config::location();
    let config = location.as_deref().map(config::load).transpose()?.unwrap_or_default();
    let options = Options { show_whitespace: config.show_whitespace };
    let walkthrough =
        cli.writes_walkthrough(&config, || agent::Agent::any_available(agent::available));
    let notice = (cli.setting_asks(&config) && !walkthrough)
        .then(|| {
            "No walkthrough, since codiff finds none of Codex, Claude Code, and pi.".to_owned()
        })
        .or_else(|| {
            // An agent picked on the command line is the one that runs.
            let agent = config.unsupported_agent.as_ref().filter(|_| cli.agent.is_none())?;
            Some(format!("The terminal doesn't run {agent} yet, so another agent writes."))
        });
    let (state, source) = if walkthrough {
        read_walkthrough_state(&target.repo, target.source.as_ref(), options).await?
    } else {
        let state = read_state(&target.repo, target.source.as_ref(), options).await?;
        (state, target.source)
    };
    if cli.check
        && let Some(path) = &cli.walkthrough_file
    {
        tui::read_walkthrough_file(path, &state).await?;
        println!("Every hunk id resolves in this diff.");
        return Ok(());
    }
    let keymap = tui::keys::Keymap::new(&config.keys).with_context(|| match &location {
        Some(path) => format!("invalid {}", path.display()),
        None => "invalid config".to_owned(),
    })?;
    // shortcut: a change in the moment between reading the review and this baseline goes
    // unnoticed; take the baseline first if that bites.
    let watcher = match tui::watched(source.as_ref()) {
        true => Some(watcher::Watcher::start(state.root.clone()).await),
        false => None,
    };
    // The agent writes walkthroughs with -w or Rex's key and answers questions either way.
    let settings = config.agent_settings(cli.agent, agent::available);
    let generator = walkthrough.then(|| generation::Generator {
        source: source.clone(),
        settings: settings.clone(),
        custom_prompt: config.walkthrough_prompt.clone(),
        cache: generation::default_cache(),
    });

    // A walkthrough file must fit the diff it opens with, which the review then checks
    // again after each refresh.
    let narrative = match (&cli.walkthrough_file, generator) {
        (Some(path), _) => {
            tui::read_walkthrough_file(path, &state).await?;
            tui::Narrative::File(path.clone())
        }
        (None, Some(generator)) => tui::Narrative::Agent(generator),
        (None, None) => tui::Narrative::None,
    };
    let viewed = tui::viewed::Viewed::load(
        config::state().map(|state| state.join("viewed.json")),
        &state.root,
    );
    let label = describe(source.as_ref(), &state);
    let review = tui::Review { state, source, label, from_block: cli.from_block };
    let setup = tui::Setup { config, config_path: location, agent: cli.agent, settings, notice };
    tui::run(review, setup, keymap, narrative, viewed, watcher).await
}

/// Names the review source for the top bar.
fn describe(source: Option<&Source>, state: &codiff_core::repo::ReviewState) -> String {
    if let Some(pull_request) = &state.pull_request {
        return format!("PR #{}: {}", pull_request.reference.number, pull_request.title);
    }
    match source {
        None => "Local changes".to_owned(),
        Some(Source::Commit(reference)) => format!("Commit {reference}"),
        Some(Source::Range { base, head, symmetric }) => {
            format!("{base}{}{head}", if *symmetric { "..." } else { ".." })
        }
        Some(Source::Branch(reference)) => format!("Branch against {reference} with local changes"),
        Some(Source::PullRequest(reference)) => format!("PR #{}", reference.number),
    }
}
