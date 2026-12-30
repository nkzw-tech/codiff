mod support;

use codiff_core::repo::{Options, read_state, read_walkthrough_state};
use codiff_core::source::Source;
use support::{Repo, lines, render, replace_line};

#[tokio::test]
async fn working_tree_sections_and_hunks() {
    let repo = Repo::new();
    let base = lines(40);
    repo.write("a.txt", &base);
    repo.write("gone.txt", "bye\n");
    repo.write("old.txt", lines(5));
    repo.write("Cargo.lock", "version = 1\n");
    repo.write("spaces.txt", "a b\n");
    repo.commit_all("base");

    // Staged edit near the top, then an unstaged edit near the bottom on top of it.
    let staged = replace_line(&base, 2, "staged");
    repo.write("a.txt", &staged);
    repo.git(&["add", "a.txt"]);
    repo.write("a.txt", replace_line(&staged, 38, "unstaged"));
    repo.git(&["mv", "old.txt", "new.txt"]);
    std::fs::remove_file(repo.path().join("gone.txt")).unwrap();
    repo.write("Cargo.lock", "version = 2\n");
    repo.write("spaces.txt", "a   b\n");
    repo.write("notes.md", "one\ntwo\n");
    repo.write("blob.bin", [0u8, 1, 2]);
    repo.write("big.txt", "x".repeat(1536 * 1024));
    repo.write("node_modules/pkg/index.js", "module.exports = 1;\n");

    let state = read_state(repo.path(), None, Options::default()).await.unwrap();
    insta::assert_snapshot!(render(&state));
}

