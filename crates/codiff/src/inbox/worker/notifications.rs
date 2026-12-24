//! GitHub's personal notification feed is independent of repository webhooks.
//! The classifier may only suggest local dispositions. Only explicit user
//! operations can write to GitHub.
use super::*;
use futures_util::{StreamExt, stream};
use rusqlite::{OptionalExtension, params};
use std::collections::{HashMap, HashSet};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

mod classifier;

fn scope(prefs: &Value) -> Option<&str> {
    prefs["notificationScope"].as_str()
}
fn account(prefs: &Value) -> Result<&str> {
    prefs["notificationAccount"].as_str().context("Sync notifications first")
}
pub(in crate::inbox) fn same_view(a: &Value, b: &Value) -> bool {
    ["notificationScope", "notificationOwners", "notificationAlways"].iter().all(|k| a[*k] == b[*k])
}

// Compute visibility on read. A device filter never overwrites a disposition,
// snooze, or review, and changing it does not require another GitHub request.
fn hidden_by(prefs: &Value, row: &Value) -> Option<&'static str> {
    let reason = text(&row["reason"]);
    let exception = if security_alert(row) { "security" } else { reason };
    let always = prefs["notificationAlways"]
        .as_array()
        .map_or(matches!(exception, "security" | "mention"), |kinds| {
            kinds.iter().any(|kind| kind == exception)
        });
    if always {
        return None;
    }
    let owner = text(&row["repo"]).split('/').next().unwrap_or_default();
    if prefs["notificationOwners"]
        .as_array()
        .is_some_and(|owners| !owners.iter().any(|o| text(o).eq_ignore_ascii_case(owner)))
    {
        return Some("organization");
    }
    match scope(prefs) {
        Some("mentions") if !matches!(reason, "mention" | "team_mention") => Some("activity"),
        Some("participating") if matches!(reason, "subscribed" | "manual") => Some("activity"),
        _ => None,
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
    Ok(split_list(db, prefs, decisions_only)?.0)
}
pub(in crate::inbox) fn split_list(
    db: &Connection,
    prefs: &Value,
    decisions_only: bool,
) -> Result<(Value, Vec<Value>)> {
    let (Some(_), Ok(login)) = (scope(prefs), account(prefs)) else {
        return Ok((json!([]), vec![]));
    };
    let mut hidden = vec![];
    let condition = if decisions_only { "state='decision'" } else { "state!='done'" };
    let mut stmt=db.prepare(&format!("SELECT document, state, until_at FROM notification_threads WHERE account=? AND {condition} ORDER BY version DESC,thread DESC"))?;
    let rows = stmt.query_map([login], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<i64>>(2)?))
    })?;
    let mut result = vec![];
    for row in rows {
        let (doc, state, until) = row?;
        let mut n: Value = serde_json::from_str(&doc)?;
        // Derive new folders on read so old rows work and older installed
        // renderers sharing this database still recognize the stored kind.
        if n["reason"] == "review_requested" {
            n["kind"] = json!("Review requests");
        } else if security_alert(&n) {
            n["kind"] = json!("Security");
        }
        n["state"] = json!(if state == "snoozed" && until.is_some_and(|t| t <= now()) {
            "inbox"
        } else {
            &state
        });
        n["until"] = json!(until);
        if let Some(reason) = hidden_by(prefs, &n) {
            if !decisions_only {
                // A hidden comment cannot own a PR handoff. In the temporary
                // view it is still an actionable conversation.
                if state == "decision" {
                    n["state"] = json!("inbox");
                }
                n["hiddenBy"] = json!(reason);
                hidden.push(n);
            }
        } else {
            result.push(n);
        }
    }
    Ok((Value::Array(result), hidden))
}
fn store(db: &Connection, login: &str, n: &Value, state: &str, until: Option<i64>) -> Result<()> {
    db.execute("INSERT INTO notification_threads(account,thread,version,document,state,until_at) VALUES(?,?,?,?,?,?) ON CONFLICT(account,thread) DO UPDATE SET version=excluded.version,document=excluded.document,state=excluded.state,until_at=excluded.until_at",
 params![login,n["id"].as_str(),n["version"].as_str(),n.to_string(),state,until])?;
    Ok(())
}
fn store_update(db: &Connection, user: &str, mut n: Value, old: Option<&Value>) -> Result<()> {
    n["muted"] = json!(old.is_some_and(|v| v["muted"] == true));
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
    let until: Option<i64> = db.query_row(
                "SELECT until_at FROM notification_threads WHERE account=? AND thread=? AND state='snoozed' AND until_at>?",
                params![user,text(&n["id"]),now()], |row| row.get(0),
            ).optional()?;
    store(db, user, &n, if until.is_some() { "snoozed" } else { state }, until)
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
fn security_alert(n: &Value) -> bool {
    matches!(text(&n["reason"]), "security_alert" | "vulnerability_alert")
        || matches!(
            text(&n["type"]),
            "RepositoryVulnerabilityAlert" | "RepositoryAdvisory" | "SecurityAdvisory"
        )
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
    let n = json!({"id":id,"version":version,"repo":repo,"number":number,"pr":pr,"type":subject["type"],"title":clipped(text(&subject["title"]),500),"kind":kind,"reason":reason,"url":url,"author":"","summary":"","explanation":reason.replace('_'," "),"unread":v["unread"] != false});
    Ok(n)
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
    validate_login(user)?;
    Ok(user.to_owned())
}
fn validate_login(user: &str) -> Result<()> {
    ensure!(
        !user.is_empty() && user.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'),
        "Missing GitHub login"
    );
    Ok(())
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
// Revalidate /user even on an idle poll: gh can switch accounts while
// the daemon is running. A 304 validates only the login paired with this ETag.
async fn poll_login(db: &Connection) -> Result<String> {
    let cached = db
        .query_row("SELECT login,etag FROM notification_poll WHERE etag IS NOT NULL", [], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .optional()?;
    let response = github::conditional::get(
        "user",
        cached.as_ref().map(|(_, tag)| format!("If-None-Match: {tag}")),
    )
    .await?;
    if response.unchanged {
        return Ok(cached.context("Missing GitHub login")?.0);
    }
    let user = response.pages[0]["login"].as_str().context("Missing GitHub login")?;
    validate_login(user)?;
    db.execute(
        "INSERT INTO notification_poll(id,login,etag) VALUES(1,?,?)
         ON CONFLICT(id) DO UPDATE SET login=excluded.login,etag=excluded.etag",
        (user, response.etag),
    )?;
    Ok(user.to_owned())
}

// A missing row can also mean a changed scope, lost access or a pagination
// race. Only a positive match in GitHub's Done feed can dismiss a local item.
async fn completed(db: &Connection, user: &str, active: &[Value]) -> Result<Vec<(String, String)>> {
    let present: HashSet<_> = active.iter().map(|r| text(&r["id"])).collect();
    let (local, hidden) = split_list(db, &settings(db)?, false)?;
    let missing: HashMap<_, _> = local
        .as_array()
        .into_iter()
        .flatten()
        .chain(&hidden)
        .filter(|n| n["state"] == "inbox" && !present.contains(text(&n["id"])))
        .map(|n| (text(&n["id"]), text(&n["version"])))
        .collect();
    let Some(oldest) = missing.values().min() else { return Ok(vec![]) };
    let since = overlap(oldest)?;
    let query = format!(
        "notifications?per_page=100&participating=false&all=true&is_done=true&since={since}"
    );
    let mut matches = vec![];
    for page in github::conditional::get(&query, None).await?.pages {
        for row in page.as_array().context("Invalid completed notifications page")? {
            let id = text(&row["id"]);
            if let Some(&version) = missing.get(id)
                && row["unread"] == false
                && text(&row["updated_at"]) >= version
            {
                matches.push((id.to_owned(), version.to_owned()));
            }
        }
    }
    if !matches.is_empty() {
        ensure!(login().await?.eq_ignore_ascii_case(user), "GitHub account changed during sync");
    }
    Ok(matches)
}

fn overlap(version: &str) -> Result<String> {
    Ok((OffsetDateTime::parse(version, &Rfc3339)? - time::Duration::minutes(1)).format(&Rfc3339)?)
}

async fn poll(db: &Connection, prefs: &Value, mode: &str, automatic: bool) -> Result<()> {
    let user = poll_login(db).await?;
    let old = account(prefs).ok();
    ensure!(
        old.is_none_or(|a| a.eq_ignore_ascii_case(&user)),
        "GitHub account changed. Reconnect Notifications."
    );
    // Filter on this device so exceptions and temporary views can reach the entire feed.
    let mut query =
        String::from("notifications?per_page=100&participating=false&all=true&is_done=false");
    // GitHub can change read/Done without advancing updated_at. Keep idle
    // polls incremental, but periodically check every active page.
    let full = !automatic || !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM notification_reconciled WHERE account=? AND scope=? AND checked_at>?)",
        params![user,mode,now()-900], |r| r.get::<_,bool>(0),
    )?;
    let cursor: Option<String> = db
        .query_row(
            "SELECT version FROM notification_cursors WHERE account=? AND scope=?",
            params![user, mode],
            |row| row.get(0),
        )
        .optional()?;
    if !full && let Some(since) = &cursor {
        query.push_str("&since=");
        query.push_str(since);
    }
    // An empty feed can have an ETag but no Last-Modified timestamp.
    // Scope and cursor are both part of the representation being validated.
    let condition = db
        .query_row(
            "SELECT etag,modified FROM notification_validators
             WHERE account=? AND scope=? AND query=?",
            params![user, mode, query],
            |row| {
                let tag: Option<String> = row.get(0)?;
                let modified: Option<String> = row.get(1)?;
                Ok(tag
                    .map(|tag| format!("If-None-Match: {tag}"))
                    .or_else(|| modified.map(|time| format!("If-Modified-Since: {time}"))))
            },
        )
        .optional()?
        .flatten();
    // A last-modified timestamp alone cannot validate read or Done status.
    let condition = condition.filter(|_| !full || cursor.is_none());
    let response = github::conditional::get(&query, condition).await?;
    let interval = response.interval.unwrap_or(60).max(60);
    db.execute("UPDATE notification_poll SET interval=?1 WHERE interval!=?1", [interval])?;
    // An unchanged feed can still have pending comment retries.
    let mut candidates = Vec::new();
    for page in response.pages {
        let Value::Array(mut rows) = page else { anyhow::bail!("Invalid notifications page") };
        candidates.append(&mut rows);
    }
    if old.is_none() && scope(&settings(db)?) == Some(mode) {
        save_settings(db, &json!({"notificationAccount":user}))?;
    }
    let reconcile = full && !response.unchanged;
    let done = if reconcile && prefs["notificationDone"] == true {
        completed(db, &user, &candidates).await
    } else {
        Ok(vec![])
    };
    // A newer feed entry supersedes a queued retry for the same thread. Keep
    // retry timestamps out of the feed cursor, especially after scope changes.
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
    let mut hidden = vec![];
    let mut read_updates = vec![];
    let mut seen = HashSet::new();
    for raw in candidates {
        let n = normalize(&raw)?;
        if !seen.insert(text(&n["id"]).to_owned()) {
            continue;
        }
        if let Some(old) = read(db, &user, text(&n["id"]))?
            && text(&old["version"]) >= text(&n["version"])
        {
            if old["version"] == n["version"] && old["unread"] == true && n["unread"] == false {
                read_updates.push((text(&n["id"]).to_owned(), text(&n["version"]).to_owned()));
            }
            if old["version"] != n["version"]
                || old["pendingDetails"] != true
                || hidden_by(prefs, &n).is_some()
                || current_state(db, &user, text(&n["id"]))? == "done"
            {
                continue;
            }
        }
        if hidden_by(prefs, &n).is_some() {
            hidden.push(n);
        } else {
            pending.push((n, raw));
        }
    }
    // Keep just the header for temporary views. No comment fetch, agent input,
    // PR routing or remote read receipt for an excluded conversation.
    if !hidden.is_empty() {
        let tx = db.unchecked_transaction()?;
        let latest = settings(&tx)?;
        if !same_view(&latest, prefs)
            || account(&latest).ok() != Some(user.as_str())
            || latest["paused"] == true
        {
            return Ok(());
        }
        for mut n in hidden {
            let id = text(&n["id"]).to_owned();
            let old = read(&tx, &user, &id)?;
            if old.as_ref().is_some_and(|v| text(&v["version"]) >= text(&n["version"])) {
                continue;
            }
            n["pendingDetails"] = json!(true);
            store_update(&tx, &user, n, old.as_ref())?;
            tx.execute(
                "DELETE FROM notification_retries WHERE account=? AND thread=?",
                params![user, id],
            )?;
        }
        tx.commit()?;
    }
    let mut failure = None;
    let mut fetch_error = None;
    for chunk in pending.chunks(16) {
        let results = stream::iter(chunk.iter().map(|(n, raw)| enrich(n.clone(), raw)))
            .buffered(4)
            .collect::<Vec<_>>()
            .await;
        let mut records = Vec::new();
        let mut partial = Vec::new();
        for (result, (n, raw)) in results.into_iter().zip(chunk) {
            match result {
                Ok(mut record) => {
                    attach(db, &mut record);
                    records.push(record);
                }
                Err(error) => {
                    // Show the title immediately, even if the last comment is
                    // inaccessible. Don't send incomplete context for triage.
                    let retry = json!({
                        "id":n["id"], "updated_at":n["version"], "reason":n["reason"], "unread": n["unread"],
                        "repository":{"full_name":n["repo"]}, "subject":raw["subject"]
                    });
                    db.execute(
                        "INSERT OR REPLACE INTO notification_retries(account,thread,document) VALUES(?,?,?)",
                        params![user, text(&n["id"]), retry.to_string()],
                    )?;
                    let mut fallback = n.clone();
                    classifier::local("", &mut fallback);
                    fallback["pendingDetails"] = json!(true);
                    partial.push(fallback);
                    fetch_error.get_or_insert(error);
                }
            }
        }
        let current = settings(db)?;
        if !same_view(&current, prefs) || current["paused"] == true {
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
            || !same_view(&latest, prefs)
            || latest["paused"] == true
            || latest["notificationPrompt"] != current["notificationPrompt"]
            || latest["notificationAgent"] != current["notificationAgent"]
        {
            return Ok(());
        }
        for mut n in records.into_iter().chain(partial) {
            let id = text(&n["id"]).to_owned();
            if n["pendingDetails"] != true {
                tx.execute(
                    "DELETE FROM notification_retries WHERE account=? AND thread=?",
                    params![user, id],
                )?;
            }
            let old = read(&tx, &user, &id)?;
            if let Some(previous) = &old
                && text(&previous["version"]) >= text(&n["version"])
            {
                if previous["version"] != n["version"]
                    || previous["pendingDetails"] != true
                    || n["pendingDetails"] == true
                    || current_state(&tx, &user, &id)? == "done"
                {
                    continue;
                }
                // Finishing a retry must not undo a read on either laptop.
                n["unread"] = json!(previous["unread"] == true && n["unread"] == true);
            }
            store_update(&tx, &user, n, old.as_ref())?;
        }
        tx.commit()?;
    }
    let tx = db.unchecked_transaction()?;
    let latest = settings(&tx)?;
    if account(&latest).ok() != Some(&user)
        || !same_view(&latest, prefs)
        || latest["paused"] == true
    {
        return Ok(());
    }
    if latest["notificationRead"] == true {
        for (id, version) in read_updates {
            mark_read(&tx, &user, &id, &version)?;
        }
    }
    if latest["notificationDone"] == true
        && let Ok(rows) = &done
    {
        for (id, version) in rows {
            tx.execute("UPDATE notification_threads SET state='done',until_at=NULL WHERE account=? AND thread=? AND version=? AND state='inbox'", params![user,id,version])?;
        }
    }
    if reconcile && done.is_ok() {
        tx.execute("INSERT OR REPLACE INTO notification_reconciled(account,scope,checked_at) VALUES(?,?,?)",params![user,mode,now()])?;
    }
    // Overlap the feed by a minute for equal timestamps and pagination races.
    if let Some(version) = newest {
        let since = overlap(&version)?;
        if cursor.as_ref().is_none_or(|previous| previous < &since) {
            tx.execute(
                "INSERT OR REPLACE INTO notification_cursors(account,scope,version) VALUES(?,?,?)",
                params![user, mode, since],
            )?;
        }
    }
    // Publish the validator only after every change is stored or queued for retry.
    if !response.unchanged {
        tx.execute(
            "INSERT OR REPLACE INTO notification_validators(account,scope,query,modified,etag)
             VALUES(?,?,?,?,?)",
            params![user, mode, query, response.modified, response.etag],
        )?;
    }
    tx.commit()?;
    done?;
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
        let next: i64 = db.query_row(
            "SELECT coalesce(max(updated_at),0) + coalesce((SELECT interval FROM notification_poll),60)
             FROM jobs WHERE id='notifications'",
            [],
            |r| r.get(0),
        )?;
        if now() < next {
            return Ok(());
        }
    }
    report(db, "notifications", label, None, "running", None)?;
    let result = poll(db, &prefs, mode, automatic).await;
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
        hidden_by(prefs, &n) == input["hiddenBy"].as_str(),
        "Notification outside the selected scope"
    );
    ensure!(n["version"] == input["version"], "New activity arrived. Reopen the notification.");
    Ok(n)
}

