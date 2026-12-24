//! Exercise the public CLI against a private SQLite cache. Empty PATH makes
//! any accidental network dependency on gh a test failure.
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::process::{Command, Output};
use std::time::{SystemTime, UNIX_EPOCH};
use tempfile::TempDir;

struct Inbox(TempDir);

impl Inbox {
    fn new() -> Self {
        let fixture = Self(tempfile::tempdir().unwrap());
        fixture.query(&["subscribe", "team/project", "--json"]);
        fixture
    }

    fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_codiff"))
            .env("CODIFF_CONFIG_DIR", self.0.path())
            .env("PATH", self.0.path())
            .arg("inbox")
            .args(args)
            .output()
            .unwrap()
    }

    fn query(&self, args: &[&str]) -> Value {
        let output = self.run(args);
        assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
        serde_json::from_slice(&output.stdout).unwrap()
    }

    fn insert(&self, number: u64, updated: i64, extra: Value) {
        let id = format!("team/project#{number}");
        let mut item = json!({
            "id":id, "repo":"team/project", "number":number, "updatedAt":updated,
            "author":"Sam", "title":"Test", "status":"ready", "headSha":"a"
        });
        item.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        Connection::open(self.0.path().join("inbox.sqlite3"))
            .unwrap()
            .execute(
                "INSERT INTO items(id,repo,updated_at,document) VALUES(?1,'team/project',?2,?3)",
                params![id, updated, item.to_string()],
            )
            .unwrap();
    }

    fn numbers(&self, filters: &[&str]) -> Vec<u64> {
        let output = self.query(&[&["list", "--fields", "number"], filters].concat());
        output.as_array().unwrap().iter().map(|item| item["number"].as_u64().unwrap()).collect()
    }
}

#[test]
fn github_state_includes_hidden_and_waiting_items_without_changing_the_attention_list() {
    let db = Inbox::new();
    db.insert(1, 100, json!({}));
    db.insert(2, 200, json!({"status":"waiting","draft":true}));
    db.insert(3, 300, json!({"status":"merged","merged":true}));
    db.insert(4, 400, json!({"status":"waiting","closed":true}));
    db.insert(5, 500, json!({}));
    db.insert(6, 600, json!({}));
    db.query(&["snooze", "team/project#5", "--next-push", "--json"]);
    db.query(&["remove", "team/project#6", "--json"]);
    assert_eq!(db.numbers(&[]), [1]);
    assert_eq!(db.numbers(&["--state", "open"]), [6, 5, 2, 1]);
    assert_eq!(db.numbers(&["--state", "open", "--no-drafts"]), [6, 5, 1]);
    assert_eq!(db.numbers(&["--state", "closed"]), [4]);
    assert_eq!(db.numbers(&["--state", "merged"]), [3]);
    assert_eq!(db.numbers(&["--state", "all"]), db.numbers(&["--all"]));
    assert_eq!(db.numbers(&["--state", "open", "--status", "snoozed"]), [5]);
    assert_eq!(db.numbers(&["--state", "open", "--status", "removed"]), [6]);
    assert!(!db.run(&["list", "--state", "pending"]).status.success());
}

#[test]
fn update_bounds_are_inclusive_and_ties_use_numeric_pr_order() {
    let db = Inbox::new();
    db.insert(13, 99, json!({}));
    db.insert(12, 100, json!({}));
    db.insert(2, 100, json!({}));
    db.insert(3, 200, json!({}));
    db.insert(4, 201, json!({}));
    assert_eq!(db.numbers(&["--since", "100", "--until", "200"]), [3, 2, 12]);
    assert_eq!(db.numbers(&["--since", "1970-01-01T00:01:40Z", "--until", "100"]), [2, 12]);
    assert!(db.numbers(&["--since", "202"]).is_empty());
    for args in [
        &["list", "--since", "201", "--until", "200"][..],
        &["list", "--created-since", "201", "--created-until", "200"],
        &["list", "--since", "6hours"],
        &["list", "--since", "9223372036854775807d"],
        &["list", "--until", "invalid"],
    ] {
        let error = db.run(args);
        assert!(!error.status.success() && error.stdout.is_empty(), "{args:?}");
    }
}

