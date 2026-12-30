//! Exercise the real CLI, worker and SQLite database with a private home and
//! only local stand-ins on PATH. Never contact GitHub or start an actual agent.
#![cfg(unix)]

use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::{Command, Output};
use tempfile::TempDir;

const ID: &str = "org/project#42";
const THREAD: &str = "11111111-2222-4333-8444-555555555555";

struct Fixture {
    home: TempDir,
    head: String,
    next: String,
}

fn executable(dir: &Path, name: &str, script: &str) {
    let path = dir.join(name);
    fs::write(&path, format!("#!/bin/sh\nset -eu\n{script}\n")).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

impl Fixture {
    fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let skill = root.join(".codex/skills/project-pr-reviews");
        fs::create_dir_all(&skill).unwrap();
        fs::write(skill.join("SKILL.md"), "Recheck previous issues against both revisions.")
            .unwrap();
        let upstream = root.join("upstream");
        fs::create_dir(&upstream).unwrap();
        let git = |args: &[&str]| {
            let out = Command::new("git")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .env("HOME", root)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .current_dir(&upstream)
                .args(["-c", "user.name=Reviewer", "-c", "user.email=review@example.org"])
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };
        git(&["init", "-q"]);
        let commit = |text: &str| {
            fs::write(upstream.join("app.rs"), text).unwrap();
            git(&["add", "app.rs"]);
            git(&["commit", "-qm", text]);
            git(&["rev-parse", "HEAD"])
        };
        let base = commit("base");
        let head = commit("head");
        let next = commit("next");
        // Run real Git for the detached worktrees, but permit only local fetches.
        executable(
            root,
            "git",
            r#"
export PATH="$TEST_PATH" GIT_ALLOW_PROTOCOL=file GIT_CONFIG_NOSYSTEM=1
exec git -c "url.$HOME/upstream.insteadOf=https://github.com/org/project.git" "$@"
"#,
        );
        executable(
            root,
            "gh",
            r#"
printf '%s %s\n' "$1" "$2" >> "$HOME/gh-log"
case "$1 $2" in
    'api graphql')
        case "$*" in
            *"defaultBranchRef"*) ;;
            *"viewerPermission"*) exit 1 ;;
        esac
        case "$*" in
            *--paginate*) /bin/cat "$HOME/list-json" ;;
            *) /bin/cat "$HOME/current-json" ;;
        esac ;;
    'api repos/org/project/actions/runs?head_sha='*)
        case "$*" in
            *--include*)
                if [ -f "$HOME/limited" ]; then echo 'gh: API rate limit exceeded (HTTP 403)' >&2; exit 1; fi
                case "$*" in *'If-None-Match: "workflow"')
                    if [ -f "$HOME/unchanged" ]; then
                        printf 'HTTP/2.0 304 Not Modified\n\r\n'
                        echo 'gh: HTTP 304' >&2;exit 1
                    fi;;esac
                printf 'HTTP/2.0 200 OK\nETag: "workflow"\r\n\r\n'
                /usr/bin/sed 's/^\[//;s/\]$//' "$HOME/workflows-json" ;;
            *) /bin/cat "$HOME/workflows-json" ;;
        esac ;;
    'api repos/org/project/issues/42/comments?since='*) /bin/cat "$HOME/conversation" ;;
    'api repos/org/project/pulls/42/comments?since='*) /bin/cat "$HOME/inline" ;;
    'api repos/org/project/pulls/42/reviews?per_page='*) /bin/cat "$HOME/reviews" ;;
    'pr diff') printf '%s\n' 'diff --git a/app.rs b/app.rs' '@@ -1 +1 @@' '-old' '+new' ;;
    'pr view') /bin/cat "$HOME/view-json" ;;
    'api repos/org/project/pulls/'*'/comments?sort=updated&direction=desc&per_page=5')
        printf '%s\n' '[{"author":"sam","body":"Check this inline reply","line":1,"path":"app.rs"}]' ;;
    'api --method')
        [ "$3" = POST ]
        printf '%s\n' "$4" >> "$HOME/retry-posts"
        case "$4" in
            */99/rerun-failed-jobs) echo 'HTTP 502' >&2; exit 1 ;;
        esac
        echo '{}' ;;
    'api --hostname')
        printf '%s\n' "$*" > "$HOME/review-args"
        /bin/cat > "$HOME/review-body"
        if [ -f "$HOME/after-review" ]; then
            /bin/cat "$HOME/after-review" > "$HOME/current-json"
        fi ;;
    'pr merge') printf '%s\n' "$*" > "$HOME/merge-args" ;;
    *) exit 51 ;;
esac
"#,
        );
        executable(
            root,
            "codex",
            r#"
case "$*" in
    'app-server --stdio')
        read -r init
        echo '{"id":1,"result":{}}'
        read -r ready
        read -r request
        case "$request" in
           *'thread/name/set'*) echo "$request" > "$HOME/thread-name"; echo '{"id":2,"result":{}}' ;;
           *'deferImages'*) echo '{"id":2,"error":{"message":"Requires experimentalApi"}}' ;;
           *'thread/turns/list'*'summary'*|*'summary'*'thread/turns/list'*)
              if [ -f "$HOME/no-summary" ]; then echo '{"id":2,"error":{"message":"Unsupported"}}'; exit 0; fi
              echo '{"id":2,"result":{"data":[{"status":"completed","items":[{"type":"userMessage","content":[{"type":"text","text":"Check the Windows path on #42"}]}]}]}}' ;;
           *'thread/turns/list'*)
              echo '{"id":2,"result":{"data":[{"status":"interrupted","completedAt":null}]}}' ;;
           *)
              status=idle
              if [ -f "$HOME/thread-busy" ]; then status=active; fi
              if [ -f "$HOME/other-process" ]; then status=notLoaded; fi
              preferences=""
              if [ -f "$HOME/thread-preferences" ]; then preferences=$(/bin/cat "$HOME/thread-preferences"); fi
              printf '{"id":2,"result":{"data":[{"id":"%s","source":"vscode","name":"PR Review","cwd":"project","status":{"type":"%s"}%s}]}}\n' "$THREAD" "$status" "$preferences" ;;
        esac
        exit 0 ;;
    'queue --thread '*)
        if [ -f "$HOME/fail-queue" ]; then echo 'Could not queue' >&2; exit 1; fi
        [ "$3" = "$THREAD" ] && [ "$4" = --message ] && [ "$6" = --resume ] || exit 2
        printf '%s\n' "$5" >> "$HOME/queued-messages"
        echo 'Warning: thread already has an active writer' >&2
        exit 0 ;;
    *'mcp list --json'*) echo '[{"name":"sample","enabled":true}]'; exit 0 ;;
esac
printf '%s\n' "$*" >> "$HOME/codex-log"
printf '%s\n' "$0" > "$HOME/codex-program"
if [ -f "$HOME/writer-race" ]; then
    /bin/cat > /dev/null
    echo "Error: thread/resume: thread/resume failed: thread $THREAD already has an active writer (code -32600)" >&2
    exit 1
fi
case "$*" in
    *--ephemeral*) THREAD=22222222-3333-4444-8555-666666666666 ;;
esac
printf '{"type":"thread.started","thread_id":"%s"}\n' "$THREAD"
schema=no
while [ "$#" -gt 0 ]; do
    case "$1" in
        --output-last-message) shift; output="$1" ;;
        --output-schema) schema=yes ;;
    esac
    shift
done
/bin/cat > "$HOME/prompt"
if [ -f "$HOME/provider-error" ]; then
    echo ' WARN unrelated diagnostic' >&2
    printf '%s\n' '{"type":"turn.failed","error":{"message":"Review paused by provider"}}'
    exit 1
fi
if [ "$schema" = yes ]; then
    pwd > "$HOME/workspace"
    [ "$(/bin/cat base/app.rs)" = base ]
    /bin/cat head/app.rs > "$HOME/reviewed-head"
    if [ -f references/cases.md ]; then /bin/cat references/cases.md > "$HOME/examples"; fi
    /bin/cat "$HOME/agent-result" > "$output"
    if [ ! -f "$HOME/no-probe" ]; then
        printf '%s\n' '{"type":"item.completed","item":{"type":"command_execution","status":"completed","exit_code":0,"command":"CODIFF_VERIFY=1 node test.js"}}'
    fi
    echo '{"type":"turn.completed","usage":{"input_tokens":12345,"cached_input_tokens":6789,"output_tokens":321,"ignore":"unrelated"}}'
    if [ -f "$HOME/advance" ]; then
        /bin/cat "$HOME/advance" > "$HOME/current-json"
    fi
else
    printf '%s' 'The error path is untested.' > "$output"
