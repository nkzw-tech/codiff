//! Local-first Inbox. Both UIs go through this store and the same actions.
mod ci;
mod evidence;
mod store;
mod worker;
pub use store::*;

use anyhow::{Context, Result, ensure};
use clap::Parser;
use rusqlite::Connection;
use serde_json::{Value, json};
use std::ffi::OsString;
use std::io::Read;

/// Query the local Inbox without launching a UI. Use codiff -i for the interactive Inbox.
#[derive(Parser)]
#[command(
    bin_name = "codiff inbox",
    after_help = "Examples:
  codiff inbox list --repo owner/repo --status ready --json
  codiff inbox show 'owner/repo#42' --json
  codiff inbox notifications --fields id,version,repo,title,state,summary
  codiff inbox notification-sync --json
  codiff inbox list --repo owner/repo --state open --since 6h --fields number,author,title,headSha --json
  codiff inbox context 'owner/repo#42' --json   (description, files, patches and merge details)
  codiff inbox threads 'owner/repo#42' --json   (unresolved review threads)
  codiff inbox issue 'owner/repo#7' --json      (issue and conversation)
  codiff inbox runs owner/repo --branch main --json
  codiff inbox runs owner/repo --commit SHA --json
  codiff inbox run owner/repo --run-id 123 --json
  codiff inbox failures owner/repo --run-id 123 --job-id 456 --json
  codiff inbox subscribe owner/repo --path .
  codiff inbox set-checkout owner/repo --path .
  codiff inbox review-threads owner/repo --query Review --json
  codiff inbox set-review-thread owner/repo --thread-id <id>   (use new to reset)
  codiff inbox snooze 'owner/repo#42' --next-push
  codiff inbox snooze 'owner/repo#42' --next-comment author
  codiff inbox remove 'owner/repo#42'
  codiff inbox restore 'owner/repo#42'
  codiff inbox sync
  codiff inbox settings --input - --json  < settings.json

List defaults to actionable PRs. --state open includes all cached open PRs.
--json returns {items,subscriptions,settings,jobs}. --fields returns just the PR array.
Fields: number,title,url,author,createdAt,committedAt,updatedAt,reviewedAt,observedAt (Unix seconds),headSha,
baseSha,baseRef,draft,closed,merged,additions,deletions,reviewDecision,viewerReview,mergeState,
queued,autoMerge,inQueue,checkState,workflowState,checks (name,status,url),status,summary,
verdict,agentSummary,reviewExplanation,verification,reviewComplete,reviewHistory,threadId.
Project checkSummary for compact CI counts. Use committedAtIso, updatedAtIso, reviewedAtIso,
createdAtIso or observedAtIso for UTC.

Local: list, notifications, status, show, subscribe, unsubscribe, set-checkout, snooze, remove, restore, settings
Live reads: checks (current PR and CI), context, threads, issue, runs, run, failures
Notifications: notification-sync, notification-thread, notification-action, notification-preview, notification-apply
Background: start, stop, daemon, connect, disconnect, sync, repositories
In-chat reviews (local only, no agent launch):
  codiff inbox verify 'owner/repo#42' --head-sha SHA --json -- pnpm test
  codiff inbox record-review 'owner/repo#42' --head-sha SHA --input - --json
  codiff inbox begin-review 'owner/repo#42' --head-sha SHA --json  (claim queued work in this chat)
Background reviews: triage, queue-reviews, drain-reviews
  codiff inbox review-in-thread owner/repo --thread-id UUID  (send blocked reviews to the connected Codex chat)
