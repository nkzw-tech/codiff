//! GitHub is contacted only by explicit operations or by the sync loop. A local
//! query never starts gh. Use the user's existing CLI authentication throughout.
mod comments;
pub(super) mod conditional;
mod workflows;

use super::*;
use rusqlite::OptionalExtension;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

pub(in crate::inbox) fn split_id(id: &str) -> Result<(&str, u64)> {
    let (repo, number) = id.rsplit_once('#').context("Expected owner/repo#number")?;
    validate_repo(repo)?;
    let number = number.parse::<u64>()?;
    ensure!(number > 0 && number <= i32::MAX as u64, "Invalid PR number");
    Ok((repo, number))
}

// Retry a transient upstream error once for evidence reads only. Action
// commands never pass through this helper.
pub(in crate::inbox) async fn read_gh(args: &[&str]) -> Result<String> {
    match gh(args).await {
        Err(e)
            if ["HTTP 502", "HTTP 503", "HTTP 504"].iter().any(|s| e.to_string().contains(s)) =>
        {
            sleep(Duration::from_millis(250)).await;
            gh(args).await
        }
        result => result,
    }
}

pub(super) async fn gh(args: &[&str]) -> Result<String> {
    let mut cmd = Command::new("gh");
    cmd.env("GH_PROMPT_DISABLED", "1").env("GH_HOST", "github.com").args(args);
    output(cmd, 90).await
}

pub(super) async fn repositories(query: &str) -> Result<Value> {
    let mut repos = Vec::new();
    let query = query.to_lowercase();
    let names =
        gh(&["api", "--paginate", "user/repos?per_page=100&sort=updated", "--jq", ".[].full_name"])
            .await?;
    for name in names.lines().filter(|n| n.to_lowercase().contains(&query)) {
        if validate_repo(name).is_ok() {
            repos.push(json!({"repo":name}));
        }
    }
    Ok(json!({"repositories":repos}))
}

pub(super) async fn matches_repo(dir: &Path, repo: &str) -> bool {
    verify_checkout(dir, repo).await.is_ok()
}

async fn verify_checkout(dir: &Path, repo: &str) -> Result<()> {
    ensure!(dir.is_dir(), "Choose an existing folder for {repo}.");
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(dir).args(["remote", "-v"]);
    let Ok(remotes) = output(cmd, 8).await else {
        bail!("Git could not read this folder as a repository. Choose a checkout of {repo}.");
    };
    let matches = remotes
        .lines()
        .filter_map(|line| line.split_whitespace().nth(1))
        .filter_map(codiff_core::source::github_repository)
        .any(|(owner, name)| format!("{owner}/{name}").eq_ignore_ascii_case(repo));
    ensure!(matches, "This checkout has no Git remote for {repo}. Choose another folder.");

    // A bare repository or .git directory can list remotes but cannot open a diff.
    let mut root = Command::new("git");
    root.arg("-C").arg(dir).args(["rev-parse", "--show-toplevel"]);
    ensure!(output(root, 8).await.is_ok(), "Choose a working tree for {repo}.");
    Ok(())
}

fn save_checkout(db: &Connection, repo: &str, path: &Path) -> Result<()> {
    let path = path.to_str().context("Invalid checkout path")?;
    let updated = db.execute("UPDATE subscriptions SET path=?2 WHERE repo=?1", (repo, path))?;
    ensure!(updated == 1, "Not subscribed to {repo}");
    Ok(())
}

pub(super) async fn set_checkout(db: &Connection, input: &Value) -> Result<()> {
    let repo = input["repo"].as_str().context("Missing repository")?;
    validate_repo(repo)?;
    let path = input["path"].as_str().context("Expected --path")?;
    let dir = Path::new(path)
        .canonicalize()
        .with_context(|| format!("Choose an existing folder for {repo}."))?;
    verify_checkout(&dir, repo).await?;
    save_checkout(db, repo, &dir)
}

pub(super) async fn checkout(db: &Connection, id: &str, input: &Value) -> Result<Value> {
    let (repo, number) = split_id(id)?;
    let (owner, name) = repo.split_once('/').unwrap();
    let root = crate::config::home()
        .context("Missing config directory")?
        .join("checkouts")
        .join(owner)
        .join(name);
    use rusqlite::OptionalExtension;
    let sub = db
        .query_row("SELECT path FROM subscriptions WHERE repo=?1", [repo], |row| {
            row.get::<_, Option<String>>(0)
        })
        .optional()?;
    let mut candidates = Vec::new();
    if let Some(path) = input["path"].as_str() {
        candidates.push(PathBuf::from(path));
    } else {
        if let Some(path) = sub.as_ref().and_then(Option::as_deref) {
            candidates.push(path.into());
        }
        if let Ok(dir) = std::env::current_dir() {
            candidates.push(dir);
        }
        if let Some(home) = std::env::home_dir() {
            for prefix in ["Projects", "src", "Code"] {
                candidates.push(home.join(prefix).join(name));
                candidates.push(home.join(prefix).join(owner).join(name));
            }
        }
        candidates.push(root.clone());
    }
    let mut found = None;
    for dir in candidates {
        match verify_checkout(&dir, repo).await {
            Ok(()) => {
                found = Some(dir);
                break;
            }
            Err(error) if input["path"].is_string() && input["clone"] != true => return Err(error),
            Err(_) => {}
        }
    }
    if found.is_none() && input["clone"] == true {
        ensure!(!root.exists(), "Checkout path already exists");
        std::fs::create_dir_all(root.parent().unwrap())?;
        gh(&[
            "repo",
            "clone",
            repo,
            root.to_str().context("Invalid path")?,
            "--",
            "--filter=blob:none",
        ])
        .await?;
        ensure!(matches_repo(&root, repo).await, "Cannot verify cloned repository");
        found = Some(root);
    }
    let path = found
        .with_context(|| format!("Locate or clone {repo} to open this pull request"))?
        .canonicalize()?;
    if sub.is_some() && sub.flatten().as_deref() != path.to_str() {
        save_checkout(db, repo, &path)?;
    }
    Ok(
        json!({"path":path,"number":number,"url":format!("https://github.com/{repo}/pull/{number}")}),
    )
}

const FIELDS: &str = r#"number title url bodyText changedFiles author { login } headRefOid baseRefOid baseRefName state isDraft additions deletions createdAt updatedAt
 reviewDecision mergeStateStatus mergeable autoMergeRequest { enabledAt } mergeQueueEntry { position }
 files(first:100) { pageInfo { hasNextPage endCursor } nodes { path additions deletions } }
 comments(last:1) { totalCount nodes { id updatedAt } }
 reviews(last:2) { totalCount nodes { id updatedAt state viewerDidAuthor } }
 latestOpinionatedReviews(first:100) { nodes { viewerDidAuthor state submittedAt commit { oid } } }
 reviewThreads(last:12) { totalCount nodes { id isResolved comments(last:1) { totalCount nodes { id updatedAt } } } }
 commits(last:1) { nodes { commit { oid committedDate statusCheckRollup { state contexts(first:100) { totalCount
 nodes { ... on CheckRun { name status conclusion detailsUrl } ... on StatusContext { context state targetUrl } }
 } } } } }"#;

