//! Key bindings in herdr's format: an action maps to one key or a list of keys, as in
//! `move_down = ["j", "down"]`.

use std::collections::HashMap;

use anyhow::{Result, bail};
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use serde::Deserialize;

/// Raw mode turns off the interrupt signal, so Ctrl-C always quits whatever the keymap says.
pub fn interrupts(key: KeyEvent) -> bool {
    key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Action {
    MoveDown,
    MoveUp,
    ScrollLeft,
    ScrollRight,
    HalfPageDown,
    HalfPageUp,
    PageDown,
    PageUp,
    Top,
    Bottom,
    NextFile,
    PreviousFile,
    SearchDiffs,
    History,
    PullRequests,
    OpenWalkthrough,
    NextHunk,
    PreviousHunk,
    ToggleViewed,
    ToggleCollapse,
    Refresh,
    Ask,
    ToggleDiffStyle,
    SwitchSide,
    Comment,
    PostComment,
    DeleteComment,
    SubmitReview,
    OpenInbox,
    MergePullRequest,
    SendComments,
    ToggleFocus,
    ToggleSidebar,
    Help,
    Quit,
}

impl Action {
    pub const ALL: [Action; 35] = [
        Action::MoveDown,
        Action::MoveUp,
        Action::ScrollLeft,
        Action::ScrollRight,
        Action::HalfPageDown,
        Action::HalfPageUp,
        Action::PageDown,
        Action::PageUp,
        Action::Top,
        Action::Bottom,
        Action::NextFile,
        Action::PreviousFile,
        Action::SearchDiffs,
        Action::History,
        Action::PullRequests,
        Action::OpenWalkthrough,
        Action::NextHunk,
        Action::PreviousHunk,
        Action::ToggleViewed,
        Action::ToggleCollapse,
        Action::Refresh,
        Action::Ask,
        Action::ToggleDiffStyle,
        Action::SwitchSide,
        Action::Comment,
        Action::PostComment,
        Action::DeleteComment,
        Action::SubmitReview,
        Action::OpenInbox,
        Action::MergePullRequest,
        Action::SendComments,
        Action::ToggleFocus,
        Action::ToggleSidebar,
        Action::Help,
        Action::Quit,
    ];

    /// The name used in `keys`, and its default keys and help text.
    fn spec(self) -> (&'static str, &'static [&'static str], &'static str) {
        match self {
            Action::MoveDown => ("move_down", &["j", "down"], "move down, or select the next file"),
            Action::MoveUp => ("move_up", &["k", "up"], "move up, or select the previous file"),
            Action::ScrollLeft => ("scroll_left", &["h", "left"], "scroll the code left"),
            Action::ScrollRight => ("scroll_right", &["l", "right"], "scroll the code right"),
            Action::HalfPageDown => ("half_page_down", &["ctrl+d"], "scroll half a page down"),
            Action::HalfPageUp => ("half_page_up", &["ctrl+u"], "scroll half a page up"),
            Action::PageDown => ("page_down", &["pagedown"], "scroll a page down"),
            Action::PageUp => ("page_up", &["pageup"], "scroll a page up"),
            Action::Top => ("top", &["g", "home"], "jump to the top"),
            Action::Bottom => ("bottom", &["G", "end"], "jump to the bottom"),
            Action::NextFile => ("next_file", &["n"], "next file, or stop in a walkthrough"),
            Action::PreviousFile => {
                ("previous_file", &["p"], "previous file, or stop in a walkthrough")
            }
            Action::History => ("history", &["H"], "browse repository history"),
            Action::PullRequests => ("pull_requests", &["P"], "browse open GitHub pull requests"),
            Action::OpenWalkthrough => {
                ("open_walkthrough", &["w"], "switch between tree and walkthrough")
            }
            Action::SearchDiffs => ("search_diffs", &["/"], "find text in the diffs"),
            Action::NextHunk => ("next_hunk", &["J", "]"], "next hunk"),
            Action::PreviousHunk => ("previous_hunk", &["K", "["], "previous hunk"),
            Action::ToggleViewed => {
                ("toggle_viewed", &["v"], "mark the selected file or stop as viewed")
            }
            Action::ToggleCollapse => {
                ("toggle_collapse", &["z"], "collapse or expand the file or card")
            }
            Action::Refresh => ("refresh", &["r"], "read the changes again"),
            Action::Ask => ("ask", &["a"], "ask the agent about the cursor's line"),
            Action::ToggleDiffStyle => ("toggle_diff_style", &["s"], "switch split and unified"),
            Action::SwitchSide => ("switch_side", &["o"], "move the cursor to the other side"),
            Action::Comment => ("comment", &["c"], "comment on the cursor's line"),
            Action::PostComment => ("post_comment", &["C"], "post one PR comment immediately"),
            Action::DeleteComment => ("delete_comment", &["d"], "delete the draft or answer"),
            Action::SubmitReview => {
                ("submit_review", &["S"], "submit a review of the pull request")
            }
            Action::OpenInbox => ("open_inbox", &["I"], "open the Inbox"),
            Action::MergePullRequest => {
                ("merge_pull_request", &["M"], "inspect checks and merge a pull request")
            }
            Action::SendComments => ("send_comments", &["m"], "send the comments to an agent"),
            Action::ToggleFocus => {
                ("toggle_focus", &["tab", "shift+tab"], "move between files and diff")
            }
            Action::ToggleSidebar => ("toggle_sidebar", &["b"], "show or hide the sidebar"),
            Action::Help => ("help", &["?"], "show this help"),
            Action::Quit => ("quit", &["q"], "quit"),
        }
    }

    pub fn name(self) -> &'static str {
        self.spec().0
    }

    pub fn description(self) -> &'static str {
        self.spec().2
    }
}