PR actions: open, checks, discuss, review (publishes to GitHub), merge
  codiff inbox retry-failed 'owner/repo#42' --head-sha SHA  (failed GitHub Actions jobs and dependents)"
)]
struct Args {
    #[arg(default_value = "list")]
    command: String,
    /// owner/repo for subscriptions or owner/repo#number for PRs.
    target: Option<String>,
    /// Machine-readable output. Errors go to stderr with a nonzero exit code.
    #[arg(long)]
    json: bool,
    /// Read a JSON object from stdin.
    #[arg(long,value_parser=["-"])]
    input: Option<String>,
    /// Include waiting, merged, snoozed and removed items.
    #[arg(long)]
    all: bool,
    #[arg(long)]
    repo: Option<String>,
    #[arg(long)]
    status: Option<String>,
    #[arg(long)]
    author: Option<String>,
    /// GitHub state, independent of Inbox visibility (includes snoozed and removed).
    #[arg(long,value_parser=["open","closed","merged","all"])]
    state: Option<String>,
    /// Updated at or after a UTC timestamp, Unix seconds, or duration ago (6h, 30m, 1d).
    #[arg(long)]
    since: Option<String>,
    /// Inclusive upper bound on updatedAt.
    #[arg(long)]
    until: Option<String>,
    /// Inclusive creation time bounds, using the same format as --since.
    #[arg(long)]
    created_since: Option<String>,
    #[arg(long)]
    created_until: Option<String>,
    #[arg(long)]
    exclude_author: Option<String>,
    #[arg(long)]
    no_drafts: bool,
    #[arg(long)]
    query: Option<String>,
    /// Comma-separated output keys. For list, return only the projected PR array.
    #[arg(long)]
    fields: Option<String>,
    #[arg(long)]
    branch: Option<String>,
    #[arg(long)]
    commit: Option<String>,
    #[arg(long)]
    run_id: Option<u64>,
    #[arg(long)]
    job_id: Option<u64>,
    #[arg(long)]
    attempt: Option<u64>,
    /// Include the preceding attempt and failed job names for a workflow run.
    #[arg(long, conflicts_with = "attempt")]
    compare: bool,
    #[arg(long)]
    path: Option<String>,
    #[arg(long)]
    minutes: Option<i64>,
    #[arg(long, conflicts_with = "minutes")]
    next_push: bool,
    /// Wake on a new comment from the PR author or anyone.
    #[arg(long, value_parser = ["author", "any"], conflicts_with_all = ["minutes", "next_push"])]
    next_comment: Option<String>,
    #[arg(long)]
    action: Option<String>,
    #[arg(long)]
    head_sha: Option<String>,
    /// Existing Codex conversation or 'new' to start one on the next review.
    #[arg(long)]
    thread_id: Option<String>,
    #[arg(long)]
    batch: Option<String>,
    #[arg(long)]
    body: Option<String>,
    #[arg(long)]
    method: Option<String>,
    #[arg(long)]
    clone: bool,
    /// Explicit local test command and arguments for verify, after --.
    #[arg(last = true)]
    test_command: Vec<String>,
}

impl Args {
    fn payload(&self) -> Result<Value> {
        let mut data = if self.input.is_some() {
            serde_json::from_reader(std::io::stdin().lock().take(8 * 1024 * 1024))
                .context("Expected a JSON object on stdin")?
        } else {
            json!({})
        };
        ensure!(data.is_object(), "Expected a JSON object on stdin");
        if let Some(target) = &self.target {
            let key = match self.command.as_str() {
                "subscribe" | "unsubscribe" | "set-checkout" | "review-threads"
                | "set-review-thread" | "runs" | "run" | "failures" | "review-in-thread" => "repo",
                "notification-thread"
                | "notification-action"
                | "context"
                | "threads"
                | "issue"
                | "show"
                | "snooze"
                | "remove"
                | "restore"
                | "open"
                | "checks"
                | "retry-failed"
                | "discuss"
                | "triage"
                | "review"
                | "merge"
                | "verify"
                | "record-review"
                | "begin-review" => "id",
                _ => anyhow::bail!("Unexpected argument {target}"),
            };
            data[key] = json!(target);
        }
        for (key, value) in [
            ("state", &self.state),
            ("since", &self.since),
            ("updatedUntil", &self.until),
            ("createdSince", &self.created_since),
            ("createdUntil", &self.created_until),
            ("excludeAuthor", &self.exclude_author),
            ("fields", &self.fields),
            ("branch", &self.branch),
            ("commit", &self.commit),
            ("repo", &self.repo),
            ("status", &self.status),
            ("author", &self.author),
            ("query", &self.query),
            ("path", &self.path),
            ("action", &self.action),
            ("nextComment", &self.next_comment),
            ("headSha", &self.head_sha),
            ("threadId", &self.thread_id),
            ("batch", &self.batch),
            ("body", &self.body),
            ("method", &self.method),
        ] {
            if let Some(value) = value {
                data[key] = json!(value);
            }
        }
        for (key, value) in [
            ("compare", self.compare),
            ("noDrafts", self.no_drafts),
            ("all", self.all),
            ("nextPush", self.next_push),
            ("clone", self.clone),
        ] {
            if value {
                data[key] = json!(true);
            }
        }
        for (key, value) in
            [("runId", self.run_id), ("jobId", self.job_id), ("attempt", self.attempt)]
        {
            if let Some(n) = value {
                data[key] = json!(n);
            }
        }
        if let Some(minutes) = self.minutes {
            data["minutes"] = json!(minutes);
        }
        Ok(data)
    }
}

