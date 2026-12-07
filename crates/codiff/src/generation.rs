//! Writes a walkthrough with an agent while the review is open, and keeps each answer
//! in a cache so the same review opens at once next time.

use std::collections::HashMap;
use std::path::PathBuf;

use codiff_core::prompt;
use codiff_core::repo::ReviewState;
use codiff_core::source::Source;
use codiff_core::walkthrough::{self, Walkthrough};
use tokio::sync::mpsc::{self, UnboundedReceiver};
use tokio::task::JoinHandle;

use crate::agent::{self, Progress, Settings};
use crate::tui::{WAKE, store, viewed};

/// Bumped when a cached answer would no longer mean the same thing.
const CACHE_VERSION: &str = "1";

pub enum Update {
    Progress(Progress),
    /// The walkthrough, or why there is none.
    Done(Result<Walkthrough, String>),
}

/// What it takes to write a walkthrough of a review, again if asked.
pub struct Generator {
    pub source: Option<Source>,
    pub settings: Settings,
    pub custom_prompt: Option<String>,
    /// Where answers are kept, or `None` to keep none.
    pub cache: Option<PathBuf>,
    pub shared_db: Option<PathBuf>,
}

impl Generator {
    /// The agent and model, such as `claude sonnet`, for the status line.
    pub fn label(&self) -> String {
        self.settings.label()
    }

    /// The cached walkthrough of `state`, when an agent has written one for the same
    /// prompt and settings.
    pub fn cached(&self, state: &ReviewState) -> Option<Walkthrough> {
        if let Some((db, key)) = self.shared_record(state)
            && db.exists()
            && let Ok(db) = crate::review_state::open(&db)
            && let Ok(document) = db.query_row(
                include_str!("../../../config/review-state/read-walkthrough.sql"),
                [&key],
                |row| row.get::<_, String>(0),
            )
            && let Ok(input) = serde_json::from_str(&document)
            && walkthrough::check_hunk_ids(&input, &state.files).is_ok()
            && let Ok(walkthrough) = walkthrough::normalize(&input, &state.files)
        {
            return Some(walkthrough);
        }
        self.cache.as_ref()?;
        let request = self.request(state, None);
        let path = self.cache_path(state, &request)?;
        let answer = std::fs::read_to_string(path).ok()?;
        let input = parse_answer(&answer).ok()?;
        walkthrough::normalize(&input, &state.files).ok()
    }

    /// Starts an agent on `state`. A `previous` walkthrough is handed to it to update,
    /// and the answer replaces the cached one either way.
    pub fn start(&self, state: &ReviewState, previous: Option<&Walkthrough>) -> Generation {
        // The request without a previous walkthrough names the answer in the cache, and
        // is the request itself when there is none, so it is made once.
        let base = (previous.is_none() || self.cache.is_some()).then(|| self.request(state, None));
        let shared = self.shared_record(state);
        let cache = base.as_ref().and_then(|base| self.cache_path(state, base));
        let request = match (previous, base) {
            (Some(previous), _) => self.request(state, Some(previous)),
            (None, Some(base)) => base,
            (None, None) => unreachable!("made without a previous walkthrough"),
        };
        let timeout = prompt::timeout(state, &request, self.settings.agent.minimum_timeout());
        let settings = self.settings.clone();
        let (root, files) = (state.root.clone(), state.files.clone());
        let (sender, updates) = mpsc::unbounded_channel();
        let task = tokio::spawn(async move {
            let progress = sender.clone();
            let result = agent::run(
                &settings,
                &root,
                &request.prompt,
                &prompt::response_schema(),
                timeout,
                move |now| {
                    let _ = progress.send(Update::Progress(now));
                    WAKE.notify_one();
                },
            )
            .await
            .and_then(|answer| {
                let mut input = parse_answer(&answer.text)?;
                let walkthrough =
                    walkthrough::normalize_with_aliases(&input, &files, &request.aliases)?;
                if answer.used_fallback {
                    return Ok(walkthrough);
                }
                resolve_aliases(&mut input, &request.aliases);
                let document = input.to_string();
                if let Some((path, key)) = &shared
                    && document.len() <= 8 * 1024 * 1024
                    && let Ok(db) = crate::review_state::open(path)
                {
                    let _ = db.execute(
                        include_str!("../../../config/review-state/write-walkthrough.sql"),
                        [key, &document],
                    );
                }
                if let Some(path) = &cache {
                    // A walkthrough that can't be cached still shows.
                    let _ = store::replace_file(path, &document);
                }
                Ok(walkthrough)
            });
            let _ = sender.send(Update::Done(result.map_err(|error| format!("{error:#}"))));
            WAKE.notify_one();
        });
        Generation { updates, task }
    }

