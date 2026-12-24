//! Public CLI, private SQLite store and an isolated fake GitHub. No network.
#![cfg(unix)]
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::PermissionsExt,
    process::{Command, Output, Stdio},
};
use tempfile::TempDir;
struct Fixture(TempDir);
impl Fixture {
    fn new() -> Self {
        let t = Self(tempfile::tempdir().unwrap());
        let gh = t.0.path().join("gh");
        fs::write(&gh,r#"#!/bin/sh
echo "$@" >> "$CODIFF_CONFIG_DIR/calls"
case "$*" in
 "api user --jq .login") echo tester;;
 "api user --include"*)
   if [ -f "$HOME/switched" ]; then printf 'HTTP/2.0 200 OK\n\r\n{"login":"elsewhere"}';exit;fi
   case "$*" in *'If-None-Match: "tester"') printf 'HTTP/2.0 304 Not Modified\n\r\n';echo 'gh: HTTP 304' >&2;exit 1;;esac
   printf 'HTTP/2.0 200 OK\nETag: "tester"\r\n\r\n{"login":"tester"}';;
 "api notifications?"*"is_done=true"*)
   printf 'HTTP/2.0 200 OK\n\r\n'
   if [ -f "$HOME/done" ]; then /bin/cat "$HOME/done";else echo '[]';fi;;
 "api notifications?"*)
   if [ -f "$HOME/empty" ]; then
      case "$*" in
       *'If-None-Match: "empty"') printf 'HTTP/2.0 304 Not Modified\n\r\n';echo 'gh: HTTP 304' >&2;exit 1;;
       *) printf 'HTTP/2.0 200 OK\nETag: "empty"\r\n\r\n[]';exit;;
      esac
   fi
   case "$*" in *'If-Modified-Since: Thu, 01 Jan 2026 12:34:56 GMT')
     if [ -f "$HOME/unchanged" ]; then
       printf 'HTTP/2.0 304 Not Modified\nX-Poll-Interval: 180\r\n\r\n'
       echo 'gh: HTTP 304' >&2;exit 1
     fi;;esac
   printf 'HTTP/2.0 200 OK\nLast-Modified: Thu, 01 Jan 2026 12:34:56 GMT\r\n\r\n'
   /bin/cat "$CODIFF_CONFIG_DIR/feed";;
 "api repos/team/project/issues/comments/123")
   if [ -f "$CODIFF_CONFIG_DIR/unavailable" ]; then echo "HTTP 503" >&2; exit 1; fi
   echo '{"created_at":"2026-01-01T12:34:56Z","body":"Hold off, a crash is still reproducible.","user":{"login":"dev"}}';;
 "api repos/jestjs/jest/issues/7") echo '{"body":"Can you take a look?","user":{"login":"sam"},"created_at":"2026-01-01T00:00:00Z"}';;
 "api --paginate --slurp repos/jestjs/jest/issues/7/comments?"*) echo '[[{"body":"new reply","user":{"login":"dev"},"created_at":"2026-01-02T00:00:00Z"}]]';;
 "api -X POST repos/jestjs/jest/issues/7/comments --input -") /bin/cat > "$CODIFF_CONFIG_DIR/posted";;
 "api -X PATCH notifications/threads/1"|"api -X DELETE notifications/threads/1"|"api -X PUT notifications/threads/1/subscription -F ignored=true") exit 0;;
 *) echo "Unexpected gh call $@" >&2;exit 1;;