// Computed fields are only constructed on demand. Keep the existing JSON
// contract and avoid storing derived rollups alongside the original checks.
fn add_projection_fields(item: &mut Value, keys: &[&str]) {
    // Older PR snapshots lack commit dates and unreviewed PRs lack review dates.
    // Explicit projections still need a stable shape when every row lacks a date.
    if item["headSha"].is_string() {
        for field in ["committedAt", "reviewedAt"] {
            if keys.contains(&field) && item.get(field).is_none() {
                item[field] = Value::Null;
            }
        }
    }
    if keys.contains(&"checkSummary") {
        let rows = item["checks"].as_array().map(Vec::as_slice).unwrap_or_default();
        // The worker appends one synthetic overall status for the hidden tail.
        let legacy_tail = if item["checkCount"].is_null() && rows.len() == 101 {
            rows.last()
                .and_then(|r| r["name"].as_str())
                .and_then(|name| name.strip_suffix(" additional checks (overall status)"))
                .and_then(|n| n.parse::<u64>().ok())
        } else {
            None
        };
        let incomplete = item["checksTruncated"] == true || legacy_tail.is_some();
        let visible = if incomplete { &rows[..rows.len().saturating_sub(1)] } else { rows };
        let count = |state: &str| visible.iter().filter(|c| c["status"] == state).count();
        let total = item["checkCount"].as_u64().unwrap_or_else(|| {
            (visible.len() as u64).saturating_add(legacy_tail.unwrap_or_default())
        });
        item["checkSummary"] = json!({"total":total,
          "failed":count("failure"),"pending":count("pending"),"state":item["checkState"],
          "incomplete":incomplete});
    }
    for (source, output) in [
        ("updatedAt", "updatedAtIso"),
        ("createdAt", "createdAtIso"),
        ("committedAt", "committedAtIso"),
        ("reviewedAt", "reviewedAtIso"),
        ("observedAt", "observedAtIso"),
    ] {
        if keys.contains(&output) {
            item[output] = json!(
                item[source]
                    .as_i64()
                    .and_then(|t| time::OffsetDateTime::from_unix_timestamp(t).ok())
                    .and_then(|t| t.format(&time::format_description::well_known::Rfc3339).ok())
            );
        }
    }
}

