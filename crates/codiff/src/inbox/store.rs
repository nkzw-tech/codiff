//! The worker owns item contents. Clients own subscriptions, preferences and
//! disposition. Keep them separate so a late background refresh cannot undo a
//! user's action. No transaction spans an agent invocation or a network call.
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

// Any wall-clock snooze uses an earlier integral epoch timestamp.
pub const NEXT_PUSH: i64 = 253402300799;
pub const NEXT_COMMENT: i64 = NEXT_PUSH - 1;
pub(super) const REVIEW_TIMEOUT: i64 = 1800;

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64
}

pub fn open() -> Result<Connection> {
    let dir = crate::config::home().context("Missing Codiff configuration directory")?;
    std::fs::create_dir_all(&dir)?;
    let path = dir.join("inbox.sqlite3");
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new().append(true).create(true).mode(0o600).open(&path)?;
    }
    init(Connection::open(path)?)
}

pub(super) fn init(db: Connection) -> Result<Connection> {
    db.busy_timeout(Duration::from_secs(2))?;
    db.execute_batch(include_str!("../../../../config/review-state/inbox.sql"))?;
    // Early notifications builds persisted Last-Modified alone. CREATE TABLE
    // IF NOT EXISTS cannot upgrade them. Recheck under a write lock because
    // the daemon, desktop and CLI can all open the same database on startup.
    fn needs_etag(db: &Connection) -> Result<bool> {
        Ok(db.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM pragma_table_info('notification_validators') WHERE name='etag')",
            [], |r| r.get(0),
        )?)
    }
    if needs_etag(&db)? {
        let tx =
            rusqlite::Transaction::new_unchecked(&db, rusqlite::TransactionBehavior::Immediate)?;
        if needs_etag(&tx)? {
            tx.execute("ALTER TABLE notification_validators ADD COLUMN etag TEXT", [])?;
        }
        tx.commit()?;
    }
    Ok(db)
}

pub fn validate_repo(repo: &str) -> Result<()> {
    let valid = repo.split_once('/').is_some_and(|(owner, name)| {
        !owner.is_empty()
            && !owner.starts_with('-')
            && !owner.ends_with('-')
            && owner.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
            && !matches!(name, "" | "." | "..")
            && name.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
    });
    ensure!(valid, "Expected an individual GitHub repository in owner/repo form");
    Ok(())
}

pub fn subscribe(db: &Connection, repo: &str, path: Option<&str>) -> Result<()> {
    validate_repo(repo)?;
    let path = path
        .filter(|p| !p.is_empty())
        .map(|s| {
            let path = Path::new(s).canonicalize().with_context(|| format!("Cannot open {s}"))?;
            ensure!(path.is_dir(), "Expected a repository directory");
            Ok::<_, anyhow::Error>(path)
        })
        .transpose()?;
    db.execute(
        "INSERT INTO subscriptions(repo,path) VALUES(?1,?2)
            ON CONFLICT(repo) DO UPDATE SET path=coalesce(excluded.path,subscriptions.path)",
        params![repo, path.as_ref().map(|p| p.to_string_lossy())],
    )?;
    Ok(())
}

pub fn unsubscribe(db: &Connection, repo: &str) -> Result<()> {
    validate_repo(repo)?;
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "DELETE FROM jobs WHERE id='sync:'||?1 COLLATE NOCASE OR json_extract(document,'$.itemId') COLLATE NOCASE IN
                (SELECT id FROM items WHERE repo=?1)",
        [repo],
    )?;
    tx.execute("DELETE FROM subscriptions WHERE repo=?1", [repo])?;
    tx.commit()?;
    Ok(())
}

pub fn settings(db: &Connection) -> Result<Value> {
    let data: String = db.query_row(
        "SELECT json_patch(
        '{\"enabled\":false,\"paused\":false,\"automation\":\"review\",\"initialReview\":\"new\",\"reviewDelayMinutes\":240}',
        coalesce((SELECT document FROM preferences WHERE id=1),'{}'))",
        [],
        |row| row.get(0),
    )?;
    Ok(serde_json::from_str(&data)?)
}

pub fn save_settings(db: &Connection, patch: &Value) -> Result<()> {
    ensure!(patch.is_object(), "Expected a settings object");
    db.execute(
        "INSERT INTO preferences(id,document) VALUES (1,json_patch('{}',?1))
        ON CONFLICT(id) DO UPDATE SET document=json_patch(preferences.document, ?1)",
        [patch.to_string()],
    )?;
    Ok(())
}