fn current_state(db: &Connection, login: &str, id: &str) -> Result<String> {
    Ok(db.query_row(
        "SELECT CASE WHEN state='snoozed' AND until_at<=?3 THEN 'inbox' ELSE state END FROM notification_threads WHERE account=?1 AND thread=?2",
        params![login, id, now()],
        |r| r.get(0),
    )?)
}

// Recheck the displayed state too. Snoozes and PR routing can change without
// a new GitHub timestamp, even while a filtered list is open.
fn check_inbox(db: &Connection, prefs: &Value, key: &Value) -> Result<()> {
    let mut n = get(db, prefs, key)?;
    let state = current_state(db, account(prefs)?, text(&key["id"]))?;
    if state == "decision" {
        if hidden_by(prefs, &n).is_some() {
            return Ok(());
        }
        let mut items = show(db, text(&n["ready"]["id"])).into_iter().collect::<Vec<_>>();
        n["state"] = json!(state);
        let mut rows = Value::Array(vec![n]);
        project(&mut items, &mut rows);
        if rows[0]["state"] == "inbox" {
            return Ok(());
        }
    }
    ensure!(state == "inbox", "Notification moved. Refresh and try again.");
    Ok(())
}

// One IPC call and one local transaction, even for a large folder. The
// caller supplies the exact versions it saw, never a repository wildcard.
async fn done(db: &Connection, input: &Value, prefs: &Value) -> Result<()> {
    let login = account(prefs)?;
    let keys = input["items"].as_array().context("Expected notification keys")?;
    let undo = input["action"] == "undo-done";
    let sync = prefs["notificationDone"] == true;
    ensure!(!keys.is_empty() && (undo || input["action"] == "done"), "Invalid notification action");
    ensure!(
        input["account"] == login && input["sync"] == sync && scope(prefs).is_some(),
        "Notification settings changed. Try again."
    );
    ensure!(!undo || !sync, "Cannot undo Done on GitHub");
    let update = |conn: &Connection, key: &Value| -> Result<()> {
        let id = text(&key["id"]);
        let version = text(&key["version"]);
        if undo {
            // Newer activity, restores and reclassification win over Undo.
            conn.execute("UPDATE notification_threads SET state='inbox' WHERE account=? AND thread=? AND version=? AND state='done'",params![login,id,version])?;
        } else {
            check_inbox(conn, prefs, key)?;
            conn.execute("UPDATE notification_threads SET state='done', until_at=NULL WHERE account=? AND thread=? AND version=?",params![login,id,version])?;
        }
        Ok(())
    };
    if !sync {
        let tx = db.unchecked_transaction()?;
        for key in keys {
            update(&tx, key)?;
        }
        tx.commit()?;
        return Ok(());
    }
    // GitHub Done is per thread. Check the account once, serialize writes,
    // and persist each success before trying the next. Never hold a database
    // transaction across a network request.
    verify_user(prefs).await?;
    for key in keys {
        let id = text(&key["id"]);
        let _guard = lock(&format!("notification:{login}:{id}"))?;
        let current = settings(db)?;
        ensure!(
            account(&current)? == login
                && same_view(&current, prefs)
                && current["notificationDone"] == true,
            "Notification settings changed. Try again."
        );
        check_inbox(db, prefs, key)?;
        github::gh(&["api", "-X", "DELETE", &format!("notifications/threads/{id}")]).await?;
        let tx = db.unchecked_transaction()?;
        update(&tx, key)?;
        tx.commit()?;
    }
    Ok(())
}

fn mark_read(db: &Connection, login: &str, id: &str, version: &str) -> Result<()> {
    db.execute("UPDATE notification_threads SET document=json_set(document,'$.unread',json('false')) WHERE account=? AND thread=? AND version=?",params![login,id,version])?;
    Ok(())
}

pub(super) async fn act(db: &Connection, input: &Value) -> Result<()> {
    let prefs = settings(db)?;
    if input.get("items").is_some() {
        return done(db, input, &prefs).await;
    }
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
            mark_read(db, login, &id, text(&n["version"]))?;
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
        ensure!(hidden_by(&prefs, &n).is_none(), "Hidden notifications skip triage");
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
            && same_view(&latest, &before)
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
        let state = current_state(&tx, user, id)?;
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