/// One key or a list of keys. An empty string or list unbinds the action.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(untagged)]
pub enum Binding {
    One(String),
    Many(Vec<String>),
}

type Key = (KeyCode, KeyModifiers);

#[derive(Debug, Clone)]
pub struct Keymap {
    actions: HashMap<Key, Action>,
    labels: HashMap<Action, Vec<String>>,
    left_off: Vec<String>,
}

impl Default for Keymap {
    fn default() -> Self {
        Self::new(&HashMap::new()).expect("the default keys are valid")
    }
}

impl Keymap {
    pub fn new(overrides: &HashMap<String, Binding>) -> Result<Self> {
        if let Some(name) =
            overrides.keys().find(|name| Action::ALL.iter().all(|action| action.name() != *name))
        {
            let known: Vec<&str> = Action::ALL.iter().map(|action| action.name()).collect();
            bail!("terminal.keys.{name}: unknown action; the actions are {}", known.join(", "));
        }
        let mut keymap =
            Self { actions: HashMap::new(), labels: HashMap::new(), left_off: Vec::new() };
        for listed in [true, false] {
            for action in Action::ALL {
                let keys = match (listed, overrides.get(action.name())) {
                    (true, Some(Binding::One(key))) => vec![key.clone()],
                    (true, Some(Binding::Many(keys))) => keys.clone(),
                    (false, None) => action.spec().1.iter().map(|key| (*key).to_owned()).collect(),
                    _ => continue,
                };
                let mut kept = Vec::new();
                for label in keys.iter().map(|key| key.trim()).filter(|key| !key.is_empty()) {
                    let key = match parse_key(label) {
                        Ok(key) => key,
                        Err(error) => {
                            keymap
                                .left_off
                                .push(format!("terminal.keys.{}: {error}", action.name()));
                            continue;
                        }
                    };
                    match keymap.actions.get(&key) {
                        Some(other) if *other != action => {
                            if listed {
                                keymap.left_off.push(format!(
                                    "terminal.keys.{} {label:?}, which terminal.keys.{} has",
                                    action.name(),
                                    other.name()
                                ));
                            }
                        }
                        _ => {
                            keymap.actions.insert(key, action);
                            kept.push(label.to_owned());
                        }
                    }
                }
                keymap.labels.insert(action, kept);
            }
        }
        Ok(keymap)
    }