pub fn upsert(db: &Connection, item: &Value) -> Result<()> {
    let repo = item["repo"].as_str().context("Missing item repo")?;
    validate_repo(repo)?;
    let number = item["number"].as_u64().filter(|n| *n > 0).context("Missing PR number")?;
    let id = format!("{repo}#{number}");
    let mut doc = item.clone();
    if let Some(fields) = doc.as_object_mut() {
        // A sync can write a snapshot back. Keep the findings as the only source of draft text.
        if item["reviewVersion"] == 2 {
            fields.remove("feedback");
        }
        for key in ["removed", "snoozedUntil", "nextPush", "nextComment", "automaticReviewAfter"] {
            fields.remove(key);
        }
    }
    doc["id"] = json!(id);
    let updated = item["updatedAt"].as_i64().unwrap_or_else(now);
    doc["updatedAt"] = json!(updated);
    let changed = db.execute(
        "INSERT INTO items(id,repo,updated_at,document)
        SELECT ?1, repo, ?3, ?4 FROM subscriptions WHERE repo=?2
        ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,document=excluded.document,
            snoozed_until=CASE WHEN items.snoozed_until=?5 AND
                json_extract(items.document,'$.headSha') IS NOT json_extract(excluded.document,'$.headSha')
                THEN NULL ELSE items.snoozed_until END",
        params![id,repo,updated,doc.to_string(),NEXT_PUSH],
    )?;
    ensure!(changed == 1, "Not subscribed to {repo}");
    Ok(())
}

/// Agent results depend on the target branch and discussion as well as the
/// head SHA. Match github::same_revision in the write itself, so a concurrent
/// refresh, snooze or removal wins even after a successful GitHub read.
/// Both review outcomes write status. A failure has no reviewVersion, but
/// must pass the same eligibility check. Discussion updates don't set status.
pub fn patch_revision(db: &Connection, item: &Value, patch: &Value) -> Result<bool> {
    let id = item["id"].as_str().context("Missing item ID")?;
    let head = item["headSha"].as_str().context("Missing head SHA")?;
    ensure!(patch.is_object(), "Expected item fields");
    let n = db.execute(
        "UPDATE items SET document=json_patch(document,?3),
                    updated_at=coalesce(json_extract(?3,'$.updatedAt'),updated_at)
                   WHERE id=?1 AND json_extract(document,'$.headSha')=?2 AND removed=0
                   AND (snoozed_until IS NULL OR snoozed_until<=?4)
                   AND json_extract(document,'$.baseRef') IS ?5
                   AND json_extract(document,'$.activity') IS ?6
                   AND (json_extract(?3,'$.status') IS NULL OR (
                     json_extract(document,'$.baseSha') IS ?7
                     AND json_extract(document,'$.viewerReview') IS ?8
                     AND NOT coalesce(json_extract(document,'$.draft'),0)
                     AND NOT coalesce(json_extract(document,'$.closed'),0)
                     AND NOT coalesce(json_extract(document,'$.merged'),0)
                     AND NOT coalesce(json_extract(document,'$.queued'),0)))",
        params![
            id,
            head,
            patch.to_string(),
            now(),
            item["baseRef"].as_str(),
            item["activity"].as_str(),
            item["baseSha"].as_str(),
            item["viewerReview"].as_str()
        ],
    )?;
    Ok(n == 1)
}

// Keep the underlying job queued so an interrupted chat can be retried.
pub(super) fn in_thread(job: &Value, clock: i64) -> bool {
    job["status"] == "queued"
        && job["inlineThreadId"].is_string()
        && job["updatedAt"].as_i64().is_some_and(|at| at > clock - REVIEW_TIMEOUT)
}

pub fn job(db: &Connection, job: &Value) -> Result<()> {
    let id = job["id"].as_str().context("Missing job ID")?;
    let mut doc = job.clone();
    let updated = job["updatedAt"].as_i64().unwrap_or_else(now);
    doc["updatedAt"] = json!(updated);
    db.execute(
        "INSERT INTO jobs(id,updated_at,document) VALUES (?1,?2,?3)
        ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,document=excluded.document",
        params![id, updated, doc.to_string()],
    )?;
    Ok(())
}