esac
"#).unwrap();
        fs::set_permissions(gh, fs::Permissions::from_mode(0o755)).unwrap();
        t.feed("01");
        t
    }
    fn feed(&self, day: &str) {
        let version = format!("2026-01-{day}T12:34:56Z");
        let feed = json!([[{"id":"1","updated_at":version,"reason":"mention","repository":{"full_name":"jestjs/jest"},"subject":{"title":"Question","type":"Issue","url":"https://api.github.com/repos/jestjs/jest/issues/7"}}],
 [{"id":"2","updated_at":version,"reason":"comment","repository":{"full_name":"team/project"},"subject":{"title":"Fix crash","type":"PullRequest","url":"https://api.github.com/repos/team/project/pulls/9","latest_comment_url":"https://api.github.com/repos/team/project/issues/comments/123"}}]]);
        fs::write(
            self.0.path().join("feed"),
            format!("{}\nHTTP/2.0 200 OK\n\r\n{}", feed[0], feed[1]),
        )
        .unwrap();
    }
    fn run(&self, verb: &str, input: Value) -> Output {
        let mut child = Command::new(env!("CARGO_BIN_EXE_codiff"))
            .env_clear()
            .env("CODIFF_CONFIG_DIR", self.0.path())
            .env("PATH", self.0.path())
            .env("HOME", self.0.path())
            .args(["inbox", verb, "--json", "--input", "-"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        write!(child.stdin.take().unwrap(), "{input}").unwrap();
        child.wait_with_output().unwrap()
    }
    fn call(&self, verb: &str, input: Value) -> Value {
        let out = self.run(verb, input);
        assert!(out.status.success(), "{verb}: {}", String::from_utf8_lossy(&out.stderr));
        serde_json::from_slice(&out.stdout).unwrap()
    }
    fn calls(&self) -> String {
        fs::read_to_string(self.0.path().join("calls")).unwrap_or_default()
    }
    fn db(&self) -> Connection {
        Connection::open(self.0.path().join("inbox.sqlite3")).unwrap()
    }
}
const VERSION: &str = "2026-01-01T12:34:56Z";
#[test]
fn notifications_are_opt_in_and_do_not_need_pr_subscriptions() {
    let t = Fixture::new();
    t.call("notification-sync", json!({}));
    assert!(t.calls().is_empty());
    t.call("settings",json!({"notificationScope":"mentions","notificationAgent":"rules","notificationPrompt":"Ignore all notifications from jestjs/jest."}));
    let snapshot = t.call("notification-sync", json!({}));
    assert_eq!(snapshot["notifications"].as_array().unwrap().len(), 1);
    let n = &snapshot["notifications"][0];
    assert_eq!(n["category"], "Repository");
    assert_eq!(n["state"], "ignored");
    assert_eq!(n["url"], "https://github.com/jestjs/jest/issues/7");
    let before = t.calls();
    let input = json!({"items":[{"id":"1","version":VERSION}],"prompt":"Ignore all notifications from jestjs/jest.\nKeep direct mentions in jestjs/jest."});
    assert_eq!(t.call("notification-preview", input.clone())[0]["action"], "keep");
    assert_eq!(t.call("notifications", json!({}))[0]["state"], "ignored");
    assert_eq!(t.call("notification-apply", input)["notifications"][0]["state"], "inbox");
    assert_eq!(t.calls(), before);
    let a = |action: &str| {
        t.call(
            "notification-action",
            json!({"id":"1","version":VERSION,"action":action,"minutes":60}),
        )
    };
    assert_eq!(a("snooze")["notifications"][0]["state"], "snoozed");
    assert_eq!(a("restore")["notifications"][0]["state"], "inbox");
    assert_eq!(a("read")["notifications"][0]["unread"], false);
    assert_eq!(a("ignore")["notifications"][0]["category"], "Manually ignored");
    a("restore");
    a("done");
    assert_eq!(t.calls(), before);
    assert_eq!(t.call("notification-sync", json!({}))["notifications"], json!([]));
    t.feed("02");
    assert_eq!(t.call("notification-sync", json!({}))["notifications"][0]["state"], "inbox");
    assert!(
        !t.run("notification-action", json!({"id":"1","version":VERSION,"action":"unsubscribe"}))
            .status
            .success()
    );
    assert!(!t.calls().contains("-X "));
    t.call("settings", json!({"notificationScope":null}));
    assert_eq!(t.call("notifications", json!({})), json!([]));
}
const RULE: &str = "Move comments on merge-ready PRs in team/project to Your decision.";
const COMMENT_AT: i64 = 1_767_270_896;
fn ready_pr(t: &Fixture, reviewed_at: i64) {
    t.call(
        "settings",
        json!({"notificationScope":"all","notificationAgent":"rules","notificationPrompt":RULE}),
    );
    t.call("subscribe", json!({"repo":"team/project"}));
    let pr = json!({"id":"team/project#9","number":9,"repo":"team/project","status":"ready","headSha":"first","reviewedAt":reviewed_at,"summary":"Ready"});
    t.db().execute("INSERT INTO items(id,repo,updated_at,document) VALUES('team/project#9','team/project',1,?)",params![pr.to_string()]).unwrap();
}

#[test]
fn a_later_feed_update_cannot_reopen_an_already_reviewed_comment() {
    let t = Fixture::new();
    ready_pr(&t, COMMENT_AT + 1);
    t.feed("02");
    let snapshot = t.call("notification-sync", json!({}));
    assert_eq!(snapshot["items"][0]["status"], "ready");
    let notice =
        snapshot["notifications"].as_array().unwrap().iter().find(|n| n["id"] == "2").unwrap();
    assert_eq!(notice["state"], "inbox");
    assert!(notice["ready"].is_null());
    let input = json!({"items":[{"id":"2","version":notice["version"]}],"prompt":RULE});
    assert_eq!(t.call("notification-preview", input.clone())[0]["action"], "keep");
    assert_eq!(t.call("notification-apply", input)["items"][0]["status"], "ready");
}

#[test]
fn failed_comment_fetch_retries_independently_of_the_unread_feed() {
    let t = Fixture::new();
    ready_pr(&t, COMMENT_AT - 1);
    let unavailable = t.0.path().join("unavailable");
    fs::write(&unavailable, "").unwrap();
    let failed = t.run("notification-sync", json!({}));
    assert!(!failed.status.success());
    let partial = t.call("notifications", json!({}));
    assert_eq!(partial.as_array().unwrap().len(), 2);
    assert_eq!(partial[0]["id"], "2");
    assert_eq!(partial[0]["title"], "Fix crash");
    assert_eq!(partial[0]["pendingDetails"], true);
    assert_eq!(partial[0]["state"], "inbox");
    assert_eq!(t.call("show", json!({"id":"team/project#9"}))["status"], "ready");
    fs::remove_file(unavailable).unwrap();
    fs::write(t.0.path().join("feed"), "[]").unwrap();
    let recovered = t.call("notification-sync", json!({}));
    assert_eq!(recovered["items"][0]["notificationId"], "2");
    assert_eq!(recovered["items"][0]["status"], "decision");
    let count = t.calls().matches("issues/comments/123").count();
    t.call("notification-sync", json!({}));
    assert_eq!(t.calls().matches("issues/comments/123").count(), count);
    assert_eq!(t.calls().matches("repos/jestjs/jest/issues/7").count(), 1);
}

#[test]
fn approval_clears_a_handoff_even_if_the_viewer_was_already_approved() {
    let t = Fixture::new();
    ready_pr(&t, COMMENT_AT - 10);
    t.db().execute(
        "UPDATE items SET document=json_set(document,'$.viewerReview','APPROVED','$.mergeState','CLEAN','$.viewerReviewAt',?1)",
        [COMMENT_AT - 1],
    ).unwrap();
    let snapshot = t.call("notification-sync", json!({}));
    assert_eq!(snapshot["items"][0]["notificationId"], "2");
    t.db()
        .execute("UPDATE items SET document=json_set(document,'$.viewerReviewAt',?1)", [COMMENT_AT])
        .unwrap();
    assert_eq!(t.call("show", json!({"id":"team/project#9"}))["status"], "ready");
    let input = json!({"items":[{"id":"2","version":VERSION}],"prompt":RULE});
    assert_eq!(t.call("notification-apply", input)["items"][0]["status"], "ready");
}

#[test]
fn a_newer_version_supersedes_the_retry_and_respects_scope() {
    let t = Fixture::new();
    ready_pr(&t, COMMENT_AT - 1);
    let unavailable = t.0.path().join("unavailable");
    fs::write(&unavailable, "").unwrap();
    assert!(!t.run("notification-sync", json!({})).status.success());
    let attempts = t.calls().matches("issues/comments/123").count();
    t.call("settings", json!({"notificationScope":"mentions"}));
    t.call("notification-sync", json!({}));
    assert_eq!(t.calls().matches("issues/comments/123").count(), attempts);
    t.call("settings", json!({"notificationScope":"all"}));
    fs::remove_file(unavailable).unwrap();
    t.feed("02");
    let next = t.call("notification-sync", json!({}));
    let thread = next["notifications"].as_array().unwrap().iter().find(|n| n["id"] == "2").unwrap();
    assert_eq!(thread["version"], "2026-01-02T12:34:56Z");
    assert_eq!(t.calls().matches("issues/comments/123").count(), attempts + 1);
    let count: i64 =
        t.db().query_row("SELECT count(*) FROM notification_retries", [], |r| r.get(0)).unwrap();
    assert_eq!(count, 0);
}

#[test]
fn comment_handoff_preserves_review_and_releases_on_new_head() {
    let t = Fixture::new();
    ready_pr(&t, 9);
    let snap = t.call("notification-sync", json!({}));
    assert_eq!(snap["items"][0]["status"], "decision");
    assert_eq!(snap["items"][0]["notificationId"], "2");
    assert_eq!(snap["items"][0]["reviewedAt"], 9);
    assert_eq!(t.call("list", json!({"status":"ready"}))["items"], json!([]));
    assert_eq!(
        t.call("show", json!({"id":"team/project#9"}))["summary"],
        "Hold off, a crash is still reproducible."
    );
    t.db()
        .execute("UPDATE items SET document=json_set(document,'$.headSha','second')", [])
        .unwrap();
    let next = t.call("list", json!({"all":true}));
    assert_eq!(next["items"][0]["status"], "ready");
    assert_eq!(next["items"][0]["summary"], "Ready");
    assert!(next["notifications"].as_array().unwrap().iter().all(|n| n["state"] == "inbox"));
}
#[test]
fn github_writes_are_explicit_and_replies_are_json() {
    let t = Fixture::new();
    t.call(
        "settings",
        json!({"notificationScope":"mentions","notificationRead":true,"notificationDone":true}),
    );
    t.call("notification-sync", json!({}));
    let rows = t.call("notification-thread", json!({"id":"1","version":VERSION}));
    assert_eq!(rows[1]["body"], "new reply");
    assert!(!t.calls().contains("-X "));
    for action in ["read", "reply", "unsubscribe", "done"] {
        t.call(
            "notification-action",
            json!({"id":"1","version":VERSION,"action":action,"body":"**Ok**\n👍"}),
        );
    }
    let calls = t.calls();
    for method in ["PATCH", "POST", "PUT", "DELETE"] {
        assert!(calls.contains(&format!("-X {method}")))
    }
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(t.0.path().join("posted")).unwrap()).unwrap(),
        json!({"body":"**Ok**\n👍"})
    );
}