#[tokio::test]
async fn whitespace_changes_appear_when_shown() {
    let repo = Repo::new();
    repo.write("spaces.txt", "a b\n");
    repo.commit_all("base");
    repo.write("spaces.txt", "a   b\n");

    let state = read_state(repo.path(), None, Options { show_whitespace: true }).await.unwrap();
    insta::assert_snapshot!(render(&state), @r"
    Modified spaces.txt
      spaces.txt:unstaged Ready
        spaces.txt:unstaged:h1 Patch +1 -1
    ");
}

#[tokio::test]
async fn commit_and_root_commit() {
    let repo = Repo::new();
    repo.write("a.txt", lines(40));
    repo.write("move-me.txt", lines(3));
    let root = repo.commit_all("root");

    repo.write("a.txt", replace_line(&replace_line(&lines(40), 3, "top"), 37, "bottom"));
    repo.git(&["mv", "move-me.txt", "moved.txt"]);
    repo.write("image.png", [0u8, 159, 146, 150]);
    repo.write("dist/app.min.js", "a();\n");
    repo.commit_all("change");

    let head = read_state(repo.path(), Some(&Source::Commit("HEAD".into())), Options::default())
        .await
        .unwrap();
    let first =
        read_state(repo.path(), Some(&Source::Commit(root[..7].into())), Options::default())
            .await
            .unwrap();
    insta::assert_snapshot!(format!("HEAD\n{}\nroot\n{}", render(&head), render(&first)));
}

#[tokio::test]
async fn ranges_and_branch_with_local_changes() {
    let repo = Repo::new();
    repo.write("shared.txt", lines(20));
    repo.commit_all("base");
    repo.git(&["switch", "-q", "-c", "feature"]);
    repo.write("feature.txt", "feature\n");
    repo.write("shared.txt", replace_line(&lines(20), 1, "feature"));
    repo.commit_all("feature work");
    repo.git(&["switch", "-q", "main"]);
    repo.write("main.txt", "main\n");
    repo.commit_all("main work");
    repo.git(&["switch", "-q", "feature"]);
    repo.write("shared.txt", replace_line(&replace_line(&lines(20), 1, "feature"), 20, "local"));

    let options = Options::default();
    let range =
        |symmetric| Source::Range { base: "main".into(), head: "feature".into(), symmetric };
    let direct = read_state(repo.path(), Some(&range(false)), options).await.unwrap();
    let symmetric = read_state(repo.path(), Some(&range(true)), options).await.unwrap();
    let branch =
        read_state(repo.path(), Some(&Source::Branch("main".into())), options).await.unwrap();
    insta::assert_snapshot!(format!(
        "main..feature\n{}\nmain...feature\n{}\nbranch main\n{}",
        render(&direct),
        render(&symmetric),
        render(&branch)
    ));
}

#[tokio::test]
async fn walkthrough_falls_back_to_head_when_clean() {
    let repo = Repo::new();
    repo.write("a.txt", "one\n");
    repo.commit_all("one");
    repo.write("a.txt", "two\n");
    let head = repo.commit_all("two");

    let (clean, source) =
        read_walkthrough_state(repo.path(), None, Options::default()).await.unwrap();
    assert_eq!(clean.files[0].sections[0].id, format!("a.txt:{head}"));
    assert_eq!(source, Some(Source::Commit(head)));

    repo.write("a.txt", "three\n");
    let (dirty, source) =
        read_walkthrough_state(repo.path(), None, Options::default()).await.unwrap();
    assert_eq!(dirty.files[0].sections[0].id, "a.txt:unstaged");
    assert_eq!(source, None);
}

#[tokio::test]
async fn generated_attribute_overrides_path_rules() {
    let repo = Repo::new();
    repo.write(".gitattributes", "schema.ts linguist-generated\nCargo.lock -linguist-generated\n");
    repo.write("schema.ts", "a\n");
    repo.write("Cargo.lock", "a\n");
    repo.commit_all("base");
    repo.write("schema.ts", "b\n");
    repo.write("Cargo.lock", "b\n");

    let state = read_state(repo.path(), None, Options::default()).await.unwrap();
    insta::assert_snapshot!(render(&state), @r"
    Modified Cargo.lock
      Cargo.lock:unstaged Ready
        Cargo.lock:unstaged:h1 Patch +1 -1
    Modified schema.ts [generated]
      schema.ts:unstaged Ready
        schema.ts:unstaged:h1 Synthetic +1 -1 (Generated file collapsed into one review unit.)
    ");
}

#[tokio::test]
async fn paths_with_spaces_and_binary_mentions_keep_their_own_patches() {
    let repo = Repo::new();
    repo.write("b", "b1\n");
    repo.write("x b", "x1\n");
    repo.write("notes.txt", "keep\n");
    repo.commit_all("base");
    repo.write("b", "b2\n");
    repo.write("x b", "x2\n");
    repo.write("notes.txt", "keep\nBinary files a/foo and b/foo differ\n");

    let state = read_state(repo.path(), None, Options::default()).await.unwrap();
    let patch = |path: &str| {
        let file = state.files.iter().find(|file| file.path == path).unwrap();
        file.sections[0].patch.clone()
    };
    assert!(patch("b").contains("+b2") && !patch("b").contains("+x2"));
    assert!(patch("x b").contains("+x2"));
    assert!(patch("notes.txt").contains("+Binary files a/foo and b/foo differ"));
}

#[tokio::test]
async fn colored_git_config_does_not_break_patches() {
    let repo = Repo::new();
    repo.git(&["config", "color.ui", "always"]);
    repo.write("a.txt", "one\n");
    repo.commit_all("one");
    repo.write("a.txt", "two\n");
    repo.commit_all("two");
    repo.write("a.txt", "three\n");

    let local = read_state(repo.path(), None, Options::default()).await.unwrap();
    let commit = read_state(repo.path(), Some(&Source::Commit("HEAD".into())), Options::default())
        .await
        .unwrap();
    insta::assert_snapshot!(format!("{}{}", render(&local), render(&commit).replace(&commit.files[0].sections[0].id, "a.txt:<sha>")), @r"
    Modified a.txt
      a.txt:unstaged Ready
        a.txt:unstaged:h1 Patch +1 -1
    Modified a.txt
      a.txt:<sha> Ready
        a.txt:<sha>:h1 Patch +1 -1
    ");
}

#[tokio::test]
async fn batched_commit_patches_pair_renames() {
    let repo = Repo::new();
    repo.write("a.txt", lines(5));
    repo.write("z.txt", lines(5));
    repo.commit_all("base");
    repo.git(&["mv", "a.txt", "b.txt"]);
    repo.git(&["rm", "-q", "z.txt"]);
    let head = repo.commit_all("rename and delete identical file");

    let state = read_state(repo.path(), Some(&Source::Commit("HEAD".into())), Options::default())
        .await
        .unwrap();
    insta::assert_snapshot!(render(&state).replace(&head, "<sha>"), @r"
    Renamed b.txt <- a.txt
      b.txt:<sha> Ready
        b.txt:<sha>:h1 Synthetic +0 -0
    Deleted z.txt
      z.txt:<sha> Ready
        z.txt:<sha>:h1 Patch +0 -5
    ");
}

#[tokio::test]
async fn renames_with_edits_number_only_the_changed_hunks() {
    let repo = Repo::new();
    repo.write("old name.txt", lines(40));
    repo.commit_all("base");
    std::fs::create_dir(repo.path().join("moved")).unwrap();
    repo.git(&["mv", "old name.txt", "moved/new name.txt"]);
    let edited = replace_line(&replace_line(&lines(40), 3, "top"), 37, "bottom");
    repo.write("moved/new name.txt", edited);
    let head = repo.commit_all("move and edit");

    let state = read_state(repo.path(), Some(&Source::Commit("HEAD".into())), Options::default())
        .await
        .unwrap();
    assert!(state.files[0].sections[0].patch.contains("\nrename from old name.txt\n"));
    insta::assert_snapshot!(render(&state).replace(&head, "<sha>"), @r"
    Renamed moved/new name.txt <- old name.txt
      moved/new name.txt:<sha> Ready
        moved/new name.txt:<sha>:h1 Patch +1 -1
        moved/new name.txt:<sha>:h2 Patch +1 -1
    ");
}

#[tokio::test]
async fn cached_removal_keeps_staged_deletion_and_untracked_file() {
    let repo = Repo::new();
    repo.write("f.txt", "secret\n");
    repo.commit_all("base");
    repo.git(&["switch", "-q", "-c", "topic"]);
    repo.git(&["rm", "-q", "--cached", "f.txt"]);

    let expected = "Deleted f.txt\n  f.txt:staged Ready\n    f.txt:staged:h1 Patch +0 -1\n  f.txt:unstaged Ready\n    f.txt:unstaged:h1 Patch +1 -0\n";
    let local = read_state(repo.path(), None, Options::default()).await.unwrap();
    assert_eq!(render(&local), expected);
    let branch = read_state(repo.path(), Some(&Source::Branch("main".into())), Options::default())
        .await
        .unwrap();
    assert_eq!(render(&branch), expected);
}

#[tokio::test]
async fn repository_directory_may_end_in_a_space() {
    let outer = Repo::new();
    let inner = outer.path().join("inner ");
    std::fs::create_dir(&inner).unwrap();
    let init = std::process::Command::new("git")
        .arg("-C")
        .arg(&inner)
        .args(["init", "-q"])
        .status()
        .unwrap();
    assert!(init.success());
    std::fs::write(inner.join("a.txt"), "a\n").unwrap();

    let state = read_state(&inner, None, Options::default()).await.unwrap();
    assert!(state.root.ends_with("inner "), "{:?}", state.root);
    assert_eq!(state.files[0].path, "a.txt");
}

#[tokio::test]
async fn commit_paths_are_matched_literally() {
    let repo = Repo::new();
    for path in ["[id].txt", "i.txt", ":(foo)"] {
        repo.write(path, "a\n");
    }
    repo.commit_all("base");
    repo.write("[id].txt", "b\n");
    repo.write(":(foo)", "b\n");
    // Oversized, so it is left out of the patch batch and must not leak into `[id].txt`.
    repo.write("i.txt", "x".repeat(1536 * 1024));
    let head = repo.commit_all("change");

    let state = read_state(repo.path(), Some(&Source::Commit("HEAD".into())), Options::default())
        .await
        .unwrap();
    insta::assert_snapshot!(render(&state).replace(&head, "<sha>"), @r"
    Modified :(foo)
      :(foo):<sha> Ready
        :(foo):<sha>:h1 Patch +1 -1
    Modified [id].txt
      [id].txt:<sha> Ready
        [id].txt:<sha>:h1 Patch +1 -1
    Modified i.txt
      i.txt:<sha> Deferred
        i.txt:<sha>:h1 Synthetic +0 -0 (File is 1.5 MiB and will be loaded on demand.)
    ");
}

#[tokio::test]
async fn untracked_file_named_like_a_build_directory_keeps_its_text() {
    let repo = Repo::new();
    repo.write("keep.txt", "a\n");
    repo.commit_all("base");
    repo.write("build", "hello\n");

    let state = read_state(repo.path(), None, Options::default()).await.unwrap();
    insta::assert_snapshot!(render(&state), @r"
    Untracked build
      build:unstaged Ready
        build:unstaged:h1 Patch +1 -0
    ");
}

#[cfg(unix)]
#[tokio::test]
async fn unreadable_untracked_file_is_an_error_not_empty() {
    use std::os::unix::fs::PermissionsExt;

    let repo = Repo::new();
    repo.write("keep.txt", "a\n");
    repo.commit_all("base");
    repo.write("locked.txt", "secret\n");
    let locked = repo.path().join("locked.txt");
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::read(&locked).is_ok() {
        return; // Running as root, which can read anything.
    }

    let state = read_state(repo.path(), None, Options::default()).await.unwrap();
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o644)).unwrap();
    let section = &state.files[0].sections[0];
    assert_eq!(section.load_state, codiff_core::repo::LoadState::Error);
    assert!(section.patch.is_empty());
}

#[tokio::test]
async fn files_sharing_a_blob_are_classified_alike() {
    let repo = Repo::new();
    repo.write("keep.txt", "a\n");
    repo.commit_all("base");
    repo.write("a.dat", [0u8, 1, 2]);
    repo.write("b.dat", [0u8, 1, 2]);
    let head = repo.commit_all("two identical binaries");

    let state = read_state(repo.path(), Some(&Source::Commit("HEAD".into())), Options::default())
        .await
        .unwrap();
    insta::assert_snapshot!(render(&state).replace(&head, "<sha>"), @r"
    Added a.dat
      a.dat:<sha> Binary
        a.dat:<sha>:h1 Synthetic +0 -0 (Binary file changed.)
    Added b.dat
      b.dat:<sha> Binary
        b.dat:<sha>:h1 Synthetic +0 -0 (Binary file changed.)
    ");
}

#[tokio::test]
async fn untracked_file_inside_a_partly_tracked_build_directory_is_listed() {
    let repo = Repo::new();
    repo.write("build/.gitkeep", "");
    repo.commit_all("base");
    repo.write("build/output.js", "x\n");

    let state = read_state(repo.path(), None, Options::default()).await.unwrap();
    insta::assert_snapshot!(render(&state), @r"
    Untracked build/output.js
      build/output.js:unstaged Ready
        build/output.js:unstaged:h1 Patch +1 -0
    ");
}

#[cfg(unix)]
#[tokio::test]
async fn file_replaced_by_symlink_matches_codiff_hunk_ids() {
    let repo = Repo::new();
    repo.write("f", "a\nb\n");
    repo.commit_all("base");
    std::fs::remove_file(repo.path().join("f")).unwrap();
    std::os::unix::fs::symlink("target", repo.path().join("f")).unwrap();

    // Codiff keeps only the addition block in the working tree, but both blocks in a commit.
    let local = read_state(repo.path(), None, Options::default()).await.unwrap();
    let head = repo.commit_all("type change");
    let commit = read_state(repo.path(), Some(&Source::Commit("HEAD".into())), Options::default())
        .await
        .unwrap();
    insta::assert_snapshot!(format!("{}{}", render(&local), render(&commit).replace(&head, "<sha>")), @r"
    Modified f
      f:unstaged Ready
        f:unstaged:h1 Patch +1 -0
    Modified f
      f:<sha> Ready
        f:<sha>:h1 Patch +0 -2
        f:<sha>:h2 Patch +1 -0
    ");
}

#[tokio::test]
async fn untracked_limit_covers_files_from_partly_tracked_build_directories() {
    let repo = Repo::new();
    repo.write("build/.gitkeep", "");
    repo.commit_all("base");
    for index in 0..1001 {
        repo.write(&format!("build/out-{index:04}.js"), "x\n");
    }

    let state = read_state(repo.path(), None, Options::default()).await.unwrap();
    let paths: Vec<&str> = state.files.iter().map(|file| file.path.as_str()).collect();
    assert_eq!(paths.len(), 1001);
    assert!(paths.contains(&"Untracked files not shown (1 more)"));
    assert!(!paths.contains(&"build/out-1000.js"));
}

#[tokio::test]
async fn file_replaced_by_directory_keeps_child_hunks_out_of_the_file() {
    let repo = Repo::new();
    repo.write("foo", "a\nb\n");
    repo.commit_all("base");
    std::fs::remove_file(repo.path().join("foo")).unwrap();
    repo.write("foo/bar", "x".repeat(1536 * 1024));
    repo.write("foo/small.txt", "small\n");
    let head = repo.commit_all("file becomes directory");

    let state = read_state(repo.path(), Some(&Source::Commit("HEAD".into())), Options::default())
        .await
        .unwrap();
    insta::assert_snapshot!(render(&state).replace(&head, "<sha>"), @r"
    Added foo/bar
      foo/bar:<sha> Deferred
        foo/bar:<sha>:h1 Synthetic +0 -0 (File is 1.5 MiB and will be loaded on demand.)
    Added foo/small.txt
      foo/small.txt:<sha> Ready
        foo/small.txt:<sha>:h1 Patch +1 -0
    Deleted foo
      foo:<sha> Ready
        foo:<sha>:h1 Patch +0 -2
    ");
}

#[tokio::test]
async fn prefix_settings_do_not_hide_patches() {
    let repo = Repo::new();
    repo.git(&["config", "diff.noprefix", "true"]);
    repo.git(&["config", "diff.mnemonicPrefix", "true"]);
    repo.write("a.txt", "one\n");
    repo.commit_all("one");
    repo.write("a.txt", "two\n");
    let head = repo.commit_all("two");
    repo.write("a.txt", "three\n");

    let local = read_state(repo.path(), None, Options::default()).await.unwrap();
    let commit = read_state(repo.path(), Some(&Source::Commit("HEAD".into())), Options::default())
        .await
        .unwrap();
    insta::assert_snapshot!(format!("{}{}", render(&local), render(&commit).replace(&head, "<sha>")), @r"
    Modified a.txt
      a.txt:unstaged Ready
        a.txt:unstaged:h1 Patch +1 -1
    Modified a.txt
      a.txt:<sha> Ready
        a.txt:<sha>:h1 Patch +1 -1
    ");
}

#[tokio::test]
async fn binary_and_unread_changes_carry_a_content_identity() {
    let repo = Repo::new();
    repo.write("image.bin", [0u8, 1, 2]);
    repo.commit_all("base");
    repo.write("image.bin", [0u8, 1, 3]);
    repo.write("new.bin", [0u8, 9]);
    let identities = async |repo: &Repo| -> Vec<Option<String>> {
        let state = read_state(repo.path(), None, Options::default()).await.unwrap();
        state.files.iter().map(|file| file.sections[0].identity.clone()).collect()
    };
    let before = identities(&repo).await;
    assert!(before.iter().all(Option::is_some), "{before:?}");

    // Same sizes, different bytes, and a later modification time.
    std::thread::sleep(std::time::Duration::from_millis(20));
    repo.write("image.bin", [0u8, 1, 4]);
    repo.write("new.bin", [0u8, 8]);
    let after = identities(&repo).await;
    assert_ne!(before[0], after[0], "the tracked binary's blob changed");
    assert_ne!(before[1], after[1], "the untracked binary changed");
}

#[tokio::test]
async fn patchless_comparisons_with_another_base_carry_another_identity() {
    let repo = Repo::new();
    repo.write("image.bin", [0u8, 1]);
    repo.write("a.txt", "a\n");
    let first = repo.commit_all("first");
    repo.write("image.bin", [0u8, 2]);
    let second = repo.commit_all("second");
    repo.write("image.bin", [0u8, 3]);
    repo.commit_all("third");

    let identity = async |base: &str| {
        let range = Source::Range { base: base.into(), head: "HEAD".into(), symmetric: false };
        let state = read_state(repo.path(), Some(&range), Options::default()).await.unwrap();
        state.files[0].sections[0].identity.clone()
    };
    assert!(identity(&first).await.is_some());
    assert_ne!(
        identity(&first).await,
        identity(&second).await,
        "the same head with another base differs"
    );
}

#[tokio::test]
async fn the_watch_signature_changes_with_the_working_tree() {
    use codiff_core::watch::signature;
    let repo = Repo::new();
    repo.write("a.txt", "one\n");
    repo.commit_all("one");
    let clean = signature(repo.path()).await.unwrap();
    assert_eq!(signature(repo.path()).await.unwrap(), clean, "nothing changed");

    repo.write("a.txt", "two\n");
    let edited = signature(repo.path()).await.unwrap();
    assert_ne!(edited, clean);
    // Same size, so only the modification time tells.
    std::thread::sleep(std::time::Duration::from_millis(20));
    repo.write("a.txt", "TWO\n");
    let edited_again = signature(repo.path()).await.unwrap();
    assert_ne!(edited_again, edited, "an edit to an already changed file");

    repo.git(&["add", "a.txt"]);
    let staged = signature(repo.path()).await.unwrap();
    assert_ne!(staged, edited_again, "staging");

    repo.write("new dir/b.txt", "b\n");
    let untracked = signature(repo.path()).await.unwrap();
    assert_ne!(untracked, staged, "a new file");

    repo.commit_all("two");
    assert_ne!(signature(repo.path()).await.unwrap(), clean, "a new HEAD");
}

#[tokio::test]
async fn the_watch_signature_follows_a_submodules_head() {
    use codiff_core::watch::signature;
    let inner = Repo::new();
    inner.write("a.txt", "one\n");
    inner.commit_all("one");
    let repo = Repo::new();
    repo.write("base.txt", "base\n");
    repo.commit_all("base");
    let url = inner.path().to_str().unwrap();
    repo.git(&["-c", "protocol.file.allow=always", "submodule", "add", "-q", url, "sub"]);
    repo.commit_all("add sub");

    let commit_in_sub = |text: &str| {
        repo.write("sub/a.txt", text);
        repo.git(&["-C", "sub", "commit", "-q", "-am", text]);
    };
    commit_in_sub("two\n");
    let moved = signature(repo.path()).await.unwrap();
    // The status record stays the same for a second commit, so only the submodule's
    // own HEAD tells them apart.
    commit_in_sub("three\n");
    assert_ne!(signature(repo.path()).await.unwrap(), moved);
}
