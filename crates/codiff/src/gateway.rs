//! The `codiff` command's front door, which opens a review in the terminal or hands the
//! arguments to the Codiff app.

use std::ffi::OsString;
use std::io::{BufRead, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

use crate::cli::Cli;
use anyhow::{Context, Result, bail};
use clap::CommandFactory;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Interface {
    App,
    Terminal,
}

/// By their names in `bin/arguments.js`.
const APP_OPTIONS: &[&str] = &["completions", "public", "share", "web"];
const TERMINAL_OPTIONS: &[&str] = &[
    "agy-data-dir",
    "agy-executable-path",
    "by-setting",
    "check",
    "from-block",
    "here",
    "remove-rex",
    "setup-rex",
    "targets",
    "walkthrough-result-file",
];
/// The app looks for an installed agent only for a settings file it creates, or for one
/// with this marker beside it.
const AGENT_DETECTION_MARKER: &str = "initial-agent-detection.pending";

#[derive(Debug, Default)]
struct Request {
    /// The last of `-t` and `-a`.
    explicit: Option<Interface>,
    needs_app: bool,
    needs_terminal: bool,
    /// Help, the version, or the walkthrough guide, which print and exit, so asking for
    /// the interface first would only be in the way.
    prints: bool,
    /// Without `-t` and `-a`, which the app doesn't take.
    args: Vec<OsString>,
}

fn request(args: &[OsString]) -> Request {
    let mut request = Request::default();
    let mut first_word = true;
    let command = Cli::command();
    let mut skip_value = false;
    let mut rest = args.iter().skip(1);
    while let Some(arg) = rest.next() {
        let text = arg.to_string_lossy();
        if std::mem::take(&mut skip_value) {
            request.args.push(arg.clone());
        } else if text == "--" {
            request.args.push(arg.clone());
            request.args.extend(rest.cloned());
            break;
        } else if let Some(long) = text.strip_prefix("--") {
            let (name, value) =
                long.split_once('=').map_or((long, None), |(name, value)| (name, Some(value)));
            match name {
                "tui" | "terminal" if value.is_none() => {
                    request.explicit = Some(Interface::Terminal)
                }
                "app" if value.is_none() => request.explicit = Some(Interface::App),
                _ => request.args.push(arg.clone()),
            }
            request.needs_app |= APP_OPTIONS.contains(&name);
            request.needs_terminal |= TERMINAL_OPTIONS.contains(&name);
            request.prints |=
                ["help", "version", "walkthrough-guide", "check", "targets"].contains(&name);
            if value.is_none() {
                skip_value = name == "completions"
                    || command
                        .get_arguments()
                        .any(|arg| arg.get_long() == Some(name) && arg.get_action().takes_values());
            }
        } else if let Some(flags) = text.strip_prefix('-').filter(|flags| !flags.is_empty()) {
            let mut kept = String::new();
            for flag in flags.chars() {
                match flag {
                    't' => request.explicit = Some(Interface::Terminal),
                    'a' => request.explicit = Some(Interface::App),
                    'V' => kept.push('v'),
                    _ => kept.push(flag),
                }
            }
            request.prints |= kept.contains(['h', 'v', 'V']);
            if !kept.is_empty() {
                request.args.push(format!("-{kept}").into());
            }
        } else {
            request.needs_app |= first_word
                && matches!(
                    text.to_ascii_lowercase().as_str(),
                    "mr" | "merge-request" | "update" | "setup"
                )
                || codiff_core::source::parse_review_url(&text).is_err();
            first_word = false;
            request.args.push(arg.clone());
        }
    }
    request
}

#[derive(Debug, Default, Clone, Copy)]
struct Preferences {
    interface: Option<Interface>,
    inbox: bool,
}

fn preferences(path: &Path) -> Result<Preferences> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Preferences::default()),
        Err(e) => return Err(e.into()),
    };
    let file: serde_json::Value = serde_json::from_slice(&crate::config::json(&text)?)?;
    anyhow::ensure!(
        file.is_object() && file.get("settings").is_none_or(|s| s.is_object()),
        "Invalid settings"
    );
    let interface = match file.pointer("/settings/interface") {
        None => None,
        Some(value) if value == "tui" || value == "terminal" => Some(Interface::Terminal),
        Some(value) if value == "app" => Some(Interface::App),
        _ => bail!("Unknown settings.interface"),
    };
    let inbox = file.pointer("/settings/defaultView").is_some_and(|view| view == "inbox");
    Ok(Preferences { interface, inbox })
}

