//! Live GitHub Actions reads. Inbox jobs track local agents, never Actions jobs.
//! Resolve a branch to a commit before listing workflows so another push cannot
//! mix runs from two different revisions in a single response.
use super::{validate_repo, worker::gh};
use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use serde_json::{Value, json};
use std::sync::LazyLock;

async fn api(path: &str) -> Result<Value> {
    Ok(serde_json::from_str(&gh(&["api", path]).await?)?)
}

async fn pages(path: &str, field: &str) -> Result<Vec<Value>> {
    let response = gh(&["api", path, "--paginate", "--slurp"]).await?;
    collect_pages(serde_json::from_str(&response)?, field)
}

pub(super) fn collect_pages(pages: Vec<Value>, field: &str) -> Result<Vec<Value>> {
    let total =
        pages.first().and_then(|v| v["total_count"].as_u64()).context("Missing Actions count")?;
    let mut items = Vec::new();
    for mut page in pages {
        let Value::Array(mut rows) = page[field].take() else { bail!("Missing {field}") };
        items.append(&mut rows);
    }
    ensure!(items.len() as u64 == total, "Incomplete Actions results. Refresh and retry.");
    Ok(items)
}

pub(super) fn summary(run: &Value) -> Value {
    json!({
        "id":run["id"],"name":run["name"],"event":run["event"],"attempt":run["run_attempt"],
        "status":run["status"],"conclusion":run["conclusion"],"url":run["html_url"]
    })
}

async fn runs(repo: &str, input: &Value) -> Result<Value> {
    let branch = input["branch"].as_str();
    let sha = match (branch, input["commit"].as_str()) {
        (None, Some(sha)) => sha.to_ascii_lowercase(),
        (Some(name), None) => {
            ensure!(
                !name.split('/').any(|p| matches!(p, "" | "." | "..")),
                "Expected a branch name"
            );
            let mut path = format!("repos/{repo}/git/ref/heads/");
            for b in name.bytes() {
                if b.is_ascii_alphanumeric() || b"-_./".contains(&b) {
                    path.push(char::from(b));
                } else {
                    path.push_str(&format!("%{b:02X}"));
                }
            }
            api(&path).await?["object"]["sha"].as_str().context("Missing branch SHA")?.to_owned()
        }
        _ => bail!("Specify either --branch NAME or --commit SHA"),
    };
    let runs: Vec<_> = runs_for_head(repo, &sha)
        .await?
        .iter()
        .filter(|run| branch.is_none_or(|name| run["head_branch"] == name))
        .map(summary)
        .collect();
    Ok(json!({"repo":repo,"branch":branch,"headSha":sha,"runs":runs}))
}

pub(super) fn runs_path(repo: &str, sha: &str) -> Result<String> {
    validate_repo(repo)?;
    ensure!(
        sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit()),
        "Expected a full commit SHA"
    );
    Ok(format!("repos/{repo}/actions/runs?head_sha={sha}&per_page=100"))
}

pub(super) async fn runs_for_head(repo: &str, sha: &str) -> Result<Vec<Value>> {
    let path = runs_path(repo, sha)?;
    let mut runs = pages(&path, "workflow_runs").await?;
    runs.retain(|run| run["head_sha"] == sha);
    Ok(runs)
}

fn failed(value: &Value) -> bool {
    matches!(
        value["conclusion"].as_str(),
        Some("failure" | "timed_out" | "action_required" | "startup_failure")
    )
}

fn job_detail(job: &Value) -> Value {
    let mut row = json!({"id":job["id"],"name":job["name"],"status":job["status"],"conclusion":job["conclusion"]});
    if job["conclusion"] != "success" && job["conclusion"] != "skipped" {
        row["url"] = job["html_url"].clone();
        row["completedAt"] = job["completed_at"].clone();
        if let Some(steps) = job["steps"].as_array() {
            let failures: Vec<_> = steps.iter().filter(|s| failed(s)).map(|s| {
                json!({"number":s["number"],"name":s["name"],"completedAt":s["completed_at"]})
            }).collect();
            if !failures.is_empty() {
                row["failedSteps"] = Value::Array(failures);
            }
            if let Some(step) = steps.iter().find(|s| s["status"] == "in_progress") {
                row["currentStep"] = step["name"].clone();
            }
        }
    }
    row
}