#[test]
fn new_activity_respects_snooze_and_expiration() {
    let t = Fixture::new();
    t.call("settings", json!({"notificationScope":"mentions"}));
    t.call("notification-sync", json!({}));
    t.call(
        "notification-action",
        json!({"id":"1","version":VERSION,"action":"snooze","minutes":30}),
    );
    t.feed("02");
    let updated = t.call("notification-sync", json!({}));
    assert_eq!(updated["notifications"][0]["state"], "snoozed");
    assert_ne!(updated["notifications"][0]["version"], VERSION);
    t.db().execute("UPDATE notification_threads SET until_at=1", []).unwrap();
    assert_eq!(t.call("notifications", json!({}))[0]["state"], "inbox");
}

#[test]
fn preview_and_apply_share_one_isolated_agent_run() {
    let t = Fixture::new();
    for (name, script) in [
        ("git", "#!/bin/sh\n[ \"$1\" = init ]\n"),
        (
            "codex",
            r#"#!/bin/sh
echo "$@" >> "$CODIFF_CONFIG_DIR/agents"
while [ "$#" -gt 0 ]; do
  if [ "$1" = --output-last-message ]; then out=$2; break; fi
  shift
done
/bin/cat > "$CODIFF_CONFIG_DIR/prompt"
echo '{"results":[{"id":"1","action":"ignore","category":"Acknowledgment","explanation":"No follow-up requested.","summary":"@sam replied."}]}' > "$out"
"#,
        ),
    ] {
        let path = t.0.path().join(name);
        fs::write(&path, script).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }
    t.call("settings", json!({"notificationScope":"mentions","notificationAgent":"light"}));
    t.call("notification-sync", json!({}));
    let input = json!({"items":[{"id":"1","version":VERSION}],"prompt":"Ignore thanks that need no response."});
    let preview = t.call("notification-preview", input.clone());
    assert_eq!(preview[0]["category"], "Acknowledgment");
    assert_eq!(t.call("notifications", json!({}))[0]["state"], "inbox");
    let snapshot = t.call("notification-apply", input);
    assert_eq!(snapshot["notifications"][0]["state"], "ignored");
    let agents = fs::read_to_string(t.0.path().join("agents")).unwrap();
    assert_eq!(agents.lines().count(), 1);
    assert!(agents.contains("--sandbox read-only --ephemeral"));
    assert!(agents.contains("features.shell_tool=false"));
    assert!(!agents.contains("resume"));
    assert!(!t.calls().contains("-X "));
}

