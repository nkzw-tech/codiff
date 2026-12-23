//! Runs the configured review agent headless to answer one prompt with JSON, with tools
//! off, or Codex in a read-only sandbox, so the answer comes from the prompt.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use codiff_core::process;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, clap::ValueEnum)]
pub enum Agent {
    Codex,
    Claude,
    Opencode,
    Pi,
    Agy,
}

impl Agent {
    pub const PREFERRED: [Agent; 5] =
        [Agent::Codex, Agent::Claude, Agent::Opencode, Agent::Pi, Agent::Agy];

    /// The first agent installed, or Codex when none is, so an error names its missing
    /// program.
    pub fn any_available(available: impl Fn(Agent) -> bool) -> bool {
        Agent::PREFERRED.into_iter().any(available)
    }

    pub fn first_available(available: impl Fn(Agent) -> bool) -> Agent {
        Agent::PREFERRED.into_iter().find(|&agent| available(agent)).unwrap_or(Agent::Codex)
    }

    /// How prompts and messages name the agent.
    pub fn label(self) -> &'static str {
        match self {
            Agent::Codex => "Codex",
            Agent::Claude => "Claude Code",
            Agent::Pi => "Pi",
            Agent::Opencode => "OpenCode",
            Agent::Agy => "Antigravity",
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Agent::Codex => "codex",
            Agent::Claude => "claude",
            Agent::Pi => "pi",
            Agent::Opencode => "opencode",
            Agent::Agy => "agy",
        }
    }

    /// The least time a walkthrough gets, since Claude and Codex can be slow to start
    /// and Pi slower still.
    pub fn minimum_timeout(self) -> Duration {
        match self {
            Agent::Codex | Agent::Claude => Duration::from_secs(90),
            Agent::Opencode => Duration::from_secs(300),
            Agent::Agy => Duration::from_secs(120),
            Agent::Pi => Duration::from_secs(180),
        }
    }
}

/// Which agent runs, and how.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settings {
    pub agent: Agent,
    /// `None` leaves the choice to the agent's CLI.
    pub model: Option<String>,
    /// The reasoning effort to pass to Codex or Antigravity.
    pub effort: Option<String>,
    pub session: Option<String>,
    pub context: Option<PathBuf>,
    pub agy_data_dir: Option<PathBuf>,
    pub agy_executable: Option<PathBuf>,
}

