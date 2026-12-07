//! The request an agent gets to write a walkthrough: a prompt holding a digest of the
//! diff, with patch excerpts cut to a budget, and the schema its answer must follow.

use std::collections::HashMap;
use std::time::Duration;

use serde_json::{Value, json};

use crate::hunks::{HunkKind, WalkthroughHunk, section_hunks};
use crate::repo::{FileStatus, LoadState, ReviewState, SectionKind};
use crate::source::Source;
use crate::walkthrough::Walkthrough;

const MAX_TOTAL_PATCH_CHARS: usize = 60_000;
const MAX_LARGE_TOTAL_PATCH_CHARS: usize = 35_000;
const MAX_SMALL_SECTION_PATCH_CHARS: usize = 8_000;
const MAX_SECTION_PATCH_CHARS: usize = 2_500;
const MAX_LARGE_SECTION_PATCH_CHARS: usize = 700;
const BASE_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_TIMEOUT: Duration = Duration::from_secs(300);
const INCLUDED_FILES: usize = 8;
const INCLUDED_HUNKS: usize = 12;
const TIMEOUT_PER_EXTRA_FILE: Duration = Duration::from_secs(1);
const TIMEOUT_PER_EXTRA_HUNK: Duration = Duration::from_secs(2);
const MAX_CHAPTERS: usize = 6;
const MAX_DESCRIPTION_CHARS: usize = 4_000;
const MAX_STOPS: usize = 14;
const MAX_HUNKS_PER_GROUP: usize = 14;

pub struct Request {
    pub prompt: String,
    /// The short ids the prompt gives hunks, such as `h1`, mapped to their real ids.
    pub aliases: HashMap<String, String>,
}

/// Builds the prompt for `state`, read from `source`, with the user's own instructions.
/// A `previous` walkthrough is summarized for the agent to update.
pub fn request(
    state: &ReviewState,
    source: Option<&Source>,
    custom: Option<&str>,
    previous: Option<&Walkthrough>,
) -> Request {
    let (digest, aliases) = digest(state, source);
    let custom = match custom.map(str::trim) {
        Some(custom) if !custom.is_empty() => format!(
            "Custom walkthrough instructions:
{custom}

Use these instructions to customize language, tone, and review detail. If they conflict with the JSON schema, repository digest, hunk ids, or review-order constraints above, keep codiff's constraints and the digest as the source of truth.
"
        ),
        _ => String::new(),
    };
    let guidance = sizing_guidance(state.files.len(), aliases.len());
    let prompt = format!(
        "You are authoring codiff's narrative walkthrough JSON.

Return JSON only. Do not inspect the repository or run shell commands; use only the repository digest below.
If source.description is present, treat it as author-written PR intent and orientation, not proof of behavior. The changed files, patches, and hunk data remain the source of truth for what changed.

{}
{custom}{}
Repository change digest:
{digest}
",
        guidance,
        previous.map(previous_input).unwrap_or_default()
    );
    Request { prompt, aliases }
}

/// The walkthrough being replaced, without its hunk ids, which the new digest's aliases
/// replace.
fn previous_input(walkthrough: &Walkthrough) -> String {
    let chapters: Vec<Value> = walkthrough
        .chapters
        .iter()
        .map(|chapter| {
            let stops: Vec<Value> = chapter
                .stops
                .iter()
                .map(|stop| json!({ "prose": stop.prose, "title": stop.group.title.clone().unwrap_or_default() }))
                .collect();
            json!({ "blurb": chapter.blurb, "stops": stops, "title": chapter.title })
        })
        .collect();
    let summary = json!({
        "chapters": chapters,
        "focus": walkthrough.focus,
        "title": walkthrough.title,
    });
    format!(
        "Previous walkthrough to update:
{summary}

Re-author it for the current digest. Keep stops that are still accurate, revise changed explanations, add new review ideas, and remove ideas whose code is gone. Re-anchor every stop to the current digest's hunk aliases; never reuse ids or anchors from the previous walkthrough. Return the complete updated walkthrough.
"
    )
}

/// How long an agent may take on `request` for `state`: longer for bigger diffs, within
/// five minutes, and never below the agent's own `minimum`.
pub fn timeout(state: &ReviewState, request: &Request, minimum: Duration) -> Duration {
    let (files, hunks) = (state.files.len(), request.aliases.len());
    let extra_files = u32::try_from(files.saturating_sub(INCLUDED_FILES)).unwrap_or(u32::MAX);
    let extra_hunks = u32::try_from(hunks.saturating_sub(INCLUDED_HUNKS)).unwrap_or(u32::MAX);
    let estimate = BASE_TIMEOUT
        .saturating_add(TIMEOUT_PER_EXTRA_FILE.saturating_mul(extra_files))
        .saturating_add(TIMEOUT_PER_EXTRA_HUNK.saturating_mul(extra_hunks));
    estimate.max(minimum).min(MAX_TIMEOUT)
}

