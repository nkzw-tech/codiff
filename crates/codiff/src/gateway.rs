//! The `codiff` command's front door, which opens a review in the terminal or hands the
//! arguments to the Codiff app. `-t` or `-a` picks one for this run. Otherwise an option
//! only one of them has picks it, and then `settings.interface`, which codiff asks for
//! once when the app is installed and someone is at the terminal to answer.

use std::ffi::OsString;
use std::io::{BufRead, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use anyhow::{Context, Result, bail};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Interface {
    App,
    Terminal,
}

/// Options only the app has, by their names in `bin/arguments.js`.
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
/// Commands only the app has, as the first word.
const APP_COMMANDS: &[&str] = &["mr", "update"];
/// Agents only the app runs.
const APP_AGENTS: &[&str] = &["agy", "opencode"];
/// Options only the terminal has, some of which Rex's actions pass.
const TERMINAL_OPTIONS: &[&str] = &["by-setting", "check", "from-block", "here", "targets"];
/// The terminal's options that take a value, which isn't the review's target.
const TERMINAL_VALUES: &[&str] = &["agent", "from-block", "walkthrough-file"];
/// What the app writes while it hasn't yet picked an agent for a new settings file.
const AGENT_DETECTION_MARKER: &str = "initial-agent-detection.pending";

/// What the command line asks of the front door.
#[derive(Debug, Default, PartialEq, Eq)]
struct Request {
    /// `-t` or `-a`, the last one given.
    explicit: Option<Interface>,
    needs_app: bool,
    needs_terminal: bool,
}

/// Reads the arguments after the program's name.
fn request(args: &[OsString]) -> Request {
    let mut request = Request::default();
    let mut first_word = true;
    let mut value_of: Option<String> = None;
    for arg in args.iter().skip(1).map(|arg| arg.to_string_lossy()) {
        if let Some(option) = value_of.take() {
            request.needs_app |= option == "agent" && APP_AGENTS.contains(&arg.as_ref());
            continue;
        }
        if arg == "--" {
            break;
        }
        if let Some(long) = arg.strip_prefix("--") {
            let (name, value) =
                long.split_once('=').map_or((long, None), |(name, value)| (name, Some(value)));
            match name {
                "terminal" => request.explicit = Some(Interface::Terminal),
                "app" => request.explicit = Some(Interface::App),
                _ => {}
            }
            request.needs_app |= APP_OPTIONS.contains(&name)
                || (name == "agent" && value.is_some_and(|agent| APP_AGENTS.contains(&agent)));
            request.needs_terminal |= TERMINAL_OPTIONS.contains(&name);
            if value.is_none() && TERMINAL_VALUES.contains(&name) {
                value_of = Some(name.to_owned());
            }
        } else if let Some(flags) = arg.strip_prefix('-').filter(|flags| !flags.is_empty()) {
            for flag in flags.chars() {
                match flag {
                    't' => request.explicit = Some(Interface::Terminal),
                    'a' => request.explicit = Some(Interface::App),
                    _ => {}
                }
            }
        } else {
            request.needs_app |= first_word && APP_COMMANDS.contains(&arg.as_ref());
            first_word = false;
        }
    }
    request
}

/// The arguments for the app, without `-t` and `-a`, which the app doesn't take.
fn app_args(args: &[OsString]) -> Vec<OsString> {
    let mut options = true;
    let mut app_args = Vec::new();
    for arg in args.iter().skip(1) {
        let text = arg.to_string_lossy();
        options &= text != "--";
        let short =
            text.strip_prefix('-').filter(|flags| !flags.is_empty() && !flags.starts_with('-'));
        match short {
            _ if !options => app_args.push(arg.clone()),
            _ if text == "--terminal" || text == "--app" => {}
            Some(flags) => {
                let flags: String =
                    flags.chars().filter(|flag| !matches!(flag, 't' | 'a')).collect();
                if !flags.is_empty() {
                    app_args.push(format!("-{flags}").into());
                }
            }
            None => app_args.push(arg.clone()),
        }
    }
    app_args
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
            // The app it names may have been removed since.
            Some(App) if !app => Terminal,
            Some(saved) => saved,
            None if app && ask => return Ok(Choice::Ask),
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

/// Asks which interface `codiff` opens, or `None` when the input ends unanswered.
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

/// `settings.interface` in the settings file. A file that can't be read leaves it unset,
/// since the review that opens reports it.
fn saved(path: &Path) -> Option<Interface> {
    let text = std::fs::read_to_string(path).ok()?;
    let file: serde_json::Value =
        serde_json::from_slice(&crate::config::json(&text).ok()??).ok()?;
    match file["settings"]["interface"].as_str()? {
        "app" => Some(Interface::App),
        "terminal" => Some(Interface::Terminal),
        _ => None,
    }
}

/// Writes `settings.interface`, keeping the rest of the file but its comments, as the app
/// does when it writes the file.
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
    let name = match interface {
        Interface::App => "app",
        Interface::Terminal => "terminal",
    };
    settings.insert("interface".to_owned(), name.into());
    if text.is_none()
        && let Some(directory) = path.parent()
    {
        // The app looks for an installed agent only for a settings file it creates, or for
        // one with this marker beside it.
        std::fs::create_dir_all(directory)?;
        std::fs::write(directory.join(AGENT_DETECTION_MARKER), "")?;
    }
    std::fs::write(path, serde_json::to_string_pretty(&file)? + "\n")
        .with_context(|| format!("could not write {}", path.display()))
}

/// The app's command: `CODIFF_APP_PATH`, or `codiff-app` beside this binary in the app.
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

/// Where the command line opens, asking for `settings.interface` when it's time to.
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
        (Interface::App, Some(app)) => Route::App(app, app_args(args)),
        _ => Route::Terminal,
    })
}