    pub fn left_off(&self) -> Option<String> {
        (!self.left_off.is_empty()).then(|| format!("Keys left off: {}", self.left_off.join("; ")))
    }

    pub fn action(&self, event: KeyEvent) -> Option<Action> {
        self.actions.get(&normalize((event.code, event.modifiers))).copied()
    }

    /// The keys of `action` as written, in order. Empty when it is unbound.
    pub fn labels(&self, action: Action) -> &[String] {
        &self.labels[&action]
    }
}

/// Makes a typed key and a configured key compare equal. Terminals report a capital
/// letter with or without Shift, and a symbol such as `?` already includes its Shift.
fn normalize((code, mut modifiers): Key) -> Key {
    match code {
        KeyCode::Char(character) if character.is_ascii_alphabetic() => {
            if character.is_ascii_uppercase() {
                modifiers |= KeyModifiers::SHIFT;
            }
            (KeyCode::Char(character.to_ascii_lowercase()), modifiers)
        }
        KeyCode::Char(_) | KeyCode::BackTab => (code, modifiers - KeyModifiers::SHIFT),
        _ => (code, modifiers),
    }
}

/// Parses a key such as `j`, `G`, `ctrl+d`, `shift+tab`, or `é`.
pub fn parse_key(text: &str) -> Result<Key, String> {
    let text = text.trim();
    if text.starts_with("prefix+") {
        return Err(format!("{text:?} uses a prefix key, which codiff doesn't support"));
    }
    if text.contains("..") {
        return Err(format!("{text:?} is a key range, which codiff doesn't support"));
    }
    let (modifier_text, key_text) = match text.strip_suffix("++") {
        Some(modifiers) => (modifiers, "+"),
        None if text == "+" => ("", "+"),
        None => text.rsplit_once('+').unwrap_or(("", text)),
    };
    let mut modifiers = KeyModifiers::empty();
    let tokens = modifier_text.split('+').filter(|_| !modifier_text.is_empty());
    for token in tokens {
        modifiers |= match token.trim().to_lowercase().as_str() {
            "ctrl" | "control" => KeyModifiers::CONTROL,
            "shift" => KeyModifiers::SHIFT,
            "alt" | "option" | "meta" => KeyModifiers::ALT,
            "cmd" | "command" | "super" => KeyModifiers::SUPER,
            "hyper" => KeyModifiers::HYPER,
            _ => return Err(format!("{text:?} has an unknown modifier {token:?}")),
        };
    }

    let mut characters = key_text.chars();
    let single = characters.next().filter(|_| characters.next().is_none());
    let code = match key_text.to_lowercase().as_str() {
        "space" => KeyCode::Char(' '),
        "enter" | "return" => KeyCode::Enter,
        "esc" | "escape" => KeyCode::Esc,
        "tab" if modifiers.contains(KeyModifiers::SHIFT) => KeyCode::BackTab,
        "tab" => KeyCode::Tab,
        "backspace" | "bs" => KeyCode::Backspace,
        "delete" | "del" => KeyCode::Delete,
        "left" => KeyCode::Left,
        "right" => KeyCode::Right,
        "up" => KeyCode::Up,
        "down" => KeyCode::Down,
        "pageup" | "page_up" => KeyCode::PageUp,
        "pagedown" | "page_down" => KeyCode::PageDown,
        "home" => KeyCode::Home,
        "end" => KeyCode::End,
        "minus" => KeyCode::Char('-'),
        "plus" => KeyCode::Char('+'),
        "comma" => KeyCode::Char(','),
        "period" => KeyCode::Char('.'),
        "slash" => KeyCode::Char('/'),
        "backslash" => KeyCode::Char('\\'),
        "quote" => KeyCode::Char('\''),
        "double_quote" | "double-quote" => KeyCode::Char('"'),
        "semicolon" => KeyCode::Char(';'),
        "colon" => KeyCode::Char(':'),
        "percent" => KeyCode::Char('%'),
        "ampersand" => KeyCode::Char('&'),
        "backtick" => KeyCode::Char('`'),
        name if single.is_none() && name.starts_with('f') => match name[1..].parse() {
            Ok(number @ 1..=24) => KeyCode::F(number),
            _ => return Err(format!("{text:?} is not a key")),
        },
        _ => match single {
            Some(character) => KeyCode::Char(character),
            None => return Err(format!("{text:?} is not a key")),
        },
    };
    // Which symbol Shift types depends on the layout, so ask for that symbol instead.
    if let KeyCode::Char(character) = code
        && !character.is_alphabetic()
        && modifiers.contains(KeyModifiers::SHIFT)
    {
        return Err(format!(
            "{text:?} adds Shift to {character:?}; write the character Shift types, such as \"?\" for shift+/"
        ));
    }
    Ok(normalize((code, modifiers)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(code: KeyCode, modifiers: KeyModifiers) -> KeyEvent {
        KeyEvent::new(code, modifiers)
    }

    #[test]
    fn descriptions_fit_the_help() {
        for action in Action::ALL {
            assert!(action.description().len() <= 40, "{action:?}");
        }
    }

    #[test]
    fn parses_herdr_style_keys() {
        let none = KeyModifiers::NONE;
        assert_eq!(parse_key("j"), Ok((KeyCode::Char('j'), none)));
        assert_eq!(parse_key("G"), Ok((KeyCode::Char('g'), KeyModifiers::SHIFT)));
        assert_eq!(parse_key("shift+g"), Ok((KeyCode::Char('g'), KeyModifiers::SHIFT)));
        assert_eq!(
            parse_key("ctrl+alt+d"),
            Ok((KeyCode::Char('d'), KeyModifiers::CONTROL | KeyModifiers::ALT))
        );
        assert_eq!(parse_key("shift+tab"), Ok((KeyCode::BackTab, none)));
        assert_eq!(
            parse_key("ctrl+alt+é"),
            Ok((KeyCode::Char('é'), KeyModifiers::CONTROL | KeyModifiers::ALT))
        );
        assert_eq!(
            parse_key("ctrl+alt+semicolon"),
            Ok((KeyCode::Char(';'), KeyModifiers::CONTROL | KeyModifiers::ALT))
        );
        assert_eq!(parse_key("ctrl++"), Ok((KeyCode::Char('+'), KeyModifiers::CONTROL)));
        assert_eq!(parse_key("?"), Ok((KeyCode::Char('?'), none)));
        assert_eq!(parse_key("pagedown"), Ok((KeyCode::PageDown, none)));
        assert_eq!(parse_key("f5"), Ok((KeyCode::F(5), none)));
        assert_eq!(parse_key("f"), Ok((KeyCode::Char('f'), none)));
        for bad in [
            "shift+1",
            "ctrl+shift+/",
            "shift+space",
            "prefix+h",
            "ctrl+alt+shift+1..9",
            "ctrl+",
            "hyperspace",
            "win+d",
            "f99",
        ] {
            assert!(parse_key(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn matches_typed_keys_however_shift_is_reported() {
        let keymap = Keymap::default();
        assert_eq!(
            keymap.action(key(KeyCode::Char('G'), KeyModifiers::NONE)),
            Some(Action::Bottom)
        );
        assert_eq!(
            keymap.action(key(KeyCode::Char('G'), KeyModifiers::SHIFT)),
            Some(Action::Bottom)
        );
        assert_eq!(keymap.action(key(KeyCode::Char('?'), KeyModifiers::SHIFT)), Some(Action::Help));
        assert_eq!(
            keymap.action(key(KeyCode::BackTab, KeyModifiers::SHIFT)),
            Some(Action::ToggleFocus)
        );
        assert_eq!(
            keymap.action(key(KeyCode::Char('é'), KeyModifiers::NONE)),
            None,
            "a letter of another layout has no key by default"
        );
        assert_eq!(
            keymap.action(key(KeyCode::Char('d'), KeyModifiers::CONTROL)),
            Some(Action::HalfPageDown)
        );
        assert_eq!(
            keymap.action(key(KeyCode::Char('d'), KeyModifiers::NONE)),
            Some(Action::DeleteComment),
            "Ctrl makes another key"
        );
    }

    fn overrides(entries: &[(&str, Binding)]) -> HashMap<String, Binding> {
        entries.iter().map(|(name, binding)| ((*name).to_owned(), binding.clone())).collect()
    }

    #[test]
    fn overrides_replace_defaults_and_report_mistakes() {
        let keymap = Keymap::new(&overrides(&[
            ("next_file", Binding::Many(vec!["x".into(), "é".into()])),
            ("switch_side", Binding::One(String::new())),
        ]))
        .unwrap();
        assert_eq!(
            keymap.action(key(KeyCode::Char('x'), KeyModifiers::NONE)),
            Some(Action::NextFile)
        );
        assert_eq!(keymap.action(key(KeyCode::Char('n'), KeyModifiers::NONE)), None);
        assert!(keymap.labels(Action::SwitchSide).is_empty());

        // The cursor keys are rebound like any other, under the names of what they do.
        let keymap =
            Keymap::new(&overrides(&[("move_down", Binding::One("ctrl+n".into()))])).unwrap();
        assert_eq!(
            keymap.action(key(KeyCode::Char('n'), KeyModifiers::CONTROL)),
            Some(Action::MoveDown)
        );
        assert_eq!(keymap.action(key(KeyCode::Char('j'), KeyModifiers::NONE)), None);

        let error =
            |entries: &[(&str, Binding)]| Keymap::new(&overrides(entries)).unwrap_err().to_string();
        assert!(
            error(&[("scroll_down", Binding::One("j".into()))])
                .starts_with("terminal.keys.scroll_down: unknown action")
        );
    }

    #[test]
    fn a_readers_key_takes_a_default_and_clashing_or_broken_keys_are_left_off() {
        let keymap = Keymap::new(&overrides(&[("next_file", Binding::One("j".into()))])).unwrap();
        assert_eq!(
            keymap.action(key(KeyCode::Char('j'), KeyModifiers::NONE)),
            Some(Action::NextFile)
        );
        assert_eq!(keymap.labels(Action::MoveDown), ["down"]);
        assert_eq!(keymap.left_off(), None);

        let keymap = Keymap::new(&overrides(&[
            ("next_file", Binding::One("x".into())),
            ("quit", Binding::Many(vec!["x".into(), "prefix+q".into(), "Q".into()])),
        ]))
        .unwrap();
        assert_eq!(
            keymap.action(key(KeyCode::Char('x'), KeyModifiers::NONE)),
            Some(Action::NextFile)
        );
        assert_eq!(keymap.labels(Action::Quit), ["Q"]);
        assert_eq!(
            keymap.left_off().as_deref(),
            Some(
                "Keys left off: terminal.keys.quit \"x\", which terminal.keys.next_file has; terminal.keys.quit: \"prefix+q\" uses a prefix key, which codiff doesn't support"
            )
        );
    }

    #[test]
    fn defaults_use_each_key_once() {
        let keymap = Keymap::default();
        let labels: usize = Action::ALL.iter().map(|action| action.spec().1.len()).sum();
        assert_eq!(keymap.actions.len(), labels);
    }
}