fn remember(path: &Path, choice: Interface) -> Result<()> {
    use jsonc_parser::cst::CstRootNode;
    // Another client may have set the preference while the question was on screen.
    if preferences(path)?.interface.is_some() {
        return Ok(());
    }
    // Replace the underlying file atomically while preserving dotfile symlinks.
    let destination = match path.canonicalize() {
        Ok(target) => target,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => path.to_owned(),
        Err(error) => return Err(error.into()),
    };
    let directory = destination.parent().context("Missing config directory")?;
    std::fs::create_dir_all(directory)?;
    let (text, new) = match std::fs::read_to_string(path) {
        Ok(text) => (text, false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (String::from("{}\n"), true),
        Err(e) => return Err(e.into()),
    };
    let document = CstRootNode::parse(&text, &Default::default())?;
    let settings = document
        .object_value_or_create()
        .and_then(|root| root.object_value_or_create("settings"))
        .context("Invalid settings")?;
    if settings.get("interface").is_some() {
        return Ok(());
    }
    let value = match choice {
        Interface::App => "app",
        Interface::Terminal => "tui",
    };
    settings.append("interface", value.into());
    let mut tmp = tempfile::NamedTempFile::new_in(directory)?;
    write!(tmp, "{document}")?;
    if new {
        std::fs::write(directory.join(AGENT_DETECTION_MARKER), "")?;
        tmp.persist_noclobber(&destination)?;
    } else {
        tmp.as_file().set_permissions(std::fs::metadata(path)?.permissions())?;
        tmp.persist(&destination)?;
    }
    Ok(())
}

fn ask(mut input: impl BufRead, mut output: impl Write) -> Result<Option<Interface>> {
    loop {
        write!(
            output,
            "When typing codiff next time without flags, do you want to open the [A]pp or [t]ui? (default: app) "
        )?;
        output.flush()?;
        let mut line = String::new();
        if input.read_line(&mut line)? == 0 {
            return Ok(None);
        }
        match line.trim().to_ascii_lowercase().as_str() {
            "" | "a" | "app" => return Ok(Some(Interface::App)),
            "t" | "tui" | "terminal" => return Ok(Some(Interface::Terminal)),
            _ => {}
        }
    }
}

fn choose(request: &Request, saved: Option<Interface>, has_app: bool) -> Result<Interface> {
    use Interface::{App, Terminal};
    let required = match (request.needs_app, request.needs_terminal) {
        (true, true) => bail!("App-only and terminal-only options cannot be combined."),
        (true, false) => Some(App),
        (false, true) => Some(Terminal),
        _ => None,
    };
    if let (Some(explicit), Some(required)) = (request.explicit, required)
        && explicit != required
    {
        bail!("These arguments require {}.", if required == App { "--app" } else { "--tui" });
    }
    let choice = request
        .explicit
        .or(required)
        .unwrap_or_else(|| if has_app { saved.unwrap_or(App) } else { Terminal });
    anyhow::ensure!(choice != App || has_app, "This command requires the Codiff desktop app.");
    Ok(choice)
}

/// The source launcher supplies its app entry point. Installed helpers resolve
/// from the real binary so symlinks on PATH can point inside the app bundle.
fn desktop() -> Option<Command> {
    if let Some(path) = std::env::var_os("CODIFF_APP_PATH") {
        if path.is_empty() {
            return None;
        }
        let path = PathBuf::from(path);
        if path.extension().is_some_and(|ext| ext == "js") {
            let mut command =
                Command::new(std::env::var_os("CODIFF_CLI_NODE").unwrap_or_else(|| "node".into()));
            command.arg(path);
            return Some(command);
        }
        return Some(Command::new(path));
    }
    let executable = std::env::current_exe().ok()?.canonicalize().ok()?;
    let bin = executable.parent()?;
    #[cfg(unix)]
    {
        let script = bin.join("codiff-app");
        script.is_file().then(|| Command::new(script))
    }
    #[cfg(windows)]
    {
        let runtime = bin.join("../../../Codiff.exe");
        let script = bin.join("codiff.js");
        if !runtime.is_file() || !script.is_file() {
            return None;
        }
        let mut command = Command::new(runtime);
        command.env("ELECTRON_RUN_AS_NODE", "1").arg(script);
        Some(command)
    }
}

pub fn run(args: Vec<OsString>) -> Result<ExitCode> {
    use clap::Parser;
    let mut request = request(&args);
    let app = desktop();
    let path = crate::config::location();
    // Only a successfully read, genuinely absent preference may trigger a write.
    let saved = path.as_deref().and_then(|path| preferences(path).ok());
    // Only bare `codiff` uses the default. Check before stripping interface flags.
    if args.len() == 1 && saved.is_some_and(|prefs| prefs.inbox) {
        request.args.push("--inbox".into());
    }
    let choice = choose(&request, saved.and_then(|prefs| prefs.interface), app.is_some())?;
    if choice == Interface::App {
        let mut command = app.context("Missing desktop app")?;
        if request.args.first().is_some_and(|arg| arg == "setup")
            && std::env::var_os("CODIFF_LAUNCHER").is_none()
        {
            command.env("CODIFF_LAUNCHER", &args[0]);
        }
        command.env("CODIFF_DESKTOP_CLI", "1").args(request.args);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            return Err(command.exec()).context("Could not launch the Codiff app");
        }
        #[cfg(windows)]
        std::process::exit(command.status()?.code().unwrap_or(1));
    }
    let cli = Cli::parse_from(args.into_iter().take(1).chain(request.args));
    if request.explicit == Some(Interface::Terminal)
        && cli.walkthrough_result_file.is_none()
        && cli.setup_rex.is_none()
        && !cli.remove_rex
        && !request.prints
        && app.is_some()
        && saved.is_some_and(|prefs| prefs.interface.is_none())
        && let Some(path) = path
        && std::io::stdin().is_terminal()
        && std::io::stdout().is_terminal()
        && std::io::stderr().is_terminal()
        && let Some(answer) = ask(std::io::stdin().lock(), std::io::stderr().lock())?
        && let Err(error) = remember(&path, answer)
    {
        eprintln!("codiff: could not save interface preference: {error}");
    }
    crate::run(cli)?;
    Ok(ExitCode::SUCCESS)
}

