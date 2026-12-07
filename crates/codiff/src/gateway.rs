//! The `codiff` command's front door, which opens a review in the terminal or hands the
//! arguments to the Codiff app.

use std::ffi::OsString;
use std::io::{BufRead, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Interface {
    App,
    Terminal,
}

/// By their names in `bin/arguments.js`.
const APP_OPTIONS: &[&str] = &[
    "agy-session",
    "branch",
    "claude-session",
    "codex-session",
    "commit",
    "completions",
    "opencode-session",
    "pi-session",
    "plan",
    "public",
    "share",
    "walkthrough-context",
];
const APP_COMMANDS: &[&str] = &["mr", "update"];
const APP_AGENTS: &[&str] = &["agy", "opencode"];
const TERMINAL_OPTIONS: &[&str] = &["by-setting", "check", "from-block", "here", "targets"];
/// Both the app's and the terminal's, so that a value isn't read as an option or a command.
const OPTIONS_WITH_VALUE: &[&str] = &[
    "agent",
    "agy-session",
    "branch",
    "claude-session",
    "codex-session",
    "commit",
    "completions",
    "from-block",
    "opencode-session",
    "pi-session",
    "plan",
    "walkthrough-context",
    "walkthrough-file",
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
    app_args: Vec<OsString>,
}

fn request(args: &[OsString]) -> Request {
    let mut request = Request::default();
    let mut first_word = true;
    let mut value_of: Option<&str> = None;
    let mut rest = args.iter().skip(1);
    while let Some(arg) = rest.next() {
        let text = arg.to_string_lossy();
        if let Some(option) = value_of.take() {
            request.needs_app |= option == "agent" && APP_AGENTS.contains(&text.as_ref());
            request.app_args.push(arg.clone());
        } else if text == "--" {
            request.app_args.push(arg.clone());
            request.app_args.extend(rest.cloned());
            break;
        } else if let Some(long) = text.strip_prefix("--") {
            let (name, value) =
                long.split_once('=').map_or((long, None), |(name, value)| (name, Some(value)));
            match name {
                "terminal" => request.explicit = Some(Interface::Terminal),
                "app" => request.explicit = Some(Interface::App),
                _ => request.app_args.push(arg.clone()),
            }
            request.needs_app |= APP_OPTIONS.contains(&name)
                || (name == "agent" && value.is_some_and(|agent| APP_AGENTS.contains(&agent)));
            request.needs_terminal |= TERMINAL_OPTIONS.contains(&name);
            request.prints |= ["help", "version", "walkthrough-guide"].contains(&name);
            if value.is_none() {
                value_of = OPTIONS_WITH_VALUE.iter().copied().find(|option| *option == name);
            }
        } else if let Some(flags) = text.strip_prefix('-').filter(|flags| !flags.is_empty()) {
            let mut kept = String::new();
            for flag in flags.chars() {
                match flag {
                    't' => request.explicit = Some(Interface::Terminal),
                    'a' => request.explicit = Some(Interface::App),
                    _ => kept.push(flag),
                }
            }
            request.prints |= kept.contains(['h', 'v']);
            if !kept.is_empty() {
                request.app_args.push(format!("-{kept}").into());
            }
        } else {
            request.needs_app |= first_word && APP_COMMANDS.contains(&text.as_ref());
            first_word = false;
            request.app_args.push(arg.clone());
        }
    }
    request
}

#[derive(Debug, PartialEq, Eq)]
enum Choice {
    Open(Interface),
    Ask,
}

const RELEASES: &str = "https://github.com/nkzw-tech/codiff/releases";

fn choose(request: &Request, saved: Option<Interface>, app: bool, ask: bool) -> Result<Choice> {
    use Interface::{App, Terminal};
    let needed = match (request.needs_app, request.needs_terminal) {
        (true, true) => {
            bail!("codiff can't open both the app's and the terminal's options at once")
        }
        (true, false) => Some(App),
        (false, true) => Some(Terminal),
        (false, false) => None,
    };
    let interface = match (request.explicit, needed) {
        (Some(Terminal), Some(App)) => bail!("this needs the Codiff app, so leave out -t"),
        (Some(App), Some(Terminal)) => bail!("this opens only in the terminal, so leave out -a"),
        (Some(interface), _) | (None, Some(interface)) => interface,
        (None, None) => match saved {
            // The app may have been removed since it was saved.
            Some(App) if !app => Terminal,
            Some(saved) => saved,
            None if app && ask && !request.prints => return Ok(Choice::Ask),
            None if app => App,
            None => Terminal,
        },
    };
    if interface == App && !app {
        match request.needs_app {
            true => bail!("this needs the Codiff app, which is at {RELEASES}"),
            false => bail!("codiff can't find the Codiff app, which is at {RELEASES}"),
        }
    }
    Ok(Choice::Open(interface))
}

fn ask(mut input: impl BufRead, mut output: impl Write) -> Result<Option<Interface>> {
    loop {
        write!(output, "Should codiff open reviews in the Codiff app or in the terminal? [A/t] ")?;
        output.flush()?;
        let mut line = String::new();
        if input.read_line(&mut line)? == 0 {
            writeln!(output)?;
            return Ok(None);
        }
        match line.trim().to_lowercase().as_str() {
            "" | "a" | "app" => return Ok(Some(Interface::App)),
            "t" | "terminal" => return Ok(Some(Interface::Terminal)),
            _ => {}
        }
    }
}

/// A file that can't be read leaves it unset, since the review that opens reports it.
fn saved(path: &Path) -> Option<Interface> {
    let text = std::fs::read_to_string(path).ok()?;
    let file: serde_json::Value =
        serde_json::from_slice(&crate::config::json(&text).ok()??).ok()?;
    Interface::deserialize(file.pointer("/settings/interface")?).ok()
}

/// Drops the file's comments, as the app does when it writes the file.
fn save(path: &Path, interface: Interface) -> Result<()> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => Some(text),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => {
            return Err(error).with_context(|| format!("could not read {}", path.display()));
        }
    };
    let json = text.as_deref().map(crate::config::json).transpose()?.flatten();
    let mut file: serde_json::Value = match json {
        Some(json) => {
            serde_json::from_slice(&json).with_context(|| format!("invalid {}", path.display()))?
        }
        None => serde_json::json!({}),
    };
    let settings = file
        .as_object_mut()
        .and_then(|file| {
            file.entry("settings").or_insert_with(|| serde_json::json!({})).as_object_mut()
        })
        .with_context(|| format!("invalid {}", path.display()))?;
    settings.insert("interface".to_owned(), serde_json::to_value(interface)?);
    if text.is_none()
        && let Some(directory) = path.parent()
    {
        std::fs::create_dir_all(directory)?;
        std::fs::write(directory.join(AGENT_DETECTION_MARKER), "")?;
    }
    std::fs::write(path, serde_json::to_string_pretty(&file)? + "\n")
        .with_context(|| format!("could not write {}", path.display()))
}

