//! One-off questions to an agent about a line of the review, as Codiff's Ask does for a
//! review note.

use codiff_core::prompt::source_input;
use codiff_core::repo::{ChangedFile, LoadState, ReviewState, SectionKind};
use codiff_core::source::Source;
use serde_json::{Value, json};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::agent::{self, Settings};
use crate::tui::WAKE;

const MAX_PATCH_CHARS: usize = 24_000;
const MAX_OTHER_FILES: usize = 40;

/// The line a question is about.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub path: String,
    /// The index of the file's section that holds the line.
    pub section: usize,
    pub line: u32,
    /// Whether the line is on the old side, as a deleted line is.
    pub old_side: bool,
    /// The line's code.
    pub text: String,
}

impl Target {
    /// Names the line for the screen, such as `src/app.rs:12`.
    pub fn label(&self) -> String {
        let side = if self.old_side { " (old)" } else { "" };
        format!("{}:{}{side}", self.path, self.line)
    }
}

/// The prompt for `question` about `target`, following Codiff's review assistant.
pub fn prompt(
    state: &ReviewState,
    source: Option<&Source>,
    target: &Target,
    question: &str,
    agent: &str,
) -> String {
    let file = state.files.iter().find(|file| file.path == target.path);
    let section = file.and_then(|file| file.sections.get(target.section));
    let focus = file.map(|file| {
        json!({
            "file": file_digest(file),
            "patchExcerpt": match section {
                Some(section) if !section.patch.is_empty() => truncate(&section.patch),
                Some(section) => truncate(section.summary.as_deref().unwrap_or_default()),
                None => "No patch context available.".to_owned(),
            },
            "section": section.map(|section| json!({
                "binary": section.binary,
                "kind": match section.kind {
                    SectionKind::Staged => "staged",
                    SectionKind::Unstaged => "unstaged",
                    SectionKind::Commit => "commit",
                    SectionKind::PullRequest => "pull-request",
                },
                "loadState": match section.load_state {
                    LoadState::Ready => "ready",
                    LoadState::Binary => "binary",
                    LoadState::Deferred => "deferred",
                    LoadState::TooLarge => "too-large",
                    LoadState::Directory => "directory",
                    LoadState::Error => "error",
                },
                "summary": section.summary,
            })),
        })
    });
    let nearby: Vec<Value> = state
        .files
        .iter()
        .filter(|file| file.path != target.path)
        .take(MAX_OTHER_FILES)
        .map(file_digest)
        .collect();
    let input = json!({
        "comment": {
            "body": question,
            "filePath": target.path,
            "lineNumber": target.line,
            "side": if target.old_side { "deletions" } else { "additions" },
        },
        "focus": focus,
        "nearbyFiles": nearby,
        "root": state.root.to_string_lossy(),
        "source": source_input(state, source),
        "walkthroughNote": null,
    });
    let digest = serde_json::to_string_pretty(&input).unwrap_or_default();
    format!(
        r#"You are {agent} inside codiff.

A human reviewer wrote a rough inline review note and asked {agent}.
Reply as a concise assistant in the same inline conversation.
Use only the repository change digest below; do not inspect the repository or run shell commands.
If there is walkthrough context, use it as review orientation, not as proof.
If source.description is present, treat it as author-written PR intent and orientation, not proof of behavior. The changed files and patch excerpt remain the source of truth for what changed.
You are the code-review expert in this conversation, so explain the change directly.

Your job:
- Turn vague unease into coherent, actionable review feedback.
- If the note asks "why", explain why this change is needed based on the diff.
- If useful, suggest a clearer review comment the human could use.
- Prefer questions and concrete risks over accusations.
- Do not hedge. Avoid words and phrases like "appears", "seems", "might", "likely", "probably", "I think", "I suspect", and "the intent".
- Say "This change introduces...", "This change moves...", or "This is needed because..." instead of "This change appears to...".
- If the diff does not provide enough evidence, state the concrete uncertainty after the explanation.
- Do not say the change is correct unless the diff proves it.
- Do not invent bugs, unstated requirements, or files outside the digest.
- Keep the reply under 180 words.
- Markdown is allowed.

Repository change digest:
{digest}
"#
    )
}

/// The JSON schema of the agent's answer.
pub fn schema() -> Value {
    json!({
        "additionalProperties": false,
        "properties": {
            "reply": { "type": "string" },
            "version": { "const": 1, "type": "number" },
        },
        "required": ["version", "reply"],
        "type": "object",
    })
}