fi
"#,
        );
        let f = Self { home, head, next };
        f.put("agent-result", json!({
            "verdict":"feedback","summary":"Add coverage",
            "explanation":"The error path now returns 500. Restore the client error before merging.",
            "complete":true,"verification":"The error path returned 500 on head but 400 on base.",
            "findings":[{"title":"Coverage","body":"Exercise the failure","path":"app.rs","line":1}]
        }));
        f.workflow("success");
        let pull = |head: &str| {
            json!({
                "number":42,"title":"Feature","author":{"login":"sam"},"headRefOid":head,
                "baseRefOid":base,"baseRefName":"main","state":"OPEN","isDraft":false,
                "commits":{"nodes":[{"commit":{"oid":head,"statusCheckRollup":{
                    "state":"SUCCESS","contexts":{"totalCount":1,"nodes":[{"name":"Proof","conclusion":"SUCCESS"}]}
                }}}]},
                "updatedAt":"2026-06-20T12:00:00Z","mergeStateStatus":"CLEAN"
            })
        };
        let current = |head: &str| json!({"data":{"repository":{"viewerPermission":"ADMIN","pullRequest":pull(head)}}});
        let page = json!({"data":{"repository":{"viewerPermission":"ADMIN","pullRequests":{"nodes":[pull(&f.head)]}}}});
        // Duplicate entries can occur when the updated-at order changes across pages.
        f.put("list-json", json!([page, page]));
        f.put("current-json", current(&f.head));
        f.put("view-json", json!({"body":"Test PR","comments":[],"reviews":[],"headRefOid":f.head,"state":"OPEN","isDraft":false}));
        f.put("next-json", current(&f.next));
        f.run(&["subscribe", "org/project"]);
        f.run(&["sync"]);
        f
    }

    fn workflow(&self, conclusion: &str) {
        // The unrelated revision must neither fail nor confirm this PR.
        self.put(
            "workflows-json",
            json!([{"total_count":2,"workflow_runs":[
                {"id":1,"event":"pull_request","head_sha":self.head,"name":"CI",
                 "status":"completed","conclusion":conclusion},
                {"id":2,"event":"pull_request","head_sha":self.next,"name":"CI",
                 "status":"completed","conclusion":"failure"}
            ]}]),
        );
    }

    fn put(&self, name: &str, value: Value) {
        fs::write(self.home.path().join(name), value.to_string()).unwrap();
    }

    fn read(&self, name: &str) -> String {
        fs::read_to_string(self.home.path().join(name)).unwrap()
    }

    fn command(&self, args: &[&str]) -> Command {
        let root = self.home.path();
        let mut command = Command::new(env!("CARGO_BIN_EXE_codiff"));
        command
            .current_dir(root)
            .env_clear()
            .env("HOME", root)
            .env("CODIFF_CONFIG_DIR", root)
            .env("CODIFF_CODEX_PATH", root.join("codex"))
            .env("PATH", root)
            .env("TEST_PATH", std::env::var_os("PATH").unwrap())
            .env("THREAD", THREAD)
            .arg("inbox")
            .arg("--json")
            .args(args);
        command
    }

    fn call(&self, args: &[&str]) -> Output {
        self.command(args).output().unwrap()
    }

    fn run(&self, args: &[&str]) -> Value {
        let out = self.call(args);
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
        serde_json::from_slice(&out.stdout).unwrap()
    }

    fn add_remote(&self, name: &str, url: &str) {
        assert!(
            Command::new("git")
                .current_dir(self.home.path().join("upstream"))
                .args(["remote", "add", name, url])
                .status()
                .unwrap()
                .success()
        );
    }
}

#[test]
fn open_explains_invalid_folders_and_remembers_the_checkout_across_prs() {
    let f = Fixture::new();
    let error = |args: &[&str]| {
        let out = f.call(args);
        assert!(!out.status.success());
        String::from_utf8(out.stderr).unwrap()
    };
    assert!(error(&["open", ID]).contains("Locate or clone org/project"));
    assert!(error(&["open", ID, "--path", "missing"]).contains("existing folder"));
    assert!(error(&["open", ID, "--path", "."]).contains("Git could not read this folder"));
    let repo = f.home.path().join("upstream");
    f.add_remote("origin", "git@github.com:fork/project.git");
    assert!(error(&["open", ID, "--path", "upstream"]).contains("no Git remote for org/project"));
    f.add_remote("upstream", "git@github.com:org/project.git");
    let selected = f.run(&["open", ID, "--path", "upstream"]);
    assert_eq!(selected["path"], json!(repo.canonicalize().unwrap()));
    assert_eq!(f.run(&["open", "org/project#43"])["path"], selected["path"]);
}

#[test]
fn checkout_accepts_github_organization_ssh_certificates() {
    let f = Fixture::new();
    f.add_remote("origin", "org-12345@github.com:Org/Project.git");
    let saved = f.run(&["set-checkout", "org/project", "--path", "upstream"]);
    let expected = f.home.path().join("upstream").canonicalize().unwrap();
    assert_eq!(f.run(&["open", ID])["path"], json!(expected));
    assert_eq!(saved["subscriptions"][0]["path"], json!(expected));
}

#[test]
fn checkout_rejects_git_metadata_and_bare_repos_without_replacing_the_saved_path() {
    let f = Fixture::new();
    let url = "git@github.com:org/project.git";
    f.add_remote("origin", url);
    let saved = f.run(&["set-checkout", "org/project", "--path", "upstream"]);
    for args in [
        &["init", "--bare", "-q", "bare.git"][..],
        &["-C", "bare.git", "remote", "add", "origin", url],
    ] {
        assert!(
            Command::new("git").current_dir(f.home.path()).args(args).status().unwrap().success()
        );
    }
    for path in ["upstream/.git", "bare.git"] {
        for (action, target) in [("set-checkout", "org/project"), ("open", ID)] {
            let out = f.call(&[action, target, "--path", path]);
            assert!(!out.status.success(), "{action} accepted {path}");
            assert!(String::from_utf8_lossy(&out.stderr).contains("working tree"));
            assert_eq!(f.run(&["list"])["subscriptions"], saved["subscriptions"]);
        }
    }
}

#[test]
fn set_checkout_updates_only_a_matching_subscription_without_needing_a_pr() {
    let f = Fixture::new();
    f.add_remote("origin", "git@github.com:org/empty.git");
    let set = ["set-checkout", "org/empty", "--path", "upstream"];
    let unsubscribed = f.call(&set);
    assert!(!unsubscribed.status.success());
    assert!(String::from_utf8_lossy(&unsubscribed.stderr).contains("Not subscribed"));

    f.run(&["subscribe", "org/empty", "--path", "."]);
    let updated = f.run(&set);
    let expected = f.home.path().join("upstream").canonicalize().unwrap();
    assert_eq!(updated["subscriptions"][0], json!({"repo":"org/empty","path":expected}));
    assert_eq!(f.run(&["open", "org/empty#1"])["path"], json!(expected));

    assert!(!f.call(&["set-checkout", "org/empty", "--path", "."]).status.success());
    assert!(!f.call(&["set-checkout", "org/project", "--path", "upstream"]).status.success());
    assert_eq!(f.run(&["list"])["subscriptions"], updated["subscriptions"]);
}

#[test]
fn retry_failed_only_posts_once_per_failed_workflow_on_the_current_pr() {
    let f = Fixture::new();
    let run = |id, event, conclusion| {
        json!({
            "id":id, "event":event, "head_sha":f.head, "status":"completed", "conclusion":conclusion
        })
    };
    let mut other = run(5, "pull_request", "failure");
    other["pull_requests"] = json!([{"number":43}]);
    let mut stale = run(6, "pull_request", "failure");
    stale["head_sha"] = json!(f.next);
    let mut pending = run(7, "pull_request", "failure");
    pending["status"] = json!("in_progress");
    let runs = vec![
        run(1, "pull_request", "failure"),
        run(1, "pull_request", "failure"),
        run(2, "pull_request", "timed_out"),
        run(3, "pull_request", "success"),
        run(4, "schedule", "failure"),
        other,
        stale,
        pending,
        run(8, "pull_request", "action_required"),
        run(9, "pull_request", "cancelled"),
        run(10, "push", "failure"),
        run(99, "pull_request", "failure"),
    ];
    f.put("workflows-json", json!([{"total_count":runs.len(), "workflow_runs":runs}]));
    assert_eq!(f.run(&["checks", ID])["canRetryChecks"], true);
    let result = f.run(&["retry-failed", ID, "--head-sha", &f.head]);
    assert_eq!(result["retried"], 2);
    assert!(result["errors"][0].as_str().unwrap().contains("HTTP 502"));
    assert_eq!(
        f.read("retry-posts").lines().collect::<Vec<_>>(),
        [
            "repos/org/project/actions/runs/1/rerun-failed-jobs",
            "repos/org/project/actions/runs/2/rerun-failed-jobs",
            "repos/org/project/actions/runs/99/rerun-failed-jobs",
        ]
    );
}

#[test]
fn retry_failed_rechecks_head_and_skips_resolved_or_closed_prs() {
    let f = Fixture::new();
    let args = ["retry-failed", ID, "--head-sha", &f.head];
    assert_eq!(f.run(&["checks", ID])["canRetryChecks"], false);
    assert!(!f.call(&args).status.success());
    f.workflow("failure");
    assert!(!f.call(&["retry-failed", ID, "--head-sha", &f.next]).status.success());
    let mut current: Value = serde_json::from_str(&f.read("current-json")).unwrap();
    current["data"]["repository"]["pullRequest"]["state"] = json!("CLOSED");
    f.put("current-json", current);
    assert!(!f.call(&args).status.success());
    assert!(!f.home.path().join("retry-posts").exists());
}

