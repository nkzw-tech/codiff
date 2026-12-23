//! GitHub pull requests, read with `gh api` as Codiff reads them, so their sections and
//! hunk ids match Codiff's.

use std::collections::{BTreeSet, HashMap};
use std::path::Path;
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use regex::Regex;
use serde_json::Value;

use super::{ChangedFile, FileStatus, LoadState, Section, SectionKind, file_sort};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::git::git;
use crate::process;
use crate::source::{PullRequestRef, github_repository};

/// Git and GitHub mark a binary file with this line in its patch.
static BINARY_PATCH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^Binary files .* differ").unwrap());

/// What codiff shows about a pull request besides its files.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequest {
    pub reference: PullRequestRef,
    pub title: String,
    /// The author's description, which a walkthrough takes as intent, not proof.
    pub description: Option<String>,
    pub head_sha: String,
    pub base_sha: Option<String>,
    pub author: Option<String>,
    /// GitHub's id for the pull request, which marking files as viewed takes.
    pub node_id: String,
    /// The files the reviewer has marked viewed on GitHub, when GitHub could say for this
    /// head.
    pub viewed: Option<BTreeSet<String>>,
    /// Review comments still in a thread nobody resolved, on lines the diff still has.
    pub comments: Vec<ReviewComment>,
}

#[derive(serde::Deserialize)]
pub struct OpenPullRequest {
    pub number: u32,
    pub title: String,
}

pub struct OpenPullRequestPage {
    pub entries: Vec<OpenPullRequest>,
    pub next_cursor: Option<String>,
}

/// Mirrors the desktop's open PR picker: exact numbers or GitHub title search,
/// scoped to this repository and sorted by last update.
pub async fn list_open(
    root: &Path,
    owner: &str,
    repo: &str,
    search: &str,
    after: Option<&str>,
    per_page: usize,
) -> Result<OpenPullRequestPage> {
    let search: String = search.trim().chars().take(200).collect();
    let number = search.strip_prefix(['#', '!']).unwrap_or(&search);
    if (1..=10).contains(&number.len())
        && !number.starts_with('0')
        && number.bytes().all(|c| c.is_ascii_digit())
    {
        #[derive(serde::Deserialize)]
        struct Detail {
            state: String,
            #[serde(flatten)]
            pr: OpenPullRequest,
        }
        let path = format!("repos/{owner}/{repo}/pulls/{number}");
        let entry = match gh(root, &[&path], None).await {
            Ok(bytes) => {
                let detail: Detail =
                    serde_json::from_slice(&bytes).context("Invalid GitHub pull request")?;
                (detail.state == "open").then_some(detail.pr)
            }
            Err(err) if err.to_string().contains("(HTTP 404)") => None,
            Err(err) => return Err(err),
        };
        return Ok(OpenPullRequestPage { entries: entry.into_iter().collect(), next_cursor: None });
    }

    let request = if search.is_empty() {
        serde_json::json!({
            "query": include_str!("../../../../config/github/list-pull-requests.graphql"),
            "variables": {
                "owner": owner, "name": repo, "states": ["OPEN"],
                "order": { "field": "UPDATED_AT", "direction": "DESC" },
                "first": per_page, "after": after
            }
        })
    } else {
        // Quote each word so the filter text stays inside the chosen repository and state.
        let mut query = format!("repo:{owner}/{repo} is:pr is:open in:title sort:updated-desc");
        for term in search.replace(['"', '\\'], " ").split_whitespace() {
            query.push_str(&format!(" \"{term}\""));
        }
        serde_json::json!({
            "query": include_str!("../../../../config/github/search-pull-requests.graphql"),
            "variables": { "search": query, "first": per_page, "after": after }
        })
    };
    let data: Value = serde_json::from_slice(
        &gh(root, &["graphql", "--input", "-"], Some(request.to_string().as_bytes())).await?,
    )?;
    let connection = if search.is_empty() {
        &data["data"]["repository"]["pullRequests"]
    } else {
        &data["data"]["search"]
    };
    let nodes: Vec<Option<OpenPullRequest>> = serde_json::from_value(connection["nodes"].clone())
        .context("Invalid GitHub pull request list")?;
    let next_cursor = if connection["pageInfo"]["hasNextPage"]
        .as_bool()
        .context("Missing GitHub page information")?
    {
        Some(
            connection["pageInfo"]["endCursor"]
                .as_str()
                .context("Missing GitHub page cursor")?
                .to_owned(),
        )
    } else {
        None
    };
    Ok(OpenPullRequestPage { entries: nodes.into_iter().flatten().collect(), next_cursor })
}

/// A comment of a pull request review, on one line or ending on it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewComment {
    pub id: u64,
    /// The comment this one answers, which starts its thread.
    pub in_reply_to: Option<u64>,
    pub author: String,
    pub body: String,
    pub path: String,
    pub line: u32,
    /// Whether the line is on the old side of the diff, as GitHub's LEFT.
    pub old_side: bool,
    /// Where a comment on several lines starts.
    pub start_line: Option<u32>,
}

/// Only a 404 on initial PR metadata can trigger a remote suggestion.
#[derive(Debug)]
pub struct MissingPullRequest(pub PullRequestRef);

impl std::fmt::Display for MissingPullRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "PR #{} not found on {}/{}", self.0.number, self.0.owner, self.0.repo)
    }
}

impl std::error::Error for MissingPullRequest {}

pub async fn exists(root: &Path, reference: &PullRequestRef) -> bool {
    read_metadata(root, reference).await.is_ok_and(|pr| pr["number"] == reference.number)
}