async fn fetch(db: &Connection, repo: &str, number: Option<u64>) -> Result<Vec<Value>> {
    validate_repo(repo)?;
    let (owner, name) = repo.split_once('/').unwrap();
    let (args, selection) = if let Some(n) = number {
        ("", format!("pullRequest(number:{n}) {{ {FIELDS} }}"))
    } else {
        // GitHub charges for the requested nested connection sizes, even on
        // short pages. Leave room for new PRs and always follow every cursor.
        let count: Option<u32> = db
            .query_row(
                "SELECT (SELECT count(*) FROM items WHERE repo=?1
                  AND NOT coalesce(json_extract(document,'$.merged'),0)
                  AND NOT coalesce(json_extract(document,'$.closed'),0))
                 FROM synced_repositories WHERE repo=?1",
                [repo],
                |row| row.get(0),
            )
            .optional()?;
        let size = count.map_or(40, |n| {
            let pages = n.div_ceil(40).max(1);
            (n.div_ceil(pages) + 5).next_multiple_of(5).clamp(10, 40)
        });
        (
            ",$endCursor:String",
            format!(
                "pullRequests(states:OPEN,first:{size},after:$endCursor,orderBy:{{field:UPDATED_AT,direction:DESC}}){{ pageInfo {{ hasNextPage endCursor }} nodes {{ {FIELDS} }} }}"
            ),
        )
    };
    let query = format!(
        "query($owner:String!,$name:String!{args}){{repository(owner:$owner,name:$name){{viewerPermission defaultBranchRef {{ name }} {selection}}}}}"
    );
    let a = format!("query={query}");
    let b = format!("owner={owner}");
    let c = format!("name={name}");
    let mut command = vec!["api", "graphql", "-f", &a, "-f", &b, "-f", &c];
    if number.is_none() {
        command.extend(["--paginate", "--slurp"]);
    }
    let data: Value = serde_json::from_str(&read_gh(&command).await?)?;
    let mut result = vec![];
    for page in data.as_array().map(Vec::as_slice).unwrap_or(std::slice::from_ref(&data)) {
        ensure!(page["errors"].is_null(), "GitHub could not load {repo}");
        let r = &page["data"]["repository"];
        let nodes = if number.is_some() {
            std::slice::from_ref(&r["pullRequest"])
        } else {
            r["pullRequests"]["nodes"].as_array().context("No repository data")?.as_slice()
        };
        for node in nodes {
            let mut item = normalize(repo, node, r["viewerPermission"] == "ADMIN")?;
            if let Some(branch) = r["defaultBranchRef"]["name"].as_str() {
                item["defaultBranch"] = json!(branch);
            }
            if node["files"]["pageInfo"]["hasNextPage"] == true
                && let Err(error) = complete_files(db, repo, node, &mut item).await
            {
                // Keep the PR and its overall total available even if a later page failed.
                eprintln!("Loading file counts for {}: {error:#}", item["id"]);
            }
            result.push(item);
        }
    }
    Ok(result)
}

// Keep the per-file counts in changedPaths order so the UI can use Review's
// file classifier without duplicating paths or implementing it again in Rust.
fn set_file_counts(item: &mut Value, files: &[Value]) {
    let paths: Vec<_> = files.iter().filter_map(|file| file["path"].as_str()).collect();
    if paths.len() == files.len() && item["changedFiles"] == files.len() {
        let deltas: Option<Vec<_>> = files
            .iter()
            .map(|file| Some(file["additions"].as_i64()? - file["deletions"].as_i64()?))
            .collect();
        if let Some(deltas) = deltas {
            item["fileNetLines"] = json!(deltas);
            item["fileAdditions"] =
                json!(files.iter().map(|f| &f["additions"]).collect::<Vec<_>>());
        }
    }
    item["changedPaths"] = json!(paths);
}

async fn complete_files(db: &Connection, repo: &str, pr: &Value, item: &mut Value) -> Result<()> {
    let id = item["id"].as_str().context("Missing id")?;
    if let Ok(mut cached) = show(db, id)
        && ["headSha", "baseSha", "changedFiles", "additions", "deletions"]
            .iter()
            .all(|&key| cached[key] == item[key])
        && ["changedPaths", "fileNetLines", "fileAdditions"].iter().all(|&key| {
            cached[key].as_array().is_some_and(|values| item["changedFiles"] == values.len())
        })
    {
        item["changedPaths"] = cached["changedPaths"].take();
        item["fileNetLines"] = cached["fileNetLines"].take();
        item["fileAdditions"] = cached["fileAdditions"].take();
        return Ok(());
    }
    let (owner, name) = repo.split_once('/').context("Invalid repository")?;
    let query = "query=query($owner:String!,$name:String!,$number:Int!,$cursor:String!){
        repository(owner:$owner,name:$name){pullRequest(number:$number){
            headRefOid baseRefOid files(first:100,after:$cursor){
                pageInfo { hasNextPage endCursor } nodes { path additions deletions }
            }
        }}}";
    let count = pr["changedFiles"].as_u64().context("Missing file count")? as usize;
    let mut files = pr["files"]["nodes"].as_array().context("Missing files")?.clone();
    let mut info = pr["files"]["pageInfo"].clone();
    while info["hasNextPage"] == true && files.len() < count {
        let cursor = info["endCursor"].as_str().context("Missing file cursor")?;
        let response = read_gh(&[
            "api",
            "graphql",
            "-f",
            query,
            "-f",
            &format!("owner={owner}"),
            "-f",
            &format!("name={name}"),
            "-F",
            &format!("number={}", pr["number"]),
            "-f",
            &format!("cursor={cursor}"),
        ])
        .await?;
        let data: Value = serde_json::from_str(&response)?;
        let page = &data["data"]["repository"]["pullRequest"];
        ensure!(
            page["headRefOid"] == pr["headRefOid"] && page["baseRefOid"] == pr["baseRefOid"],
            "PR changed while loading files"
        );
        let nodes = page["files"]["nodes"].as_array().context("Missing file page")?;
        ensure!(
            !nodes.is_empty() && page["files"]["pageInfo"]["endCursor"] != cursor,
            "File page did not advance"
        );
        files.extend_from_slice(nodes);
        info = page["files"]["pageInfo"].clone();
    }
    ensure!(files.len() == count && info["hasNextPage"] == false, "Incomplete file list");
    set_file_counts(item, &files);
    Ok(())
}