#[test]
fn durations_are_ages_relative_to_the_current_time_for_both_bounds() {
    let db = Inbox::new();
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() as i64;
    db.insert(1, now - 60, json!({}));
    db.insert(2, now - 3600, json!({}));
    db.insert(3, now - 43200, json!({}));
    db.insert(4, now - 172800, json!({}));
    assert_eq!(db.numbers(&["--since", "6h", "--until", "30m"]), [2]);
    assert_eq!(db.numbers(&["--since", "1d", "--until", "7200s"]), [3]);
}

#[test]
fn creation_time_is_independent_of_activity_and_missing_creation_times_are_explicit() {
    let db = Inbox::new();
    db.insert(1, 500, json!({"createdAt":1}));
    db.insert(2, 400, json!({"createdAt":200,"author":"Alex"}));
    db.insert(3, 300, json!({"createdAt":100,"author":"Taylor"}));
    db.insert(4, 600, json!({"createdAt":110,"draft":true,"author":"Taylor"}));
    let range = ["--state", "open", "--created-since", "100", "--created-until", "200"];
    assert_eq!(db.numbers(&range), [4, 2, 3]);
    let filtered =
        [&range[..], &["--no-drafts", "--exclude-author", "@aLeX", "--repo", "Team/Project"]]
            .concat();
    assert_eq!(db.numbers(&filtered), [3]);
    // Legacy rows can be ignored only when excluded by other filters.
    db.insert(5, 50, json!({}));
    assert_eq!(db.numbers(&[&range[..], &["--since", "300", "--until", "400"]].concat()), [2, 3]);
    let error = db.run(&["list", "--created-since", "100", "--json"]);
    assert!(!error.status.success());
    assert!(String::from_utf8_lossy(&error.stderr).contains("codiff inbox sync"));
}

#[test]
fn projections_keep_requested_keys_and_leave_the_full_snapshot_contract_intact() {
    let db = Inbox::new();
    db.insert(1, 100, json!({"checks":[{"name":"test","status":"pending"}]}));
    let projected = db.query(&["list", "--fields", "number, checks", "--json"]);
    assert_eq!(projected, json!([{"number":1,"checks":[{"name":"test","status":"pending"}]}]));
    assert_eq!(
        db.query(&["show", "team/project#1", "--fields", "title,headSha"]),
        json!({"title":"Test","headSha":"a"})
    );
    for fields in ["", "unknownKey", "title,", "title,,number"] {
        assert!(!db.run(&["list", "--fields", fields]).status.success());
    }
    assert!(!db.run(&["remove", "team/project#1", "--fields", "id"]).status.success());
    let full = db.query(&["list", "--json"]);
    assert_eq!(full["items"][0]["number"], 1);
    assert_eq!(full["subscriptions"][0]["repo"], "team/project");
    assert!(full["settings"].is_object() && full["jobs"].is_array());
}

#[test]
fn commit_and_review_times_are_optional_on_cached_prs() {
    let db = Inbox::new();
    db.insert(8, 100, json!({}));
    assert_eq!(
        db.query(&["list", "--fields", "committedAt,reviewedAt"]),
        json!([{"committedAt":null,"reviewedAt":null}])
    );
    db.insert(7, 200, json!({"committedAt":60,"reviewedAt":120}));
    assert_eq!(
        db.query(&["list", "--fields", "committedAtIso,reviewedAtIso"]),
        json!([
            {"committedAtIso":"1970-01-01T00:01:00Z","reviewedAtIso":"1970-01-01T00:02:00Z"},
            {"committedAtIso":null,"reviewedAtIso":null}
        ])
    );
}