pub fn command(args: impl Iterator<Item = OsString>) -> Result<()> {
    let args = Args::parse_from(args);
    ensure!(
        args.command == "verify" || args.test_command.is_empty(),
        "Only verify takes a test command"
    );
    ensure!(
        args.command != "verify" || args.input.is_none(),
        "Pass the test command after --, never through JSON"
    );
    let input = args.payload()?;
    ensure!(
        args.command == "runs" || (input.get("branch").is_none() && input.get("commit").is_none()),
        "--branch and --commit require codiff inbox runs"
    );
    ensure!(
        matches!(args.command.as_str(), "run" | "failures")
            || (input.get("runId").is_none() && input.get("attempt").is_none()),
        "--run-id and --attempt require codiff inbox run or failures"
    );
    ensure!(
        args.command == "failures" || input.get("jobId").is_none(),
        "--job-id requires codiff inbox failures"
    );
    ensure!(
        input["compare"] != true || (args.command == "run" && input.get("attempt").is_none()),
        "--compare applies to the latest Actions run only"
    );
    ensure!(
        args.command == "list"
            || [
                "state",
                "since",
                "updatedUntil",
                "createdSince",
                "createdUntil",
                "noDrafts",
                "excludeAuthor"
            ]
            .iter()
            .all(|k| input.get(k).is_none()),
        "List filters require codiff inbox list"
    );
    let fields = input["fields"].as_str().map(str::to_owned);
    if let Some(list) = &fields {
        ensure!(
            matches!(
                args.command.as_str(),
                "list"
                    | "notifications"
                    | "show"
                    | "checks"
                    | "context"
                    | "threads"
                    | "issue"
                    | "run"
                    | "runs"
                    | "failures"
            ),
            "--fields only applies to read commands"
        );
        ensure!(list.split(',').all(|k| !k.trim().is_empty()), "Expected comma-separated fields");
    }
    let db = open()?;
    let mut output =
        tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(async {
            if args.command == "verify" {
                worker::verify(&db, &input, &args.test_command).await
            } else {
                execute(&db, &args.command, input).await
            }
        })?;
    if let Some(fields) = &fields {
        let keys: Vec<_> = fields.split(',').map(str::trim).collect();
        let mut found = std::collections::HashSet::new();
        let mut project = |value: &mut Value| {
            if matches!(args.command.as_str(), "list" | "show" | "checks") {
                add_projection_fields(value, &keys);
            }
            if let Some(obj) = value.as_object_mut() {
                obj.retain(|k, _| keys.contains(&k.as_str()));
                found.extend(obj.keys().cloned());
            }
        };
        if matches!(args.command.as_str(), "list" | "notifications") {
            if args.command == "list" {
                output = output["items"].take();
            }
            if let Some(items) = output.as_array_mut() {
                items.iter_mut().for_each(&mut project);
            }
        } else {
            project(&mut output);
        }
        if !output.as_array().is_some_and(Vec::is_empty) {
            let missing = keys.into_iter().filter(|k| !found.contains(*k)).collect::<Vec<_>>();
            ensure!(
                missing.is_empty(),
                "Unavailable fields: {}. Use --json without --fields to inspect keys.",
                missing.join(", ")
            );
        }
    }
    if args.json || fields.is_some() {
        println!("{output}");
    } else if args.command == "list" {
        for item in output["items"].as_array().into_iter().flatten() {
            let col =
                |key: &str| crate::tui::text::sanitize(item[key].as_str().unwrap_or_default());
            println!("{}  {}  {}  @{}", col("id"), col("status"), col("title"), col("author"));
        }
    } else {
        println!("{}", serde_json::to_string_pretty(&output)?);
    }
    Ok(())
}

pub fn visible(item: &Value) -> bool {
    item["removed"] != true && item["snoozedUntil"].as_i64().is_none_or(|t| t <= now())
}

pub const INITIAL_REVIEWS: [(&str, &str); 3] =
    [("new", "New activity only"), ("24h", "Last 24 hours"), ("all", "All open PRs")];