/// The JSON schema of the agent's answer. Every key is required and no other is allowed,
/// as strict structured output asks.
pub fn response_schema() -> Value {
    let strict = |properties: Value| {
        let required: Vec<&String> = properties.as_object().unwrap().keys().collect();
        json!({
            "additionalProperties": false,
            "properties": properties,
            "required": required,
            "type": "object",
        })
    };
    let stop = strict(json!({
        "hunkIds": {
            "items": { "type": "string" },
            "maxItems": MAX_HUNKS_PER_GROUP,
            "minItems": 1,
            "type": "array",
        },
        "id": { "type": "string" },
        "importance": { "enum": ["critical", "normal", "context"], "type": "string" },
        "prose": { "type": "string" },
        "title": { "maxLength": 80, "type": "string" },
    }));
    let chapter = strict(json!({
        "blurb": { "type": "string" },
        "icon": {
            "enum": ["bug", "wrench", "path", "flask", "beaker", "doc", "gear"],
            "type": "string",
        },
        "id": { "type": "string" },
        "stops": { "items": stop, "maxItems": MAX_STOPS, "type": "array" },
        "title": { "maxLength": 16, "type": "string" },
    }));
    strict(json!({
        "chapters": { "items": chapter, "maxItems": MAX_CHAPTERS, "type": "array" },
        "focus": { "type": "string" },
        "kind": { "const": "narrative", "type": "string" },
        "title": { "type": "string" },
        "version": { "const": 4, "type": "number" },
    }))
}

/// The diff as JSON, with each hunk named by a short alias and patches cut to a budget
/// that shrinks as the review grows.
fn digest(state: &ReviewState, source: Option<&Source>) -> (String, HashMap<String, String>) {
    let (section_budget, total_budget) = match state.files.len() {
        count if count > 32 => (MAX_LARGE_SECTION_PATCH_CHARS, MAX_LARGE_TOTAL_PATCH_CHARS),
        count if count > 8 => (MAX_SECTION_PATCH_CHARS, MAX_TOTAL_PATCH_CHARS),
        _ => (MAX_SMALL_SECTION_PATCH_CHARS, MAX_TOTAL_PATCH_CHARS),
    };
    let mut aliases = HashMap::new();
    let mut remaining_total = total_budget;
    let mut files = Vec::new();
    for file in &state.files {
        let mut sections = Vec::new();
        for section in &file.sections {
            let section_hunks = section_hunks(file, section);
            let mut remaining = remaining_total.min(section_budget);
            let mut hunks = Vec::new();
            for (index, hunk) in section_hunks.iter().enumerate() {
                let alias = format!("h{}", aliases.len() + 1);
                aliases.insert(alias.clone(), hunk.id.clone());
                // Each hunk gets an even share of what the earlier ones left.
                let fair = remaining / (section_hunks.len() - index);
                let excerpt = match &hunk.hunk {
                    Some(patch) if hunk.kind == HunkKind::Patch => excerpt(&patch.patch, fair),
                    _ => String::new(),
                };
                let used = excerpt.chars().count();
                remaining -= used;
                remaining_total -= used;
                hunks.push(hunk_input(hunk, alias, excerpt));
            }
            let mut input = json!({
                "binary": section.binary,
                "hunks": hunks,
                "id": section.id,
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
            });
            if let Some(summary) = &section.summary {
                input["summary"] = json!(summary);
            }
            sections.push(input);
        }
        let mut input = json!({
            "path": file.path,
            "sections": sections,
            "status": match file.status {
                FileStatus::Added => "added",
                FileStatus::Deleted => "deleted",
                FileStatus::Modified => "modified",
                FileStatus::Renamed => "renamed",
                FileStatus::Untracked => "untracked",
                FileStatus::Conflicted => "conflicted",
            },
        });
        if let Some(old_path) = &file.old_path {
            input["oldPath"] = json!(old_path);
        }
        if file.generated {
            input["generated"] = json!(true);
            input["generatedReason"] = json!(
                "Generated-like file; codiff exposes each changed section as one synthetic hunk."
            );
        }
        files.push(input);
    }
    let input = json!({
        "files": files,
        "root": state.root.to_string_lossy(),
        "source": source_input(state, source),
    });
    (input.to_string(), aliases)
}