impl Settings {
    /// How the status bar names the agent, with its model.
    pub fn label(&self) -> String {
        match &self.model {
            Some(model) => format!("{} {model}", self.agent.name()),
            None => self.agent.name().to_owned(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Progress {
    Waiting,
    Thinking,
    Writing,
}

pub struct Answer {
    pub text: String,
    pub used_fallback: bool,
}

/// Runs the agent in `root` until it answers or `timeout` passes, and returns the
/// answer's JSON text.
pub async fn run(
    settings: &Settings,
    root: &Path,
    prompt: &str,
    schema: &Value,
    timeout: Duration,
    progress: impl FnMut(Progress) + Send,
) -> Result<Answer> {
    run_with_policy(settings, root, prompt, schema, timeout, progress, false).await
}

/// PRs may originate outside the user's organization. Keep the CLI's existing
/// provider and policy configuration and turn off interactive capabilities.
pub(crate) const INBOX_CODEX_ARGS: &[&str] = &[
    "-c",
    "features.shell_tool=false",
    "-c",
    "features.apps=false",
    "-c",
    "features.multi_agent=false",
    "-c",
    "web_search=\"disabled\"",
    "-c",
    "mcp_servers={}",
];

pub(crate) async fn inbox_answer(
    settings: &Settings,
    root: &Path,
    prompt: &str,
    schema: &Value,
) -> Result<Answer> {
    run_with_policy(settings, root, prompt, schema, Duration::from_secs(300), |_| {}, true).await
}

async fn run_with_policy(
    settings: &Settings,
    root: &Path,
    prompt: &str,
    schema: &Value,
    timeout: Duration,
    mut progress: impl FnMut(Progress) + Send,
    inbox: bool,
) -> Result<Answer> {
    let label = settings.agent.label();
    let bridge = matches!(settings.agent, Agent::Opencode | Agent::Agy)
        || settings.session.is_some()
        || settings.context.is_some();
    let mut command =
        if bridge { desktop_command()? } else { Command::new(program(settings.agent)) };
    // Codex reads the schema from a file and writes its answer to one.
    let scratch = tempfile::tempdir()?;
    let answer_path = scratch.path().join("answer.json");
    let input = if bridge {
        serde_json::json!({
            "agent": settings.agent.name(), "model": settings.model, "effort": settings.effort,
            "session": settings.session, "context": settings.context, "agyDataDir": settings.agy_data_dir,
            "agyExecutable": settings.agy_executable, "timeoutMs": timeout.as_millis() as u64,
            "prompt": prompt, "schema": schema,
        }).to_string()
    } else {
        match settings.agent {
            Agent::Opencode | Agent::Agy => unreachable!("desktop adapter"),
            Agent::Codex => {
                let schema_path = scratch.path().join("schema.json");
                std::fs::write(&schema_path, schema.to_string())?;
                command.arg("exec");
                if let Some(model) = &settings.model {
                    command.args(["-m", model]);
                }
                if let Some(effort) = &settings.effort {
                    command.args(["-c", &format!("model_reasoning_effort={effort:?}")]);
                }
                command.arg("--cd").arg(root);
                command.args(["--sandbox", "read-only", "--ephemeral"]);
                if inbox {
                    command.args(INBOX_CODEX_ARGS);
                } else {
                    command.arg("--ignore-rules");
                }
                command.args(["--color", "never", "--json", "--output-schema"]);
                command.arg(&schema_path).arg("--output-last-message");
                command.arg(&answer_path).arg("-");
                prompt.to_owned()
            }
            Agent::Claude => {
                command.args(["-p", "--output-format", "stream-json", "--verbose"]);
                command.args(["--include-partial-messages", "--json-schema", &schema.to_string()]);
                command.args(["--permission-mode", "dontAsk", "--no-session-persistence"]);
                command.args(["--tools", ""]);
                if let Some(model) = &settings.model {
                    command.args(["--model", model]);
                }
                prompt.to_owned()
            }
            Agent::Pi => {
                command.args(["--print", "--no-session", "--no-skills", "--no-prompt-templates"]);
                command.args(["--no-context-files", "--no-tools"]);
                if let Some(model) = &settings.model {
                    command.args(["--model", model]);
                }
                // Pi has no structured output, so the prompt asks for the schema instead.
                format!(
                    "{prompt}\n\nYour final reply must be a single JSON object. Do not include any prose outside the JSON. Follow this JSON Schema exactly:\n{schema}"
                )
            }
        }
    };
    command.current_dir(root).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = process::spawn(command).map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound if bridge => anyhow!("The desktop agent adapter needs the Codiff app runtime or Node.js on PATH."),
            std::io::ErrorKind::NotFound => anyhow!(
                "{label} CLI was not found. Install it and check that `{} --version` works, or set {} to its path.",
                settings.agent.name(),
                path_variable(settings.agent)
            ),
            _ => anyhow!("could not start {label}: {error}"),
    })?;
    let stdin = child.stdin.take();
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    // A large prompt fills the pipe before the agent reads it, so it is written alongside.
    let write = async {
        if let Some(mut stdin) = stdin {
            let _ = stdin.write_all(input.as_bytes()).await;
        }
    };
    let errors = async {
        let mut text = String::new();
        if let Some(mut stderr) = stderr {
            let _ = stderr.read_to_string(&mut text).await;
        }
        text
    };
    let mut used_fallback = false;
    let lines = async {
        let (mut claude, mut codex) = (ClaudeStream::default(), CodexStream::default());
        let mut output = String::new();
        let mut last = Progress::Waiting;
        let Some(stdout) = stdout else {
            return (output, claude, codex);
        };
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let now = if bridge {
                let Ok(event) = serde_json::from_str::<Value>(&line) else { continue };
                if let Some(answer) = event["answer"].as_str() {
                    used_fallback = event["usedFallback"].as_bool().unwrap_or(false);
                    output = answer.to_owned();
                    continue;
                }
                match event["progress"].as_str() {
                    Some("agent-generation") => Some(Progress::Thinking),
                    Some("response-received") => Some(Progress::Writing),
                    _ => None,
                }
            } else {
                match settings.agent {
                    Agent::Codex => codex.push(&line),
                    Agent::Claude => claude.push(&line),
                    Agent::Pi | Agent::Opencode | Agent::Agy => None,
                }
            };
            if let Some(now) = now
                && now != last
            {
                last = now;
                progress(now);
            }
            if !bridge {
                output.push_str(&line);
                output.push('\n');
            }
        }
        (output, claude, codex)
    };
    let wait = child.wait();
    let ran =
        tokio::time::timeout(timeout, async { tokio::join!(wait, write, lines, errors) }).await;
    let Ok((status, (), (output, claude, codex), stderr)) = ran else {
        bail!("{label} timed out after {} seconds.", timeout.as_secs());
    };
    let status = status.with_context(|| format!("could not wait for {label}"))?;
    if !status.success() {
        let detail = one_line(if stderr.trim().is_empty() { &output } else { &stderr });
        bail!("{label} exited with {status}: {detail}");
    }
    if bridge {
        anyhow::ensure!(!output.trim().is_empty(), "{label} finished without an answer.");
        return Ok(Answer { text: output, used_fallback });
    }
    let text = match settings.agent {
        Agent::Opencode | Agent::Agy => unreachable!("desktop adapter"),
        Agent::Codex => match std::fs::read_to_string(&answer_path) {
            Ok(answer) if !answer.trim().is_empty() => Ok(answer),
            _ => codex.answer(),
        },
        Agent::Claude => claude.answer(),
        Agent::Pi => pi_answer(&output),
    }?;
    Ok(Answer { text, used_fallback: false })
}

/// Use the runtime shipped with the app, or Node in a source checkout.
fn desktop_command() -> Result<Command> {
    let executable = std::env::current_exe()?;
    let bin = executable.parent().context("Missing executable directory")?;
    let packaged = bin.join("../electron/terminal-agent.cjs");
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../electron/terminal-agent.cjs");
    let script = if packaged.is_file() { packaged } else { source };
    anyhow::ensure!(
        script.is_file(),
        "The desktop agent adapter is missing. Use codiff --tui from the app or source checkout."
    );
    let runtime = [
        bin.join("../../../MacOS/Codiff"),
        bin.join(format!("../../../codiff{}", std::env::consts::EXE_SUFFIX)),
    ]
    .into_iter()
    .find(|path| path.is_file());
    let mut command = if let Some(runtime) = runtime {
        let mut command = Command::new(runtime);
        command.env("ELECTRON_RUN_AS_NODE", "1");
        command
    } else {
        Command::new("node")
    };
    command.arg(script);
    Ok(command)
}

/// Pi's own directory: `PI_CODING_AGENT_DIR`, or `~/.pi/agent`.
fn pi_directory() -> Option<PathBuf> {
    let set = std::env::var_os("PI_CODING_AGENT_DIR").filter(|directory| !directory.is_empty());
    set.map(PathBuf::from).or_else(|| std::env::home_dir().map(|home| home.join(".pi/agent")))
}

pub fn available(agent: Agent) -> bool {
    locate(agent).is_some()
}

fn program(agent: Agent) -> PathBuf {
    locate(agent).unwrap_or_else(|| PathBuf::from(agent.name()))
}

pub(crate) fn locate(agent: Agent) -> Option<PathBuf> {
    if let Some(path) = std::env::var_os(path_variable(agent)).filter(|path| !path.is_empty()) {
        return Some(PathBuf::from(path));
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            #[cfg(windows)]
            let extensions = [".exe", ".cmd", ".bat"];
            #[cfg(unix)]
            let extensions = [""];
            for extension in extensions {
                let executable = dir.join(format!("{}{extension}", agent.name()));
                if executable.is_file() {
                    return Some(executable);
                }
            }
        }
    }
    match agent {
        Agent::Codex => bundled_codex(),
        Agent::Claude => None,
        Agent::Opencode | Agent::Agy => {
            let home = std::env::home_dir()?;
            let candidates: &[&str] = if agent == Agent::Opencode {
                &[".opencode/bin/opencode", "/opt/homebrew/bin/opencode", "/usr/local/bin/opencode"]
            } else {
                &[
                    ".local/bin/agy",
                    "/opt/homebrew/bin/agy",
                    "/usr/local/bin/agy",
                    ".gemini/antigravity/bin/agy",
                    ".gemini/antigravity-cli/bin/agy",
                ]
            };
            candidates.iter().map(|path| home.join(path)).find(|path| path.is_file())
        }
        // Pi's installer keeps its launcher in its own directory, which the PATH of a
        // login shell, such as a pane Rex opens, may lack.
        Agent::Pi => {
            let pi = pi_directory()?.join("bin/pi");
            pi.is_file().then_some(pi)
        }
    }
}