pub async fn execute(db: &Connection, verb: &str, input: Value) -> Result<Value> {
    if matches!(verb, "start" | "settings") && !input["initialReview"].is_null() {
        ensure!(
            INITIAL_REVIEWS.iter().any(|(mode, _)| input["initialReview"] == *mode),
            "Invalid Inbox setting: initialReview"
        );
    }
    let id = || input["id"].as_str().context("Expected owner/repo#number");
    let repo = || input["repo"].as_str().context("Expected owner/repo");
    match verb {
        "list" => return filtered_snapshot(db, &input),
        "context" | "threads" | "issue" => return evidence::execute(verb, &input).await,
        "runs" | "run" | "failures" => return ci::execute(verb, &input).await,
        "show" => {
            let mut item = show(db, id()?)?;
            worker::notifications::project(
                std::slice::from_mut(&mut item),
                &mut worker::notifications::list(db, &settings(db)?, true)?,
            );
            return Ok(item);
        }
        "status" => {}
        "subscribe" if input["threadId"].is_null() => {
            subscribe(db, repo()?, input["path"].as_str())?
        }
        "unsubscribe" => unsubscribe(db, repo()?)?,
        "snooze" => {
            let time = now();
            let comment = input["nextComment"].as_str();
            let until = if let Some(audience) = comment {
                ensure!(
                    matches!(audience, "author" | "any")
                        && input["nextPush"] != true
                        && input["minutes"].is_null()
                        && input["until"].is_null(),
                    "Choose one snooze option"
                );
                NEXT_COMMENT
            } else if input["nextPush"] == true {
                NEXT_PUSH
            } else {
                let until = if let Some(until) = input["until"].as_i64() {
                    until
                } else {
                    let minutes = input["minutes"]
                        .as_i64()
                        .context("Expected --minutes, --next-push or --next-comment")?;
                    time.saturating_add(minutes.saturating_mul(60))
                };
                ensure!(
                    until > time && until < NEXT_COMMENT,
                    "Choose a future time to snooze until"
                );
                until
            };
            disposition(db, id()?, false, Some(until), comment)?;
        }
        "remove" | "restore" => disposition(db, id()?, verb == "remove", None, None)?,
        "settings" => {
            let updates = input.as_object().context("Expected an Inbox settings object")?;
            if updates.is_empty() {
                return settings(db);
            }
            for (key, value) in updates {
                let valid = match key.as_str() {
                    "notificationScope" => {
                        matches!(value.as_str(), Some("all" | "participating" | "mentions"))
                    }
                    "notificationOwners" => value.as_array().is_some_and(|owners| {
                        owners.iter().all(|v| {
                            v.as_str().is_some_and(|name| {
                                !name.is_empty()
                                    && name.len() <= 100
                                    && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                            })
                        })
                    }),
                    "notificationAlways" => value.as_array().is_some_and(|kinds| {
                        kinds.iter().all(|v| {
                            matches!(v.as_str(), Some("security" | "mention" | "review_requested"))
                        })
                    }),
                    "notificationAgent" => {
                        matches!(value.as_str(), Some("light" | "codex" | "rules"))
                    }
                    "notificationPrompt" => value.as_str().is_some_and(|v| v.len() <= 32000),
                    "notificationRead"
                    | "notificationDone"
                    | "notificationDesktop"
                    | "notificationSecurity"
                    | "hideCollapsedCounts"
                    | "enabled"
                    | "paused"
                    | "runAtLogin"
                    | "prepareFeedback"
                    | "reviewNewRevisions"
                    | "notifications" => value.is_boolean(),
                    "agent" => {
                        crate::agent::Agent::PREFERRED.iter().any(|agent| value == agent.name())
                    }
                    "automation" => {
                        matches!(value.as_str(), Some("monitor" | "review" | "automate"))
                    }
                    "reviewDelayMinutes" => {
                        matches!(value.as_u64(), Some(0 | 15 | 30 | 60 | 120 | 240 | 480))
                    }
                    "initialReview" => true, // Validated alongside start above.
                    "relayUrl" => value.is_string(),
                    _ => anyhow::bail!("Unknown or read-only Inbox setting: {key}"),
                };
                ensure!(valid || value.is_null(), "Invalid Inbox setting: {key}");
            }
            let mut patch = input;
            if patch.get("notificationScope").is_some_and(Value::is_null) {
                patch["notificationAccount"] = Value::Null;
            }
            let tx = db.unchecked_transaction()?;
            let before = settings(&tx)?;
            save_settings(&tx, &patch)?;
            let after = settings(&tx)?;
            if let Some(account) = before["notificationAccount"].as_str()
                && !worker::notifications::same_view(&before, &after)
            {
                // A widened view may include headers whose details we deliberately skipped.
                // Fetch the active feed on the next poll even if its ETag hasn't changed.
                tx.execute("DELETE FROM notification_reconciled WHERE account=?", [account])?;
                tx.execute("DELETE FROM notification_validators WHERE account=?", [account])?;
            }
            tx.commit()?;
        }
        _ => return worker::run(db, verb, input).await,
    }
    snapshot(db)
}
