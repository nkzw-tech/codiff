//! Check runs alone omit GitHub Actions workflows awaiting approval. The Actions
//! API may report action_required before any jobs exist for a contributor's PR.
use super::conditional;
use crate::inbox::ci;
use anyhow::{Context, Result};
use futures_util::{StreamExt, stream};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};

pub(super) async fn verify(item: &mut Value) {
    if item["closed"] == true || item["merged"] == true || item["draft"] == true {
        return;
    }
    // The same paginated, exact-revision read used by `codiff inbox runs`.
    // A permission or network error blocks recommendations, not the rest of sync.
    let repo = item["repo"].as_str().unwrap_or_default();
    let sha = item["headSha"].as_str().unwrap_or_default();
    let Ok(runs) = ci::runs_for_head(repo, sha).await else {
        apply(item, None);
        return;
    };
    apply_runs(item, &runs);
}

fn apply_runs(item: &mut Value, runs: &[Value]) {
    item["canRetryChecks"] = json!(!retryable(item, runs).is_empty());
    let summaries = runs.iter().map(ci::summary).collect::<Vec<_>>();
    apply(item, Some(&summaries));
}

// Background sync still validates each exact head. A new run can be waiting
// for approval even when the PR's timestamp and check rollup haven't changed.
async fn revalidate(db: &Connection, repo: &str, head: &str) -> Result<Vec<Value>> {
    let path = ci::runs_path(repo, head)?;
    let cached = db
        .query_row(
            "SELECT etag, runs FROM workflow_validators WHERE repo=?1 AND head=?2",
            (repo, head),
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    let response =
        conditional::get(&path, cached.as_ref().map(|(tag, _)| format!("If-None-Match: {tag}")))
            .await?;
    if response.unchanged {
        let (_, runs) = cached.context("Missing workflow data")?;
        return Ok(serde_json::from_str(&runs)?);
    }
    let mut runs = ci::collect_pages(response.pages, "workflow_runs")?;
    runs.retain(|run| run["head_sha"] == head);
    if let Some(tag) = response.etag {
        for run in &mut runs {
            if let Some(fields) = run.as_object_mut() {
                fields.retain(|key, _| {
                    matches!(
                        key.as_str(),
                        "id" | "name"
                            | "status"
                            | "conclusion"
                            | "event"
                            | "html_url"
                            | "pull_requests"
                    )
                });
            }
            if let Some(prs) = run["pull_requests"].as_array_mut() {
                for pr in prs {
                    *pr = json!({"number":pr["number"]});
                }
            }
        }
        db.execute(
            "INSERT OR REPLACE INTO workflow_validators(repo,head,etag,runs) VALUES(?,?,?,?)",
            (repo, head, tag, serde_json::to_string(&runs)?),
        )?;
    } else if cached.is_some() {
        db.execute("DELETE FROM workflow_validators WHERE repo=? AND head=?", (repo, head))?;
    }
    Ok(runs)
}

pub(super) async fn refresh<'a>(
    db: &Connection,
    repo: &str,
    candidates: impl Iterator<Item = &'a mut Value>,
) -> Result<()> {
    let mut groups = std::collections::BTreeMap::<String, Vec<&mut Value>>::new();
    for item in candidates.filter(|item| item["draft"] != true) {
        groups
            .entry(item["headSha"].as_str().unwrap_or_default().to_owned())
            .or_default()
            .push(item);
    }
    let heads = groups.keys().collect::<Vec<_>>();
    db.execute(
        "DELETE FROM workflow_validators WHERE repo=?1
         AND head NOT IN (SELECT value FROM json_each(?2))",
        (repo, serde_json::to_string(&heads)?),
    )?;
    // Keep at most two reads in flight. Stop starting new requests for this
    // batch if GitHub reports throttling. Never promote a stale success.
    let limited = std::cell::Cell::new(false);
    stream::iter(groups)
        .for_each_concurrent(2, |(head, items)| {
            let limited = &limited;
            async move {
                let runs = if limited.get() {
                    None
                } else {
                    match revalidate(db, repo, &head).await {
                        Ok(runs) => Some(runs),
                        Err(error) => {
                            if error.is::<conditional::RateLimited>() {
                                limited.set(true);
                            }
                            None
                        }
                    }
                };
                for item in items {
                    match &runs {
                        Some(runs) => apply_runs(item, runs),
                        None => apply(item, None),
                    }
                }
            }
        })
        .await;
    Ok(())
}

// Only GitHub can supply a run ID. Never use a check's external link as a POST target.
// The Actions API can omit PR associations for forks.
pub(super) fn retryable(item: &Value, runs: &[Value]) -> std::collections::BTreeSet<u64> {
    runs.iter()
        .filter(|run| {
            if run["status"] != "completed"
                || !matches!(run["conclusion"].as_str(), Some("failure" | "timed_out"))
                || !matches!(
                    run["event"].as_str(),
                    Some("pull_request" | "pull_request_target" | "push")
                )
            {
                return false;
            }
            if let Some(prs) = run["pull_requests"].as_array().filter(|prs| !prs.is_empty()) {
                return prs.iter().any(|pr| pr["number"] == item["number"]);
            }
            // Pushes at the same commit can be unrelated. Require a matching PR check.
            run["event"] != "push"
                || run["html_url"].as_str().is_some_and(|url| {
                    item["checks"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|check| check["status"] == "failure" && matches_run(check, url))
                })
        })
        .filter_map(|run| run["id"].as_u64())
        .collect()
}

