use std::path::PathBuf;

use clap::Parser;

use crate::agent::Agent;
use crate::config::Config;

/// Review Git changes in the terminal, with narrative LLM walkthroughs.
#[derive(Debug, Parser)]
#[command(
    name = "codiff",
    version,
    // -v, as the app has it.
    disable_version_flag = true,
    // An option given again, such as by Rex's action and then the words typed, takes its
    // last value.
    args_override_self = true
)]
pub struct Cli {
    /// What to review: a repository path, a commit, a branch, a `base..head` range,
    /// or a pull request as `pr 75`, `#75`, or a URL. Defaults to local changes.
    #[arg(value_name = "TARGET")]
    pub target: Vec<String>,

    /// Start an LLM walkthrough; use HEAD when there are no local changes.
    #[arg(short, long)]
    pub walkthrough: bool,

    /// Start an LLM walkthrough when the walkthrough setting is on. Rex's toggle passes it.
    #[arg(long, hide = true)]
    pub by_setting: bool,

    /// Open a pre-authored narrative walkthrough JSON file.
    #[arg(long, value_name = "PATH", conflicts_with = "walkthrough")]
    pub walkthrough_file: Option<PathBuf>,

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

    /// Print how to write a walkthrough file, with its JSON schema, and exit.
    #[arg(long, exclusive = true)]
    pub walkthrough_guide: bool,

    /// Override the agent backend for this session.
    #[arg(long, value_enum)]
    pub agent: Option<Agent>,

    /// Open in the terminal this time, whatever `settings.interface` says.
    #[arg(short, long, overrides_with = "app")]
    #[allow(dead_code, reason = "the front door reads it before the command line is parsed")]
    pub terminal: bool,

    /// Open in the Codiff app this time, whatever `settings.interface` says.
    #[arg(short, long, overrides_with = "terminal")]
    #[allow(dead_code, reason = "the front door reads it before the command line is parsed")]
    pub app: bool,

    /// Print version.
    #[arg(short = 'v', long, action = clap::ArgAction::Version)]
    version: (),
}

impl Cli {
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
        self.walkthrough || (self.setting_asks(config) && agent_available())
    }
}

#[cfg(test)]
mod tests {
    use clap::{CommandFactory, Parser};

    use super::{Agent, Cli};

    fn parse(args: &[&str]) -> Result<Cli, clap::Error> {
        Cli::try_parse_from(std::iter::once("codiff").chain(args.iter().copied()))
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
        let cases: [(&[&str], &str, bool, bool, bool); 8] = [
            (&[], "{}", true, false, false),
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
    fn rejects_conflicting_walkthrough_sources() {
        assert!(parse(&["-w", "--walkthrough-file", "w.json"]).is_err());
        assert!(parse(&["--agent", "opencode"]).is_err());
        let kind = |args: &[&str]| parse(args).unwrap_err().kind();
        assert_eq!(kind(&["-v"]), clap::error::ErrorKind::DisplayVersion);
        assert_eq!(kind(&["-V"]), clap::error::ErrorKind::UnknownArgument, "the app has -v alone");
    }
}
