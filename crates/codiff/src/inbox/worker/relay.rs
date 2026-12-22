//! The relay only indicates which local subscriptions to reconcile with GitHub.
//! Credentials stay out of settings, snapshots, browser links and process arguments.
use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fmt::Write;
use std::process::Stdio;
use std::sync::LazyLock;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use uuid::Uuid;

use super::super::{now, save_settings, settings, validate_repo};

const DEFAULT_RELAY: &str = "https://codiff.dev";
const TABLE: &str = "CREATE TABLE IF NOT EXISTS inbox_relay (
    id INTEGER PRIMARY KEY CHECK(id=1),
    origin TEXT NOT NULL,
    token TEXT NOT NULL,
    cursor INTEGER NOT NULL DEFAULT 0,
    offered INTEGER NOT NULL DEFAULT 0,
    retry_after INTEGER NOT NULL DEFAULT 0
)";

struct Link {
    origin: String,
    token: String,
    cursor: i64,
    retry_after: i64,
}

fn validate_origin(value: &str) -> Result<&str> {
    static ORIGIN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(https?)://([a-zA-Z0-9][a-zA-Z0-9.-]*|\[::1\])(?::([0-9]{1,5}))?$").unwrap()
    });
    let value = value.trim_end_matches('/');
    let parts = ORIGIN
        .captures(value)
        .context("Use a relay origin without a path, query or credentials")?;
    ensure!(
        &parts[1] == "https" || matches!(&parts[2], "localhost" | "127.0.0.1" | "[::1]"),
        "Use HTTPS for a remote Inbox relay"
    );
    if let Some(port) = parts.get(3) {
        ensure!(port.as_str().parse::<u16>().is_ok_and(|n| n > 0), "Invalid relay port");
    }
    Ok(value)
}

fn load(db: &Connection) -> Result<Option<Link>> {
    db.execute_batch(TABLE)?;
    Ok(db
        .query_row(
            "SELECT origin,token,cursor,retry_after FROM inbox_relay WHERE id=1",
            [],
            |row| {
                Ok(Link {
                    origin: row.get(0)?,
                    token: row.get(1)?,
                    cursor: row.get(2)?,
                    retry_after: row.get(3)?,
                })
            },
        )
        .optional()?)
}

fn device_id(token: &str) -> String {
    let mut id = String::with_capacity(64);
    for byte in Sha256::digest(token.as_bytes()) {
        write!(id, "{byte:02x}").expect("writing to a String cannot fail");
    }
    id
}

pub async fn connect(db: &Connection, input: &Value) -> Result<Value> {
    let origin = match input.get("relayUrl") {
        None => DEFAULT_RELAY,
        Some(value) => validate_origin(value.as_str().context("Invalid relay origin")?)?,
    };
    let tx = db.unchecked_transaction()?;
    let token = if let Some(link) = load(&tx)? {
        ensure!(
            link.origin == origin,
            "Disconnect the previous Inbox relay before switching servers"
        );
        link.token
    } else {
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        tx.execute(
            "INSERT INTO inbox_relay(id,origin,token) VALUES(1,?1,?2)",
            params![origin, token],
        )?;
        save_settings(&tx, &json!({"connected":false,"relayUrl":origin}))?;
        token
    };
    tx.commit()?;
    let device = device_id(&token);
    let code = format!("{}-{}", &device[..4], &device[4..8]).to_ascii_uppercase();
    Ok(json!({"url":format!("{origin}/inbox/connect#{device}"),"code":code}))
}