    fn shared_record(&self, state: &ReviewState) -> Option<(PathBuf, String)> {
        let db = self.shared_db.as_ref()?;
        let mut files =
            state.files.iter().map(crate::review_state::fingerprint).collect::<Option<Vec<_>>>()?;
        if files.is_empty() {
            return None;
        }
        files.sort_unstable();
        let branch = std::process::Command::new("git")
            .args(["symbolic-ref", "--short", "HEAD"])
            .current_dir(&state.root)
            .output()
            .ok()?;
        let branch = String::from_utf8(branch.stdout).ok()?;
        let source = match (&state.pull_request, &self.source) {
            (Some(pr), _) => vec![
                "github".into(),
                pr.reference.url(),
                pr.head_sha.clone(),
                pr.title.clone(),
                pr.description.clone().unwrap_or_default(),
            ],
            (_, Some(Source::PullRequest(_))) => return None,
            (_, Some(Source::Commit(_))) => vec![
                "commit".into(),
                state.files.first()?.sections.first()?.id.rsplit_once(':')?.1.to_owned(),
            ],
            (_, Some(Source::Range { base, head, symmetric })) => {
                vec!["range".into(), base.clone(), head.clone(), symmetric.to_string()]
            }
            (_, Some(Source::Branch(reference))) => {
                vec!["branch-working-tree".into(), reference.clone()]
            }
            (_, None) => vec!["working-tree".into()],
        };
        let root = state.root.to_str()?;
        let mut parts = vec![
            "walkthrough-v1",
            root,
            branch.trim_end(),
            self.settings.agent.name(),
            self.settings.model.as_deref().unwrap_or(""),
            self.settings.effort.as_deref().unwrap_or(""),
            self.custom_prompt.as_deref().unwrap_or("").trim(),
        ];
        parts.extend(source.iter().map(String::as_str));
        parts.extend(files.iter().map(String::as_str));
        Some((db.clone(), crate::review_state::digest(&parts)))
    }

    fn request(&self, state: &ReviewState, previous: Option<&Walkthrough>) -> prompt::Request {
        let custom = self.custom_prompt.as_deref();
        prompt::request(state, self.source.as_ref(), custom, previous)
    }

    /// Names the answer by everything that shapes it, and by every file's whole diff,
    /// which the prompt only shows cut to a budget. The previous walkthrough is left out,
    /// so regenerating replaces the answer for the review rather than adding one.
    fn cache_path(&self, state: &ReviewState, base: &prompt::Request) -> Option<PathBuf> {
        let cache = self.cache.as_ref()?;
        let mut parts = vec![
            CACHE_VERSION.to_owned(),
            self.settings.agent.name().to_owned(),
            self.settings.model.clone().unwrap_or_default(),
            self.settings.effort.clone().unwrap_or_default(),
            prompt::response_schema().to_string(),
            base.prompt.clone(),
        ];
        for file in &state.files {
            parts.push(file.path.clone());
            parts.push(viewed::fingerprint(file));
        }
        let key = viewed::hash(&parts);
        Some(cache.join(format!("{key}.json")))
    }
}

/// `walkthroughs` where the terminal keeps what it saves, apart from the app's.
pub fn default_cache() -> Option<PathBuf> {
    crate::config::state().map(|state| state.join("walkthroughs"))
}

pub struct Generation {
    updates: UnboundedReceiver<Update>,
    task: JoinHandle<()>,
}