/// Runs the app with the arguments, in place of this process where it can.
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
        let request = |words| request(&args(words));
        let only =
            |explicit, needs_app, needs_terminal| Request { explicit, needs_app, needs_terminal };
        assert_eq!(request(""), only(None, false, false));
        assert_eq!(request("-w main"), only(None, false, false));
        assert_eq!(request("-t"), only(Some(Terminal), false, false));
        assert_eq!(request("--app -w"), only(Some(App), false, false));
        // The last one given wins, as with any option given again.
        assert_eq!(request("-a --terminal"), only(Some(Terminal), false, false));
        assert_eq!(request("-wt"), only(Some(Terminal), false, false));
        assert_eq!(request("--plan plan.md"), only(None, true, false));
        assert_eq!(request("--share=public"), only(None, true, false));
        assert_eq!(request("mr 75"), only(None, true, false));
        assert_eq!(request("update"), only(None, true, false));
        assert_eq!(request("--agent opencode"), only(None, true, false));
        assert_eq!(request("--agent=agy"), only(None, true, false));
        assert_eq!(request("--agent pi"), only(None, false, false));
        assert_eq!(request("--here -a"), only(Some(App), false, true));
        assert_eq!(request("--from-block 3 --by-setting"), only(None, false, true));
        // A word is a command only first, and not as an option's value.
        assert_eq!(request("main update"), only(None, false, false));
        assert_eq!(request("--walkthrough-file mr"), only(None, false, false));
        // Nothing after `--` is an option.
        assert_eq!(request("-- -t --plan"), only(None, false, false));
    }

    #[test]
    fn hands_the_app_its_arguments_without_the_interface_options() {
        assert_eq!(
            app_args(&args("-a --plan p.md --app -wa -- -a")),
            args("--plan p.md -w -- -a")[1..]
        );
    }

    #[test]
    fn chooses_the_interface() {
        let request = |words| request(&args(words));
        let choose = |words, saved, app, ask| choose(&request(words), saved, app, ask);
        let open = |interface| Ok::<_, String>(Choice::Open(interface));
        let error = |result: Result<Choice>| result.map_err(|error| error.to_string());

        // Unset, it asks when the app is there to pick and someone is there to answer.
        assert_eq!(error(choose("", None, true, true)), Ok(Choice::Ask));
        assert_eq!(error(choose("", None, true, false)), open(App));
        assert_eq!(error(choose("", None, false, true)), open(Terminal));
        // The saved interface, unless the app it names is gone.
        assert_eq!(error(choose("", Some(Terminal), true, true)), open(Terminal));
        assert_eq!(error(choose("", Some(App), true, true)), open(App));
        assert_eq!(error(choose("", Some(App), false, true)), open(Terminal));
        // -t and -a pick for this run without asking.
        assert_eq!(error(choose("-t", None, true, true)), open(Terminal));
        assert_eq!(error(choose("-a", Some(Terminal), true, true)), open(App));
        // What only one of them has opens there.
        assert_eq!(error(choose("--plan p.md", Some(Terminal), true, true)), open(App));
        assert_eq!(error(choose("--here", Some(App), true, true)), open(Terminal));
        assert_eq!(error(choose("--here", None, true, true)), open(Terminal));

        let fails = |result: Result<Choice>, expected: &str| {
            let error = result.unwrap_err().to_string();
            assert!(error.contains(expected), "{error}");
        };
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

        // A new file has the app still pick its agent, as it does for a file it writes.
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

        // A file it can't read stays as it is.
        std::fs::write(&path, "{ \"settings\": ").unwrap();
        assert_eq!(saved(&path), None);
        assert!(save(&path, App).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ \"settings\": ");
        // So does a value the front door doesn't know, which leaves it unset.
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
        // An empty variable means there is no app, even beside this binary.
        assert_eq!(find_app(Some("".into()), Some(exe)), None);
        assert_eq!(find_app(None, None), None);
    }

    #[test]
    fn knows_each_option_of_the_apps_and_the_terminals() {
        use clap::CommandFactory;
        // The app's options, from its command line, to keep these lists in step with it.
        let app: Vec<&str> = include_str!("../../../bin/arguments.js")
            .split("export const flagDefinitions")
            .nth(1)
            .unwrap()
            .split("];")
            .next()
            .unwrap()
            .split("name: '")
            .skip(1)
            .map(|rest| rest.split('\'').next().unwrap())
            .collect();
        let terminal: Vec<String> = crate::cli::Cli::command()
            .get_arguments()
            .filter_map(|argument| argument.get_long().map(str::to_owned))
            .chain(["help".to_owned()])
            .collect();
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