// curl reads its headers and JSON from stdin. No user curlrc, redirects, diagnostic
// body or stderr, even on an error response from a self-hosted server.
async fn post(link: &Link, path: &str, body: &Value) -> Result<(u16, Vec<u8>)> {
    let origin = validate_origin(&link.origin)?;
    ensure!(
        link.token.len() == 64 && link.token.bytes().all(|b| b.is_ascii_hexdigit()),
        "Invalid Inbox device key"
    );
    let data = serde_json::to_string(&body.to_string())?;
    let config = format!(
        "header = \"Authorization: Bearer {}\"\nheader = \"Content-Type: application/json\"\ndata-binary = {data}\n",
        link.token
    );
    let mut command = Command::new("curl");
    command.args([
        "--disable",
        "--silent",
        "--globoff",
        "--connect-timeout",
        "5",
        "--max-time",
        "15",
        "--max-filesize",
        "65536",
        "--write-out",
        "%{http_code}",
        "--config",
        "-",
    ]);
    if origin.starts_with("http://") {
        command.args(["--noproxy", "*"]);
    }
    let mut child = command
        .arg(format!("{origin}/api/inbox/{path}"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("Cannot run curl for Codiff Inbox")?;
    child.stdin.take().context("Missing curl input")?.write_all(config.as_bytes()).await?;
    let mut response = child.wait_with_output().await?;
    ensure!(response.status.success() && response.stdout.len() >= 3, "Inbox relay unavailable");
    let status = response.stdout.split_off(response.stdout.len() - 3);
    let status = std::str::from_utf8(&status)?.parse()?;
    Ok((status, response.stdout))
}

pub async fn disconnect(db: &Connection) -> Result<()> {
    // Always revoke the local link, including while offline. A failed remote
    // revocation leaves an expiring digest that cannot authenticate by itself.
    let tx = db.unchecked_transaction()?;
    let link = load(&tx)?;
    tx.execute("DELETE FROM inbox_relay", [])?;
    save_settings(&tx, &json!({"connected":false,"relayUrl":null}))?;
    tx.commit()?;
    if let Some(link) = link {
        let _ = post(&link, "disconnect", &json!({})).await;
    }
    Ok(())
}

#[derive(Deserialize)]
struct Changes {
    changed: Vec<String>,
    denied: Vec<String>,
    cursor: i64,
    through: Option<i64>,
}

fn mark(db: &Connection, link: &Link, offered: Option<i64>, retry_after: i64) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    let count = tx.execute(
        "UPDATE inbox_relay SET offered=max(offered,?1),retry_after=?3 WHERE token=?2",
        params![offered.unwrap_or_default(), link.token, retry_after],
    )?;
    ensure!(count == 1, "Inbox device changed during sync");
    if settings(&tx)?["connected"] != offered.is_some() {
        save_settings(&tx, &json!({"connected":offered.is_some()}))?;
    }
    tx.commit()?;
    Ok(())
}

pub async fn changes(db: &Connection, repos: &[String]) -> Result<(Vec<String>, i64)> {
    let link = load(db)?.context("Inbox relay is not configured")?;
    for repo in repos {
        validate_repo(repo)?;
    }
    let mut changed = Vec::new();
    let mut cursor = link.cursor;
    let mut retry_after = link.retry_after;
    let retry_denied = now() >= retry_after;
    // Confirm the device link before sending repository names. The same
    // empty request lets a user pair before subscribing to anything.
    let probe = repos.is_empty() || settings(db)?["connected"] != true;
    let mut through = None;
    for chunk in probe.then_some(&repos[..0]).into_iter().chain(repos.chunks(100)) {
        let mut request = json!({"repos":chunk,"cursor":link.cursor});
        if let Some(bound) = through {
            request["through"] = json!(bound);
        }
        let (status, body) = post(&link, "changes", &request).await?;
        if status == 401 {
            mark(db, &link, None, 0)?;
            bail!("Inbox device is not connected");
        }
        ensure!(status == 200, "Inbox relay returned HTTP {status}");
        let response: Changes =
            serde_json::from_slice(&body).context("Invalid Inbox relay response")?;
        ensure!(response.cursor >= link.cursor, "Inbox relay cursor moved backwards");
        if chunk.is_empty() {
            continue;
        }
        // Each page uses the first read's upper bound. Otherwise a delivery
        // for page one during a later request could be skipped at ack.
        if repos.len() > 100 && through.is_none() {
            through = Some(response.through.context("Missing relay page boundary")?);
        }
        ensure!(
            through.is_none_or(|bound| response.cursor <= bound),
            "Invalid relay page boundary"
        );
        cursor = cursor.max(response.cursor);
        // Reconcile denied repositories locally. An untrusted relay must never
        // be able to add a new subscription or change the spelling of one.
        // Keep the ordinary local poll interval for repos without installation access.
        if retry_denied && !response.denied.is_empty() {
            retry_after = now() + 180;
        }
        for repo in
            response.changed.into_iter().chain(response.denied.into_iter().filter(|_| retry_denied))
        {
            if chunk.contains(&repo) && !changed.contains(&repo) {
                changed.push(repo);
            }
        }
    }
    mark(db, &link, Some(cursor), retry_after)?;
    Ok((changed, cursor))
}

pub fn acknowledge(db: &Connection, cursor: i64) -> Result<()> {
    db.execute("UPDATE inbox_relay SET cursor=?1 WHERE cursor < ?1 AND offered >= ?1", [cursor])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;

    fn db() -> Result<Connection> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE preferences(id INTEGER PRIMARY KEY,document TEXT NOT NULL)",
        )?;
        Ok(db)
    }

    #[test]
    fn relay_origins_are_pinned_to_https_or_loopback() {
        for origin in [
            "https://codiff.dev",
            "http://localhost:6002",
            "http://127.0.0.1",
            "http://[::1]:1234/",
        ] {
            assert!(validate_origin(origin).is_ok());
        }
        for origin in [
            "http://localhost.other.test",
            "https://host@elsewhere",
            "http://user@localhost",
            "https://host/path",
            "https://host?key=x",
            "file:///tmp",
            "http://localhost:65536",
            "https://host\n",
        ] {
            assert!(validate_origin(origin).is_err());
        }
    }

    #[tokio::test]
    async fn device_pairing_replay_and_revocation() -> Result<()> {
        let db = db()?;
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let url = format!("http://{}", listener.local_addr()?);
        let input = json!({"relayUrl":url});
        let linked = connect(&db, &input).await?;
        let link = load(&db)?.unwrap();
        assert_eq!(linked, connect(&db, &input).await?);
        assert!(connect(&db, &json!({})).await.is_err());
        assert!(!linked.to_string().contains(&link.token));
        assert!(!settings(&db)?.to_string().contains(&link.token));
        assert!(linked["url"].as_str().unwrap().ends_with(&device_id(&link.token)));
        let server = std::thread::spawn(move || {
            for (index, status) in [401, 200, 200, 200, 200, 200, 200].into_iter().enumerate() {
                let (socket, _) = listener.accept().unwrap();
                let mut io = BufReader::new(socket);
                let mut request = String::new();
                io.read_line(&mut request).unwrap();
                let path = if index == 6 { "disconnect" } else { "changes" };
                assert!(request.starts_with(&format!("POST /api/inbox/{path} ")));
                let (mut length, mut authorized) = (0, false);
                loop {
                    let mut line = String::new();
                    assert_ne!(io.read_line(&mut line).unwrap(), 0);
                    if line == "\r\n" {
                        break;
                    }
                    if let Some(value) = line.strip_prefix("Content-Length: ") {
                        length = value.trim().parse().unwrap();
                    }
                    authorized |= line.trim() == format!("Authorization: Bearer {}", link.token);
                }
                assert!(authorized);
                let mut body = vec![0; length];
                io.read_exact(&mut body).unwrap();
                let request: Value = serde_json::from_slice(&body).unwrap();
                if index != 6 {
                    assert_eq!(request["cursor"], if index >= 3 { 42 } else { 0 });
                }
                if index <= 1 {
                    assert_eq!(request["repos"], json!([]));
                }
                if index == 5 {
                    assert_eq!(request["through"], 45);
                }
                let reply = json!({
                    "changed": ["org/private","other/repo"],
                    "denied": ["org/local"],
                    "cursor": 42,
                    "through":45,
                })
                .to_string();
                write!(io.get_mut(),
                    "HTTP/1.1 {status} Response\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                    reply.len()).unwrap();
            }
        });
        let repos = vec!["org/private".into(), "org/local".into()];
        assert!(changes(&db, &repos).await.is_err());
        assert_eq!(settings(&db)?["connected"], false);
        assert_eq!(changes(&db, &repos).await?, (repos.clone(), 42));
        assert_eq!(settings(&db)?["connected"], true);
        assert_eq!(load(&db)?.unwrap().cursor, 0);
        acknowledge(&db, 43)?;
        assert_eq!(load(&db)?.unwrap().cursor, 0);
        acknowledge(&db, 42)?;
        assert_eq!(changes(&db, &repos).await?, (vec!["org/private".to_owned()], 42));
        let many = (0..101).map(|i| format!("org/repo{i}")).collect::<Vec<_>>();
        assert_eq!(changes(&db, &many).await?, (vec![], 42));
        disconnect(&db).await?;
        assert_eq!(settings(&db)?["connected"], false);
        assert!(load(&db)?.is_none());
        server.join().unwrap();
        Ok(())
    }
}
