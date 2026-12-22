//! The agent-facing evidence readers use the real CLI against a private gh fixture.
#![cfg(unix)]

use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::process::{Command, Output};
use tempfile::TempDir;

struct Fixture(TempDir);

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("gh");
        fs::write(
            &path,
            r#"#!/bin/sh
set -eu
[ "$1" = api ]
case "$2" in
  graphql)
    case "$*" in
      *"owner=org"*"name=project"*"number=24"*) ;;
      *) exit 2 ;;
    esac
    case "$*" in
      *'entries:'*'--paginate --slurp') ;;
      *'entries:'*) exit 3 ;;
    esac
    /bin/cat response.json ;;
  'repos/org/project/pulls/24/files?per_page=100')
    [ "$3" = --paginate ] && [ "$4" = --slurp ] || exit 4
    /bin/cat files.json ;;
  *) exit 5 ;;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        Self(tmp)
    }
    fn put(&self, file: &str, value: Value) {
        fs::write(self.0.path().join(file), value.to_string()).unwrap();
    }
    fn call(&self, args: &[&str]) -> Output {
        let dir = self.0.path();
        Command::new(env!("CARGO_BIN_EXE_codiff"))
            .current_dir(dir)
            .env_clear()
            .env("HOME", dir)
            .env("CODIFF_CONFIG_DIR", dir)
            .env("PATH", dir)
            .arg("inbox")
            .args(args)
            .arg("--json")
            .output()
            .unwrap()
    }
    fn run(&self, args: &[&str]) -> Value {
        let result = self.call(args);
        assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
        serde_json::from_slice(&result.stdout).unwrap()
    }
}

fn page(item: Value) -> Value {
    json!({"data":{"repository":{"item":item}}})
}

#[test]
fn context_distinguishes_head_and_merge_and_skips_files_for_metadata() {
    let fixture = Fixture::new();
    fixture.put("response.json",page(json!({"number":24,"state":"MERGED","author":{"login":"sam"},"headSha":"head","mergeCommit":{"oid":"squash"},"changedFiles":3})));
    let summary =
        fixture.run(&["context", "org/project#24", "--fields", "state,headSha,mergeCommit"]);
    assert_eq!(summary, json!({"state":"MERGED","headSha":"head","mergeCommit":"squash"}));
    fixture.put(
        "files.json",
        json!([
            [{"filename":"source.rs","patch":"文".repeat(12000)}],
            [{"filename":"test.rs","patch":"+ assert!(done);"},{"filename":"app.png"}]
        ]),
    );
    let context = fixture.run(&["context", "org/project#24"]);
    assert_eq!(context["author"], "sam");
    assert_eq!(context["filesTruncated"], false);
    assert_eq!(context["files"][0]["patchTruncated"], true);
    assert_eq!(context["files"][1]["patch"], "+ assert!(done);");
    assert!(context["files"][2]["patch"].is_null());
}

#[test]
fn unresolved_threads_include_the_last_page_and_outdated_locations() {
    let fixture = Fixture::new();
    let review_page = |head: &str, thread: Value| {
        page(json!({"number":24,"headSha":head,"entries":{"totalCount":2,"nodes":[thread]}}))
    };
    let first = review_page("head", json!({"isResolved":true}));
    let second = review_page(
        "head",
        json!({
            "isResolved":false,"isOutdated":true,"path":"source.rs","line":null,"originalLine":23,
            "first":{"totalCount":3,"nodes":[{"url":"link","author":{"login":"sam"},"body":"Handle errors"}]},
            "last":{"nodes":[{"url":"reply","author":{"login":"alex"},"body":"Still missing"}]}
        }),
    );
    fixture.put("response.json", json!([first, second]));
    let result = fixture.run(&["threads", "org/project#24"]);
    let threads = result["threads"].as_array().unwrap();
    assert_eq!(result["totalThreads"], 2);
    assert_eq!(threads.len(), 1);
    assert_eq!(threads[0]["url"], "link");
    assert_eq!(threads[0]["isOutdated"], true);
    assert_eq!(threads[0]["originalLine"], 23);
    assert_eq!(threads[0]["commentsTruncated"], true);
    assert_eq!(threads[0]["comments"][1]["author"], "alex");
    fixture
        .put("response.json", json!([first, review_page("different", json!({"isResolved":true}))]));
    assert!(!fixture.call(&["threads", "org/project#24"]).status.success());
}

#[test]
fn issue_preserves_follow_up_comments_and_rejects_partial_pages() {
    let fixture = Fixture::new();
    let issue_page = |text: &str| {
        page(json!({"number":24,"body":"Initial report","entries":{
            "totalCount":2,"nodes":[{"author":null,"url":"link","body":text}]
        }}))
    };
    fixture.put("response.json", json!([issue_page("Original"), issue_page("Correction")]));
    let issue = fixture.run(&["issue", "org/project#24"]);
    assert_eq!(issue["body"], "Initial report");
    assert_eq!(issue["comments"][1]["body"], "Correction");
    assert!(issue["comments"][0]["author"].is_null());
    fixture.put("response.json", json!([issue_page("Original")]));
    assert!(!fixture.call(&["issue", "org/project#24"]).status.success());
}