/// Reads the pull request's files and details. The repository must have a remote for
/// the pull request's repository, as Codiff requires.
pub async fn read(
    root: &Path,
    reference: &PullRequestRef,
) -> Result<(Vec<ChangedFile>, PullRequest)> {
    let base = format!("repos/{}/{}/pulls/{}", reference.owner, reference.repo, reference.number);
    let files_path = format!("{base}/files?per_page=100");
    let files_args = ["--paginate", "--slurp", files_path.as_str()];
    let mut before = match read_metadata(root, reference).await {
        Err(err) if err.to_string().contains("(HTTP 404)") => {
            return Err(MissingPullRequest(reference.clone()).into());
        }
        result => result?,
    };
    let mut retried = false;
    let (metadata, pages, diff, viewed, comments) = loop {
        let (pages, diff, viewed, comments) = tokio::try_join!(
            gh(root, &files_args, None),
            read_diff(root, &base),
            async { Ok(read_viewed(root, reference).await.ok()) },
            read_comments(root, reference),
        )?;
        let after = read_metadata(root, reference).await?;
        if after["head"]["sha"].as_str().is_some_and(|head| !head.is_empty())
            && before["head"]["sha"] == after["head"]["sha"]
            && before["base"]["sha"] == after["base"]["sha"]
        {
            break (after, pages, diff, viewed, comments);
        }
        if retried {
            bail!("The pull request changed while loading. Refresh to review the latest diff.");
        }
        before = after;
        retried = true;
    };
    let head_sha =
        metadata["head"]["sha"].as_str().context("Missing pull request head")?.to_owned();
    let remote = check_remote(root, reference, &head_sha).await?;
    if matches!(head_sha.len(), 40 | 64)
        && head_sha.bytes().all(|c| c.is_ascii_hexdigit())
        && !crate::git::git_ok(root, &["cat-file", "-e", &format!("{head_sha}^{{commit}}")]).await
    {
        let number = reference.number;
        let refspec = format!("+refs/pull/{number}/head:refs/codiff/pull-requests/{number}/head");
        // Keep the API diff usable when the clone cannot fetch over its Git transport.
        let _ = tokio::time::timeout(
            Duration::from_secs(10),
            git(root, &["fetch", "--no-tags", "--no-write-fetch-head", "--", &remote, &refspec]),
        )
        .await;
    }
    let pages: Value = serde_json::from_slice(&pages)
        .context("gh returned pull request files that aren't JSON")?;
    let diff = String::from_utf8_lossy(&diff);
    let patches = Chunks::new(split_diff(&diff));
    let mut files: Vec<ChangedFile> = pages
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|page| page.as_array().into_iter().flatten())
        .filter_map(|file| changed_file(reference, file, &patches))
        .collect();
    if let Some(total) = metadata["changed_files"].as_u64()
        && (files.len() as u64) < total
    {
        bail!("GitHub returned only {} of {total} changed files.", files.len());
    }
    files.sort_by(|left, right| file_sort(&left.path, &right.path));

    let description = metadata["body"]
        .as_str()
        .map(|body| body.trim_start_matches(['\r', '\n', ' ', '\t']).trim_end().to_owned())
        .filter(|body| !body.is_empty());
    let pull_request = PullRequest {
        reference: reference.clone(),
        title: metadata["title"].as_str().unwrap_or_default().to_owned(),
        description,
        viewed: viewed.filter(|(head, _)| *head == head_sha).map(|(_, paths)| paths),
        head_sha,
        base_sha: metadata["base"]["sha"].as_str().map(str::to_owned),
        author: metadata["user"]["login"].as_str().map(str::to_owned),
        node_id: metadata["node_id"].as_str().unwrap_or_default().to_owned(),
        comments,
    };
    Ok((files, pull_request))
}

async fn read_diff(root: &Path, path: &str) -> Result<Vec<u8>> {
    let args = ["-H", "Accept: application/vnd.github.v3.diff", path];
    match gh(root, &args, None).await {
        Err(error) => {
            let message = error.to_string();
            if message.contains("diff exceeded the maximum") && message.contains("(HTTP 406)") {
                // GitHub still serves per-file patches in the paginated files response.
                Ok(Vec::new())
            } else {
                Err(error)
            }
        }
        result => result,
    }
}

async fn read_metadata(root: &Path, reference: &PullRequestRef) -> Result<Value> {
    let path = format!("repos/{}/{}/pulls/{}", reference.owner, reference.repo, reference.number);
    serde_json::from_slice(
        &gh(root, &["-H", "Accept: application/vnd.github.full+json", &path], None).await?,
    )
    .context("gh returned pull request details that aren't JSON")
}

/// The review comments of unresolved threads, without those whose line the diff no
/// longer has, which GitHub calls outdated, as Codiff hides them.
async fn read_comments(root: &Path, reference: &PullRequestRef) -> Result<Vec<ReviewComment>> {
    let path = format!(
        "repos/{}/{}/pulls/{}/comments?per_page=100",
        reference.owner, reference.repo, reference.number
    );
    let args = ["--paginate", "--slurp", path.as_str()];
    // Without the resolved threads, every comment shows, which is better than none, so
    // only the comments can fail, and that stops the other reading.
    let resolved = async { Ok(resolved_comment_ids(root, reference).await.unwrap_or_default()) };
    let (pages, resolved) = tokio::try_join!(gh(root, &args, None), resolved)?;
    let pages: Value =
        serde_json::from_slice(&pages).context("gh returned review comments that aren't JSON")?;
    Ok(unresolved_comments(&pages, &resolved))
}

/// The comments of `pages` outside resolved threads. A reply names its thread's first
/// comment, so a reply past the comments GitHub listed for a resolved thread is left
/// out with it.
fn unresolved_comments(pages: &Value, resolved: &BTreeSet<u64>) -> Vec<ReviewComment> {
    pages
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|page| page.as_array().into_iter().flatten())
        .filter_map(|comment| {
            let id = comment["id"].as_u64()?;
            let thread = comment["in_reply_to_id"].as_u64().unwrap_or(id);
            if resolved.contains(&id) || resolved.contains(&thread) {
                return None;
            }
            Some(ReviewComment {
                id,
                in_reply_to: comment["in_reply_to_id"].as_u64(),
                author: comment["user"]["login"].as_str().unwrap_or("GitHub user").to_owned(),
                body: comment["body"].as_str().filter(|body| !body.is_empty())?.to_owned(),
                path: comment["path"].as_str()?.to_owned(),
                line: u32::try_from(comment["line"].as_u64()?).ok()?,
                old_side: comment["side"] == "LEFT",
                start_line: comment["start_line"]
                    .as_u64()
                    .and_then(|line| u32::try_from(line).ok()),
            })
        })
        .collect()
}

const RESOLVED_THREADS_QUERY: &str =
    include_str!("../../../../config/github/resolved-review-threads.graphql");

