#[path = "../../codiff-core/tests/support/mod.rs"]
mod support;

use std::path::Path;
use std::process::{Command, Output};

use serde_json::Value;
use support::Repo;

fn codiff_targets(dir: &Path) -> Output {
    Command::new(env!("CARGO_BIN_EXE_codiff"))
        .env("XDG_CONFIG_HOME", "/nonexistent/codiff-test-config")
        .env_remove("REX_BLOCK")
        .arg("--targets")
        .current_dir(dir)
        .output()
        .unwrap()
}

/// The targets `codiff --targets` lists in `repo`, as target and subtitle, and the one
/// the palette starts with in its field.
fn listed(repo: &Repo) -> (Vec<(String, String)>, Option<String>) {
    let output = codiff_targets(repo.path());
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let listed: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap();
    let text = |target: &Value, key: &str| target[key].as_str().unwrap().to_owned();
    let suggested = listed.iter().filter(|target| target["suggested"] == true);
    let suggested: Vec<String> = suggested.map(|target| text(target, "target")).collect();
    assert!(suggested.len() <= 1, "{suggested:?}");
    let targets = listed.iter().map(|target| (text(target, "target"), text(target, "subtitle")));
    (targets.collect(), suggested.into_iter().next())
}

fn names(targets: &[(String, String)]) -> Vec<&str> {
    targets.iter().map(|(target, _)| target.as_str()).collect()
}

/// `main`, then `older` and `newer` branched from it, each with a later commit of its own.
fn branches() -> Repo {
    let repo = Repo::new();
    repo.write("a.txt", "a\n");
    repo.commit_all("base");
    // Committed after `main`, whose date the support fixes at the start of 2026.
    for (branch, date) in [("older", "2026-03-01T00:00:00Z"), ("newer", "2026-04-01T00:00:00Z")] {
        repo.git(&["switch", "-q", "-c", branch, "main"]);
        repo.write(&format!("{branch}.txt"), "x\n");
        repo.git(&["add", "-A"]);
        let output = Command::new("git")
            .arg("-C")
            .arg(repo.path())
            .args(["commit", "-q", "-m", branch])
            .env("GIT_COMMITTER_DATE", date)
            .output()
            .unwrap();
        assert!(output.status.success());
    }
    repo
}

#[test]
fn on_a_branch_local_changes_come_first_then_the_suggested_default_branch_then_recent_branches() {
    let repo = branches();
    let (targets, suggested) = listed(&repo);
    // The branch checked out isn't listed, since against itself it shows only local changes.
    assert_eq!(names(&targets), ["", "main", "older"]);
    assert!(targets[1].1.starts_with("Default branch"), "{:?}", targets[1]);
    assert_eq!(suggested.as_deref(), Some("main"));
}

#[test]
fn a_file_or_a_tag_named_as_a_branch_leaves_the_list_as_it_is() {
    let repo = branches();
    let expected = listed(&repo);
    repo.write("main", "a file\n");
    repo.git(&["tag", "main", "older"]);
    assert_eq!(listed(&repo), expected);
}

#[test]
fn on_the_default_branch_nothing_is_suggested() {
    let repo = branches();
    repo.git(&["switch", "-q", "main"]);
    let (targets, suggested) = listed(&repo);
    assert_eq!(names(&targets), ["", "newer", "older"]);
    assert_eq!(suggested, None, "the field starts empty, so Return opens the local changes");
    // Nor on the commit it is at, without a branch.
    repo.git(&["switch", "-q", "--detach", "older"]);
    let (detached, suggested) = listed(&repo);
    assert_eq!((names(&detached), suggested), (vec!["", "newer", "older", "main"], None));
}

#[test]
fn the_default_branch_is_the_one_origins_head_names_as_a_local_branch_when_there_is_one() {
    let repo = branches();
    repo.git(&["update-ref", "refs/remotes/origin/develop", "main"]);
    repo.git(&["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop"]);
    assert_eq!(names(&listed(&repo).0), ["", "origin/develop", "older", "main"]);
    repo.git(&["branch", "develop", "main"]);
    assert_eq!(names(&listed(&repo).0), ["", "develop", "older", "main"]);
}

#[test]
fn a_tag_named_as_a_usual_default_branch_is_no_default_branch() {
    let repo = branches();
    repo.git(&["branch", "-m", "main", "master"]);
    repo.git(&["tag", "main", "older"]);
    let (targets, suggested) = listed(&repo);
    assert_eq!(suggested.as_deref(), Some("master"));
    assert_eq!(names(&targets), ["", "master", "older"]);
}

#[test]
fn outside_a_repository_nothing_is_listed() {
    let outside = tempfile::TempDir::new().unwrap();
    assert!(!codiff_targets(outside.path()).status.success());
}