/// An empty `CODIFF_APP_PATH` means there is no app.
fn find_app(app_path: Option<OsString>, exe: Option<PathBuf>) -> Option<PathBuf> {
    if let Some(path) = app_path {
        return (!path.is_empty()).then(|| path.into());
    }
    // The terminal helper links to this binary from outside the app.
    let app = exe?.canonicalize().ok()?.with_file_name("codiff-app");
    app.is_file().then_some(app)
}

pub enum Route {
    Terminal,
    App(PathBuf, Vec<OsString>),
}

pub fn route(args: &[OsString]) -> Result<Route> {
    let request = request(args);
    let app = find_app(std::env::var_os("CODIFF_APP_PATH"), std::env::current_exe().ok());
    let path = crate::config::location();
    let interactive = std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    let default = path.as_deref().and_then(saved);
    let interface = match choose(&request, default, app.is_some(), interactive)? {
        Choice::Open(interface) => interface,
        Choice::Ask => {
            let Some(answer) = ask(std::io::stdin().lock(), std::io::stderr())? else {
                bail!("no answer, so nothing is saved");
            };
            match path.as_deref().map(|path| (path, save(path, answer))) {
                Some((path, Ok(()))) => eprintln!(
                    "Saved as settings.interface in {}. -t or -a opens the other one time.",
                    path.display()
                ),
                Some((_, Err(error))) => eprintln!("codiff: {error:#}"),
                None => {}
            }
            answer
        }
    };
    Ok(match (interface, app) {
        (Interface::App, Some(app)) => Route::App(app, request.app_args),
        _ => Route::Terminal,
    })
}

