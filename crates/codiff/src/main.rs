mod agent;
mod ask;
mod cli;
mod config;
mod gateway;
mod generation;
mod inbox;
mod review_state;
mod rex;
mod setup_rex;
mod targets;
mod tui;
mod viewed_sync;
mod watcher;

use std::process::ExitCode;

use anyhow::{Context, Result};
use codiff_core::repo::{Options, read_state, read_walkthrough_state};
use codiff_core::source::Source;

use crate::cli::Cli;

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().collect();
    let result = if args.get(1).is_some_and(|word| word == "inbox") {
        inbox::command(args.into_iter().skip(1)).map(|_| ExitCode::SUCCESS)
    } else {
        gateway::run(args)
    };
    match result {
        Ok(code) => code,
        Err(error) => {
            eprintln!("codiff: {}", tui::text::printable(&format!("{error:#}")));
            ExitCode::FAILURE
        }
    }
}

#[tokio::main]
async fn run(mut cli: Cli) -> Result<()> {
    if cli.inbox {
        return tui::inbox::run().await;
    }
    let mut result_file = cli.walkthrough_result_file.take();
    let result = run_review(cli, &mut result_file).await;
    if let (Err(error), Some(path)) = (&result, result_file) {
        report_walkthrough(
            &path,
            &format!("unavailable\n{}", tui::text::printable(&format!("{error:#}"))),
        )?;
    }
    result
}

fn report_walkthrough(path: &std::path::Path, message: &str) -> Result<()> {
    use std::io::Write;
    let mut file =
        tempfile::NamedTempFile::new_in(path.parent().context("Missing result directory")?)?;
    file.write_all(message.as_bytes())?;
    file.persist(path)?;
    Ok(())
}

async fn run_review(cli: Cli, result_file: &mut Option<std::path::PathBuf>) -> Result<()> {
    if cli.walkthrough_guide {
        println!(
            "{}\n\n```json\n{}\n```",
            include_str!("../../../bin/walkthrough-guide.md").trim_end(),
            include_str!("../../../core/walkthrough/narrative-walkthrough.schema.json").trim_end()
        );
        return Ok(());
    }
    if let Some(launcher) = &cli.setup_rex {
        return setup_rex::setup(launcher);
    }
    if cli.remove_rex {
        return setup_rex::remove();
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
        && result_file.is_none()
        && !cli.here
        && !cli.check
        && cli.from_block.is_none()
        && rex::open_review(&cwd).is_ok()
    {
        return Ok(());
    }
    let target = cli.review_target(&cwd).await?;
    let location = config::location();
    let config = location.as_deref().map(config::load).transpose()?.unwrap_or_default();
    let options = Options { show_whitespace: config.show_whitespace };
    let walkthrough =
        cli.writes_walkthrough(&config, || agent::Agent::any_available(agent::available));
    let settings = config.agent_settings(cli.agent, agent::available);
    if cli.walkthrough
        && cli.walkthrough_file.is_none()
        && let Err(reason) = &settings
    {
        anyhow::bail!("{reason}");
    }
    let notice = settings.as_ref().err().cloned().or_else(|| {
        (cli.setting_asks(&config) && !walkthrough)
            .then(|| "No walkthrough, since codiff found no installed review agent.".to_owned())
    });
    let read = async |source: Option<Source>| {
        // An explicit walkthrough falls back to HEAD. A plain clean-tree launch lets the
        // reviewer choose a commit from history, including when Rex enables walkthroughs.
        let (state, source) = if cli.walkthrough && walkthrough {
            read_walkthrough_state(&target.repo, source.as_ref(), options).await?
        } else {
            let state = read_state(&target.repo, source.as_ref(), options).await?;
            (state, source)
        };
        // A walkthrough file must fit the diff it opens with, which the review then checks
        // again after each refresh.
        if let Some(path) = &cli.walkthrough_file {
            tui::read_walkthrough_file(path, &state).await?;
        }
        anyhow::Ok((state, source))
    };
    if cli.check && cli.walkthrough_file.is_some() {
        read(target.source).await?;
        println!("Every hunk id resolves in this diff.");
        return Ok(());
    }
    let keymap = tui::keys::Keymap::new(&config.keys).with_context(|| match &location {
        Some(path) => format!("invalid {}", path.display()),
        None => "invalid config".to_owned(),
    })?;
    let loaded = match tui::read(&config, &keymap, read(target.source)).await {
        Err(ref err)
            if cli.remote.is_none()
                && cli.walkthrough_file.is_none()
                && cli.target.iter().any(|s| s.trim_start_matches('#').parse::<u32>().is_ok())
                && let Some(missing) =
                    err.downcast_ref::<codiff_core::repo::pull_request::MissingPullRequest>() =>
        {
            match tui::choose_remote(&config, &keymap, &target.repo, missing).await? {
                Some(source) => tui::read(&config, &keymap, read(Some(source))).await?,
                None => None,
            }
        }
        result => result?,
    };
    let Some((screen, (state, source))) = loaded else {
        // An agent waiting to hear whether its walkthrough showed hears that it didn't,
        // rather than waiting until it gives up.
        if let Some(path) = result_file.take() {
            report_walkthrough(&path, "unavailable\nThe review was closed before it opened.")?;
        }
        return Ok(());
    };
    // shortcut: a change in the moment between reading the review and this baseline goes
    // unnoticed; take the baseline first if that bites.
    let watcher = match tui::watched(source.as_ref()) {
        true => Some(watcher::Watcher::start(state.root.clone()).await),
        false => None,
    };
    let narrative = match (&cli.walkthrough_file, walkthrough) {
        (Some(path), _) => tui::Narrative::File(path.clone()),
        (None, true) => tui::Narrative::Agent { on_open: true },
        (None, false) => tui::Narrative::None,
    };
    let label = describe(source.as_ref(), &state);
    let review = tui::Review { state, source, label, from_block: cli.from_block };
    let setup = tui::Setup {
        config,
        config_path: location,
        agent: cli.agent,
        settings,
        notice,
        handoff: cli.handoff,
    };
    tui::run(screen, review, setup, keymap, narrative, watcher, result_file).await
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
