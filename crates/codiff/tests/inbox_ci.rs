//! Integration coverage for read-only Actions commands using a private gh stub.
#![cfg(unix)]

use serde_json::Value;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::process::{Command, Output};
use tempfile::TempDir;

struct Fixture(TempDir);
impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let gh = dir.path().join("gh");
        fs::write(&gh, r#"#!/bin/sh
set -eu
[ "$1" = api ]
echo "$2" >> "$CODIFF_CONFIG_DIR/queries"
sha=0123456789012345678901234567890123456789
case "$2" in
    repos/team/project/git/ref/heads/main)
        echo "{\"object\":{\"sha\":\"$sha\"}}" ;;
    "repos/team/project/actions/runs?head_sha=$sha&per_page=100")
        [ "$3" = --paginate ] && [ "$4" = --slurp ]
        echo '[{"total_count":2,"workflow_runs":[{"id":4,"head_branch":"main","head_sha":"0123456789012345678901234567890123456789","event":"push","status":"completed","conclusion":"success"}]},{"total_count":2,"workflow_runs":[{"id":5,"head_branch":"feature","head_sha":"0123456789012345678901234567890123456789","event":"pull_request","status":"queued"}]}]' ;;
    repos/team/project/actions/runs/4)
        echo '{"id":4,"head_sha":"a","run_attempt":2,"status":"completed","conclusion":"failure"}' ;;
    repos/team/project/actions/runs/4/jobs\?per_page=100)
        echo '[{"total_count":3,"jobs":[{"run_id":4,"run_attempt":2,"head_sha":"a","id":100,"name":"done","status":"completed","conclusion":"failure","completed_at":"2025-01-01T00:01:00Z","steps":[{"number":1,"name":"exit","conclusion":"failure","completed_at":"2025-01-01T00:01:00Z"}]},{"run_id":4,"run_attempt":2,"head_sha":"a","id":101,"name":"test","status":"completed","conclusion":"failure","html_url":"https://example.com/job/101","completed_at":"2025-01-01T00:00:00Z","steps":[{"number":7,"name":"Run unit tests","conclusion":"failure","completed_at":"2025-01-01T00:00:00Z"}]},{"run_id":4,"run_attempt":1,"head_sha":"a","id":102,"name":"build","status":"completed","conclusion":"success"}]}]' ;;
    repos/team/project/actions/runs/4/attempts/1)
        echo '{"id":4,"head_sha":"a","run_attempt":1,"status":"completed","conclusion":"cancelled"}' ;;
    repos/team/project/actions/runs/4/attempts/1/jobs\?per_page=100)
        echo '[{"total_count":1,"jobs":[{"run_id":4,"run_attempt":1,"head_sha":"a","id":99,"name":"test","conclusion":"cancelled"}]}]' ;;
    repos/team/project/actions/runs/5)
        echo '{"id":5,"head_sha":"b","run_attempt":2,"status":"completed","conclusion":"success"}' ;;
    repos/team/project/actions/runs/5/attempts/1)
        echo '{"id":5,"head_sha":"c","run_attempt":1,"status":"completed","conclusion":"failure"}' ;;
    repos/team/project/actions/runs/5/jobs\?per_page=100|repos/team/project/actions/runs/5/attempts/1/jobs\?per_page=100)
        echo '[{"total_count":0,"jobs":[]}]' ;;
    repos/team/project/actions/runs/6)
        echo '{"id":6,"head_sha":"d","run_attempt":1,"status":"queued","conclusion":null}' ;;
    repos/team/project/actions/runs/6/jobs\?per_page=100)
        echo '[{"total_count":3,"jobs":[{"run_id":6,"run_attempt":1,"head_sha":"d","id":301,"name":"deploy","status":"queued"},{"run_id":6,"run_attempt":1,"head_sha":"d","id":299,"name":"test","status":"in_progress"},{"run_id":6,"run_attempt":1,"head_sha":"d","id":300,"name":"optional","status":"completed","conclusion":"skipped"}]}]' ;;
    repos/team/project/actions/jobs/101/logs)
        i=0
        while [ "$i" -lt 50 ]; do
            printf '2025-01-01T00:00:00Z ✓ handles error boundary\n'
            i=$((i + 1))
        done
        printf '2025-01-01T00:00:00Z \033[31mError: missing field\033[0m\n  at test.rs:4\n##[error]Process completed with exit code 1.\n' ;;
    *) echo "Unexpected path $2" >&2; exit 1 ;;