/// The ids of every comment in a resolved review thread.
async fn resolved_comment_ids(root: &Path, reference: &PullRequestRef) -> Result<BTreeSet<u64>> {
    let mut ids = BTreeSet::new();
    let mut cursor: Option<String> = None;
    loop {
        let mut args = vec![
            "graphql".to_owned(),
            "-f".to_owned(),
            format!("query={RESOLVED_THREADS_QUERY}"),
            "-f".to_owned(),
            format!("owner={}", reference.owner),
            "-f".to_owned(),
            format!("repo={}", reference.repo),
            "-F".to_owned(),
            format!("number={}", reference.number),
        ];
        if let Some(cursor) = &cursor {
            args.extend(["-f".to_owned(), format!("cursor={cursor}")]);
        }
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let response: Value = serde_json::from_slice(&gh(root, &args, None).await?)?;
        let threads = &response["data"]["repository"]["pullRequest"]["reviewThreads"];
        for thread in threads["nodes"].as_array().into_iter().flatten() {
            if thread["isResolved"] == true {
                ids.extend(
                    thread["comments"]["nodes"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|comment| comment["databaseId"].as_u64()),
                );
            }
        }
        let page = &threads["pageInfo"];
        match (page["hasNextPage"].as_bool(), page["endCursor"].as_str()) {
            (Some(true), Some(next)) if Some(next) != cursor.as_deref() => {
                cursor = Some(next.to_owned())
            }
            _ => break,
        }
    }
    Ok(ids)
}

const VIEWED_FILES_QUERY: &str = include_str!("../../../../config/github/viewed-files.graphql");

/// The head GitHub reports and the files the reviewer has marked viewed at it.
async fn read_viewed(
    root: &Path,
    reference: &PullRequestRef,
) -> Result<(String, BTreeSet<String>)> {
    let mut paths = BTreeSet::new();
    let mut head: Option<String> = None;
    let mut cursor: Option<String> = None;
    loop {
        let mut args = vec![
            "graphql".to_owned(),
            "-f".to_owned(),
            format!("query={VIEWED_FILES_QUERY}"),
            "-f".to_owned(),
            format!("owner={}", reference.owner),
            "-f".to_owned(),
            format!("repo={}", reference.repo),
            "-F".to_owned(),
            format!("number={}", reference.number),
        ];
        if let Some(cursor) = &cursor {
            args.extend(["-f".to_owned(), format!("cursor={cursor}")]);
        }
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let response: Value = serde_json::from_slice(&gh(root, &args, None).await?)?;
        let pull_request = &response["data"]["repository"]["pullRequest"];
        let (Some(nodes), Some(page_head)) =
            (pull_request["files"]["nodes"].as_array(), pull_request["headRefOid"].as_str())
        else {
            bail!("GitHub did not return file viewed states.");
        };
        if response["errors"].as_array().is_some_and(|errors| !errors.is_empty()) {
            bail!("GitHub did not return file viewed states.");
        }
        if head.as_deref().is_some_and(|head| head != page_head) {
            bail!("The pull request changed while loading file viewed states.");
        }
        head = Some(page_head.to_owned());
        paths.extend(nodes.iter().filter_map(|node| {
            (node["viewerViewedState"] == "VIEWED")
                .then(|| node["path"].as_str().map(str::to_owned))?
        }));
        let page = &pull_request["files"]["pageInfo"];
        let next = page["endCursor"].as_str().map(str::to_owned);
        match (page["hasNextPage"].as_bool(), next) {
            (Some(true), Some(next)) if Some(&next) != cursor.as_ref() => cursor = Some(next),
            (Some(true), _) => bail!("GitHub did not return the next page of file viewed states."),
            _ => break,
        }
    }
    Ok((head.unwrap_or_default(), paths))
}

/// A comment to post on a line, or on the lines from `start` to it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewComment {
    pub path: String,
    pub line: u32,
    pub old_side: bool,
    /// The first line and its side, for a comment on several lines.
    pub start: Option<(u32, bool)>,
    pub body: String,
}

/// What a review says about the pull request as a whole.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReviewEvent {
    Comment,
    Approve,
    RequestChanges,
}

impl ReviewEvent {
    pub fn name(self) -> &'static str {
        match self {
            ReviewEvent::Comment => "COMMENT",
            ReviewEvent::Approve => "APPROVE",
            ReviewEvent::RequestChanges => "REQUEST_CHANGES",
        }
    }
}

/// The comment as GitHub's API takes it, as Codiff sends it.
fn comment_payload(comment: &NewComment) -> Value {
    let side = |old: bool| if old { "LEFT" } else { "RIGHT" };
    let mut payload = serde_json::json!({
        "body": comment.body,
        "line": comment.line,
        "path": comment.path,
        "side": side(comment.old_side),
    });
    // Codiff sends a start only when it is another line number.
    if let Some((start, start_old)) = comment.start
        && start != comment.line
    {
        payload["start_line"] = serde_json::json!(start);
        payload["start_side"] = serde_json::json!(side(start_old));
    }
    payload
}

/// The review as GitHub's API takes it. A comment review needs something to say, and a
/// request for changes with nothing else says so, as in Codiff.
fn review_payload(event: ReviewEvent, body: &str, comments: &[NewComment]) -> Result<Value> {
    let body = body.trim();
    if event == ReviewEvent::Comment && comments.is_empty() && body.is_empty() {
        bail!("A comment review requires an inline comment or a review comment.");
    }
    let body = match (event, comments.is_empty(), body.is_empty()) {
        (ReviewEvent::RequestChanges, true, true) => "Requesting changes.",
        _ => body,
    };
    Ok(serde_json::json!({
        "body": body,
        "comments": comments.iter().map(comment_payload).collect::<Vec<_>>(),
        "event": event.name(),
    }))
}

const PENDING_REVIEW_ERROR: &str = "You already have a pending GitHub review on this pull request. Submit or discard it on GitHub, then retry. Your comment draft is still here.";

async fn check_reviewed_revision(root: &Path, pr: &PullRequest) -> Result<()> {
    let metadata = read_metadata(root, &pr.reference).await?;
    if pr.head_sha.is_empty()
        || metadata["head"]["sha"].as_str() != Some(&pr.head_sha)
        || pr.base_sha.as_deref() != metadata["base"]["sha"].as_str()
    {
        bail!("The pull request has new changes. Refresh before submitting your review.");
    }
    Ok(())
}

/// Posts a comment on the revision that supplied its line numbers.
pub async fn send_comment(
    root: &Path,
    pull_request: &PullRequest,
    comment: &NewComment,
) -> Result<()> {
    let reference = &pull_request.reference;
    check_reviewed_revision(root, pull_request).await?;
    let mut payload = comment_payload(comment);
    payload["commit_id"] = serde_json::json!(pull_request.head_sha);
    let path =
        format!("repos/{}/{}/pulls/{}/comments", reference.owner, reference.repo, reference.number);
    let sent =
        gh(root, &["-X", "POST", &path, "--input", "-"], Some(payload.to_string().as_bytes()))
            .await;
    match sent {
        Ok(_) => Ok(()),
        Err(error)
            if validation_failed(&error)
                && has_pending_review(root, reference).await.unwrap_or(false) =>
        {
            bail!(PENDING_REVIEW_ERROR)
        }
        Err(error) => Err(error),
    }
}

