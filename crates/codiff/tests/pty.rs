//! End-to-end tests that run the codiff binary in a pseudo-terminal and read its screen
//! through a terminal emulator.

// These fixtures launch Unix shell scripts and inspect process groups.
#![cfg(unix)]

#[path = "../../codiff-core/tests/support/mod.rs"]
mod support;

use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use portable_pty::{Child, CommandBuilder, ExitStatus, MasterPty, PtySize, native_pty_system};
use support::{Repo, lines, replace_line};
use tempfile::TempDir;

const ROWS: u16 = 24;
const COLS: u16 = 100;
const TIMEOUT: Duration = Duration::from_secs(10);

/// The device attributes query, which codiff sends while asking for the terminal colors.
/// Answering it at once tells codiff that colors can't be queried, so it doesn't wait.
const DEVICE_ATTRIBUTES_QUERY: &[u8] = b"\x1b[c";

/// codiff ends every frame with this synchronized-update marker, so a screen read right
/// after it is a whole frame rather than one cut off between two reads.
const FRAME_END: &[u8] = b"\x1b[?2026l";

struct Session {
    screen: Arc<Mutex<vt100::Parser>>,
    /// The screen as of the last complete frame.
    frame: Arc<Mutex<Option<String>>>,
    output: Arc<Mutex<Vec<u8>>>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    child: Box<dyn Child + Send + Sync>,
    _master: Box<dyn MasterPty + Send>,
    _config_home: TempDir,
    /// Codiff's config directory, with the settings, viewed marks, and walkthroughs.
    codiff_home: std::path::PathBuf,
    /// A config directory of its own, when the test shares none.
    _own_home: Option<TempDir>,
}

impl Session {
    /// Starts codiff in `repo` with its own config, state, and cache homes, so the user's
    /// config can't leak in and viewed marks and walkthroughs can't leak out.
    fn start(repo: &Repo, args: &[&str], config: Option<&str>) -> Self {
        Self::start_env(repo, args, config, &[])
    }

    /// Starts codiff with Codiff's config directory of its own.
    fn start_env(repo: &Repo, args: &[&str], config: Option<&str>, env: &[(&str, &str)]) -> Self {
        let home = TempDir::new().unwrap();
        let mut session = Self::start_with(repo, args, config, &home, env);
        session._own_home = Some(home);
        session
    }

    fn start_with(
        repo: &Repo,
        args: &[&str],
        config: Option<&str>,
        codiff_home: &TempDir,
        env: &[(&str, &str)],
    ) -> Self {
        let program = std::path::Path::new(env!("CARGO_BIN_EXE_codiff"));
        Self::start_program(program, repo, args, config, codiff_home, env)
    }

    /// Starts `program` rather than this build of codiff, such as a copy that isn't a
    /// build.
    fn start_program(
        program: &std::path::Path,
        repo: &Repo,
        args: &[&str],
        config: Option<&str>,
        codiff_home: &TempDir,
        env: &[(&str, &str)],
    ) -> Self {
        let config_home = TempDir::new().unwrap();
        // A test that stands in for Claude Code has it write, unless it picks an agent.
        let claude = env.iter().any(|(name, _)| *name == "CODIFF_CLAUDE_PATH");
        let config = match (config, claude) {
            (config, true) => {
                let mut settings: serde_json::Value =
                    serde_json::from_str(config.unwrap_or("{}")).unwrap();
                let shared = settings
                    .as_object_mut()
                    .unwrap()
                    .entry("settings")
                    .or_insert_with(|| serde_json::json!({}));
                shared.as_object_mut().unwrap().entry("agentBackend").or_insert("claude".into());
                Some(settings.to_string())
            }
            (config, false) => config.map(str::to_owned),
        };
        if let Some(config) = config {
            std::fs::write(codiff_home.path().join("codiff.jsonc"), config).unwrap();
        }
        let size = PtySize { rows: ROWS, cols: COLS, pixel_width: 0, pixel_height: 0 };
        let pair = native_pty_system().openpty(size).unwrap();
        let mut command = CommandBuilder::new(program);
        command.args(args);
        command.cwd(repo.path());
        command.env("TERM", "xterm-256color");
        command.env("XDG_CONFIG_HOME", config_home.path());
        // Codiff's settings, the viewed marks, and the walkthroughs, shared when a test
        // shares the directory.
        command.env("CODIFF_CONFIG_DIR", codiff_home.path());
        // Rex's configuration is under the config home too, so no test can change the
        // real one that REX_CONFIG names.
        command.env_remove("REX_CONFIG");
        command.env_remove("VISUAL");
        command.env_remove("CODIFF_PI_PATH");
        // Comments go to an agent in Rex only in the tests that stand in for Rex.
        command.env_remove("REX_BLOCK");
        command.env("HOME", config_home.path().join("home"));
        for (variable, agent) in [
            ("PI_CODING_AGENT_DIR", "pi"),
            ("CLAUDE_CONFIG_DIR", "claude"),
            ("CODEX_HOME", "codex"),
        ] {
            command.env(variable, config_home.path().join("agents").join(agent));
        }
        for (name, value) in env {
            command.env(name, value);
        }
        // On Linux a copy just written can't run while another test's fork still holds it
        // open for writing, so it is tried again for a moment.
        let mut tries = 0;
        let child = loop {
            match pair.slave.spawn_command(command.clone()) {
                Err(error) if tries < 100 && format!("{error:#}").contains("Text file busy") => {
                    tries += 1;
                    std::thread::sleep(Duration::from_millis(20));
                }
                spawned => break spawned.unwrap(),
            }
        };
        drop(pair.slave);

        let screen = Arc::new(Mutex::new(vt100::Parser::new(
            ROWS.try_into().unwrap(),
            COLS.try_into().unwrap(),
            0,
        )));
        let frame = Arc::new(Mutex::new(None));
        let output = Arc::new(Mutex::new(Vec::new()));
        let writer = Arc::new(Mutex::new(pair.master.take_writer().unwrap()));
        let mut reader = pair.master.try_clone_reader().unwrap();
        let (thread_screen, thread_frame, thread_output, thread_writer) =
            (screen.clone(), frame.clone(), output.clone(), writer.clone());
        std::thread::spawn(move || {
            let mut buffer = [0; 4096];
            let mut answered = 0;
            // The end of the previous read, in case a frame marker spans two reads.
            let mut tail: Vec<u8> = Vec::new();
            while let Ok(read) = reader.read(&mut buffer) {
                if read == 0 {
                    break;
                }
                let chunk = &buffer[..read];
                let joined = [tail.as_slice(), chunk].concat();
                let mut processed = 0;
                for end in (FRAME_END.len()..=joined.len())
                    .filter(|&end| &joined[end - FRAME_END.len()..end] == FRAME_END)
                {
                    let cut = end - tail.len();
                    let mut parser = thread_screen.lock().unwrap();
                    parser.process(&chunk[processed..cut]);
                    *thread_frame.lock().unwrap() = Some(parser.screen().contents());
                    processed = cut;
                }
                thread_screen.lock().unwrap().process(&chunk[processed..]);
                tail = joined[joined.len().saturating_sub(FRAME_END.len() - 1)..].to_vec();
                let mut output = thread_output.lock().unwrap();
                output.extend_from_slice(&buffer[..read]);
                let queries = output
                    .windows(DEVICE_ATTRIBUTES_QUERY.len())
                    .filter(|window| *window == DEVICE_ATTRIBUTES_QUERY)
                    .count();
                for _ in answered..queries {
                    let _ = thread_writer.lock().unwrap().write_all(b"\x1b[?62c");
                }
                answered = queries;
            }
        });
        Self {
            screen,
            frame,
            output,
            writer,
            child,
            _master: pair.master,
            _config_home: config_home,
            codiff_home: codiff_home.path().to_owned(),
            _own_home: None,
        }
    }

    fn contents(&self) -> String {
        self.screen.lock().unwrap().screen().contents()
    }

