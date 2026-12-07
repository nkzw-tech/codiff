//! Saves viewed marks of a pull request's files to GitHub, one at a time in the order
//! the reviewer made them.

use std::collections::HashMap;
use std::path::PathBuf;

use codiff_core::repo::pull_request::{PullRequest, set_viewed};
use codiff_core::source::PullRequestRef;
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};

use crate::tui::viewed::{Change, FileMarks};

struct Job {
    root: PathBuf,
    reference: PullRequestRef,
    head_sha: String,
    base_sha: Option<String>,
    change: Change,
}

/// A saved mark, or why it wasn't saved.
pub struct Saved {
    pub change: Change,
    pub result: Result<(), String>,
}

pub struct ViewedSync {
    jobs: UnboundedSender<Job>,
    saved: UnboundedReceiver<Saved>,
    ledger: Ledger,
}

/// For each file, the marks sent and not yet answered, and its marks as GitHub last
/// confirmed them, which a failure goes back to.
#[derive(Default)]
struct Ledger {
    pending: HashMap<String, usize>,
    confirmed: HashMap<String, FileMarks>,
}

impl Ledger {
    fn sent(&mut self, change: &Change) {
        let pending = self.pending.entry(change.path.clone()).or_default();
        // With nothing on its way, GitHub has what the file showed before this change.
        if *pending == 0 {
            self.confirmed.insert(change.path.clone(), change.before.clone());
        }
        *pending += 1;
    }

    /// Takes GitHub's answer to a change, and returns the marks the file should go back
    /// to once the last change sent has failed.
    fn answered(&mut self, change: &Change, saved: bool) -> Option<FileMarks> {
        let pending = self.pending.entry(change.path.clone()).or_default();
        *pending = pending.saturating_sub(1);
        if saved {
            self.confirmed.insert(change.path.clone(), change.after.clone());
            return None;
        }
        (*pending == 0).then(|| {
            self.confirmed.get(&change.path).cloned().unwrap_or_else(|| change.before.clone())
        })
    }

    fn busy(&self) -> bool {
        self.pending.values().any(|count| *count > 0)
    }
}

impl ViewedSync {
    pub fn start() -> Self {
        let (jobs, mut queue) = mpsc::unbounded_channel::<Job>();
        let (results, saved) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(job) = queue.recv().await {
                let change = job.change;
                let set = set_viewed(
                    &job.root,
                    &job.reference,
                    &job.head_sha,
                    job.base_sha.as_deref(),
                    &change.path,
                    change.viewed,
                );
                let result = set.await.map_err(|error| format!("{error:#}"));
                if results.send(Saved { change, result }).is_err() {
                    break;
                }
                crate::tui::WAKE.notify_one();
            }
        });
        Self { jobs, saved, ledger: Ledger::default() }
    }

    pub fn send(&mut self, root: PathBuf, pull_request: &PullRequest, change: Change) {
        self.ledger.sent(&change);
        let _ = self.jobs.send(Job {
            root,
            reference: pull_request.reference.clone(),
            head_sha: pull_request.head_sha.clone(),
            base_sha: pull_request.base_sha.clone(),
            change,
        });
    }

    /// The next answer from GitHub, with the marks to restore when the last change of
    /// its file failed. A failure with a later change on its way leaves the file alone.
    pub fn poll(&mut self) -> Option<(Saved, Option<FileMarks>)> {
        let saved = self.saved.try_recv().ok()?;
        let restore = self.ledger.answered(&saved.change, saved.result.is_ok());
        Some((saved, restore))
    }

    pub fn busy(&self) -> bool {
        self.ledger.busy()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn change(viewed: bool, before: &[&str], after: &[&str]) -> Change {
        let marks =
            |keys: &[&str]| keys.iter().map(|key| ((*key).to_owned(), "f".to_owned())).collect();
        Change { path: "a.rs".into(), viewed, before: marks(before), after: marks(after) }
    }

    #[test]
    fn a_failure_goes_back_to_what_github_last_confirmed() {
        // Two changes that both fail leave the file as it was, card marks included.
        let mut ledger = Ledger::default();
        let first = change(true, &["hunk:a.rs:h1"], &["file:a.rs"]);
        let second = change(false, &["file:a.rs"], &[]);
        ledger.sent(&first);
        ledger.sent(&second);
        assert_eq!(ledger.answered(&first, false), None, "the second change decides");
        assert_eq!(ledger.answered(&second, false), Some(first.before.clone()));
        assert!(!ledger.busy());

        // A saved change followed by a failed one goes back to the saved one.
        ledger.sent(&first);
        ledger.sent(&second);
        assert_eq!(ledger.answered(&first, true), None);
        assert_eq!(ledger.answered(&second, false), Some(first.after.clone()));
    }
}
