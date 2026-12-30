//! Shared Inbox operations. Neither a UI nor the webhook receiver is needed for
//! local reads. Only this worker performs remote operations.
mod github;
pub(super) mod notifications;
mod relay;
mod service;
mod threads;
mod triage;
pub(super) use github::{classify, read_gh as gh, split_id};
pub(super) use triage::{automatic_review_after, verify};

use super::{
    job, now, patch_revision, save_settings, settings, show, snapshot, subscribe, upsert,
    validate_repo, visible,
};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{fs::File, process::Stdio, time::Duration};
use tokio::{
    io::AsyncWriteExt,
    process::Command,
    time::{sleep, timeout},
};

async fn output(cmd: Command, seconds: u64) -> Result<String> {
    pipe(cmd, "", seconds).await
}
async fn pipe(mut cmd: Command, input: &str, seconds: u64) -> Result<String> {
    let name = cmd.as_std().get_program().to_string_lossy().into_owned();
    let mut child = cmd
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("Could not start {name}"))?;
    let mut stdin = child.stdin.take().context("Missing subprocess input")?;
    let result = timeout(Duration::from_secs(seconds), async {
        let send = async move {
            stdin.write_all(input.as_bytes()).await?;
            drop(stdin);
            Ok::<_, std::io::Error>(())
        };
        let (written, exit) = tokio::join!(send, child.wait_with_output());
        let exit = exit?;
        ensure!(
            exit.status.success(),
            "{name}: {}",
            String::from_utf8_lossy(&exit.stderr).trim().chars().take(500).collect::<String>()
        );
        written?;
        Ok::<_, anyhow::Error>(String::from_utf8(exit.stdout)?)
    })
    .await
    .with_context(|| format!("{name} timed out"))??;
    Ok(result)
}