    /// Waits until a complete frame satisfies `check`, and returns that frame.
    fn wait_until(&self, what: &str, check: impl Fn(&str) -> bool) -> String {
        let started = Instant::now();
        loop {
            let frame = self.frame.lock().unwrap().clone();
            if let Some(frame) = frame.filter(|frame| check(frame)) {
                return frame;
            }
            assert!(started.elapsed() < TIMEOUT, "no frame showed {what}:\n{}", self.contents());
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn config_file(&self) -> std::path::PathBuf {
        self.codiff_home.join("codiff.jsonc")
    }

    fn wait_for(&self, text: &str) -> String {
        self.wait_until(&format!("{text:?}"), |frame| frame.contains(text))
    }

    /// Waits for a card with who wrote it on one line and its text on the next.
    fn wait_for_card(&self, author: &str, body: &str) -> String {
        let (author, body) = (format!("┃ {author}"), format!("┃ {body}"));
        self.wait_until(&format!("{author:?} over {body:?}"), |frame| {
            let lines: Vec<&str> = frame.lines().collect();
            lines
                .windows(2)
                .any(|pair| pair[0].trim_end().ends_with(&author) && pair[1].contains(&body))
        })
    }

    fn wait_for_draft(&self, body: &str) -> String {
        self.wait_for_card("Git user · draft", body)
    }

    /// Waits for `text` anywhere on the screen, for output printed outside the TUI.
    fn wait_for_output(&self, text: &str) {
        let started = Instant::now();
        while !self.contents().contains(text) {
            assert!(
                started.elapsed() < TIMEOUT,
                "the screen never showed {text:?}:\n{}",
                self.contents()
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn send(&self, bytes: &[u8]) {
        let mut writer = self.writer.lock().unwrap();
        writer.write_all(bytes).unwrap();
        writer.flush().unwrap();
    }

    fn wait_exit(&mut self) -> ExitStatus {
        let started = Instant::now();
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                return status;
            }
            assert!(started.elapsed() < TIMEOUT, "codiff did not exit:\n{}", self.contents());
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Waits until the terminal has read everything codiff wrote before exiting.
    fn output_after_exit(&self) -> Vec<u8> {
        std::thread::sleep(Duration::from_millis(200));
        self.output.lock().unwrap().clone()
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

/// `src/app.rs` has three hunks, taller than the screen, and `README.md` is new.
fn review() -> Repo {
    let repo = Repo::new();
    repo.write("src/app.rs", lines(200));
    repo.commit_all("base");
    let changed = replace_line(&replace_line(&lines(200), 3, "fn top() {}"), 100, "fn middle() {}");
    repo.write("src/app.rs", replace_line(&changed, 197, "fn bottom() {}"));
    repo.write("README.md", "# demo\n");
    repo
}

/// The screen without its top bar, which shows the temporary repository path.
fn below_top_bar(contents: &str) -> String {
    contents.lines().skip(1).map(str::trim_end).collect::<Vec<_>>().join("\n")
}

#[test]
fn shows_the_review_and_restores_the_terminal_on_quit() {
    let repo = review();
    let mut session = Session::start(&repo, &[], None);
    let screen = session.wait_for("fn top() {}");
    assert!(screen.lines().next().unwrap().contains("Local changes"));
    insta::assert_snapshot!(below_top_bar(&screen));

    session.send(b"q");
    assert!(session.wait_exit().success());
    let output = session.output_after_exit();
    let has = |sequence: &[u8]| output.windows(sequence.len()).any(|window| window == sequence);
    assert!(has(b"\x1b[?1049l"), "the alternate screen is left");
    assert!(has(b"\x1b[?1000l"), "mouse reporting is turned off");
}

#[test]
fn keys_and_the_mouse_move_through_the_review() {
    let repo = review();
    let session = Session::start(&repo, &[], None);
    let first = session.wait_for("fn top() {}");
    assert!(!first.contains("# demo"), "README.md starts below the screen");

    session.send(b"G");
    session.wait_until("the bottom", |frame| {
        frame.contains("# demo") && !frame.contains("fn top() {}")
    });
    session.send(b"g");
    let top = session.wait_until("the top again", |frame| {
        frame.contains("fn top() {}") && !frame.contains("# demo")
    });

    // SGR mouse reports: wheel down three times over the diff.
    session.send(b"\x1b[<65;60;10M\x1b[<65;60;10M\x1b[<65;60;10M");
    session.wait_until("a scrolled diff", |frame| frame != top && !frame.contains("fn top() {}"));

    session.send(b"\t");
    session.wait_for(" select ");
}

#[test]
fn help_opens_and_ctrl_c_quits_from_it() {
    let repo = review();
    let mut session = Session::start(&repo, &[], None);
    session.wait_for("fn top() {}");
    session.send(b"?");
    session.wait_for(" Keys ");
    session.send(b"\x03");
    assert!(session.wait_exit().success());
}

#[test]
fn an_invalid_config_stops_with_a_message() {
    let repo = review();
    let mut session =
        Session::start(&repo, &[], Some(r#"{"terminal": {"keys": {"scroll_down": "j"}}}"#));
    assert!(!session.wait_exit().success());
    session.wait_for_output("keys.scroll_down: unknown action");
}

#[test]
fn a_key_that_clashes_is_left_off_and_said_so() {
    let repo = review();
    let config = r#"{"terminal": {"keys": {"next_file": "x", "quit": ["x", "Q"]}}}"#;
    let mut session = Session::start(&repo, &[], Some(config));
    session.wait_for("Keys left off: terminal.keys.quit \"x\", which terminal.keys.next_file has");
    session.send(b"Q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_clean_repository_opens_history_with_the_latest_commit_selected() {
    let repo = Repo::new();
    repo.write("a.txt", "a\n");
    repo.commit_all("base");
    repo.write("a.txt", "latest contents\n");
    repo.commit_all("latest commit");
    let mut session = Session::start(&repo, &[], None);
    let frame = session.wait_for("latest commit");
    assert!(frame.contains("Repository history"));
    session.send(b"\r");
    session.wait_for("+latest contents");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn an_unborn_repository_opens_empty_history_and_an_empty_commit_opens_its_diff() {
    let repo = Repo::new();
    let mut session = Session::start(&repo, &[], None);
    session.wait_for("No commits yet.");
    session.send(b"\x1b");
    session.wait_for("No changes to review.");
    session.send(b"q");
    assert!(session.wait_exit().success());

    repo.git(&["commit", "--allow-empty", "-m", "empty commit"]);
    let mut session = Session::start(&repo, &["--commit", "HEAD"], None);
    let frame = session.wait_for("No changes to review.");
    assert!(frame.contains("Commit HEAD"));
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_walkthrough_file_opens_the_walkthrough_view() {
    let repo = review();
    // Outside the repository so the file isn't itself a change.
    let outside = TempDir::new().unwrap();
    let file = outside.path().join("walkthrough.json");
    let walkthrough = r#"{
        "title": "Tidy app", "focus": "Check the renamed functions.",
        "chapters": [
            { "id": "edges", "title": "Edges", "stops": [
                { "id": "top", "title": "Name the top", "prose": "Adds `top`.", "hunkIds": ["src/app.rs:unstaged:h1"] },
                { "id": "bottom", "title": "Name the bottom", "prose": "Adds `bottom`.", "hunkIds": ["src/app.rs:unstaged:h3"] }
            ] }
        ]
    }"#;
    std::fs::write(&file, walkthrough).unwrap();

    let mut session =
        Session::start(&repo, &["-w", "--walkthrough-file", file.to_str().unwrap()], None);
    let first = session.wait_for("Next: Name the bottom");
    assert!(first.contains("EDGES") && first.contains("1  Name the top"));

    session.send(b"n");
    session.wait_for("Next: Support");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn viewed_marks_survive_a_restart() {
    let repo = review();
    let codiff_home = TempDir::new().unwrap();
    let mut session = Session::start_with(&repo, &[], None, &codiff_home, &[]);
    session.wait_for("▾ src/app.rs");
    session.send(b"v");
    session.wait_for("▸ src/app.rs");
    session.send(b"q");
    assert!(session.wait_exit().success());

    let mut session = Session::start_with(&repo, &[], None, &codiff_home, &[]);
    session.wait_for("▸ src/app.rs");
    session.send(b"q");
    assert!(session.wait_exit().success());
    assert!(codiff_home.path().join("terminal/viewed.json").exists());
}

#[test]
fn the_config_sets_the_starting_diff_style() {
    let repo = review();
    let mut session = Session::start(
        &repo,
        &[],
        Some(r#"{"settings": {"diffStyle": "unified", "theme": "light"}}"#),
    );
    session.wait_for("unified");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

/// A stand-in for Claude Code: a script in its own directory that records its arguments
/// and prompt there, then runs `body`.
fn fake_claude(body: &str) -> TempDir {
    let dir = TempDir::new().unwrap();
    let script = dir.path().join("claude");
    let record = format!(
        "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{0}/args'\necho $$ > '{0}/pid'\ncat > '{0}/prompt'\n{body}\n",
        dir.path().display()
    );
    std::fs::write(&script, record).unwrap();
    std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    dir
}

#[test]
fn pi_is_found_where_its_installer_put_it_off_the_path() {
    let repo = review();
    let pi_home = TempDir::new().unwrap();
    std::fs::create_dir(pi_home.path().join("bin")).unwrap();
    let pi = pi_home.path().join("bin/pi");
    std::fs::write(
        &pi,
        format!("#!/bin/sh\ntouch '{}'\nexit 1\n", pi_home.path().join("ran").display()),
    )
    .unwrap();
    std::fs::set_permissions(&pi, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let login_shell_path = "/usr/bin:/bin:/usr/sbin:/sbin";
    let env =
        [("PATH", login_shell_path), ("PI_CODING_AGENT_DIR", pi_home.path().to_str().unwrap())];
    let mut session =
        Session::start_env(&repo, &["-w"], Some(r#"{"settings": {"agentBackend": "pi"}}"#), &env);
    session.wait_for("Walkthrough failed");
    assert!(pi_home.path().join("ran").exists());
    session.send(b"q");
    assert!(session.wait_exit().success());
}

/// The pid a program writes to `path`, once it has.
fn written_pid(path: &std::path::Path) -> String {
    let started = Instant::now();
    loop {
        if let Ok(pid) = std::fs::read_to_string(path)
            && !pid.trim().is_empty()
        {
            return pid.trim().to_owned();
        }
        assert!(started.elapsed() < TIMEOUT, "nothing wrote {}", path.display());
        std::thread::sleep(Duration::from_millis(20));
    }
}

const RENAME: &str = r#"{"version":4,"kind":"narrative","title":"Rename","focus":"Names.","chapters":[{"id":"c1","title":"Core","icon":"path","blurb":"Names.","stops":[{"id":"s1","title":"Name the top","importance":"critical","prose":"Renames the top function.","hunkIds":["h1"]}]}]}"#;

/// Whether the process `pid` is gone within the test's time.
fn stops(pid: &str) -> bool {
    let started = Instant::now();
    while started.elapsed() < TIMEOUT {
        let alive = std::process::Command::new("kill").args(["-0", pid]).status().unwrap();
        if !alive.success() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

fn start_generating(repo: &Repo, claude: &TempDir, config: Option<&str>) -> Session {
    let program = claude.path().join("claude");
    let env = [("CODIFF_CLAUDE_PATH", program.to_str().unwrap())];
    Session::start_env(repo, &["-w"], config, &env)
}

#[test]
fn desktop_agents_read_the_handoff_and_generate_in_the_terminal() {
    let repo = review();
    for (agent, variable, output) in [
        (
            "agy",
            "CODIFF_AGY_PATH",
            serde_json::json!({"event":"result","result":{"status":"SUCCESS","structured_output":serde_json::from_str::<serde_json::Value>(RENAME).unwrap()}}),
        ),
        (
            "opencode",
            "CODIFF_OPENCODE_PATH",
            serde_json::json!({"type":"text","part":{"type":"text","text":RENAME}}),
        ),
    ] {
        let fixture = TempDir::new().unwrap();
        let program = fixture.path().join(agent);
        let agy_id = "1e807545-aa93-4558-bb39-4014af89e368";
        let open_id = "ses_121b4816bffebMr9YE52O4870p";
        let logs = fixture.path().join("brain").join(agy_id).join(".system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(
            logs.join("transcript.jsonl"),
            r#"{"type":"USER_INPUT","content":"Original session note"}"#,
        )
        .unwrap();
        let export = serde_json::json!({
            "info": {"id": open_id},
            "messages": [{"type": "user", "text": "Original session note"}],
        });
        let script = format!(
            r#"#!/bin/sh
if [ "$*" = "session export {open_id}" ]; then
  echo '{export}'
  exit 0
fi
cat > "$(dirname "$0")/prompt"
echo '{output}'
"#
        );
        std::fs::write(&program, script).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        let context = fixture.path().join("context.json");
        std::fs::write(&context, r#"{"objective":"Preserve my handoff"}"#).unwrap();
        let mut session = Session::start_env(
            &repo,
            &[
                "-w",
                "--agent",
                agent,
                "--walkthrough-context",
                context.to_str().unwrap(),
                "--opencode-session",
                open_id,
                "--agy-session",
                agy_id,
                "--agy-data-dir",
                fixture.path().to_str().unwrap(),
            ],
            None,
            &[(variable, program.to_str().unwrap())],
        );
        session.wait_for("Renames the top function.");
        let prompt = std::fs::read_to_string(fixture.path().join("prompt")).unwrap();
        assert!(
            prompt.contains("Preserve my handoff") && prompt.contains("Original session note"),
            "{prompt}"
        );
        session.send(b"q");
        assert!(session.wait_exit().success());
    }
}

#[test]
fn rexs_toggle_has_the_agent_write_a_walkthrough_unless_the_setting_is_off() {
    let repo = review();
    let answer = RENAME;
    let claude = fake_claude(&format!(
        "echo '{{\"type\":\"result\",\"is_error\":false,\"result\":\"\",\"structured_output\":{answer}}}'"
    ));
    let program = claude.path().join("claude");
    let env = [("CODIFF_CLAUDE_PATH", program.to_str().unwrap())];
    let start = |config| Session::start_env(&repo, &["--by-setting"], config, &env);

    let mut session = start(None);
    session.wait_for("Renames the top function.");
    session.send(b"q");
    assert!(session.wait_exit().success());

    std::fs::remove_file(claude.path().join("args")).unwrap();
    let mut session = start(Some(r#"{"terminal": {"walkthrough": false}}"#));
    session.wait_for("fn top() {}");
    session.send(b"q");
    assert!(session.wait_exit().success());
    assert!(!claude.path().join("args").exists());

    repo.commit_all("Save local work");
    let mut session = start(None);
    session.wait_for("Save local work");
    assert!(!claude.path().join("args").exists());
    session.send(b"\r");
    session.wait_for("Renames the top function.");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn an_agent_writes_the_walkthrough_while_the_diff_shows() {
    let repo = review();
    let answer = RENAME;
    let claude = fake_claude(&format!(
        "echo '{}'\nwhile [ ! -e \"$(dirname \"$0\")/go\" ]; do sleep 0.05; done\necho '{{\"type\":\"result\",\"is_error\":false,\"result\":\"\",\"structured_output\":{answer}}}'",
        r#"{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"thinking"}}}"#
    ));
    let mut session = start_generating(
        &repo,
        &claude,
        // Codex's effort is no other agent's.
        Some(
            r#"{"settings": {"walkthroughPrompt": "Answer in Korean.", "openAIReasoningEffort": "high"}}"#,
        ),
    );
    session.wait_for("Writing a walkthrough with claude sonnet: thinking");
    // The stand-in answers once the test has seen it thinking.
    std::fs::write(claude.path().join("go"), "").unwrap();
    session.wait_for("Name the top");
    let screen = session.wait_for("Renames the top function.");
    assert!(screen.contains("fn top() {}"), "the stop shows its hunk:\n{screen}");

    let args = std::fs::read_to_string(claude.path().join("args")).unwrap();
    for expected in ["--model\nsonnet\n", "--tools\n\n", "--json-schema\n"] {
        assert!(args.contains(expected), "{expected:?} in {args}");
    }
    // As in Codiff, Claude Code keeps its own effort.
    assert!(!args.contains("--effort"), "{args}");
    let prompt = std::fs::read_to_string(claude.path().join("prompt")).unwrap();
    assert!(prompt.contains("Answer in Korean.") && prompt.contains("\"id\":\"h1\""));
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_failed_agent_leaves_the_diff_with_its_error() {
    let repo = review();
    let claude = fake_claude("echo 'model not found' >&2\nexit 3");
    let mut session = start_generating(&repo, &claude, None);
    let screen = session
        .wait_for("Walkthrough failed: Claude Code exited with exit status: 3: model not found");
    assert!(screen.contains("fn top() {}"));
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn quitting_stops_the_agent() {
    let repo = review();
    // Ignoring the hangup codiff's exit sends its process group, as an agent started from
    // a shell in a Rex pane never gets one, so only codiff can stop it.
    let claude = fake_claude("trap '' HUP\nexec sleep 30");
    let mut session = start_generating(&repo, &claude, None);
    session.wait_for("Writing a walkthrough with claude sonnet: starting");
    let pid = written_pid(&claude.path().join("pid"));
    session.send(b"q");
    assert!(session.wait_exit().success());
    assert!(stops(&pid), "the agent was stopped");
}

#[test]
fn quitting_stops_an_agent_that_closed_its_output() {
    let repo = review();
    // Closing stdout isn't exiting, so codiff must keep watching the agent after it.
    let claude = fake_claude("exec 1>&-\ntrap '' HUP\nexec sleep 30");
    let mut session = start_generating(&repo, &claude, None);
    session.wait_for("Writing a walkthrough with claude sonnet: starting");
    let pid = written_pid(&claude.path().join("pid"));
    // Time for codiff to see the output close before it quits.
    std::thread::sleep(Duration::from_millis(300));
    session.send(b"q");
    assert!(session.wait_exit().success());
    assert!(stops(&pid), "the agent was stopped");
}

#[test]
fn walkthroughs_come_from_the_cache_until_a_refresh() {
    let repo = review();
    let cache = TempDir::new().unwrap();
    // Each run answers with its number in the stop title.
    let claude = fake_claude(
        r#"d=$(dirname "$0")
n=$(( $(cat "$d/count" 2>/dev/null || echo 0) + 1 ))
echo $n > "$d/count"
cp "$d/prompt" "$d/prompt-$n"
echo "{\"type\":\"result\",\"is_error\":false,\"result\":\"\",\"structured_output\":{\"version\":4,\"kind\":\"narrative\",\"title\":\"T\",\"focus\":\"F.\",\"chapters\":[{\"id\":\"c\",\"title\":\"Core\",\"icon\":\"path\",\"blurb\":\"B.\",\"stops\":[{\"id\":\"s1\",\"title\":\"Version $n\",\"importance\":\"normal\",\"prose\":\"Run $n.\",\"hunkIds\":[\"h1\"]}]}]}}""#,
    );
    let program = claude.path().join("claude");
    let env = [("CODIFF_CLAUDE_PATH", program.to_str().unwrap())];
    let runs = || std::fs::read_to_string(claude.path().join("count")).unwrap();
    let start = || Session::start_with(&repo, &["-w"], None, &cache, &env);

    let mut session = start();
    session.wait_for("Version 1");
    session.send(b"q");
    assert!(session.wait_exit().success());
    let output = String::from_utf8_lossy(&session.output_after_exit()).into_owned();
    assert!(output.contains("\x1b]7501;state=working:app=codiff:msg="));
    assert!(output.contains("\x1b]7501;state=done:app=codiff:msg="));

    let mut session = start();
    session.wait_for("Version 1");
    assert_eq!(runs().trim(), "1", "the second run reads the cache");
    session.send(b"r");
    session.wait_for("Version 2");
    let prompt = std::fs::read_to_string(claude.path().join("prompt-2")).unwrap();
    assert!(prompt.contains("Previous walkthrough to update:") && prompt.contains("Version 1"));
    session.send(b"q");
    assert!(session.wait_exit().success());

    let mut session = start();
    session.wait_for("Version 2");
    assert_eq!(runs().trim(), "2", "the refresh replaced the cached walkthrough");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn local_changes_show_a_notice_and_refresh_on_request() {
    let repo = review();
    let mut session = Session::start(&repo, &[], None);
    session.wait_for("fn top() {}");
    repo.write("src/app.rs", replace_line(&lines(200), 3, "fn renamed() {}"));
    session.wait_for("Local changes detected: r refreshes");
    session.send(b"r");
    let screen = session.wait_until("the refreshed diff", |frame| {
        frame.contains("fn renamed() {}") && !frame.contains("Local changes detected")
    });
    assert!(!screen.contains("fn middle() {}"), "the reverted hunks are gone:\n{screen}");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_refresh_has_the_agent_update_its_walkthrough() {
    let repo = review();
    let claude = fake_claude(
        r#"d=$(dirname "$0")
n=$(( $(cat "$d/count" 2>/dev/null || echo 0) + 1 ))
echo $n > "$d/count"
cp "$d/prompt" "$d/prompt-$n"
echo "{\"type\":\"result\",\"is_error\":false,\"result\":\"\",\"structured_output\":{\"version\":4,\"kind\":\"narrative\",\"title\":\"T\",\"focus\":\"F.\",\"chapters\":[{\"id\":\"c\",\"title\":\"Core\",\"icon\":\"path\",\"blurb\":\"B.\",\"stops\":[{\"id\":\"s1\",\"title\":\"Version $n\",\"importance\":\"normal\",\"prose\":\"Run $n.\",\"hunkIds\":[\"h1\"]}]}]}}""#,
    );
    let mut session = start_generating(&repo, &claude, None);
    session.wait_for("Version 1");
    repo.write("src/app.rs", replace_line(&lines(200), 3, "fn renamed() {}"));
    session.wait_for("Local changes detected");
    session.send(b"r");
    session.wait_for("Version 2");
    let prompt = std::fs::read_to_string(claude.path().join("prompt-2")).unwrap();
    assert!(prompt.contains("Previous walkthrough to update:") && prompt.contains("Version 1"));
    assert!(prompt.contains("fn renamed() {}"), "the prompt has the new diff");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_refresh_reads_the_walkthrough_file_again() {
    let repo = review();
    // Outside the repository so the file isn't itself a change.
    let outside = TempDir::new().unwrap();
    let walkthrough = outside.path().join("walkthrough.json");
    let document = |title: &str, hunk: &str| {
        format!(
            r#"{{"version":4,"kind":"narrative","title":"T","focus":"F.","chapters":[{{"id":"c","title":"Core","icon":"path","blurb":"B.","stops":[{{"id":"s1","title":"{title}","importance":"normal","prose":"P.","hunkIds":["src/app.rs:unstaged:{hunk}"]}}]}}]}}"#
        )
    };
    std::fs::write(&walkthrough, document("The bottom", "h3")).unwrap();
    let mut session =
        Session::start(&repo, &["--walkthrough-file", walkthrough.to_str().unwrap()], None);
    session.wait_for("The bottom");
    // Only one hunk is left, so h3 is gone.
    repo.write("src/app.rs", replace_line(&lines(200), 3, "fn renamed() {}"));
    session.wait_for("Local changes detected");
    session.send(b"r");
    session.wait_for("Walkthrough file could not be applied to this diff: Unresolved hunk ids");

    // The author updates the file for the new diff, and a refresh reads it even though
    // the diff hasn't changed since.
    std::fs::write(&walkthrough, document("The rename", "h1")).unwrap();
    session.send(b"r");
    session.wait_until("the updated walkthrough", |frame| {
        frame.contains("The rename") && !frame.contains("could not be applied")
    });
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_refresh_that_stops_the_agent_tells_the_terminal() {
    let repo = review();
    let claude = fake_claude("exec sleep 30");
    let mut session = start_generating(&repo, &claude, None);
    session.wait_for("Writing a walkthrough with claude sonnet: starting");
    // Undo every change, so the refreshed review has nothing to write about.
    repo.write("src/app.rs", lines(200));
    std::fs::remove_file(repo.path().join("README.md")).unwrap();
    session.wait_for("Local changes detected");
    session.send(b"r");
    session.wait_for("No changes to review.");
    session.send(b"q");
    assert!(session.wait_exit().success());
    let output = String::from_utf8_lossy(&session.output_after_exit()).into_owned();
    let working = output.rfind("\x1b]7501;state=working").unwrap();
    let idle = output.rfind("\x1b]7501;state=idle");
    assert!(idle.is_some_and(|idle| idle > working), "the working report is replaced");
}

#[test]
fn a_failed_refresh_still_shows_the_agents_walkthrough() {
    let repo = Repo::new();
    repo.write("a.txt", "one\n");
    repo.commit_all("base");
    repo.git(&["branch", "base"]);
    repo.write("a.txt", "two\n");
    repo.commit_all("two");
    // The stand-in answers once the test lets it.
    let claude = fake_claude(
        r#"while [ ! -e "$(dirname "$0")/go" ]; do sleep 0.05; done
echo '{"type":"result","is_error":false,"result":"","structured_output":{"version":4,"kind":"narrative","title":"T","focus":"F.","chapters":[{"id":"c","title":"Core","icon":"path","blurb":"B.","stops":[{"id":"s1","title":"Bump a","importance":"normal","prose":"P.","hunkIds":["h1"]}]}]}}'"#,
    );
    let program = claude.path().join("claude");
    let env = [("CODIFF_CLAUDE_PATH", program.to_str().unwrap())];
    let mut session = Session::start_env(&repo, &["-w", "base"], None, &env);
    session.wait_for("Writing a walkthrough with claude sonnet: starting");

    // Refreshing against a branch that is gone fails while the agent works.
    repo.write("b.txt", "b\n");
    session.wait_for("Local changes detected");
    repo.git(&["branch", "-D", "base"]);
    session.send(b"r");
    session.wait_for("Could not refresh");
    std::fs::write(claude.path().join("go"), "").unwrap();
    session.wait_for("Bump a");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_refresh_that_empties_the_diff_says_where_the_changes_went() {
    let repo = review();
    let outside = TempDir::new().unwrap();
    let walkthrough = outside.path().join("walkthrough.json");
    std::fs::write(
        &walkthrough,
        r#"{"version":4,"kind":"narrative","title":"T","focus":"F.","chapters":[{"id":"c","title":"Core","icon":"path","blurb":"B.","stops":[{"id":"s1","title":"The top","importance":"normal","prose":"P.","hunkIds":["src/app.rs:unstaged:h1"]}]}]}"#,
    )
    .unwrap();
    let mut session =
        Session::start(&repo, &["--walkthrough-file", walkthrough.to_str().unwrap()], None);
    session.wait_for("The top");
    repo.commit_all("Rename things");
    session.wait_for("Local changes detected");
    session.send(b"r");
    session.wait_for("These changes were committed since the walkthrough was authored");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_refresh_that_works_again_clears_its_error() {
    let repo = Repo::new();
    repo.write("a.txt", "one\n");
    let base = repo.commit_all("base");
    repo.git(&["branch", "base"]);
    repo.write("a.txt", "two\n");
    repo.commit_all("two");
    let mut session = Session::start(&repo, &["base"], None);
    session.wait_for("two");

    repo.git(&["branch", "-D", "base"]);
    session.send(b"r");
    session.wait_for("Could not refresh");
    // The branch comes back where it was, so the review is the same as before.
    repo.git(&["branch", "base", &base]);
    session.send(b"r");
    session.wait_until("the error cleared", |frame| !frame.contains("Could not refresh"));
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_question_about_a_line_gets_the_agents_answer() {
    let repo = review();
    let claude = fake_claude(
        r#"echo '{"type":"result","is_error":false,"result":"","structured_output":{"version":1,"reply":"This change names the top function."}}'"#,
    );
    let program = claude.path().join("claude");
    let env = [("CODIFF_CLAUDE_PATH", program.to_str().unwrap())];
    let mut session = Session::start_env(&repo, &[], None, &env);
    session.wait_for("fn top() {}");
    // The cursor starts on the file header, one row above the first line of code.
    session.send(b"ja");
    session.wait_for("Ask claude sonnet about src/app.rs:1");
    session.send("Why the café rename?\r".as_bytes());
    let screen = session.wait_for("This change names the top");
    assert!(
        screen.contains("┃ Why the café rename?") && screen.contains("◆ claude sonnet"),
        "{screen}"
    );
    let prompt = std::fs::read_to_string(claude.path().join("prompt")).unwrap();
    assert!(
        prompt.contains("\"body\": \"Why the café rename?\"")
            && prompt.contains("\"lineNumber\": 1")
    );
    let args = std::fs::read_to_string(claude.path().join("args")).unwrap();
    assert!(args.contains("\"reply\""), "the answer schema: {args}");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

/// A stand-in for `gh api` that serves pull request 7 of `owner/repo`, which changes
/// one line of `src/app.rs`. GitHub has nothing marked viewed until a test writes
/// `viewed.json`, mutations are logged in `mutations`, and they fail while a file
/// named `fail` exists. They take a second while a file named `slow` exists. Posts are
/// logged in `posts` and fail the same way, and a file named `pending` makes GitHub
/// report a review waiting. Reading the comments, the last a refresh reads, waits while
/// `stall` exists, and fails while `fail-comments` does. Reading which threads are resolved
/// waits while `stall-threads` exists. Posts wait while `stall-posts` exists.
fn fake_gh() -> TempDir {
    let dir = TempDir::new().unwrap();
    let write = |name: &str, text: &str| std::fs::write(dir.path().join(name), text).unwrap();
    write(
        "pull.json",
        r#"{"number":7,"state":"open","title":"Name the top","body":"\n\nRenames it.","head":{"sha":"abc123"},"user":{"login":"me"},"node_id":"PR_7"}"#,
    );
    write(
        "files.json",
        r#"[[{"filename":"src/app.rs","status":"modified","patch":"@@ -1,3 +1,3 @@\n line 1\n-line 2\n+fn pr() {}\n line 3"}]]"#,
    );
    write(
        "diff",
        "diff --git a/src/app.rs b/src/app.rs\nindex 1111111..2222222 100644\n--- a/src/app.rs\n+++ b/src/app.rs\n@@ -1,3 +1,3 @@\n line 1\n-line 2\n+fn pr() {}\n line 3\n",
    );
    let script = dir.path().join("gh");
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
d='{0}'
# Whether to fail is settled at the start, so a test that adds `fail` once a call is
# logged fails only the calls after it.
fail=; [ -e "$d/fail" ] && fail=1
# One write per call, since codiff reads a pull request's parts at once.
printf '%s\n' "$(echo "$*" | tr '\n' ' ')" >> "$d/calls"
case "$*" in
  *"-X POST"*)
    cat >> "$d/posts"
    echo >> "$d/posts"
    while [ -e "$d/stall-posts" ]; do sleep 0.05; done
    if [ -e "$d/slow" ]; then sleep 1; fi
    # A line for each post answered, which only a codiff that waited lets happen.
    echo >> "$d/answered"
    if [ -n "$fail" ]; then
      echo 'gh: Validation Failed (HTTP 422)' >&2
      exit 1
    fi
    echo '{{}}' ;;
  */pulls/8) echo '{{"number":8,"state":"closed","title":"Closed PR"}}' ;;
  *repos/fork/repo/pulls/7) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
  */pulls/404) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
  */reviews?per_page*)
    if [ -e "$d/pending" ]; then echo '[[{{"state":"PENDING"}}]]'; else echo '[[]]'; fi ;;
  *"graphql --input -"*)
    request=$(cat)
    case "$request" in
      *ListPullRequests*)
        if [ -e "$d/list.json" ]; then cat "$d/list.json"; else
          echo '{{"data":{{"repository":{{"pullRequests":{{"nodes":[{{"number":7,"title":"Name the top"}}],"pageInfo":{{"hasNextPage":false}}}}}}}}}}'
        fi
        exit 0 ;;
      *SearchPullRequests*)
        printf '%s\n' "$request" >> "$d/searches"
        case "$request" in
          *'"after":"next"'*) cat "$d/next.json" ;;
          *) cat "$d/search.json" ;;
        esac
        exit 0 ;;
    esac
    printf '%s' "$request" >> "$d/mutations"
    if [ -e "$d/slow" ]; then sleep 1; fi
    echo >> "$d/mutations"
    if [ -n "$fail" ]; then
      echo '{{"errors":[{{"message":"Resource not accessible"}}]}}'
    else
      echo '{{"data":{{"markFileAsViewed":{{"clientMutationId":null}},"unmarkFileAsViewed":{{"clientMutationId":null}}}}}}'
    fi ;;
  *viewerViewedState*) cat "$d/viewed.json" ;;
  *reviewThreads*)
    while [ -e "$d/stall-threads" ]; do sleep 0.05; done
    echo '{{}}' ;;
  */comments*)
    if [ -e "$d/fail-comments" ]; then echo 'gh: Not Found (HTTP 404)' >&2; exit 1; fi
    while [ -e "$d/stall" ]; do sleep 0.05; done
    if [ -e "$d/comments.json" ]; then cat "$d/comments.json"; else echo '[[]]'; fi ;;
  *v3.diff*)
    if [ -e "$d/diff-error" ]; then cat "$d/diff-error" >&2; exit 1; fi
    cat "$d/diff" ;;
  */files*)
    cat "$d/files.json"
    if [ -f "$d/next-pull.json" ]; then
      mv "$d/next-files.json" "$d/files.json"
      mv "$d/next-pull.json" "$d/pull.json"
    fi ;;
  *) cat "$d/pull.json" ;;
esac
"#,
            dir.path().display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    dir
}

#[test]
fn browses_history_and_open_prs_without_leaving_the_review() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    let program = gh.path().join("gh");
    let env = [("CODIFF_GH_PATH", program.to_str().unwrap())];
    let mut session = Session::start_env(&repo, &[], None, &env);
    session.wait_for("fn top() {}");

    session.send(b"jcKeep this local draft\r");
    session.wait_for_draft("Keep this local draft");
    session.send(b"H");
    session.wait_for("base  ·");
    session.send(b"base\r");
    session.wait_for("Commit ");
    session.send(b"P");
    session.wait_for("#7  Name the top");
    session.send(b"\r");
    let screen = session.wait_for("fn pr() {}");
    assert!(!screen.contains("Keep this local draft"));

    session.send(b"P");
    session.wait_for("#7  Name the top");
    session.send(b"\t");
    session.wait_for("base  ·");
    session.send(b"\r");
    session.wait_for_draft("Keep this local draft");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn filters_across_pr_pages_and_retries_a_failed_open() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    for (name, data) in [
        (
            "list.json",
            serde_json::json!({"data":{"repository":{"pullRequests":{
                "nodes":[{"number":9,"title":"Earlier entry"}], "pageInfo":{"hasNextPage":false}
            }}}}),
        ),
        (
            "search.json",
            serde_json::json!({"data":{"search":{
                "nodes":[{"number":10,"title":"Top name first"}], "pageInfo":{"hasNextPage":true,"endCursor":"next"}
            }}}),
        ),
        (
            "next.json",
            serde_json::json!({"data":{"search":{
                "nodes":[{"number":7,"title":"Name the top"}], "pageInfo":{"hasNextPage":false}
            }}}),
        ),
    ] {
        std::fs::write(gh.path().join(name), data.to_string()).unwrap();
    }
    std::fs::write(gh.path().join("fail-comments"), "").unwrap();
    let program = gh.path().join("gh");
    let env = [("CODIFF_GH_PATH", program.to_str().unwrap())];
    let mut session = Session::start_env(&repo, &[], None, &env);
    session.wait_for("fn top() {}");
    session.send(b"P");
    session.wait_for("Earlier entry");
    session.send(b"name TOP");
    session.wait_for("Top name first");
    session.send(b"\x1b[B\r");
    session.wait_for("#7  Name the top");
    let searches = std::fs::read_to_string(gh.path().join("searches")).unwrap();
    let last: serde_json::Value = serde_json::from_str(searches.lines().last().unwrap()).unwrap();
    assert_eq!(
        last["variables"]["search"],
        r#"repo:owner/repo is:pr is:open in:title sort:updated-desc "name" "TOP""#
    );
    assert_eq!(last["variables"]["after"], "next");
    session.send(&[0x7f; 8]);
    session.wait_for("Earlier entry");
    session.send(b"404");
    session.wait_for("No matching entries.");
    session.send(&[0x7f; 3]);
    session.wait_for("Earlier entry");
    session.send(b"!8");
    session.wait_for("No matching entries.");
    session.send(b"\x7f\x7f#7");
    session.wait_for("#7  Name the top");
    session.send(b"\r");
    session.wait_for("HTTP 404");
    std::fs::remove_file(gh.path().join("fail-comments")).unwrap();
    session.send(b"\r");
    session.wait_for("fn pr() {}");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_missing_github_remote_keeps_the_local_review_open() {
    let repo = review();
    let mut session = Session::start(&repo, &[], None);
    session.wait_for("fn top() {}");
    session.send(b"P");
    session.wait_for("No GitHub remote");
    session.send(b"\x1b");
    session.wait_for("fn top() {}");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_matching_origin_pr_never_queries_another_remote() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    repo.git(&["remote", "add", "upstream", "https://github.com/other/repo.git"]);
    let gh = fake_gh();
    let program = gh.path().join("gh");
    let env = [("CODIFF_GH_PATH", program.to_str().unwrap())];
    let mut session = Session::start_env(&repo, &["pr", "7"], None, &env);
    session.wait_for("PR #7: Name the top");
    session.send(b"q");
    assert!(session.wait_exit().success());
    let calls = std::fs::read_to_string(gh.path().join("calls")).unwrap();
    assert!(calls.contains("repos/owner/repo/pulls/7"));
    assert!(!calls.contains("repos/other/repo"));
}

#[test]
fn a_missing_origin_pr_offers_a_confirmed_upstream_without_automatically_opening_it() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:fork/repo.git"]);
    repo.git(&["remote", "add", "upstream", "https://github.com/owner/repo.git"]);
    repo.git(&["remote", "add", "mirror", "git@github.com:Owner/Repo.git"]);
    let gh = fake_gh();
    let program = gh.path().join("gh");
    let env = [("CODIFF_GH_PATH", program.to_str().unwrap())];
    let calls = || std::fs::read_to_string(gh.path().join("calls")).unwrap();
    let mut session = Session::start_env(&repo, &["pr", "7"], None, &env);
    session.wait_for("Open #7 on owner/repo");
    assert_eq!(calls().lines().count(), 2);
    session.send(b"\r");
    session.wait_for("PR #7: Name the top");
    session.send(b"q");
    assert!(session.wait_exit().success());
    std::fs::write(gh.path().join("calls"), "").unwrap();
    let mut direct = Session::start_env(&repo, &["pr", "7", "--remote", "upstream"], None, &env);
    direct.wait_for("PR #7: Name the top");
    assert!(!calls().contains("fork/repo"));
    direct.send(b"q");
    assert!(direct.wait_exit().success());
}

#[test]
fn a_pull_request_opens_with_codiffs_hunk_ids() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    let program = gh.path().join("gh");
    let env = [("CODIFF_GH_PATH", program.to_str().unwrap())];
    let outside = TempDir::new().unwrap();
    let walkthrough = outside.path().join("walkthrough.json");
    std::fs::write(
        &walkthrough,
        r#"{"version":4,"kind":"narrative","title":"T","focus":"F.","chapters":[{"id":"c","title":"Core","icon":"path","blurb":"B.","stops":[{"id":"s1","title":"The rename","importance":"normal","prose":"P.","hunkIds":["src/app.rs:pull-request:7:h1"]}]}]}"#,
    )
    .unwrap();
    let mut session = Session::start_env(
        &repo,
        &["--walkthrough-file", walkthrough.to_str().unwrap(), "#7"],
        None,
        &env,
    );
    let screen = session.wait_for("The rename");
    assert!(screen.contains("PR #7: Name the top"), "{screen}");
    assert!(
        screen.contains("fn pr() {}") && !screen.contains("fn top() {}"),
        "the pull request's diff, not the local one"
    );
    let calls = std::fs::read_to_string(gh.path().join("calls")).unwrap();
    // Every request goes to github.com, whatever GH_HOST says.
    assert!(
        calls.contains(
            "api --hostname github.com -H Accept: application/vnd.github.v3.diff repos/owner/repo/pulls/7"
        ) && calls.lines().all(|call| call.starts_with("api --hostname github.com ")),
        "{calls}"
    );
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_large_pull_request_opens_with_per_file_patches() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    let error = gh.path().join("diff-error");
    std::fs::write(
        &error,
        "gh: Sorry, the diff exceeded the maximum number of lines (20000) (HTTP 406)",
    )
    .unwrap();
    std::fs::write(gh.path().join("files.json"), r#"[[{"filename":"large.rs","status":"modified"}],[{"filename":"src/app.rs","status":"added","patch":"@@ -0,0 +1 @@\n+fn pr() {}"}]]"#).unwrap();
    let home = TempDir::new().unwrap();
    let mut session = open_pull_request(&repo, &gh, &home, &[]);
    session.wait_for("GitHub did not provide a patch");
    session.send(b"J");
    session.wait_for("fn pr() {}");
    session.send(b"q");
    assert!(session.wait_exit().success());

    std::fs::write(&error, "gh: Not Acceptable (HTTP 406)").unwrap();
    let mut session = open_pull_request(&repo, &gh, &home, &[]);
    assert!(!session.wait_exit().success());
    assert!(session.contents().contains("Not Acceptable"));
}

#[test]
fn a_push_during_loading_reloads_the_file_list() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    std::fs::write(
        gh.path().join("next-pull.json"),
        r#"{"title":"New revision","head":{"sha":"def456"}}"#,
    )
    .unwrap();
    std::fs::write(
        gh.path().join("next-files.json"),
        r#"[[{"filename":"new.rs","status":"added","patch":"@@ -0,0 +1 @@\n+new"}]]"#,
    )
    .unwrap();
    let program = gh.path().join("gh");
    let mut session =
        Session::start_env(&repo, &["#7"], None, &[("CODIFF_GH_PATH", program.to_str().unwrap())]);
    let screen = session.wait_for("new.rs");
    assert!(screen.contains("New revision"), "{screen}");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_pull_request_from_another_repository_is_refused() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    let program = gh.path().join("gh");
    let env = [("CODIFF_GH_PATH", program.to_str().unwrap())];
    let mut session =
        Session::start_env(&repo, &["https://github.com/someone/else/pull/7"], None, &env);
    session.wait_for_output(
        "Pull request someone/else does not match a GitHub remote in this repository.",
    );
    assert!(!session.wait_exit().success());
}

/// A pull request whose comments GitHub holds back until `stall` goes away.
fn stalled_pull_request(repo: &Repo, gh: &TempDir) -> Session {
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    std::fs::write(gh.path().join("stall"), "").unwrap();
    let codiff_home = TempDir::new().unwrap();
    let mut session = open_pull_request(repo, gh, &codiff_home, &[]);
    session._own_home = Some(codiff_home);
    session
}

#[test]
fn a_pull_request_shows_thinking_while_github_answers() {
    let (repo, gh) = (review(), fake_gh());
    let mut session = stalled_pull_request(&repo, &gh);
    session.wait_for("Thinking…");
    std::fs::remove_file(gh.path().join("stall")).unwrap();
    session.wait_for("fn pr() {}");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn q_and_ctrl_c_quit_while_github_answers_and_restore_the_terminal() {
    for key in [&b"q"[..], b"\x03"] {
        let (repo, gh) = (review(), fake_gh());
        let mut session = stalled_pull_request(&repo, &gh);
        session.wait_for("Thinking…");
        session.send(key);
        assert!(session.wait_exit().success(), "{key:?}");
        let output = session.output_after_exit();
        let has = |sequence: &[u8]| output.windows(sequence.len()).any(|window| window == sequence);
        assert!(has(b"\x1b[?1049l"), "{key:?} leaves the alternate screen");
        assert!(has(b"\x1b[?1000l"), "{key:?} turns mouse reporting off");
    }
}

#[test]
fn viewed_files_follow_github_both_ways() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    std::fs::write(
        gh.path().join("viewed.json"),
        r#"{"data":{"repository":{"pullRequest":{"headRefOid":"abc123","files":{"nodes":[{"path":"src/app.rs","viewerViewedState":"VIEWED"}],"pageInfo":{"endCursor":null,"hasNextPage":false}}}}}}"#,
    )
    .unwrap();
    let program = gh.path().join("gh");
    let env = [("CODIFF_GH_PATH", program.to_str().unwrap())];
    let mut session = Session::start_env(&repo, &["#7"], None, &env);
    session.wait_for("▸ src/app.rs");

    // The cursor starts on the file's header.
    session.send(b"v");
    session.wait_for("▾ src/app.rs");
    let mutations = gh.path().join("mutations");
    let started = Instant::now();
    while std::fs::read_to_string(&mutations).unwrap_or_default().is_empty()
        && started.elapsed() < TIMEOUT
    {
        std::thread::sleep(Duration::from_millis(20));
    }
    let sent = std::fs::read_to_string(&mutations).unwrap();
    assert!(
        sent.contains("unmarkFileAsViewed")
            && sent.contains(r#""path":"src/app.rs""#)
            && sent.contains(r#""pullRequestId":"PR_7""#),
        "{sent}"
    );

    // GitHub refuses the next mark, so it is undone.
    std::fs::write(gh.path().join("fail"), "").unwrap();
    session.send(b"v");
    let screen = session
        .wait_for("Could not sync Viewed for src/app.rs with GitHub: Resource not accessible");
    assert!(screen.contains("▾ src/app.rs"), "{screen}");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_refresh_shows_a_mark_undone_on_github() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    // GitHub has nothing viewed, before and after the mark below, as when the reviewer
    // unmarks the file on GitHub once codiff saved it.
    std::fs::write(
        gh.path().join("viewed.json"),
        r#"{"data":{"repository":{"pullRequest":{"headRefOid":"abc123","files":{"nodes":[],"pageInfo":{"endCursor":null,"hasNextPage":false}}}}}}"#,
    )
    .unwrap();
    let program = gh.path().join("gh");
    let env = [("CODIFF_GH_PATH", program.to_str().unwrap())];
    let mut session = Session::start_env(&repo, &["#7"], None, &env);
    session.wait_for("▾ src/app.rs");
    session.send(b"v");
    session.wait_for("▸ src/app.rs");
    let mutations = gh.path().join("mutations");
    let started = Instant::now();
    while std::fs::read_to_string(&mutations).unwrap_or_default().is_empty()
        && started.elapsed() < TIMEOUT
    {
        std::thread::sleep(Duration::from_millis(20));
    }
    session.send(b"r");
    session.wait_for("▾ src/app.rs");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn quitting_undoes_a_mark_github_refuses_meanwhile() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    std::fs::write(
        gh.path().join("viewed.json"),
        r#"{"data":{"repository":{"pullRequest":{"headRefOid":"abc123","files":{"nodes":[],"pageInfo":{"endCursor":null,"hasNextPage":false}}}}}}"#,
    )
    .unwrap();
    // GitHub answers after codiff has been told to quit, and refuses.
    std::fs::write(gh.path().join("slow"), "").unwrap();
    std::fs::write(gh.path().join("fail"), "").unwrap();
    let program = gh.path().join("gh");
    let env = [("CODIFF_GH_PATH", program.to_str().unwrap())];
    let codiff_home = TempDir::new().unwrap();
    let mut session = Session::start_with(&repo, &["#7"], None, &codiff_home, &env);
    session.wait_for("▾ src/app.rs");
    session.send(b"v");
    session.wait_for("▸ src/app.rs");
    session.send(b"q");
    assert!(session.wait_exit().success());
    let saved = std::fs::read_to_string(codiff_home.path().join("terminal/viewed.json")).unwrap();
    assert!(!saved.contains("file:src/app.rs"), "the refused mark isn't kept: {saved}");
}

/// A script in its own directory that stands in for a program: it records its
/// arguments and input there, then runs `body`.
fn fake_program(name: &str, body: &str) -> (TempDir, String) {
    let dir = TempDir::new().unwrap();
    let script = dir.path().join(name);
    std::fs::write(
        &script,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{0}/args'\ncat > '{0}/input'\n{body}\n",
            dir.path().display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let program = script.to_str().unwrap().to_owned();
    (dir, program)
}

/// Opens pull request 7 with its own gh and state home, and `env` besides.
fn open_pull_request(
    repo: &Repo,
    gh: &TempDir,
    codiff_home: &TempDir,
    env: &[(&str, &str)],
) -> Session {
    let program = gh.path().join("gh");
    let mut env: Vec<(&str, &str)> = env.to_vec();
    env.push(("CODIFF_GH_PATH", program.to_str().unwrap()));
    Session::start_with(repo, &["#7"], None, codiff_home, &env)
}

#[test]
fn local_drafts_follow_the_checkout_and_preserve_desktop_range_anchors() {
    let repo = review();
    let home = TempDir::new().unwrap();
    let mut session = Session::start_with(&repo, &[], None, &home, &[]);
    session.wait_for("fn top() {}");
    session.send(b"jcCheck this locally\r");
    session.wait_for_draft("Check this locally");
    session.send(b"q");
    assert!(session.wait_exit().success());
    let desktop = |check: &str| {
        let code = format!(
            r#"
        const assert = require('node:assert/strict');
        const {{readRepositoryState}} = require('./electron/git-state.cjs');
        const {{draftScope,readDrafts,changeDraft}} = require('./electron/review-state.cjs');
        (async () => {{
          const state = await readRepositoryState(process.argv[1]); const scope = draftScope(state);
          const drafts = readDrafts(scope); {check}
        }})().catch(e=>{{ console.error(e); process.exitCode=1; }});
        "#
        );
        let output = std::process::Command::new("node")
            .args(["-e", &code])
            .arg(repo.path())
            .env("CODIFF_CONFIG_DIR", home.path())
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."))
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    };
    desktop(
        r#"assert.equal(drafts.length,1); const [d] = drafts; assert.equal(d.body,'Check this locally');
      assert.ok(state.files.some(f=>f.sections.some(s=>s.id===d.sectionId)));
      changeDraft(scope,d.id,d.body,{...d,body:'Range from desktop',startLineNumber:1});"#,
    );
    let mut session = Session::start_with(&repo, &[], None, &home, &[]);
    session.wait_for_draft("Range from desktop");
    session.send(b"q");
    assert!(session.wait_exit().success());
    let output = session.output_after_exit();
    assert!(String::from_utf8_lossy(&output).contains("lines 1-"));
    repo.git(&["checkout", "-q", "-b", "independent"]);
    desktop("assert.deepEqual(drafts,[])");
}

#[test]
fn a_half_written_draft_crosses_clients_and_is_cleared_after_publication() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    let home = TempDir::new().unwrap();
    let mut first = open_pull_request(&repo, &gh, &home, &[]);
    first.wait_for("fn pr() {}");
    first.send(b"jcCarry this draft");
    first.wait_for("Carry this draft");
    first.child.kill().unwrap();
    first.wait_exit();
    let desktop = |script: &str| {
        let prelude = r#"const assert = require('node:assert/strict');
            const {draftScope,readDrafts,changeDraft} = require('./electron/review-state.cjs');
            const scope = draftScope({source:{type:'pull-request',url:'https://github.com/owner/repo/pull/7'}});
            const drafts = readDrafts(scope);"#;
        let result = std::process::Command::new("node")
            .args(["-e", &format!("{prelude}\n{script}")])
            .env("CODIFF_CONFIG_DIR", home.path())
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."))
            .output()
            .unwrap();
        assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    };
    desktop(
        r#"assert.equal(drafts.length,1);
        const [draft] = drafts;
        assert.equal(draft.body, 'Carry this draft');
        assert.equal(draft.reviewedHead,'abc123');
        assert.equal(draft.sectionId,'src/app.rs:pull-request:7');
        changeDraft(scope,draft.id,draft.body,{...draft,body:'Edited on desktop'});"#,
    );
    let mut second = open_pull_request(&repo, &gh, &home, &[]);
    second.wait_for("Edited on desktop");
    assert!(!gh.path().join("posts").exists());
    desktop(
        r#"const [draft] = drafts;
        changeDraft(scope,draft.id,draft.body,{...draft,body:'Changed while TUI open'});"#,
    );
    second.send(b"\x1b[I");
    second.wait_for("Changed while TUI open");
    second.send(b"ScMy summary");
    second.wait_for("My summary");
    second.child.kill().unwrap();
    second.wait_exit();
    desktop(
        r#"const summary = drafts.find(d => d.id === 'summary:COMMENT');
        assert.equal(summary.body,'My summary');
        changeDraft(scope,summary.id,summary.body,{...summary,body:'Ready from desktop'});"#,
    );
    let mut second = open_pull_request(&repo, &gh, &home, &[]);
    second.wait_for("Changed while TUI open");
    second.send(b"Sc");
    second.wait_for("Ready from desktop");
    second.send(b"\r");
    second.wait_for("Review submitted.");
    second.send(b"q");
    assert!(second.wait_exit().success());
    desktop("assert.equal(drafts.length,0)");
    let posts = std::fs::read_to_string(gh.path().join("posts")).unwrap();
    assert_eq!(posts.lines().count(), 1);
    assert!(
        posts.contains("Changed while TUI open")
            && posts.contains("Ready from desktop")
            && posts.contains("abc123")
    );
}

#[test]
fn retargeting_an_open_review_blocks_approval_with_the_same_head() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    let metadata = gh.path().join("pull.json");
    let mut pr = read_json(&metadata);
    pr["base"] = serde_json::json!({"sha": "first-base"});
    std::fs::write(&metadata, pr.to_string()).unwrap();
    let home = TempDir::new().unwrap();
    let mut session = open_pull_request(&repo, &gh, &home, &[]);
    session.wait_for("fn pr() {}");
    session.send(b"Sa");
    session.wait_for("Review summary");
    pr["base"]["sha"] = "new-base".into();
    std::fs::write(metadata, pr.to_string()).unwrap();
    session.send(b"\r");
    session.wait_for("The pull request has new changes");
    assert!(!gh.path().join("posts").exists());
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_review_goes_to_github_with_its_summary() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    let codiff_home = TempDir::new().unwrap();
    let mut session = open_pull_request(&repo, &gh, &codiff_home, &[]);
    session.wait_for("fn pr() {}");
    session.send(b"jc");
    session.wait_for("Comment on src/app.rs:1");
    session.send(b"Keep this explicit.\r");
    session.wait_for("· draft");
    assert!(!gh.path().join("posts").exists());
    session.send(b"S");
    session.wait_for("Submit a review");
    session.send(b"a");
    session.wait_for("Review summary");
    session.send(b"LGTM\r");
    session.wait_for("Review submitted.");
    let posts = std::fs::read_to_string(gh.path().join("posts")).unwrap();
    let review: serde_json::Value = serde_json::from_str(posts.lines().next().unwrap()).unwrap();
    assert_eq!(review["comments"][0]["body"], "Keep this explicit.");
    assert_eq!(review["commit_id"], "abc123");
    assert_eq!(posts.lines().count(), 1);
    assert_eq!(review["body"], "LGTM");
    assert_eq!(review["event"], "APPROVE");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn quitting_prints_a_refused_comment_that_waits_for_the_text_being_written() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    std::fs::write(gh.path().join("slow"), "").unwrap();
    std::fs::write(gh.path().join("fail"), "").unwrap();
    let codiff_home = TempDir::new().unwrap();
    let mut session = open_pull_request(&repo, &gh, &codiff_home, &[]);
    session.wait_for("fn pr() {}");
    session.send(b"jC");
    session.wait_for("Comment on src/app.rs:1");
    session.send(b"Refused one\r");
    session.wait_for("Sending to GitHub");
    session.send(b"C");
    session.wait_for("Comment on src/app.rs:1");
    session.send(b"Being written");
    let answered = gh.path().join("answered");
    session.wait_until("the first refused", |_| answered.exists());
    std::thread::sleep(Duration::from_millis(300));
    session.send(b"\x03");
    assert!(session.wait_exit().success());
    let output = String::from_utf8_lossy(&session.output_after_exit()).into_owned();
    let restored = output.rfind("\x1b[?1049l").unwrap();
    assert!(output[restored..].contains("Refused one"), "{:?}", &output[restored..]);
}

#[test]
fn quitting_sends_the_comments_on_their_way_first() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    std::fs::write(gh.path().join("slow"), "").unwrap();
    let codiff_home = TempDir::new().unwrap();
    let mut session = open_pull_request(&repo, &gh, &codiff_home, &[]);
    session.wait_for("fn pr() {}");
    session.send(b"jC");
    session.wait_for("Comment on src/app.rs:1");
    session.send(b"Why?\r");
    session.wait_for("Sending to GitHub");
    session.send(b"C");
    session.wait_for("Comment on src/app.rs:1");
    session.send(b"And this?\r");
    session.send(b"q");
    assert!(session.wait_exit().success());
    let answered = std::fs::read_to_string(gh.path().join("answered")).unwrap();
    assert_eq!(answered.lines().count(), 2, "both comments went out");
}

#[test]
fn a_comment_github_refuses_for_a_pending_review_comes_back_to_be_written() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    std::fs::write(gh.path().join("fail"), "").unwrap();
    std::fs::write(gh.path().join("pending"), "").unwrap();
    let codiff_home = TempDir::new().unwrap();
    let mut session = open_pull_request(&repo, &gh, &codiff_home, &[]);
    session.wait_for("fn pr() {}");
    session.send(b"jC");
    session.wait_for("Comment on src/app.rs:1");
    session.send(b"Why?\r");
    let screen = session.wait_for("You already have a pending GitHub review on this pull request.");
    assert!(
        screen.contains("Not sent:") && screen.contains("┃ Why?") && !screen.contains("· sending"),
        "{screen}"
    );
    let posts = std::fs::read_to_string(gh.path().join("posts")).unwrap();
    assert!(posts.contains(r#""commit_id":"abc123""#), "{posts}");
    session.send(b"\x1b");
    session.wait_until("the text set aside", |frame| !frame.contains("┃ Why?"));
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn codex_writes_the_walkthrough_by_default() {
    let repo = review();
    let answer = RENAME;
    // Codex reads the schema and writes its answer to the files its arguments name. The
    // stand-in's file is named claude, but CODIFF_CODEX_PATH runs it as Codex.
    let codex = fake_claude(&format!(
        r#"while [ $# -gt 0 ]; do
  case "$1" in
    --output-schema) cp "$2" "$(dirname "$0")/schema" ;;
    --output-last-message) out="$2" ;;
  esac
  shift
done
echo '{{"type":"thread.started","thread_id":"t"}}'
while [ ! -e "$(dirname "$0")/go" ]; do sleep 0.05; done
echo '{{"type":"item.completed","item":{{"type":"agent_message","text":"ignored"}}}}'
printf '%s' '{answer}' > "$out""#
    ));
    let program = codex.path().join("claude");
    let env = [("CODIFF_CODEX_PATH", program.to_str().unwrap())];
    // No settings, so Codex writes it.
    let mut session = Session::start_env(&repo, &["-w"], None, &env);
    session.wait_for("Writing a walkthrough with codex gpt-6.1-terra: thinking");
    std::fs::write(codex.path().join("go"), "").unwrap();
    session.wait_for("Renames the top function.");

    let args = std::fs::read_to_string(codex.path().join("args")).unwrap();
    for expected in [
        "exec\n",
        "-m\ngpt-6.1-terra\n",
        "-c\nmodel_reasoning_effort=\"medium\"\n",
        "--sandbox\nread-only\n",
        "--ephemeral\n",
        "--json\n",
    ] {
        assert!(args.contains(expected), "{expected:?} in {args}");
    }
    assert!(args.ends_with("\n-\n"), "the prompt comes on stdin: {args}");
    let schema = std::fs::read_to_string(codex.path().join("schema")).unwrap();
    assert!(schema.contains("\"chapters\""), "{schema}");
    let prompt = std::fs::read_to_string(codex.path().join("prompt")).unwrap();
    assert!(prompt.contains("\"id\":\"h1\""));
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_comment_being_written_shows_when_the_terminal_fails() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    let gh_program = gh.path().join("gh");
    let dir = TempDir::new().unwrap();
    let (said, pid) = (dir.path().join("said"), dir.path().join("pid"));
    // codiff draws through a pipe whose reader the test can stop, which fails the next
    // frame as a terminal gone away would.
    let script = r#""$CODIFF" '#7' 2>"$SAID" | sh -c 'echo $$ > "$PID"; exec cat'"#;
    let env = [
        ("CODIFF", env!("CARGO_BIN_EXE_codiff")),
        ("CODIFF_GH_PATH", gh_program.to_str().unwrap()),
        ("SAID", said.to_str().unwrap()),
        ("PID", pid.to_str().unwrap()),
    ];
    let codiff_home = TempDir::new().unwrap();
    let shell = std::path::Path::new("/bin/sh");
    let mut session =
        Session::start_program(shell, &repo, &["-c", script], None, &codiff_home, &env);
    session.wait_for("fn pr() {}");
    session.send(b"jC");
    session.wait_for("Comment on src/app.rs:1");
    session.send(b"Why?");
    session.wait_for("Why?");
    let reader = written_pid(&pid);
    std::process::Command::new("kill").arg(&reader).status().unwrap();
    assert!(stops(&reader));
    session.send(b"!");
    session.wait_exit();
    let said = std::fs::read_to_string(&said).unwrap();
    assert!(said.contains("A comment wasn't sent to GitHub:\nWhy?"), "{said:?}");
}

#[test]
fn quitting_says_when_a_comment_on_its_way_fails() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    std::fs::write(gh.path().join("slow"), "").unwrap();
    std::fs::write(gh.path().join("fail"), "").unwrap();
    let codiff_home = TempDir::new().unwrap();
    let mut session = open_pull_request(&repo, &gh, &codiff_home, &[]);
    session.wait_for("fn pr() {}");
    session.send(b"jC");
    session.wait_for("Comment on src/app.rs:1");
    session.send(b"Why?\r");
    session.wait_for("Sending to GitHub");
    session.send(b"q");
    assert!(session.wait_exit().success());
    let output = String::from_utf8_lossy(&session.output_after_exit()).into_owned();
    // After the terminal is back, not on the review's screen, with the comment to keep.
    let restored = output.rfind("\x1b[?1049l").unwrap();
    let said = &output[restored..];
    assert!(
        said.contains("Could not send to GitHub")
            && said.contains("A comment wasn't sent to GitHub")
            && said.matches("Why?").count() == 1,
        "{said:?}"
    );
}

#[test]
fn quitting_says_when_github_refused_one_of_several_viewed_marks() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    let write = |name: &str, text: &str| std::fs::write(gh.path().join(name), text).unwrap();
    write(
        "files.json",
        r#"[[{"filename":"src/app.rs","status":"modified","patch":"@@ -1 +1 @@\n-a\n+b"},{"filename":"src/two.rs","status":"modified","patch":"@@ -1 +1 @@\n-c\n+d"}]]"#,
    );
    write(
        "diff",
        "diff --git a/src/app.rs b/src/app.rs\n--- a/src/app.rs\n+++ b/src/app.rs\n@@ -1 +1 @@\n-a\n+b\n\
         diff --git a/src/two.rs b/src/two.rs\n--- a/src/two.rs\n+++ b/src/two.rs\n@@ -1 +1 @@\n-c\n+d\n",
    );
    write(
        "viewed.json",
        r#"{"data":{"repository":{"pullRequest":{"headRefOid":"abc123","files":{"nodes":[],"pageInfo":{"endCursor":null,"hasNextPage":false}}}}}}"#,
    );
    // GitHub takes a second over each mark, and refuses the first.
    write("slow", "");
    write("fail", "");
    let codiff_home = TempDir::new().unwrap();
    let mut session = open_pull_request(&repo, &gh, &codiff_home, &[]);
    session.wait_for("▾ src/two.rs");
    session.send(b"v");
    let mutations = gh.path().join("mutations");
    let started = Instant::now();
    while std::fs::read_to_string(&mutations).unwrap_or_default().is_empty()
        && started.elapsed() < TIMEOUT
    {
        std::thread::sleep(Duration::from_millis(20));
    }
    std::fs::remove_file(gh.path().join("fail")).unwrap();
    session.send(b"nv");
    session.wait_until("both marked", |frame| {
        frame.contains("▸ src/app.rs") && frame.contains("▸ src/two.rs")
    });
    session.send(b"q");
    assert!(session.wait_exit().success());
    let output = String::from_utf8_lossy(&session.output_after_exit()).into_owned();
    let restored = output.rfind("\x1b[?1049l").unwrap();
    let said = output[restored..].contains("Could not sync Viewed for src/app.rs");
    assert!(said, "{:?}", &output[restored..]);
}

#[test]
fn quitting_says_when_a_retried_comment_fails_again() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    std::fs::write(gh.path().join("fail"), "").unwrap();
    let codiff_home = TempDir::new().unwrap();
    let mut session = open_pull_request(&repo, &gh, &codiff_home, &[]);
    session.wait_for("fn pr() {}");
    session.send(b"jC");
    session.wait_for("Comment on src/app.rs:1");
    session.send(b"Why?\r");
    session.wait_for("Validation Failed");
    // The retry fails the same way, after the reviewer quit.
    std::fs::write(gh.path().join("slow"), "").unwrap();
    session.send(b"\r");
    session.wait_for("Sending to GitHub");
    session.send(b"q");
    assert!(session.wait_exit().success());
    let output = String::from_utf8_lossy(&session.output_after_exit()).into_owned();
    let restored = output.rfind("\x1b[?1049l").unwrap();
    let said = output[restored..].contains("Could not send to GitHub");
    assert!(said, "{:?}", &output[restored..]);
}

#[test]
fn a_comment_being_written_outlives_the_refresh_a_sent_one_asks_for() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    let stall = gh.path().join("stall-posts");
    std::fs::write(&stall, "").unwrap();
    let codiff_home = TempDir::new().unwrap();
    let mut session = open_pull_request(&repo, &gh, &codiff_home, &[]);
    session.wait_for("fn pr() {}");
    session.send(b"jC");
    session.wait_for("Comment on src/app.rs:1");
    session.send(b"First\r");
    session.wait_for("Sending to GitHub");
    // GitHub has the comment once it is sent, so the refresh sees a changed review.
    std::fs::write(
        gh.path().join("comments.json"),
        r#"[[{"id":1,"user":{"login":"me"},"body":"First","path":"src/app.rs","line":1,"side":"RIGHT"}]]"#,
    )
    .unwrap();
    // A second comment, begun while the first is on its way.
    session.send(b"C");
    session.wait_for("Comment on src/app.rs:1");
    session.send(b"Half written");
    // Writing to the PTY doesn't mean the editor has processed every keystroke.
    session.wait_for("Half written");
    std::fs::remove_file(stall).unwrap();
    let screen = session.wait_until("the first sent", |frame| frame.contains("Comment sent."));
    assert!(screen.contains("Half written"), "{screen}");
    session.send(b"\r");
    let posts = gh.path().join("posts");
    session.wait_until("the second sent", |_| {
        std::fs::read_to_string(&posts).is_ok_and(|posts| posts.contains("Half written"))
    });
    session.send(b"q");
    assert!(session.wait_exit().success());
}

/// An agent that answers "Run N" for its Nth run, the first at once and the others once
/// `go` exists, with gh and the agent set up for pull request 7.
fn pull_request_agent() -> (Repo, TempDir, TempDir, TempDir) {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let claude = fake_claude(
        r#"d=$(dirname "$0")
n=$(( $(cat "$d/count" 2>/dev/null || echo 0) + 1 ))
echo $n > "$d/count"
[ "$n" -gt 1 ] || [ -e "$d/wait" ] && while [ ! -e "$d/go" ]; do sleep 0.05; done
echo "{\"type\":\"result\",\"is_error\":false,\"result\":\"\",\"structured_output\":{\"version\":4,\"kind\":\"narrative\",\"title\":\"T\",\"focus\":\"F.\",\"chapters\":[{\"id\":\"c\",\"title\":\"Core\",\"icon\":\"path\",\"blurb\":\"B.\",\"stops\":[{\"id\":\"s1\",\"title\":\"Run $n\",\"importance\":\"normal\",\"prose\":\"P.\",\"hunkIds\":[\"h1\"]}]}]}}""#,
    );
    (repo, fake_gh(), claude, TempDir::new().unwrap())
}

fn start_pull_request_agent(
    repo: &Repo,
    gh: &TempDir,
    claude: &TempDir,
    state: &TempDir,
) -> Session {
    let (gh, claude) = (gh.path().join("gh"), claude.path().join("claude"));
    let env = [
        ("CODIFF_GH_PATH", gh.to_str().unwrap()),
        ("CODIFF_CLAUDE_PATH", claude.to_str().unwrap()),
    ];
    Session::start_with(repo, &["-w", "#7"], None, state, &env)
}

const ONE_COMMENT: &str = r#"[[{"id":1,"user":{"login":"me"},"body":"First","path":"src/app.rs","line":1,"side":"RIGHT"}]]"#;

#[test]
fn w_opens_a_walkthrough_for_the_selected_commit_or_pull_request() {
    let (repo, gh, claude, home) = pull_request_agent();
    let stall = gh.path().join("stall");
    let gh = gh.path().join("gh");
    let program = claude.path().join("claude");
    let env = [
        ("CODIFF_GH_PATH", gh.to_str().unwrap()),
        ("CODIFF_CLAUDE_PATH", program.to_str().unwrap()),
    ];
    let mut session = Session::start_with(&repo, &[], None, &home, &env);
    session.wait_for("fn top() {}");
    session.send(b"H");
    session.wait_for("base  ·");
    session.send(b"base\r");
    session.wait_for("Commit ");
    session.send(b"w");
    session.wait_for("Run 1");

    session.send(b"P");
    session.wait_for("#7  Name the top");
    session.send(b"\r");
    session.wait_until("the regular PR tree", |frame| {
        frame.contains("fn pr() {}") && frame.contains("w walkthrough")
    });
    session.send(b"ww");
    session.wait_for("Writing a walkthrough");
    std::fs::write(claude.path().join("go"), "").unwrap();
    assert!(session.wait_for("Run 2").contains("PR #7"));
    session.send(b"w");
    session.wait_for("w walkthrough");
    std::fs::write(&stall, "").unwrap();
    session.send(b"r");
    session.wait_for("Refreshing");
    std::fs::remove_file(stall).unwrap();
    session.wait_until("the refreshed tree", |frame| {
        frame.contains("w walkthrough") && !frame.contains("Refreshing")
    });
    session.send(b"w");
    session.wait_for("Run 2");

    session.send(b"H");
    session.wait_for("base  ·");
    session.send(b"base\r");
    session.wait_for("Commit ");
    session.send(b"w");
    session.wait_for("Run 1");
    assert_eq!(std::fs::read_to_string(claude.path().join("count")).unwrap().trim(), "2");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_second_r_while_github_answers_leaves_the_rewrite_it_started() {
    let (repo, gh, claude, state) = pull_request_agent();
    let mut session = start_pull_request_agent(&repo, &gh, &claude, &state);
    session.wait_for("Run 1");
    let stall = gh.path().join("stall");
    std::fs::write(&stall, "").unwrap();
    session.send(b"r");
    session.wait_for("Refreshing");
    session.send(b"r");
    std::fs::remove_file(&stall).unwrap();
    session.wait_for("Writing a walkthrough");
    // The second refresh comes in while the agent writes.
    std::thread::sleep(Duration::from_secs(1));
    std::fs::write(claude.path().join("go"), "").unwrap();
    session.wait_for("Run 2");
    let runs = std::fs::read_to_string(claude.path().join("count")).unwrap();
    assert_eq!(runs.trim(), "2", "the agent at work wasn't started again");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_refresh_that_changes_only_comments_lets_the_agent_finish() {
    let (repo, gh, claude, state) = pull_request_agent();
    std::fs::write(claude.path().join("wait"), "").unwrap();
    let mut session = start_pull_request_agent(&repo, &gh, &claude, &state);
    session.wait_for("Writing a walkthrough");
    session.send(b"jC");
    session.wait_for("Comment on src/app.rs:1");
    std::fs::write(gh.path().join("comments.json"), ONE_COMMENT).unwrap();
    session.send(b"First\r");
    // The refresh after sending shows the comment GitHub has now, and the diff is the same.
    session.wait_for_card("me", "First");
    std::fs::write(claude.path().join("go"), "").unwrap();
    session.wait_for("Run 1");
    let runs = std::fs::read_to_string(claude.path().join("count")).unwrap();
    assert_eq!(runs.trim(), "1", "the agent wasn't started again");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_refresh_keeps_an_agent_rewriting_the_walkthrough_on_screen() {
    let (repo, gh, claude, state) = pull_request_agent();
    let mut session = start_pull_request_agent(&repo, &gh, &claude, &state);
    session.wait_for("Run 1");
    session.send(b"r");
    session.wait_for("Writing a walkthrough");
    std::fs::write(gh.path().join("comments.json"), ONE_COMMENT).unwrap();
    session.send(b"r");
    let screen = session.wait_for_card("me", "First");
    assert!(
        screen.contains("Writing a walkthrough"),
        "the agent's progress still shows:\n{screen}"
    );
    std::fs::write(claude.path().join("go"), "").unwrap();
    session.wait_for("Run 2");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn codiff_answers_keys_while_a_pull_request_refreshes() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    let codiff_home = TempDir::new().unwrap();
    let mut session = open_pull_request(&repo, &gh, &codiff_home, &[]);
    session.wait_for("fn pr() {}");
    let stall = gh.path().join("stall");
    std::fs::write(&stall, "").unwrap();
    session.send(b"r");
    session.wait_for("Refreshing");
    // GitHub is still answering, and the help opens all the same.
    session.send(b"?");
    session.wait_until("the help while refreshing", |frame| {
        frame.contains("Keys ·") && frame.contains("Refreshing")
    });
    session.send(b"?");
    std::fs::remove_file(&stall).unwrap();
    session.wait_until("the refresh done", |frame| {
        frame.contains("fn pr() {}") && !frame.contains("Refreshing")
    });

    // Quitting doesn't wait for GitHub either.
    std::fs::write(&stall, "").unwrap();
    session.send(b"r");
    session.wait_for("Refreshing");
    let quit = Instant::now();
    session.send(b"q");
    assert!(session.wait_exit().success());
    assert!(quit.elapsed() < Duration::from_secs(2), "{:?}", quit.elapsed());
    std::fs::remove_file(&stall).unwrap();
}

#[test]
fn a_mark_made_while_a_pull_request_refreshes_stays() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    let viewed = |nodes: &str| {
        format!(
            r#"{{"data":{{"repository":{{"pullRequest":{{"headRefOid":"abc123","files":{{"nodes":[{nodes}],"pageInfo":{{"endCursor":null,"hasNextPage":false}}}}}}}}}}}}"#
        )
    };
    std::fs::write(gh.path().join("viewed.json"), viewed("")).unwrap();
    let codiff_home = TempDir::new().unwrap();
    let mut session = open_pull_request(&repo, &gh, &codiff_home, &[]);
    session.wait_for("[ ] Viewed");
    // The refresh reads what GitHub has viewed, and then stalls.
    let stall = gh.path().join("stall");
    std::fs::write(&stall, "").unwrap();
    session.send(b"r");
    session.wait_for("Refreshing");
    let calls = gh.path().join("calls");
    let started = Instant::now();
    while std::fs::read_to_string(&calls).unwrap_or_default().matches("viewerViewedState").count()
        < 2
    {
        assert!(started.elapsed() < TIMEOUT, "the refresh never read what was viewed");
        std::thread::sleep(Duration::from_millis(20));
    }
    // The reviewer marks the file once the refresh has read what GitHub had viewed, and
    // GitHub takes the mark.
    session.send(b"v");
    session.wait_for("[✓] Viewed");
    let mutations = gh.path().join("mutations");
    let started = Instant::now();
    while std::fs::read_to_string(&mutations).unwrap_or_default().is_empty() {
        assert!(started.elapsed() < TIMEOUT, "the mark never reached GitHub");
        std::thread::sleep(Duration::from_millis(20));
    }
    std::fs::write(
        gh.path().join("viewed.json"),
        viewed(r#"{"path":"src/app.rs","viewerViewedState":"VIEWED"}"#),
    )
    .unwrap();
    std::fs::remove_file(&stall).unwrap();
    // The reading from before the mark doesn't undo it.
    let screen = session.wait_until("the refresh done", |frame| !frame.contains("Refreshing"));
    assert!(screen.contains("[✓] Viewed"), "{screen}");
    std::thread::sleep(Duration::from_millis(500));
    assert!(session.contents().contains("[✓] Viewed"), "{}", session.contents());
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_refresh_asked_for_while_another_is_read_runs_without_a_key() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    let codiff_home = TempDir::new().unwrap();
    let mut session = open_pull_request(&repo, &gh, &codiff_home, &[]);
    session.wait_for("fn pr() {}");
    let stall = gh.path().join("stall");
    std::fs::write(&stall, "").unwrap();
    session.send(b"r");
    session.wait_for("Refreshing");
    // A second refresh is asked for while the first is read.
    session.send(b"r");
    std::fs::remove_file(&stall).unwrap();
    // Opening and two refreshes read the comments three times, with no other key.
    let calls = gh.path().join("calls");
    let started = Instant::now();
    while std::fs::read_to_string(&calls).unwrap_or_default().matches("/comments?").count() < 3 {
        assert!(started.elapsed() < Duration::from_secs(5), "the second refresh waits for a key");
        std::thread::sleep(Duration::from_millis(20));
    }
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_cached_walkthrough_opens_as_a_walkthrough_file() {
    let repo = review();
    let cache = TempDir::new().unwrap();
    // The agent names its hunk by the prompt's alias.
    let claude = fake_claude(
        r#"echo "{\"type\":\"result\",\"is_error\":false,\"result\":\"\",\"structured_output\":{\"version\":4,\"kind\":\"narrative\",\"title\":\"T\",\"focus\":\"F.\",\"chapters\":[{\"id\":\"c\",\"title\":\"Core\",\"icon\":\"path\",\"blurb\":\"B.\",\"stops\":[{\"id\":\"s1\",\"title\":\"Cached stop\",\"importance\":\"normal\",\"prose\":\"P.\",\"hunkIds\":[\"h1\"],\"notes\":[{\"hunkId\":\"h1\",\"body\":\"A note.\"}]}]}]}}""#,
    );
    let program = claude.path().join("claude");
    let env = [("CODIFF_CLAUDE_PATH", program.to_str().unwrap())];
    let mut session = Session::start_with(&repo, &["-w"], None, &cache, &env);
    session.wait_for("Cached stop");
    session.send(b"q");
    assert!(session.wait_exit().success());

    // The desktop opens the terminal's document and regenerates it. The next terminal
    // must prefer that result over its existing private cache.
    let output = std::process::Command::new("node").args(["-e", r#"
        const assert = require('node:assert/strict');
        const cache = require('./electron/review-state.cjs');
        const {readRepositoryState} = require('./electron/git-state.cjs');
        const {normalizeNarrativeWalkthrough} = require('./electron/narrative-walkthrough.cjs');
        (async () => {
            const state = await readRepositoryState(process.argv[1], undefined, {showWhitespace:false});
            const key = cache.walkthroughKey(state, 'claude', 'sonnet');
            const document = cache.readSharedWalkthrough(key);
            assert.equal(document?.chapters[0].stops[0].title, 'Cached stop');
            assert.equal(cache.readSharedWalkthrough(cache.walkthroughKey(state,'claude','sonnet',undefined,'other')), undefined);
            const walkthrough = normalizeNarrativeWalkthrough(document, state.files, state);
            walkthrough.chapters[0].stops[0].title = 'Desktop stop';
            cache.writeSharedWalkthrough(key, walkthrough);
        })().catch(e => {console.error(e); process.exitCode=1;});
    "#]).arg(repo.path()).env("CODIFF_CONFIG_DIR", cache.path())
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../..")).output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let mut session = Session::start_with(&repo, &["-w"], None, &cache, &env);
    session.wait_for("Desktop stop");
    session.send(b"q");
    assert!(session.wait_exit().success());

    // As in Codiff, the cache names hunks by their real ids, so it opens as a file too.
    let cached = std::fs::read_dir(cache.path().join("terminal/walkthroughs"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let text = std::fs::read_to_string(&cached).unwrap();
    assert!(!text.contains("\"h1\""), "{text}");
    let mut session =
        Session::start(&repo, &["--walkthrough-file", cached.to_str().unwrap()], None);
    session.wait_until("the cached walkthrough with its note", |frame| {
        frame.contains("Cached stop") && frame.contains("A note.")
    });
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_pull_request_whose_comments_cant_be_read_fails_at_once() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    std::fs::write(gh.path().join("fail-comments"), "").unwrap();
    // Which threads are resolved is optional, and doesn't hold the failure up.
    std::fs::write(gh.path().join("stall-threads"), "").unwrap();
    let codiff_home = TempDir::new().unwrap();
    let started = Instant::now();
    let mut session = open_pull_request(&repo, &gh, &codiff_home, &[]);
    assert!(!session.wait_exit().success());
    assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
    assert!(session.contents().contains("Not Found"), "{}", session.contents());
    std::fs::remove_file(gh.path().join("stall-threads")).unwrap();
}

#[test]
fn a_change_made_while_the_review_is_read_again_shows_without_a_key() {
    let repo = review();
    // A git that reads diffs slowly while `slow` exists, longer than the watcher's look.
    let tools = TempDir::new().unwrap();
    let real = String::from_utf8(
        std::process::Command::new("sh").args(["-c", "command -v git"]).output().unwrap().stdout,
    )
    .unwrap();
    let slow = tools.path().join("slow");
    std::fs::write(
        tools.path().join("git"),
        format!(
            "#!/bin/sh\ncase \"$*\" in *' diff '*) [ -e '{}' ] && sleep 4 ;; esac\nexec '{}' \"$@\"\n",
            slow.display(),
            real.trim()
        ),
    )
    .unwrap();
    std::fs::set_permissions(
        tools.path().join("git"),
        std::os::unix::fs::PermissionsExt::from_mode(0o755),
    )
    .unwrap();
    let path = format!("{}:{}", tools.path().display(), std::env::var("PATH").unwrap());
    let mut session = Session::start_env(&repo, &[], None, &[("PATH", &path)]);
    session.wait_for("fn top() {}");
    std::fs::write(&slow, "").unwrap();
    session.send(b"r");
    session.wait_for("Refreshing");
    // Changed after the refresh's watcher looked, and before its reading is in.
    std::thread::sleep(Duration::from_millis(500));
    repo.write("README.md", "# changed while reading\n");
    session.wait_until("the refresh done", |frame| !frame.contains("Refreshing"));
    std::fs::remove_file(&slow).unwrap();
    session.wait_for("Local changes detected");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_stopped_agent_stops_what_it_started() {
    let repo = review();
    // Started without exec, so the agent's work runs in a process of its own.
    let claude = fake_claude(
        r#"d=$(dirname "$0")
n=$(( $(cat "$d/count" 2>/dev/null || echo 0) + 1 ))
echo $n > "$d/count"
sleep 30 & echo $! > "$d/worker-$n"; wait"#,
    );
    let mut session = start_generating(&repo, &claude, None);
    session.wait_for("Writing a walkthrough");
    let first = written_pid(&claude.path().join("worker-1"));
    repo.write("src/app.rs", replace_line(&lines(200), 3, "fn renamed() {}"));
    session.wait_for("Local changes detected");
    session.send(b"r");
    written_pid(&claude.path().join("worker-2"));
    assert!(stops(&first), "the stopped agent's work runs on");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn an_agent_that_leaves_something_running_is_done_once_it_answers() {
    let repo = review();
    let answer = RENAME;
    // The process left behind holds the agent's output open.
    let claude = fake_claude(&format!(
        "sleep 30 &\necho '{{\"type\":\"result\",\"is_error\":false,\"result\":\"\",\"structured_output\":{answer}}}'"
    ));
    let mut session = start_generating(&repo, &claude, None);
    session.wait_for("Name the top");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

/// `text` as a terminal sends a paste once codiff asks for pastes to be marked.
fn paste(text: &[u8]) -> Vec<u8> {
    [b"\x1b[200~", text, b"\x1b[201~"].concat()
}

#[test]
fn pasted_lines_go_into_the_text_box() {
    let repo = review();
    let mut session = Session::start(&repo, &[], None);
    session.wait_for("fn top() {}");
    session.send(b"jc");
    session.wait_for("Comment on src/app.rs:");
    session.send(&paste(b"First line\r\nq"));
    session.wait_for("First line");
    session.send(b"\r");
    let screen = session.wait_for_draft("First line");
    let lines: Vec<&str> = screen.lines().collect();
    let first = lines.iter().position(|line| line.contains("┃ First line")).unwrap();
    assert!(lines[first + 1].contains("┃ q"), "the pasted line break stays: {screen}");
    session.send(b"q");
    assert!(session.wait_exit().success());
    let output = String::from_utf8_lossy(&session.output_after_exit()).into_owned();
    assert!(output.contains("\x1b[?2004h"), "codiff asks for pastes to be marked");
}

#[test]
fn a_paste_outside_the_text_box_does_nothing() {
    let repo = review();
    let mut session = Session::start(&repo, &[], None);
    session.wait_for("fn top() {}");
    session.send(&paste(b"q"));
    session.send(b"?");
    session.wait_for("Keys \u{b7}");
    session.send(b"?q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_mark_is_refused_once_the_pull_request_has_new_changes() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    std::fs::write(
        gh.path().join("viewed.json"),
        r#"{"data":{"repository":{"pullRequest":{"headRefOid":"abc123","files":{"nodes":[],"pageInfo":{"endCursor":null,"hasNextPage":false}}}}}}"#,
    )
    .unwrap();
    let codiff_home = TempDir::new().unwrap();
    let mut session = open_pull_request(&repo, &gh, &codiff_home, &[]);
    session.wait_for("[ ] Viewed");
    // The author pushes after the review was read.
    let pull = std::fs::read_to_string(gh.path().join("pull.json")).unwrap();
    std::fs::write(gh.path().join("pull.json"), pull.replace("abc123", "def456")).unwrap();
    session.send(b"v");
    session.wait_for("The pull request has new changes");
    session.wait_for("[ ] Viewed");
    assert!(
        std::fs::read_to_string(gh.path().join("mutations")).unwrap_or_default().is_empty(),
        "nothing went to GitHub"
    );
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn comments_paste_into_the_agent_rex_finds() {
    let (mut session, rex) =
        send_comments_in_rex(r#"[{"block":"block:agent","agent":"Claude Code"}]"#, "0");
    session.wait_for("Pasted 1 comment into Claude Code, to send from there.");
    let asked = read_json(&rex.path().join("asked"));
    assert_eq!(asked["from"], "block:from");
    assert_eq!(asked["own"], "block:own");
    let sent = read_json(&rex.path().join("input"));
    assert_eq!(sent["block"], "block:agent");
    let text = sent["text"].as_str().unwrap();
    assert!(text.starts_with("# Address these Review Comments\n\n1. **src/app.rs**"), "{text}");
    assert!(text.ends_with("\n\n   Why?"), "{text}");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn returning_to_the_terminal_retries_a_failed_draft_deletion() {
    let repo = review();
    let mut session = Session::start(&repo, &[], None);
    session.wait_for("fn top() {}");
    session.send(b"jcRemove me\r");
    session.wait_for_draft("Remove me");
    let db = fail_draft_deletes(&session);
    session.send(b"jd");
    session.wait_for("Could not save drafts");
    db.execute_batch("DROP TRIGGER fail_delete").unwrap();
    session.send(b"\x1b[I");
    session.wait_until("the draft deletion saved on focus", |_| {
        db.query_row("SELECT NOT EXISTS (SELECT 1 FROM drafts)", [], |r| r.get(0)).unwrap()
    });
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_conflicting_deletion_keeps_the_other_edit_out_of_local_comments() {
    let repo = review();
    let mut session = Session::start(&repo, &[], None);
    session.wait_for("fn top() {}");
    session.send(b"jcOriginal\r");
    session.wait_for_draft("Original");
    let db = rusqlite::Connection::open(session.codiff_home.join("review-state.sqlite")).unwrap();
    db.execute("UPDATE drafts SET document=json_set(document, '$.body', 'Other edit')", [])
        .unwrap();
    session.send(b"jd");
    session.wait_for("Draft changed in another review");
    session.send(b"\x1b[IgnjcNew comment\r");
    let screen = session.wait_for_draft("New comment");
    assert!(!screen.contains("Other edit"), "{screen}");
    session.send(b"m");
    assert!(session.wait_exit().success());
    let output = String::from_utf8_lossy(&session.output_after_exit()).into_owned();
    let (_, comments) = output.rsplit_once("# Address these Review Comments").unwrap();
    assert!(comments.contains("New comment") && !comments.contains("Other edit"), "{comments}");
    let mut bodies =
        db.prepare("SELECT json_extract(document, '$.body') FROM drafts ORDER BY rowid").unwrap();
    let bodies = bodies
        .query_map([], |r| r.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(bodies, ["Other edit", "New comment"]);
}

#[test]
fn a_pending_deletion_does_not_hide_another_windows_edit() {
    let repo = review();
    let mut session = Session::start(&repo, &[], None);
    let db = pending_deletion(&mut session);
    db.execute(
        "UPDATE drafts SET document=json_set(document, '$.body', 'Corrected text')
         WHERE json_extract(document, '$.body')='Old text'",
        [],
    )
    .unwrap();
    session.send(b"\x1b[I");
    // Deletion still fails, but the other draft must update immediately.
    session.wait_for_draft("Corrected text");
    db.execute_batch("DROP TRIGGER fail_delete").unwrap();
    session.send(b"m");
    assert!(session.wait_exit().success());
    let output = String::from_utf8_lossy(&session.output_after_exit()).into_owned();
    let (_, sent) = output.rsplit_once("# Address these Review Comments").unwrap();
    assert!(
        sent.contains("Corrected text")
            && !sent.contains("Old text")
            && !sent.contains("Remove me"),
        "{sent}"
    );
}

#[test]
fn retrying_a_deletion_does_not_resend_a_draft_deleted_in_another_window() {
    let repo = review();
    let mut session = Session::start(&repo, &[], None);
    let db = pending_deletion(&mut session);
    db.execute_batch(
        "DROP TRIGGER fail_delete;
         DELETE FROM drafts WHERE json_extract(document, '$.body')='Old text';",
    )
    .unwrap();
    session.send(b"\x1b[I");
    session.wait_until("both deletions saved", |_| {
        db.query_row("SELECT NOT EXISTS (SELECT 1 FROM drafts)", [], |r| r.get(0)).unwrap()
    });
    session.send(b"gnjcFresh comment\rm");
    assert!(session.wait_exit().success());
    let output = String::from_utf8_lossy(&session.output_after_exit()).into_owned();
    let (_, sent) = output.rsplit_once("# Address these Review Comments").unwrap();
    assert!(
        sent.contains("Fresh comment") && !sent.contains("Old text") && !sent.contains("Remove me"),
        "{sent}"
    );
}

fn pending_deletion(session: &mut Session) -> rusqlite::Connection {
    session.wait_for("fn top() {}");
    session.send(b"jcOld text\r");
    session.wait_for_draft("Old text");
    session.send(b"jjjcRemove me\r");
    session.wait_for_draft("Remove me");
    let db = fail_draft_deletes(session);
    session.send(b"jd");
    session.wait_for("Could not save drafts");
    db
}

fn fail_draft_deletes(session: &Session) -> rusqlite::Connection {
    let db = rusqlite::Connection::open(session.codiff_home.join("review-state.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER fail_delete BEFORE DELETE ON drafts BEGIN SELECT RAISE(ABORT, 'busy'); END;",
    )
    .unwrap();
    db
}

#[test]
fn refreshing_does_not_resend_a_draft_whose_deletion_could_not_be_saved() {
    let repo = review();
    let (rex, program) = fake_program("rex", r#"echo '[{"block":"block:agent","agent":"Pi"}]'"#);
    let env = [("CODIFF_REX_PATH", program.as_str()), ("REX_BLOCK", "block:own")];
    let mut session = Session::start_env(&repo, &["--from-block", "block:from"], None, &env);
    session.wait_for("fn top() {}");
    session.send(b"jjjcFirst comment\rm");
    session.wait_for("Pasted 1 comment into Pi");
    let db = fail_draft_deletes(&session);
    session.send(b"jd");
    session.wait_for("Could not save drafts");
    repo.write("src/app.rs", replace_line(&lines(200), 3, "fn fixed() {}"));
    session.send(b"r");
    session.wait_for("fn fixed() {}");
    db.execute_batch("DROP TRIGGER fail_delete").unwrap();
    session.send(b"gnjcSecond comment\rm");
    session.wait_for("into Pi");
    let sent = read_json(&rex.path().join("input"));
    let text = sent["text"].as_str().unwrap();
    assert!(text.contains("Second comment") && !text.contains("First comment"), "{text}");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn comments_on_their_way_go_once() {
    let (mut session, rex) =
        send_comments_in_rex(r#"[{"block":"block:agent","agent":"Claude Code"}]"#, "1");
    session.send(b"m");
    session.wait_for("Still sending the comments.");
    session.wait_for("Pasted 1 comment into Claude Code");
    session.send(b"q");
    assert!(session.wait_exit().success());
    let pastes = std::fs::read_to_string(rex.path().join("pastes")).unwrap();
    assert_eq!(pastes.lines().count(), 1);
}

#[test]
fn codiff_says_where_comments_went_when_it_quits_first() {
    let (mut session, _rex) = send_comments_in_rex("{}", "1");
    session.send(b"q");
    assert!(session.wait_exit().success());
    let output = String::from_utf8_lossy(&session.output_after_exit()).into_owned();
    assert!(output.contains("codiff: No agent runs in this repository in Rex."));
}

#[test]
fn a_style_switched_with_s_stays_when_other_settings_change() {
    let repo = review();
    let mut session = Session::start(&repo, &[], Some(r#"{"settings": {"theme": "dark"}}"#));
    session.wait_for("fn top() {}");
    session.send(b"s");
    session.wait_for("unified");
    std::fs::write(session.config_file(), r#"{"settings": {"theme": "light"}}"#).unwrap();
    let screen = session.wait_for("Settings applied.");
    assert!(screen.lines().next().unwrap().contains("unified"), "{screen}");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn the_settings_apply_as_they_change_but_not_as_the_app_saves_its_own() {
    let repo = review();
    let mut session = Session::start(&repo, &[], Some(r#"{"settings": {"theme": "dark"}}"#));
    session.wait_for("fn top() {}");
    let write = |text: &str| std::fs::write(session.config_file(), text).unwrap();
    // The settings are checked every second, so two seconds let a change come in.
    let settle = || std::thread::sleep(Duration::from_secs(2));

    // The app saves what only it reads, and mid-write the file may be empty.
    write(r#"{"settings": {"theme": "dark", "lastRepositoryPath": "/work"}}"#);
    settle();
    write("");
    settle();
    assert!(!session.contents().contains("Settings applied."), "{}", session.contents());

    write(r#"{"settings": {"theme": "blue", "diffStyle": 1}, "terminal": {"keys": {"quit": 3}}}"#);
    session.wait_for("Settings not applied:");
    write(r#"{"settings": {"diffStyle": "unified"}, "terminal": {"keys": {"quit": "x"}}}"#);
    let screen = session.wait_for("Settings applied.");
    assert!(screen.lines().next().unwrap().contains("unified"), "{screen}");
    session.send(b"x");
    assert!(session.wait_exit().success());
}

#[test]
fn an_agent_the_terminal_does_not_run_yet_is_said_so() {
    let repo = review();
    let config = r#"{"settings": {"agentBackend": "future"}}"#;
    let mut session = Session::start(&repo, &[], Some(config));
    session.wait_for("The terminal doesn't run future yet");
    session.send(b"q");
    assert!(session.wait_exit().success());
    // An agent picked on the command line is the one that runs.
    let mut session = Session::start(&repo, &["--agent", "pi"], Some(config));
    let screen = session.wait_for("fn top() {}");
    assert!(!screen.contains("doesn't run future"), "{screen}");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn settings_wait_for_the_text_being_written() {
    let repo = review();
    let mut session = Session::start(&repo, &[], None);
    session.wait_for("fn top() {}");
    session.send(b"jc");
    session.wait_for("Comment on src/app.rs:");
    session.send(b"Why?");
    std::fs::create_dir_all(session.config_file().parent().unwrap()).unwrap();
    std::fs::write(session.config_file(), r#"{"settings": {"theme": "light"}}"#).unwrap();
    // The settings are checked every second, so two seconds let them come in.
    std::thread::sleep(Duration::from_secs(2));
    session.send(b"\r");
    session.wait_for_draft("Why?");
    session.wait_for("Settings applied.");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn codiff_run_in_rex_opens_in_a_pane_of_its_own() {
    let repo = review();
    let (rex, program) = fake_program("rex", "");
    let opened = std::process::Command::new(env!("CARGO_BIN_EXE_codiff"))
        .args(["-w", "pr", "it's mine"])
        .current_dir(repo.path())
        .env("REX_BLOCK", "block:shell")
        .env("CODIFF_REX_PATH", &program)
        .output()
        .unwrap();
    assert!(opened.status.success(), "{opened:?}");
    let args = std::fs::read_to_string(rex.path().join("args")).unwrap();
    let args: Vec<&str> = args.lines().collect();
    assert_eq!(args[..2], ["do", "codiff_open"]);
    assert!(args.contains(&"target=-w pr 'it'\\''s mine'"), "{args:?}");
    let cwd = format!("cwd={}", repo.path().canonicalize().unwrap().display());
    assert!(args.contains(&cwd.as_str()), "{args:?}");
}

#[test]
fn codiff_opens_here_when_asked_or_when_rex_cant_open_it() {
    let repo = review();
    let (rex, program) = fake_program("rex", "exit 1");
    let env = [("CODIFF_REX_PATH", program.as_str()), ("REX_BLOCK", "block:shell")];
    let mut session = Session::start_env(&repo, &[], None, &env);
    session.wait_for("fn top() {}");
    session.send(b"q");
    assert!(session.wait_exit().success());
    std::fs::remove_file(rex.path().join("args")).unwrap();

    let mut session = Session::start_env(&repo, &["--here"], None, &env);
    session.wait_for("fn top() {}");
    session.send(b"q");
    assert!(session.wait_exit().success());
    assert!(!rex.path().join("args").exists(), "Rex wasn't asked");
}

#[test]
fn comments_go_to_the_agent_chosen_among_several() {
    let (mut session, rex) = send_comments_in_rex(
        r#"[{"block":"block:pi","agent":"Pi"},{"block":"block:codex","agent":"Codex"}]"#,
        "0",
    );
    session.wait_for("Send 1 comment to");
    session.send(b"2");
    session.wait_for("Pasted 1 comment into Codex");
    assert_eq!(read_json(&rex.path().join("input"))["block"], "block:codex");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn comments_with_no_agent_in_rex_stay() {
    let (mut session, _rex) = send_comments_in_rex("{}", "0");
    session.wait_for("No agent runs in this repository in Rex.");
    session.wait_for_draft("Why?");
    session.send(b"q");
    assert!(session.wait_exit().success());
}

#[test]
fn a_link_in_a_comment_opens_from_the_terminal() {
    let repo = review();
    repo.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    let gh = fake_gh();
    std::fs::write(
        gh.path().join("comments.json"),
        r#"[[{"id":1,"user":{"login":"alice"},"body":"See [the repro](https://e.com/r).","path":"src/app.rs","line":2,"side":"RIGHT"}]]"#,
    )
    .unwrap();
    let codiff_home = TempDir::new().unwrap();
    let mut session = open_pull_request(&repo, &gh, &codiff_home, &[]);
    session.wait_for_card("alice", "See the repro.");
    session.send(b"q");
    assert!(session.wait_exit().success());
    let output = String::from_utf8_lossy(&session.output_after_exit()).into_owned();
    let opened = output.find("\x1b]8;;https://e.com/r\x1b\\").expect("the link opens");
    let text = opened + output[opened..].find("the repro").expect("its text follows");
    assert!(output[text..].contains("\x1b]8;;\x1b\\"), "{output:?}");
}

/// Writes a comment in a review opened from `block:from` in a stand-in for Rex, which
/// finds the `agents` its script's `codiff_agents` gives after `seconds`, and sends
/// them with `m`. Each paste adds a line to the stand-in's `pastes`.
fn send_comments_in_rex(agents: &str, seconds: &str) -> (Session, TempDir) {
    let repo = review();
    let body = format!(
        "dir=\"$(dirname \"$0\")\"; case \"$*\" in *codiff_agents*) cp \"$dir/input\" \"$dir/asked\"; sleep {seconds}; echo '{agents}';; *) echo >> \"$dir/pastes\"; echo '{{}}';; esac"
    );
    let (rex, program) = fake_program("rex", &body);
    let env = [("CODIFF_REX_PATH", program.as_str()), ("REX_BLOCK", "block:own")];
    let args = ["--from-block", "block:from"];
    let session = Session::start_with(&repo, &args, None, &TempDir::new().unwrap(), &env);
    session.wait_for("fn top() {}");
    session.send(b"jc");
    session.wait_for("Comment on src/app.rs:");
    session.send(b"Why?\r");
    session.wait_for_draft("Why?");
    session.wait_for("m send comments");
    session.send(b"m");
    (session, rex)
}

fn read_json(path: &std::path::Path) -> serde_json::Value {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

#[test]
fn a_pr_only_generated_rule_uses_the_fetched_head_and_leaves_the_checkout_alone() {
    let remote = Repo::new();
    remote.write(".gitattributes", "src/app.rs linguist-generated\n");
    let head = remote.commit_all("Generated on the PR branch");
    remote.git(&["update-ref", "refs/pull/7/head", &head]);
    let repo = review();
    repo.write(".gitattributes", "src/app.rs -linguist-generated\n");
    let url = "https://github.com/owner/repo.git";
    repo.git(&["remote", "add", "origin", url]);
    repo.git(&["config", &format!("url.{}.insteadOf", remote.path().display()), url]);
    let gh = fake_gh();
    let metadata = gh.path().join("pull.json");
    let original = std::fs::read_to_string(&metadata).unwrap();
    std::fs::write(metadata, original.replace("abc123", &head)).unwrap();
    std::fs::write(gh.path().join("diff"),
        "diff --git a/src/app.rs b/src/app.rs\n--- a/src/app.rs\n+++ b/src/app.rs\n@@ -1 +1 @@\n-a\n+b\n@@ -20 +20 @@\n-c\n+d\n").unwrap();
    let config = TempDir::new().unwrap();
    let document = config.path().join("walkthrough.json");
    let check =
        |hunk| {
            std::fs::write(&document, serde_json::json!({ "chapters":[{"id":"c","stops":[{
            "id":"s","hunkIds":[format!("src/app.rs:pull-request:7:h{hunk}")],"prose":"Read it."
        }]}]}).to_string()).unwrap();
            std::process::Command::new(env!("CARGO_BIN_EXE_codiff"))
                .args(["--here", "--check", "--walkthrough-file"])
                .arg(&document)
                .arg("https://github.com/owner/repo/pull/7")
                .current_dir(repo.path())
                .env("CODIFF_CONFIG_DIR", config.path())
                .env("CODIFF_GH_PATH", gh.path().join("gh"))
                .output()
                .unwrap()
        };
    let first = check(1);
    assert!(first.status.success(), "{}", String::from_utf8_lossy(&first.stderr));
    assert_eq!(repo.git(&["rev-parse", "refs/codiff/pull-requests/7/head"]).trim(), head);
    let second = check(2);
    assert!(
        !second.status.success()
            && String::from_utf8_lossy(&second.stderr).contains("Unresolved hunk ids")
    );
    assert_eq!(
        std::fs::read_to_string(repo.path().join(".gitattributes")).unwrap(),
        "src/app.rs -linguist-generated\n"
    );
    repo.git(&["diff", "--cached", "--quiet"]);
}

#[test]
fn default_view_only_applies_to_bare_codiff_in_either_interface() {
    let home = TempDir::new().unwrap();
    let launch = |args: &[&str]| {
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_codiff"))
            .env("CODIFF_CONFIG_DIR", home.path())
            .env("CODIFF_APP_PATH", "/bin/echo")
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8(output.stdout).unwrap().trim_end().to_owned()
    };
    assert_eq!(launch(&[]), "");
    assert_eq!(launch(&["-i"]), "-i");
    std::fs::write(
        home.path().join("codiff.jsonc"),
        r#"{"settings":{"interface":"app", "defaultView":"inbox",}}"#,
    )
    .unwrap();
    assert_eq!(launch(&[]), "--inbox");
    assert_eq!(launch(&["--app"]), "");
    assert_eq!(launch(&["."]), ".");
    assert_eq!(launch(&["pr", "1312"]), "pr 1312");
    assert_eq!(launch(&["-w"]), "-w");
    assert_eq!(launch(&["-i"]), "-i");

    let repo = review();
    let config = r#"{"settings":{"interface":"tui","defaultView":"inbox"}}"#;
    let mut inbox = Session::start(&repo, &[], Some(config));
    inbox.wait_for("Subscribe to owner/repo");
    inbox.send(b"q");
    assert!(inbox.wait_exit().success());
    let mut local = Session::start(&repo, &["."], Some(config));
    local.wait_for("fn top() {}");
    local.send(b"q");
    assert!(local.wait_exit().success());
}

#[test]
fn inbox_starts_from_the_interface_preference_and_persists_subscriptions() {
    let repo = review();
    let mut session = Session::start(&repo, &["-i"], Some(r#"{"settings":{"interface":"tui"}}"#));
    session.wait_for("Subscribe to owner/repo");
    session.send(b"+org/project\r");
    session.wait_for("Subscribed.");
    session.send(b"b");
    session.wait_for("org/project");
    session.send(b"\x03");
    assert!(session.wait_exit().success());
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_codiff"))
        .env("CODIFF_CONFIG_DIR", &session.codiff_home)
        .env("CODIFF_APP_PATH", "/usr/bin/false")
        .env("PATH", "")
        .args(["inbox", "list", "--json"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let state: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(state["subscriptions"], serde_json::json!([{"repo":"org/project"}]));
}

#[test]
fn inbox_returns_to_the_same_local_review() {
    let repo = review();
    let mut session = Session::start(&repo, &[], None);
    session.wait_for("fn top() {}");
    session.send(b"I");
    session.wait_for("Subscribe to owner/repo");
    session.send(b"q");
    session.wait_for("fn top() {}");
    session.send(b"q");
    assert!(session.wait_exit().success());
}