#[test]
fn repository_default_branch_follows_sync_and_live_checks() {
    let f = Fixture::new();
    let mut pages: Value = serde_json::from_str(&f.read("list-json")).unwrap();
    for page in pages.as_array_mut().unwrap() {
        page["data"]["repository"]["defaultBranchRef"] = json!({"name":"trunk"});
    }
    f.put("list-json", pages);
    f.run(&["sync"]);
    let item = f.run(&["show", ID]);
    assert_eq!(item["defaultBranch"], "trunk");
    assert_eq!(item["baseRef"], "main");

    let mut response: Value = serde_json::from_str(&f.read("current-json")).unwrap();
    response["data"]["repository"]["defaultBranchRef"] = json!({"name":"main"});
    f.put("current-json", response);
    assert_eq!(f.run(&["checks", ID])["defaultBranch"], "main");
    assert_eq!(f.run(&["show", ID])["defaultBranch"], "main");
}

#[test]
fn net_lines_follow_paths_and_only_include_complete_matching_revisions() {
    let f = Fixture::new();
    let mut page: Value = serde_json::from_str(&f.read("list-json")).unwrap();
    let pr = &mut page[0]["data"]["repository"]["pullRequests"]["nodes"][0];
    pr["changedFiles"] = json!(2);
    pr["additions"] = json!(14);
    pr["deletions"] = json!(8);
    pr["files"] = json!({
        "pageInfo":{"endCursor":"first","hasNextPage":true},
        "nodes":[{"path":"src/app.ts","additions":2,"deletions":7}]
    });
    let mut next: Value = serde_json::from_str(&f.read("current-json")).unwrap();
    next["data"]["repository"]["pullRequest"]["files"] = json!({
        "pageInfo":{"endCursor":"last","hasNextPage":false},
        "nodes":[{"path":"tests/app.ts","additions":12,"deletions":1}]
    });
    f.put("current-json", next);
    f.put("list-json", json!([page[0]]));
    f.run(&["sync"]);
    let item = f.run(&["show", ID]);
    assert_eq!(item["changedPaths"], json!(["src/app.ts", "tests/app.ts"]));
    assert_eq!(item["fileNetLines"], json!([-5, 11]));
    assert_eq!(item["fileAdditions"], json!([2, 12]));
    let requests = f.read("gh-log").matches("api graphql").count();
    f.run(&["sync"]);
    assert_eq!(f.read("gh-log").matches("api graphql").count(), requests + 1);
    page[0]["data"]["repository"]["pullRequests"]["nodes"][0]["headRefOid"] = json!(f.next);
    f.put("list-json", json!([page[0]]));
    f.run(&["sync"]);
    let new_item = f.run(&["show", ID]);
    assert!(new_item["fileNetLines"].is_null());
    assert!(new_item["fileAdditions"].is_null());
    assert_eq!(new_item["additions"], 14);
}

#[test]
fn comment_snooze_checks_new_authored_replies_across_pages_and_syncs() {
    let f = Fixture::new();
    let later = "2099-05-02T00:00:00Z";
    let other = json!({"user":{"login":"pat"},"created_at":later});
    let author = json!({"user":{"login":"SAM"},"created_at":later});
    f.put("conversation",json!([[{"user":{"login":"sam"},"created_at":"2025-01-01T00:00:00Z","updated_at":later},other]]));
    f.put("inline", json!([[]]));
    f.put("reviews", json!([[{"user":{"login":"sam"},"body":"  ","submitted_at":later}]]));
    f.run(&["snooze", ID, "--next-comment", "author"]);
    f.run(&["sync"]);
    assert_eq!(f.run(&["list", "--status", "snoozed"])["items"][0]["nextComment"], "author");
    let calls = f.read("gh-log").matches("?since=").count();
    assert_eq!(calls, 2);
    f.run(&["sync"]);
    assert_eq!(f.read("gh-log").matches("?since=").count(), calls);
    // A push alone does not wake it.
    let mut pr: Value = serde_json::from_str(&f.read("next-json")).unwrap();
    pr["data"]["repository"]["pullRequest"]["updatedAt"] = json!("2026-06-20T12:00:01Z");
    f.put("current-json", pr.clone());
    f.run(&["checks", ID]);
    assert_eq!(f.run(&["show", ID])["nextComment"], "author");
    f.put("inline", json!([[author], [other]]));
    pr["data"]["repository"]["pullRequest"]["reviewThreads"] = json!({"totalCount":1});
    f.put("current-json", pr);
    f.run(&["checks", ID]);
    assert!(f.run(&["show", ID])["snoozedUntil"].is_null());
}

#[test]
fn comment_snoozes_support_anyone_written_reviews_and_explicit_restore() {
    let f = Fixture::new();
    let later = "2099-05-02T00:00:00Z";
    f.put("conversation", json!([[{"user":{"login":"pat"},"created_at":later}]]));
    f.put("inline", json!([[]]));
    f.put("reviews", json!([[]]));
    f.run(&["snooze", ID, "--next-comment", "any"]);
    f.run(&["sync"]);
    assert!(f.run(&["show", ID])["snoozedUntil"].is_null());
    f.put("reviews",json!([[{"user":{"login":"sam"},"submitted_at":later,"body":"Fixed in the latest commit."}]]));
    f.run(&["snooze", ID, "--next-comment", "author"]);
    f.run(&["sync"]);
    assert!(f.run(&["show", ID])["nextComment"].is_null());
    f.run(&["snooze", ID, "--next-comment", "any"]);
    f.run(&["snooze", ID, "--next-push"]);
    f.run(&["sync"]);
    let pr = f.run(&["show", ID]);
    assert!(pr["nextComment"].is_null());
    assert_eq!(pr["nextPush"], true);
    f.run(&["snooze", ID, "--next-comment", "author"]);
    f.run(&["restore", ID]);
    assert!(f.run(&["show", ID])["nextComment"].is_null());
    assert!(!f.call(&["snooze", ID, "--next-comment", "author", "--next-push"]).status.success());
}

#[cfg(target_os = "macos")]
#[test]
fn review_resolves_codex_symlinks_but_preserves_dispatcher_names() {
    let f = Fixture::new();
    let home = f.home.path();
    let bin = home.join("bin");
    fs::create_dir(&bin).unwrap();
    std::os::unix::fs::symlink(home.join("codex"), bin.join("codex")).unwrap();
    let out = f
        .command(&["triage", ID])
        .env_remove("CODIFF_CODEX_PATH")
        .env("PATH", std::env::join_paths([bin.as_path(), home]).unwrap())
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(
        Path::new(f.read("codex-program").trim()),
        home.join("codex").canonicalize().unwrap()
    );

    fs::rename(home.join("codex"), home.join("dispatcher")).unwrap();
    std::os::unix::fs::symlink(home.join("dispatcher"), home.join("codex")).unwrap();
    f.run(&["triage", ID]);
    assert_eq!(Path::new(f.read("codex-program").trim()), home.join("codex"));
}

