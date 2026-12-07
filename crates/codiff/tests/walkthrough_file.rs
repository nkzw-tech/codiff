#[path = "../../codiff-core/tests/support/mod.rs"]
mod support;

use std::process::Command;

use serde_json::json;
use support::{Repo, lines, replace_line};

/// `a.txt` has two hunks, and `b.txt`, `c.txt`, and the generated `Cargo.lock` have one each.
fn review() -> Repo {
    let repo = Repo::new();
    repo.write("a.txt", lines(40));
    repo.write("b.txt", "b\n");
    repo.write("c.txt", "c\n");
    repo.write("Cargo.lock", "version = 1\n");
    repo.commit_all("base");
    repo.write("a.txt", replace_line(&replace_line(&lines(40), 2, "top"), 38, "bottom"));
    repo.write("b.txt", "b2\n");
    repo.write("c.txt", "c2\n");
    repo.write("Cargo.lock", "version = 2\n");
    repo
}

fn codiff(repo: &Repo, args: &[&str]) -> (bool, String, String) {
    let output = Command::new(env!("CARGO_BIN_EXE_codiff"))
        // A config home that doesn't exist, so the user's config can't affect the test.
        .env("XDG_CONFIG_HOME", "/nonexistent/codiff-test-config")
        .env_remove("REX_BLOCK")
        .args(args)
        .current_dir(repo.path())
        .output()
        .unwrap();
    let text = |bytes: Vec<u8>| String::from_utf8(bytes).unwrap();
    (output.status.success(), text(output.stdout), text(output.stderr))
}

#[test]
fn cli_rejects_walkthrough_files_that_do_not_apply() {
    let repo = review();

    // Outside the repository so the file isn't itself a change.
    let outside = tempfile::TempDir::new().unwrap();
    let file = outside.path().join("walkthrough.json");
    let path = file.to_str().unwrap();
    let document = |hunk_id: &str| {
        json!({ "title": "T", "chapters": [{ "id": "c", "stops": [{ "hunkIds": [hunk_id], "prose": "p" }] }] }).to_string()
    };
    std::fs::write(&file, document("bogus:staged:h9")).unwrap();
    let result = outside.path().join("result.txt");
    let (ok, _, stderr) = codiff(
        &repo,
        &["--walkthrough-file", path, "--walkthrough-result-file", result.to_str().unwrap()],
    );
    let response = std::fs::read_to_string(result).unwrap();
    assert!(response.starts_with("unavailable\n"));
    assert!(response.contains("Unresolved hunk ids: bogus:staged:h9"));
    assert!(!ok);
    assert!(stderr.starts_with(
        "codiff: Walkthrough file could not be applied to this diff: Unresolved hunk ids: bogus:staged:h9. This diff's hunk ids: a.txt:unstaged:h1,"
    ));

    let (ok, _, stderr) = codiff(&repo, &["--walkthrough-file", "missing.json"]);
    assert!(!ok && stderr.starts_with("codiff: Could not read walkthrough file: "));
}

#[test]
fn errors_reach_the_terminal_without_its_control_characters() {
    let repo = review();
    let outside = tempfile::TempDir::new().unwrap();
    let file = outside.path().join("walkthrough.json");
    // A hunk id that would clear the screen if printed as it is.
    let document = json!({ "title": "T", "chapters": [{ "id": "c", "stops": [{ "hunkIds": ["x\u{1b}[2J"], "prose": "p" }] }] });
    std::fs::write(&file, document.to_string()).unwrap();
    let (ok, _, stderr) = codiff(&repo, &["--walkthrough-file", file.to_str().unwrap()]);
    assert!(!ok);
    assert!(!stderr.contains('\u{1b}'), "{stderr:?}");
    assert!(stderr.contains("x\\u{1b}[2J"), "{stderr:?}");
}

#[test]
fn an_empty_diff_says_where_the_walkthroughs_changes_went() {
    let outside = tempfile::TempDir::new().unwrap();
    let file = outside.path().join("walkthrough.json");
    let path = file.to_str().unwrap();
    let document = |hunk_id: &str, generated_at: &str| {
        json!({
            "generatedAt": generated_at, "title": "T",
            "chapters": [{ "id": "c", "stops": [{ "hunkIds": [hunk_id], "prose": "p" }] }]
        })
        .to_string()
    };

    // Committed after the walkthrough was written.
    let repo = review();
    repo.commit_all("Tidy a");
    std::fs::write(&file, document("a.txt:unstaged:h1", "2000-01-01T00:00:00Z")).unwrap();
    let (ok, _, stderr) = codiff(&repo, &["--walkthrough-file", path]);
    assert!(!ok);
    assert!(
        stderr.starts_with("codiff: These changes were committed since the walkthrough was authored — most recently in “Tidy a” ("),
        "{stderr}"
    );

    // Last committed before it was written, so the changes were put away.
    let repo = review();
    repo.git(&["checkout", "--", "."]);
    std::fs::write(&file, document("a.txt:unstaged:h1", "2999-01-01T00:00:00Z")).unwrap();
    let (_, _, stderr) = codiff(&repo, &["--walkthrough-file", path]);
    assert!(stderr.contains("they appear to have been stashed or reverted"), "{stderr}");

    // Never committed at all.
    std::fs::write(&file, document("new.txt:unstaged:h1", "2999-01-01T00:00:00Z")).unwrap();
    let (_, _, stderr) = codiff(&repo, &["--walkthrough-file", path]);
    assert!(stderr.contains("they appear to have been reverted or discarded"), "{stderr}");
}