// Keep diagnostics and a few lines of context instead of passing an entire
// runner log (which often includes setup output and environment dumps) to an agent.
fn excerpt(log: &str) -> String {
    static ANSI: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]").unwrap());
    static ERROR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:##\[error\]|(?:[a-z]*error|panic(?:ked)?|fail|fatal)\b[: \[]|× |thread .+ panicked|[^ ]+\(\d+,\d+\): error |[^ ]+:\d+.*: error:)")
            .unwrap()
    });
    let mut hit = false;
    let mut lines = std::collections::VecDeque::new();
    for line in log.lines() {
        let line = line.trim_start_matches('\u{feff}');
        let line = match line.split_once(' ') {
            Some((stamp, text))
                if stamp.ends_with('Z') && stamp.as_bytes().get(10) == Some(&b'T') =>
            {
                text
            }
            _ => line,
        };
        let clean = ANSI.replace_all(line, "");
        let line = clean.trim();
        if line.is_empty() || line.starts_with("##[warning]") || line.starts_with("✓") {
            continue;
        }
        if !hit && ERROR.is_match(line) && !line.contains("Process completed with exit code") {
            hit = true;
            while lines.len() > 2 {
                lines.pop_front();
            }
        }
        lines.push_back(line.chars().filter(|c| !c.is_control()).take(480).collect::<String>());
        if lines.len() == 14 {
            if hit {
                break;
            }
            lines.pop_front();
        }
    }
    lines.make_contiguous().join("\n").chars().take(2600).collect()
}

async fn failure(repo: &str, mut job: Value) -> Value {
    let path = format!("repos/{repo}/actions/jobs/{}/logs", job["id"]);
    let mut log = gh(&["api", &path, "--allow-escape-sequences"]).await;
    // Older gh versions do not require or recognize this flag.
    if log.as_ref().is_err_and(|e| e.to_string().contains("unknown flag: --allow-escape-sequences"))
    {
        log = gh(&["api", &path]).await;
    }
    job["jobId"] = job["id"].clone();
    if let Some(step) = job["failedSteps"][0]["number"].as_u64()
        && let Some(url) = job["url"].as_str()
    {
        job["logUrl"] = json!(format!("{url}#step:{step}:1"));
    }
    match log {
        Ok(log) => job["excerpt"] = json!(excerpt(&log)),
        Err(err) => job["logError"] = json!(err.to_string()),
    }
    job
}

fn number(input: &Value, name: &str, flag: &str) -> Result<Option<u64>> {
    input
        .get(name)
        .map(|value| {
            value
                .as_u64()
                .filter(|v| *v > 0)
                .with_context(|| format!("Expected a positive --{flag}"))
        })
        .transpose()
}

fn run_path(repo: &str, run_id: u64, attempt: Option<u64>) -> String {
    let mut path = format!("repos/{repo}/actions/runs/{run_id}");
    if let Some(n) = attempt {
        path.push_str(&format!("/attempts/{n}"));
    }
    path
}

async fn metadata(path: &str, run_id: u64, attempt: Option<u64>) -> Result<Value> {
    let run = api(path).await?;
    let revision = run["run_attempt"].as_u64().context("Missing attempt")?;
    ensure!(
        run["id"] == run_id
            && revision > 0
            && run["head_sha"].is_string()
            && attempt.is_none_or(|n| revision == n),
        "Wrong run or attempt"
    );
    Ok(run)
}

async fn jobs(path: &str) -> Result<Vec<Value>> {
    pages(&format!("{path}/jobs?per_page=100"), "jobs").await
}

fn details(run: &Value, jobs: Vec<Value>) -> Result<Vec<Value>> {
    let revision = run["run_attempt"].as_u64().context("Missing attempt")?;
    ensure!(
        jobs.is_empty() || jobs.iter().any(|job| job["run_attempt"] == revision),
        "No jobs belong to this attempt yet. Refresh and retry."
    );
    let mut rows = Vec::new();
    for job in jobs {
        let n = job["run_attempt"].as_u64().context("Missing job attempt")?;
        ensure!(
            job["run_id"] == run["id"] && job["head_sha"] == run["head_sha"] && n <= revision,
            "Run changed while reading jobs. Refresh and retry."
        );
        let mut row = job_detail(&job);
        if n != revision {
            // A partial rerun can carry forward jobs from a previous attempt.
            row["attempt"] = json!(n);
        }
        rows.push(row);
    }
    Ok(rows)
}