#[test]
fn sync_deduplicates_preserves_findings_and_resumes_the_same_codex_thread() {
    let f = Fixture::new();
    let calls = f.read("gh-log");
    assert_eq!(f.run(&["list"])["items"].as_array().unwrap().len(), 1);
    assert_eq!(f.run(&["show", ID])["headSha"], f.head);
    assert_eq!(f.read("gh-log"), calls);
    f.run(&["triage", ID]);
    assert_eq!(f.read("reviewed-head"), "head");
    assert!(!f.read("gh-log").contains("pr diff"));
    assert_eq!(f.read("upstream/app.rs"), "next");
    assert!(!Path::new(f.read("workspace").trim()).exists());
    let prompt = f.read("prompt");
    assert!(prompt.contains("Recheck previous issues against both revisions."));
    assert!(prompt.contains("Check this inline reply"));
    assert!(prompt.contains("most consequential first"));
    assert!(prompt.contains("two short sentences"));
    let commands = f.read("codex-log");
    assert!(commands.contains("--subagents"));
    assert!(commands.contains("mcp_servers.sample.enabled=false"));
    if cfg!(target_os = "macos") {
        assert!(commands.contains("--enable network_proxy"));
        assert!(commands.contains("allow_local_binding=true,allow_upstream_proxy=false"));
        assert!(
            commands.contains(r#"domains={"localhost"="allow","127.0.0.1"="allow","::1"="allow"}"#)
        );
    } else {
        assert!(commands.contains("network.enabled=false"));
    }
    assert!(commands.contains("CODIFF_REVIEW_ROOT="));
    assert!(commands.contains("inbox-threads/org/project"));
    assert!(f.home.path().join("inbox-threads/org/project").is_dir());
    assert!(!commands.contains("--ephemeral"));
    let sync = f.run(&["sync"]);
    assert_eq!(
        sync["subscriptions"][0]["reviewThread"],
        json!({"id":THREAD,"name":"org/project PR reviews"})
    );
    assert!(f.read("thread-name").contains("org/project PR reviews"));
    assert_eq!(sync["items"][0]["status"], "feedback");
    let item = &sync["items"][0];
    assert_eq!(item["findings"][0]["line"], 1);
    assert_eq!(
        item["feedback"],
        "Here is some feedback from AI review:\n\n> **Coverage**\n>\n> Exercise the failure\n>\n> `app.rs:1`"
    );
    assert_eq!(
        item["reviewExplanation"],
        "The error path now returns 500. Restore the client error before merging."
    );
    assert_eq!(item["reviewHistory"][0]["reviewExplanation"], item["reviewExplanation"]);
    assert_eq!(item["reviewVersion"], 2);
    assert_eq!(item["workflowState"], "SUCCESS");
    assert!(item["verification"].as_str().unwrap().contains("500"));
    assert_eq!(item["threadId"], THREAD);
    assert_eq!(item["reviewHistory"][0]["headSha"], f.head);
    assert_eq!(item["reviewHistory"][0]["verdict"], "feedback");
    assert_eq!(f.read("codex-log").lines().count(), 1);
    assert_eq!(f.run(&["discuss", ID, "--body", "Why?"])["threadId"], THREAD);
    assert!(f.read("codex-log").lines().last().unwrap().contains(&format!("resume {THREAD}")));
    f.run(&["sync"]);
    let second = f.run(&["discuss", ID, "--body", "What should I test?"]);
    assert_eq!(second["url"], format!("codex://threads/{THREAD}"));
    assert!(f.read("codex-log").lines().last().unwrap().contains(&format!("resume {THREAD}")));
    assert_eq!(f.run(&["show", ID])["discussion"].as_array().unwrap().len(), 4);
    for name in ["review-body", "merge-args"] {
        assert!(!f.home.path().join(name).exists());
    }
}

#[test]
fn connecting_is_explicit_and_unique_and_reset_does_not_resume_a_prs_old_thread() {
    let f = Fixture::new();
    let list = f.run(&["review-threads", "org/project", "--query", "pr review"]);
    assert_eq!(
        f.run(&["review-threads", "org/project", "--query", "unrelated"])["threads"],
        json!([])
    );
    assert_eq!(list["threads"][0]["name"], "PR Review");
    assert!(f.run(&["list"])["subscriptions"][0]["reviewThread"].is_null());
    f.run(&["set-review-thread", "org/project", "--thread-id", THREAD]);
    assert!(!f.call(&["subscribe", "other/project", "--thread-id", THREAD]).status.success());
    assert_eq!(f.run(&["list"])["subscriptions"].as_array().unwrap().len(), 1);
    f.run(&["discuss", ID, "--body", "Prior question"]);
    assert!(f.read("codex-log").contains(&format!("resume {THREAD}")));
    f.run(&["set-review-thread", "org/project", "--thread-id", "new"]);
    f.run(&["discuss", ID, "--body", "New question"]);
    assert!(!f.read("codex-log").lines().last().unwrap().contains("resume"));
    assert!(!f.read("prompt").contains("Prior question"));
    f.run(&["unsubscribe", "org/project"]);
    f.run(&["subscribe", "org/project"]);
    assert!(f.run(&["list"])["subscriptions"][0]["reviewThread"].is_null());
}

#[test]
fn reviews_and_discussions_follow_the_connected_threads_current_model_and_effort() {
    let f = Fixture::new();
    f.put(
        "codiff.jsonc",
        json!({"settings":{"openAIModel":"codiff-model","openAIReasoningEffort":"low"}}),
    );
    f.run(&["set-review-thread", "org/project", "--thread-id", THREAD]);

    let preferences = f.home.path().join("thread-preferences");
    fs::write(&preferences, r#","model":"review-model","reasoningEffort":"high""#).unwrap();
    f.run(&["triage", ID]);
    fs::write(&preferences, r#","model":"changed-model","reasoningEffort":"medium""#).unwrap();
    f.run(&["discuss", ID, "--body", "Why?"]);
    fs::remove_file(preferences).unwrap();
    f.run(&["discuss", ID, "--body", "Older Codex?"]);
    f.run(&["set-review-thread", "org/project", "--thread-id", "new"]);
    f.run(&["discuss", ID, "--body", "Fresh thread"]);

    let log = f.read("codex-log");
    let calls: Vec<_> = log.lines().collect();
    assert_eq!(calls.len(), 4);
    for call in &calls[..3] {
        assert!(call.contains(&format!("resume {THREAD}")));
        assert!(!call.contains("codiff-model"));
        assert!(!call.contains(r#"model_reasoning_effort="low""#));
    }
    assert!(calls[0].contains(r#"-m review-model -c model_reasoning_effort="high""#));
    assert!(calls[1].contains(r#"-m changed-model -c model_reasoning_effort="medium""#));
    assert!(!calls[2].contains(" -m "));
    assert!(!calls[2].contains("model_reasoning_effort"));
    assert!(calls[3].contains(r#"-m codiff-model -c model_reasoning_effort="low""#));
    assert!(!calls[3].contains("resume"));
}

impl Fixture {
    fn probe(&self, program: &str) -> Output {
        self.command(&["verify", ID, "--head-sha", &self.head, "--", program])
            .current_dir(self.home.path().join("upstream"))
            .env("CODEX_THREAD_ID", THREAD)
            .output()
            .unwrap()
    }

    fn verified(&self) -> Value {
        let root = self.home.path();
        assert!(
            Command::new("git")
                .current_dir(root.join("upstream"))
                .args(["checkout", "-q", "--detach", &self.head])
                .status()
                .unwrap()
                .success()
        );
        executable(
            root,
            "probe",
            r#"[ "$CODIFF_VERIFY" = 1 ] && [ "$(/bin/cat app.rs)" = "head" ] || exit 1
echo 'verification output'"#,
        );
        let out = self.probe("probe");
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let proof: Value = serde_json::from_slice(&out.stdout).unwrap();
        let mut result: Value = serde_json::from_str(&self.read("agent-result")).unwrap();
        result["verificationId"] = proof["verificationId"].clone();
        result
    }

    fn record(&self, data: &Value) -> Output {
        self.put("review-input", data.clone());
        self.command(&["record-review", ID, "--head-sha", &self.head, "--input", "-"])
            .env("CODEX_THREAD_ID", THREAD)
            .stdin(fs::File::open(self.home.path().join("review-input")).unwrap())
            .output()
            .unwrap()
    }
}

#[test]
fn desktop_handoff_queues_once_and_tracks_the_actual_start() {
    let f = Fixture::new();
    let db = rusqlite::Connection::open(f.home.path().join("inbox.sqlite3")).unwrap();
    db.execute(
        "INSERT OR REPLACE INTO preferences(id,document) VALUES (1,?1)",
        [json!({"enabled":true,"agent":"codex","automation":"automate"}).to_string()],
    )
    .unwrap();
    f.run(&["set-review-thread", "org/project", "--thread-id", THREAD]);
    f.put("thread-busy", json!(true));
    f.run(&["triage", ID]);
    let handoff = ["review-in-thread", "org/project", "--thread-id", THREAD];
    let status = || {
        let state = f.run(&["status"]);
        state["jobs"].as_array().unwrap().iter().find(|j| j["itemId"] == ID).unwrap().clone()
    };
    assert!(
        !f.call(&[
            "review-in-thread",
            "org/project",
            "--thread-id",
            "22222222-2222-4333-8444-555555555555"
        ])
        .status
        .success()
    );
    assert!(!f.command(&handoff).env("CODEX_THREAD_ID", THREAD).output().unwrap().status.success());
    f.put("fail-queue", json!(true));
    assert!(!f.call(&handoff).status.success());
    assert_eq!(status()["waitingForThread"], true);
    fs::remove_file(f.home.path().join("fail-queue")).unwrap();
    f.run(&handoff);
    assert_eq!(status()["status"], "queued");
    assert_eq!(status()["inThread"], true);
    assert_eq!(status()["waitingForThread"], false);
    assert!(!f.call(&handoff).status.success());
    let prompt = f.read("queued-messages");
    assert_eq!(prompt.matches("begin-review").count(), 1);
    assert!(prompt.contains(&format!("{ID} {}", f.head)));
    let batch = prompt.split("--batch ").nth(1).unwrap().split_whitespace().next().unwrap();
    let begin = |token: &str| {
        f.command(&["begin-review", ID, "--head-sha", &f.head, "--batch", token])
            .env("CODEX_THREAD_ID", THREAD)
            .output()
            .unwrap()
    };
    assert!(!begin("expired").status.success());
    // Simulate an accepted message that was never consumed. The next
    // pass must make it retryable and invalidate the delayed message.
    db.execute(
        "UPDATE jobs SET updated_at=1, document=json_set(document,'$.updatedAt',1) WHERE id=?1",
        [format!("review:{ID}")],
    )
    .unwrap();
    assert!(!begin(batch).status.success());
    f.run(&["drain-reviews"]);
    assert_eq!(status()["waitingForThread"], true);
    f.run(&handoff);
    assert!(!begin(batch).status.success());
    let retry = f.read("queued-messages");
    let batch = retry.rsplit("--batch ").next().unwrap().split_whitespace().next().unwrap();
    let started = begin(batch);
    assert!(started.status.success(), "{}", String::from_utf8_lossy(&started.stderr));
    assert!(!begin(batch).status.success());
    assert_eq!(status()["status"], "running");
    fs::remove_file(f.home.path().join("thread-busy")).unwrap();
    f.run(&["drain-reviews"]);
    assert!(!f.home.path().join("codex-log").exists());
    assert!(f.record(&f.verified()).status.success());
    assert_eq!(status()["status"], "done");
    assert!(!begin(batch).status.success());
}

#[test]
fn active_chat_saves_feedback_and_replaces_its_waiting_job_without_delegation() {
    let f = Fixture::new();
    let db = rusqlite::Connection::open(f.home.path().join("inbox.sqlite3")).unwrap();
    db.execute(
        "INSERT OR REPLACE INTO preferences(id,document) VALUES (1,?1)",
        [json!({"enabled":true,"agent":"codex","automation":"automate"}).to_string()],
    )
    .unwrap();
    f.run(&["set-review-thread", "org/project", "--thread-id", THREAD]);
    f.put("thread-busy", json!(true));
    let queued = f.run(&["triage", ID]);
    assert!(queued["jobs"].as_array().unwrap().iter().any(|j| j["waitingForThread"] == true));
    let wrong = f.command(&["triage", ID]).env("CODEX_THREAD_ID", THREAD).output().unwrap();
    assert!(!wrong.status.success());
    assert!(String::from_utf8_lossy(&wrong.stderr).contains("record-review"));
    let result = f.verified();
    assert!(
        f.run(&["status"])["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|j| j["itemId"] == ID && j["inThread"] == true && j["status"] == "running")
    );
    let mut invalid = result.clone();
    invalid["findings"][0]["line"] = json!(2);
    assert!(!f.record(&invalid).status.success());
    let saved = f.record(&result);
    assert!(saved.status.success(), "{}", String::from_utf8_lossy(&saved.stderr));
    assert!(!f.record(&result).status.success());
    fs::remove_file(f.home.path().join("thread-busy")).unwrap();
    f.run(&["drain-reviews"]);
    f.run(&["sync"]);
    let item = f.run(&["show", ID]);
    assert_eq!(item["status"], "feedback");
    assert_eq!(item["reviewHistory"].as_array().unwrap().len(), 1);
    assert_eq!(item["reviewHistory"][0]["threadId"], THREAD);
    assert_eq!(item["reviewHistory"][0]["command"], "probe");
    assert!(item["feedback"].as_str().unwrap().contains("Exercise the failure"));
    assert_eq!(item["findings"], result["findings"]);
    assert!(
        f.run(&["status"])["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|j| j["itemId"] == ID && j["status"] == "done")
    );
    for name in ["codex-log", "review-body", "merge-args"] {
        assert!(!f.home.path().join(name).exists());
    }
}

#[test]
fn inline_reviews_require_real_success_on_the_reviewed_revision_and_live_ci() {
    let f = Fixture::new();
    executable(f.home.path(), "success", "exit 0");
    let wrong_head = f.probe("success");
    assert!(!wrong_head.status.success());
    assert!(String::from_utf8_lossy(&wrong_head.stderr).contains("reviewed head SHA"));
    let mut result = f.verified();
    executable(f.home.path(), "failed-test", "exit 1");
    assert!(!f.probe("failed-test").status.success());
    assert!(!f.probe("/bin/true").status.success());
    fs::write(f.home.path().join("upstream/app.rs"), "dirty").unwrap();
    assert!(!f.probe("probe").status.success());
    fs::write(f.home.path().join("upstream/app.rs"), "head").unwrap();
    result["findings"] = json!([]);
    result["verdict"] = json!("ready");
    let mut fake = result.clone();
    fake["verificationId"] = json!("made-up");
    fake["command"] = json!("CODIFF_VERIFY=1 probe");
    assert!(!f.record(&fake).status.success());
    f.workflow("failure");
    let out = f.record(&result);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let item = f.run(&["show", ID]);
    assert_ne!(item["status"], "ready");
    assert_eq!(item["verdict"], "ready");
    f.workflow("success");
    assert_eq!(f.run(&["checks", ID])["status"], "ready");
    let other = f.verified();
    f.put("current-json", serde_json::from_str(&f.read("next-json")).unwrap());
    assert!(!f.record(&other).status.success());
    let new = f.run(&["show", ID]);
    assert_eq!(new["headSha"], f.next);
    assert!(new["verdict"].is_null());
}

#[test]
fn verification_cannot_cross_chats_or_overwrite_a_new_review_of_the_same_head() {
    let f = Fixture::new();
    let result = f.verified();
    f.put("review-input", result.clone());
    let other = f
        .command(&["record-review", ID, "--head-sha", &f.head, "--input", "-"])
        .env("CODEX_THREAD_ID", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
        .stdin(fs::File::open(f.home.path().join("review-input")).unwrap())
        .output()
        .unwrap();
    assert!(!other.status.success());
    assert!(String::from_utf8_lossy(&other.stderr).contains("another thread"));
    let second = f.verified();
    assert!(f.record(&second).status.success());
    assert!(!f.record(&result).status.success());
    assert_eq!(f.run(&["show", ID])["reviewHistory"].as_array().unwrap().len(), 1);
}

#[test]
fn inline_review_can_record_a_blocked_decision_but_never_fake_evidence() {
    let f = Fixture::new();
    let pr = f.run(&["show", ID]);
    let mut result = json!({"baseSha":pr["baseSha"],"activity":pr["activity"],"verdict":"ready","complete":true,
        "summary":"Run the missing integration test?","explanation":"The service was unavailable.",
        "findings":[],"verification":"claimed pass","command":"probe"});
    assert!(!f.record(&result).status.success());
    result["verdict"] = json!("decision");
    result["complete"] = json!(false);
    let out = f.record(&result);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let item = f.run(&["show", ID]);
    assert_eq!(item["status"], "decision");
    assert_eq!(item["reviewComplete"], false);
    assert!(item["reviewHistory"][0]["command"].is_null());
}

#[test]
fn another_pr_uses_the_repository_thread_without_inheriting_a_verdict() {
    let f = Fixture::new();
    let mut pages: Value = serde_json::from_str(&f.read("list-json")).unwrap();
    pages[1]["data"]["repository"]["pullRequests"]["nodes"][0]["number"] = json!(43);
    f.put("list-json", pages);
    f.run(&["sync"]);
    f.run(&["triage", ID]);
    let other = "org/project#43";
    f.run(&["discuss", other, "--body", "Any issues?"]);
    assert!(f.read("codex-log").lines().last().unwrap().contains(&format!("resume {THREAD}")));
    assert!(f.read("prompt").contains(other));
    assert!(f.run(&["show", other])["reviewHistory"].is_null());
    assert!(f.run(&["show", ID])["discussion"].is_null());
}

#[test]
fn a_busy_desktop_thread_defers_a_private_message_until_idle() {
    let f = Fixture::new();
    let db = rusqlite::Connection::open(f.home.path().join("inbox.sqlite3")).unwrap();
    db.execute(
        "INSERT OR REPLACE INTO preferences(id,document) VALUES (1,?1)",
        [json!({"enabled":true,"agent":"codex","automation":"monitor"}).to_string()],
    )
    .unwrap();
    f.run(&["set-review-thread", "org/project", "--thread-id", THREAD]);
    f.put("thread-busy", json!(true));
    assert_eq!(f.run(&["discuss", ID, "--body", "private message"])["queued"], true);
    let list = f.run(&["list"]);
    assert!(list["jobs"].as_array().unwrap().iter().any(|j| j["waitingForThread"] == true));
    assert!(!list.to_string().contains("private message"));
    fs::remove_file(f.home.path().join("thread-busy")).unwrap();
    f.put("other-process", json!(true));
    f.run(&["drain-reviews"]);
    assert!(!f.home.path().join("codex-log").exists());
    fs::remove_file(f.home.path().join("other-process")).unwrap();
    f.run(&["drain-reviews"]);
    f.run(&["drain-reviews"]);
    assert_eq!(f.read("codex-log").lines().count(), 1);
    assert!(f.read("prompt").contains("private message"));
}

#[test]
fn an_idle_desktop_writer_and_a_resume_race_both_preserve_the_review() {
    let f = Fixture::new();
    let db = rusqlite::Connection::open(f.home.path().join("inbox.sqlite3")).unwrap();
    db.execute(
        "INSERT OR REPLACE INTO preferences(id,document) VALUES (1,?1)",
        [json!({"enabled":true,"agent":"codex","automation":"monitor"}).to_string()],
    )
    .unwrap();
    f.run(&["triage", ID]);
    let original = f.run(&["show", ID]);
    let locks = f.home.path().join(".codex/thread-writer-locks");
    fs::create_dir_all(&locks).unwrap();
    let writer = fs::File::create(locks.join(format!("{THREAD}.lock"))).unwrap();
    writer.try_lock().unwrap();
    let waiting = |state: &Value| {
        state["jobs"].as_array().unwrap().iter().any(|job| {
            job["itemId"] == ID && job["status"] == "queued" && job["waitingForThread"] == true
        })
    };
    assert!(waiting(&f.run(&["triage", ID])));
    assert_eq!(f.read("codex-log").lines().count(), 1);
    writer.unlock().unwrap();
    drop(writer);
    f.put("writer-race", json!(true));
    assert!(waiting(&f.run(&["drain-reviews"])));
    let item = f.run(&["show", ID]);
    assert_eq!(f.read("codex-log").lines().count(), 2);
    for field in ["lastAttempt", "status", "verdict", "feedback", "reviewHistory", "reviewedAt"] {
        assert_eq!(item[field], original[field], "{field}");
    }
    assert!(item["reviewError"].is_null());
    fs::remove_file(f.home.path().join("writer-race")).unwrap();
    f.run(&["drain-reviews"]);
    f.run(&["drain-reviews"]);
    assert_eq!(f.read("codex-log").lines().count(), 3);
    assert_eq!(f.run(&["show", ID])["reviewHistory"].as_array().unwrap().len(), 2);
}

#[test]
fn blocked_integration_keeps_evidenced_feedback_but_never_approves() {
    let f = Fixture::new();
    let mut result: Value = serde_json::from_str(&f.read("agent-result")).unwrap();
    result["complete"] = json!(false);
    result["verification"] = json!("Local server blocked. Unit test reproduced the regression.");
    f.put("agent-result", result.clone());
    f.run(&["triage", ID]);
    f.run(&["sync"]);
    let item = f.run(&["show", ID]);
    assert_eq!(item["status"], "feedback");
    assert_eq!(item["reviewComplete"], false);
    assert_eq!(item["reviewHistory"][0]["complete"], false);
    assert_eq!(item["findings"], result["findings"]);
    assert_eq!(item["verification"], result["verification"]);
    assert!(item["feedback"].as_str().unwrap().contains("Exercise the failure"));
    assert_eq!(item["reviewExplanation"], result["explanation"]);
    result["verdict"] = json!("ready");
    result["findings"] = json!([]);
    f.put("agent-result", result);
    f.run(&["triage", ID]);
    let next = f.run(&["show", ID]);
    assert_eq!(next["status"], "decision");
    assert_eq!(next["feedback"], "");
    assert_eq!(next["reviewComplete"], false);
}

#[test]
fn a_new_head_reuses_history_but_must_be_verified_again() {
    let f = Fixture::new();
    f.run(&["triage", ID]);
    fs::copy(f.home.path().join("next-json"), f.home.path().join("current-json")).unwrap();
    let changed = f.run(&["checks", ID]);
    assert_eq!(changed["headSha"], f.next);
    assert!(changed["verdict"].is_null());
    assert!(changed["verification"].is_null());
    assert!(changed["reviewExplanation"].is_null());
    assert!(changed["reviewHistory"][0]["reviewExplanation"].is_string());
    assert_eq!(changed["reviewHistory"][0]["headSha"], f.head);
    f.run(&["triage", ID]);
    let item = f.run(&["show", ID]);
    assert_eq!(f.read("reviewed-head"), "next");
    assert!(f.read("prompt").contains("The error path returned 500 on head but 400 on base."));
    assert_eq!(item["reviewHistory"].as_array().unwrap().len(), 2);
    assert!(!f.read("codex-log").lines().last().unwrap().contains("--subagents"));
    assert_eq!(item["reviewHistory"][1]["headSha"], f.next);
    assert_eq!(item["threadId"], THREAD);
    assert!(f.read("codex-log").lines().last().unwrap().contains(&format!("resume {THREAD}")));
}

#[test]
fn action_required_blocks_ready_and_direct_merge_until_ci_passes() {
    let f = Fixture::new();
    assert!(!f.read("gh-log").contains("/actions/runs"));
    f.workflow("action_required");
    f.put("agent-result", json!({
        "verdict":"ready","summary":"The integration passes.","feedback":"",
        "findings":[], "complete":true, "verification":"Both dev and preview render the expected values."
    }));
    f.run(&["triage", ID]);
    let item = f.run(&["show", ID]);
    assert_eq!(item["status"], "decision");
    assert_eq!(item["summary"], "CI approval required");
    assert_eq!(item["workflowState"], "ACTION_REQUIRED");
    assert_eq!(item["checks"][0]["status"], "pending");
    assert!(!f.call(&["merge", ID, "--action", "merge", "--head-sha", &f.head]).status.success());
    assert!(!f.home.path().join("merge-args").exists());
    f.workflow("success");
    let sync = f.run(&["sync"]);
    assert_eq!(sync["items"][0]["status"], "ready");
    assert_eq!(f.read("codex-log").lines().count(), 1);
}

#[test]
fn missing_ci_stays_unverified_without_blocking_an_explicit_manual_merge() {
    let f = Fixture::new();
    f.put("workflows-json", json!([{"total_count":0,"workflow_runs":[]}]));
    let db = rusqlite::Connection::open(f.home.path().join("inbox.sqlite3")).unwrap();
    db.execute(
        "UPDATE items SET document=json_patch(document,?1) WHERE id=?2",
        (
            json!({"reviewVersion":2,"reviewedAt":1,"verification":"The focused tests passed.",
            "verdict":"ready","workflowState":"SUCCESS","status":"ready"})
            .to_string(),
            ID,
        ),
    )
    .unwrap();
    let sync = f.run(&["sync"]);
    let item = &sync["items"][0];
    assert_eq!(item["workflowState"], "NONE");
    assert_eq!(item["status"], "decision");
    fs::remove_file(f.home.path().join("workflows-json")).unwrap();
    let unavailable = f.run(&["checks", ID]);
    assert_eq!(unavailable["workflowState"], "UNKNOWN");
    assert_eq!(unavailable["status"], "decision");
    f.run(&["merge", ID, "--action", "merge", "--head-sha", &f.head]);
    assert!(!f.read("merge-args").contains("--admin"));
    assert!(!f.home.path().join("codex-log").exists());
}

#[test]
fn failed_review_keeps_the_thread_and_retires_previous_feedback() {
    let f = Fixture::new();
    f.run(&["triage", ID]);
    f.put("provider-error", json!(true));
    let out = f.call(&["triage", ID]);
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("Review paused by provider"));
    let item = f.run(&["show", ID]);
    assert_eq!(item["manualRetry"], true);
    assert_eq!(item["threadId"], THREAD);
    assert_eq!(item["reviewHistory"][0]["verdict"], "feedback");
    assert!(item["feedback"].is_null() && item["verdict"].is_null());
    assert!(item["reviewExplanation"].is_null());
    assert_eq!(item["status"], "decision");
    let sync = f.run(&["sync"]);
    assert_eq!(sync["items"][0]["manualRetry"], true);
    assert_ne!(sync["items"][0]["status"], "feedback");
}

#[test]
fn a_probe_cannot_validate_a_finding_outside_the_diff() {
    let f = Fixture::new();
    let mut result: Value = serde_json::from_str(&f.read("agent-result")).unwrap();
    result["findings"][0]["line"] = json!(50);
    f.put("agent-result", result);
    f.run(&["triage", ID]);
    let item = f.run(&["show", ID]);
    assert_eq!(item["status"], "decision");
    assert_eq!(item["feedback"], "");
    assert!(item["findings"].as_array().unwrap().is_empty());
}

#[test]
fn a_bad_anchor_cannot_hide_other_findings_or_leak_into_the_draft() {
    let f = Fixture::new();
    let mut result: Value = serde_json::from_str(&f.read("agent-result")).unwrap();
    result["summary"] = json!("Unchanged file");
    result["feedback"] = json!("Also change unchanged.rs");
    result["findings"].as_array_mut().unwrap().insert(
        0,
        json!({
            "title":"Unchanged file","body":"Unrelated","path":"unchanged.rs","line":1
        }),
    );
    f.put("agent-result", result);
    f.run(&["triage", ID]);
    let item = f.run(&["show", ID]);
    assert_eq!(item["status"], "feedback");
    assert_eq!(item["agentSummary"], "Coverage");
    assert!(item["reviewExplanation"].is_null());
    assert!(item["reviewHistory"][0]["reviewExplanation"].is_null());
    assert_eq!(item["findings"].as_array().unwrap().len(), 1);
    assert_eq!(
        item["feedback"],
        "Here is some feedback from AI review:\n\n> **Coverage**\n>\n> Exercise the failure\n>\n> `app.rs:1`"
    );
    assert_eq!(item["reviewHistory"][0]["findings"], item["findings"]);
}

#[test]
fn decision_locations_are_checked_and_stay_with_the_reviewed_revision() {
    let f = Fixture::new();
    let mut result = json!({
        "verdict":"decision","complete":false,"verification":"","feedback":"","findings":[],
        "summary":"Keep the previous error response?",
        "explanation":"Keep it until callers accept the new response. Check the error handler.",
        "decisionLocation":{"path":"app.rs","line":1}
    });
    f.put("agent-result", result.clone());
    f.run(&["triage", ID]);
    assert!(f.read("prompt").contains("single short question"));
    let item = f.run(&["checks", ID]);
    assert_eq!(item["status"], "decision");
    assert_eq!(item["agentSummary"], result["summary"]);
    assert_eq!(item["decisionLocation"], result["decisionLocation"]);
    assert_eq!(item["findings"], json!([]));
    for location in [json!({"path":"app.rs","line":99}), json!({"path":"other.rs","line":1})] {
        result["decisionLocation"] = location;
        f.put("agent-result", result.clone());
        f.run(&["triage", ID]);
        let item = f.run(&["show", ID]);
        assert!(item["decisionLocation"].is_null());
        assert_eq!(item["reviewExplanation"], result["explanation"]);
    }
}

#[test]
fn text_alone_cannot_verify_a_review() {
    let f = Fixture::new();
    f.put("no-probe", json!(true));
    f.run(&["triage", ID]);
    let item = f.run(&["show", ID]);
    assert_eq!(item["status"], "decision");
    assert_ne!(item["verdict"], "feedback");
    assert!(item["reviewExplanation"].is_null());
    assert!(item["feedback"].as_str().unwrap_or_default().is_empty());
    assert!(item["findings"].as_array().is_none_or(Vec::is_empty));

    // Even with a command event, a legacy response has no verification result.
    fs::remove_file(f.home.path().join("no-probe")).unwrap();
    f.put(
        "agent-result",
        json!({
            "verdict":"ready","summary":"Looks fine.","feedback":"","findings":[]
        }),
    );
    f.run(&["triage", ID]);
    assert_eq!(f.read("codex-log").lines().count(), 2);
    let item = f.run(&["show", ID]);
    assert_eq!(item["status"], "decision");
    assert_ne!(item["verdict"], "ready");
}

#[test]
fn merge_during_review_retires_the_job_and_survives_a_stale_sync() {
    let f = Fixture::new();
    let mut merged: Value = serde_json::from_str(&f.read("current-json")).unwrap();
    merged["data"]["repository"]["pullRequest"]["state"] = json!("MERGED");
    f.put("advance", merged);
    // The agent completes on the same SHA, after the merge. No review was applied.
    assert!(!f.call(&["triage", ID]).status.success());
    let item = f.run(&["show", ID]);
    assert_eq!(item["status"], "merged");
    assert!(item["reviewError"].is_null());
    let jobs = f.run(&["list"])["jobs"].as_array().unwrap().clone();
    let job = jobs.iter().find(|job| job["itemId"] == ID).unwrap();
    assert_eq!(job["status"], "done");
    assert!(job["error"].is_null());
    // The paginated response still contains the open PR from before the merge.
    f.run(&["sync"]);
    assert_eq!(f.run(&["list", "--status", "decision"])["items"], json!([]));
    assert_eq!(f.run(&["list", "--status", "merged"])["items"][0]["id"], ID);
}

#[test]
fn stale_review_cannot_land_on_a_new_head_or_be_published() {
    let f = Fixture::new();
    fs::rename(f.home.path().join("next-json"), f.home.path().join("advance")).unwrap();
    assert!(!f.call(&["triage", ID]).status.success());
    let item = f.run(&["show", ID]);
    assert_eq!(item["headSha"], f.next);
    assert!(item["reviewedAt"].is_null() && item["feedback"].is_null());
    for (verb, action) in [("review", "approve"), ("merge", "override")] {
        assert!(!f.call(&[verb, ID, "--action", action, "--head-sha", &f.head]).status.success());
    }
    assert!(!f.home.path().join("review-args").exists());
    assert!(!f.home.path().join("merge-args").exists());
}

#[test]
fn approval_then_request_changes_overrides_feedback_on_the_same_commit() {
    let f = Fixture::new();
    f.run(&["triage", ID]);
    assert_eq!(f.run(&["show", ID])["status"], "feedback");
    let mut data: Value = serde_json::from_str(&f.read("current-json")).unwrap();
    let mut reviews = Vec::new();
    for (action, state, merge, status) in [
        ("approve", "APPROVED", "CLEAN", "ready"),
        ("request_changes", "CHANGES_REQUESTED", "BLOCKED", "waiting"),
    ] {
        let pull = &mut data["data"]["repository"]["pullRequest"];
        reviews.push(json!({"id":state,"state":state,"viewerDidAuthor":true,"updatedAt":"now"}));
        pull["reviews"] = json!({"totalCount":reviews.len(),"nodes":reviews});
        pull["latestOpinionatedReviews"] = json!({"nodes":[
            {"viewerDidAuthor":true,"state":state,"commit":{"oid":f.head}}
        ]});
        pull["reviewDecision"] = json!(state);
        pull["mergeStateStatus"] = json!(merge);
        f.put("after-review", data.clone());
        let snapshot =
            f.run(&["review", ID, "--action", action, "--head-sha", &f.head, "--body", "Feedback"]);
        let saved = &snapshot["items"][0];
        assert_eq!(saved["viewerReview"], state);
        assert_eq!(saved["status"], status);
        assert!(saved["verdict"].is_null());
        assert_eq!(saved["reviewHistory"][0]["verdict"], "feedback");
        let pull = &data["data"]["repository"]["pullRequest"];
        f.put("list-json", json!([{"data":{"repository":{"pullRequests":{"nodes":[pull]}}}}]));
        assert_eq!(f.run(&["sync"])["items"][0]["status"], status);
        assert_eq!(f.run(&["list", "--status", status])["items"][0]["id"], ID);
    }
    assert_eq!(f.read("codex-log").lines().count(), 1);
}

#[test]
fn explicit_writes_use_the_reviewed_commit_and_keep_feedback_off_the_command_line() {
    let f = Fixture::new();
    let feedback = "Please add coverage.\nThanks!";
    f.run(&[
        "review",
        ID,
        "--action",
        "request_changes",
        "--head-sha",
        &f.head,
        "--body",
        feedback,
    ]);
    assert_eq!(
        f.read("review-args").trim(),
        "api --hostname github.com --method POST repos/org/project/pulls/42/reviews --input -"
    );
    assert_eq!(
        serde_json::from_str::<Value>(&f.read("review-body")).unwrap(),
        json!({"body":feedback,"commit_id":f.head,"event":"REQUEST_CHANGES"})
    );
    f.run(&["merge", ID, "--action", "queue", "--head-sha", &f.head, "--method", "rebase"]);
    assert_eq!(
        f.read("merge-args").trim(),
        format!("pr merge 42 --repo org/project --match-head-commit {} --auto --rebase", f.head)
    );
}

#[test]
fn background_handoff_reviews_once_and_never_publishes() {
    use std::time::{Duration, Instant};
    let f = Fixture::new();
    let db = rusqlite::Connection::open(f.home.path().join("inbox.sqlite3")).unwrap();
    db.execute(
        "INSERT OR REPLACE INTO preferences(id,document) VALUES (1,?1)",
        [json!({"enabled":true,"agent":"codex","automation":"automate","initialReview":"24h"})
            .to_string()],
    )
    .unwrap();
    db.execute("UPDATE items SET document=json_set(document,'$.firstSeenAt',updated_at)", [])
        .unwrap();
    let mut daemon = f.command(&["daemon"]).spawn().unwrap();
    let start = Instant::now();
    let mut done = false;
    while start.elapsed() < Duration::from_secs(12) {
        if db
            .query_row(
                "SELECT json_extract(document,'$.threadId') FROM items WHERE id=?1
                    AND json_array_length(document,'$.discussion') >= 2",
                [ID],
                |r| r.get::<_, String>(0),
            )
            .is_ok()
        {
            done = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = daemon.kill();
    daemon.wait().unwrap();
    assert!(done);
    let item = f.run(&["show", ID]);
    assert_eq!(item["threadId"], THREAD);
    assert_eq!(item["status"], "feedback");
    f.run(&["sync"]);
    assert_eq!(f.read("codex-log").lines().count(), 2);
    assert!(!f.home.path().join("review-args").exists());
    assert!(!f.home.path().join("merge-args").exists());
}

#[test]
fn a_sync_revalidates_shared_heads_once_and_keeps_pr_specific_retries() {
    let f = Fixture::new();
    let mut pages: Value = serde_json::from_str(&f.read("list-json")).unwrap();
    let nodes = &mut pages[0]["data"]["repository"]["pullRequests"]["nodes"];
    let mut first = nodes[0].clone();
    first["latestOpinionatedReviews"] =
        json!({"nodes":[{"viewerDidAuthor":true,"state":"APPROVED","commit":{"oid":f.head}}]});
    let mut second = first.clone();
    second["number"] = json!(43);
    *nodes = json!([first, second]);
    f.put("list-json", pages);
    f.put("workflows-json",json!([{"total_count":1,"workflow_runs":[
        {"id":10,"event":"pull_request","head_sha":f.head,"status":"completed","conclusion":"failure","pull_requests":[{"number":42}]}
    ]}]));
    for pass in 1..=2 {
        if pass == 2 {
            f.put("unchanged", json!(true));
            fs::remove_file(f.home.path().join("workflows-json")).unwrap();
        }
        let result = f.run(&["sync"]);
        assert_eq!(f.read("gh-log").matches("/actions/runs?").count(), pass);
        for item in result["items"].as_array().unwrap() {
            assert_eq!(item["workflowState"], "FAILURE");
            assert_eq!(item["canRetryChecks"], item["number"] == 42);
        }
    }
    fs::remove_file(f.home.path().join("unchanged")).unwrap();
    f.workflow("success");
    let ready = f.run(&["sync"]);
    assert_eq!(ready["items"][0]["status"], "ready");
    f.workflow("action_required");
    let blocked = f.run(&["sync"]);
    assert_eq!(blocked["items"][0]["workflowState"], "ACTION_REQUIRED");
    f.put("workflows-json", json!([{"total_count":2,"workflow_runs":[]}]));
    assert_eq!(f.run(&["sync"])["items"][0]["workflowState"], "UNKNOWN");
}

#[test]
fn a_rate_limit_stops_the_remaining_batch_without_trusting_stale_checks() {
    let f = Fixture::new();
    let mut pages: Value = serde_json::from_str(&f.read("list-json")).unwrap();
    let nodes = &mut pages[0]["data"]["repository"]["pullRequests"]["nodes"];
    let template = nodes[0].clone();
    *nodes=Value::Array((42..52).map(|number|{
        let mut pr=template.clone();
        let head=format!("{number:040x}");
        pr["number"]=json!(number);
        pr["headRefOid"]=json!(head);
        pr["latestOpinionatedReviews"]=json!({"nodes":[{"viewerDidAuthor":true,"state":"APPROVED","commit":{"oid":head}}]});
        pr
    }).collect());
    f.put("list-json", pages);
    f.put("limited", json!(true));
    let result = f.run(&["sync"]);
    assert!((1..=2).contains(&f.read("gh-log").matches("/actions/runs?").count()));
    let rows = result["items"].as_array().unwrap();
    assert_eq!(rows.len(), 10);
    assert!(
        rows.iter().all(|item| item["workflowState"] == "UNKNOWN" && item["status"] != "ready")
    );
}

impl Fixture {
    fn queue_background(&self, automatic: bool) {
        let db = rusqlite::Connection::open(self.home.path().join("inbox.sqlite3")).unwrap();
        db.execute(
            "INSERT OR REPLACE INTO preferences(id,document) VALUES (1,?1)",
            [json!({"enabled":true,"agent":"codex","automation":"review","initialReview":"all","reviewDelayMinutes":0})
                .to_string()],
        )
        .unwrap();
        let item = self.run(&["show", ID]);
        self.put("view-json", json!({"body":"Test PR","comments":[],"reviews":[],"headRefOid":item["headSha"],"state":"OPEN","isDraft":false}));
        let job = json!({"id":format!("review:{ID}"),"itemId":ID,"repo":"org/project",
            "label":"Review PR","status":"queued","headSha":item["headSha"],
            "baseRef":item["baseRef"],"activity":item["activity"],"automatic":automatic});
        db.execute(
            "INSERT OR REPLACE INTO jobs(id,updated_at,document) VALUES(?1,1,?2)",
            [format!("review:{ID}"), job.to_string()],
        )
        .unwrap();
    }
    fn connect_reviewer(&self) {
        self.run(&["set-review-thread", "org/project", "--thread-id", THREAD]);
        fs::write(
            self.home.path().join("thread-preferences"),
            r#","model":"review-model","reasoningEffort":"high""#,
        )
        .unwrap();
    }
}

#[test]
fn background_reviews_borrow_preferences_without_replacing_the_connected_chat() {
    let f = Fixture::new();
    f.connect_reviewer();
    let reference = f.home.path().join(".codex/skills/project-pr-reviews/references");
    fs::create_dir(&reference).unwrap();
    fs::write(reference.join("cases.md"), "Unabridged examples").unwrap();
    f.queue_background(true);
    f.run(&["drain-reviews"]);
    let log = f.read("codex-log");
    assert!(log.contains("--ephemeral") && log.contains("--subagents"));
    assert!(log.contains("tool_output_token_limit=2400"));
    assert!(log.contains("model_auto_compact_token_limit=48000"));
    assert!(log.contains(r#"-m review-model -c model_reasoning_effort="high""#));
    assert!(!log.contains("resume"));
    let prompt = f.read("prompt");
    assert!(prompt.contains("Check the Windows path on #42"));
    assert!(prompt.contains("references/cases.md"));
    assert!(!prompt.contains("Unabridged examples"));
    assert_eq!(f.read("examples"), "Unabridged examples");
    assert!(
        prompt.contains("review/patch.diff")
            && prompt.contains("-base")
            && prompt.contains("+head")
    );
    assert!(prompt.contains(r#"fork_turns="none""#));
    assert!(prompt.contains("CODIFF_VERIFY=1"));
    assert!(!f.home.path().join("thread-name").exists());
    let item = f.run(&["show", ID]);
    assert_eq!(item["threadId"], THREAD);
    assert_eq!(item["reviewHistory"][0]["threadId"], THREAD);
    let run = &item["reviewHistory"][0]["run"];
    assert_eq!(run["mode"], "isolated");
    assert_eq!(run["automatic"], true);
    assert!(run["startedAt"].is_number());
    assert_eq!(run["focus"], "full");
    assert_eq!(run["patchScope"], "full");
    assert_eq!(run["commands"], 1);
    assert_eq!(run["nonzeroExits"], 0);
    assert_eq!(
        run["usage"],
        json!({"input_tokens":12345,"cached_input_tokens":6789,"output_tokens":321})
    );
    assert_eq!(item["status"], "feedback");
    f.run(&["discuss", ID, "--body", "Why?"]);
    let calls = f.read("codex-log");
    let last = calls.lines().last().unwrap();
    assert!(last.contains(&format!("resume {THREAD}")));
    assert!(!last.contains("--ephemeral"));
    assert!(f.read("prompt").contains("Exercise the failure"));
    assert!(f.read("prompt").contains("500 on head but 400 on base"));
}

#[test]
fn a_batch_falls_back_to_the_thread_if_turn_summaries_are_unavailable() {
    let f = Fixture::new();
    f.connect_reviewer();
    f.put("no-summary", json!(true));
    f.queue_background(false);
    f.run(&["drain-reviews"]);
    assert!(f.read("codex-log").contains(&format!("resume {THREAD}")));
    assert_eq!(f.run(&["show", ID])["reviewHistory"][0]["run"]["mode"], "thread");
}

#[test]
fn isolated_review_cannot_claim_ready_without_running_a_probe() {
    let f = Fixture::new();
    f.connect_reviewer();
    f.queue_background(false);
    f.put("no-probe", json!(true));
    f.put(
        "agent-result",
        json!({"verdict":"ready","summary":"Looks fine",
        "complete":true,"verification":"Everything passed","findings":[]}),
    );
    f.run(&["drain-reviews"]);
    let item = f.run(&["show", ID]);
    assert_eq!(item["reviewHistory"][0]["run"]["mode"], "isolated");
    assert_eq!(item["verdict"], "decision");
    assert_eq!(item["reviewComplete"], false);
}

#[test]
fn upgrade_defers_legacy_automatic_jobs_but_allows_manual_reviews() {
    let f = Fixture::new();
    f.connect_reviewer();
    f.queue_background(true);
    let db = rusqlite::Connection::open(f.home.path().join("inbox.sqlite3")).unwrap();
    db.execute("UPDATE preferences SET document=json_remove(document,'$.reviewDelayMinutes')", [])
        .unwrap();
    db.execute(
        "UPDATE items SET document=json_set(json_remove(document,'$.headSeenAt'),'$.updatedAt',unixepoch()) WHERE id=?1",
        [ID],
    ).unwrap();
    let mut current: Value = serde_json::from_str(&f.read("current-json")).unwrap();
    let updated: String =
        db.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%SZ','now')", [], |row| row.get(0)).unwrap();
    current["data"]["repository"]["pullRequest"]["updatedAt"] = json!(updated);
    f.put("current-json", current);
    f.run(&["drain-reviews"]);
    assert!(!f.home.path().join("codex-log").exists());
    assert!(f.run(&["show", ID])["automaticReviewAfter"].is_number());
    f.run(&["triage", ID]);
    let reviewed = f.run(&["show", ID]);
    assert!(reviewed["reviewedAt"].is_number());
    assert!(reviewed["automaticReviewAfter"].is_null());
    assert_eq!(reviewed["reviewHistory"][0]["run"]["automatic"], false);
}

#[test]
fn a_push_before_the_first_sync_cannot_launch_a_stale_review() {
    let f = Fixture::new();
    f.connect_reviewer();
    f.queue_background(true);
    fs::copy(f.home.path().join("next-json"), f.home.path().join("current-json")).unwrap();
    f.put("view-json", json!({"headRefOid":f.next,"state":"OPEN","isDraft":false}));
    f.run(&["drain-reviews"]);
    assert!(!f.home.path().join("codex-log").exists());
    let item = f.run(&["show", ID]);
    assert_eq!(item["headSha"], f.next);
    assert!(item["reviewError"].is_null() && item["lastAttempt"].is_null());
    assert!(item["reviewedAt"].is_null());
}

#[test]
fn automatic_followups_recheck_discussion_then_the_new_head() {
    let f = Fixture::new();
    f.connect_reviewer();
    f.queue_background(true);
    f.run(&["drain-reviews"]);
    let mut update: Value = serde_json::from_str(&f.read("current-json")).unwrap();
    update["data"]["repository"]["pullRequest"]["comments"] =
        json!({"totalCount":1,"nodes":[{"id":"reply","updatedAt":"2026-06-21T00:00:00Z"}]});
    f.put("current-json", update);
    let changed = f.run(&["checks", ID]);
    assert!(changed["reviewedAt"].is_null());
    f.queue_background(true);
    f.run(&["drain-reviews"]);
    let history = f.run(&["show", ID])["reviewHistory"].clone();
    assert_eq!(history[1]["run"]["focus"], "discussion");
    assert!(f.read("prompt").contains("run fresh decisive tests"));
    fs::copy(f.home.path().join("next-json"), f.home.path().join("current-json")).unwrap();
    f.run(&["checks", ID]);
    f.queue_background(true);
    f.put("no-probe", json!(true));
    f.run(&["drain-reviews"]);
    let latest = f.run(&["show", ID]);
    assert_eq!(latest["reviewHistory"][2]["run"]["focus"], "revision");
    assert_eq!(latest["reviewHistory"][2]["run"]["patchScope"], "revision");
    let prompt = f.read("prompt");
    assert!(prompt.contains("review/revision.diff"));
    assert!(prompt.contains("-head") && prompt.contains("+next"));
    assert!(prompt.contains(r#""newOrModified":["app.rs"]"#));
    assert_eq!(latest["verdict"], "decision");
    assert_eq!(f.read("codex-log").lines().count(), 3);
}

#[test]
fn isolated_review_rejects_results_for_a_superseded_head() {
    let f = Fixture::new();
    f.connect_reviewer();
    f.queue_background(true);
    fs::rename(f.home.path().join("next-json"), f.home.path().join("advance")).unwrap();
    f.run(&["drain-reviews"]);
    let item = f.run(&["show", ID]);
    assert_eq!(item["headSha"], f.next);
    assert!(item["reviewedAt"].is_null());
    assert!(item["verdict"].is_null());
    assert_eq!(f.run(&["list"])["subscriptions"][0]["reviewThread"]["id"], THREAD);
}
