//! Local Codex conversation bindings and bounded history lookup for reviews.
use super::*;
use rusqlite::OptionalExtension;
use std::path::Path;
#[cfg(unix)]
use std::path::PathBuf;
use tokio::io::{AsyncBufReadExt, BufReader};

#[cfg(unix)]
fn home() -> Result<PathBuf> {
    std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|p| p.join(".codex")))
        .context("Cannot locate Codex home")
}

pub(super) fn executable() -> std::ffi::OsString {
    // The macOS sandbox can block Codex from re-executing its ~/.local/bin
    // symlink. Preserve the original name for shims that dispatch on argv[0].
    #[cfg(target_os = "macos")]
    if let Some(path) = crate::agent::locate(crate::agent::Agent::Codex)
        && path.is_absolute()
        && let Ok(binary) = path.canonicalize()
        && binary != path
        && binary.file_name() == path.file_name()
    {
        return binary.into_os_string();
    }
    std::env::var_os("CODIFF_CODEX_PATH").unwrap_or_else(|| "codex".into())
}

fn response(msg: &Value, id: u64) -> Result<Option<Value>> {
    if msg["id"] != id || msg["method"].is_string() {
        return Ok(None);
    }
    if let Some(reason) = msg["error"]["message"].as_str() {
        bail!("Codex: {}", reason.chars().take(250).collect::<String>());
    }
    Ok(Some(msg["result"].clone()))
}

fn init() -> Value {
    json!({"id":1,"method":"initialize","params":{"clientInfo":{
        "name":"codiff","title":"Codiff","version":env!("CARGO_PKG_VERSION")}}})
}

// Query the desktop daemon itself when available. A separate stdio server
// cannot see another process's active turn. Never treat a broken connection
// to a running server as proof that the thread is idle.
#[cfg(unix)]
async fn desktop(socket: tokio::net::UnixStream, request: &Value) -> Result<Value> {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::{client_async, tungstenite::Message};
    // The URI supplies the WebSocket Host header only. All traffic stays on
    // the already-connected local Unix socket.
    let (mut ws, _) = client_async("ws://localhost/", socket).await?;
    for (id, data) in [(1, init()), (2, request.clone())] {
        ws.send(Message::text(data.to_string())).await?;
        while let Some(frame) = ws.next().await {
            let Message::Text(text) = frame? else { continue };
            if let Some(result) = response(&serde_json::from_str(&text)?, id)? {
                if id == 2 {
                    let _ = ws.close(None).await;
                    return Ok(result);
                }
                ws.send(Message::text(r#"{"method":"initialized","params":{}}"#)).await?;
                break;
            }
        }
    }
    bail!("Codex disconnected")
}

async fn rpc_inner(request: &Value) -> Result<Value> {
    #[cfg(unix)]
    {
        use std::io::ErrorKind;
        let path = home()?.join("app-server-control/app-server-control.sock");
        // Codex uses a short symlink target to fit the macOS socket limit.
        let stream = match path.canonicalize() {
            Ok(path) => tokio::net::UnixStream::connect(path).await,
            Err(e) => Err(e),
        };
        match stream {
            Ok(stream) => return desktop(stream, request).await,
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => {}
            Err(e) => return Err(e.into()),
        }
    }
    let mut cmd = Command::new(executable());
    cmd.args(["app-server", "--stdio"])
        .current_dir(std::env::temp_dir())
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = cmd.spawn().context("Could not start Codex app server")?;
    let mut input = child.stdin.take().context("Missing Codex input")?;
    let mut output = BufReader::new(child.stdout.take().context("Missing Codex output")?).lines();
    input.write_all(format!("{}\n", init()).as_bytes()).await?;
    let mut id = 1;
    while let Some(line) = output.next_line().await? {
        if let Some(value) = response(&serde_json::from_str(&line)?, id)? {
            if id == 2 {
                return Ok(value);
            }
            input.write_all(b"{\"method\":\"initialized\",\"params\":{}}\n").await?;
            input.write_all(format!("{request}\n").as_bytes()).await?;
            id = 2;
        }
    }
    bail!("Codex disconnected")
}

async fn rpc(method: &str, params: Value) -> Result<Value> {
    timeout(Duration::from_secs(12), rpc_inner(&json!({"method":method,"params":params,"id":2})))
        .await
        .context("Codex thread lookup timed out")?
}

fn title(t: &Value) -> String {
    t["name"]
        .as_str()
        .filter(|n| !n.trim().is_empty())
        .or_else(|| t["preview"].as_str().and_then(|p| p.lines().next()))
        .filter(|n| !n.trim().is_empty())
        .unwrap_or("Untitled thread")
        .chars()
        .take(120)
        .collect()
}

fn is_parent(t: &Value) -> bool {
    t["ephemeral"] != true
        && t["parentThreadId"].is_null()
        && matches!(t["source"].as_str(), Some("cli" | "vscode" | "appServer" | "exec"))
        && t["id"].as_str().is_some_and(valid_id)
}

// Include Codiff's named conversations when reconnecting. Other headless
// tasks (including unrelated automated runs) don't belong in this picker.
fn selectable(t: &Value) -> bool {
    t["source"] != "exec" || t["name"].as_str().is_some_and(|s| s.ends_with(" PR reviews"))
}

pub(super) fn valid_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|u| u.hyphenated().to_string() == id)
}