#[cfg(test)]
mod tests {
    use super::*;
    use Interface::{App, Terminal};

    fn args(words: &[&str]) -> Vec<OsString> {
        std::iter::once("codiff").chain(words.iter().copied()).map(Into::into).collect()
    }

    #[test]
    fn routes_shared_and_exclusive_options_and_preserves_values() {
        let route = |words: &[&str], saved| choose(&request(&args(words)), saved, true);
        assert_eq!(route(&[], None).unwrap(), App);
        assert_eq!(route(&["setup", "rex"], Some(Terminal)).unwrap(), App);
        assert_eq!(route(&["--setup-rex", "codiff"], Some(App)).unwrap(), Terminal);
        assert_eq!(
            route(&["--agent", "opencode", "--opencode-session", "mr"], Some(Terminal)).unwrap(),
            Terminal
        );
        assert_eq!(route(&["--here"], Some(App)).unwrap(), Terminal);
        assert_eq!(
            route(&["https://gitlab.example/a/b/-/merge_requests/21"], Some(Terminal)).unwrap(),
            App
        );
        assert_eq!(route(&["--web", "HEAD"], Some(Terminal)).unwrap(), App);
        assert!(route(&["-t", "--share"], None).is_err());
        assert!(route(&["--app", "--check"], None).is_err());
        let req = request(&args(&["--app", "-wt", "--commit", "mr", "--", "-a"]));
        assert_eq!(req.explicit, Some(Terminal));
        assert_eq!(req.args, args(&["-w", "--commit", "mr", "--", "-a"])[1..]);
    }

    #[test]
    fn every_option_exclusive_to_one_interface_has_a_route() {
        use std::collections::BTreeSet;
        let definitions = include_str!("../../../bin/arguments.js")
            .split("export const flagDefinitions = [")
            .nth(1)
            .unwrap()
            .split("];")
            .next()
            .unwrap();
        let app: BTreeSet<_> = definitions
            .split("name: '")
            .skip(1)
            .map(|text| text.split_once("'").unwrap().0)
            .collect();
        let command = Cli::command();
        let terminal: BTreeSet<_> =
            command.get_arguments().filter_map(|arg| arg.get_long()).chain(["help"]).collect();
        assert_eq!(app.difference(&terminal).copied().collect::<Vec<_>>(), APP_OPTIONS);
        assert_eq!(terminal.difference(&app).copied().collect::<Vec<_>>(), TERMINAL_OPTIONS);
    }

    #[cfg(unix)]
    #[test]
    fn saving_the_choice_keeps_a_link_to_a_managed_config() {
        let directory = tempfile::tempdir().unwrap();
        let target = directory.path().join("dotfiles.jsonc");
        let link = directory.path().join("codiff.jsonc");
        std::fs::write(&target, "{}").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        remember(&link, Interface::Terminal).unwrap();
        assert!(link.is_symlink());
        assert_eq!(preferences(&target).unwrap().interface, Some(Interface::Terminal));
    }

    #[test]
    fn only_saves_missing_preferences_and_preserves_jsonc_and_agent_detection() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("codiff.jsonc");
        assert_eq!(preferences(&path).unwrap().interface, None);
        remember(&path, Terminal).unwrap();
        assert!(directory.path().join(AGENT_DETECTION_MARKER).is_file());
        assert_eq!(preferences(&path).unwrap().interface, Some(Terminal));
        remember(&path, App).unwrap();
        assert_eq!(preferences(&path).unwrap().interface, Some(Terminal));
        std::fs::write(&path, "{\n// keep this\n\"settings\":{\"theme\":\"dark\",},\n}").unwrap();
        remember(&path, App).unwrap();
        assert!(std::fs::read_to_string(&path).unwrap().contains("// keep this"));
        assert_eq!(preferences(&path).unwrap().interface, Some(App));
        for text in
            ["{", r#"{"settings":{"interface":null}}"#, r#"{"settings":{"interface":"web"}}"#]
        {
            std::fs::write(&path, text).unwrap();
            assert!(preferences(&path).is_err());
            assert!(remember(&path, Terminal).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        }
        assert_eq!(ask(&b"\n"[..], Vec::new()).unwrap(), Some(App));
        assert_eq!(ask(&b"tui\n"[..], Vec::new()).unwrap(), Some(Terminal));
    }
}