// Keep a brief excerpt in the local snapshot. The PR author's words are
// useful before a review and must remain separate from the agent verdict.
fn description(p: &Value) -> Option<String> {
    let paragraph = p["bodyText"].as_str()?.lines().map(str::trim).find(|line| {
        let lower = line.to_ascii_lowercase();
        line.len() >= 20
            && !line.starts_with("http")
            && !line.starts_with("![")
            && !["closes #", "fixes #", "resolves #"].iter().any(|prefix| lower.starts_with(prefix))
            && Some(*line) != p["title"].as_str()
    })?;
    let mut text: String = paragraph.chars().take(240).collect();
    if text.len() < paragraph.len() {
        if let Some(space) = text.rfind(' ') {
            text.truncate(space);
        }
        text.push('…');
    }
    Some(text)
}
fn normalize(repo: &str, p: &Value, admin: bool) -> Result<Value> {
    let number = p["number"].as_u64().context("Missing pull request")?;
    let head = p["headRefOid"].as_str().context("Missing PR revision")?;
    let commit = &p["commits"]["nodes"][0]["commit"];
    // A force-push can leave the last commit node behind headRefOid.
    // The PR activity timestamp can also move without any code change.
    let committed = if commit["oid"] == head {
        commit["committedDate"]
            .as_str()
            .and_then(|ts| {
                time::OffsetDateTime::parse(ts, &time::format_description::well_known::Rfc3339).ok()
            })
            .map(|date| date.unix_timestamp())
    } else {
        None
    };
    let rollup = if commit["oid"].is_null() || commit["oid"] == head {
        &commit["statusCheckRollup"]
    } else {
        &Value::Null
    };
    let mut checks = vec![];
    for check in rollup["contexts"]["nodes"].as_array().into_iter().flatten() {
        let state = check["conclusion"].as_str().or(check["state"].as_str()).unwrap_or("PENDING");
        let status = match state {
            "SUCCESS" | "NEUTRAL" | "SKIPPED" => "success",
            "PENDING" | "EXPECTED" => "pending",
            _ => "failure",
        };
        checks.push(json!({"name":check["name"].as_str().or(check["context"].as_str()),"status":status,"url":check["detailsUrl"].as_str().or(check["targetUrl"].as_str())}));
    }
    let returned_checks = checks.len() as u64;
    let check_count = rollup["contexts"]["totalCount"].as_u64().unwrap_or(returned_checks);
    // A rollup can have more than 100 checks. Do not show an all-green
    // summary when a failing or pending check is on a later page.
    if let Some(total) = rollup["contexts"]["totalCount"].as_u64() {
        let extra = total.saturating_sub(checks.len() as u64);
        if extra > 0 {
            let status = match rollup["state"].as_str() {
                Some("FAILURE" | "ERROR") => "failure",
                Some("SUCCESS") => "success",
                _ => "pending",
            };
            checks.push(json!({"name":format!("{extra} additional checks (overall status)"),"status":status}));
        }
    }
    let created = p["createdAt"]
        .as_str()
        .map(|t| {
            time::OffsetDateTime::parse(t, &time::format_description::well_known::Rfc3339)
                .map(|d| d.unix_timestamp())
        })
        .transpose()?;
    let updated = time::OffsetDateTime::parse(
        p["updatedAt"].as_str().context("Missing updatedAt")?,
        &time::format_description::well_known::Rfc3339,
    )?
    .unix_timestamp();
    // Bound query cost on large repositories. For older conversations outside
    // the window, use GitHub's PR update time as a conservative fallback.
    let threads = &p["reviewThreads"];
    let incomplete = threads["totalCount"].as_u64().unwrap_or(0)
        > threads["nodes"].as_array().map_or(0, Vec::len) as u64;
    // Keep the original last-review fingerprint so an upgrade doesn't invalidate every PR.
    // The penultimate review lets us recognize a single comment from the viewer without
    // overlooking a concurrent reply, another review or a new commit.
    let reviews = &p["reviews"];
    let nodes = reviews["nodes"].as_array().map(Vec::as_slice).unwrap_or_default();
    let activity_for = |skip: usize| {
        let mut recent = reviews.clone();
        if let Some(count) = reviews["totalCount"].as_u64() {
            let mut tail = Vec::new();
            if let Some(review) = nodes.iter().rev().nth(skip) {
                tail.push(json!({
                    "id":review["id"], "updatedAt":review["updatedAt"], "state":review["state"]
                }));
            }
            recent["totalCount"] = json!(count.saturating_sub(skip as u64));
            recent["nodes"] = Value::Array(tail);
        }
        crate::review_state::digest(&[
            &p["comments"].to_string(),
            &recent.to_string(),
            &threads.to_string(),
            if incomplete { p["updatedAt"].as_str().unwrap_or_default() } else { "" },
        ])
    };
    let activity = activity_for(0);
    // reviewDecision is repository-wide and may also survive a new push.
    let viewer_review = p["latestOpinionatedReviews"]["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|review| review["viewerDidAuthor"] == true && review["commit"]["oid"] == head)
        .filter(|review| {
            matches!(review["state"].as_str(), Some("APPROVED" | "CHANGES_REQUESTED"))
        });
    let viewer_review_at = viewer_review
        .and_then(|review| review["submittedAt"].as_str())
        .map(|ts| time::OffsetDateTime::parse(ts, &time::format_description::well_known::Rfc3339))
        .transpose()?
        .map(|date| date.unix_timestamp());
    let mut item = json!({
    "id":format!("{repo}#{number}"),"repo":repo,"number":number,
    "title":p["title"],"url":p["url"],"author":p["author"]["login"].as_str().unwrap_or("ghost"),
    "headSha":head,"baseSha":p["baseRefOid"],"baseRef":p["baseRefName"],
    "description":description(p), "changedFiles":p["changedFiles"],
    "draft":p["isDraft"],"committedAt":committed,"updatedAt":updated,"observedAt":now(),"createdAt":created,
    "autoMerge":!p["autoMergeRequest"].is_null(),"additions":p["additions"],"deletions":p["deletions"],
    "closed":p["state"]=="CLOSED","merged":p["state"]=="MERGED","canOverride":admin,
    "queued":!p["autoMergeRequest"].is_null()||!p["mergeQueueEntry"].is_null(),
    "inQueue":!p["mergeQueueEntry"].is_null(),"checks":checks,"checkState":rollup["state"],
    "checkCount":check_count,"checksTruncated":check_count>returned_checks,
    "mergeState":p["mergeStateStatus"],"reviewDecision":p["reviewDecision"],
    "viewerReview":viewer_review.map(|review| &review["state"]),"viewerReviewAt":viewer_review_at,"conflicts":p["mergeable"]=="CONFLICTING","activity":activity
    });
    if nodes
        .last()
        .is_some_and(|review| review["viewerDidAuthor"] == true && review["state"] == "COMMENTED")
    {
        item["activityBeforeComment"] = json!(activity_for(1));
    }
    set_file_counts(&mut item, p["files"]["nodes"].as_array().map_or(&[], Vec::as_slice));
    classify(&mut item);
    Ok(item)
}

pub(in crate::inbox) fn classify(item: &mut Value) {
    let evidence = item["reviewVersion"] == 2
        && item["verification"].as_str().is_some_and(|s| !s.trim().is_empty());
    let verified = evidence && item["reviewComplete"] != false;
    let approved = item["viewerReview"] == "APPROVED";
    let checks_running = item["workflowState"] == "PENDING"
        || matches!(item["checkState"].as_str(), Some("PENDING" | "EXPECTED"));
    // Inbox readiness describes the review. Updating the branch is the
    // maintainer's choice, and merge_args still enforces live merge gates.
    let behind = item["mergeState"] == "BEHIND";
    let ready_branch = behind || matches!(item["mergeState"].as_str(), Some("CLEAN" | "HAS_HOOKS"));
    let feedback = !approved && evidence && item["verdict"] == "feedback";
    // A maintainer can explicitly place a reviewed revision in Ready while
    // checks run. Only honor imported decisions for their exact snapshot.
    // Merge actions always check live GitHub requirements independently.
    let imported = item["reviewHistory"].as_array().and_then(|h| h.last()).filter(|review| {
        verified
            && review["source"] == "codex-chat"
            && review["reviewedAt"] == item["reviewedAt"]
            && review["verdict"] == item["verdict"]
            && review["headSha"] == item["headSha"]
            && review["baseSha"] == item["baseSha"]
            && review["activity"] == item["activity"]
            && review["reviewDecision"] == item["reviewDecision"]
    });
    let imported_behind = imported.is_some()
        && behind
        && item["queued"] != true
        && item["checkState"] == "SUCCESS"
        && item["workflowState"] == "SUCCESS";
    let ready_while_pending = checks_running
        && item["verdict"] == "ready"
        && imported.is_some_and(|r| r["complete"] == true && r["readyWhilePending"] == true);
    let (status, summary) = if item["merged"] == true {
        if let Some(fields) = item.as_object_mut() {
            fields.remove("reviewError");
            fields.remove("manualRetry");
        }
        ("merged", "Merged")
    } else if item["closed"] == true {
        ("waiting", "Closed")
    } else if item["draft"] == true {
        ("waiting", "Draft")
    } else if item["viewerReview"] == "CHANGES_REQUESTED" {
        ("waiting", "Changes requested")
    } else if !approved && item["reviewError"].is_string() && item["verdict"].is_null() {
        ("decision", "Review failed")
    } else if item["workflowState"] == "ACTION_REQUIRED" || item["checkState"] == "ACTION_REQUIRED"
    {
        (if feedback { "feedback" } else { "decision" }, "CI approval required")
    } else if feedback {
        ("feedback", item["agentSummary"].as_str().unwrap_or("Review findings"))
    } else if item["conflicts"] == true || item["mergeState"] == "DIRTY" {
        ("decision", "Merge conflicts")
    } else if item["workflowState"] == "FAILURE"
        || matches!(item["checkState"].as_str(), Some("FAILURE" | "ERROR"))
    {
        ("decision", "Checks failed")
    } else if item["reviewDecision"] == "CHANGES_REQUESTED" && !imported_behind {
        ("waiting", "Changes requested")
    } else if item["queued"] == true {
        ("waiting", "Queued for merge")
    } else if approved {
        if checks_running {
            ("waiting", "Checks running")
        } else if item["workflowState"] == "UNKNOWN" {
            ("decision", "CI not verified")
        } else if ready_branch && item["reviewDecision"] != "REVIEW_REQUIRED" {
            ("ready", "Approved")
        } else {
            ("decision", "Review complete. Check merge requirements.")
        }
    } else if !verified && matches!(item["verdict"].as_str(), Some("ready" | "feedback")) {
        ("decision", "Review needed")
    } else if item["verdict"] == "decision" {
        ("decision", item["agentSummary"].as_str().unwrap_or("Review needed"))
    } else if ready_while_pending {
        ("ready", item["agentSummary"].as_str().unwrap_or("Ready to merge"))
    } else if checks_running {
        ("waiting", "Checks running")
    } else if item["verdict"] == "waiting" {
        ("waiting", item["agentSummary"].as_str().unwrap_or("Waiting"))
    } else if item["verdict"] == "ready" {
        // An approval is an action the reviewer can take. GitHub still gates the merge.
        let needs_approval =
            item["mergeState"] == "BLOCKED" && item["reviewDecision"] == "REVIEW_REQUIRED";
        if item["workflowState"] == "NONE" {
            ("decision", "No successful CI workflow")
        } else if item["workflowState"] != "SUCCESS" || item["checkState"] != "SUCCESS" {
            ("decision", "CI not verified")
        } else if needs_approval || ready_branch {
            ("ready", item["agentSummary"].as_str().unwrap_or("Ready to merge"))
        } else {
            ("decision", "Review complete. Check merge requirements.")
        }
    } else {
        ("decision", "Review needed")
    };
    let summary = if status == "ready" && behind {
        let base =
            item["baseRef"].as_str().filter(|name| !name.is_empty()).unwrap_or("the target branch");
        format!("Behind {base} · {summary}")
    } else {
        summary.to_owned()
    };
    item["status"] = json!(status);
    item["summary"] = json!(summary);
}

// A push to the target branch updates mergeability but doesn't change
// which commits or conversation the agent reviewed.
pub(super) fn same_revision(a: &Value, b: &Value) -> bool {
    a["headSha"].is_string()
        && ["headSha", "baseRef", "activity"].into_iter().all(|key| a[key] == b[key])
}

fn preserves_review(live: &Value, old: &Value) -> bool {
    same_revision(live, old)
        || (live["activityBeforeComment"].is_string()
            && live["activityBeforeComment"] == old["activity"]
            && live["headSha"] == old["headSha"]
            && live["baseRef"] == old["baseRef"])
}

fn combine(mut live: Value, old: &Value) -> Value {
    let at = now();
    live["firstSeenAt"] = json!(old["firstSeenAt"].as_i64().unwrap_or(at));
    // A push can contain old commits. Start a new window when we observe
    // the SHA change, even if the commit date predates the previous head.
    // Seed first sync and pre-upgrade rows once, without delaying old PRs
    // or resetting the clock for CI, comments or target branch updates.
    live["headSeenAt"] = json!(if old.is_null() {
        live["updatedAt"].as_i64().unwrap_or(at).min(at)
    } else if live["headSha"] == old["headSha"] {
        old["headSeenAt"].as_i64().or_else(|| old["updatedAt"].as_i64()).unwrap_or(at)
    } else {
        at
    });
    // Count observed revisions replaced while waiting, once per SHA change.
    // This is local to the PR. It does not estimate tokens or count unseen pushes.
    let replaced = old["headsReplacedDuringDelay"].as_u64().unwrap_or(0);
    live["headsReplacedDuringDelay"] = json!(if live["headSha"] != old["headSha"]
        && old["automaticReviewAfter"].as_i64().is_some_and(|after| after > at)
    {
        replaced.saturating_add(1)
    } else {
        replaced
    });
    live["previouslyReviewed"] = json!(
        old["previouslyReviewed"] == true
            || !old["reviewedAt"].is_null()
            || !old["verdict"].is_null()
    );
    // Compare revisions as well as timestamps. GitHub updates can share a
    // second, and a base branch push alone must not wake the entire backlog.
    if live["headSha"] == old["headSha"] && live["committedAt"].is_null() {
        live["committedAt"] = old["committedAt"].clone();
    }
    let unchanged = preserves_review(&live, old);
    // A comment can invalidate the prior assessment before the personal feed
    // catches up. Preserve only eligibility for a conversation handoff.
    if live["headSha"] == old["headSha"]
        && live["baseRef"] == old["baseRef"]
        && ((!unchanged && old["status"] == "ready")
            || (old["notificationWasReady"] == true && old["reviewedAt"].is_null()))
    {
        live["notificationWasReady"] = json!(true);
        live["notificationReviewedAt"] = json!(notifications::last_review(old));
    }
    if let Some(fields) = live.as_object_mut() {
        fields.remove("activityBeforeComment");
    }
    live["initialRevision"] = json!(
        old["initialRevision"] != false
            && unchanged
            && live["updatedAt"] == old["updatedAt"]
            && live["draft"] == old["draft"]
            && live["closed"] == old["closed"]
    );
    if unchanged && live["viewerReview"] == old["viewerReview"] {
        for key in [
            "verdict",
            "reviewVersion",
            "reviewComplete",
            "verification",
            "feedback",
            "findings",
            "agentSummary",
            "reviewExplanation",
            "decisionLocation",
            "reviewedAt",
            "lastAttempt",
            "reviewError",
            "manualRetry",
        ] {
            if !old[key].is_null() {
                live[key] = old[key].clone();
            }
        }
    }
    for key in ["threadId", "discussion", "threadAgent", "reviewHistory"] {
        if !old[key].is_null() {
            live[key] = old[key].clone();
        }
    }
    classify(&mut live);
    live
}

#[derive(Clone, Copy, PartialEq)]
enum Refresh {
    Initial,
    Sync,
    Single,
}

// Read the latest agent result and apply GitHub data in the same transaction.
fn cache(tx: &rusqlite::Transaction<'_>, live: Value, refresh: Refresh) -> Result<Value> {
    let id = live["id"].as_str().context("Missing id")?;
    let review_job = format!("review:{id}");
    let old = show(tx, id).unwrap_or(Value::Null);
    if old.is_null() && refresh == Refresh::Single {
        return Ok(live);
    }
    // A list request started before the merge can finish after the single-PR
    // refresh. GitHub timestamps may even be identical within that second.
    if old["merged"] == true && live["merged"] != true {
        return Ok(old);
    }
    if old["updatedAt"].as_i64() > live["updatedAt"].as_i64() {
        ensure!(
            refresh != Refresh::Single,
            "GitHub returned an older revision. Refresh and retry."
        );
        return Ok(old);
    }
    let prefs = settings(tx)?;
    let mut fresh = combine(live, &old);
    if old.is_null() {
        fresh["initialRevision"] = json!(refresh == Refresh::Initial);
    }
    // A queued automatic review can be waiting behind another long run.
    // Release its slot immediately so the user can still review on demand.
    if fresh["headSha"] != old["headSha"] && triage::review_after(&fresh, &prefs) > now() {
        tx.execute(
            "DELETE FROM jobs WHERE id=?1 AND json_extract(document,'$.status')='queued'
            AND json_extract(document,'$.automatic')=1",
            [&review_job],
        )?;
    }
    // Keep unreviewed updates out of the attention queue while the daemon
    // works. A failed review returns to the user for a manual decision.
    if prefs["enabled"]==true && prefs["paused"]!=true && prefs["automation"]!="monitor"
        && fresh["summary"]=="Review needed" && fresh["verdict"].is_null()
        && (prefs["runAtLogin"]==true || tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM jobs WHERE id='daemon' AND updated_at>?1 AND json_extract(document,'$.status')='running')",
            [now()-120], |row|row.get::<_,bool>(0))?)
        && fresh["reviewError"].is_null()
        && (triage::eligible(&fresh,&prefs,now()) || tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM jobs WHERE id=?1 AND updated_at>?2
             AND json_extract(document,'$.status')='running')",
            (review_job,now()-crate::inbox::store::REVIEW_TIMEOUT),|row| row.get::<_,bool>(0))?)
    {
        fresh["status"]=json!("waiting");
        fresh["summary"]=json!("Awaiting review");
    }
    // GitHub temporarily returns UNKNOWN for many PRs when the base branch
    // advances. Keep the last confirmed branch state in the Inbox snapshot
    // only for a previously ready review. Re-run all other gates as usual.
    if fresh["mergeState"] == "UNKNOWN"
        && old["status"] == "ready"
        && same_revision(&fresh, &old)
        && fresh["viewerReview"] == old["viewerReview"]
        && fresh["reviewDecision"] == old["reviewDecision"]
    {
        let mut cached = fresh.clone();
        cached["mergeState"] = old["mergeState"].clone();
        classify(&mut cached);
        if cached["status"] == "ready" {
            cached["mergeStatePending"] = json!(true);
            upsert(tx, &cached)?;
            // Live checks and merge_args must still see GitHub's UNKNOWN.
            fresh["status"] = cached["status"].take();
            fresh["summary"] = cached["summary"].take();
            return Ok(fresh);
        }
    }
    upsert(tx, &fresh)?;
    Ok(fresh)
}