fn repo(input: &Value) -> Result<&str> {
    let name = input["repo"].as_str().context("Missing repository")?;
    validate_repo(name)?;
    Ok(name)
}

fn params() -> Value {
    json!({"sourceKinds":["cli","vscode","appServer","exec"],"modelProviders":[],
      "useStateDbOnly":true,"archived":false,"sortKey":"updated_at"})
}

pub(super) async fn list(db: &Connection, input: &Value) -> Result<Value> {
    let repo = repo(input)?;
    let dir: Option<String> = db
        .query_row("SELECT path FROM subscriptions WHERE repo=?1", [repo], |r| r.get(0))
        .optional()?
        .flatten();
    let mut args = params();
    args["limit"] = json!(75);
    // Codex searchTerm is case sensitive on some local indexes. Match
    // the same titles the picker displays, including fallback names.
    let query = input["query"].as_str().unwrap_or("").trim().to_lowercase();
    args["cursor"] = input["cursor"].clone();
    let mut rows = Vec::new();
    // Bound work per request even when an account has many headless tasks.
    for _ in 0..5 {
        let mut result = rpc("thread/list", args.clone()).await?;
        let data = result["data"].as_array_mut().context("Invalid Codex thread list")?;
        rows.extend(data.drain(..).filter(|t| {
            is_parent(t)
                && selectable(t)
                && (query.is_empty()
                    || title(t).to_lowercase().contains(&query)
                    || t["cwd"].as_str().unwrap_or("").to_lowercase().contains(&query))
        }));
        args["cursor"] = result["nextCursor"].take();
        if !args["cursor"].is_string() || rows.len() >= 25 {
            break;
        }
    }
    rows.sort_by_key(|t| {
        let cwd = t["cwd"].as_str().unwrap_or("");
        let origin = t["gitInfo"]["originUrl"]
            .as_str()
            .unwrap_or("")
            .trim_end_matches('/')
            .trim_end_matches(".git");
        !(dir.as_deref() == Some(cwd)
            || ["git@github.com:", "https://github.com/", "ssh://git@github.com/"].iter().any(
                |prefix| origin.strip_prefix(prefix).is_some_and(|r| r.eq_ignore_ascii_case(repo)),
            )
            || Path::new(cwd).file_name().is_some_and(|n| {
                n.to_string_lossy().eq_ignore_ascii_case(repo.split_once('/').unwrap().1)
            }))
    });
    let threads: Vec<_> = rows
        .iter()
        .map(|t| {
            json!({
                "id": t["id"],
                "name": title(t),
                "cwd": t["cwd"].as_str().unwrap_or(""),
                "updatedAt": t["updatedAt"].as_i64().unwrap_or_default()
            })
        })
        .collect();
    let mut response = json!({"threads":threads});
    if args["cursor"].is_string() {
        response["cursor"] = args["cursor"].take();
    }
    Ok(response)
}

pub(super) async fn recent_turns(id: &str) -> Result<Value> {
    ensure!(valid_id(id), "Invalid Codex thread ID");
    let page = rpc(
        "thread/turns/list",
        json!({"threadId":id,"limit":6,
        "itemsView":"summary"}),
    )
    .await?;
    ensure!(page["data"].is_array(), "Missing Codex history");
    Ok(page)
}

async fn lookup(id: &str) -> Result<Value> {
    ensure!(valid_id(id), "Invalid Codex thread ID");
    let mut args = params();
    args["includedThreadIds"] = json!([id]);
    let data = rpc("thread/list", args).await?;
    let t = data["data"]
        .as_array()
        .and_then(|rows| rows.iter().find(|t| t["id"] == id && is_parent(t)))
        .context("Review thread unavailable. Reconnect it in Subscriptions.")?;
    Ok(t.clone())
}

pub(super) fn repo_lock(repo: &str) -> Result<File> {
    lock(&format!("review-thread:{}", repo.to_ascii_lowercase()))
}

pub(super) async fn acquire(db: &Connection, repo: &str) -> Result<Option<File>> {
    let guard = match repo_lock(repo) {
        Ok(g) => g,
        Err(e)
            if matches!(
                e.downcast_ref::<std::fs::TryLockError>(),
                Some(std::fs::TryLockError::WouldBlock)
            ) =>
        {
            return Ok(None);
        }
        Err(e) => return Err(e),
    };
    if let Some(id) = triage::bound_thread(db, repo)?
        && idle_thread(&id).await?.is_none()
    {
        return Ok(None);
    }
    Ok(Some(guard))
}

