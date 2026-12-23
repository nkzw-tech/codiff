//! Turns positional CLI arguments into a repository path and review source.

use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use anyhow::{Result, bail};
use regex::Regex;

use crate::git::git_ok;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Source {
    /// A single commit against its first parent.
    Commit(String),
    /// `base..head`, or `base...head` when `symmetric` diffs from the merge base.
    Range { base: String, head: String, symmetric: bool },
    /// The current branch against its merge base with `ref`, plus local changes.
    Branch(String),
    /// A GitHub pull request, read with `gh`.
    PullRequest(PullRequestRef),
}

/// Names a GitHub pull request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestRef {
    pub owner: String,
    pub repo: String,
    pub number: u32,
}

impl PullRequestRef {
    pub fn url(&self) -> String {
        format!("https://github.com/{}/{}/pull/{}", self.owner, self.repo, self.number)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub repo: PathBuf,
    /// `None` means local changes.
    pub source: Option<Source>,
}

static COMMIT_HASH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{4,64}$").unwrap());
static HEAD_COMMIT_REF: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:HEAD|@)(?:(?:[~^]\d*)|\^\{[^}]+\}|@\{[^}]+\})*$").unwrap());
static REVISION_SYNTAX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:\^|~|@\{[^}]+\})").unwrap());
static RANGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([^.]\S*?)(\.\.\.?)([^.]\S*)$").unwrap());
static PULL_REQUEST_NUMBER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^#?([1-9]\d*)$").unwrap());
/// Anything after the number, such as `/files`, a query, or an anchor, is a tab of the
/// pull request rather than part of its name.
static GITHUB_PULL_REQUEST_PATH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/([^/]+)/([^/]+)/pull/([1-9]\d*)(?:/.*)?$").unwrap());
static MERGE_REQUEST_PATH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/.+?/(?:-/)?merge_requests/[1-9]\d*(?:/.*)?$").unwrap());

pub async fn parse_target(args: &[String], cwd: &Path) -> Result<Target> {
    parse_target_with_remote(args, cwd, None).await
}

