//! GitHub's personal notification feed is independent of repository webhooks.
//! The classifier may only suggest local dispositions. Only explicit user
//! operations can write to GitHub.
use super::*;
use futures_util::{StreamExt, stream};
use rusqlite::{OptionalExtension, params};
use std::collections::HashSet;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

mod classifier;

fn scope(prefs: &Value) -> Option<&str> {
    prefs["notificationScope"].as_str()
}
fn account(prefs: &Value) -> Result<&str> {
    prefs["notificationAccount"].as_str().context("Sync notifications first")
}
fn allowed(scope: &str, row: &Value) -> bool {
    match scope {
        "mentions" => row["kind"] == "Mentions",
        "participating" => !matches!(row["reason"].as_str(), Some("subscribed" | "manual")),
        _ => true,
    }
}
fn read(db: &Connection, login: &str, id: &str) -> Result<Option<Value>> {
    let doc: Option<String> = db
        .query_row(
            "SELECT document FROM notification_threads WHERE account=? AND thread=?",
            params![login, id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(doc.map(|s| serde_json::from_str(&s)).transpose()?)
}
pub(in crate::inbox) fn list(
    db: &Connection,
    prefs: &Value,
    decisions_only: bool,
) -> Result<Value> {
    let (Some(mode), Ok(login)) = (scope(prefs), account(prefs)) else { return Ok(json!([])) };
    let condition = if decisions_only { "state='decision'" } else { "state!='done'" };
    let mut stmt=db.prepare(&format!("SELECT document, state, until_at FROM notification_threads WHERE account=? AND {condition} ORDER BY version DESC,thread DESC"))?;
    let rows = stmt.query_map([login], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<i64>>(2)?))
    })?;
    let mut result = vec![];
    for row in rows {
        let (doc, state, until) = row?;
        let mut n: Value = serde_json::from_str(&doc)?;
        if !allowed(mode, &n) {
            continue;
        }
        n["state"] = json!(if state == "snoozed" && until.is_some_and(|t| t <= now()) {
            "inbox"
        } else {
            &state
        });
        n["until"] = json!(until);
        result.push(n);
    }
    Ok(Value::Array(result))
}
fn store(db: &Connection, login: &str, n: &Value, state: &str, until: Option<i64>) -> Result<()> {
    db.execute("INSERT INTO notification_threads(account,thread,version,document,state,until_at) VALUES(?,?,?,?,?,?) ON CONFLICT(account,thread) DO UPDATE SET version=excluded.version,document=excluded.document,state=excluded.state,until_at=excluded.until_at",
 params![login,n["id"].as_str(),n["version"].as_str(),n.to_string(),state,until])?;
    Ok(())
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn clipped(s: &str, n: usize) -> String {
    s.trim().chars().take(n).collect()
}
fn path_number(url: &str, repo: &str, kind: &str) -> Option<u64> {
    let suffix = url.strip_prefix(&format!("https://api.github.com/repos/{repo}/{kind}/"))?;
    suffix.parse().ok().filter(|n| *n > 0)
}
fn normalize(v: &Value) -> Result<Value> {
    let repo = text(&v["repository"]["full_name"]);
    validate_repo(repo)?;
    let id = text(&v["id"]);
    ensure!(!id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()), "Invalid notification id");
    let version = v["updated_at"].as_str().context("Missing notification timestamp")?;
    let subject = &v["subject"];
    let api = text(&subject["url"]);
    let pr = subject["type"] == "PullRequest";
    let number = path_number(api, repo, if pr { "pulls" } else { "issues" });
    let reason = text(&v["reason"]);
    let kind = match reason {
        "mention" | "team_mention" => "Mentions",
        "comment" | "author" => "Replies",
        _ => "Other",
    };
    let url = if let Some(n) = number {
        format!("https://github.com/{repo}/{}/{n}", if pr { "pull" } else { "issues" })
    } else {
        format!("https://github.com/notifications?query=repo%3A{repo}")
    };
    Ok(
        json!({"id":id,"version":version,"repo":repo,"number":number,"pr":pr,"type":subject["type"],"title":clipped(text(&subject["title"]),500),"kind":kind,"reason":reason,"url":url,"author":"","summary":"","explanation":reason.replace('_'," "),"unread":true}),
    )
}
async fn enrich(mut n: Value, raw: &Value) -> Result<Value> {
    let repo = text(&n["repo"]);
    let Some(number) = n["number"].as_u64() else { return Ok(n) };
    let last = text(&raw["subject"]["latest_comment_url"]);
    let comment = ["issues/comments", "pulls/comments"].iter().find_map(|kind| {
        path_number(last, repo, kind).map(|id| format!("repos/{repo}/{kind}/{id}"))
    });
    let is_comment = comment.is_some();
    let path = comment.unwrap_or_else(|| format!("repos/{repo}/issues/{number}"));
    let content = github::read_gh(&["api", &path]).await?;
    let v: Value = serde_json::from_str(&content)?;
    ensure!(v.get("body").is_some(), "Missing notification body");
    if is_comment {
        // The feed timestamp can advance for reasons unrelated to the last comment.
        let created = v["created_at"].as_str().context("Missing comment timestamp")?;
        n["commentAt"] = json!(OffsetDateTime::parse(created, &Rfc3339)?.unix_timestamp());
    }
    n["author"] = json!(text(&v["user"]["login"]));
    n["bot"] = json!(v["user"]["type"] == "Bot");
    n["excerpt"] = json!(clipped(text(&v["body"]), 1800));
    n["summary"] =
        json!(clipped(&text(&v["body"]).split_whitespace().collect::<Vec<_>>().join(" "), 180));
    n["comment"] = json!(is_comment);
    Ok(n)
}
async fn login() -> Result<String> {
    let user = github::read_gh(&["api", "user", "--jq", ".login"]).await?;
    let user = user.trim();
    ensure!(
        !user.is_empty() && user.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'),
        "Missing GitHub login"
    );
    Ok(user.to_owned())
}
async fn verify_user(prefs: &Value) -> Result<()> {
    ensure!(
        account(prefs)?.eq_ignore_ascii_case(&login().await?),
        "GitHub account changed. Sync notifications first."
    );
    Ok(())
}
fn ready(item: &Value) -> bool {
    item["status"] == "ready"
        || (item["notificationWasReady"] == true
            && item["reviewedAt"].is_null()
            && matches!(item["summary"].as_str(), Some("Review needed" | "Awaiting review")))
}
pub(super) fn last_review(item: &Value) -> Option<i64> {
    ["reviewedAt", "viewerReviewAt", "notificationReviewedAt"]
        .iter()
        .filter_map(|key| item[*key].as_i64())
        .max()
}

