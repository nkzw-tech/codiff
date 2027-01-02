//! One private bare repository per subscription. The Codex repository lock
//! already covers preparation, related PRs and the entire review.
use super::*;

pub(super) struct History {
    pub(super) path: PathBuf,
    pub(super) checkout: Option<PathBuf>,
    upstream: String,
}

impl History {
    pub(super) async fn open(repo: &str, checkout: Option<PathBuf>) -> Result<Self> {
        let home = crate::config::home().context("Missing config directory")?;
        let path = home.join("inbox-git").join(repo.to_ascii_lowercase());
        Self::init(path, checkout, format!("https://github.com/{repo}.git")).await
    }

    async fn init(path: PathBuf, checkout: Option<PathBuf>, upstream: String) -> Result<Self> {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&path)?;
        let path = path.canonicalize()?;
        if !path.join("HEAD").is_file() {
            let mut init = git(&path);
            init.args(["init", "--bare", "."]);
            output(init, 15).await?;
        }
        Ok(Self { path, checkout, upstream })
    }

    // Only pinned commits are imported. In particular, never clone all refs
    // from a checkout that may also contain unpublished branches.
    pub(super) async fn materialize(
        &self,
        root: &Path,
        pins: &[(&str, &str)],
        seconds: u64,
    ) -> Result<()> {
        // Share the existing deadline across seed, remote and local copy.
        timeout(Duration::from_secs(seconds), self.prepare(root, pins, seconds))
            .await
            .context("Timed out preparing the pinned review commits")?
    }

    async fn prepare(&self, root: &Path, pins: &[(&str, &str)], seconds: u64) -> Result<()> {
        let mut missing = filter_commits(&self.path, pins, false).await?;
        if !missing.is_empty()
            && let Some(local) = &self.checkout
        {
            // A fetch from a shallow checkout can leave commits with missing
            // parents in the object store even when Git rejects the refs.
            let mut shallow = git(local);
            shallow.args(["rev-parse", "--is-shallow-repository"]);
            if output(shallow, 10).await.is_ok_and(|value| value.trim() == "false")
                && let Ok(available) = filter_commits(local, &missing, true).await
                && !available.is_empty()
            {
                // Even just the target tip gives Git a common history to
                // negotiate when the PR head only exists on GitHub.
                let mut seed = git(&self.path);
                fetch(&mut seed, local, &available);
                if output(seed, seconds).await.is_ok() {
                    missing = filter_commits(&self.path, pins, false).await?;
                }
            }
        }
        if !missing.is_empty() {
            let mut remote = git(&self.path);
            fetch(&mut remote, &self.upstream, &missing);
            output(remote, seconds).await.context("Could not fetch the pinned review commits")?;
        }

        // A local fetch copies just the reachable graph. Neither alternates
        // nor hardlinks should give the writable sandbox access to the cache.
        let mut copy = git(root);
        copy.arg("--git-dir=history.git");
        fetch(&mut copy, &self.path, pins);
        output(copy, seconds).await.context("Could not copy the pinned review commits")?;
        Ok(())
    }
}

fn fetch(cmd: &mut Command, source: impl AsRef<std::ffi::OsStr>, pins: &[(&str, &str)]) {
    // Keep background packing from recruiting every core on a busy machine.
    cmd.args([
        "-c",
        "pack.threads=2",
        "fetch",
        "--atomic",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
    ])
    .arg(source)
    .args(pins.iter().map(|(sha, slot)| format!("+{sha}:refs/codiff/{slot}")));
}