pub(super) async fn current(db: &Connection, id: &str) -> Result<Value> {
    let (repo, n) = split_id(id)?;
    let mut item = fetch(db, repo, Some(n)).await?.pop().context("PR not found")?;
    workflows::verify(&mut item).await;
    classify(&mut item);
    let tx = rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)?;
    let fresh = cache(&tx, item, Refresh::Single)?;
    tx.commit()?;
    if let Err(err) = comments::check(db, &fresh).await {
        eprintln!("Checking comments for {id}: {err:#}");
    }
    Ok(fresh)
}

fn cache_open(db: &Connection, repo: &str, items: Vec<Value>) -> Result<HashSet<String>> {
    // Commit the first complete snapshot and marker together, even when empty.
    // Older installations with cached items already have a baseline.
    let tx = rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)?;
    let first = tx.execute(
        "INSERT INTO synced_repositories(repo) VALUES(?1) ON CONFLICT DO NOTHING",
        [repo],
    )? == 1
        && !tx.query_row("SELECT EXISTS(SELECT 1 FROM items WHERE repo=?1)", [repo], |r| {
            r.get::<_, bool>(0)
        })?;
    let refresh = if first { Refresh::Initial } else { Refresh::Sync };
    let mut seen = HashSet::new();
    for item in items {
        let id = item["id"].as_str().context("Missing id")?.to_owned();
        if seen.insert(id.to_ascii_lowercase()) {
            cache(&tx, item, refresh)?;
        }
    }
    tx.commit()?;
    Ok(seen)
}