pub fn open_app(app: &Path, args: &[OsString]) -> Result<ExitCode> {
    let mut command = std::process::Command::new(app);
    command.args(args);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let error = command.exec();
        Err(error).with_context(|| format!("could not run {}", app.display()))
    }
    #[cfg(not(unix))]
    {
        let status =
            command.status().with_context(|| format!("could not run {}", app.display()))?;
        Ok(ExitCode::from(status.code().unwrap_or(1) as u8))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Interface::{App, Terminal};

    fn args(words: &str) -> Vec<OsString> {
        std::iter::once("codiff").chain(words.split_whitespace()).map(Into::into).collect()
    }

    #[test]
    fn reads_which_interface_the_command_line_asks_for() {
        let read = |words| {
            let request = request(&args(words));
            (request.explicit, request.needs_app, request.needs_terminal)
        };
        assert_eq!(read(""), (None, false, false));
        assert_eq!(read("-w main"), (None, false, false));
        assert_eq!(read("-t"), (Some(Terminal), false, false));
        assert_eq!(read("--app -w"), (Some(App), false, false));
        assert_eq!(read("-a --terminal"), (Some(Terminal), false, false));
        assert_eq!(read("-wt"), (Some(Terminal), false, false));
        assert_eq!(read("--plan plan.md"), (None, true, false));
        assert_eq!(read("--share=public"), (None, true, false));
        assert_eq!(read("mr 75"), (None, true, false));
        assert_eq!(read("update"), (None, true, false));
        assert_eq!(read("--agent opencode"), (None, true, false));
        assert_eq!(read("--agent=agy"), (None, true, false));
        assert_eq!(read("--agent pi"), (None, false, false));
        assert_eq!(read("--here -a"), (Some(App), false, true));
        assert_eq!(read("--from-block 3 --by-setting"), (None, false, true));
        assert_eq!(read("main update"), (None, false, false));
        assert_eq!(read("--walkthrough-file mr"), (None, false, false));
        // An option's value isn't -t or -a, even when it starts with a dash.
        assert_eq!(read("--plan -t.md"), (None, true, false));
        assert_eq!(read("--walkthrough-file -a.json"), (None, false, false));
        assert_eq!(read("-- -t --plan"), (None, false, false));
    }

    #[test]
    fn hands_the_app_its_arguments_without_the_interface_options() {
        let app_args = |words| request(&args(words)).app_args;
        assert_eq!(app_args("-a --plan p.md --app -wa -- -a"), args("--plan p.md -w -- -a")[1..]);
        assert_eq!(
            app_args("-a --walkthrough-file -t.json"),
            args("--walkthrough-file -t.json")[1..]
        );
    }

    #[test]
    fn chooses_the_interface() {
        let request = |words| request(&args(words));
        let choose = |words, saved, app, ask| choose(&request(words), saved, app, ask);
        let open = |interface| Ok::<_, String>(Choice::Open(interface));
        let error = |result: Result<Choice>| result.map_err(|error| error.to_string());

        assert_eq!(error(choose("", None, true, true)), Ok(Choice::Ask));
        assert_eq!(error(choose("", None, true, false)), open(App));
        assert_eq!(error(choose("", None, false, true)), open(Terminal));
        assert_eq!(error(choose("", Some(Terminal), true, true)), open(Terminal));
        assert_eq!(error(choose("", Some(App), true, true)), open(App));
        assert_eq!(error(choose("", Some(App), false, true)), open(Terminal));
        assert_eq!(error(choose("-t", None, true, true)), open(Terminal));
        assert_eq!(error(choose("-a", Some(Terminal), true, true)), open(App));
        assert_eq!(error(choose("--plan p.md", Some(Terminal), true, true)), open(App));
        assert_eq!(error(choose("--here", Some(App), true, true)), open(Terminal));
        assert_eq!(error(choose("--here", None, true, true)), open(Terminal));

        let fails = |result: Result<Choice>, expected: &str| {
            let error = result.unwrap_err().to_string();
            assert!(error.contains(expected), "{error}");
        };
        // What prints and exits doesn't wait for an answer first.
        for words in ["-v", "-h", "--version", "--help", "-wv", "--walkthrough-guide"] {
            assert_eq!(error(choose(words, None, true, true)), open(App), "{words}");
            assert_eq!(error(choose(words, None, false, true)), open(Terminal), "{words}");
        }
        // The app doesn't take -V, so it is no version flag here either.
        assert_eq!(error(choose("-V", None, true, true)), Ok(Choice::Ask));

        fails(choose("-a", None, false, true), "can't find the Codiff app");
        fails(choose("--plan p.md", None, false, true), "needs the Codiff app");
        fails(choose("-t --plan p.md", None, true, true), "needs the Codiff app");
        fails(choose("-a --here", None, true, true), "only in the terminal");
        fails(choose("--plan p.md --here", None, true, true), "can't open both");
    }

    #[test]
    fn asks_until_answered_and_enter_picks_the_app() {
        let ask = |input: &str| {
            let mut output = Vec::new();
            let answer = ask(input.as_bytes(), &mut output).unwrap();
            (answer, String::from_utf8(output).unwrap().matches("[A/t]").count())
        };
        assert_eq!(ask("\n"), (Some(App), 1));
        assert_eq!(ask(" T \n"), (Some(Terminal), 1));
        assert_eq!(ask("terminal\n"), (Some(Terminal), 1));
        assert_eq!(ask("maybe\napp\n"), (Some(App), 2));
        assert_eq!(ask(""), (None, 1));
    }

    #[test]
    fn saves_the_interface_in_the_settings_file() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("codiff.jsonc");
        let marker = directory.path().join(AGENT_DETECTION_MARKER);

        assert_eq!(saved(&path), None);
        save(&path, Terminal).unwrap();
        assert_eq!(saved(&path), Some(Terminal));
        assert!(marker.exists());
        assert!(include_str!("../../../electron/config.cjs").contains(AGENT_DETECTION_MARKER));

        std::fs::remove_file(&marker).unwrap();
        std::fs::write(
            &path,
            "// mine\n{\"settings\": {\"theme\": \"dark\", \"interface\": \"terminal\"},\n\"terminal\": {\"walkthrough\": false}}",
        )
        .unwrap();
        save(&path, App).unwrap();
        assert_eq!(saved(&path), Some(App));
        assert!(!marker.exists());
        let file: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(file["settings"]["theme"], "dark");
        assert_eq!(file["terminal"]["walkthrough"], false);

        std::fs::write(&path, "{ \"settings\": ").unwrap();
        assert_eq!(saved(&path), None);
        assert!(save(&path, App).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ \"settings\": ");
        std::fs::write(&path, r#"{"settings": {"interface": "web"}}"#).unwrap();
        assert_eq!(saved(&path), None);
    }

    #[test]
    fn finds_the_app_by_its_variable_or_beside_this_binary() {
        let temporary = tempfile::tempdir().unwrap();
        let directory = temporary.path().canonicalize().unwrap();
        let exe = directory.join("codiff");
        std::fs::write(&exe, "").unwrap();
        let given = Some("/dev/codiff.js".into());
        assert_eq!(find_app(given, Some(exe.clone())), Some("/dev/codiff.js".into()));
        assert_eq!(find_app(None, Some(exe.clone())), None);
        std::fs::write(directory.join("codiff-app"), "").unwrap();
        assert_eq!(find_app(None, Some(exe.clone())), Some(directory.join("codiff-app")));
        // The terminal helper runs this binary through a link from outside the app.
        #[cfg(unix)]
        {
            let elsewhere = tempfile::tempdir().unwrap();
            let link = elsewhere.path().join("codiff");
            std::os::unix::fs::symlink(&exe, &link).unwrap();
            assert_eq!(find_app(None, Some(link)), Some(directory.join("codiff-app")));
        }
        // An empty variable means there is no app, even beside this binary.
        assert_eq!(find_app(Some("".into()), Some(exe)), None);
        assert_eq!(find_app(None, None), None);
    }

    #[test]
    fn knows_each_option_of_the_apps_and_the_terminals() {
        use clap::CommandFactory;
        // The app's options, from its command line, to keep these lists in step with it.
        // Each of the app's options, and whether it takes a value, from its command line.
        let app: Vec<(&str, bool)> = include_str!("../../../bin/arguments.js")
            .split("export const flagDefinitions")
            .nth(1)
            .unwrap()
            .split("];")
            .next()
            .unwrap()
            .split("name: '")
            .skip(1)
            .map(|rest| (rest.split('\'').next().unwrap(), rest.contains("type: 'string'")))
            .collect();
        let command = crate::cli::Cli::command();
        let terminal_options: Vec<(&str, bool)> = command
            .get_arguments()
            .filter_map(|argument| {
                Some((argument.get_long()?, argument.get_action().takes_values()))
            })
            .chain([("help", false)])
            .collect();
        let mut with_value: Vec<&str> = (app.iter().chain(&terminal_options))
            .filter_map(|(name, takes_value)| takes_value.then_some(*name))
            .collect();
        with_value.sort();
        with_value.dedup();
        assert_eq!(with_value, OPTIONS_WITH_VALUE);
        let app: Vec<&str> = app.into_iter().map(|(name, _)| name).collect();
        let terminal: Vec<String> =
            terminal_options.into_iter().map(|(name, _)| name.to_owned()).collect();
        for name in &app {
            assert!(
                terminal.contains(&(*name).to_owned()) != APP_OPTIONS.contains(name),
                "{name} should be in exactly one of the terminal's options and APP_OPTIONS"
            );
        }
        for name in &terminal {
            let shared =
                app.contains(&name.as_str()) || ["terminal", "app"].contains(&name.as_str());
            assert!(
                shared != TERMINAL_OPTIONS.contains(&name.as_str()),
                "{name} should be in exactly one of the app's options and TERMINAL_OPTIONS"
            );
        }
    }
}