async fn filter_commits<'a>(
    repo: &Path,
    pins: &[(&'a str, &'a str)],
    present: bool,
) -> Result<Vec<(&'a str, &'a str)>> {
    let mut check = git(repo);
    check.args(["cat-file", "--batch-check=%(objecttype)"]);
    let input = pins.iter().map(|(sha, _)| format!("{sha}\n")).collect::<String>();
    let types = pipe(check, &input, 15).await?;
    ensure!(types.lines().count() == pins.len(), "Incomplete Git object check");
    Ok(pins
        .iter()
        .copied()
        .zip(types.lines())
        .filter_map(|(pin, kind)| ((kind == "commit") == present).then_some(pin))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn run(path: &Path, args: &[&str]) -> Result<String> {
        let mut cmd = git(path);
        cmd.env("GIT_CONFIG_GLOBAL", "/dev/null")
            .args(["-c", "user.name=Test", "-c", "user.email=test@example.org"])
            .args(args);
        Ok(output(cmd, 15).await?.trim().to_owned())
    }

    async fn commit(path: &Path, contents: &str) -> Result<String> {
        fs::write(path.join("file"), contents)?;
        run(path, &["add", "file"]).await?;
        run(path, &["commit", "-qm", contents]).await?;
        run(path, &["rev-parse", "HEAD"]).await
    }

    async fn scratch() -> Result<tempfile::TempDir> {
        let dir = tempfile::tempdir()?;
        run(dir.path(), &["init", "--bare", "history.git"]).await?;
        Ok(dir)
    }

    #[tokio::test]
    async fn seed_a_partial_checkout_and_reuse_exact_commits_offline() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        run(root, &["init", "origin"]).await?;
        let remote = root.join("origin");
        let base = commit(&remote, "base").await?;
        run(root, &["clone", "--no-local", "origin", "local"]).await?;
        let local = root.join("local");
        let private = commit(&local, "unpublished").await?;
        let head = commit(&remote, "first").await?;
        let pins = [(base.as_str(), "base"), (head.as_str(), "head-1")];
        let mut history = History::init(
            root.join("cache"),
            Some(local.clone()),
            root.join("offline").display().to_string(),
        )
        .await?;
        let first = scratch().await?;
        // Even if GitHub is unreachable the base should be retained for the retry.
        assert!(history.materialize(first.path(), &pins, 10).await.is_err());
        assert_eq!(run(&history.path, &["rev-parse", "refs/codiff/base"]).await?, base);
        assert!(run(&history.path, &["cat-file", "-e", &private]).await.is_err());
        assert_eq!(run(&local, &["rev-parse", "HEAD"]).await?, private);
        assert!(!local.join(".git/FETCH_HEAD").exists());

        history.upstream = remote.display().to_string();
        history.materialize(first.path(), &pins, 10).await?;
        drop(first);
        let offline =
            History::init(history.path, None, root.join("offline").display().to_string()).await?;
        let second = scratch().await?;
        offline.materialize(second.path(), &pins, 10).await?;
        let repo = second.path().join("history.git");
        assert!(!repo.join("objects/info/alternates").exists());
        fs::remove_dir_all(offline.path)?;
        assert_eq!(run(&repo, &["merge-base", &head, &base]).await?, base);
        assert_eq!(run(&repo, &["show", "refs/codiff/head-1:file"]).await?, "first");
        Ok(())
    }

    #[tokio::test]
    async fn shallow_checkout_cannot_leave_an_incomplete_cached_history() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        run(root, &["init", "origin"]).await?;
        let remote = root.join("origin");
        let parent = commit(&remote, "parent").await?;
        let base = commit(&remote, "base").await?;
        run(root, &["clone", "--no-local", "--depth=1", "origin", "shallow"]).await?;
        let head = commit(&remote, "candidate").await?;
        let history = History::init(
            root.join("cache"),
            Some(root.join("shallow")),
            remote.display().to_string(),
        )
        .await?;
        let review = scratch().await?;
        history.materialize(review.path(), &[(&base, "base"), (&head, "head-1")], 10).await?;
        let repo = review.path().join("history.git");
        assert_eq!(run(&repo, &["merge-base", &head, &base]).await?, base);
        assert_eq!(run(&repo, &["rev-parse", "refs/codiff/base^"]).await?, parent);
        assert_eq!(run(&repo, &["show", "refs/codiff/base^:file"]).await?, "parent");
        Ok(())
    }

    #[tokio::test]
    async fn force_pushes_and_related_heads_do_not_leak_between_reviews() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let remote = dir.path();
        run(remote, &["init", "-q"]).await?;
        let base = commit(remote, "base").await?;
        let old = commit(remote, "old").await?;
        let history =
            History::init(remote.join("cache"), None, remote.display().to_string()).await?;
        let first = scratch().await?;
        history.materialize(first.path(), &[(&base, "base"), (&old, "head-1")], 10).await?;
        run(remote, &["checkout", "-q", &base]).await?;
        let new = commit(remote, "rebased").await?;
        let second = scratch().await?;
        history.materialize(second.path(), &[(&base, "base"), (&new, "head-1")], 10).await?;
        let repo = second.path().join("history.git");
        assert_eq!(run(&repo, &["show", "refs/codiff/head-1:file"]).await?, "rebased");
        assert!(run(&repo, &["cat-file", "-e", &old]).await.is_err());
        assert_eq!(
            run(&first.path().join("history.git"), &["show", "refs/codiff/head-1:file"]).await?,
            "old"
        );
        // A missing sibling cannot replace a reviewed head or invalidate its tree.
        assert!(
            history
                .materialize(second.path(), &[(&"a".repeat(40), "related-0")], 10)
                .await
                .is_err()
        );
        history.materialize(second.path(), &[(&old, "related-0")], 10).await?;
        assert_eq!(run(&repo, &["show", "refs/codiff/related-0:file"]).await?, "old");
        assert_eq!(run(&repo, &["rev-parse", "refs/codiff/head-1"]).await?, new);
        Ok(())
    }
}
