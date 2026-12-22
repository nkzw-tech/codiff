//! Check runs alone omit GitHub Actions workflows awaiting approval. The Actions
//! API may report action_required before any jobs exist for a contributor's PR.
use crate::inbox::ci;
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
    item["canRetryChecks"] = json!(!retryable(item, &runs).is_empty());
    let summaries = runs.iter().map(ci::summary).collect::<Vec<_>>();
    apply(item, Some(&summaries));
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
