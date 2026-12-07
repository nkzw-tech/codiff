//! Codiff's settings, `codiff.jsonc` in Codiff's config directory, which the app writes too.
//! The terminal reads the settings it shares with the app, such as the agent and its
//! model, and its own under `terminal`, such as its keys. It leaves the rest to the app.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::Deserialize;

use crate::agent::{Agent, Settings};
use crate::tui::DiffStyle;
use crate::tui::highlight::Mode;
use crate::tui::keys::Binding;

/// Codiff's settings as the terminal uses them.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Config {
    /// The diff style the review starts with.
    pub diff_style: DiffStyle,
    /// Whether diffs show whitespace-only changes. Off, as in Codiff, because it changes
    /// the hunk ids a walkthrough refers to.
    pub show_whitespace: bool,
    pub theme: Theme,
    pub walkthrough: Option<bool>,
    /// The agent the settings name, when the terminal can run it.
    pub agent: Option<Agent>,
    /// An agent the settings name that the terminal can't run yet, such as a backend added in a later release.
    pub unsupported_agent: Option<String>,
    pub codex_model: Option<String>,
    pub codex_effort: Option<String>,
    pub claude_model: Option<String>,
    pub opencode_model: Option<String>,
    pub agy_model: Option<String>,
    pub agy_effort: Option<String>,
    pub pi_model: Option<String>,
    /// Extra instructions for walkthroughs, such as the language to write in.
    pub walkthrough_prompt: Option<String>,
    pub review_comments_prefix: Option<String>,
    /// Action names mapped to keys, in herdr's format.
    pub keys: HashMap<String, Binding>,
}

/// The file, of which the terminal reads `settings` and `terminal`.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct File {
    settings: Shared,
    terminal: Terminal,
}

/// The settings the app and the terminal share, in the app's names. Those the terminal
/// doesn't use, such as the app's fonts, are passed over. As the app does, a value it
/// can't take, such as a theme a later app adds, leaves the default.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Shared {
    #[serde(deserialize_with = "or_default")]
    agent_backend: Option<String>,
    #[serde(rename = "openAIModel", deserialize_with = "or_default")]
    open_ai_model: Option<String>,
    #[serde(rename = "openAIReasoningEffort", deserialize_with = "or_default")]
    open_ai_reasoning_effort: Option<String>,
    #[serde(deserialize_with = "or_default")]
    claude_model: Option<String>,
    #[serde(deserialize_with = "or_default")]
    opencode_model: Option<String>,
    #[serde(deserialize_with = "or_default")]
    agy_model: Option<String>,
    #[serde(deserialize_with = "or_default")]
    agy_reasoning_effort: Option<String>,
    #[serde(deserialize_with = "or_default")]
    pi_model: Option<String>,
    #[serde(deserialize_with = "or_default")]
    diff_style: DiffStyle,
    #[serde(deserialize_with = "or_default")]
    show_whitespace: bool,
    #[serde(deserialize_with = "or_default")]
    theme: Theme,
    #[serde(deserialize_with = "or_default")]
    walkthrough_prompt: Option<String>,
    #[serde(deserialize_with = "or_default")]
    review_comments_prefix: Option<String>,
}

/// A shared setting, or its default when the app would take another in its place.
fn or_default<'de, D: serde::Deserializer<'de>, T: Deserialize<'de> + Default>(
    deserializer: D,
) -> Result<T, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(T::deserialize(value).unwrap_or_default())
}

/// The terminal's own settings.
#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Terminal {
    walkthrough: Option<bool>,
    keys: HashMap<String, Binding>,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    /// Follow the terminal's background, as the app follows the system's.
    #[default]
    System,
    Dark,
    Light,
}

impl Theme {
    /// The color mode to draw with, or `None` to ask the terminal.
    pub fn mode(self) -> Option<Mode> {
        match self {
            Theme::System => None,
            Theme::Dark => Some(Mode::Dark),
            Theme::Light => Some(Mode::Light),
        }
    }
}

/// Codex's model unless told otherwise, as in Codiff.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodexModels {
    default_model: String,
    fallback_model: String,
    large_walkthrough_hunks: usize,
    reasoning_efforts: HashMap<String, String>,
}
static MODELS: std::sync::LazyLock<CodexModels> = std::sync::LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../config/codex-models.json"))
        .expect("bundled Codex models")
});
/// What Codiff writes for Pi's model to leave it to Pi.
const PI_DEFAULT_MODEL: &str = "pi-default";