impl Generation {
    /// The next update, if one has come in.
    pub fn poll(&mut self) -> Option<Update> {
        self.updates.try_recv().ok()
    }
}

impl Drop for Generation {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// The answer as JSON, or the first object in it when the agent added words around it.
/// Names every hunk of `input` by its real id instead of the prompt's alias, so a cached
/// answer opens as a walkthrough file, as Codiff's cache does.
fn resolve_aliases(input: &mut serde_json::Value, aliases: &HashMap<String, String>) {
    use serde_json::Value;
    // Trimmed, as reading a walkthrough trims its ids.
    let resolve = |id: &mut Value| {
        if let Some(real) = id.as_str().and_then(|alias| aliases.get(alias.trim())) {
            *id = Value::String(real.clone());
        }
    };
    match input {
        Value::Object(fields) => {
            for (key, value) in fields {
                match (key.as_str(), value) {
                    ("hunkId", id) => resolve(id),
                    ("hunkIds", Value::Array(ids)) => ids.iter_mut().for_each(resolve),
                    (_, value) => resolve_aliases(value, aliases),
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|item| resolve_aliases(item, aliases)),
        _ => {}
    }
}

fn parse_answer(answer: &str) -> anyhow::Result<serde_json::Value> {
    if let Ok(value) = serde_json::from_str(answer) {
        return Ok(value);
    }
    let start = answer.find('{');
    let end = answer.rfind('}');
    match (start, end) {
        (Some(start), Some(end)) if start < end => Ok(serde_json::from_str(&answer[start..=end])?),
        _ => anyhow::bail!("The agent did not return JSON."),
    }
}

#[cfg(test)]
mod tests {
    use codiff_core::repo::{ChangedFile, FileStatus, LoadState, Section, SectionKind};

    use super::*;
    use crate::agent::Agent;

    fn state(patch: &str) -> ReviewState {
        let section = Section {
            id: "a.rs:unstaged".into(),
            kind: SectionKind::Unstaged,
            patch: patch.into(),
            binary: false,
            load_state: LoadState::Ready,
            summary: None,
            identity: None,
        };
        let file = ChangedFile {
            path: "a.rs".into(),
            old_path: None,
            status: FileStatus::Modified,
            generated: false,
            sections: vec![section],
        };
        ReviewState { pull_request: None, root: "/repo".into(), files: vec![file] }
    }

    #[test]
    fn the_cache_key_sees_changes_past_the_prompt_excerpts() {
        let generator = Generator {
            source: None,
            settings: crate::config::Config::default()
                .agent_settings(Some(Agent::Claude), |_| true)
                .unwrap(),
            custom_prompt: None,
            cache: Some("/cache".into()),
            shared_db: None,
        };
        // The prompt keeps the first 8,000 characters of this hunk, so the last line
        // differs only past the excerpt.
        let patch = |last: &str| format!("@@ -1,2 +1,2 @@\n-{}\n+{last}\n", "x".repeat(9_000));
        let (before, after) = (state(&patch("one")), state(&patch("two")));
        let (first, second) = (generator.request(&before, None), generator.request(&after, None));
        assert_eq!(first.prompt, second.prompt);
        assert_ne!(generator.cache_path(&before, &first), generator.cache_path(&after, &second));
    }

    #[test]
    fn a_cached_answer_names_hunks_by_their_real_ids_even_padded() {
        let aliases = HashMap::from([("h1".to_owned(), "a.rs:unstaged:h1".to_owned())]);
        let mut input = serde_json::json!({ "chapters": [{ "stops": [{
            "hunkIds": [" h1 "], "notes": [{ "hunkId": "h1 ", "body": "B." }]
        }] }] });
        super::resolve_aliases(&mut input, &aliases);
        let stop = &input["chapters"][0]["stops"][0];
        assert_eq!(stop["hunkIds"][0], "a.rs:unstaged:h1");
        assert_eq!(stop["notes"][0]["hunkId"], "a.rs:unstaged:h1");
    }
}