fn bundled_codex() -> Option<PathBuf> {
    let home = std::env::home_dir().unwrap_or_default();
    let bundled = [
        "Codex.app/Contents/Resources/codex",
        "ChatGPT.app/Contents/Resources/codex",
        "ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    ];
    bundled.iter().find_map(|inside| {
        [Path::new("/Applications"), &home.join("Applications")]
            .iter()
            .map(|applications| applications.join(inside))
            .find(|path| path.is_file())
    })
}

fn path_variable(agent: Agent) -> &'static str {
    match agent {
        Agent::Codex => "CODIFF_CODEX_PATH",
        Agent::Claude => "CODIFF_CLAUDE_PATH",
        Agent::Pi => "CODIFF_PI_PATH",
        Agent::Opencode => "CODIFF_OPENCODE_PATH",
        Agent::Agy => "CODIFF_AGY_PATH",
    }
}

/// Reads Claude Code's `stream-json` events: what the model is doing, and the result.
#[derive(Default)]
struct ClaudeStream {
    result: Option<Value>,
}

impl ClaudeStream {
    /// Takes one line, and returns what the model is doing when the line tells.
    fn push(&mut self, line: &str) -> Option<Progress> {
        let event: Value = serde_json::from_str(line.trim()).ok()?;
        match event["type"].as_str()? {
            "result" => {
                self.result = Some(event);
                None
            }
            "stream_event" => {
                let event = &event["event"];
                let kind = match event["type"].as_str()? {
                    "content_block_start" => event["content_block"]["type"].as_str()?,
                    "content_block_delta" => event["delta"]["type"].as_str()?,
                    _ => return None,
                };
                match kind {
                    "thinking" | "thinking_delta" => Some(Progress::Thinking),
                    "text" | "tool_use" | "text_delta" | "input_json_delta" => {
                        Some(Progress::Writing)
                    }
                    _ => None,
                }
            }
            _ => None,
        }
    }