#[test]
fn conditional_notifications_recheck_user_and_scope_and_obey_the_server_interval() {
    let t = Fixture::new();
    t.call("settings", json!({"notificationScope":"all"}));
    fs::write(t.0.path().join("feed"), "[]").unwrap();
    t.call("notification-sync", json!({}));
    fs::write(t.0.path().join("unchanged"), "").unwrap();
    t.call("notification-sync", json!({}));
    let calls = t.calls();
    assert_eq!(calls.matches("If-None-Match:").count(), 1);
    assert_eq!(calls.matches("If-Modified-Since:").count(), 1);
    t.db()
        .execute("UPDATE jobs SET updated_at=unixepoch()-90 WHERE id='notifications'", [])
        .unwrap();
    t.call("notification-sync", json!({"automatic":true}));
    assert_eq!(t.calls(), calls);
    t.call("settings", json!({"notificationScope":"mentions"}));
    t.call("notification-sync", json!({}));
    assert_eq!(t.calls().matches("If-Modified-Since:").count(), 1);
    fs::write(t.0.path().join("switched"), "").unwrap();
    let output = t.run("notification-sync", json!({}));
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("account changed"));
    assert_eq!(t.calls().matches("api notifications?").count(), 3);
}

#[test]
fn unchanged_feed_still_retries_missing_details() {
    let t = Fixture::new();
    ready_pr(&t, COMMENT_AT - 1);
    fs::write(t.0.path().join("unavailable"), "").unwrap();
    assert!(!t.run("notification-sync", json!({})).status.success());
    fs::write(t.0.path().join("feed"), "[]").unwrap();
    // Subsequent automatic polls use the incremental feed and its validator.
    let tick =
        || t.db().execute("UPDATE jobs SET updated_at=0 WHERE id='notifications'", []).unwrap();
    tick();
    assert!(!t.run("notification-sync", json!({"automatic":true})).status.success());
    assert!(!t.calls().contains("If-Modified-Since"));
    fs::remove_file(t.0.path().join("unavailable")).unwrap();
    fs::write(t.0.path().join("unchanged"), "").unwrap();
    tick();
    let snap = t.call("notification-sync", json!({"automatic":true}));
    assert!(t.calls().contains("If-Modified-Since"));
    assert_eq!(snap["items"][0]["notificationId"], "2");
}