fn failed_names(jobs: &[Value]) -> Value {
    let mut names: Vec<_> =
        jobs.iter().filter(|job| failed(job)).filter_map(|job| job["name"].as_str()).collect();
    names.sort_unstable();
    json!(names)
}

pub(super) async fn execute(verb: &str, input: &Value) -> Result<Value> {
    let repo = input["repo"].as_str().context("Expected owner/repo")?;
    validate_repo(repo)?;
    let compare = input["compare"] == true;
    ensure!(!compare || verb == "run", "Use --compare with run");
    if verb == "runs" {
        return runs(repo, input).await;
    }
    let run_id = number(input, "runId", "run-id")?.context("Specify --run-id ID")?;
    let attempt = number(input, "attempt", "attempt")?;
    let job_id = number(input, "jobId", "job-id")?;
    ensure!(job_id.is_none() || verb == "failures", "Use failures with --job-id");
    let path = run_path(repo, run_id, attempt);
    // Read the current jobs concurrently with the metadata. As soon as GitHub
    // identifies the attempt, fetch its predecessor without another agent turn.
    let read = async {
        let run = metadata(&path, run_id, attempt).await?;
        let mut result = summary(&run);
        result["repo"] = json!(repo);
        result["headSha"] = run["head_sha"].clone();
        if compare {
            let n = run["run_attempt"].as_u64().context("Missing attempt")?;
            result["previous"] = if n > 1 {
                let prior = run_path(repo, run_id, Some(n - 1));
                let (old, rows) =
                    tokio::try_join!(metadata(&prior, run_id, Some(n - 1)), jobs(&prior))?;
                ensure!(old["head_sha"] == run["head_sha"], "Run head changed between attempts");
                json!({
                   "headSha":old["head_sha"], "attempt":old["run_attempt"],
                   "status":old["status"], "conclusion":old["conclusion"],
                   "failedJobs":failed_names(&details(&old, rows)?)
                })
            } else {
                Value::Null
            };
        }
        Ok::<_, anyhow::Error>((run, result))
    };
    let ((run, mut result), current) = tokio::try_join!(read, jobs(&path))?;
    let mut rows = details(&run, current)?;
    if compare {
        result["failedJobs"] = failed_names(&rows);
    }
    if verb == "run" {
        if let Some((first, job)) = rows
            .iter()
            .filter_map(|job| {
                let first = job["failedSteps"].as_array()?.first()?;
                Some((first["completedAt"].as_str()?, job))
            })
            .min_by_key(|(time, _)| *time)
        {
            result["firstFailure"] = json!({"jobId":job["id"], "name":job["name"],
                "step":job["failedSteps"][0]["name"], "completedAt":first, "url":job["url"]});
        }
        let mut pending: Vec<_> = rows
            .iter()
            .filter(|j| j["status"] != "completed")
            .filter_map(|j| j["id"].as_u64())
            .collect();
        pending.sort_unstable();
        result["pendingJobIds"] = json!(pending);
        result["jobs"] = Value::Array(rows);
    } else {
        rows.retain(|job| failed(job) && job_id.is_none_or(|id| job["id"] == id));
        ensure!(job_id.is_none() || !rows.is_empty(), "No such failed job on this run attempt");
        rows.sort_by(|a, b| a["completedAt"].as_str().cmp(&b["completedAt"].as_str()));
        let omitted: Vec<_> = rows.iter().skip(3).map(|j| j["id"].clone()).collect();
        if !omitted.is_empty() {
            result["omittedJobIds"] = Value::Array(omitted);
        }
        let mut logs = Vec::new();
        for job in rows.into_iter().take(3) {
            let repo = repo.to_owned();
            logs.push(tokio::spawn(async move { failure(&repo, job).await }));
        }
        let mut failures = Vec::new();
        for log in logs {
            failures.push(log.await?);
        }
        result["failures"] = Value::Array(failures);
    }
    Ok(result)
}