#[test]
fn check_says_whether_a_walkthrough_fits_without_opening_it() {
    let repo = review();
    let outside = tempfile::TempDir::new().unwrap();
    let file = outside.path().join("walkthrough.json");
    let path = file.to_str().unwrap();
    let document = |hunk_id: &str| {
        json!({ "version": 4, "kind": "narrative", "title": "T", "focus": "F", "chapters": [{ "id": "c", "title": "C", "icon": "path", "blurb": "B", "stops": [{ "id": "s", "hunkIds": [hunk_id], "importance": "normal", "prose": "p" }] }] }).to_string()
    };
    std::fs::write(&file, document("b.txt:unstaged:h1")).unwrap();
    let (ok, stdout, stderr) = codiff(&repo, &["--walkthrough-file", path, "--check"]);
    assert!(ok, "{stderr}");
    assert_eq!(stdout, "Every hunk id resolves in this diff.\n");
    let (opened, _, _) = codiff(&repo, &["--walkthrough-file", path]);
    assert!(!opened, "with no terminal, opening fails");

    std::fs::write(&file, document("b.txt:unstaged:h2")).unwrap();
    let (ok, stdout, stderr) = codiff(&repo, &["--walkthrough-file", path, "--check"]);
    assert!(!ok && stdout.is_empty());
    assert!(
        stderr.contains(
            "Unresolved hunk ids: b.txt:unstaged:h2. This diff's hunk ids: a.txt:unstaged:h1,"
        ),
        "{stderr}"
    );

    let (ok, _, stderr) = codiff(&repo, &["--check"]);
    assert!(!ok && stderr.contains("--walkthrough-file"), "{stderr}");
}

#[test]
fn the_guide_ends_with_the_schema_of_the_files_codiff_reads() {
    let repo = review();
    let (ok, guide, _) = codiff(&repo, &["--walkthrough-guide"]);
    assert!(ok);
    assert!(guide.contains("--check"));
    let schema = guide.rsplit("```json\n").next().unwrap().trim_end().trim_end_matches("```");
    let schema: serde_json::Value = serde_json::from_str(schema).unwrap();
    assert!(schema["properties"]["commit"]["properties"]["title"].is_object());
    // The limits and choices are the ones an agent asked by codiff gets.
    let answer = codiff_core::prompt::response_schema();
    let chapter = "/properties/chapters/items/properties";
    let stop = format!("{chapter}/stops/items/properties");
    for pointer in [
        "/properties/version".to_owned(),
        "/properties/kind".to_owned(),
        "/properties/chapters/maxItems".to_owned(),
        format!("{chapter}/icon"),
        format!("{chapter}/title"),
        format!("{chapter}/stops/maxItems"),
        format!("{stop}/importance"),
        format!("{stop}/hunkIds"),
    ] {
        assert!(answer.pointer(&pointer).is_some(), "{pointer}");
        assert_eq!(schema.pointer(&pointer), answer.pointer(&pointer), "{pointer}");
    }

    let (ok, _, stderr) = codiff(&repo, &["--walkthrough-guide", "HEAD"]);
    assert!(!ok && stderr.contains("cannot be used with"), "{stderr}");
}

#[test]
fn desktop_and_terminal_resolve_the_same_authored_hunks_and_notes() {
    let repo = review();
    repo.write("  two  spaces.txt", "staged\n");
    repo.git(&["add", "--", "  two  spaces.txt"]);
    repo.write("  two  spaces.txt", "unstaged\n");
    repo.write("two  spaces.txt", "different file\n");
    let ids =
        ["  two  spaces.txt:staged:h1", "  two  spaces.txt:unstaged:h1", "Cargo.lock:unstaged:h1"];
    let document = json!({"version":4,"kind":"narrative","title":"Mixed changes","chapters":[{"id":"c","stops":[{
        "id":"s","prose":"Follow both changes.","hunkIds":ids,"notes":[{"hunkId":ids[0],"body":"Staged first."}]
    }]}]});
    let outside = tempfile::tempdir().unwrap();
    let path = outside.path().join("walkthrough.json");
    std::fs::write(&path, document.to_string()).unwrap();
    let (ok, _, error) = codiff(&repo, &["--check", "--walkthrough-file", path.to_str().unwrap()]);
    assert!(ok, "{error}");
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let script = r#"
        const {readRepositoryState} = require('./electron/git-state.cjs');
        const {normalizeNarrativeWalkthrough} = require('./electron/narrative-walkthrough.cjs');
        (async () => {
            const state = await readRepositoryState(process.argv[1]);
            const input = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
            console.log(JSON.stringify(normalizeNarrativeWalkthrough(input, state.files).chapters[0].stops[0]));
        })().catch(error => { console.error(error); process.exitCode = 1; });
    "#;
    let output = Command::new("node")
        .arg("-e")
        .arg(script)
        .arg(repo.path())
        .arg(path)
        .current_dir(root)
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let stop: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(stop["hunkIds"], json!(ids));
    assert_eq!(stop["notes"][0]["hunkId"], ids[0]);
}