/// Submits the review against the displayed commit, including if a push races the POST.
pub async fn submit_review(
    root: &Path,
    pull_request: &PullRequest,
    event: ReviewEvent,
    body: &str,
    comments: &[NewComment],
) -> Result<()> {
    let mut payload = review_payload(event, body, comments)?;
    check_reviewed_revision(root, pull_request).await?;
    payload["commit_id"] = serde_json::json!(pull_request.head_sha);
    let reference = &pull_request.reference;
    let path =
        format!("repos/{}/{}/pulls/{}/reviews", reference.owner, reference.repo, reference.number);
    gh(root, &["-X", "POST", &path, "--input", "-"], Some(payload.to_string().as_bytes())).await?;
    Ok(())
}

fn validation_failed(error: &anyhow::Error) -> bool {
    let message = format!("{error:#}").to_lowercase();
    message.contains("validation failed") || message.contains("http 422")
}

async fn has_pending_review(root: &Path, reference: &PullRequestRef) -> Result<bool> {
    let path = format!(
        "repos/{}/{}/pulls/{}/reviews?per_page=100",
        reference.owner, reference.repo, reference.number
    );
    let pages: Value =
        serde_json::from_slice(&gh(root, &["--paginate", "--slurp", &path], None).await?)?;
    Ok(pages
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|page| page.as_array().into_iter().flatten())
        .any(|review| review["state"] == "PENDING"))
}

/// Marks or unmarks `path` as viewed on GitHub. Marking needs the head codiff showed, so
/// a reviewer can't mark changes they haven't seen.
pub async fn set_viewed(
    root: &Path,
    reference: &PullRequestRef,
    head_sha: &str,
    base_sha: Option<&str>,
    path: &str,
    viewed: bool,
) -> Result<()> {
    let metadata = read_metadata(root, reference).await?;
    let node_id =
        metadata["node_id"].as_str().context("GitHub did not return the pull request ID.")?;
    if viewed
        && (metadata["head"]["sha"].as_str() != Some(head_sha)
            || metadata["base"]["sha"].as_str() != base_sha)
    {
        bail!("The pull request has new changes. Refresh before marking files as Viewed.");
    }
    let (mutation, input) = match viewed {
        true => ("markFileAsViewed", "MarkFileAsViewedInput"),
        false => ("unmarkFileAsViewed", "UnmarkFileAsViewedInput"),
    };
    let request = serde_json::json!({
        "query": format!("mutation($input: {input}!) {{ {mutation}(input: $input) {{ clientMutationId }} }}"),
        "variables": { "input": { "path": path, "pullRequestId": node_id } },
    });
    let response: Value = serde_json::from_slice(
        &gh(root, &["graphql", "--input", "-"], Some(request.to_string().as_bytes())).await?,
    )?;
    if let Some(error) = response["errors"].as_array().and_then(|errors| errors.first()) {
        bail!(
            "{}",
            error["message"].as_str().unwrap_or("GitHub did not save the file viewed state.")
        );
    }
    if response["data"][mutation].is_null() {
        bail!("GitHub did not save the file viewed state.");
    }
    Ok(())
}

/// The chunks of a pull request's diff, found by the path each names or by its first
/// line. A path with two chunks, as a type change has, keeps the last, as Codiff does:
/// keeping both would add a hunk, which would shift the hunk ids that walkthroughs
/// written in Codiff refer to.
struct Chunks {
    chunks: Vec<String>,
    by_path: HashMap<String, usize>,
    by_header: HashMap<String, usize>,
}

impl Chunks {
    fn new(chunks: Vec<(Option<String>, String)>) -> Self {
        let mut index = Self {
            chunks: Vec::with_capacity(chunks.len()),
            by_path: HashMap::new(),
            by_header: HashMap::new(),
        };
        for (at, (path, chunk)) in chunks.into_iter().enumerate() {
            let header = chunk.lines().next().unwrap_or_default().to_owned();
            if let Some(path) = path {
                index.by_path.insert(path, at);
            }
            index.by_header.insert(header, at);
            index.chunks.push(chunk);
        }
        index
    }
}

fn changed_file(reference: &PullRequestRef, file: &Value, patches: &Chunks) -> Option<ChangedFile> {
    let path = file["filename"].as_str()?.to_owned();
    let old_path = file["previous_filename"].as_str().map(str::to_owned);
    let status = match file["status"].as_str().unwrap_or_default() {
        "added" => FileStatus::Added,
        "removed" => FileStatus::Deleted,
        "renamed" => FileStatus::Renamed,
        _ => FileStatus::Modified,
    };
    // The whole diff's chunk for the file, or else the files list's own patch.
    let named = patches.by_path.get(&path).copied();
    // A chunk without hunks, for a binary or a mode change, names its file only in its
    // header, and a rename to a quoted name names it quoted. Codiff misses such a chunk
    // and shows a binary file, but either way the section has one synthetic hunk, so
    // finding it changes no hunk id. The header names both paths, so it can't match
    // another file.
    let old = format!("a/{}", old_path.as_deref().unwrap_or(&path));
    let new = format!("b/{path}");
    // Git quotes a path with unusual characters, and non-ASCII ones unless told not to.
    let headers = [true, false].map(|non_ascii| {
        format!("diff --git {} {}", quote_path(&old, non_ascii), quote_path(&new, non_ascii))
    });
    let by_header =
        headers.iter().filter_map(|header| patches.by_header.get(header).copied()).max();
    // The later of the two, since a chunk that names no path, such as a binary file
    // replacing a link, can come after one that does.
    let patch = named
        .max(by_header)
        .map(|at| patches.chunks[at].clone())
        .unwrap_or_else(|| patch_from_file(file, &path, old_path.as_deref().unwrap_or(&path)));
    let binary = BINARY_PATCH.is_match(&patch);
    let (load_state, summary) = if patch.is_empty() {
        (LoadState::Error, Some("GitHub did not provide a patch for this file.".to_owned()))
    } else if binary {
        (LoadState::Binary, Some("Binary file changed.".to_owned()))
    } else {
        (LoadState::Ready, None)
    };
    let section = Section {
        id: format!("{path}:pull-request:{}", reference.number),
        kind: SectionKind::PullRequest,
        load_state,
        summary,
        // A binary patch names the blobs, which tell one version from another.
        identity: binary.then(|| patch.clone()),
        patch: if binary { String::new() } else { patch },
        binary,
    };
    Some(ChangedFile { path, old_path, status, generated: false, sections: vec![section] })
}