impl Config {
    pub fn walkthrough_settings(&self, mut settings: Settings, hunk_count: usize) -> Settings {
        if settings.agent == Agent::Codex
            && settings.model.as_ref() == Some(&MODELS.default_model)
            && self.codex_effort.is_none()
            && hunk_count >= MODELS.large_walkthrough_hunks
        {
            settings.model = Some(MODELS.fallback_model.clone());
            settings.effort = MODELS.reasoning_efforts.get(&MODELS.fallback_model).cloned();
        }
        settings
    }

    pub fn walkthrough(&self) -> bool {
        self.walkthrough.unwrap_or(true)
    }

    /// The agent settings, with the command line's agent over the settings'. Codex uses
    /// its default model at medium effort, Claude uses Sonnet, and Pi its own model, unless
    /// the settings name others. As in Codiff, only Codex is given an effort.
    pub fn agent_settings(
        &self,
        agent: Option<Agent>,
        available: impl Fn(Agent) -> bool,
    ) -> Result<Settings, String> {
        if agent.is_none()
            && let Some(name) = &self.unsupported_agent
        {
            return Err(format!(
                "The terminal doesn't run {name} yet. Select a supported --agent to use AI."
            ));
        }
        let agent = agent.or(self.agent).unwrap_or_else(|| Agent::first_available(available));
        let (model, effort) = match agent {
            Agent::Codex => {
                let model =
                    self.codex_model.clone().unwrap_or_else(|| MODELS.default_model.clone());
                // Unlisted models inherit the Codex CLI setting.
                let effort = self
                    .codex_effort
                    .clone()
                    .or_else(|| MODELS.reasoning_efforts.get(&model).cloned());
                (Some(model), effort)
            }
            Agent::Claude => {
                (Some(self.claude_model.clone().unwrap_or_else(|| "sonnet".to_owned())), None)
            }
            Agent::Opencode => (
                Some(self.opencode_model.clone().unwrap_or_else(|| "opencode-default".into())),
                None,
            ),
            Agent::Agy => (
                Some(self.agy_model.clone().unwrap_or_else(|| "agy-default".into())),
                self.agy_effort.clone(),
            ),
            Agent::Pi => (self.pi_model.clone(), None),
        };
        Ok(Settings {
            agent,
            model,
            effort,
            context: None,
            session: None,
            agy_executable: None,
            agy_data_dir: None,
        })
    }
}

/// Codiff's config directory: `CODIFF_CONFIG_DIR`, or `codiff` in `XDG_CONFIG_HOME`, or
/// `~/.codiff`, as the app finds it. An `XDG_CONFIG_HOME` that is empty or relative is
/// ignored.
pub fn directory(
    codiff_config_dir: Option<OsString>,
    xdg_config_home: Option<OsString>,
    home: Option<OsString>,
) -> Option<PathBuf> {
    if let Some(directory) = codiff_config_dir.filter(|directory| !directory.is_empty()) {
        return Some(directory.into());
    }
    let xdg = xdg_config_home.map(PathBuf::from).filter(|path| path.is_absolute());
    xdg.map(|xdg| xdg.join("codiff")).or_else(|| {
        home.filter(|home| !home.is_empty()).map(|home| Path::new(&home).join(".codiff"))
    })
}

/// Codiff's config directory for this process's environment.
pub fn home() -> Option<PathBuf> {
    directory(
        std::env::var_os("CODIFF_CONFIG_DIR"),
        std::env::var_os("XDG_CONFIG_HOME"),
        std::env::var_os("HOME"),
    )
}

/// Where the terminal keeps what it saves, such as viewed marks and walkthroughs, apart
/// from the app's.
pub fn state() -> Option<PathBuf> {
    home().map(|home| home.join("terminal"))
}

/// The settings file for this process's environment.
pub fn location() -> Option<PathBuf> {
    home().map(|home| home.join("codiff.jsonc"))
}

/// Reads the settings file at `path`, or the defaults when there is none.
pub fn load(path: &Path) -> Result<Config> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Config::default()),
        Err(error) => {
            return Err(error).with_context(|| format!("could not read {}", path.display()));
        }
    };
    parse(&text).with_context(|| format!("invalid {}", path.display()))
}

