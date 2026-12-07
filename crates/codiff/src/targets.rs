//! What Rex's palette offers to review: the local changes, the default branch, and the
//! other branches, the most recent first.

use std::path::Path;

use anyhow::Result;
use codiff_core::git::{git, git_ok};

/// The most branches the palette lists, the most recently committed to.
const MAX_BRANCHES: usize = 100;

#[derive(Debug, serde::Serialize)]
pub struct Target {
    /// What codiff reviews, as typed after `codiff`, empty for the local changes.
    pub target: String,
    pub title: String,
    pub subtitle: String,
    /// One of the icons Rex's palette draws.
    pub icon: &'static str,
    /// The likely base, which the palette starts with in its field.
    pub suggested: bool,
}

/// The default branch: the one origin's HEAD names, as the local branch of that name when
/// there is one, since that is the name a reviewer types, or else the first there is of
/// the usual names, as rexdiff finds it. Only branches count, never a tag of such a name.
async fn default_branch(root: &Path) -> Option<String> {
    let named = git(root, &["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
        .await
        .ok()
        .map(|name| name.trim().to_owned());
    let local = named.as_deref().and_then(|name| name.strip_prefix("origin/")).map(str::to_owned);
    let usual = ["main", "master", "trunk", "origin/main", "origin/master"].map(str::to_owned);
    // A fetch with --prune can remove the branch origin's HEAD names.
    for name in local.into_iter().chain(named).chain(usual) {
        for prefix in ["refs/heads/", "refs/remotes/"] {
            if git_ok(root, &["show-ref", "--verify", "--quiet", &format!("{prefix}{name}")]).await
            {
                return Some(name);
            }
        }
    }
    None
}

/// The targets to offer in `root`. The local changes come first, so a field left empty
/// gives them, then the default branch, suggested when another branch is checked out,
/// which is when it is the likely base.
pub async fn list(root: &Path) -> Result<Vec<Target>> {
    let branches = git(
        root,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            &format!("--count={MAX_BRANCHES}"),
            // The name without refs/heads/, which a tag of the same name doesn't change.
            "--format=%(refname:lstrip=2)%00%(committerdate:relative)",
            "refs/heads",
        ],
    )
    .await?;
    // Detached, no branch is checked out.
    let current = git(root, &["symbolic-ref", "--quiet", "HEAD"]).await.ok();
    let current = current.as_deref().and_then(|head| head.trim().strip_prefix("refs/heads/"));
    let default = default_branch(root).await;
    let branch = |name: &str, when: &str| Target {
        target: name.to_owned(),
        title: name.to_owned(),
        subtitle: when.to_owned(),
        icon: "branch",
        suggested: false,
    };
    let mut targets = vec![Target {
        target: String::new(),
        title: "Local changes".to_owned(),
        subtitle: "What isn't committed yet, or else the last commit".to_owned(),
        icon: "document",
        suggested: false,
    }];
    if let Some(default) = &default
        && current.is_some_and(|current| current != default)
    {
        // Named in full, the branch can't be read as a file or a tag of the same name.
        let refs = [format!("refs/heads/{default}"), format!("refs/remotes/{default}")];
        let when = git(
            root,
            &[
                "for-each-ref",
                "--count=1",
                "--format=%(committerdate:relative)",
                &refs[0],
                &refs[1],
            ],
        )
        .await?;
        targets.push(Target {
            subtitle: format!("Default branch, {}", when.trim()),
            suggested: true,
            ..branch(default, "")
        });
    }
    for line in branches.lines() {
        let (name, when) = line.split_once('\0').unwrap_or((line, ""));
        let listed = targets.iter().any(|target| target.target == name);
        if Some(name) != current && !listed {
            targets.push(branch(name, when));
        }
    }
    Ok(targets)
}