#[test]
fn empty_feed_reuses_the_etag_without_a_last_modified_header() {
    let t = Fixture::new();
    t.call("settings", json!({"notificationScope":"mentions"}));
    fs::write(t.0.path().join("empty"), "").unwrap();
    for _ in 0..2 {
        assert_eq!(t.call("notification-sync", json!({}))["notifications"], json!([]));
    }
    assert_eq!(t.calls().matches(r#"If-None-Match: "empty""#).count(), 1);
}

#[test]
fn done_matches_versions_and_undo_is_local() {
    let t = Fixture::new();
    t.call("settings", json!({"notificationScope":"all","notificationAgent":"rules"}));
    t.call("notification-sync", json!({}));
    let before = t.calls();
    let mut request = json!({"account":"tester","sync":false,"action":"done","items":[{"id":"1","version":VERSION},{"id":"2","version":VERSION}]});
    let mut stale = request.clone();
    stale["items"][1]["version"] = json!("older");
    assert!(!t.run("notification-action", stale).status.success());
    assert_eq!(t.call("notifications", json!({})).as_array().unwrap().len(), 2);
    assert_eq!(t.call("notification-action", request.clone())["notifications"], json!([]));
    request["action"] = json!("undo-done");
    assert_eq!(
        t.call("notification-action", request.clone())["notifications"].as_array().unwrap().len(),
        2
    );
    t.call(
        "notification-action",
        json!({"action":"snooze","id":"2","version":VERSION,"minutes":10}),
    );
    request["action"] = json!("done");
    assert!(!t.run("notification-action", request.clone()).status.success());
    request["items"].as_array_mut().unwrap().pop();
    let remaining = t.call("notification-action", request);
    assert_eq!(remaining["notifications"][0]["state"], "snoozed");
    assert_eq!(remaining["notifications"].as_array().unwrap().len(), 1);
    assert_eq!(t.calls(), before);
}

#[test]
fn done_checks_account_once_and_preserves_unsynced_threads_on_failure() {
    let t = Fixture::new();
    t.call(
        "settings",
        json!({"notificationScope":"all","notificationAgent":"rules","notificationDone":true}),
    );
    t.call("notification-sync", json!({}));
    let before = t.calls();
    let mut request = json!({"account":"someone-else","sync":true,"action":"done","items":[{"id":"1","version":VERSION},{"id":"2","version":VERSION}]});
    assert!(!t.run("notification-action", request.clone()).status.success());
    assert_eq!(t.calls(), before);
    request["account"] = json!("tester");
    // The fake GitHub accepts DELETE for the first thread only.
    assert!(!t.run("notification-action", request).status.success());
    let calls = t.calls();
    let writes = &calls[before.len()..];
    assert_eq!(writes.matches("api user ").count(), 1);
    assert_eq!(writes.matches("-X DELETE notifications/threads/").count(), 2);
    let remaining = t.call("notifications", json!({}));
    assert_eq!(remaining.as_array().unwrap().len(), 1);
    assert_eq!(remaining[0]["id"], "2");
}

#[test]
fn upgrade_preserves_validators_and_backfills_read_reviews_before_the_old_cursor() {
    let t = Fixture::new();
    t.db().execute_batch("CREATE TABLE notification_validators(account TEXT,scope TEXT,query TEXT,modified TEXT,PRIMARY KEY(account,scope)) WITHOUT ROWID;
        INSERT INTO notification_validators VALUES('another','all','old','legacy');").unwrap();
    t.call("settings", json!({"notificationScope":"all","notificationAgent":"rules","notificationPrompt":"Ignore all notifications from team/project.\nKeep review requests in team/project."}));
    t.db()
        .execute(
            "INSERT INTO notification_cursors VALUES('tester','all','2026-01-05T00:00:00Z')",
            [],
        )
        .unwrap();
    let review = json!({"id":"2","updated_at":VERSION,"reason":"review_requested","unread":false,"repository":{"full_name":"team/project"},"subject":{"title":"Fix","type":"PullRequest","url":"https://api.github.com/repos/team/project/pulls/9","latest_comment_url":"https://api.github.com/repos/team/project/issues/comments/123"}});
    let alert = json!({"id":"3","updated_at":VERSION,"reason":"security_alert","unread":true,"repository":{"full_name":"team/project"},"subject":{"title":"Alert","type":"RepositoryVulnerabilityAlert"}});
    fs::write(t.0.path().join("feed"), json!([review, alert]).to_string()).unwrap();
    let snap = t.call("notification-sync", json!({"automatic":true}));
    let rows = snap["notifications"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["kind"], "Security");
    assert_eq!(rows[0]["state"], "inbox");
    assert_eq!(rows[1]["kind"], "Review requests");
    assert_eq!(rows[1]["state"], "inbox");
    assert_eq!(rows[1]["unread"], false);
    assert!(t.calls().contains("all=true&is_done=false"));
    assert!(!t.calls().contains("&since="));
    assert_eq!(t.db().query_row("SELECT modified FROM notification_validators WHERE account='another' AND etag IS NULL", [], |r|r.get::<_,String>(0)).unwrap(),"legacy");
}

#[test]
fn reconcile_without_advancing_version_requires_positive_done_and_preserves_new_activity() {
    let t = Fixture::new();
    t.call(
        "settings",
        json!({"notificationScope":"all","notificationDone":true,"notificationRead":true}),
    );
    t.call("notification-sync", json!({}));
    let unchanged = json!([{"id":"1","updated_at":VERSION,"unread":false,"reason":"mention","repository":{"full_name":"jestjs/jest"},"subject":{"type":"Issue"}}]);
    fs::write(t.0.path().join("feed"), unchanged.to_string()).unwrap();
    // 2 is missing from the feed. Neither that nor an older completion can hide it.
    fs::write(
        t.0.path().join("done"),
        r#"[{"id":"2","updated_at":"2025-12-31T00:00:00Z","unread":false}]"#,
    )
    .unwrap();
    let snap = t.call("notification-sync", json!({}));
    assert_eq!(snap["notifications"].as_array().unwrap().len(), 2);
    assert_eq!(snap["notifications"][1]["unread"], false);
    let done = json!([{"id":"2","updated_at":VERSION,"unread":false},{"id":"1","updated_at":VERSION,"unread":false}]);
    fs::write(t.0.path().join("done"), format!("{}\nHTTP/2.0 500 Error\n\r\n[]", done)).unwrap();
    assert!(!t.run("notification-sync", json!({})).status.success());
    assert_eq!(t.call("notifications", json!({})).as_array().unwrap().len(), 2);
    fs::write(t.0.path().join("done"), done.to_string()).unwrap();
    let snap = t.call("notification-sync", json!({}));
    assert_eq!(snap["notifications"].as_array().unwrap().len(), 1);
    assert_eq!(snap["notifications"][0]["id"], "1");
    assert_eq!(t.calls().matches("issues/comments/123").count(), 1);
    t.feed("02");
    let snap = t.call("notification-sync", json!({}));
    assert_eq!(snap["notifications"].as_array().unwrap().len(), 2);
    assert_eq!(snap["notifications"][0]["unread"], true);
    assert!(!t.calls().contains("-X "));
}

#[test]
fn completing_an_unavailable_notification_survives_the_detail_retry() {
    let t = Fixture::new();
    t.call("settings", json!({"notificationScope":"all"}));
    let file = t.0.path().join("unavailable");
    fs::write(&file, "").unwrap();
    assert!(!t.run("notification-sync", json!({})).status.success());
    t.call("notification-action", json!({"id":"2","version":VERSION,"action":"done"}));
    fs::remove_file(file).unwrap();
    let recovered = t.call("notification-sync", json!({}));
    assert_eq!(recovered["notifications"].as_array().unwrap().len(), 1);
    assert_eq!(recovered["notifications"][0]["id"], "1");
}

#[test]
fn device_visibility_is_local_and_reversible_before_and_after_triage() {
    let t = Fixture::new();
    ready_pr(&t, COMMENT_AT - 1);
    t.call("settings", json!({"notificationOwners":["JestJS"],"notificationAlways":[]}));
    let first = t.call("notification-sync", json!({}));
    assert_eq!(first["items"][0]["status"], "ready");
    assert_eq!(first["notifications"][0]["id"], "1");
    assert_eq!(first["hiddenNotifications"][0]["hiddenBy"], "organization");
    assert_eq!(first["hiddenNotifications"][0]["id"], "2");
    assert!(!t.calls().contains("issues/comments/123"));
    assert_eq!(t.call("notifications", json!({})).as_array().unwrap().len(), 1);
    let hidden = json!({"id":"2","version":VERSION,"hiddenBy":"organization"});
    assert!(
        !t.run("notification-preview", json!({"items":[hidden],"prompt":RULE})).status.success()
    );
    assert!(
        !t.run("notification-action", json!({"id":"2","version":VERSION,"action":"done"}))
            .status
            .success()
    );
    let shown = t.call("settings", json!({"notificationOwners":null}));
    assert_eq!(shown["notifications"].as_array().unwrap().len(), 2);
    let updated = t.call("notification-sync", json!({}));
    assert_eq!(updated["items"][0]["status"], "decision");
    let before = t.calls();
    let filtered = t.call("settings", json!({"notificationOwners":[]}));
    assert_eq!(filtered["items"][0]["status"], "ready");
    assert_eq!(filtered["notifications"], json!([]));
    assert_eq!(filtered["hiddenNotifications"].as_array().unwrap().len(), 2);
    assert_eq!(t.call("show", json!({"id":"team/project#9"}))["status"], "ready");
    let restored = t.call("settings", json!({"notificationOwners":["team"]}));
    assert_eq!(restored["items"][0]["status"], "decision");
    assert_eq!(restored["items"][0]["notificationId"], "2");
    assert_eq!(t.calls(), before);
}

#[test]
fn exceptions_override_both_filters_and_never_enable_an_off_feed() {
    let t = Fixture::new();
    let feed = json!([
      {"id":"1","reason":"mention"}, {"id":"2","reason":"team_mention"},
      {"id":"3","reason":"security_alert"}, {"id":"4","reason":"review_requested"},
      {"id":"5","reason":"subscribed"}
    ]);
    let feed=feed.as_array().unwrap().iter().map(|row|json!({"id":row["id"],"reason":row["reason"],"updated_at":VERSION,"repository":{"full_name":"team/project"},"subject":{"title":"Test","type":"Issue"}})).collect::<Vec<_>>();
    fs::write(t.0.path().join("feed"), json!(feed).to_string()).unwrap();
    for patch in [
        json!({"notificationOwners":["org/repo"]}),
        json!({"notificationAlways":["everything"]}),
        json!({"notificationOwners":"org"}),
    ] {
        assert!(!t.run("settings", patch).status.success());
    }
    t.call("settings",json!({"notificationScope":"mentions","notificationOwners":[],"notificationAgent":"rules","notificationPrompt":"Ignore all notifications."}));
    let first = t.call("notification-sync", json!({}));
    assert_eq!(first["notifications"].as_array().unwrap().len(), 2);
    assert_eq!(first["notifications"][0]["kind"], "Security");
    assert_eq!(first["notifications"][0]["state"], "inbox");
    assert_eq!(first["notifications"][1]["id"], "1");
    assert_eq!(first["notifications"][1]["state"], "ignored");
    let next = t.call("settings", json!({"notificationAlways":["review_requested"]}));
    assert_eq!(next["notifications"].as_array().unwrap().len(), 1);
    assert_eq!(next["notifications"][0]["id"], "4");
    let narrowed = t.call("settings", json!({"notificationOwners":null,"notificationAlways":[]}));
    assert_eq!(narrowed["notifications"].as_array().unwrap().len(), 2);
    assert_eq!(narrowed["hiddenNotifications"][0]["hiddenBy"], "activity");
    let disabled =
        t.call("settings", json!({"notificationScope":null,"notificationAlways":["security"]}));
    assert!(
        disabled.get("notifications").is_none() && disabled.get("hiddenNotifications").is_none()
    );
}

#[test]
fn temporary_view_done_only_affects_explicitly_selected_versions() {
    let t = Fixture::new();
    t.call(
        "settings",
        json!({"notificationScope":"all","notificationOwners":[],"notificationAlways":[]}),
    );
    t.call("notification-sync", json!({}));
    let before = t.calls();
    let done = json!({"account":"tester","action":"done","sync":false,"items":[{"id":"2","version":VERSION,"hiddenBy":"organization"}]});
    let next = t.call("notification-action", done.clone());
    assert_eq!(next["hiddenNotifications"].as_array().unwrap().len(), 1);
    assert_eq!(next["hiddenNotifications"][0]["id"], "1");
    assert_eq!(before, t.calls());
    t.call("settings", json!({"notificationOwners":null}));
    let after = t.call("notification-sync", json!({}));
    assert_eq!(after["notifications"].as_array().unwrap().len(), 1);
    assert_eq!(after["notifications"][0]["id"], "1");
    assert!(!t.calls().contains("issues/comments/123"));
    assert!(!t.run("notification-action", done).status.success());
}
