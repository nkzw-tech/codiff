//! Record a review performed in the caller's own conversation. No thread
//! acquisition, agent invocation or GitHub write belongs on this path.
use super::*;
use rusqlite::params;

const MAX_AGE: i64 = 86400;

pub(super) fn thread() -> Option<String> {
    std::env::var("CODEX_THREAD_ID").ok().filter(|id| threads::valid_id(id))
}

fn revision(item: &Value) -> Value {
    json!({
        "headSha":item["headSha"], "baseSha":item["baseSha"], "baseRef":item["baseRef"],
        "activity":item["activity"], "viewerReview":item["viewerReview"],
        "reviewedAt":item["reviewedAt"], "reviews":item["reviewHistory"].as_array().map_or(0,Vec::len)
    })
}

pub(super) fn target(db: &Connection, input: &Value) -> Result<Value> {
    let id = input["id"].as_str().context("Expected owner/repo#number")?;
    let head = input["headSha"].as_str().context("Expected --head-sha")?;
    let item = show(db, id)?;
    ensure!(item["headSha"] == head, "Head changed. Refresh the PR and review the current head");
    ensure!(reviewable(&item) && item["queued"] != true, "Review requires an active pull request");
    Ok(item)
}

// Only the command line can supply an executable. Never interpret a command
// from review JSON, a discussion, or any other PR content.
pub(in crate::inbox) async fn verify(
    db: &Connection,
    input: &Value,
    args: &[String],
) -> Result<Value> {
    let item = target(db, input)?;
    let id = item["id"].as_str().context("Missing PR")?;
    let head = item["headSha"].as_str().context("Missing head")?;
    let (program, argv) = args.split_first().context("Pass a focused test after --")?;
    ensure!(
        !inspection_command(program),
        "Run a test or behavioral probe, not an inspection command"
    );
    let root = repository::checkout_root().await?;
    repository::check_checkout(&root, head).await?;
    let lines = repository::checkout_lines(&root, &item).await?;
    // Older chat prompts go straight to verify without an explicit begin.
    if let Some(owner) = thread() {
        handoff::mark_verifying(db, &item, &owner)?;
    }
    let status = Command::new(program)
        .args(argv)
        .env("CODIFF_VERIFY", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::from(std::io::stderr()))
        .kill_on_drop(true)
        .status()
        .await
        .context("Could not start verification command")?;
    ensure!(status.success(), "Verification failed ({status}). No evidence recorded");
    repository::check_checkout(&root, head).await?;
    let token = uuid::Uuid::new_v4().to_string();
    let command = args.join(" ").chars().take(1000).collect::<String>();
    let doc = json!({"revision":revision(&item),"thread":thread(),"command":command,"lines":lines});
    let tx = db.unchecked_transaction()?;
    tx.execute("DELETE FROM review_probes WHERE created_at < ?1", [now() - MAX_AGE])?;
    tx.execute(
        "INSERT INTO review_probes(token,item_id,created_at,document) VALUES(?1,?2,?3,?4)",
        params![token, id, now(), doc.to_string()],
    )?;
    tx.commit()?;
    Ok(json!({"id":id,"headSha":head,"verificationId":token}))
}

fn assessment(db: &Connection, item: &Value, result: &Value) -> Result<Assessment> {
    let verdict = result["verdict"].as_str().context("Missing verdict")?;
    let findings = result["findings"].as_array().context("Missing findings array")?;
    ensure!(matches!(verdict, "ready" | "feedback" | "decision"), "Unknown verdict");
    ensure!(
        result["complete"].is_boolean() && (verdict != "ready" || result["complete"] == true),
        "Ready requires a complete review"
    );
    ensure!(
        result["explanation"].as_str().is_some_and(|s| !s.trim().is_empty()),
        "Missing explanation"
    );
    ensure!(result["summary"].as_str().is_some_and(|s| !s.trim().is_empty()), "Missing summary");
    let thread = thread();
    let (probe, lines) = if let Some(token) = result["verificationId"].as_str() {
        let raw: String = db.query_row(
            "SELECT document FROM review_probes WHERE token=?1 AND item_id=?2 AND created_at>=?3",
            params![token, item["id"].as_str(), now() - MAX_AGE],
            |row| row.get(0)
        ).optional()?.context("Missing, expired or consumed verification. Run codiff inbox verify")?;
        let mut doc: Value = serde_json::from_str(&raw)?;
        ensure!(
            doc["thread"] == json!(thread) && doc["revision"] == revision(item),
            "Verification belongs to another thread or revision. Recheck the PR"
        );
        ensure!(
            result["verification"].as_str().is_some_and(|s| !s.trim().is_empty()),
            "Describe the verification result"
        );
        (
            Some(doc["command"].as_str().context("Missing verification command")?.to_owned()),
            serde_json::from_value(doc["lines"].take())?,
        )
    } else {
        ensure!(
            verdict == "decision" && result["complete"] == false,
            "Run codiff inbox verify first and include verificationId"
        );
        ensure!(
            result["baseSha"] == item["baseSha"] && result["activity"] == item["activity"],
            "Include the reviewed baseSha and activity for an unverified decision"
        );
        (None, Default::default())
    };
    ensure!(
        (verdict == "feedback") != findings.is_empty()
            && findings.iter().all(|f| valid_finding(f, &lines)),
        "Feedback requires findings with titles, bodies and valid changed file locations. Other verdicts require []"
    );
    let location = &result["decisionLocation"];
    ensure!(
        location.is_null()
            || (location["path"] == "" && location["line"] == 0)
            || (verdict == "decision" && valid_location(location, &lines)),
        "Invalid decision location"
    );
    Ok(Assessment {
        agent: thread.as_ref().map(|_| "codex"),
        result: result.clone(),
        thread,
        probe,
        lines,
        run: None,
    })
}

pub(in crate::inbox::worker) async fn record(db: &Connection, input: &Value) -> Result<Value> {
    let item = target(db, input)?;
    let id = item["id"].as_str().context("Missing PR")?;
    let _guard = lock(&format!("triage:{}", id.to_lowercase()))?;
    let review = assessment(db, &item, input)?;
    let live = github::current(db, id).await?;
    let tx = rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)?;
    let fresh = target(&tx, input)?;
    ensure!(revision(&fresh) == revision(&item), "PR changed during review");
    let key = format!("review:{id}");
    if let Some(active) = active_job(&tx, &key)? {
        ensure!(
            active["status"] == "queued" && github::same_revision(&fresh, &active),
            "A review is running or queued for a different revision"
        );
        if in_thread(&active, now()) {
            ensure!(
                active["inlineThreadId"].as_str() == review.thread.as_deref()
                    && bound_thread(&tx, github::split_id(id)?.0)? == review.thread,
                "Review belongs to a different conversation"
            );
        }
    }
    if let Some(token) = input["verificationId"].as_str() {
        ensure!(
            tx.execute("DELETE FROM review_probes WHERE token=?1", [token])? == 1,
            "Verification already consumed"
        );
    }
    let verdict = save_review(&tx, &item, live, review)?;
    report(&tx, &key, &format!("Review {id}"), Some(id), "done", None)?;
    let saved = show(&tx, id)?;
    tx.commit()?;
    Ok(json!({"id":id,"headSha":saved["headSha"],"verdict":verdict,"status":saved["status"],
        "reviewedAt":saved["reviewedAt"],"reviewComplete":saved["reviewComplete"]}))
}
