mod support;

use codiff_core::prompt;
use codiff_core::repo::{ChangedFile, Options, read_state};
use codiff_core::walkthrough::{check_hunk_ids, normalize, normalize_with_aliases};
use serde_json::json;
use support::{Repo, lines, replace_line};

/// `a.txt` has two hunks, and `b.txt`, `c.txt`, and the generated `Cargo.lock` have one each.
async fn review() -> (Repo, Vec<ChangedFile>) {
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
    let files = read_state(repo.path(), None, Options::default()).await.unwrap().files;
    (repo, files)
}

#[tokio::test]
async fn normalizes_like_codiff() {
    let (_repo, files) = review().await;
    let input = json!({
        "version": 4,
        "kind": "narrative",
        "title": "  Tidy   things ",
        "focus": "Check the edits.",
        "chapters": [
            {
                "id": "core", "title": "Core", "icon": "bug", "blurb": "Main change.",
                "stops": [
                    {
                        "id": "s1", "title": "Both ends", "importance": "critical", "prose": "Edits both ends.",
                        "hunkIds": ["a.txt:unstaged:h2", "a.txt:unstaged:h1", " a.txt:unstaged:h1 "],
                        "notes": [
                            { "hunkId": "a.txt:unstaged:h1", "body": "Top edit." },
                            { "hunkId": "a.txt:unstaged:h1", "body": "Duplicate note." },
                            { "hunkId": "b.txt:unstaged:h1", "body": "Not in this stop." }
                        ]
                    },
                    { "id": "no-prose", "hunkIds": ["b.txt:unstaged:h1"], "prose": "  " },
                    { "id": "overlap", "hunkIds": ["a.txt:unstaged:h1"], "prose": "Already covered." },
                    { "id": "unknown", "hunkIds": ["nope:unstaged:h1"], "prose": "Does not resolve." }
                ]
            },
            { "id": "core", "title": "Duplicate", "stops": [{ "hunkIds": ["b.txt:unstaged:h1"], "prose": "Dropped." }] },
            { "icon": "sparkles", "stops": [{ "hunkIds": ["b.txt:unstaged:h1"], "importance": "huge", "prose": "B." }] }
        ],
        "support": [{ "id": "lock", "hunkIds": ["Cargo.lock:unstaged:h1"], "reason": "Lockfile" }]
    });

    insta::assert_debug_snapshot!(normalize(&input, &files).unwrap());
}

#[tokio::test]
async fn reports_unresolved_hunk_ids_with_the_real_ones() {
    let (_repo, files) = review().await;
    let input = json!({ "chapters": [{ "stops": [{ "hunkIds": ["x:staged:h9", "a.txt:unstaged:h1", "x:staged:h9"] }] }] });
    assert_eq!(
        check_hunk_ids(&input, &files).unwrap_err().to_string(),
        "Unresolved hunk ids: x:staged:h9. This diff's hunk ids: a.txt:unstaged:h1, a.txt:unstaged:h2, b.txt:unstaged:h1, c.txt:unstaged:h1, Cargo.lock:unstaged:h1."
    );
    assert!(
        check_hunk_ids(&json!({ "support": [{ "hunkIds": ["c.txt:unstaged:h1"] }] }), &files)
            .is_ok()
    );
}

#[tokio::test]
async fn rejects_documents_without_usable_stops() {
    let (_repo, files) = review().await;
    let error = |input: serde_json::Value| normalize(&input, &files).unwrap_err().to_string();
    assert_eq!(error(json!([])), "Narrative walkthrough is not an object.");
    assert!(error(json!({ "version": 3 })).contains("legacy v3"));
    assert_eq!(
        error(json!({ "chapters": [{ "stops": [{ "hunkIds": ["a.txt:unstaged:h1"] }] }] })),
        "Narrative walkthrough has no chapters with resolvable stops."
    );
}

#[tokio::test]
async fn hunk_ids_keep_whitespace_inside_file_paths() {
    let repo = Repo::new();
    repo.write("a  b.txt", "one\n");
    repo.commit_all("base");
    repo.write("a  b.txt", "two\n");
    let files = read_state(repo.path(), None, Options::default()).await.unwrap().files;
    let input = json!({ "chapters": [{ "id": "c", "stops": [{
        "hunkIds": [" a  b.txt:unstaged:h1 "], "prose": "p",
        "notes": [{ "hunkId": "a  b.txt:unstaged:h1", "body": "Spaced path." }]
    }] }] });

    check_hunk_ids(&input, &files).unwrap();
    let stop = &normalize(&input, &files).unwrap().chapters[0].stops[0];
    assert_eq!(stop.group.hunk_ids, ["a  b.txt:unstaged:h1"]);
    assert_eq!(stop.group.notes[0].body, "Spaced path.");
}

#[tokio::test]
async fn generated_documents_name_hunks_by_prompt_aliases() {
    let (repo, files) = review().await;
    let state = read_state(repo.path(), None, Options::default()).await.unwrap();
    let request = prompt::request(&state, None, None, None);
    let alias = |id: &str| request.aliases.iter().find(|(_, real)| *real == id).unwrap().0.clone();
    let input = json!({
        "version": 4, "kind": "narrative", "title": "T", "focus": "F",
        "chapters": [{
            "id": "c", "title": "Core", "icon": "path", "blurb": "",
            "stops": [{
                "id": "s1", "title": "Ends", "importance": "normal", "prose": "Both ends.",
                "hunkIds": [alias("a.txt:unstaged:h2"), "a.txt:unstaged:h1"],
                "notes": [{ "hunkId": alias("a.txt:unstaged:h2"), "body": "Bottom." }]
            }]
        }]
    });
    let walkthrough = normalize_with_aliases(&input, &files, &request.aliases).unwrap();
    let stop = &walkthrough.chapters[0].stops[0].group;
    assert_eq!(stop.hunk_ids, ["a.txt:unstaged:h2", "a.txt:unstaged:h1"]);
    assert_eq!(stop.notes[0].hunk_id, "a.txt:unstaged:h2");
    assert!(
        walkthrough.support.iter().all(|item| !item
            .group
            .hunk_ids
            .iter()
            .any(|id| id.starts_with("a.txt"))),
        "aliased hunks count as covered"
    );
    assert!(normalize(&input, &files).is_err(), "aliases only resolve with the map");
}