pub(super) async fn sync_repo(db: &Connection, repo: &str) -> Result<()> {
    let mut open = fetch(db, repo, None).await?;
    // Check only active, reviewed revisions. The review worker also verifies a
    // first verdict via current(). Never hold a DB transaction over network I/O.
    let mut seen = HashSet::new();
    let candidates = open.iter_mut().filter(|item| {
        let id = item["id"].as_str().unwrap_or_default();
        seen.insert(id.to_ascii_lowercase())
            && (item["viewerReview"] == "APPROVED"
                || show(db, id).is_ok_and(|old| {
                    visible(&old)
                        && preserves_review(item, &old)
                        && (!old["reviewedAt"].is_null()
                            || old["previouslyReviewed"] == true
                            || old["workflowState"] == "ACTION_REQUIRED")
                }))
    });
    workflows::refresh(db, repo, candidates).await?;
    let seen = cache_open(db, repo, open)?;
    // Only reconcile missing cached PRs after all pages have succeeded.
    for item in snapshot(db)?["items"].as_array().into_iter().flatten() {
        if item["repo"].as_str().is_some_and(|name| name.eq_ignore_ascii_case(repo))
            && item["merged"] != true
            && item["closed"] != true
        {
            let id = item["id"].as_str().unwrap_or_default();
            if !seen.contains(&id.to_ascii_lowercase()) {
                current(db, id).await?;
            } else if item["nextComment"].is_string()
                && let Err(err) = comments::check(db, item).await
            {
                eprintln!("Checking comments for {id}: {err:#}");
            }
        }
    }
    Ok(())
}

fn merge_args<'a>(
    action: &str,
    method: &str,
    pr: &'a str,
    repo: &'a str,
    head: &'a str,
    input: &'a Value,
    item: &Value,
) -> Result<Vec<&'a str>> {
    let mut args = vec!["pr", "merge", pr, "--repo", repo, "--match-head-commit", head];
    if action == "cancel" {
        ensure!(item["queued"] == true, "Not queued");
        args.push("--disable-auto");
        return Ok(args);
    }
    if let Some(target) = input["baseRef"].as_str() {
        ensure!(item["baseRef"] == target, "Merge target changed. Refresh checks and try again.");
    }
    ensure!(item["draft"] != true, "Cannot merge a draft");
    match action {
        "override" => {
            ensure!(item["canOverride"] == true, "Override unavailable");
            args.push("--admin");
        }
        "queue" => args.push("--auto"),
        "merge" => ensure!(
            item["mergeStatePending"] != true
                && matches!(item["mergeState"].as_str(), Some("CLEAN" | "HAS_HOOKS"))
                && !matches!(
                    item["reviewDecision"].as_str(),
                    Some("REVIEW_REQUIRED" | "CHANGES_REQUESTED")
                )
                && !matches!(
                    item["checkState"].as_str(),
                    Some("ACTION_REQUIRED" | "FAILURE" | "ERROR" | "PENDING" | "EXPECTED")
                ),
            "Check merge requirements or queue the merge"
        ),
        _ => bail!("Invalid merge action"),
    }
    args.push(match method {
        "squash" => "--squash",
        "merge" => "--merge",
        "rebase" => "--rebase",
        _ => bail!("Unsupported merge method"),
    });
    if input["deleteBranch"] == true {
        args.push("--delete-branch");
    }
    if let Some(title) = input["title"].as_str().filter(|s| !s.trim().is_empty())
        && method != "rebase"
    {
        args.extend(["--subject", title]);
    }
    Ok(args)
}

pub(super) async fn retry_failed(db: &Connection, id: &str, head: &str) -> Result<Value> {
    let (repo, number) = split_id(id)?;
    let item = fetch(db, repo, Some(number)).await?.pop().context("PR not found")?;
    ensure!(item["headSha"] == head, "New commits arrived. Refresh the pull request first.");
    ensure!(item["closed"] != true && item["merged"] != true, "PR is no longer open");
    let runs = crate::inbox::ci::runs_for_head(repo, head).await?;
    let ids = workflows::retryable(&item, &runs);
    ensure!(!ids.is_empty(), "No failed GitHub Actions jobs to retry.");
    let mut retried = 0;
    let mut errors = Vec::new();
    for run in ids {
        let path = format!("repos/{repo}/actions/runs/{run}/rerun-failed-jobs");
        // An ambiguous failure on a write must not trigger a second POST.
        match gh(&["api", "--method", "POST", &path]).await {
            Ok(_) => retried += 1,
            Err(err) => errors.push(format!("Run {run}: {err}")),
        }
    }
    ensure!(retried > 0, "{}", errors.join("; "));
    Ok(json!({"retried":retried,"errors":errors}))
}