/// What is under review, as a prompt names it. A pull request comes with its title and
/// its author's description, cut as Codiff cuts it.
pub fn source_input(state: &ReviewState, source: Option<&Source>) -> Value {
    if let Some(pull_request) = &state.pull_request {
        let reference = &pull_request.reference;
        let mut input = json!({
            "headSha": pull_request.head_sha,
            "host": "github.com",
            "number": reference.number,
            "owner": reference.owner,
            "projectPath": format!("{}/{}", reference.owner, reference.repo),
            "provider": "github",
            "repo": reference.repo,
            "title": pull_request.title,
            "type": "pull-request",
            "url": reference.url(),
        });
        if let Some(description) = &pull_request.description {
            input["description"] =
                json!(match description.char_indices().nth(MAX_DESCRIPTION_CHARS) {
                    Some((end, _)) => format!("{}\n...[truncated]", &description[..end]),
                    None => description.clone(),
                });
        }
        return input;
    }
    match source {
        None => json!({ "type": "working-tree" }),
        Some(Source::Commit(reference)) => json!({ "type": "commit", "ref": reference }),
        Some(Source::Range { base, head, symmetric }) => {
            json!({ "type": "range", "baseRef": base, "headRef": head, "symmetric": symmetric })
        }
        Some(Source::Branch(reference)) => json!({ "type": "branch", "ref": reference }),
        Some(Source::PullRequest(reference)) => {
            json!({ "type": "pull-request", "url": reference.url() })
        }
    }
}

fn hunk_input(hunk: &WalkthroughHunk, alias: String, patch: String) -> Value {
    let Some(patch_hunk) = hunk.hunk.as_ref().filter(|_| hunk.kind == HunkKind::Patch) else {
        return json!({
            "added": hunk.added,
            "deleted": hunk.deleted,
            "id": alias,
            "kind": "synthetic",
            "summary": hunk.summary,
        });
    };
    let lines = |start: u32, count: u32| {
        let end = start + count.saturating_sub(1);
        if start == end { start.to_string() } else { format!("{start}-{end}") }
    };
    let range = patch_hunk.range;
    json!({
        "added": hunk.added,
        "deleted": hunk.deleted,
        "header": patch_hunk.header,
        "id": alias,
        "kind": "patch",
        "newLines": lines(range.addition_start, range.addition_count),
        "oldLines": lines(range.deletion_start, range.deletion_count),
        "patch": patch,
    })
}

/// `patch` cut to `max` characters, ending in `…` when it was cut.
fn excerpt(patch: &str, max: usize) -> String {
    if patch.chars().count() <= max {
        return patch.to_owned();
    }
    let kept: String = patch.chars().take(max.saturating_sub(1)).collect();
    if max <= 1 { kept } else { format!("{kept}…") }
}