fn new_comment(n: &Value, item: &Value) -> bool {
    n["commentAt"].as_i64().is_some_and(|at| last_review(item).is_none_or(|review| at > review))
}

fn attach(db: &Connection, n: &mut Value) {
    if n["pr"] != true || n["comment"] != true {
        return;
    }
    let id = format!("{}#{}", text(&n["repo"]), n["number"]);
    if let Ok(item) = show(db, &id)
        && ready(&item)
        && new_comment(n, &item)
        && visible(&item)
    {
        n["ready"] = json!({"id":id,"headSha":item["headSha"],"reviewedAt":item["reviewedAt"],"viewerReview":item["viewerReview"]});
    }
}
async fn poll(db: &Connection, prefs: &Value, mode: &str) -> Result<()> {
    let user = login().await?;
    let old = account(prefs).ok();
    ensure!(
        old.is_none_or(|a| a.eq_ignore_ascii_case(&user)),
        "GitHub account changed. Reconnect Notifications."
    );
    let mut query = format!("notifications?per_page=100&participating={}", mode == "participating");
    let cursor: Option<String> = db
        .query_row(
            "SELECT version FROM notification_cursors WHERE account=? AND scope=?",
            params![user, mode],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(since) = &cursor {
        query.push_str("&since=");
        query.push_str(since);
    }
    let response = github::read_gh(&["api", "--paginate", "--slurp", &query]).await?;
    let pages: Vec<Vec<Value>> = serde_json::from_str(&response)?;
    if old.is_none() && scope(&settings(db)?) == Some(mode) {
        save_settings(db, &json!({"notificationAccount":user}))?;
    }
    // A newer feed entry supersedes a queued retry for the same thread. Keep
    // retry timestamps out of the feed cursor, especially after scope changes.
    let mut candidates: Vec<_> = pages.into_iter().flatten().collect();
    let newest =
        candidates.iter().filter_map(|raw| raw["updated_at"].as_str()).max().map(str::to_owned);
    {
        let mut stmt = db.prepare("SELECT document FROM notification_retries WHERE account=?")?;
        let retries = stmt.query_map([&user], |row| row.get::<_, String>(0))?;
        for raw in retries {
            candidates.push(serde_json::from_str(&raw?)?);
        }
    }
    candidates.sort_by(|a, b| text(&b["updated_at"]).cmp(text(&a["updated_at"])));
    let mut pending = vec![];
    let mut seen = HashSet::new();
    for raw in candidates {
        let n = normalize(&raw)?;
        if !allowed(mode, &n) || !seen.insert(text(&n["id"]).to_owned()) {
            continue;
        }
        if read(db, &user, text(&n["id"]))?
            .is_some_and(|old| text(&old["version"]) >= text(&n["version"]))
        {
            continue;
        }
        pending.push((n, raw));
    }
    let mut failure = None;
    let mut fetch_error = None;
    for chunk in pending.chunks(16) {
        let results = stream::iter(chunk.iter().map(|(n, raw)| enrich(n.clone(), raw)))
            .buffered(4)
            .collect::<Vec<_>>()
            .await;
        let mut records = Vec::new();
        for (result, (n, raw)) in results.into_iter().zip(chunk) {
            match result {
                Ok(mut record) => {
                    attach(db, &mut record);
                    records.push(record);
                }
                Err(error) => {
                    // Retain just the feed fields needed to retry. Never classify
                    // a partial message or replace the last complete version.
                    let retry = json!({
                        "id":n["id"], "updated_at":n["version"], "reason":n["reason"],
                        "repository":{"full_name":n["repo"]}, "subject":raw["subject"]
                    });
                    db.execute(
                        "INSERT OR REPLACE INTO notification_retries(account,thread,document) VALUES(?,?,?)",
                        params![user, text(&n["id"]), retry.to_string()],
                    )?;
                    fetch_error.get_or_insert(error);
                }
            }
        }
        if records.is_empty() {
            continue;
        }
        let current = settings(db)?;
        if scope(&current) != Some(mode) || current["paused"] == true {
            return Ok(());
        }
        if account(&current)? != user {
            return Ok(());
        }
        if failure.is_none() {
            failure = classifier::classify(&current, &mut records).await.err();
        } else {
            for n in &mut records {
                classifier::local(text(&current["notificationPrompt"]), n);
            }
        }
        let tx = db.unchecked_transaction()?;
        let latest = settings(&tx)?;
        if account(&latest).ok() != Some(user.as_str())
            || scope(&latest) != Some(mode)
            || latest["paused"] == true
            || latest["notificationPrompt"] != current["notificationPrompt"]
            || latest["notificationAgent"] != current["notificationAgent"]
        {
            return Ok(());
        }
        for mut n in records {
            tx.execute(
                "DELETE FROM notification_retries WHERE account=? AND thread=?",
                params![user, text(&n["id"])],
            )?;
            let old = read(&tx, &user, text(&n["id"]))?;
            if old.as_ref().is_some_and(|o| text(&o["version"]) >= text(&n["version"])) {
                continue;
            }
            n["muted"] = json!(old.as_ref().is_some_and(|v| v["muted"] == true));
            let state = if n["muted"] == true {
                n["category"] = json!("Manually ignored");
                n["explanation"] = json!("You ignored this conversation.");
                "ignored"
            } else {
                match text(&n["action"]) {
                    "ignore" => "ignored",
                    "decision" if n["ready"].is_object() => "decision",
                    _ => "inbox",
                }
            };
            // A newer comment can arrive while triage runs. Honor the user's
            // current snooze deadline while replacing the conversation text.
            let until: Option<i64> = tx.query_row(
                "SELECT until_at FROM notification_threads WHERE account=? AND thread=? AND state='snoozed' AND until_at>?",
                params![user,text(&n["id"]),now()], |row| row.get(0),
            ).optional()?;
            store(&tx, &user, &n, if until.is_some() { "snoozed" } else { state }, until)?;
        }
        tx.commit()?;
    }
    // Overlap the feed by a minute for equal timestamps and pagination races.
    if let Some(version) = newest {
        let since = (OffsetDateTime::parse(&version, &Rfc3339)? - time::Duration::minutes(1))
            .format(&Rfc3339)?;
        if cursor.as_ref().is_none_or(|previous| previous < &since) {
            db.execute(
                "INSERT OR REPLACE INTO notification_cursors(account,scope,version) VALUES(?,?,?)",
                params![user, mode, since],
            )?;
        }
    }
    if let Some(error) = fetch_error {
        return Err(
            error.context("Could not load all notification details. Retrying on next sync.")
        );
    }
    if let Some(error) = failure {
        return Err(error.context("Imported with local rules. Codex classification failed"));
    }
    Ok(())
}
pub(super) async fn sync(db: &Connection, automatic: bool) -> Result<()> {
    let prefs = settings(db)?;
    let Some(mode) = scope(&prefs) else { return Ok(()) };
    if prefs["paused"] == true {
        return Ok(());
    }
    let Ok(_lock) = lock("notification-sync") else { return Ok(()) };
    let label = "Sync notifications";
    if automatic {
        let last: i64 = db.query_row(
            "SELECT coalesce(max(updated_at),0) FROM jobs WHERE id='notifications'",
            [],
            |r| r.get(0),
        )?;
        if now() - last < 60 {
            return Ok(());
        }
    }
    report(db, "notifications", label, None, "running", None)?;
    let result = poll(db, &prefs, mode).await;
    report(
        db,
        "notifications",
        label,
        None,
        if result.is_ok() { "done" } else { "error" },
        result.as_ref().err().map(|e| e.to_string()).as_deref(),
    )?;
    result
}
pub(super) async fn watch(db: &Connection) -> Result<()> {
    loop {
        if settings(db)?["enabled"] == true {
            let _ = sync(db, true).await;
        }
        sleep(Duration::from_secs(15)).await;
    }
}

fn get(db: &Connection, prefs: &Value, input: &Value) -> Result<Value> {
    let login = account(prefs)?;
    let id = text(&input["id"]);
    ensure!(
        scope(prefs).is_some() && id.bytes().all(|b| b.is_ascii_digit()),
        "Notifications unavailable"
    );
    let n = read(db, login, id)?.context("Notification not found")?;
    ensure!(
        allowed(scope(prefs).unwrap_or_default(), &n),
        "Notification outside the selected scope"
    );
    ensure!(n["version"] == input["version"], "New activity arrived. Reopen the notification.");
    Ok(n)
}

pub(super) async fn act(db: &Connection, input: &Value) -> Result<()> {
    let prefs = settings(db)?;
    let login = account(&prefs)?;
    let mut n = get(db, &prefs, input)?;
    let id = text(&n["id"]).to_owned();
    let action = text(&input["action"]);
    // Opening a conversation can overlap with an explicit action. A read
    // only changes one field, so it needn't block Reply or Done.
    let _guard =
        if action == "read" { None } else { Some(lock(&format!("notification:{login}:{id}"))?) };
    let mut until = None;
    let endpoint = format!("notifications/threads/{id}");
    let state = match action {
        "release" => {
            ensure!(n["action"] == "decision", "No PR decision for this notification");
            "done"
        }
        "done" => {
            if prefs["notificationDone"] == true {
                verify_user(&prefs).await?;
                github::gh(&["api", "-X", "DELETE", &endpoint]).await?;
            }
            "done"
        }
        "read" => {
            if n["unread"] != true {
                return Ok(());
            }
            if prefs["notificationRead"] == true {
                verify_user(&prefs).await?;
                github::gh(&["api", "-X", "PATCH", &endpoint]).await?;
            }
            db.execute("UPDATE notification_threads SET document=json_set(document,'$.unread',json('false')) WHERE account=? AND thread=? AND version=?",params![login,id,text(&n["version"])])?;
            return Ok(());
        }
        "ignore" | "unsubscribe" => {
            if action == "unsubscribe" {
                verify_user(&prefs).await?;
                github::gh(&[
                    "api",
                    "-X",
                    "PUT",
                    &format!("{endpoint}/subscription"),
                    "-F",
                    "ignored=true",
                ])
                .await?;
            }
            n["muted"] = json!(true);
            n["category"] = json!("Manually ignored");
            n["explanation"] = json!(if action == "unsubscribe" {
                "You unsubscribed on GitHub."
            } else {
                "You ignored this conversation."
            });
            "ignored"
        }
        "restore" => {
            n["muted"] = json!(false);
            n["explanation"] = json!("You restored this conversation.");
            "inbox"
        }
        "snooze" => {
            until = Some(
                now()
                    + 60 * input["minutes"]
                        .as_i64()
                        .filter(|m| (1..=525600).contains(m))
                        .context("Invalid duration")?,
            );
            "snoozed"
        }
        "reply" => {
            let body =
                input["body"].as_str().filter(|s| !s.trim().is_empty()).context("Empty comment")?;
            let number =
                n["number"].as_u64().context("Open this notification on GitHub to reply")?;
            verify_user(&prefs).await?;
            let mut cmd = Command::new("gh");
            cmd.env("GH_HOST", "github.com").env("GH_PROMPT_DISABLED", "1").args([
                "api",
                "-X",
                "POST",
                &format!("repos/{}/issues/{number}/comments", text(&n["repo"])),
                "--input",
                "-",
            ]);
            pipe(cmd, &json!({"body":body}).to_string(), 90).await?;
            return Ok(());
        }
        _ => bail!("Unknown notification action"),
    };
    let tx = db.unchecked_transaction()?;
    let latest = get(&tx, &prefs, input)?;
    n["unread"] = latest["unread"].clone();
    store(&tx, login, &n, state, until)?;
    tx.commit()?;
    Ok(())
}
async fn comments(path: String) -> Result<Vec<Value>> {
    let raw =
        github::read_gh(&["api", "--paginate", "--slurp", &format!("{path}?per_page=100")]).await?;
    Ok(serde_json::from_str::<Vec<Vec<Value>>>(&raw)?.into_iter().flatten().collect())
}
pub(super) async fn conversation(db: &Connection, input: &Value) -> Result<Value> {
    let prefs = settings(db)?;
    let n = get(db, &prefs, input)?;
    let number = n["number"].as_u64().context("No issue conversation")?;
    let repo = text(&n["repo"]);
    verify_user(&prefs).await?;
    let path = format!("repos/{repo}/issues/{number}");
    let pulls = format!("repos/{repo}/pulls/{number}");
    let pr = n["pr"] == true;
    let (body, mut replies, reviews, inline) = tokio::try_join!(
        async { github::read_gh(&["api", &path]).await },
        comments(format!("{path}/comments")),
        async { if pr { comments(format!("{pulls}/reviews")).await } else { Ok(vec![]) } },
        async { if pr { comments(format!("{pulls}/comments")).await } else { Ok(vec![]) } }
    )?;
    replies.extend(reviews);
    replies.extend(inline);
    replies.insert(0, serde_json::from_str(&body)?);
    let mut messages=replies.into_iter().filter(|v|!text(&v["body"]).is_empty()||v["state"]=="APPROVED"||v["state"]=="CHANGES_REQUESTED").map(|v|{
 json!({"id":v["html_url"],"time":v.get("submitted_at").unwrap_or(&v["created_at"]),"author":v["user"]["login"].as_str().unwrap_or("ghost"),"bot":v["user"]["type"]=="Bot","body":v["body"].as_str().unwrap_or_default(),"path":v["path"],"state":v["state"]})
 }).collect::<Vec<_>>();
    messages.sort_by(|a, b| text(&a["time"]).cmp(text(&b["time"])));
    Ok(json!(messages))
}

pub(super) async fn preview(db: &Connection, input: &Value) -> Result<Value> {
    let mut prefs = settings(db)?;
    let prompt = input["prompt"]
        .as_str()
        .filter(|s| s.len() <= 32000)
        .context("Invalid notification guidance")?;
    prefs["notificationPrompt"] = json!(prompt);
    let mut data = vec![];
    for key in input["items"].as_array().context("Expected notification keys")?.iter().take(16) {
        let mut n = get(db, &prefs, key)?;
        n["ready"] = Value::Null;
        attach(db, &mut n);
        data.push(n);
    }
    if data.is_empty() {
        return Ok(json!([]));
    }
    let login = account(&prefs)?;
    let fingerprint = crate::review_state::digest(&[
        prompt,
        text(&prefs["notificationAgent"]),
        &serde_json::to_string(&data)?,
    ]);
    let cached: Option<String> = db
        .query_row(
            "SELECT results FROM notification_previews WHERE account=? AND fingerprint=?",
            params![login, fingerprint],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(cached) = cached {
        return Ok(serde_json::from_str(&cached)?);
    }
    classifier::classify(&prefs, &mut data).await?;
    for n in &mut data {
        if n["muted"] == true {
            n["action"] = json!("ignore");
            n["category"] = json!("Manually ignored");
            n["explanation"] = json!("Restore this conversation to resume triage.");
        }
    }
    db.execute(
        "INSERT OR REPLACE INTO notification_previews(account,fingerprint,results) VALUES(?,?,?)",
        params![login, fingerprint, serde_json::to_string(&data)?],
    )?;
    Ok(Value::Array(data))
}

// Overlay the conversation only on the review it concerned. Never write a
// derived decision back into the PR or replace its verified assessment.
pub(in crate::inbox) fn project(items: &mut [Value], notifications: &mut Value) {
    for n in notifications.as_array_mut().into_iter().flatten().filter(|n| n["state"] == "decision")
    {
        let anchor = &n["ready"];
        let Some(item) = items.iter_mut().find(|i| i["id"] == anchor["id"]) else {
            n["state"] = json!("inbox");
            continue;
        };
        if ready(item)
            && new_comment(n, item)
            && ["headSha", "viewerReview"].iter().all(|k| item[*k] == anchor[*k])
            && (item["reviewedAt"] == anchor["reviewedAt"]
                || item["notificationWasReady"] == true && item["reviewedAt"].is_null())
            && visible(item)
        {
            n["canRelease"] = json!(item["status"] == "ready");
            item["status"] = json!("decision");
            item["notificationId"] = n["id"].clone();
            item["summary"] = if text(&n["summary"]).is_empty() {
                json!("New comment on a merge-ready pull request")
            } else {
                n["summary"].clone()
            };
        } else if item["status"] != "merged" && item["closed"] != true {
            n["state"] = json!("inbox");
        }
    }
}

pub(super) async fn apply_prompt(db: &Connection, input: &Value) -> Result<()> {
    let before = settings(db)?;
    let mut results = preview(db, input).await?;
    let tx = db.unchecked_transaction()?;
    let latest = settings(&tx)?;
    ensure!(
        before["notificationPrompt"] == latest["notificationPrompt"]
            && account(&latest).ok() == account(&before).ok()
            && scope(&latest) == scope(&before)
            && before["notificationAgent"] == latest["notificationAgent"],
        "Notification settings changed. Try again."
    );
    for n in results.as_array_mut().into_iter().flatten() {
        let user = account(&latest)?;
        let id = text(&n["id"]);
        let Some(old) = read(&tx, user, id)? else { continue };
        if old["version"] != n["version"] || old["muted"] == true {
            continue;
        }
        let state: String = tx.query_row(
            "SELECT CASE WHEN state='snoozed' AND until_at<=?3 THEN 'inbox' ELSE state END FROM notification_threads WHERE account=?1 AND thread=?2",
            params![user, id, now()],
            |r| r.get(0),
        )?;
        if state == "done" || state == "snoozed" {
            continue;
        }
        n["unread"] = old["unread"].clone();
        let next = match text(&n["action"]) {
            "ignore" => "ignored",
            "decision" => "decision",
            _ => "inbox",
        };
        store(&tx, user, n, next, None)?;
    }
    tx.execute(
        "DELETE FROM notification_previews WHERE account=?",
        [text(&latest["notificationAccount"])],
    )?;
    save_settings(&tx, &json!({"notificationPrompt":input["prompt"]}))?;
    tx.commit()?;
    Ok(())
}