esac
"#).unwrap();
        fs::set_permissions(gh, fs::Permissions::from_mode(0o700)).unwrap();
        Self(dir)
    }

    fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_codiff"))
            .env("PATH", self.0.path())
            .env("CODIFF_CONFIG_DIR", self.0.path())
            .arg("inbox")
            .args(args)
            .arg("--json")
            .output()
            .unwrap()
    }

    fn query(&self, args: &[&str]) -> Value {
        let output = self.run(args);
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        serde_json::from_slice(&output.stdout).unwrap()
    }
}

#[test]
fn binds_branch_to_tip_and_includes_all_pages_for_a_commit() {
    let cli = Fixture::new();
    let tip = cli.query(&["runs", "team/project", "--branch", "main"]);
    assert_eq!(tip["runs"].as_array().unwrap().len(), 1);
    assert_eq!(tip["runs"][0]["id"], 4);
    let sha = tip["headSha"].as_str().unwrap();
    let runs = cli.query(&["runs", "team/project", "--commit", sha]);
    assert_eq!(runs["runs"].as_array().unwrap().len(), 2);
    assert_eq!(runs["runs"][1]["status"], "queued");
}

#[test]
fn compares_attempts_and_links_the_first_failed_step() {
    let cli = Fixture::new();
    let run = cli.query(&["run", "team/project", "--run-id", "4"]);
    assert_eq!(run["attempt"], 2);
    assert_eq!(run["firstFailure"]["jobId"], 101);
    assert_eq!(run["firstFailure"]["step"], "Run unit tests");
    assert_eq!(run["jobs"][2]["attempt"], 1);
    assert_eq!(run["jobs"][2]["status"], "completed");
    assert_eq!(run["pendingJobIds"], serde_json::json!([]));
    let prior = cli.query(&["run", "team/project", "--run-id", "4", "--attempt", "1"]);
    assert_eq!(prior["attempt"], 1);
    assert_eq!(prior["conclusion"], "cancelled");
    assert!(prior["firstFailure"].is_null());
}

#[test]
fn compare_includes_only_the_preceding_attempt_on_the_same_commit() {
    let cli = Fixture::new();
    let run = cli.query(&["run", "team/project", "--run-id", "4", "--compare"]);
    assert_eq!(run["attempt"], 2);
    assert_eq!(run["failedJobs"], serde_json::json!(["done", "test"]));
    assert_eq!(
        run["previous"],
        serde_json::json!({
            "attempt":1,"headSha":"a","status":"completed","conclusion":"cancelled","failedJobs":[]
        })
    );
    let first = cli.query(&["run", "team/project", "--run-id", "6", "--compare"]);
    assert!(first.get("previous").unwrap().is_null());
    assert_eq!(first["pendingJobIds"], serde_json::json!([299, 301]));
    assert_eq!(first["jobs"][2]["status"], "completed");
    assert_eq!(first["failedJobs"], serde_json::json!([]));
    let mismatch = cli.run(&["run", "team/project", "--run-id", "5", "--compare"]);
    assert!(!mismatch.status.success());
    assert!(String::from_utf8_lossy(&mismatch.stderr).contains("head changed"));
}

#[test]
fn reads_only_requested_failed_job_logs_and_sanitizes_diagnostics() {
    let cli = Fixture::new();
    let result = cli.query(&["failures", "team/project", "--run-id", "4", "--job-id", "101"]);
    let failure = &result["failures"][0];
    assert_eq!(failure["jobId"], 101);
    assert_eq!(failure["logUrl"], "https://example.com/job/101#step:7:1");
    let text = failure["excerpt"].as_str().unwrap();
    assert!(text.contains("Error: missing field") && !text.contains('\x1b'));
    assert!(
        !cli.run(&["failures", "team/project", "--run-id", "4", "--job-id", "900"])
            .status
            .success()
    );
    let queries = fs::read_to_string(cli.0.path().join("queries")).unwrap();
    assert_eq!(queries.lines().filter(|s| s.ends_with("/logs")).count(), 1);
}

#[test]
fn invalid_inputs_make_no_requests() {
    let cli = Fixture::new();
    for args in [
        &["runs", "team/project", "--commit", "bad"][..],
        &["runs", "team/project", "--branch", "../feature"],
        &["run", "team/project", "--run-id", "0"],
        &["run", "team/project", "--run-id", "4", "--attempt", "1", "--compare"],
        &["failures", "team/project", "--run-id", "4", "--compare"],
        &["runs", "team/project", "--branch", "main", "--commit", "a"],
    ] {
        assert!(!cli.run(args).status.success());
    }
    assert!(!cli.0.path().join("queries").exists());
}
