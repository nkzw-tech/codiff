mod support;

use codiff_core::source::{PullRequestRef, Source, Target, parse_target};
use support::Repo;

async fn parse(repo: &Repo, args: &[&str]) -> anyhow::Result<Target> {
    let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
    parse_target(&args, repo.path()).await
}

async fn source(repo: &Repo, args: &[&str]) -> Option<Source> {
    parse(repo, args).await.unwrap().source
}

#[tokio::test]
async fn resolves_targets_like_codiff() {
    let repo = Repo::new();
    repo.write("a.txt", "one\n");
    let first = repo.commit_all("one");
    repo.git(&["branch", "topic"]);
    repo.write("a.txt", "two\n");
    repo.commit_all("two");
    std::fs::create_dir(repo.path().join("sub")).unwrap();

    assert_eq!(source(&repo, &[]).await, None);
    assert_eq!(source(&repo, &["HEAD~1"]).await, Some(Source::Commit("HEAD~1".into())));
    assert_eq!(source(&repo, &[&first[..8]]).await, Some(Source::Commit(first[..8].into())));
    assert_eq!(source(&repo, &["topic"]).await, Some(Source::Branch("topic".into())));
    assert_eq!(
        source(&repo, &["topic...main"]).await,
        Some(Source::Range { base: "topic".into(), head: "main".into(), symmetric: true })
    );
    assert_eq!(
        source(&repo, &["topic..main"]).await,
        Some(Source::Range { base: "topic".into(), head: "main".into(), symmetric: false })
    );
    // An unknown name in a repository is treated as a branch, which fails later with a clear error.
    assert_eq!(source(&repo, &["nope"]).await, Some(Source::Branch("nope".into())));

    let in_sub = parse(&repo, &["sub"]).await.unwrap();
    assert_eq!((in_sub.repo, in_sub.source), (repo.path().join("sub"), None));
    let range_in_sub = parse(&repo, &["HEAD~1..HEAD", "sub"]).await.unwrap();
    assert_eq!(range_in_sub.repo, repo.path().join("sub"));
    let explicit = parse(&repo, &["topic", "./sub"]).await.unwrap();
    assert_eq!(
        (explicit.repo, explicit.source),
        (repo.path().join("./sub"), Some(Source::Branch("topic".into())))
    );
}

#[tokio::test]
async fn unresolved_ranges_fail_unless_they_name_a_directory() {
    let repo = Repo::new();
    repo.write("a.txt", "one\n");
    repo.commit_all("one");
    assert!(parse(&repo, &["nope..HEAD"]).await.is_err());

    std::fs::create_dir(repo.path().join("v1..v2")).unwrap();
    let target = parse(&repo, &["v1..v2"]).await.unwrap();
    assert_eq!((target.repo, target.source), (repo.path().join("v1..v2"), None));
}

#[tokio::test]
async fn numbered_pull_requests_default_to_origin_and_allow_named_remotes() {
    let repo = Repo::new();
    repo.write("a.txt", "a\n");
    repo.commit_all("base");
    repo.git(&["remote", "add", "origin", "git@github.com:A/fork.git"]);
    repo.git(&["remote", "add", "upstream", "https://github.com/Owner/Repo.git"]);
    let pull_request = |number| {
        Some(Source::PullRequest(PullRequestRef {
            owner: "Owner".into(),
            repo: "Repo".into(),
            number,
        }))
    };
    let fork = |number| {
        Some(Source::PullRequest(PullRequestRef { owner: "A".into(), repo: "fork".into(), number }))
    };
    assert_eq!(source(&repo, &["#75"]).await, fork(75));
    assert_eq!(source(&repo, &["pr", "75"]).await, fork(75));
    use codiff_core::source::parse_target_with_remote;
    let args = ["pr".into(), "75".into()];
    let target = parse_target_with_remote(&args, repo.path(), Some("upstream")).await.unwrap();
    assert_eq!(target.source, pull_request(75));
    assert!(parse_target_with_remote(&args, repo.path(), Some("missing")).await.is_err());
    assert!(
        parse_target_with_remote(
            &["https://github.com/Owner/Repo/pull/9".into()],
            repo.path(),
            Some("origin")
        )
        .await
        .is_err()
    );
    assert_eq!(
        source(&repo, &["pr", "https://github.com/Owner/Repo/pull/9"]).await,
        pull_request(9)
    );
    assert_eq!(source(&repo, &["PULL-REQUEST", "#75"]).await, fork(75));
    for url in [
        "https://github.com/Owner/Repo/pull/9",
        "https://github.com/Owner/Repo/pull/9/files?w=1#diff",
        "github.com/Owner/Repo.git/pull/9",
        "<https://www.github.com/Owner/Repo/pull/9>",
    ] {
        assert_eq!(source(&repo, &[url]).await, pull_request(9), "{url}");
    }
    // A path after the pull request names the repository.
    assert_eq!(parse(&repo, &["#3", "."]).await.unwrap().source, fork(3));

    for (args, error) in [
        (&["mr", "3"][..], "GitLab merge requests are not supported"),
        (&["https://gitlab.com/g/p/-/merge_requests/3"], "GitLab merge requests are not supported"),
        (&["#3", "HEAD"], "a pull request can't be reviewed together with another source"),
    ] {
        assert_eq!(parse(&repo, args).await.unwrap_err().to_string(), error, "{args:?}");
    }

    let bare = Repo::new();
    let error = parse(&bare, &["#3"]).await.unwrap_err().to_string();
    assert!(error.starts_with("could not resolve PR #3"), "{error}");

    let clone = Repo::new();
    for (name, url) in [
        ("mirror", "https://github.com/A/mirror.git"),
        ("origin", "https://github.com/B/origin.git"),
        ("github", "https://github.com/Owner/Repo.git"),
    ] {
        clone.git(&["remote", "add", name, url]);
    }
    assert_eq!(
        codiff_core::source::default_github_repository(clone.path()).await.unwrap(),
        Some(("Owner".into(), "Repo".into())),
        "the PR browser keeps its existing default"
    );
    assert_eq!(
        source(&clone, &["#75"]).await,
        Some(Source::PullRequest(PullRequestRef {
            owner: "B".into(),
            repo: "origin".into(),
            number: 75,
        })),
        "origin before the rest"
    );
}
