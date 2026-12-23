use std::path::PathBuf;

use clap::Parser;

use crate::agent::Agent;
use crate::config::Config;

/// Review Git changes in the terminal, with narrative LLM walkthroughs.
#[derive(Debug, Parser)]
#[command(
    name = "codiff",
    after_help = "Use --web for a private local browser review.",
    version,
    // An option given again, such as by Rex's action and then the words typed, takes its
    // last value.
    disable_version_flag = true,
    args_override_self = true
)]
pub struct Cli {
    /// What to review: a repository path, a commit, a branch, a `base..head` range,
    /// or a pull request as `pr 75`, `#75`, or a URL. Defaults to local changes.
    #[arg(value_name = "TARGET")]
    pub target: Vec<String>,

    /// Open the Inbox. Use 'codiff inbox --help' for noninteractive commands.
    #[arg(short='i',long, conflicts_with_all=["target","commit","branch","walkthrough","walkthrough_file"])]
    pub inbox: bool,

    /// Use a named Git remote for a numbered pull request.
    #[arg(long, value_name = "NAME", conflicts_with_all = ["commit", "branch", "inbox"])]
    pub remote: Option<String>,

    /// Open the terminal for this review.
    #[arg(short = 't', long, visible_alias = "terminal")]
    pub tui: bool,

    /// Open the desktop app for this review.
    #[arg(short = 'a', long)]
    pub app: bool,

    /// Show the version number and exit.
    #[arg(short = 'v', short_alias = 'V', long, action = clap::ArgAction::Version)]
    pub version: Option<bool>,

    /// Review a specific commit in the optional repository path.
    #[arg(long, value_name = "REF", conflicts_with = "branch")]
    pub commit: Option<String>,

    /// Review the current branch against a target branch, including local changes.
    #[arg(long, value_name = "REF")]
    pub branch: Option<String>,

    /// Start an LLM walkthrough; use HEAD when there are no local changes.
    #[arg(short, long)]
    pub walkthrough: bool,

    /// Start an LLM walkthrough when the walkthrough setting is on. Rex's toggle passes it.
    #[arg(long, hide = true)]
    pub by_setting: bool,

    /// Open a pre-authored narrative walkthrough JSON file.
    #[arg(long, value_name = "PATH")]
    pub walkthrough_file: Option<PathBuf>,

    /// Acknowledge the skill handoff once this pane has checked the walkthrough.
    #[arg(long, hide = true, requires = "walkthrough_file", conflicts_with = "check")]
    pub walkthrough_result_file: Option<PathBuf>,

    /// Check that the walkthrough file fits the diff, and exit.
    #[arg(long, requires = "walkthrough_file")]
    pub check: bool,

    /// Open in this terminal, rather than in a pane of its own when run in Rex.
    #[arg(long)]
    pub here: bool,

    /// The Rex block codiff was opened from, which takes its comments when an agent runs
    /// there. Rex's actions pass it.
    #[arg(long, value_name = "BLOCK", hide = true)]
    pub from_block: Option<String>,

    /// Print what Rex's palette offers to review here, as JSON, and exit. Rex's toggle
    /// runs it.
    #[arg(long, exclusive = true, hide = true)]
    pub targets: bool,

    /// Set up Rex's actions to run this launcher, and exit. `codiff setup rex` runs it.
    #[arg(long, value_name = "LAUNCHER", exclusive = true, hide = true)]
    pub setup_rex: Option<PathBuf>,

    /// Remove Rex's actions, and exit. `codiff setup rex --remove` runs it.
    #[arg(long, exclusive = true, hide = true)]
    pub remove_rex: bool,

    /// Print how to write a walkthrough file, with its JSON schema, and exit.
    #[arg(long, exclusive = true)]
    pub walkthrough_guide: bool,

    /// Override the agent backend for this session.
    #[arg(long, value_enum)]
    pub agent: Option<Agent>,

    #[command(flatten)]
    pub handoff: Handoff,
}

#[derive(Debug, Default, clap::Args)]
pub struct Handoff {
    /// Seed a walkthrough with context from this JSON file.
    #[arg(long)]
    pub walkthrough_context: Option<PathBuf>,
    /// Read the conversation for the walkthrough from this Codex session.
    #[arg(long)]
    codex_session: Option<String>,
    /// Read the conversation for the walkthrough from this Claude Code session.
    #[arg(long)]
    claude_session: Option<String>,
    /// Read the conversation for the walkthrough from this OpenCode session.
    #[arg(long)]
    opencode_session: Option<String>,
    /// Read the conversation for the walkthrough from this Pi session.
    #[arg(long)]
    pi_session: Option<String>,
    /// Read the conversation for the walkthrough from this Antigravity session.
    #[arg(long)]
    agy_session: Option<String>,
    #[arg(long, hide = true)]
    agy_data_dir: Option<PathBuf>,
    #[arg(long, hide = true)]
    pub agy_executable_path: Option<PathBuf>,
}

impl Handoff {
    pub fn apply(&self, settings: &mut crate::agent::Settings) {
        settings.session = match settings.agent {
            Agent::Codex => &self.codex_session,
            Agent::Claude => &self.claude_session,
            Agent::Opencode => &self.opencode_session,
            Agent::Pi => &self.pi_session,
            Agent::Agy => &self.agy_session,
        }
        .clone();
        settings.context =
            self.walkthrough_context.as_ref().and_then(|p| std::path::absolute(p).ok());
        settings.agy_data_dir = self
            .agy_data_dir
            .clone()
            .or_else(|| std::env::var_os("ANTIGRAVITY_APP_DATA_DIR").map(PathBuf::from))
            .and_then(|p| std::path::absolute(p).ok());
    }
}