pub async fn parse_target_with_remote(
    args: &[String],
    cwd: &Path,
    remote: Option<&str>,
) -> Result<Target> {
    let mut requested_path: Option<&str> = None;
    let mut source_candidate: Option<&str> = None;
    let mut range_candidate: Option<(&str, (String, String, bool))> = None;
    let mut pull_request: Option<PullRequestRef> = None;
    let mut pull_request_number: Option<u32> = None;
    let mut pull_request_branch = None;

    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        index += 1;
        if pull_request.is_none() && pull_request_number.is_none() && pull_request_branch.is_none()
        {
            if let Some(reference) = parse_review_url(arg)? {
                pull_request = Some(reference);
                continue;
            }
            if arg.starts_with('#')
                && let Some(number) = pull_request_number_in(arg)
            {
                pull_request_number = Some(number);
                continue;
            }
            let next = args.get(index).map(String::as_str);
            match (arg.to_ascii_lowercase().as_str(), next) {
                ("pr" | "pull-request", Some(next)) => {
                    if let Some(reference) = parse_review_url(next)? {
                        pull_request = Some(reference);
                        index += 1;
                        continue;
                    }
                    if let Some(number) = pull_request_number_in(next) {
                        pull_request_number = Some(number);
                        index += 1;
                        continue;
                    }
                    pull_request_branch = Some(next);
                    index += 1;
                    continue;
                }
                ("mr" | "merge-request", Some(next)) if pull_request_number_in(next).is_some() => {
                    bail!("GitLab merge requests are not supported")
                }
                _ => {}
            }
        }
        if range_candidate.is_none()
            && source_candidate.is_none()
            && let Some(range) = parse_range(arg)
        {
            range_candidate = Some((arg, range));
            continue;
        }
        // A parsed range already fills the source slot, so the next argument is a path.
        if source_candidate.is_none() && range_candidate.is_none() && !is_explicit_path(arg) {
            source_candidate = Some(arg);
        } else if requested_path.is_none() {
            requested_path = Some(arg);
        }
    }

    let repo_for = |path: Option<&str>| cwd.join(path.unwrap_or("."));
    let mut repo = repo_for(requested_path);
    let range = match range_candidate {
        None => None,
        Some((_, (base, head, symmetric)))
            if is_commit_ref(&repo, &base).await && is_commit_ref(&repo, &head).await =>
        {
            Some(Source::Range { base, head, symmetric })
        }
        // A directory can look like a range, such as `v1..v2`.
        Some((arg, _)) if requested_path.is_none() && cwd.join(arg).exists() => {
            requested_path = Some(arg);
            repo = repo_for(requested_path);
            None
        }
        // Codiff drops an unresolved range and reviews local changes, which hides the typo.
        Some((arg, _)) => bail!("could not resolve range {arg}: both ends must be commits"),
    };

    let source = match (range, source_candidate) {
        (Some(range), _) => Some(range),
        (None, None) => None,
        (None, Some(candidate)) => match resolve_source_candidate(&repo, candidate, cwd).await {
            Some(source) => Some(source),
            None if requested_path.is_none() && cwd.join(candidate).exists() => {
                requested_path = Some(candidate);
                None
            }
            None if git_ok(&repo, &["rev-parse", "--show-toplevel"]).await => {
                Some(Source::Branch(candidate.to_owned()))
            }
            None => {
                requested_path = requested_path.or(Some(candidate));
                None
            }
        },
    };

    let repo = repo_for(requested_path);
    if remote.is_some() && pull_request_number.is_none() {
        bail!("use --remote <name> with a numbered pull request");
    }
    if let Some(branch) = pull_request_branch {
        let output = tokio::process::Command::new("gh")
            .args(["pr", "view", "--json", "state,url", "--", branch])
            .current_dir(&repo)
            .kill_on_drop(true)
            .output()
            .await;
        let info = output
            .ok()
            .filter(|out| out.status.success())
            .and_then(|out| serde_json::from_slice::<serde_json::Value>(&out.stdout).ok());
        pull_request = match info {
            Some(info) if info["state"] == "OPEN" => {
                parse_review_url(info["url"].as_str().unwrap_or_default())?
            }
            _ => None,
        };
        if pull_request.is_none() {
            bail!("Could not find an open GitHub pull request for branch {branch:?}.");
        }
    }
    let pull_request = match (pull_request, pull_request_number) {
        (Some(reference), _) => Some(reference),
        (None, Some(number)) => Some(resolve_pull_request(&repo, number, remote).await?),
        (None, None) => None,
    };
    let source = match (pull_request, source) {
        (Some(_), Some(_)) => {
            bail!("a pull request can't be reviewed together with another source")
        }
        (Some(reference), None) => Some(Source::PullRequest(reference)),
        (None, source) => source,
    };
    Ok(Target { repo, source })
}

fn pull_request_number_in(arg: &str) -> Option<u32> {
    PULL_REQUEST_NUMBER.captures(arg)?[1].parse().ok()
}

/// Reads a pull request URL as a browser shows it, with or without its scheme or the
/// angle brackets of a Markdown link. GitLab merge requests are refused.
pub fn parse_review_url(arg: &str) -> Result<Option<PullRequestRef>> {
    let text = arg.trim();
    let text = text.strip_prefix('<').and_then(|text| text.strip_suffix('>')).unwrap_or(text);
    let rest = match text.split_once("://") {
        Some((scheme, rest))
            if scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http") =>
        {
            rest
        }
        Some(_) => return Ok(None),
        // A link without a scheme counts only when it starts with something host-shaped,
        // so a path or a ref is never taken for one.
        None if text
            .split('/')
            .next()
            .is_some_and(|host| host.contains('.') && !host.starts_with('.'))
            && text.contains('/') =>
        {
            text
        }
        None => return Ok(None),
    };
    let (host, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    let path = path.split(['?', '#']).next().unwrap_or_default();
    let host = host.to_ascii_lowercase();
    if host == "github.com" || host == "www.github.com" {
        let Some(captures) = GITHUB_PULL_REQUEST_PATH.captures(path) else {
            return Ok(None);
        };
        let repo = captures[2].trim_end_matches(".git").to_owned();
        return Ok((!repo.is_empty()).then(|| PullRequestRef {
            owner: captures[1].to_owned(),
            repo,
            number: captures[3].parse().unwrap_or(0),
        }));
    }
    if MERGE_REQUEST_PATH.is_match(path) {
        bail!("GitLab merge requests are not supported");
    }
    Ok(None)
}

/// Match desktop resolution for numbered PRs. Only fetch URLs can supply a diff.
async fn resolve_pull_request(
    root: &Path,
    number: u32,
    remote: Option<&str>,
) -> Result<PullRequestRef> {
    let selected = github_fetch_remotes(root)
        .await?
        .into_iter()
        .filter(|(name, _, _)| remote.is_none_or(|wanted| name == wanted))
        .min_by_key(|(name, _, _)| name != "origin");
    let Some((_, owner, repo)) = selected else {
        if let Some(name) = remote {
            bail!("cannot resolve PR #{number} on GitHub remote {name:?}");
        }
        bail!(
            "could not resolve PR #{number} from this repository's GitHub remotes; pass the pull request's URL"
        );
    };
    Ok(PullRequestRef { owner, repo, number })
}

pub async fn github_fetch_remotes(repo: &Path) -> Result<Vec<(String, String, String)>> {
    let remotes = crate::git::git(repo, &["remote", "-v"]).await?;
    Ok(remotes
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let name = fields.next()?;
            let (owner, repo) = github_repository(fields.next()?)?;
            (fields.next()? == "(fetch)").then(|| (name.to_owned(), owner, repo))
        })
        .collect())
}