fn lock(name: &str) -> Result<File> {
    use sha2::{Digest, Sha256};
    let path = crate::config::home().context("Missing config directory")?.join("inbox-locks");
    std::fs::create_dir_all(&path)?;
    let f = File::options().create(true).append(true).open(
        path.join(Sha256::digest(name).iter().map(|b| format!("{b:02x}")).collect::<String>()),
    )?;
    f.try_lock().with_context(|| format!("Inbox operation already running: {name}"))?;
    Ok(f)
}
fn report(
    db: &Connection,
    id: &str,
    label: &str,
    item: Option<&str>,
    status: &str,
    error: Option<&str>,
) -> Result<()> {
    let mut record = json!({"id":id,"label":label,"updatedAt":now(),"status":status});
    if let Some(id) = item {
        record["itemId"] = json!(id);
    }
    if let Some(msg) = error {
        record["error"] = json!(msg);
    }
    job(db, &record)
}
fn repositories(db: &Connection) -> Result<Vec<String>> {
    let mut stmt = db.prepare("SELECT repo FROM subscriptions ORDER BY repo")?;
    Ok(stmt.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
}
async fn sync(db: &Connection, repos: &[String], mut completed: impl FnMut(&str)) -> Result<()> {
    let _guard = lock("sync")?;
    let mut errors = vec![];
    for repo in repos {
        let id = format!("sync:{repo}");
        let label = format!("Sync {repo}");
        report(db, &id, &label, None, "running", None)?;
        match github::sync_repo(db, repo).await {
            Ok(()) => {
                report(db, &id, &label, None, "done", None)?;
                completed(repo);
            }
            Err(err) => {
                let msg = format!("{err:#}");
                report(db, &id, &label, None, "error", Some(&msg))?;
                errors.push(format!("{repo}: {msg}"));
            }
        }
    }
    ensure!(errors.is_empty(), "{}", errors.join("\n"));
    Ok(())
}

// Each successful sync reads the entire repository. A failed subscription
// must not force every other repository through the 30-second retry loop.
#[derive(Default)]
struct SyncSchedule {
    refreshed: std::collections::HashMap<String, (i64, Option<i64>)>,
}

impl SyncSchedule {
    fn select(&mut self, repos: &[String], relay: Option<&relay::Batch>, at: i64) -> Vec<String> {
        self.refreshed.retain(|repo, _| repos.contains(repo));
        let mut selected = vec![];
        for repo in repos {
            if let Some(&(last, done)) = self.refreshed.get(repo) {
                let interval = if relay.is_some_and(|batch| batch.webhooks.contains(repo)) {
                    900
                } else {
                    180
                };
                let changed = relay.is_some_and(|batch| {
                    batch.changed.contains(repo) && (done != Some(batch.cursor) || at - last >= 180)
                });
                if !changed && at - last < interval {
                    continue;
                }
            }
            // Leave failures due even if the next relay read has no wakeup.
            self.refreshed.remove(repo);
            selected.push(repo.clone());
        }
        selected
    }
}

/// Relay wakeups reduce GitHub polling. Reconcile even with a healthy relay
/// because webhooks can be lost. Ack only after all requested reads succeeded.
async fn watch(db: &Connection) -> Result<()> {
    let mut schedule = SyncSchedule::default();
    loop {
        let prefs = settings(db)?;
        if prefs["enabled"] == true && prefs["paused"] != true {
            let repos = repositories(db)?;
            let configured = prefs["relayUrl"].is_string();
            if !configured {
                db.execute("DELETE FROM webhook_repositories", [])?;
                db.execute("DELETE FROM jobs WHERE id='relay'", [])?;
            }
            // Let a newly paired device confirm the link before it has subscriptions.
            let poll = configured && (!repos.is_empty() || prefs["connected"] != true);
            let relay = if poll {
                match relay::changes(db, &repos).await {
                    Ok(batch) => {
                        db.execute("DELETE FROM jobs WHERE id='relay'", [])?;
                        Some(batch)
                    }
                    Err(error) => {
                        db.execute("DELETE FROM webhook_repositories", [])?;
                        if prefs["connected"] == true {
                            report(
                                db,
                                "relay",
                                "Local polling",
                                None,
                                "error",
                                Some(&error.to_string()),
                            )?;
                        }
                        None
                    }
                }
            } else {
                None
            };
            let selected = schedule.select(&repos, relay.as_ref(), now());
            let cursor = relay.as_ref().map(|batch| batch.cursor);
            if !selected.is_empty()
                && let Err(error) = sync(db, &selected, |repo| {
                    schedule.refreshed.insert(repo.to_owned(), (now(), cursor));
                })
                .await
            {
                report(db, "daemon", "Sync failed", None, "error", Some(&error.to_string()))?;
                sleep(Duration::from_secs(30)).await;
                continue;
            }
            if let Some(batch) = relay {
                relay::acknowledge(db, batch.cursor)?;
            }
            // Cursor equality only suppresses replay while retrying a failed
            // batch. A denied repository can be due again with the same cursor.
            for (_, cursor) in schedule.refreshed.values_mut() {
                *cursor = None;
            }
        }
        let label = if prefs["paused"] == true {
            "Paused"
        } else if schedule.refreshed.is_empty() {
            "Listening"
        } else {
            "Inbox running"
        };
        report(db, "daemon", label, None, "running", None)?;
        sleep(Duration::from_secs(15)).await;
    }
}

async fn review_loop(db: &Connection) -> Result<()> {
    loop {
        triage::schedule_due(db)?;
        triage::drain(db).await?;
        sleep(Duration::from_secs(5)).await;
    }
}

pub async fn run(db: &Connection, verb: &str, input: Value) -> Result<Value> {
    let id = || input["id"].as_str().context("Expected owner/repo#number");
    match verb {
        "sync" => {
            sync(db, &repositories(db)?, |_| {}).await?;
            if settings(db)?["notificationScope"].is_string() {
                notifications::sync(db, false).await?;
            }
        }
        "notifications" => {
            let mut rows = notifications::list(db, &settings(db)?, false)?;
            let mut items = rows
                .as_array()
                .into_iter()
                .flatten()
                .filter(|n| n["state"] == "decision")
                .filter_map(|n| show(db, n["ready"]["id"].as_str()?).ok())
                .collect::<Vec<_>>();
            notifications::project(&mut items, &mut rows);
            return Ok(rows);
        }
        "notification-sync" => notifications::sync(db, input["automatic"] == true).await?,
        "notification-apply" => notifications::apply_prompt(db, &input).await?,
        "notification-preview" => return notifications::preview(db, &input).await,
        "notification-thread" => return notifications::conversation(db, &input).await,
        "notification-action" => notifications::act(db, &input).await?,
        "review-threads" => return threads::list(db, &input).await,
        "subscribe" | "set-review-thread" => {
            threads::connect(db, &input, verb == "subscribe").await?
        }
        "repositories" => return github::repositories(input["query"].as_str().unwrap_or("")).await,
        "checks" => return github::current(db, id()?).await,
        "set-checkout" => github::set_checkout(db, &input).await?,
        "open" => return github::checkout(db, id()?, &input).await,
        "retry-failed" => {
            let _guard = lock(&format!("action:{}", id()?.to_ascii_lowercase()))?;
            let head = input["headSha"].as_str().context("Expected --head-sha")?;
            return github::retry_failed(db, id()?, head).await;
        }
        "merge" | "review" => {
            let _guard = lock(&format!("action:{}", id()?.to_ascii_lowercase()))?;
            github::act(db, verb, &input, id()?).await?;
        }
        "start" | "stop" => {
            service::set(db, verb == "start", input["initialReview"].as_str()).await?
        }
        "daemon" => {
            let _guard = lock("daemon")?;
            report(db, "daemon", "Starting", None, "running", None)?;
            // Keep the three long-lived loops out of every Inbox command's future.
            // Even a local TUI review can open Inbox on the Windows main thread.
            tokio::try_join!(
                Box::pin(watch(db)),
                Box::pin(review_loop(db)),
                Box::pin(notifications::watch(db)),
            )?;
        }
        "connect" => return relay::connect(db, &input).await,
        "disconnect" => relay::disconnect(db).await?,
        "queue-reviews" => triage::enqueue(db, &input)?,
        "review-in-thread" => triage::handoff::send(db, &input).await?,
        "begin-review" => return triage::handoff::begin(db, &input),
        "drain-reviews" => triage::drain(db).await?,
        "record-review" => return triage::record(db, &input).await,
        "triage" => triage::review(db, id()?).await?,
        "discuss" => {
            return triage::discuss(db, id()?, input["body"].as_str().context("Missing message")?)
                .await;
        }
        _ => bail!("Unknown inbox command: {verb}"),
    }
    snapshot(db)
}

#[cfg(test)]
mod schedule_tests {
    use super::*;

    #[test]
    fn only_failed_repositories_are_due_on_retry() {
        let mut schedule = SyncSchedule::default();
        let repos = vec!["org/a".to_owned(), "org/b".to_owned()];
        assert_eq!(schedule.select(&repos, None, 0), repos);
        schedule.refreshed.insert(repos[0].clone(), (0, None));
        assert_eq!(schedule.select(&repos, None, 30), repos[1..]);
        schedule.refreshed.insert(repos[1].clone(), (30, None));
        assert!(schedule.select(&repos, None, 179).is_empty());
        assert_eq!(schedule.select(&repos, None, 180), repos[..1]);
        assert!(schedule.select(&[], None, 181).is_empty());
        assert_eq!(schedule.select(&repos, None, 182), repos);
    }

    #[test]
    fn newer_relay_delivery_always_wakes_a_previously_successful_repo() {
        let mut schedule = SyncSchedule::default();
        let repos = vec!["org/a".to_owned(), "org/b".to_owned()];
        let mut batch = relay::Batch {
            cursor: 100,
            changed: repos.iter().cloned().collect(),
            webhooks: repos[..1].iter().cloned().collect(),
        };
        schedule.refreshed.insert(repos[0].clone(), (10, Some(100)));
        assert_eq!(schedule.select(&repos, Some(&batch), 40), repos[1..]);
        batch.cursor = 101;
        assert_eq!(schedule.select(&repos, Some(&batch), 70), repos);
        batch.changed.clear();
        schedule.refreshed.insert(repos[1].clone(), (0, None));
        schedule.refreshed.insert(repos[0].clone(), (0, None));
        assert!(schedule.select(&repos, Some(&batch), 179).is_empty());
        assert_eq!(schedule.select(&repos, Some(&batch), 180), repos[1..]);
        assert!(schedule.select(&repos[..1], Some(&batch), 899).is_empty());
        assert_eq!(schedule.select(&repos[..1], Some(&batch), 900), repos[..1]);
    }
}