/// Splits a whole pull request diff into each file's chunk, named by the file's new
/// path, or its old one when it was deleted. A chunk that names neither, as a binary
/// one doesn't, has no name.
fn split_diff(diff: &str) -> Vec<(Option<String>, String)> {
    let mut chunks = Vec::new();
    let starts: Vec<usize> = diff
        .match_indices("diff --git ")
        .map(|(at, _)| at)
        .filter(|&at| at == 0 || diff.as_bytes()[at - 1] == b'\n')
        .collect();
    for (index, &start) in starts.iter().enumerate() {
        let end = starts.get(index + 1).copied().unwrap_or(diff.len());
        // Only the line breaks between chunks go, since spaces at the end are content.
        let chunk = diff[start..end].trim_end_matches('\n');
        // Paths come from the header alone, which ends where the changes begin, since a
        // changed line can read like a header too.
        let header = chunk.lines().take_while(|line| {
            !line.starts_with("@@")
                && !line.starts_with("Binary files ")
                && *line != "GIT binary patch"
        });
        let header: Vec<&str> = header.collect();
        // A quoted path names no file here, and the header's first line finds it.
        let line = |prefix: &str| {
            header.iter().find_map(|line| line.strip_prefix(prefix)).map(|path| (*path).to_owned())
        };
        let new_path = line("+++ b/");
        let old_path = line("--- a/");
        let path =
            new_path.filter(|path| path != "/dev/null").or_else(|| line("rename to ")).or(old_path);
        chunks.push((path, format!("{chunk}\n")));
    }
    chunks
}

/// `path` as Git writes it in a diff header: in double quotes with C escapes when it
/// holds a quote, a backslash, a control character, or, when `non_ascii` is set, as
/// Git's core.quotePath has it by default, any byte outside ASCII.
fn quote_path(path: &str, non_ascii: bool) -> String {
    let needs_quotes = |byte: u8| {
        byte == b'"' || byte == b'\\' || byte < 0x20 || byte == 0x7f || (non_ascii && byte >= 0x80)
    };
    if !path.bytes().any(needs_quotes) {
        return path.to_owned();
    }
    let mut quoted = String::from("\"");
    for character in path.chars() {
        let mut buffer = [0; 4];
        let bytes = character.encode_utf8(&mut buffer).as_bytes();
        if !bytes.iter().copied().any(needs_quotes) {
            quoted.push(character);
            continue;
        }
        for &byte in bytes {
            match byte {
                b'"' => quoted.push_str("\\\""),
                b'\\' => quoted.push_str("\\\\"),
                0x07 => quoted.push_str("\\a"),
                0x08 => quoted.push_str("\\b"),
                b'\t' => quoted.push_str("\\t"),
                b'\n' => quoted.push_str("\\n"),
                0x0b => quoted.push_str("\\v"),
                0x0c => quoted.push_str("\\f"),
                b'\r' => quoted.push_str("\\r"),
                _ => quoted.push_str(&format!("\\{byte:03o}")),
            }
        }
    }
    quoted.push('"');
    quoted
}

/// Builds a patch from the files list's hunks when the whole diff lacks the file.
fn patch_from_file(file: &Value, path: &str, old_path: &str) -> String {
    let Some(hunks) = file["patch"].as_str().filter(|hunks| !hunks.is_empty()) else {
        return String::new();
    };
    let quote = |path: &str| path.replace('\\', "\\\\").replace('\n', "\\n");
    let status = file["status"].as_str().unwrap_or_default();
    let old = match status {
        "added" => "--- /dev/null".to_owned(),
        _ => format!("--- a/{}", quote(old_path)),
    };
    let new = match status {
        "removed" => "+++ /dev/null".to_owned(),
        _ => format!("+++ b/{}", quote(path)),
    };
    format!("diff --git a/{} b/{}\n{old}\n{new}\n{hunks}\n", quote(old_path), quote(path))
}

/// Fails unless a remote of the repository is the pull request's repository: a
/// github.com remote with its name, or another remote with its name whose pull request
/// head is the one GitHub reports, such as an SSH host alias.
async fn check_remote(root: &Path, reference: &PullRequestRef, head_sha: &str) -> Result<String> {
    let names = git(root, &["remote"]).await.unwrap_or_default();
    // The configured URLs, not `git remote -v`, which applies insteadOf rewrites. Push
    // URLs count too, since a number resolves through them.
    let mut remotes: Vec<(String, String)> = Vec::new();
    for name in names.lines().filter(|name| !name.trim().is_empty()) {
        for key in ["url", "pushurl"] {
            let urls = git(root, &["config", "--get-all", &format!("remote.{name}.{key}")]).await;
            remotes.extend(
                urls.unwrap_or_default()
                    .lines()
                    .map(|url| (name.to_owned(), url.trim().to_owned()))
                    .filter(|(_, url)| !url.is_empty()),
            );
        }
    }
    remotes.sort_by_key(|(name, _)| crate::source::remote_rank(name));
    let same = |owner: &str, repo: &str| {
        owner.eq_ignore_ascii_case(&reference.owner) && repo.eq_ignore_ascii_case(&reference.repo)
    };
    if let Some((name, _)) = remotes
        .iter()
        .find(|(_, url)| github_repository(url).is_some_and(|(owner, repo)| same(&owner, &repo)))
    {
        return Ok(name.clone());
    }
    let head_ref = format!("refs/pull/{}/head", reference.number);
    for (name, url) in &remotes {
        let Some((owner, repo)) = repository_path(url) else {
            continue;
        };
        if !same(&owner, &repo) || head_sha.is_empty() {
            continue;
        }
        let listed = git(root, &["ls-remote", "--refs", name, &head_ref]).await.unwrap_or_default();
        if listed.lines().any(|line| {
            let mut fields = line.split_whitespace();
            fields.next().is_some_and(|sha| sha.eq_ignore_ascii_case(head_sha))
                && fields.next() == Some(head_ref.as_str())
        }) {
            return Ok(name.clone());
        }
    }
    bail!(
        "Pull request {}/{} does not match a GitHub remote in this repository.",
        reference.owner,
        reference.repo
    )
}