fn sizing_guidance(files: usize, hunks: usize) -> String {
    let focused_small = hunks <= 12 || (files <= 4 && hunks <= 16);
    let stops = if hunks <= 4 {
        "Use at most 2 main-path stops"
    } else if focused_small {
        "Use at most 3 main-path stops"
    } else if files <= 8 && hunks <= 32 {
        "Use at most 5 main-path stops"
    } else if files <= 16 {
        "Aim for 5-9 main-path stops"
    } else {
        "Aim for 6-9 main-path stops"
    };
    let chapters = if files <= 2 {
        "Use 1 story chapter".to_owned()
    } else if focused_small {
        "Use at most 2 story chapters".to_owned()
    } else if files <= 8 && hunks <= 32 {
        "Use at most 3 story chapters".to_owned()
    } else {
        format!("Use 2-{MAX_CHAPTERS} story chapters")
    };
    format!(
        "Coverage contract:
- The digest has {files} files and {hunks} reviewable hunks. Put the highest-leverage review path in chapters[]; codiff preserves everything else as support.
- Digest hunk ids are compact request-local aliases like h1 and h2. Return those aliases exactly; codiff maps them back to stable live-diff ids.
- Every patch hunk contains its own bounded patch excerpt. Use that excerpt to associate each alias with its exact change; an excerpt ending in … is truncated.
- Define chapters[] in display order. Inside each chapter, define stops[] in display order.
- Use stable item ids like s1, s2, ... for main stops. Do not invent hunk ids.
- Default to one review idea per stop. Include multiple hunkIds when the hunks implement the same idea, especially in small diffs.

Grouping contract:
- {stops}; this is a ceiling, not a target. Use fewer whenever they still preserve distinct state transitions, submission paths, or runtime contracts. Never exceed {MAX_STOPS}.
- {chapters}. A chapter is a conceptual group, not a file. For one- or two-file diffs, prefer one chapter unless there are clearly separate review phases.
- Chapter titles render in a compact top bar: keep each title to 1-2 short words and at most 16 characters, e.g. \"UI\", \"CLI\", \"Tests\", \"Docs\", \"Runtime\", \"Cleanup\".
- Every stop must have a concise semantic title that names the review idea in roughly 2-6 words, e.g. \"Prevent duplicate payments\" or \"Preserve offline drafts\". Never use a filename or path as a stop title.
- A stop may contain at most {MAX_HUNKS_PER_GROUP} hunkIds. Use multiple hunkIds when the prose needs those hunks read together to understand one invariant, behavior, or repeated pattern.
- A Git hunk boundary is not a walkthrough boundary. Group hunks that only make sense together, and never create a stop whose explanation depends primarily on code assigned to another stop.
- Generated-like files have \"generated\": true and one synthetic hunk per changed section. Never split them; main-path them only when they explain behavior, like snapshots proving output.
- For 1-4 total hunks, usually write 1-2 stops. Similar same-file hunks should usually be one stop with multiple hunkIds, not separate chapters or stops.
- Split distant same-file hunks into separate consecutive stops when they deserve separate prose. Do not make a chapter-sized stop.
- Do not group a whole large file into one stop when its hunks implement distinct workflows, state transitions, or submission paths.
- Put hunkIds in the exact display order you want codiff to render. Out-of-line and cross-file order is allowed when it improves reviewer comprehension.
- Do not provide added/deleted counts, status, oldPath, section ids, display labels, path, repo, source, generatedAt, agent, or meta; codiff computes those.
- Leave secondary, mechanical, docs-only, generated, styling, fixture, and repeated-pattern hunks out of chapters[]. codiff automatically places every unreferenced hunk in support.
"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::repo::{ChangedFile, Section};

    fn file(path: &str, patch: &str) -> ChangedFile {
        ChangedFile {
            path: path.into(),
            old_path: None,
            status: FileStatus::Modified,
            generated: false,
            sections: vec![Section {
                id: format!("{path}:unstaged"),
                kind: SectionKind::Unstaged,
                patch: patch.into(),
                binary: false,
                load_state: LoadState::Ready,
                summary: None,
                identity: None,
            }],
        }
    }

    fn hunk(start: u32, body: &str) -> String {
        format!("@@ -{start},1 +{start},1 @@\n-old\n+{body}\n")
    }

    fn state(files: Vec<ChangedFile>) -> ReviewState {
        ReviewState { pull_request: None, root: "/repo".into(), files }
    }

    fn digest_of(request: &Request) -> Value {
        let json = request.prompt.split("Repository change digest:\n").nth(1).unwrap();
        serde_json::from_str(json.trim()).unwrap()
    }

    #[test]
    fn names_hunks_by_aliases_in_file_order() {
        let patch = format!("{}{}", hunk(1, "a"), hunk(9, "b"));
        let state = state(vec![file("a.rs", &patch), file("b.rs", &hunk(3, "c"))]);
        let request = request(&state, None, None, None);
        assert_eq!(request.aliases.len(), 3);
        assert_eq!(request.aliases["h2"], "a.rs:unstaged:h2");
        assert_eq!(request.aliases["h3"], "b.rs:unstaged:h1");

        let digest = digest_of(&request);
        let first = &digest["files"][0]["sections"][0]["hunks"][0];
        assert_eq!(first["id"], "h1");
        assert_eq!(first["newLines"], "1");
        assert_eq!(first["patch"], "@@ -1,1 +1,1 @@\n-old\n+a");
        assert_eq!(digest["source"]["type"], "working-tree");
        assert!(request.prompt.contains("The digest has 2 files and 3 reviewable hunks."));
        assert!(request.prompt.contains("Use at most 2 main-path stops"));
        assert!(!request.prompt.contains("Custom walkthrough instructions"));
    }

    #[test]
    fn cuts_patches_to_a_fair_share_of_the_section_budget() {
        let long = "x".repeat(6_000);
        let patch = format!("{}{}", hunk(1, &long), hunk(9, &long));
        let request =
            request(&state(vec![file("a.rs", &patch)]), None, Some("  Answer in Korean.  "), None);
        let digest = digest_of(&request);
        let hunks = &digest["files"][0]["sections"][0]["hunks"];
        let first = hunks[0]["patch"].as_str().unwrap();
        let second = hunks[1]["patch"].as_str().unwrap();
        assert_eq!(first.chars().count(), 4_000);
        assert!(first.ends_with('…'));
        assert_eq!(second.chars().count(), 4_000);
        assert!(request.prompt.contains("Custom walkthrough instructions:\nAnswer in Korean.\n"));
    }

    #[test]
    fn summarizes_the_walkthrough_being_replaced_without_its_hunk_ids() {
        let state = state(vec![file("a.rs", &hunk(1, "a"))]);
        let previous = crate::walkthrough::normalize(
            &json!({
                "version": 4, "kind": "narrative", "title": "Old", "focus": "Old focus.",
                "chapters": [{ "id": "c", "title": "Core", "icon": "path", "blurb": "B.", "stops": [
                    { "id": "s1", "title": "Keep names", "importance": "normal", "prose": "Old prose.", "hunkIds": ["a.rs:unstaged:h1"] }
                ]}]
            }),
            &state.files,
        )
        .unwrap();
        let prompt = request(&state, None, None, Some(&previous)).prompt;
        let (before, digest) = prompt.split_once("Repository change digest:").unwrap();
        assert!(before.contains("Previous walkthrough to update:"));
        assert!(before.contains(r#""prose":"Old prose.","title":"Keep names""#), "{before}");
        assert!(!prompt.contains("a.rs:unstaged:h1"));
        assert!(digest.contains(r#""id":"h1""#));
        assert!(!request(&state, None, None, None).prompt.contains("Previous walkthrough"));
    }

    #[test]
    fn a_pull_request_brings_its_title_and_description() {
        use crate::repo::pull_request::PullRequest;
        use crate::source::PullRequestRef;
        let mut state = state(vec![file("a.rs", &hunk(1, "a"))]);
        let reference = PullRequestRef { owner: "o".into(), repo: "r".into(), number: 7 };
        state.pull_request = Some(PullRequest {
            reference: reference.clone(),
            title: "Name things".into(),
            description: Some("x".repeat(4_001)),
            head_sha: "abc".into(),
            author: Some("me".into()),
            node_id: "PR_1".into(),
            viewed: None,
            comments: Vec::new(),
        });
        let source = source_input(&state, Some(&Source::PullRequest(reference)));
        assert_eq!(source["type"], "pull-request");
        assert_eq!(source["title"], "Name things");
        assert_eq!(source["headSha"], "abc");
        assert_eq!(source["url"], "https://github.com/o/r/pull/7");
        assert!(source["description"].as_str().unwrap().ends_with("x\n...[truncated]"));
    }

    #[test]
    fn excerpts_count_characters() {
        assert_eq!(excerpt("🙂🙃😉", 3), "🙂🙃😉");
        assert_eq!(excerpt("🙂🙃😉", 2), "🙂…");
        assert_eq!(excerpt("🙂🙃😉", 1), "");
    }

    #[test]
    fn gives_big_reviews_more_time() {
        let time = |state: &ReviewState, minimum| {
            timeout(state, &request(state, None, None, None), Duration::from_secs(minimum))
        };
        let small = state(vec![file("a.rs", &hunk(1, "a"))]);
        assert_eq!(time(&small, 90), Duration::from_secs(90));
        assert_eq!(time(&small, 180), Duration::from_secs(180));
        let files: Vec<ChangedFile> =
            (0..20).map(|n| file(&format!("f{n}.rs"), &hunk(1, "a"))).collect();
        // 12 extra files and 8 extra hunks.
        assert_eq!(time(&state(files), 90), Duration::from_secs(90 + 12 + 16));
        let files: Vec<ChangedFile> =
            (0..200).map(|n| file(&format!("f{n}.rs"), &hunk(1, "a"))).collect();
        assert_eq!(time(&state(files), 90), Duration::from_secs(300));
    }

    #[test]
    fn the_schema_requires_every_key() {
        let schema = response_schema();
        assert_eq!(schema["required"], json!(["chapters", "focus", "kind", "title", "version"]));
        let stop = &schema["properties"]["chapters"]["items"]["properties"]["stops"]["items"];
        assert_eq!(stop["required"], json!(["hunkIds", "id", "importance", "prose", "title"]));
        assert_eq!(stop["additionalProperties"], json!(false));
    }
}