fn matches_run(check: &Value, url: &str) -> bool {
    check["url"].as_str().is_some_and(|job| {
        job == url || job.strip_prefix(url).is_some_and(|rest| rest.starts_with("/job/"))
    })
}

fn apply(item: &mut Value, runs: Option<&[Value]>) {
    let Some(runs) = runs else {
        item["workflowState"] = json!("UNKNOWN");
        return;
    };
    let mut approval = false;
    let mut failed = false;
    let mut pending = false;
    let mut passed = false;
    for run in runs {
        // A scheduled maintenance task at the same revision is not PR evidence.
        if !matches!(
            run["event"].as_str(),
            Some("pull_request" | "pull_request_target" | "push" | "merge_group")
        ) {
            continue;
        }
        let (status, suffix) = match run["conclusion"].as_str() {
            Some("action_required") => {
                approval = true;
                ("pending", "CI approval required")
            }
            _ if run["status"] != "completed" => {
                pending = true;
                ("pending", "Workflow pending")
            }
            Some("success") => {
                passed = true;
                continue;
            }
            Some("neutral" | "skipped") => continue,
            _ => {
                failed = true;
                ("failure", "Workflow failed")
            }
        };
        let url = run["url"].as_str();
        let checks = item["checks"].as_array_mut().expect("normalized checks");
        // Most runs are already represented by their individual jobs.
        if url.is_some_and(|url| {
            checks.iter().any(|row| row["status"] == status && matches_run(row, url))
        }) {
            continue;
        }
        let name = match run["name"].as_str() {
            Some(name) if !suffix.starts_with(name) => format!("{name} · {suffix}"),
            _ => suffix.to_owned(),
        };
        // Keep the overall status for truncated job lists at the end.
        checks.insert(0, json!({"name":name,"url":url,"status":status}));
        item["checkCount"] = json!(item["checkCount"].as_u64().unwrap_or_default() + 1);
    }
    let state = if approval {
        "ACTION_REQUIRED"
    } else if failed {
        "FAILURE"
    } else if pending {
        "PENDING"
    } else if passed {
        "SUCCESS"
    } else {
        "NONE"
    };
    item["workflowState"] = json!(state);
    if approval
        || failed
        || (pending && !matches!(item["checkState"].as_str(), Some("FAILURE" | "ERROR")))
    {
        item["checkState"] = json!(state);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rollup() -> Value {
        json!({"checkState":"SUCCESS","checks":[{"name":"Proof","status":"success"}],"checkCount":1})
    }

    #[test]
    fn workflow_checks_handle_void_1448_and_incomplete_workflows() {
        for (status, conclusion, workflow, check) in [
            ("completed", "action_required", "ACTION_REQUIRED", "pending"),
            ("completed", "failure", "FAILURE", "failure"),
            ("completed", "cancelled", "FAILURE", "failure"),
            ("in_progress", "", "PENDING", "pending"),
            ("queued", "", "PENDING", "pending"),
        ] {
            let mut item = rollup();
            apply(
                &mut item,
                Some(&[
                    json!({"event":"pull_request","status":"completed","conclusion":"success"}),
                    json!({"event":"pull_request","name":"CI","status":status,"conclusion":conclusion,
                    "url":"https://github.com/voidzero-dev/void/actions/runs/50796969457"}),
                ]),
            );
            assert_eq!(item["workflowState"], workflow);
            assert_eq!(item["checkState"], workflow);
            assert_eq!(item["checkCount"], 2);
            assert_eq!(item["checks"][0]["status"], check);
            if workflow == "ACTION_REQUIRED" {
                assert_eq!(item["checks"][0]["name"], "CI approval required");
            }
        }
    }

    #[test]
    fn only_an_applicable_success_can_verify_a_workflow() {
        let mut item = rollup();
        apply(&mut item, None);
        assert_eq!(item["workflowState"], "UNKNOWN");
        apply(&mut item, Some(&[]));
        assert_eq!(item["workflowState"], "NONE");
        apply(
            &mut item,
            Some(&[
                json!({"event":"schedule","status":"completed","conclusion":"success"}),
                json!({"event":"pull_request","status":"completed","conclusion":"skipped"}),
            ]),
        );
        assert_eq!(item["workflowState"], "NONE");
        item["checkState"] = json!("FAILURE");
        apply(
            &mut item,
            Some(&[json!({"event":"push","status":"completed","conclusion":"success"})]),
        );
        assert_eq!(item["workflowState"], "SUCCESS");
        assert_eq!(item["checkState"], "FAILURE");
    }
}