/// The last two path segments of any remote URL, whatever its host.
fn repository_path(url: &str) -> Option<(String, String)> {
    let path = match url.split_once("://") {
        Some((_, rest)) => &rest[rest.find('/')?..],
        None => url.split_once(':')?.1,
    };
    let path = path.trim_matches('/').trim_end_matches(".git");
    let (owner, repo) = path.split_once('/')?;
    (!repo.contains('/')).then(|| (owner.to_owned(), repo.to_owned()))
}

/// How long a `gh api` call may take before codiff stops it, so a GitHub that doesn't
/// answer can't keep codiff from quitting or refreshing.
const GH_TIMEOUT: Duration = Duration::from_secs(60);

/// Runs `gh api` in `root` against github.com, which every pull request codiff reads
/// is on, even when GH_HOST names a GitHub Enterprise server. `CODIFF_GH_PATH` can name
/// another program.
async fn gh(root: &Path, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>> {
    let program = std::env::var("CODIFF_GH_PATH")
        .ok()
        .filter(|path| !path.trim().is_empty())
        .unwrap_or_else(|| "gh".to_owned());
    run_gh(&program, root, args, input, GH_TIMEOUT).await
}

/// Runs `program api` with `args`, stopping it after `timeout`.
async fn run_gh(
    program: &str,
    root: &Path,
    args: &[&str],
    input: Option<&[u8]>,
    timeout: Duration,
) -> Result<Vec<u8>> {
    let mut command = Command::new(program);
    command
        .args(["api", "--hostname", "github.com"])
        .args(args)
        .current_dir(root)
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = process::spawn(command).map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => anyhow!(
                "GitHub support requires gh. Install gh, authenticate it, and check that `gh --version` works, or set CODIFF_GH_PATH to its path."
            ),
            _ => anyhow!("could not run gh: {error}"),
    })?;
    let (stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
    let write = async {
        if let (Some(input), Some(mut stdin)) = (input, stdin) {
            let _ = stdin.write_all(input).await;
        }
    };
    let read = async {
        let (mut out, mut err) = (Vec::new(), Vec::new());
        if let (Some(mut stdout), Some(mut stderr)) = (stdout, stderr) {
            let _ = tokio::join!(stdout.read_to_end(&mut out), stderr.read_to_end(&mut err));
        }
        (out, err)
    };
    let wait = child.wait();
    let ran = tokio::time::timeout(timeout, async {
        let (status, (), output) = tokio::join!(wait, write, read);
        (status, output)
    })
    .await;
    let Ok((status, (stdout, stderr))) = ran else {
        child.stop();
        // Reaped, so nothing of it is left.
        let _ = child.wait().await;
        bail!(
            "gh api {} took longer than {} seconds, so codiff stopped it.",
            args.last().unwrap_or(&""),
            timeout.as_secs()
        );
    };
    if !status.context("could not wait for gh")?.success() {
        let stderr = String::from_utf8_lossy(&stderr);
        bail!("gh api {}: {}", args.last().unwrap_or(&""), stderr.trim());
    }
    Ok(stdout)
}

#[cfg(test)]
mod tests {
    use std::process::Command;
    #[cfg(unix)]
    use std::time::Instant;

    use super::*;