pub(super) async fn act(db: &Connection, verb: &str, input: &Value, id: &str) -> Result<()> {
    let (repo, number) = split_id(id)?;
    let head = input["headSha"].as_str().context("Expected reviewed head SHA")?;
    let item = current(db, id).await?;
    ensure!(item["headSha"] == head, "New commits arrived. Review the latest revision first.");
    ensure!(item["closed"] != true && item["merged"] != true, "PR is no longer open");
    let action = input["action"].as_str().context("Missing action")?;
    if verb == "review" {
        let event = match action {
            "approve" => "APPROVE",
            "request_changes" => "REQUEST_CHANGES",
            "comment" => "COMMENT",
            _ => bail!("Invalid review action"),
        };
        let body = input["body"].as_str().unwrap_or("");
        ensure!(event == "APPROVE" || !body.trim().is_empty(), "Review text is required");
        let mut cmd = Command::new("gh");
        cmd.args([
            "api",
            "--hostname",
            "github.com",
            "--method",
            "POST",
            &format!("repos/{repo}/pulls/{number}/reviews"),
            "--input",
            "-",
        ]);
        pipe(cmd, &json!({"event":event,"body":body,"commit_id":head}).to_string(), 90).await?;
    } else {
        let n = number.to_string();
        let args = merge_args(
            action,
            input["method"].as_str().unwrap_or("squash"),
            &n,
            repo,
            head,
            input,
            &item,
        )?;
        gh(&args).await?;
    }
    // A failed follow-up read must never invite a duplicate write.
    if let Err(err) = current(db, id).await {
        report(
            db,
            &format!("sync:{repo}"),
            "Refresh after GitHub action",
            Some(id),
            "error",
            Some(&err.to_string()),
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn description_keeps_the_authors_context_separate_from_a_verdict() -> Result<()> {
        let mut data = pr();
        data["bodyText"] = json!(
            "Closes #123\n\nSummary\nWhen a page throws an error, the server exits.\nTest plan"
        );
        data["changedFiles"] = json!(8);
        let item = normalize("org/project", &data, false)?;
        assert_eq!(item["description"], "When a page throws an error, the server exits.");
        assert_eq!(item["changedFiles"], 8);
        assert!(item["agentSummary"].is_null());
        assert!(item["verdict"].is_null());
        Ok(())
    }

    fn pr() -> Value {
        json!({
            "number": 123, "headRefOid":"head", "baseRefOid":"base", "baseRefName":"main",
            "mergeStateStatus":"CLEAN", "updatedAt":"2026-05-01T12:00:00Z",
            "reviewThreads":{"totalCount":1,"nodes":[{"id":"thread","comments":{
                "totalCount":1, "nodes":[{"id":"first","updatedAt":"2026-05-01T12:00:00Z"}]
            }}]},
            "commits":{"nodes":[{"commit":{"statusCheckRollup":{"state":"SUCCESS","contexts":{
                "nodes":[{"name":"tests","conclusion":"SUCCESS"},{"context":"deploy","state":"SUCCESS"}]
            }}}}]}
        })
    }

    #[test]
    fn commit_time_follows_the_head_independently_of_activity_and_review() -> Result<()> {
        let mut data = pr();
        let commit = &mut data["commits"]["nodes"][0]["commit"];
        commit["oid"] = json!("head");
        commit["committedDate"] = json!("2026-05-01T10:00:00Z");
        let mut old = normalize("org/project", &data, false)?;
        assert_eq!(old["committedAt"].as_i64(), old["updatedAt"].as_i64().map(|t| t - 7200));
        old["reviewedAt"] = json!(100);
        data["updatedAt"] = json!("2026-05-01T12:30:00Z");
        data["commits"]["nodes"][0]["commit"]["oid"] = json!("older");
        let partial = normalize("org/project", &data, false)?;
        assert!(partial["committedAt"].is_null());
        let same = combine(partial, &old);
        assert_eq!(same["committedAt"], old["committedAt"]);
        assert_eq!(same["reviewedAt"], old["reviewedAt"]);
        data["headRefOid"] = json!("new");
        let next = combine(normalize("org/project", &data, false)?, &old);
        assert!(next["committedAt"].is_null());
        assert!(next["reviewedAt"].is_null());
        Ok(())
    }

    #[test]
    fn stale_open_snapshot_cannot_undo_a_confirmed_merge() -> Result<()> {
        let db = crate::inbox::init(Connection::open_in_memory()?)?;
        subscribe(&db, "org/repo", None)?;
        let open = normalize("org/repo", &pr(), false)?;
        let mut merged = open.clone();
        merged["merged"] = json!(true);
        classify(&mut merged);
        upsert(&db, &merged)?;
        cache_open(&db, "org/repo", vec![open])?;
        assert_eq!(show(&db, "org/repo#123")?["status"], "merged");
        Ok(())
    }

    #[test]
    fn recalculating_mergeability_keeps_the_review_queue_stable() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("inbox.sqlite3");
        let open = || crate::inbox::store::init(Connection::open(&path)?);
        let repo = "org/repo";
        let id = "org/repo#123";
        let db = open()?;
        subscribe(&db, repo, None)?;
        let mut ready = normalize(repo, &pr(), false)?;
        ready["mergeState"] = json!("BEHIND");
        ready["reviewDecision"] = json!("REVIEW_REQUIRED");
        ready["workflowState"] = json!("SUCCESS");
        ready["reviewVersion"] = json!(2);
        ready["verification"] = json!("Verified");
        ready["verdict"] = json!("ready");
        classify(&mut ready);
        assert_eq!(ready["status"], "ready");
        upsert(&db, &ready)?;

        let mut pending = normalize(repo, &pr(), false)?;
        pending["baseSha"] = json!("new-main");
        pending["mergeState"] = json!("UNKNOWN");
        pending["reviewDecision"] = json!("REVIEW_REQUIRED");
        pending["workflowState"] = json!("SUCCESS");
        cache_open(&db, repo, vec![pending.clone()])?;
        drop(db);
        let db = open()?;
        for _ in 0..2 {
            let item = &snapshot(&db)?["items"][0];
            assert_eq!(item["status"], "ready");
            assert_eq!(item["baseSha"], "new-main");
            assert_eq!(item["mergeStatePending"], true);
            assert_eq!(item["summary"], ready["summary"]);
            cache_open(&db, repo, vec![pending.clone()])?;
        }

        for (key, value) in [
            ("headSha", json!("new-head")),
            ("baseRef", json!("release")),
            ("activity", json!("new-comment")),
            ("conflicts", json!(true)),
            ("mergeState", json!("DIRTY")),
            ("workflowState", json!("FAILURE")),
            ("checkState", json!("FAILURE")),
            ("reviewDecision", json!("CHANGES_REQUESTED")),
        ] {
            let mut changed = pending.clone();
            changed[key] = value;
            let tx = db.unchecked_transaction()?;
            let item = cache(&tx, changed, Refresh::Sync)?;
            assert_ne!(item["status"], "ready", "{key}");
            tx.rollback()?;
        }

        pending["mergeState"] = json!("BEHIND");
        cache_open(&db, repo, vec![pending])?;
        let resolved = show(&db, id)?;
        assert_eq!(resolved["status"], "ready");
        assert!(resolved["mergeStatePending"].is_null());
        Ok(())
    }

    #[test]
    fn pending_mergeability_never_grants_a_merge() -> Result<()> {
        let db = crate::inbox::init(Connection::open_in_memory()?)?;
        subscribe(&db, "org/repo", None)?;
        let mut item = normalize("org/repo", &pr(), false)?;
        item["viewerReview"] = json!("APPROVED");
        item["mergeState"] = json!("UNKNOWN");
        let tx = db.unchecked_transaction()?;
        assert_ne!(cache(&tx, item.clone(), Refresh::Sync)?["status"], "ready");
        let mut clean = item.clone();
        clean["mergeState"] = json!("CLEAN");
        assert_eq!(cache(&tx, clean, Refresh::Sync)?["status"], "ready");
        let live = cache(&tx, item, Refresh::Single)?;
        assert_eq!(live["status"], "ready");
        assert_eq!(live["mergeState"], "UNKNOWN");
        let cached = show(&tx, "org/repo#123")?;
        for value in [live, cached] {
            assert!(
                merge_args("merge", "squash", "123", "org/repo", "head", &json!({}), &value)
                    .is_err()
            );
        }
        Ok(())
    }

    #[test]
    fn only_a_new_head_resets_the_quiet_window_even_after_restart() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("inbox.sqlite3");
        let open = || crate::inbox::store::init(Connection::open(&path)?);
        let db = open()?;
        let id = "org/repo#123";
        subscribe(&db, "org/repo", None)?;
        save_settings(&db, &json!({"enabled":true,"runAtLogin":true,"reviewDelayMinutes":60}))?;
        let mut item = normalize("org/repo", &pr(), false)?;
        cache_open(&db, "org/repo", vec![item.clone()])?;
        let at = now();
        item["headSha"] = json!("second");
        item["committedAt"] = json!(at - 100_000);
        cache_open(&db, "org/repo", vec![item.clone()])?;
        let second = show(&db, id)?;
        let seen = second["headSeenAt"].as_i64().unwrap();
        assert!(seen >= at);
        assert_eq!(second["automaticReviewAfter"], seen + 3600);
        // Backdate the first observation to simulate a push 59 minutes ago.
        let mut almost_due = second;
        almost_due["headSeenAt"] = json!(at - 3540);
        upsert(&db, &almost_due)?;
        drop(db);
        let db = open()?;
        item["baseSha"] = json!("new-base");
        item["activity"] = json!("comment");
        item["updatedAt"] = json!(now());
        cache_open(&db, "org/repo", vec![item.clone()])?;
        assert_eq!(show(&db, id)?["automaticReviewAfter"], at + 60);
        assert_eq!(show(&db, id)?["headsReplacedDuringDelay"], 0);
        let key = format!("review:{id}");
        job(&db, &json!({"id":key,"automatic":true,"status":"queued","headSha":"second"}))?;
        item["headSha"] = json!("third");
        cache_open(&db, "org/repo", vec![item.clone()])?;
        assert!(show(&db, id)?["automaticReviewAfter"].as_i64().unwrap() >= at + 3600);
        cache_open(&db, "org/repo", vec![item.clone()])?;
        assert_eq!(show(&db, id)?["headsReplacedDuringDelay"], 1);
        let queued = || {
            db.query_row("SELECT count(*) FROM jobs WHERE id=?1", [&key], |r| r.get::<_, i64>(0))
        };
        assert_eq!(queued()?, 0);
        job(&db, &json!({"id":key,"automatic":false,"status":"queued","headSha":"third"}))?;
        item["headSha"] = json!("fourth");
        cache_open(&db, "org/repo", vec![item])?;
        assert_eq!(queued()?, 1);
        Ok(())
    }

    #[test]
    fn first_sync_is_per_subscription_and_survives_empty_results_and_restarts() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("inbox.sqlite3");
        let open = || crate::inbox::store::init(Connection::open(&path)?);
        let db = open()?;
        let repo = "org/repo";
        let id = "org/repo#123";
        let pull = normalize(repo, &pr(), false)?;
        subscribe(&db, repo, None)?;
        assert!(cache_open(&db, repo, vec![pull.clone(), Value::Null]).is_err());
        assert!(show(&db, id).is_err());
        cache_open(&db, repo, vec![pull.clone()])?;
        let prefs = settings(&db)?;
        assert_eq!(prefs["initialReview"], "new");
        let first = show(&db, id)?;
        assert!(!triage::due(&first, &prefs, now()));
        assert!(triage::due(&first, &json!({"initialReview":"all"}), now()));
        drop(db);
        let db = open()?;
        let mut next = pull.clone();
        next["baseSha"] = json!("updated-base");
        cache_open(&db, repo, vec![next.clone()])?;
        assert!(!triage::due(&show(&db, id)?, &prefs, now()));
        for field in ["headSha", "activity"] {
            let mut changed = next.clone();
            changed[field] = json!("new");
            let updated = combine(changed, &first);
            assert_eq!(triage::due(&updated, &prefs, now()), field == "activity");
            assert!(triage::due(&updated, &prefs, now() + 14400));
        }
        next["updatedAt"] = json!(pull["updatedAt"].as_i64().unwrap() + 1);
        cache_open(&db, repo, vec![next.clone()])?;
        cache_open(&db, repo, vec![next])?;
        assert!(triage::due(&show(&db, id)?, &prefs, now()));
        crate::inbox::unsubscribe(&db, repo)?;
        subscribe(&db, repo, None)?;
        cache_open(&db, repo, vec![pull.clone()])?;
        assert!(!triage::due(&show(&db, id)?, &prefs, now()));
        subscribe(&db, "org/empty", None)?;
        cache_open(&db, "org/empty", vec![])?;
        cache_open(&db, "org/empty", vec![normalize("org/empty", &pr(), false)?])?;
        assert!(triage::due(&show(&db, "org/empty#123")?, &prefs, now()));
        Ok(())
    }

    #[test]
    fn revision_tracks_replies_and_retargets_without_reopening_every_pr_on_base_push() -> Result<()>
    {
        let mut data = pr();
        let mut old = normalize("org/repo", &data, false)?;
        old["firstSeenAt"] = json!(123);
        old["reviewedAt"] = json!(124);
        old["threadId"] = json!("local");
        old["reviewVersion"] = json!(2);
        old["verification"] = json!("Reproduced the failure on base and verified the fix on head.");
        old["verdict"] = json!("ready");
        old["findings"] = json!([]);
        data["baseRefOid"] = json!("new-main");
        old["reviewHistory"] = json!([{"headSha":"head"}]);
        let mut current = normalize("org/repo", &data, false)?;
        current["workflowState"] = json!("SUCCESS");
        let refreshed = combine(current, &old);
        assert_eq!(refreshed["status"], "ready");
        assert_eq!(refreshed["reviewedAt"], 124);
        for key in ["headRefOid", "baseRefName"] {
            let mut next = data.clone();
            next[key] = json!("other");
            let item = combine(normalize("org/repo", &next, false)?, &refreshed);
            assert!(item["verdict"].is_null());
            assert!(item["findings"].is_null());
            assert!(item["verification"].is_null());
            assert_eq!(item["reviewHistory"], old["reviewHistory"]);
            assert_eq!(item["previouslyReviewed"], true);
            assert_eq!(item["firstSeenAt"], 123);
            assert_eq!(item["threadId"], "local");
        }
        data["reviewThreads"]["nodes"][0]["comments"]["nodes"][0]["id"] = json!("new-reply");
        let reply = combine(normalize("org/repo", &data, false)?, &refreshed);
        assert!(!same_revision(&reply, &refreshed));
        assert!(reply["reviewedAt"].is_null());
        assert_eq!(reply["notificationReviewedAt"], 124);
        assert_eq!(reply["status"], "decision");
        Ok(())
    }

    #[test]
    fn only_my_current_review_can_replace_an_agent_verdict() -> Result<()> {
        let mut data = pr();
        data["reviewDecision"] = json!("APPROVED");
        let review = json!({"viewerDidAuthor":true,"state":"APPROVED","submittedAt":"2026-01-01T00:00:00Z","commit":{"oid":"head"}});
        let mut old = normalize("org/repo", &data, true)?;
        old["verdict"] = json!("feedback");
        old["reviewVersion"] = json!(2);
        old["verification"] = json!("Reproduced");
        old["findings"] = json!([{"title":"Bug"}]);
        old["reviewHistory"] = json!([{"headSha":"head","verdict":"feedback"}]);
        for other in [
            json!({"viewerDidAuthor":false,"state":"APPROVED","commit":{"oid":"head"}}),
            json!({"viewerDidAuthor":true,"state":"APPROVED","commit":{"oid":"old"}}),
            json!({"viewerDidAuthor":true,"state":"DISMISSED","commit":{"oid":"head"}}),
        ] {
            data["latestOpinionatedReviews"] = json!({"nodes":[other]});
            let item = combine(normalize("org/repo", &data, true)?, &old);
            assert!(item["viewerReview"].is_null());
            assert_eq!(item["status"], "feedback");
        }
        data["latestOpinionatedReviews"] = json!({"nodes":[review]});
        let approved = combine(normalize("org/repo", &data, true)?, &old);
        assert_eq!(approved["status"], "ready");
        assert_eq!(approved["viewerReviewAt"], 1_767_225_600);
        assert!(approved["verdict"].is_null() && approved["findings"].is_null());
        assert_eq!(approved["reviewHistory"], old["reviewHistory"]);
        for (key, value, status) in [
            ("merged", json!(true), "merged"),
            ("closed", json!(true), "waiting"),
            ("draft", json!(true), "waiting"),
            ("queued", json!(true), "waiting"),
            ("checkState", json!("PENDING"), "waiting"),
            ("checkState", json!("FAILURE"), "decision"),
            ("workflowState", json!("ACTION_REQUIRED"), "decision"),
            ("workflowState", json!("UNKNOWN"), "decision"),
            ("conflicts", json!(true), "decision"),
            ("mergeState", json!("BLOCKED"), "decision"),
            ("reviewDecision", json!("CHANGES_REQUESTED"), "waiting"),
        ] {
            let mut item = approved.clone();
            item[key] = value;
            classify(&mut item);
            assert_eq!(item["status"], status, "{key}");
        }
        data["headRefOid"] = json!("new");
        let updated = combine(normalize("org/repo", &data, true)?, &approved);
        assert!(updated["viewerReview"].is_null());
        assert_ne!(updated["status"], "ready");
        assert!(!triage::due(&updated, &json!({}), now()));
        assert!(triage::due(&updated, &json!({}), now() + 14400));
        Ok(())
    }

    #[test]
    fn my_plain_comment_preserves_the_verdict_without_hiding_other_activity() -> Result<()> {
        let mut data = pr();
        let first = json!({"id":"1","state":"COMMENTED","updatedAt":"before"});
        data["reviews"] = json!({"totalCount":1,"nodes":[first]});
        let mut old = normalize("org/repo", &data, true)?;
        old["verdict"] = json!("ready");
        old["reviewVersion"] = json!(2);
        old["verification"] = json!("Passed");
        old["reviewedAt"] = json!(123);
        data["reviews"] = json!({"totalCount":2,"nodes":[first,
            {"id":"2","state":"COMMENTED","viewerDidAuthor":true,"updatedAt":"after"}]});
        let refresh = |p: &Value| -> Result<Value> {
            let mut item = normalize("org/repo", p, true)?;
            item["workflowState"] = json!("SUCCESS");
            Ok(combine(item, &old))
        };
        let kept = refresh(&data)?;
        assert_eq!(kept["status"], "ready");
        assert_eq!(kept["reviewedAt"], 123);
        assert_ne!(kept["activity"], old["activity"]);
        let mut concurrent = data.clone();
        concurrent["comments"] = json!({"totalCount":1,"nodes":[{"id":"another"}]});
        assert!(refresh(&concurrent)?["verdict"].is_null());
        data["reviews"]["nodes"][1]["viewerDidAuthor"] = json!(false);
        assert!(refresh(&data)?["verdict"].is_null());
        Ok(())
    }

    #[test]
    fn ready_for_approval_still_requires_github_merge_permission() -> Result<()> {
        let mut data = pr();
        data["mergeStateStatus"] = json!("BLOCKED");
        data["reviewDecision"] = json!("REVIEW_REQUIRED");
        let mut old = normalize("org/repo", &data, true)?;
        assert_eq!(old["status"], "decision");
        old["reviewVersion"] = json!(2);
        old["verification"] = json!("Reproduced the failure on base and verified the fix on head.");
        old["verdict"] = json!("ready");
        old["agentSummary"] = json!("Tests cover the change.");
        let mut current = normalize("org/repo", &data, true)?;
        for state in ["UNKNOWN", "NONE", "ACTION_REQUIRED"] {
            current["workflowState"] = json!(state);
            let unconfirmed = combine(current.clone(), &old);
            assert_eq!(unconfirmed["status"], "decision");
            if state == "ACTION_REQUIRED" {
                assert_eq!(unconfirmed["summary"], "CI approval required");
            }
        }
        current["workflowState"] = json!("SUCCESS");
        let item = combine(current, &old);
        assert_eq!(item["status"], "ready");
        assert_eq!(item["summary"], old["agentSummary"]);
        assert_eq!(item["reviewDecision"], "REVIEW_REQUIRED");
        assert!(
            merge_args("merge", "merge", "123", "org/repo", "head", &Value::Null, &item).is_err()
        );
        for (state, status) in [
            (json!("PENDING"), "waiting"),
            (json!("FAILURE"), "decision"),
            (Value::Null, "decision"),
        ] {
            data["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["state"] = state;
            assert_eq!(combine(normalize("org/repo", &data, true)?, &old)["status"], status);
        }
        Ok(())
    }

    #[test]
    fn neither_legacy_verdicts_nor_missing_evidence_can_recommend_an_action() -> Result<()> {
        let mut current = normalize("org/repo", &pr(), true)?;
        current["workflowState"] = json!("SUCCESS");
        for verdict in ["ready", "feedback"] {
            for (version, verification) in [(1, "Old diff review"), (2, "   ")] {
                let mut item = current.clone();
                item["verdict"] = json!(verdict);
                item["reviewVersion"] = json!(version);
                item["verification"] = json!(verification);
                classify(&mut item);
                assert_eq!(item["status"], "decision");
            }
        }
        Ok(())
    }

    #[test]
    fn manual_placement_while_checks_run_cannot_enable_merge_or_hide_failures() -> Result<()> {
        let mut item = normalize("org/repo", &pr(), true)?;
        item["reviewVersion"] = json!(2);
        item["reviewedAt"] = json!(42);
        item["verification"] = json!("Focused tests passed");
        item["verdict"] = json!("ready");
        item["mergeState"] = json!("BLOCKED");
        item["reviewDecision"] = json!("REVIEW_REQUIRED");
        item["checkState"] = json!("PENDING");
        item["workflowState"] = json!("PENDING");
        item["reviewHistory"] = json!([{"source":"codex-chat","reviewedAt":42,"verdict":"ready",
            "headSha":item["headSha"],"baseSha":item["baseSha"],"activity":item["activity"],
            "complete":true,"reviewDecision":"REVIEW_REQUIRED"}]);
        classify(&mut item);
        assert_eq!(item["status"], "waiting");
        item["reviewHistory"][0]["readyWhilePending"] = json!(true);
        classify(&mut item);
        assert_eq!(item["status"], "ready");
        assert!(merge_args("merge", "squash", "1", "org/repo", "head", &json!({}), &item).is_err());
        for (key, changed) in [
            ("headSha", json!("different")),
            ("activity", json!("new")),
            ("baseSha", json!("other")),
            ("reviewComplete", json!(false)),
            ("workflowState", json!("FAILURE")),
            ("checkState", json!("FAILURE")),
            ("conflicts", json!(true)),
            ("queued", json!(true)),
        ] {
            let mut next = item.clone();
            next[key] = changed;
            classify(&mut next);
            assert_ne!(next["status"], "ready", "{key}");
        }
        Ok(())
    }

    #[test]
    fn imported_assessment_is_specific_to_the_reviewed_snapshot() -> Result<()> {
        let mut item = normalize("org/repo", &pr(), true)?;
        item["reviewVersion"] = json!(2);
        item["reviewedAt"] = json!(42);
        item["verification"] = json!("Recovery test passed");
        item["verdict"] = json!("ready");
        item["mergeState"] = json!("BEHIND");
        item["reviewDecision"] = json!("CHANGES_REQUESTED");
        item["checkState"] = json!("SUCCESS");
        item["workflowState"] = json!("SUCCESS");
        item["reviewHistory"] = json!([{"source":"codex-chat","reviewedAt":42,"verdict":"ready",
            "headSha":item["headSha"],"baseSha":item["baseSha"],"activity":item["activity"],
            "reviewDecision":"CHANGES_REQUESTED"}]);
        classify(&mut item);
        assert_eq!(item["status"], "ready");
        assert!(merge_args("merge", "squash", "1", "org/repo", "head", &json!({}), &item).is_err());
        for (key, changed) in [
            ("headSha", json!("different")),
            ("activity", json!("new")),
            ("baseSha", json!("other")),
            ("reviewedAt", json!(80)),
            ("workflowState", json!("PENDING")),
            ("checkState", json!("FAILURE")),
            ("conflicts", json!(true)),
            ("queued", json!(true)),
            ("reviewHistory", json!([])),
        ] {
            let mut next = item.clone();
            next[key] = changed;
            classify(&mut next);
            assert_ne!(next["status"], "ready", "{key}");
        }
        Ok(())
    }

    #[test]
    fn live_state_blocks_ready_and_preserves_review_findings() -> Result<()> {
        let mut data = pr();
        let mut old = combine(normalize("org/repo", &data, true)?, &Value::Null);
        assert_eq!(old["previouslyReviewed"], false);
        assert_eq!(old["checks"][1]["name"], "deploy");
        old["reviewVersion"] = json!(2);
        old["verification"] = json!("Reproduced the failure on base and verified the fix on head.");
        old["verdict"] = json!("ready");
        for (key, value, status) in [
            ("state", json!("MERGED"), "merged"),
            ("state", json!("CLOSED"), "waiting"),
            ("isDraft", json!(true), "waiting"),
            ("mergeStateStatus", json!("BLOCKED"), "decision"),
            ("mergeable", json!("CONFLICTING"), "decision"),
            ("reviewDecision", json!("CHANGES_REQUESTED"), "waiting"),
            ("autoMergeRequest", json!({}), "waiting"),
            ("mergeQueueEntry", json!({"position":1}), "waiting"),
        ] {
            let mut next = data.clone();
            next[key] = value;
            let item = combine(normalize("org/repo", &next, true)?, &old);
            assert_eq!(item["status"], status, "{key}");
        }
        data["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["state"] = json!("FAILURE");
        let failed = combine(normalize("org/repo", &data, true)?, &old);
        assert_eq!(failed["summary"], "Checks failed");
        old["verdict"] = json!("feedback");
        old["feedback"] = json!("Add a test");
        let feedback = combine(normalize("org/repo", &data, true)?, &old);
        assert_eq!(feedback["status"], "feedback");
        assert_eq!(feedback["feedback"], "Add a test");
        Ok(())
    }

    #[test]
    fn merging_requires_the_target_shown_when_clicked() {
        let item = json!({"baseRef":"release","canOverride":true,"mergeState":"CLEAN"});
        for action in ["merge", "queue", "override"] {
            let args = |input: &Value| {
                merge_args(action, "squash", "123", "org/repo", "head", input, &item).is_ok()
            };
            assert!(!args(&json!({"baseRef":"main"})));
            assert!(args(&json!({"baseRef":"release"})));
        }
    }

    #[test]
    fn only_explicit_override_bypasses_requirements_and_all_merges_pin_head() -> Result<()> {
        let input = json!({"deleteBranch":true,"title":"Handle queue"});
        let args = |action: &str, method: &str, item: &Value| {
            merge_args(action, method, "123", "org/repo", "head", &input, item)
        };
        let clean = json!({"mergeState":"CLEAN"});
        let blocked = json!({"mergeState":"BLOCKED","canOverride":true});
        let expected = ["pr", "merge", "123", "--repo", "org/repo", "--match-head-commit", "head"];
        for (action, method, item, flags) in [
            (
                "merge",
                "merge",
                &clean,
                vec!["--merge", "--delete-branch", "--subject", "Handle queue"],
            ),
            ("queue", "rebase", &blocked, vec!["--auto", "--rebase", "--delete-branch"]),
            (
                "override",
                "squash",
                &blocked,
                vec!["--admin", "--squash", "--delete-branch", "--subject", "Handle queue"],
            ),
            ("cancel", "merge", &json!({"queued":true}), vec!["--disable-auto"]),
        ] {
            assert_eq!(
                args(action, method, item)?,
                [expected.as_slice(), flags.as_slice()].concat()
            );
        }
        for check in ["ACTION_REQUIRED", "FAILURE", "PENDING"] {
            let item = json!({"mergeState":"CLEAN", "checkState":check, "canOverride":true});
            assert!(args("merge", "merge", &item).is_err());
            assert!(args("override", "merge", &item).is_ok());
        }
        assert!(args("override", "merge", &clean).is_err());
        assert!(args("merge", "merge", &blocked).is_err());
        assert!(args("override", "merge", &json!({"draft":true,"canOverride":true})).is_err());
        assert!(args("cancel", "squash", &clean).is_err());
        assert!(args("queue", "unknown", &clean).is_err());
        Ok(())
    }
}