pub async fn default_github_repository(repo: &Path) -> Result<Option<(String, String)>> {
    let remotes = github_fetch_remotes(repo).await?;
    Ok(remotes
        .into_iter()
        .min_by_key(|(name, _, _)| remote_rank(name))
        .map(|(_, owner, repo)| (owner, repo)))
}

/// How early a remote comes when picking one, as the GitHub CLI picks it.
pub(crate) fn remote_rank(name: &str) -> u8 {
    match name {
        "upstream" => 0,
        "github" => 1,
        "origin" => 2,
        _ => 3,
    }
}

/// The owner and name of a github.com remote URL, in SSH or URL form.
pub fn github_repository(url: &str) -> Option<(String, String)> {
    let url = url.trim();
    let path = if let Some((_, rest)) = url.split_once("://") {
        let (host, path) = rest.split_at(rest.find('/')?);
        let host = host.rsplit('@').next()?.split(':').next()?;
        if !host.eq_ignore_ascii_case("github.com") {
            return None;
        }
        path
    } else {
        let (user_host, path) = url.split_once(':')?;
        let host = user_host.rsplit('@').next()?;
        if !host.eq_ignore_ascii_case("github.com") {
            return None;
        }
        path
    };
    let path = path.trim_matches('/');
    let (owner, repo) = path.split_once('/')?;
    let repo = repo.trim_end_matches('/').trim_end_matches(".git");
    (!owner.is_empty() && !repo.is_empty() && !repo.contains('/'))
        .then(|| (owner.to_owned(), repo.to_owned()))
}

fn is_explicit_path(arg: &str) -> bool {
    let path = Path::new(arg);
    path.is_absolute()
        || matches!(
            path.components().next(),
            Some(std::path::Component::CurDir | std::path::Component::ParentDir)
        )
}

fn parse_range(arg: &str) -> Option<(String, String, bool)> {
    if is_explicit_path(arg) {
        return None;
    }
    let captures = RANGE.captures(arg)?;
    Some((captures[1].to_owned(), captures[3].to_owned(), &captures[2] == "..."))
}

fn looks_like_commit_ref(arg: &str, cwd: &Path) -> bool {
    !cwd.join(arg).exists()
        && (COMMIT_HASH.is_match(arg)
            || HEAD_COMMIT_REF.is_match(arg)
            || REVISION_SYNTAX.is_match(arg))
}

async fn is_commit_ref(repo: &Path, reference: &str) -> bool {
    git_ok(repo, &["rev-parse", "--verify", &format!("{reference}^{{commit}}")]).await
}

async fn is_branch_ref(repo: &Path, reference: &str) -> bool {
    for prefix in ["refs/heads/", "refs/remotes/"] {
        let found =
            git_ok(repo, &["show-ref", "--verify", "--quiet", &format!("{prefix}{reference}")])
                .await;
        if found {
            return true;
        }
    }
    false
}

async fn resolve_source_candidate(repo: &Path, candidate: &str, cwd: &Path) -> Option<Source> {
    let looks_like_commit = looks_like_commit_ref(candidate, cwd);
    if looks_like_commit && is_commit_ref(repo, candidate).await {
        Some(Source::Commit(candidate.to_owned()))
    } else if is_branch_ref(repo, candidate).await {
        Some(Source::Branch(candidate.to_owned()))
    } else if looks_like_commit || is_commit_ref(repo, candidate).await {
        Some(Source::Commit(candidate.to_owned()))
    } else {
        None
    }
}