// Desktop can keep a writer open even after its last turn completed. A
// leftover file is fine. Only contention matters. Release our shared lock
// immediately and let Codex arbitrate the race at resume.
#[cfg(unix)]
fn has_writer(id: &str) -> Result<bool> {
    use std::io::ErrorKind;
    ensure!(valid_id(id), "Invalid Codex thread ID");
    let path = home()?.join("thread-writer-locks").join(format!("{id}.lock"));
    let file = match File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    match file.try_lock_shared() {
        Ok(()) => Ok(false),
        Err(std::fs::TryLockError::WouldBlock) => Ok(true),
        Err(std::fs::TryLockError::Error(e)) => Err(e.into()),
    }
}

pub(super) async fn idle_thread(id: &str) -> Result<Option<Value>> {
    #[cfg(unix)]
    if has_writer(id)? {
        return Ok(None);
    }
    let t = lookup(id).await?;
    let idle = match t["status"]["type"].as_str() {
        Some("active") => false,
        Some("idle") => true,
        Some("notLoaded") => {
            // A different desktop process can own the live turn. Its incomplete
            // on-disk turn can appear interrupted until it writes a completion.
            // Ask for only the latest header, without messages or tool results.
            let page =
                rpc("thread/turns/list", json!({"threadId":id,"limit":1,"itemsView":"notLoaded"}))
                    .await?;
            let turns = page["data"].as_array().context("Missing Codex turn status")?;
            let Some(last) = turns.first() else { return Ok(Some(t)) };
            match last["status"].as_str() {
                Some("inProgress") => false,
                Some("completed" | "failed") => true,
                // Allow abandoned sessions to recover after a quiet period.
                Some("interrupted") => {
                    last["completedAt"].is_number()
                        || t["updatedAt"].as_i64().is_some_and(|updated| updated < now() - 1200)
                }
                _ => bail!("Codex could not confirm that the review thread is idle"),
            }
        }
        _ => bail!("Codex could not confirm that the review thread is idle"),
    };
    Ok(idle.then_some(t))
}

pub(super) async fn connect(db: &Connection, input: &Value, create: bool) -> Result<()> {
    let repo = repo(input)?;
    let _guard = repo_lock(repo).context("Wait for the current review to finish")?;
    let id = input.get("threadId").context("Specify a thread ID or new")?;
    let chosen = match id.as_str() {
        Some("new") => None,
        None if id.is_null() => None,
        Some(id) => {
            let thread = lookup(id).await?;
            ensure!(selectable(&thread), "Select a visible Codex conversation");
            Some((id, title(&thread)))
        }
        None => bail!("Invalid thread ID"),
    };
    let tx = rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)?;
    if create {
        subscribe(&tx, repo, input["path"].as_str())?;
    }
    ensure!(
        tx.query_row("SELECT EXISTS(SELECT 1 FROM subscriptions WHERE repo=?1)", [repo], |r| r
            .get::<_, bool>(
            0
        ))?,
        "Not subscribed to {repo}"
    );
    if let Some((id, name)) = chosen {
        ensure!(
            !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM review_threads WHERE thread_id=?1 AND repo<>?2)",
                (id, repo),
                |r| r.get::<_, bool>(0)
            )?,
            "Already connected to a different repository"
        );
        tx.execute(
            "INSERT INTO review_threads(repo,thread_id,name) VALUES (?1,?2,?3)
            ON CONFLICT(repo) DO UPDATE SET thread_id=excluded.thread_id,name=excluded.name",
            (repo, id, name),
        )?;
    } else {
        tx.execute("DELETE FROM review_threads WHERE repo=?1", [repo])?;
    }
    tx.commit()?;
    Ok(())
}

pub(super) fn remember(db: &Connection, repo: &str, id: &str) -> Result<()> {
    let tx = rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT INTO review_threads(repo,thread_id,name) VALUES (?1,?2,?3)",
        (repo, id, format!("{repo} PR reviews")),
    )?;
    tx.execute("UPDATE jobs SET document=json_set(document,'$.threadId',?1)
        WHERE id LIKE 'discuss:%' AND json_extract(document,'$.threadId') IS NULL
        AND json_extract(document,'$.status')='queued' AND json_extract(document,'$.repo')=?2 COLLATE NOCASE",(id,repo))?;
    tx.commit()?;
    Ok(())
}

pub(super) async fn name(repo: &str, id: &str) {
    if let Err(error) =
        rpc("thread/name/set", json!({"threadId":id,"name":format!("{repo} PR reviews")})).await
    {
        eprintln!("Could not name the Codex review thread: {error}");
    }
}

#[derive(Debug)]
pub(super) struct Busy;
impl std::error::Error for Busy {}
impl std::fmt::Display for Busy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Codex thread is busy")
    }
}