pub fn parse(text: &str) -> Result<Config> {
    let mut json = text.as_bytes().to_vec();
    json_strip_comments::strip_slice(&mut json).context("a / that doesn't start a comment")?;
    // It blanks a block comment's line breaks too, which would move errors up.
    for (byte, original) in json.iter_mut().zip(text.bytes()) {
        if original == b'\n' {
            *byte = original;
        }
    }
    if json.iter().all(u8::is_ascii_whitespace) {
        return Ok(Config::default());
    }
    let File { settings, terminal } = serde_json::from_slice(&json)?;
    // The app trims what it reads, and writes empty text for a setting left to its default.
    let named = |text: Option<String>| {
        text.map(|text| text.trim().to_owned()).filter(|text| !text.is_empty())
    };
    let backend = named(settings.agent_backend);
    let agent = backend
        .as_deref()
        .and_then(|name| Agent::PREFERRED.into_iter().find(|agent| agent.name() == name));
    Ok(Config {
        diff_style: settings.diff_style,
        show_whitespace: settings.show_whitespace,
        theme: settings.theme,
        walkthrough: terminal.walkthrough,
        unsupported_agent: backend.filter(|_| agent.is_none()),
        agent,
        codex_model: named(settings.open_ai_model),
        codex_effort: named(settings.open_ai_reasoning_effort),
        claude_model: named(settings.claude_model),
        opencode_model: named(settings.opencode_model),
        agy_model: named(settings.agy_model),
        agy_effort: named(settings.agy_reasoning_effort),
        pi_model: named(settings.pi_model).filter(|model| model != PI_DEFAULT_MODEL),
        walkthrough_prompt: named(settings.walkthrough_prompt),
        review_comments_prefix: settings.review_comments_prefix,
        keys: terminal.keys,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_codiffs_config_directory_as_the_app_does() {
        let directory = |codiff: Option<&str>, xdg: Option<&str>, home: Option<&str>| {
            directory(codiff.map(Into::into), xdg.map(Into::into), home.map(Into::into))
        };
        assert_eq!(directory(Some("/c"), Some("/xdg"), Some("/h")), Some("/c".into()));
        assert_eq!(directory(Some(""), Some("/xdg"), Some("/h")), Some("/xdg/codiff".into()));
        assert_eq!(directory(None, Some("relative"), Some("/h")), Some("/h/.codiff".into()));
        assert_eq!(directory(None, None, None), None);
    }

    #[test]
    fn reads_the_settings_it_shares_with_the_app_and_passes_over_the_apps_own() {
        let config = parse(
            r##"{
              "$schema": "https://example.com/schema.json",
              "keymap": { "askAgent": "a" },
              // The app's settings, some of which the terminal shares.
              "settings": {
                "agentBackend": "pi",
                "piModel": "openai-codex/gpt-6.2-astra",
                "diffStyle": "unified",
                "showWhitespace": true,
                "theme": "light",
                "walkthroughPrompt": "",
                "reviewCommentsPrefix": "# Fix these",
                "codeFontSize": 13,
              },
            }"##,
        )
        .unwrap();
        assert_eq!(config.agent, Some(Agent::Pi));
        assert_eq!(config.pi_model.as_deref(), Some("openai-codex/gpt-6.2-astra"));
        assert_eq!(config.diff_style, DiffStyle::Unified);
        assert!(config.show_whitespace);
        assert_eq!(config.theme.mode(), Some(Mode::Light));
        assert_eq!(config.walkthrough_prompt, None, "empty text is the default");
        assert_eq!(config.review_comments_prefix.as_deref(), Some("# Fix these"));

        let defaults = parse("").unwrap();
        assert_eq!(defaults.diff_style, DiffStyle::Split);
        assert!(!defaults.show_whitespace);
        assert_eq!(defaults.theme.mode(), None);
        assert!(parse(r#"{"settings": {"piModel": "pi-default"}}"#).unwrap().pi_model.is_none());

        // As the app does, a value it can't take leaves the default, and text is trimmed.
        let lenient =
            parse(r#"{"settings": {"theme": "sepia", "diffStyle": null, "piModel": " x "}}"#)
                .unwrap();
        assert_eq!((lenient.theme, lenient.diff_style), (Theme::System, DiffStyle::Split));
        assert_eq!(lenient.pi_model.as_deref(), Some("x"));
        // The terminal's own settings are its to check, and an error names its line.
        let error = parse(
            "// settings\n{\"terminal\": {\n  /* the\n  keys */ \"walkthrough\": \"yes\"\n}}",
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("invalid type"), "{error}");
        assert!(error.contains("line 4 column"), "{error}");
        let error = parse("{ / }").unwrap_err().to_string();
        assert!(error.contains("doesn't start a comment"), "{error}");
    }

    #[test]
    fn reads_its_own_settings_and_keys_like_herdr() {
        let config = parse(
            r#"{
              "terminal": {
                "walkthrough": false,
                // Each action takes one key or a list.
                "keys": {
                  "next_file": ["n", "f"],
                  "quit": "q", /* a trailing comma is fine */
                },
              },
            }"#,
        )
        .unwrap();
        assert!(!config.walkthrough());
        assert_eq!(config.keys["next_file"], Binding::Many(vec!["n".into(), "f".into()]));
        assert_eq!(config.keys["quit"], Binding::One("q".into()));
        let error = parse(r#"{"terminal": {"ui": {}}}"#).unwrap_err().to_string();
        assert!(error.contains("unknown field"), "{error}");
        assert!(parse("// nothing yet\n").unwrap().keys.is_empty());
    }

    #[test]
    fn the_command_line_picks_the_agent_and_each_agent_has_its_own_model() {
        let config = parse(
            r#"{"settings": {"agentBackend": "pi", "piModel": "gpt", "claudeModel": "opus",
                "openAIModel": "gpt-5.5", "openAIReasoningEffort": "high"}}"#,
        )
        .unwrap();
        let settings = |agent| config.agent_settings(agent, |_| true).unwrap();
        let pi = settings(None);
        assert_eq!((pi.agent, pi.model.as_deref(), pi.effort), (Agent::Pi, Some("gpt"), None));
        let claude = settings(Some(Agent::Claude));
        assert_eq!((claude.model.as_deref(), claude.effort), (Some("opus"), None));
        let codex = settings(Some(Agent::Codex));
        assert_eq!(
            (codex.model.as_deref(), codex.effort.as_deref()),
            (Some("gpt-5.5"), Some("high"))
        );
    }

    #[test]
    fn without_an_agent_the_first_installed_one_writes() {
        let config = parse("").unwrap();
        let only = |installed: &'static [Agent]| move |agent| installed.contains(&agent);
        let claude = config.agent_settings(None, only(&[Agent::Claude, Agent::Pi])).unwrap();
        assert_eq!((claude.agent, claude.model.as_deref()), (Agent::Claude, Some("sonnet")));
        assert_eq!(
            config.agent_settings(None, only(&[Agent::Pi, Agent::Codex])).unwrap().agent,
            Agent::Codex
        );
        // Selecting a different provider requires a command-line override.
        let opencode = parse(r#"{"settings": {"agentBackend": "opencode"}}"#).unwrap();
        assert_eq!(
            opencode.agent_settings(None, only(&[Agent::Pi])).unwrap().agent,
            Agent::Opencode
        );
    }

    #[test]
    fn codex_is_the_default_agent_with_codiffs_model() {
        let settings = |text: &str| parse(text).unwrap().agent_settings(None, |_| false).unwrap();
        let codex = settings("");
        assert_eq!(
            (codex.agent, codex.model.as_deref(), codex.effort.as_deref()),
            (Agent::Codex, Some("gpt-6.1-terra"), Some("medium"))
        );
        // Known models inherit the shared reasoning policy.
        let other = settings(r#"{"settings": {"openAIModel": "gpt-5.5"}}"#);
        assert_eq!(
            (other.model.as_deref(), other.effort.as_deref()),
            (Some("gpt-5.5"), Some("low"))
        );
    }

    #[test]
    fn the_schema_names_the_terminals_settings_and_keys() {
        use crate::tui::keys::{Action, Keymap};
        use serde_json::Value;

        fn sorted<S: ToString>(items: impl IntoIterator<Item = S>) -> Vec<String> {
            let mut items: Vec<String> = items.into_iter().map(|item| item.to_string()).collect();
            items.sort();
            items
        }
        let schema: Value =
            serde_json::from_str(include_str!("../../../core/config/codiff-config.schema.json"))
                .unwrap();
        let terminal = &schema["properties"]["terminal"]["properties"];
        let names = |object: &Value| sorted(object.as_object().unwrap().keys());
        let error = parse(r#"{"terminal": {"?": 0}}"#).unwrap_err().to_string();
        let expected = sorted(error.split('`').skip(3).step_by(2));
        assert_eq!(names(terminal), expected);

        let keys = &terminal["keys"]["properties"];
        assert_eq!(names(keys), sorted(Action::ALL.iter().map(|action| action.name())));
        let keymap = Keymap::default();
        for action in Action::ALL {
            let key = &keys[action.name()];
            let default = match Binding::deserialize(&key["default"]).unwrap() {
                Binding::One(key) => vec![key],
                Binding::Many(keys) => keys,
            };
            assert_eq!(default, keymap.labels(action), "{}", action.name());
            let description = key["description"].as_str().unwrap().to_lowercase();
            assert!(
                description.starts_with(&action.description().to_lowercase()),
                "{}",
                action.name()
            );
        }
    }
}