#[test]
fn compact_utc_and_ci_projections_preserve_totals_and_signal_incomplete_results() {
    let db = Inbox::new();
    db.insert(
        7,
        1_735_689_600,
        json!({
            "checkState":"FAILURE",
            "checkCount": 3,
            "checks":[{"status":"success"},{"status":"failure"},{"status":"pending"}],
        }),
    );
    db.insert(8, 100, json!({
        "checkState":"SUCCESS","checkCount":103,"checksTruncated":true,
        "checks":[{"status":"success"},{"status":"success","name":"102 additional checks (overall status)"}]
    }));
    assert_eq!(
        db.query(&["list", "--fields", "number,updatedAtIso,checkSummary"]),
        json!([
            {"number":7,"updatedAtIso":"2025-01-01T00:00:00Z",
            "checkSummary":{"total":3,"failed":1,"pending":1,"state":"FAILURE","incomplete":false}},
            {"number":8,"updatedAtIso":"1970-01-01T00:01:40Z",
            "checkSummary":{"total":103,"failed":0,"pending":0,"state":"SUCCESS","incomplete":true}}
        ])
    );
    let error = db.run(&["list", "--fields", "number,updatedAtIso,chekSummary"]);
    assert!(!error.status.success() && error.stdout.is_empty());
    assert!(String::from_utf8_lossy(&error.stderr).contains("chekSummary"));
    let original = db.query(&["show", "team/project#7", "--json"]);
    assert_eq!(original["updatedAt"], 1_735_689_600);
    assert!(original.get("updatedAtIso").is_none() && original.get("checkSummary").is_none());
}

#[test]
fn legacy_truncated_checks_and_unrelated_command_flags() {
    let db = Inbox::new();
    let mut checks = vec![json!({"status":"success"}); 100];
    checks.push(json!({"name":"5 additional checks (overall status)","status":"failure"}));
    db.insert(9, 100, json!({"checks":checks,"checkState":"FAILURE"}));
    assert_eq!(
        db.query(&["list", "--fields", "checkSummary"])[0]["checkSummary"],
        json!({"total":105,"failed":0,"pending":0,"state":"FAILURE","incomplete":true})
    );
    for flag in ["--commit", "--branch", "--run-id", "--attempt", "--job-id"] {
        assert!(!db.run(&["remove", "team/project#9", flag, "1"]).status.success());
    }
    assert_eq!(db.query(&["show", "team/project#9", "--json"])["removed"], false);
}

#[test]
fn behind_is_advisory_for_reviewed_prs_even_in_an_older_cache() {
    let db = Inbox::new();
    let reviewed = json!({
        "status":"decision", "mergeState":"BEHIND", "baseRef":"trunk",
        "reviewDecision":"REVIEW_REQUIRED", "verdict":"ready", "reviewVersion":2,
        "verification":"Tests passed", "reviewComplete":true, "agentSummary":"Handles empty paths.",
        "workflowState":"SUCCESS", "checkState":"SUCCESS"
    });
    db.insert(1, 100, reviewed.clone());
    db.insert(
        2,
        200,
        json!({
            "status":"decision", "viewerReview":"APPROVED", "mergeState":"BEHIND",
            "baseRef":"release", "workflowState":"SUCCESS", "checkState":"SUCCESS"
        }),
    );
    for (index, (key, value)) in [
        ("workflowState", json!("ACTION_REQUIRED")),
        ("checkState", json!("FAILURE")),
        ("conflicts", json!(true)),
        ("reviewComplete", json!(false)),
        ("reviewDecision", json!("CHANGES_REQUESTED")),
        ("verdict", json!("feedback")),
        ("verdict", json!("decision")),
        ("queued", json!(true)),
    ]
    .into_iter()
    .enumerate()
    {
        let mut blocked = reviewed.clone();
        blocked[key] = value;
        db.insert(3 + index as u64, 100, blocked);
    }
    assert_eq!(db.numbers(&["--status", "ready"]), [2, 1]);
    assert_eq!(db.numbers(&["--status", "decision"]), [3, 4, 5, 6, 9]);
    assert_eq!(db.numbers(&["--status", "waiting"]), [7, 10]);
    assert_eq!(db.numbers(&["--status", "feedback"]), [8]);
    let pr = db.query(&["show", "team/project#1", "--json"]);
    assert_eq!(pr["summary"], "Behind trunk · Handles empty paths.");
    assert_eq!(pr["reviewDecision"], "REVIEW_REQUIRED");
    assert_eq!(pr["mergeState"], "BEHIND");
}