    fn answer(self) -> Result<String> {
        let result = self.result.context("Claude Code finished without a result.")?;
        let text = result["result"].as_str().unwrap_or_default();
        if result["is_error"] == Value::Bool(true) {
            let logged_out = regex::Regex::new(
                r"(?i)\b(?:not logged in|please run /login|run /login|invalid api key|authentication_error|oauth)\b",
            )
            .unwrap();
            if logged_out.is_match(text) {
                bail!(
                    "Claude Code is not logged in. Run `claude` and complete `/login`, then try again."
                );
            }
            bail!("Claude Code reported an error: {}", one_line(text));
        }
        match &result["structured_output"] {
            output @ Value::Object(_) => Ok(output.to_string()),
            _ => Ok(text.to_owned()),
        }
    }
}

/// Reads `codex exec --json` events: what the model is doing, and its last message.
#[derive(Default)]
struct CodexStream {
    message: Option<String>,
}

impl CodexStream {
    /// Takes one line, and returns what the model is doing when the line tells.
    fn push(&mut self, line: &str) -> Option<Progress> {
        let event: Value = serde_json::from_str(line.trim()).ok()?;
        let item = event["item"]["type"].as_str().unwrap_or_default();
        match (event["type"].as_str()?, item) {
            ("thread.started", _) => Some(Progress::Thinking),
            ("item.started" | "item.completed", "agent_message") => {
                if let Some(text) = event["item"]["text"].as_str()
                    && !text.trim().is_empty()
                {
                    self.message = Some(text.to_owned());
                }
                Some(Progress::Writing)
            }
            ("item.started", _) | ("item.completed", "reasoning") => Some(Progress::Thinking),
            _ => None,
        }
    }

    /// The last message, for when Codex wrote no answer file.
    fn answer(self) -> Result<String> {
        self.message.context("Codex finished without an answer.")
    }
}