/// The reply in the agent's answer, without runs of blank lines.
pub fn reply(answer: &str, agent: &str) -> String {
    let input: Value = serde_json::from_str(answer)
        .or_else(|_| {
            let start = answer.find('{').unwrap_or_default();
            let end = answer.rfind('}').map_or(0, |end| end + 1);
            serde_json::from_str(answer.get(start..end).unwrap_or_default())
        })
        .unwrap_or_default();
    let text = input["reply"].as_str().unwrap_or_default();
    let blank_runs = regex::Regex::new(r"\n{3,}").unwrap();
    let text = blank_runs.replace_all(text, "\n\n").trim().to_owned();
    match text.is_empty() {
        true => format!("{agent} could not produce a useful reply."),
        false => text,
    }
}

fn file_digest(file: &ChangedFile) -> Value {
    let summaries: Vec<&str> = file
        .sections
        .iter()
        .filter_map(|section| section.summary.as_deref())
        .filter(|summary| !summary.trim().is_empty())
        .collect();
    let mut digest = json!({
        "path": file.path,
        "status": format!("{:?}", file.status).to_lowercase(),
        "summaries": summaries,
    });
    if let Some(old_path) = &file.old_path {
        digest["oldPath"] = json!(old_path);
    }
    digest
}

/// `text` cut to [`MAX_PATCH_CHARS`] characters, marked when it was cut.
fn truncate(text: &str) -> String {
    match text.char_indices().nth(MAX_PATCH_CHARS) {
        Some((end, _)) => format!("{}\n...[truncated]", &text[..end]),
        None => text.to_owned(),
    }
}

pub struct Asking {
    /// The question it answers, which its answer carries back.
    id: u64,
    answer: oneshot::Receiver<Result<String, String>>,
    task: JoinHandle<()>,
}

impl Asking {
    pub fn start(
        settings: &Settings,
        state: &ReviewState,
        source: Option<&Source>,
        target: &Target,
        question: &str,
        id: u64,
    ) -> Self {
        let label = settings.agent.label();
        let prompt = prompt(state, source, target, question, label);
        let (settings, root) = (settings.clone(), state.root.clone());
        let timeout = settings.agent.minimum_timeout();
        let (sender, answer) = oneshot::channel();
        let task = tokio::spawn(async move {
            let result = agent::run(&settings, &root, &prompt, &schema(), timeout, |_| {})
                .await
                .map(|answer| reply(&answer.text, label))
                .map_err(|error| format!("{error:#}"));
            let _ = sender.send(result);
            WAKE.notify_one();
        });
        Self { id, answer, task }
    }

    pub fn id(&self) -> u64 {
        self.id
    }

    /// The question's id with its reply, or why there is none, once it has come.
    pub fn poll(&mut self) -> Option<(u64, Result<String, String>)> {
        self.answer.try_recv().ok().map(|answer| (self.id, answer))
    }
}

impl Drop for Asking {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[cfg(test)]
mod tests {
    use codiff_core::repo::{FileStatus, Section};

    use super::*;

    fn file(path: &str) -> ChangedFile {
        ChangedFile {
            path: path.into(),
            old_path: None,
            status: FileStatus::Modified,
            generated: false,
            sections: vec![Section {
                id: format!("{path}:unstaged"),
                kind: SectionKind::Unstaged,
                patch: "@@ -1 +1 @@\n-old\n+new\n".into(),
                binary: false,
                load_state: LoadState::Ready,
                summary: None,
                identity: None,
            }],
        }
    }

    #[test]
    fn asks_about_the_line_with_its_patch() {
        let state = ReviewState {
            pull_request: None,
            root: "/repo".into(),
            files: vec![file("a.rs"), file("b.rs")],
        };
        let target = Target {
            path: "a.rs".into(),
            section: 0,
            line: 1,
            old_side: false,
            text: "new".into(),
        };
        let prompt = prompt(&state, None, &target, "Why rename this?", "Claude Code");
        assert!(prompt.starts_with("You are Claude Code inside codiff."));
        let digest: Value =
            serde_json::from_str(prompt.split("Repository change digest:\n").nth(1).unwrap())
                .unwrap();
        assert_eq!(digest["comment"]["body"], "Why rename this?");
        assert_eq!(digest["comment"]["lineNumber"], 1);
        assert_eq!(digest["comment"]["side"], "additions");
        assert_eq!(digest["focus"]["patchExcerpt"], "@@ -1 +1 @@\n-old\n+new\n");
        assert_eq!(digest["focus"]["section"]["kind"], "unstaged");
        assert_eq!(digest["nearbyFiles"][0]["path"], "b.rs");
        assert_eq!(digest["nearbyFiles"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn reads_the_reply() {
        assert_eq!(reply(r#"{"version":1,"reply":" a\n\n\n\nb "}"#, "Pi"), "a\n\nb");
        assert_eq!(reply("Sure: {\"version\":1,\"reply\":\"ok\"}", "Pi"), "ok");
        assert_eq!(reply("{}", "Pi"), "Pi could not produce a useful reply.");
        assert_eq!(truncate(&"x".repeat(24_001)).len(), 24_000 + "\n...[truncated]".len());
    }
}