    /// Runs the fake gh at `program` in its directory. On Linux a script just written
    /// can't run while another test's fork still holds it open for writing, so it is tried
    /// again for a moment.
    #[cfg(unix)]
    async fn run_fake_gh(
        program: &Path,
        args: &[&str],
        input: Option<&[u8]>,
        timeout: Duration,
    ) -> Result<Vec<u8>> {
        let (path, root) = (program.to_str().unwrap(), program.parent().unwrap());
        for _ in 0..100 {
            match run_gh(path, root, args, input, timeout).await {
                Err(error) if error.to_string().contains("Text file busy") => {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                result => return result,
            }
        }
        panic!("{path} stayed busy")
    }

    #[test]
    fn splits_a_pull_request_diff_by_file() {
        let diff = "diff --git a/a.rs b/a.rs\n--- a/a.rs\n+++ b/a.rs\n@@ -1 +1 @@\n-a\n+b\n\
            diff --git a/gone.rs b/gone.rs\ndeleted file mode 100644\n--- a/gone.rs\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n\
            diff --git a/old.rs b/new.rs\nsimilarity index 100%\nrename from old.rs\nrename to new.rs\n";
        let chunks = split_diff(diff);
        let paths: Vec<Option<&str>> = chunks.iter().map(|(path, _)| path.as_deref()).collect();
        assert_eq!(paths, [Some("a.rs"), Some("gone.rs"), Some("new.rs")]);
        assert_eq!(
            chunks[0].1,
            "diff --git a/a.rs b/a.rs\n--- a/a.rs\n+++ b/a.rs\n@@ -1 +1 @@\n-a\n+b\n"
        );
    }

    #[test]
    fn sections_are_named_like_codiff() {
        let reference = PullRequestRef { owner: "o".into(), repo: "r".into(), number: 7 };
        let file = serde_json::json!({ "filename": "a.rs", "status": "modified", "patch": "@@ -1 +1 @@\n-a\n+b" });
        let changed = changed_file(&reference, &file, &Chunks::new(Vec::new())).unwrap();
        assert_eq!(changed.sections[0].id, "a.rs:pull-request:7");
        assert_eq!(
            changed.sections[0].patch,
            "diff --git a/a.rs b/a.rs\n--- a/a.rs\n+++ b/a.rs\n@@ -1 +1 @@\n-a\n+b\n"
        );

        let binary = serde_json::json!({ "filename": "logo.png", "status": "added" });
        let patches = [(Some("logo.png".to_owned()), "diff --git a/logo.png b/logo.png\nindex 0000000..1234567\nBinary files /dev/null and b/logo.png differ\n".to_owned())];
        let changed = changed_file(&reference, &binary, &Chunks::new(patches.to_vec())).unwrap();
        assert!(changed.sections[0].binary && changed.sections[0].identity.is_some());
    }

    #[test]
    fn a_binary_change_keeps_its_blobs() {
        let reference = PullRequestRef { owner: "o".into(), repo: "r".into(), number: 7 };
        // A binary change has no +++ or --- lines, and the files list has no patch for it.
        let diff = "diff --git a/logo.png b/logo.png\nindex 1111111..2222222 100644\nBinary files a/logo.png and b/logo.png differ\n";
        let file = serde_json::json!({ "filename": "logo.png", "status": "modified" });
        let section =
            &changed_file(&reference, &file, &Chunks::new(split_diff(diff))).unwrap().sections[0];
        assert!(section.binary);
        assert!(
            section
                .identity
                .as_deref()
                .is_some_and(|identity| identity.contains("1111111..2222222")),
            "{section:?}"
        );
    }

    #[test]
    fn a_mode_change_is_not_binary_and_keeps_codiffs_hunk_id() {
        let reference = PullRequestRef { owner: "o".into(), repo: "r".into(), number: 7 };
        let diff = "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n";
        let file = serde_json::json!({ "filename": "run.sh", "status": "modified" });
        let changed = changed_file(&reference, &file, &Chunks::new(split_diff(diff))).unwrap();
        let section = &changed.sections[0];
        assert!(!section.binary && section.patch.contains("new mode 100755"), "{section:?}");
        let hunks = crate::hunks::section_hunks(&changed, section);
        let ids: Vec<&str> = hunks.iter().map(|hunk| hunk.id.as_str()).collect();
        assert_eq!(ids, ["run.sh:pull-request:7:h1"], "one synthetic hunk, as Codiff has");
    }

    #[test]
    fn headers_with_quoted_paths_still_match() {
        let reference = PullRequestRef { owner: "o".into(), repo: "r".into(), number: 7 };
        for (name, header) in [
            ("quote\"run.sh", r#"diff --git "a/quote\"run.sh" "b/quote\"run.sh""#),
            ("café.sh", r#"diff --git "a/caf\303\251.sh" "b/caf\303\251.sh""#),
            ("café.sh", "diff --git a/café.sh b/café.sh"),
            ("tab\there.sh", r#"diff --git "a/tab\there.sh" "b/tab\there.sh""#),
        ] {
            let diff = format!("{header}\nold mode 100644\nnew mode 100755\n");
            let file = serde_json::json!({ "filename": name, "status": "modified" });
            let section = &changed_file(&reference, &file, &Chunks::new(split_diff(&diff)))
                .unwrap()
                .sections[0];
            assert!(!section.binary, "{header}");
        }
    }

    #[test]
    fn a_rename_to_a_quoted_name_still_matches() {
        let reference = PullRequestRef { owner: "o".into(), repo: "r".into(), number: 7 };
        let diff = "diff --git a/old b/\"quote\\\"new\"\nsimilarity index 100%\nrename from old\nrename to \"quote\\\"new\"\n";
        let diff = diff.replace("b/\"quote", "\"b/quote");
        let file = serde_json::json!({ "filename": "quote\"new", "previous_filename": "old", "status": "renamed" });
        let section =
            &changed_file(&reference, &file, &Chunks::new(split_diff(&diff))).unwrap().sections[0];
        assert!(!section.binary, "{diff}");
    }

    #[test]
    fn chunks_keep_trailing_whitespace() {
        let diff = "diff --git a/a.rs b/a.rs\n--- a/a.rs\n+++ b/a.rs\n@@ -1,2 +1,2 @@\n-before\n+after   \n \n";
        assert!(split_diff(diff)[0].1.ends_with("+after   \n \n"), "{:?}", split_diff(diff)[0].1);
    }

    #[test]
    fn a_type_change_keeps_its_last_block_as_codiff_does() {
        let reference = PullRequestRef { owner: "o".into(), repo: "r".into(), number: 7 };
        let diff = "diff --git a/link b/link\ndeleted file mode 100644\n--- a/link\n+++ /dev/null\n@@ -1 +0,0 @@\n-text\n\
            diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+target\n";
        let file = serde_json::json!({ "filename": "link", "status": "modified" });
        let patch =
            &changed_file(&reference, &file, &Chunks::new(split_diff(diff))).unwrap().sections[0]
                .patch;
        assert!(
            patch.contains("new file mode 120000") && !patch.contains("deleted file mode"),
            "{patch}"
        );
    }

    #[tokio::test]
    async fn a_push_url_counts_as_a_remote() {
        let directory = tempfile::TempDir::new().unwrap();
        let root = directory.path();
        // Git takes the variables that name a repository over -C, for the test's Git and
        // the remote's check alike, so a run from a Git hook would reach the real one.
        for key in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_OBJECT_DIRECTORY",
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            "GIT_COMMON_DIR",
            "GIT_NAMESPACE",
        ] {
            // SAFETY: std's spawning reads the environment under the same lock.
            unsafe { std::env::remove_var(key) };
        }
        let git = |args: &[&str]| {
            assert!(Command::new("git").arg("-C").arg(root).args(args).status().unwrap().success())
        };
        git(&["init", "-q"]);
        git(&["remote", "add", "origin", "https://gitlab.com/company/mirror.git"]);
        git(&["remote", "set-url", "--push", "origin", "https://github.com/owner/project.git"]);
        let reference = PullRequestRef { owner: "owner".into(), repo: "project".into(), number: 3 };
        check_remote(root, &reference, "").await.unwrap();
        let other = PullRequestRef { owner: "someone".into(), ..reference };
        assert!(check_remote(root, &other, "").await.is_err());
    }

    #[test]
    fn replies_of_resolved_threads_stay_out() {
        let comment = |id: u64, reply: Option<u64>| serde_json::json!({ "id": id, "in_reply_to_id": reply, "user": { "login": "u" }, "body": "b", "path": "a.rs", "line": 1, "side": "RIGHT" });
        // GitHub listed thread 1's first hundred comments as resolved, and reply 102 is past them.
        let pages = serde_json::json!([[
            comment(1, None),
            comment(101, Some(1)),
            comment(102, Some(1)),
            comment(5, None),
            comment(6, Some(5))
        ]]);
        let resolved: BTreeSet<u64> = [1, 101].into_iter().collect();
        let ids: Vec<u64> =
            unresolved_comments(&pages, &resolved).iter().map(|comment| comment.id).collect();
        assert_eq!(ids, [5, 6]);
    }

    #[test]
    fn comments_and_reviews_go_out_as_codiff_sends_them() {
        let comment = NewComment {
            path: "a.rs".into(),
            line: 9,
            old_side: false,
            start: Some((7, true)),
            body: "Why?".into(),
        };
        assert_eq!(
            comment_payload(&comment),
            serde_json::json!({ "body": "Why?", "line": 9, "path": "a.rs", "side": "RIGHT", "start_line": 7, "start_side": "LEFT" })
        );
        let one_line = NewComment { start: Some((9, false)), old_side: true, ..comment.clone() };
        assert_eq!(comment_payload(&one_line)["side"], "LEFT");
        assert!(
            comment_payload(&one_line).get("start_line").is_none(),
            "a range of one line is one line"
        );

        let review = review_payload(ReviewEvent::RequestChanges, "  ", &[]).unwrap();
        assert_eq!(
            review,
            serde_json::json!({ "body": "Requesting changes.", "comments": [], "event": "REQUEST_CHANGES" })
        );
        let review =
            review_payload(ReviewEvent::Approve, " Nice ", std::slice::from_ref(&comment)).unwrap();
        assert_eq!(review["body"], "Nice");
        assert_eq!(review["comments"][0]["start_line"], 7);
        assert!(review_payload(ReviewEvent::Comment, "", &[]).is_err());
    }

    #[test]
    fn reads_remote_paths() {
        assert_eq!(
            repository_path("git@github-work:Owner/Repo.git"),
            Some(("Owner".into(), "Repo".into()))
        );
        assert_eq!(repository_path("ssh://git@host:22/o/r"), Some(("o".into(), "r".into())));
        assert_eq!(github_repository("https://github.com/o/r.git"), Some(("o".into(), "r".into())));
        assert_eq!(github_repository("git@github.com:o/r.git"), Some(("o".into(), "r".into())));
        assert_eq!(github_repository("git@gitlab.com:o/r.git"), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_gh_that_doesnt_answer_is_stopped() {
        let directory = tempfile::tempdir().unwrap();
        let program = directory.path().join("gh");
        let pid = directory.path().join("pid");
        std::fs::write(
            &program,
            format!("#!/bin/sh\necho $$ > '{}'\nexec sleep 30\n", pid.display()),
        )
        .unwrap();
        std::fs::set_permissions(&program, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        let started = Instant::now();
        let error =
            run_fake_gh(&program, &["repos/o/r/pulls/1"], Some(b"{}"), Duration::from_secs(1))
                .await
                .unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(error.to_string().contains("took longer than 1 seconds"), "{error}");
        // It doesn't run on.
        let pid = std::fs::read_to_string(pid).unwrap();
        let alive = Command::new("kill").args(["-0", pid.trim()]).status().unwrap();
        assert!(!alive.success());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_wrapper_around_gh_that_doesnt_answer_is_stopped_with_what_it_started() {
        let directory = tempfile::tempdir().unwrap();
        let program = directory.path().join("gh");
        let pid = directory.path().join("pid");
        // A wrapper that runs the request without exec, as a script around gh may.
        std::fs::write(
            &program,
            format!("#!/bin/sh\nsleep 30 &\necho $! > '{}'\nwait\n", pid.display()),
        )
        .unwrap();
        std::fs::set_permissions(&program, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        let error =
            run_fake_gh(&program, &["repos/o/r/pulls/1/comments"], None, Duration::from_secs(1))
                .await
                .unwrap_err();
        assert!(error.to_string().contains("took longer"), "{error}");
        let pid = std::fs::read_to_string(pid).unwrap();
        // The request it started is gone too, after a moment for the signal.
        std::thread::sleep(Duration::from_millis(200));
        let alive = Command::new("kill").args(["-0", pid.trim()]).status().unwrap();
        assert!(!alive.success(), "the request the wrapper started still runs");
    }

    #[test]
    fn a_changed_line_that_looks_like_a_header_names_no_file() {
        // A quoted path's chunk adds a line that reads like another file's header.
        let diff = "diff --git \"a/sp ace\\\"q.rs\" \"b/sp ace\\\"q.rs\"\n\
            --- \"a/sp ace\\\"q.rs\"\n+++ \"b/sp ace\\\"q.rs\"\n@@ -1 +1,2 @@\n x\n+++ b/other.rs\n\
            diff --git a/other.rs b/other.rs\n--- a/other.rs\n+++ b/other.rs\n@@ -1 +1 @@\n-a\n+b\n";
        let paths: Vec<Option<String>> =
            split_diff(diff).into_iter().map(|(path, _)| path).collect();
        // The quoted path names no file, so the header's first line finds its chunk.
        assert_eq!(paths, [None, Some("other.rs".to_owned())]);
    }

    #[test]
    fn a_quoted_link_replaced_by_a_binary_file_keeps_its_last_chunk() {
        let reference = PullRequestRef { owner: "o".into(), repo: "r".into(), number: 7 };
        // The link's deletion names its path, and the binary file after it doesn't.
        let header = "diff --git \"a/quo\\\"te\" \"b/quo\\\"te\"\n";
        let diff = format!(
            "{header}deleted file mode 120000\n--- \"a/quo\\\"te\"\n+++ /dev/null\n@@ -1 +0,0 @@\n-target\n\
             {header}new file mode 100644\nindex 0000000..1234567\nBinary files /dev/null and \"b/quo\\\"te\" differ\n"
        );
        let file = serde_json::json!({ "filename": "quo\"te", "status": "modified" });
        let changed = changed_file(&reference, &file, &Chunks::new(split_diff(&diff))).unwrap();
        assert!(changed.sections[0].binary, "{:?}", changed.sections[0]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_gh_that_leaves_something_running_is_done_once_it_answers() {
        let directory = tempfile::tempdir().unwrap();
        let program = directory.path().join("gh");
        // A process left behind holds gh's output open, as a helper gh starts may.
        std::fs::write(&program, "#!/bin/sh\nsleep 30 &\necho '{}'\n").unwrap();
        std::fs::set_permissions(&program, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        let started = Instant::now();
        let output = run_fake_gh(&program, &["repos/o/r/pulls/1"], None, Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(output, b"{}\n");
        assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_reading_dropped_midway_stops_what_gh_started() {
        let directory = tempfile::tempdir().unwrap();
        let program = directory.path().join("gh");
        let pid = directory.path().join("pid");
        // A wrapper that runs the request without exec, as a script around gh may.
        std::fs::write(
            &program,
            format!("#!/bin/sh\nsleep 30 &\necho $! > '{}'\nwait\n", pid.display()),
        )
        .unwrap();
        std::fs::set_permissions(&program, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        // Dropped before gh answers, as when another part of a review fails first.
        let reading = run_fake_gh(&program, &["repos/o/r/pulls/1"], None, Duration::from_secs(60));
        assert!(tokio::time::timeout(Duration::from_millis(500), reading).await.is_err());
        let pid = std::fs::read_to_string(pid).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        let alive = Command::new("kill").args(["-0", pid.trim()]).status().unwrap();
        assert!(!alive.success(), "the request the wrapper started still runs");
    }
}