/// The JSON in Pi's plain-text answer: the whole text, a fenced block, or the first
/// balanced object.
fn pi_answer(output: &str) -> Result<String> {
    let text = output.trim();
    if serde_json::from_str::<Value>(text).is_ok() {
        return Ok(text.to_owned());
    }
    let fence = regex::Regex::new(r"(?s)```(?:json)?\s*(.*?)```").unwrap();
    if let Some(block) = fence.captures(text).map(|captures| captures[1].trim().to_owned())
        && serde_json::from_str::<Value>(&block).is_ok()
    {
        return Ok(block);
    }
    if let Some(object) = first_object(text) {
        return Ok(object.to_owned());
    }
    bail!("Pi did not answer with JSON.")
}

/// The first balanced `{...}` in `text` that parses as JSON.
fn first_object(text: &str) -> Option<&str> {
    for (start, _) in text.match_indices('{') {
        let (mut depth, mut in_string, mut escaped) = (0usize, false, false);
        for (offset, character) in text[start..].char_indices() {
            if in_string {
                match character {
                    _ if escaped => escaped = false,
                    '\\' => escaped = true,
                    '"' => in_string = false,
                    _ => {}
                }
                continue;
            }
            match character {
                '"' => in_string = true,
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        let candidate = &text[start..=start + offset];
                        if serde_json::from_str::<Value>(candidate).is_ok() {
                            return Some(candidate);
                        }
                        break;
                    }
                }
                _ => {}
            }
        }
    }
    None
}

/// `text` on one line, cut to 300 characters for a status line.
fn one_line(text: &str) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match line.char_indices().nth(300) {
        Some((end, _)) => format!("{}…", &line[..end]),
        None => line,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn follows_codex_events() {
        let mut stream = CodexStream::default();
        assert_eq!(
            stream.push(r#"{"type":"thread.started","thread_id":"t"}"#),
            Some(Progress::Thinking)
        );
        assert_eq!(
            stream.push(r#"{"type":"item.completed","item":{"type":"reasoning","text":"Hm"}}"#),
            Some(Progress::Thinking)
        );
        assert_eq!(
            stream.push(r#"{"type":"item.completed","item":{"type":"agent_message","text":"{\"title\":\"T\"}"}}"#),
            Some(Progress::Writing)
        );
        assert_eq!(stream.push(r#"{"type":"turn.completed","usage":{}}"#), None);
        assert_eq!(stream.answer().unwrap(), r#"{"title":"T"}"#);
        assert!(CodexStream::default().answer().is_err());
    }

    #[test]
    fn follows_claude_stream_events() {
        let mut stream = ClaudeStream::default();
        let start = |kind: &str| {
            format!(
                r#"{{"type":"stream_event","event":{{"type":"content_block_start","content_block":{{"type":"{kind}"}}}}}}"#
            )
        };
        assert_eq!(stream.push(&start("thinking")), Some(Progress::Thinking));
        assert_eq!(stream.push(&start("text")), Some(Progress::Writing));
        assert_eq!(stream.push("not json"), None);
        assert_eq!(
            stream.push(r#"{"type":"result","is_error":false,"result":"","structured_output":{"title":"T"}}"#),
            None
        );
        assert_eq!(stream.answer().unwrap(), r#"{"title":"T"}"#);

        let mut stream = ClaudeStream::default();
        stream.push(
            r#"{"type":"result","is_error":true,"result":"Not logged in · Please run /login"}"#,
        );
        assert!(stream.answer().unwrap_err().to_string().contains("not logged in"));
        assert!(ClaudeStream::default().answer().is_err());
    }

    #[test]
    fn finds_json_in_pi_answers() {
        assert_eq!(pi_answer(" {\"a\":1} \n").unwrap(), "{\"a\":1}");
        assert_eq!(
            pi_answer("Here it is:\n```json\n{\"a\":\"}\"}\n```\n").unwrap(),
            "{\"a\":\"}\"}"
        );
        assert_eq!(
            pi_answer("Sure {not json} then {\"a\":{\"b\":\"\\\"}\"}} done").unwrap(),
            "{\"a\":{\"b\":\"\\\"}\"}}"
        );
        assert!(pi_answer("no json here").is_err());
    }
}