impl Cli {
    pub async fn review_target(
        &self,
        cwd: &std::path::Path,
    ) -> anyhow::Result<codiff_core::source::Target> {
        use codiff_core::source::{Source, Target, parse_target_with_remote};
        let source = self
            .commit
            .as_ref()
            .map(|value| Source::Commit(value.clone()))
            .or_else(|| self.branch.as_ref().map(|value| Source::Branch(value.clone())));
        if source.is_none() {
            return parse_target_with_remote(&self.target, cwd, self.remote.as_deref()).await;
        }
        anyhow::ensure!(self.target.len() <= 1, "a named source accepts one repository path");
        Ok(Target {
            repo: cwd.join(self.target.first().map(String::as_str).unwrap_or(".")),
            source,
        })
    }

    /// Whether the walkthrough setting asks for a walkthrough, as it does for Rex's toggle.
    /// When no agent can write it, the review opens without one and says so.
    pub fn setting_asks(&self, config: &Config) -> bool {
        self.by_setting && self.walkthrough_file.is_none() && config.walkthrough()
    }

    pub fn writes_walkthrough(
        &self,
        config: &Config,
        agent_available: impl FnOnce() -> bool,
    ) -> bool {
        (self.walkthrough && self.walkthrough_file.is_none())
            || (self.setting_asks(config) && agent_available())
    }
}

#[cfg(test)]
mod tests {
    use clap::{CommandFactory, Parser};

    use super::{Agent, Cli};

    fn parse(args: &[&str]) -> Result<Cli, clap::Error> {
        Cli::try_parse_from(std::iter::once("codiff").chain(args.iter().copied()))
    }

    #[tokio::test]
    async fn named_sources_leave_the_positional_argument_for_the_repository() {
        use codiff_core::source::Source;
        let cwd = std::path::Path::new("/parent");
        let target =
            parse(&["--commit", "main", "HEAD"]).unwrap().review_target(cwd).await.unwrap();
        assert_eq!(target.repo, cwd.join("HEAD"));
        assert_eq!(target.source, Some(Source::Commit("main".into())));
        let target = parse(&["--branch", "base"]).unwrap().review_target(cwd).await.unwrap();
        assert_eq!(target.source, Some(Source::Branch("base".into())));
        assert!(parse(&["--branch", "a", "--commit", "b"]).is_err());
        for flag in ["-v", "-V", "--version"] {
            assert_eq!(parse(&[flag]).unwrap_err().kind(), clap::error::ErrorKind::DisplayVersion);
        }
    }

    #[test]
    fn the_version_is_the_apps() {
        let package: serde_json::Value =
            serde_json::from_str(include_str!("../../../package.json")).unwrap();
        assert_eq!(package["version"], env!("CARGO_PKG_VERSION"));
    }

    #[test]
    fn help_text() {
        insta::assert_snapshot!(Cli::command().render_help().to_string());
    }

    #[test]
    fn defaults_to_local_changes_without_walkthrough() {
        let cli = parse(&[]).unwrap();
        assert!(cli.target.is_empty());
        assert!(!cli.walkthrough);
        assert_eq!(cli.agent, None);
    }

    #[test]
    fn keeps_multi_word_targets_in_order() {
        let cli = parse(&["-w", "pr", "75", "--agent", "pi"]).unwrap();
        assert_eq!(cli.target, ["pr", "75"]);
        assert!(cli.walkthrough);
        assert_eq!(cli.agent, Some(Agent::Pi));
    }

    #[test]
    fn the_setting_writes_a_walkthrough_only_for_rexs_toggle_and_says_when_no_agent_can() {
        // The arguments, the config, whether an agent is installed, and whether a walkthrough
        // is written and whether the review says it can't be.
        let cases: [(&[&str], &str, bool, bool, bool); 9] = [
            (&[], "{}", true, false, false),
            (&["-w", "--walkthrough-file", "w.json"], "{}", true, false, false),
            (&[], "{}", false, false, false),
            (&["-w"], r#"{"terminal": {"walkthrough": false}}"#, false, true, false),
            (&["--by-setting"], "{}", true, true, false),
            (&["--by-setting"], "{}", false, false, true),
            (&["--by-setting", "-w"], "{}", false, true, false),
            (&["--by-setting"], r#"{"terminal": {"walkthrough": false}}"#, false, false, false),
            (&["--by-setting", "--walkthrough-file", "w.json"], "{}", false, false, false),
        ];
        for (args, config, agent_available, writes, says) in cases {
            let (cli, config) = (parse(args).unwrap(), crate::config::parse(config).unwrap());
            let wrote = cli.writes_walkthrough(&config, || agent_available);
            let said = cli.setting_asks(&config) && !wrote;
            assert_eq!((wrote, said), (writes, says), "{args:?} {agent_available}");
        }
    }

    #[test]
    fn accepts_the_opencode_agent() {
        assert_eq!(parse(&["--agent", "opencode"]).unwrap().agent, Some(Agent::Opencode));
    }
}