pub fn disposition(
    db: &Connection,
    id: &str,
    removed: bool,
    until: Option<i64>,
    comment: Option<&str>,
) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    let n = tx.execute(
        "UPDATE items SET removed=?2,snoozed_until=?3 WHERE id=?1",
        params![id, removed, until],
    )?;
    ensure!(n == 1, "No Inbox item {id}");
    tx.execute("DELETE FROM comment_snoozes WHERE id=?1", [id])?;
    if let Some(audience) = comment {
        tx.execute(
            "INSERT INTO comment_snoozes(id,audience,since) VALUES(?1,?2,?3)",
            params![id, audience, now()],
        )?;
    }
    if removed || until.is_some() {
        tx.execute(
            "DELETE FROM jobs WHERE id='review:'||?1 COLLATE NOCASE AND json_extract(document,'$.status')='queued'",
            [id],
        )?;
    }
    tx.commit()?;
    Ok(())
}

const SELECT_ITEMS: &str =
    "SELECT document,removed,snoozed_until,audience FROM items LEFT JOIN comment_snoozes USING(id)";
type ItemRow = (String, bool, Option<i64>, Option<String>);
fn item(row: &rusqlite::Row<'_>) -> rusqlite::Result<ItemRow> {
    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
}

fn review_markdown(findings: &Value) -> String {
    let text = findings
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|finding| {
            let title = finding["title"].as_str()?.trim();
            let body = finding["body"].as_str()?.trim();
            let path = finding["path"].as_str()?;
            let line = finding["line"].as_u64()?;
            // A filename can itself contain backticks.
            let fence = "`".repeat(path.matches('`').count() + 1);
            let pad = if path.starts_with('`') { " " } else { "" };
            Some(format!("**{title}**\n\n{body}\n\n{fence}{pad}{path}:{line}{pad}{fence}"))
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    if text.is_empty() {
        return text;
    }
    let mut draft = String::from("Here is some feedback from AI review:\n");
    for line in text.lines() {
        draft.push_str("\n>");
        if !line.is_empty() {
            draft.push(' ');
            draft.push_str(line);
        }
    }
    draft
}

fn with_state((doc, removed, until, comment): ItemRow, prefs: &Value) -> Result<Value> {
    let mut value: Value = serde_json::from_str(&doc)?;
    // A diff-only opinion is useful context, never a verified recommendation.
    // Also handle snapshots written by an older daemon during an app upgrade.
    if value["reviewVersion"] != 2 && value["verdict"].is_string() {
        let prior = json!({
            "headSha":value["headSha"],"baseSha":value["baseSha"],
            "reviewedAt":value["reviewedAt"].as_i64().unwrap_or_default(),
            "summary":value["agentSummary"].as_str().unwrap_or("Diff only"),
            "verdict":value["verdict"],"findings":value["findings"],"version":1,"activity":value["activity"]
        });
        let mut history = value["reviewHistory"].take().as_array().cloned().unwrap_or_default();
        history.push(prior);
        value["reviewHistory"] = json!(history);
        value["previouslyReviewed"] = json!(true);
        if let Some(map) = value.as_object_mut() {
            for key in [
                "verdict",
                "reviewedAt",
                "agentSummary",
                "reviewExplanation",
                "decisionLocation",
                "feedback",
                "findings",
                "lastAttempt",
            ] {
                map.remove(key);
            }
        }
        super::worker::classify(&mut value);
    } else if value["merged"] == true
        || value["closed"] == true
        || value["viewerReview"].is_string()
        || matches!(value["verdict"].as_str(), Some("ready" | "feedback"))
    {
        super::worker::classify(&mut value);
    }
    // Older daemons stored a separate agent summary in feedback. Always use
    // the same accepted findings as the sidebar, never that second opinion.
    if value["reviewVersion"] == 2 && value["verdict"].is_string() {
        value["feedback"] = if prefs["prepareFeedback"] != false && value["verdict"] == "feedback" {
            Value::String(review_markdown(&value["findings"]))
        } else {
            json!("")
        };
    }
    value["removed"] = json!(removed);
    value["nextPush"] = json!(until == Some(NEXT_PUSH));
    value["nextComment"] = json!(comment);
    value["snoozedUntil"] = json!(until.filter(|t| *t > now()));
    if let Some(after) = super::worker::automatic_review_after(&value, prefs) {
        value["automaticReviewAfter"] = json!(after);
    }
    Ok(value)
}

pub fn show(db: &Connection, id: &str) -> Result<Value> {
    let row = db
        .query_row(&format!("{SELECT_ITEMS} WHERE id=?1"), [id], item)
        .optional()?
        .with_context(|| format!("No Inbox item {id}"))?;
    with_state(row, &settings(db)?)
}

/// The complete snapshot includes dismissed and sleeping items so clients
/// can restore them. The list command filters before serializing.
pub fn snapshot(db: &Connection) -> Result<Value> {
    filtered_snapshot(db, &json!({"all":true}))
}

fn bound(value: &Value, now: i64) -> Result<i64> {
    if let Some(timestamp) = value.as_i64() {
        return Ok(timestamp);
    }
    let text = value.as_str().context("Expected a timestamp or duration")?;
    if let Ok(timestamp) = text.parse::<i64>() {
        return Ok(timestamp);
    }
    for (suffix, unit) in [("s", 1), ("m", 60), ("h", 3600), ("d", 86400)] {
        if let Some(amount) = text.strip_suffix(suffix) {
            let elapsed = amount
                .parse::<i64>()
                .ok()
                .filter(|v| *v >= 0)
                .and_then(|n| n.checked_mul(unit))
                .context("Invalid duration")?;
            return now.checked_sub(elapsed).context("Invalid time bound");
        }
    }
    Ok(time::OffsetDateTime::parse(text, &time::format_description::well_known::Rfc3339)
        .context("Expected RFC 3339, Unix seconds or a duration like 6h")?
        .unix_timestamp())
}

/// Filter in SQLite before allocating potentially large PRs and agent replies.
pub(super) fn filtered_snapshot(db: &Connection, filter: &Value) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    let subscriptions = tx
        .prepare(
            "SELECT s.repo,s.path,t.thread_id,t.name,w.repo IS NOT NULL FROM subscriptions s
                  LEFT JOIN webhook_repositories w ON s.repo=w.repo
                  LEFT JOIN review_threads t ON s.repo=t.repo ORDER BY s.repo",
        )?
        .query_map([], |row| {
            let mut entry = json!({"repo":row.get::<_,String>(0)?});
            if row.get::<_, bool>(4)? {
                entry["webhooks"] = json!(true);
            }
            if let Some(path) = row.get::<_, Option<String>>(1)? {
                entry["path"] = json!(path);
            }
            if let Some(id) = row.get::<_, Option<String>>(2)? {
                entry["reviewThread"] = json!({"id":id,"name":row.get::<_,String>(3)?});
            }
            Ok(entry)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let status = filter["status"].as_str().unwrap_or_default().to_ascii_lowercase();
    let state = filter["state"].as_str();
    let include_all = filter["all"] == true || state.is_some();
    let mut query = format!("{SELECT_ITEMS} WHERE 1");
    let mut args: Vec<&str> = vec![];
    if let Some(repo) = filter["repo"].as_str() {
        query.push_str(" AND repo=?");
        args.push(repo);
    }
    if let Some(author) = filter["author"].as_str() {
        query.push_str(" AND json_extract(document,'$.author')=? COLLATE NOCASE");
        args.push(author.trim_start_matches('@'));
    }
    if let Some(author) = filter["excludeAuthor"].as_str() {
        query.push_str(" AND json_extract(document,'$.author')<>? COLLATE NOCASE");
        args.push(author.trim_start_matches('@'));
    }
    if filter["noDrafts"] == true {
        query.push_str(" AND NOT coalesce(json_extract(document,'$.draft'),0)");
    }
    query.push_str(match state {
        Some("open") => " AND NOT coalesce(json_extract(document,'$.closed'),0) AND NOT coalesce(json_extract(document,'$.merged'),0)",
        Some("merged") => " AND json_extract(document,'$.merged')=1",
        Some("closed") => " AND json_extract(document,'$.closed')=1",
        None | Some("all") => "",
        _ => anyhow::bail!("Expected state open, closed, merged or all"),
    });
    let clock = now();
    let time = clock.to_string();
    match status.as_str() {
        "removed" => query.push_str(" AND removed=1"),
        "snoozed" => {
            query.push_str(" AND removed=0 AND snoozed_until>?");
            args.push(&time);
        }
        _ => {
            if !include_all {
                query.push_str(" AND removed=0 AND (snoozed_until IS NULL OR snoozed_until<=?)");
                args.push(&time);
            }
            if matches!(status.as_str(), "ready" | "feedback" | "decision" | "waiting") {
                // Reclassify approvals too, including cached decisions from an
                // older daemon where the only obstacle was a behind branch.
                query.push_str(" AND (json_extract(document,'$.status')=? OR json_extract(document,'$.verdict') IS NOT NULL OR json_extract(document,'$.status')='ready' OR json_extract(document,'$.viewerReview')='APPROVED')");
                args.push(&status);
            } else if status == "merged" {
                // An older daemon could overwrite status after recording the merge.
                query.push_str(" AND (json_extract(document,'$.merged')=1 OR json_extract(document,'$.status')='merged')");
            } else if !status.is_empty() {
                query.push_str(" AND json_extract(document,'$.status')=?");
                args.push(&status);
            } else if !include_all {
                query.push_str(
                    " AND (json_extract(document,'$.status') IN ('ready','feedback','decision') OR json_extract(document,'$.verdict') IS NOT NULL)",
                );
            }
        }
    }
    let mut bounds: Vec<String> = Vec::new();
    for (from, to, key) in [
        ("since", "updatedUntil", "updated_at"),
        ("createdSince", "createdUntil", "json_extract(document,'$.createdAt')"),
    ] {
        let parse = |name: &str| filter.get(name).map(|v| bound(v, clock)).transpose();
        let (start, end) = (parse(from)?, parse(to)?);
        if let (Some(a), Some(b)) = (start, end) {
            ensure!(a <= b, "Reversed time range");
        }
        for (op, value) in [(">=", start), ("<=", end)] {
            if let Some(n) = value {
                // Only report missing creation times for PRs matching the current status.
                if from == "createdSince" {
                    query.push_str(&format!(" AND ({key} IS NULL OR {key}{op}CAST(? AS INTEGER))"));
                } else {
                    query.push_str(&format!(" AND {key}{op}CAST(? AS INTEGER)"));
                }
                bounds.push(n.to_string());
            }
        }
    }
    args.extend(bounds.iter().map(String::as_str));
    query.push_str(" ORDER BY updated_at DESC,json_extract(document,'$.number'),id");
    let settings = settings(&tx)?;
    let mut items = tx
        .prepare(&query)?
        .query_map(rusqlite::params_from_iter(args), item)?
        .map(|r| with_state(r?, &settings))
        .collect::<Result<Vec<_>>>()?;
    let (mut notifications, hidden_notifications) =
        super::worker::notifications::split_list(&tx, &settings, filter["all"] != true)?;
    super::worker::notifications::project(&mut items, &mut notifications);
    if matches!(status.as_str(), "ready" | "feedback" | "decision" | "waiting") {
        items.retain(|item| item["status"] == status);
    } else if status.is_empty() && !include_all {
        items.retain(|item| {
            matches!(item["status"].as_str(), Some("ready" | "feedback" | "decision"))
        });
    }
    if filter.get("createdSince").is_some() || filter.get("createdUntil").is_some() {
        ensure!(
            items.iter().all(|item| !item["createdAt"].is_null()),
            "Missing PR creation times. Use codiff inbox sync for open PRs, or codiff inbox checks 'owner/repo#N' for an older PR."
        );
    }
    if let Some(query) = filter["query"].as_str().filter(|v| !v.is_empty()) {
        let query = query.to_lowercase();
        items.retain(|item| {
            ["title", "author", "id", "summary"]
                .iter()
                .any(|k| item[k].as_str().is_some_and(|s| s.to_lowercase().contains(&query)))
        });
    }
    if filter["fields"].is_string() {
        return Ok(json!({"items":items}));
    }
    let jobs = tx
        .prepare(
            "SELECT document FROM jobs
             WHERE id IN (SELECT id FROM jobs ORDER BY id='daemon' DESC, updated_at DESC, id LIMIT 100)
                OR json_extract(document,'$.status') IN ('queued','running')
             ORDER BY id='daemon' DESC, updated_at DESC, id",
        )?
        .query_map([], |r| r.get::<_, String>(0))?
        .map(|s| {
            let mut job: Value = serde_json::from_str(&s?)?;
            if in_thread(&job, clock) {
                job["inThread"] = json!(true);
                job["waitingForThread"] = json!(false);
                if job["inlineStarted"] == true {
                    job["status"] = json!("running");
                }
            }
            // Pending messages belong only to the worker, never the public job list.
            if let Some(fields) = job.as_object_mut() {
                fields.remove("body");
                fields.remove("inlineStarted");
                fields.remove("inlineThreadId");
                fields.remove("inlineBatch");
            }
            if job["status"] == "running"
                && job["id"].as_str().is_some_and(|id| id.starts_with("review:"))
                && job["updatedAt"].as_i64().is_some_and(|at| at <= clock - REVIEW_TIMEOUT)
            {
                job["status"] = json!("error");
                job["error"] = json!("Review interrupted");
            }
            Ok(job)
        })
        .collect::<Result<Vec<_>>>()?;
    tx.commit()?;
    let mut result = json!({});
    result["items"] = Value::Array(items);
    if filter["all"] == true && settings["notificationScope"].is_string() {
        result["notifications"] = notifications;
        if !hidden_notifications.is_empty() {
            result["hiddenNotifications"] = Value::Array(hidden_notifications);
        }
    }
    result["jobs"] = Value::Array(jobs);
    result["subscriptions"] = Value::Array(subscriptions);
    result["settings"] = settings;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inbox::execute;
    fn fixture() -> Result<Connection> {
        let db = init(Connection::open_in_memory()?)?;
        subscribe(&db, "org/one", None)?;
        upsert(
            &db,
            &json!({"repo":"org/one","number":1,"headSha":"a","title":"Title","author":"sam","status":"ready"}),
        )?;
        Ok(db)
    }

    #[test]
    fn drafts_follow_verified_findings_and_the_current_preference() -> Result<()> {
        let db = fixture()?;
        let id = "org/one#1";
        let legacy = json!({
            "verdict":"feedback","reviewVersion":2,"reviewedAt":123,"verification":"Reproduced",
            "feedback":"Keep previews read-only.",
            "findings":[
                {"title":"[P2] Keep previews read-only","body":"Move the write after `dryRun`.","path":"src/ops.ts","line":139},
                {"title":"Validate input","body":"Reject empty IDs.\nCheck before writing.","path":"src/id.ts","line":4}
            ]
        });
        assert!(patch_revision(&db, &show(&db, id)?, &legacy)?);
        let expected = "Here is some feedback from AI review:

> **[P2] Keep previews read-only**
>
> Move the write after `dryRun`.
>
> `src/ops.ts:139`
>
> **Validate input**
>
> Reject empty IDs.
> Check before writing.
>
> `src/id.ts:4`";
        assert_eq!(review_markdown(&json!([])), "");
        assert_eq!(show(&db, id)?["feedback"], expected);
        assert_eq!(snapshot(&db)?["items"][0]["feedback"], expected);
        save_settings(&db, &json!({"prepareFeedback":false}))?;
        let disabled = show(&db, id)?;
        assert_eq!(disabled["feedback"], "");
        assert_eq!(disabled["findings"], legacy["findings"]);
        assert_eq!(snapshot(&db)?["items"][0]["feedback"], "");
        upsert(&db, &disabled)?;
        save_settings(&db, &json!({"prepareFeedback":true}))?;
        assert_eq!(show(&db, id)?["feedback"], expected);
        Ok(())
    }

    #[test]
    fn cached_merge_wins_over_a_legacy_failed_review() -> Result<()> {
        let db = fixture()?;
        upsert(
            &db,
            &json!({"repo":"org/one","number":1,"merged":true,"status":"decision",
            "summary":"Review failed","reviewError":"Pull request changed during review"}),
        )?;
        let item = show(&db, "org/one#1")?;
        assert_eq!(item["status"], "merged");
        assert_eq!(item["summary"], "Merged");
        assert!(item["reviewError"].is_null());
        assert_eq!(filtered_snapshot(&db, &json!({"status":"decision"}))?["items"], json!([]));
        assert_eq!(filtered_snapshot(&db, &json!({"status":"merged"}))?["items"], json!([item]));
        Ok(())
    }

    #[test]
    fn cached_approval_requirements_use_the_current_classification() -> Result<()> {
        let db = fixture()?;
        upsert(
            &db,
            &json!({
                "repo":"org/one","number":1,"headSha":"a","status":"decision","verdict":"ready",
                "mergeState":"BLOCKED","reviewDecision":"REVIEW_REQUIRED","checkState":"SUCCESS",
                "agentSummary":"Tests cover the change.","reviewedAt":123,"createdAt":100,
                "reviewVersion":2,"verification":"Regression tests passed.","workflowState":"SUCCESS"
            }),
        )?;
        let item = show(&db, "org/one#1")?;
        assert_eq!(item["status"], "ready");
        assert_eq!(item["summary"], item["agentSummary"]);
        assert_eq!(item["reviewedAt"], 123);
        for filter in [json!({}), json!({"status":"ready","fields":"number,status"})] {
            assert_eq!(filtered_snapshot(&db, &filter)?["items"], json!([item]));
        }
        assert_eq!(filtered_snapshot(&db, &json!({"status":"decision"}))?["items"], json!([]));
        upsert(&db, &json!({"repo":"org/one","number":2,"status":"decision"}))?;
        let ready = filtered_snapshot(&db, &json!({"status":"ready","createdSince":99}))?;
        assert_eq!(ready["items"], json!([item]));
        assert!(filtered_snapshot(&db, &json!({"status":"decision","createdSince":99})).is_err());
        Ok(())
    }

    #[test]
    fn legacy_reviews_are_history_only_and_can_be_requeued() -> Result<()> {
        let db = fixture()?;
        for verdict in ["ready", "feedback", "waiting", "decision"] {
            upsert(
                &db,
                &json!({
                    "repo":"org/one","number":1,"headSha":"a","status":verdict,"verdict":verdict,
                    "agentSummary":"Unverified","reviewedAt":123,"feedback":"Old draft","findings":[{}]
                }),
            )?;
            let item = show(&db, "org/one#1")?;
            assert_eq!(item["status"], "decision");
            assert_eq!(item["reviewHistory"][0]["summary"], "Unverified");
            assert!(
                item["reviewedAt"].is_null()
                    && item["feedback"].is_null()
                    && item["findings"].is_null()
            );
            assert_eq!(
                filtered_snapshot(&db, &json!({"status":"decision"}))?["items"],
                json!([item])
            );
            assert_eq!(filtered_snapshot(&db, &json!({"status":"ready"}))?["items"], json!([]));
        }
        Ok(())
    }

    #[test]
    fn repository_scope_survives_case_changes_and_stale_updates() -> Result<()> {
        let db = fixture()?;
        for invalid in [
            "",
            "org",
            "org/*",
            "org/../other",
            "org/",
            "org/..",
            "-a/b",
            "https://github.com/a/b",
            "org/repo#1",
        ] {
            assert!(subscribe(&db, invalid, None).is_err(), "{invalid}");
        }
        subscribe(&db, "ORG/one", None)?;
        assert_eq!(snapshot(&db)?["subscriptions"], json!([{"repo":"org/one"}]));
        assert!(upsert(&db, &json!({"repo":"org/other","number":1})).is_err());
        let id = "org/one#1";
        job(&db, &json!({"id":"one","itemId":id,"status":"running"}))?;
        job(&db, &json!({"id":"daemon","status":"running"}))?;
        job(&db, &json!({"id":"daemon","status":"done"}))?;
        assert_eq!(snapshot(&db)?["jobs"][0]["status"], "done");
        let pr = show(&db, id)?;
        unsubscribe(&db, "Org/ONE")?;
        assert!(show(&db, id).is_err());
        assert_eq!(snapshot(&db)?["jobs"].as_array().unwrap().len(), 1);
        assert!(!patch_revision(&db, &pr, &json!({"summary":"stale"}))?);
        Ok(())
    }

    #[tokio::test]
    async fn disposition_and_review_state_follow_the_expected_revision() -> Result<()> {
        let db = fixture()?;
        let id = "org/one#1";
        let pr = show(&db, id)?;
        execute(&db, "snooze", json!({"id":id,"nextPush":true})).await?;
        upsert(&db, &pr)?;
        assert_eq!(execute(&db, "list", json!({})).await?["items"], json!([]));
        assert_eq!(execute(&db, "list", json!({"all":true})).await?["items"][0]["nextPush"], true);
        assert_eq!(execute(&db, "list", json!({"status":"snoozed"})).await?["items"][0]["id"], id);
        let mut next = pr.clone();
        next["headSha"] = json!("b");
        upsert(&db, &next)?;
        assert!(crate::inbox::visible(&show(&db, id)?));
        assert!(!patch_revision(&db, &pr, &json!({"summary":"stale"}))?);
        assert!(patch_revision(&db, &next, &json!({"feedback":"verified"}))?);
        let result = execute(
            &db,
            "list",
            json!({"repo":"Org/one","status":"ready","author":"@SAM","query":"tit"}),
        )
        .await?;
        assert_eq!(result["items"][0]["feedback"], "verified");
        assert_eq!(execute(&db, "list", json!({"status":"feedback"})).await?["items"], json!([]));
        execute(&db, "remove", json!({"id":id})).await?;
        upsert(&db, &pr)?;
        assert!(!patch_revision(&db, &pr, &json!({"summary":"ignored"}))?);
        assert_eq!(show(&db, id)?["removed"], true);
        assert_eq!(execute(&db, "list", json!({"status":"removed"})).await?["items"][0]["id"], id);
        execute(&db, "restore", json!({"id":id})).await?;
        assert!(crate::inbox::visible(&show(&db, id)?));
        execute(&db, "snooze", json!({"id":id,"minutes":5})).await?;
        upsert(&db, &next)?;
        assert!(!crate::inbox::visible(&show(&db, id)?));
        assert!(execute(&db, "snooze", json!({"id":id,"minutes":0})).await.is_err());
        disposition(&db, id, false, Some(now() - 1), None)?;
        assert!(show(&db, id)?["snoozedUntil"].is_null());
        Ok(())
    }

    #[test]
    fn asynchronous_results_require_matching_conversation_and_target() -> Result<()> {
        let db = fixture()?;
        let id = "org/one#1";
        let mut pr = show(&db, id)?;
        pr["activity"] = json!("original");
        pr["baseRef"] = json!("main");
        upsert(&db, &pr)?;
        let patch = json!({"feedback":"reviewed"});
        assert!(patch_revision(&db, &pr, &patch)?);
        for field in ["headSha", "activity", "baseRef"] {
            let mut next = pr.clone();
            next[field] = json!("changed");
            upsert(&db, &next)?;
            assert!(!patch_revision(&db, &pr, &patch)?);
            assert!(show(&db, id)?["feedback"].is_null());
        }
        upsert(&db, &pr)?;
        disposition(&db, id, false, Some(NEXT_PUSH), None)?;
        assert!(!patch_revision(&db, &pr, &patch)?);
        disposition(&db, id, true, None, None)?;
        assert!(!patch_revision(&db, &pr, &patch)?);
        disposition(&db, id, false, Some(now() - 60), None)?;
        assert!(patch_revision(&db, &pr, &patch)?);
        Ok(())
    }

    #[tokio::test]
    async fn invalid_settings_cannot_silently_enable_automation() -> Result<()> {
        let db = fixture()?;
        let before = settings(&db)?;
        for invalid in [
            json!({"enabled":true,"automation":"monitr"}),
            json!({"enabled":true,"initialReview":"everything"}),
            json!({"paused":"false"}),
            json!({"reviewDelayMinutes":-1}),
            json!({"reviewDelayMinutes":"60"}),
            json!({"reviewDelayMinutes":1.5}),
            json!({"agent":"unknown"}),
            json!({"connected":true}),
        ] {
            assert!(execute(&db, "settings", invalid).await.is_err());
            assert_eq!(settings(&db)?, before);
        }
        let update = json!({"automation":"monitor","agent":"codex","enabled":true});
        let result = execute(&db, "settings", update).await?;
        assert_eq!(result["settings"]["automation"], "monitor");
        Ok(())
    }

    #[test]
    fn concurrent_settings_writes_are_merged_at_the_database() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("inbox.sqlite3");
        let cli = init(Connection::open(&file)?)?;
        let worker = init(Connection::open(&file)?)?;
        save_settings(&cli, &json!({"agent":"claude","enabled":true}))?;
        save_settings(&worker, &json!({"connected":true}))?;
        save_settings(&cli, &json!({"agent":null}))?;
        assert_eq!(
            settings(&worker)?,
            json!({"connected":true,"enabled":true,"paused":false,"automation":"review","initialReview":"new","reviewDelayMinutes":240})
        );
        Ok(())
    }
}
