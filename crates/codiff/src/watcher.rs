//! Polls the working tree and says once when it has changed.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use codiff_core::watch::signature;
use tokio::task::JoinHandle;

/// How often the working tree is checked, as often as Codiff checks a focused window.
const INTERVAL: Duration = Duration::from_millis(2_500);

pub struct Watcher {
    changed: Arc<AtomicBool>,
    task: JoinHandle<()>,
}

impl Watcher {
    /// Takes the working tree under `root` as it is now, and watches for changes to it.
    pub async fn start(root: PathBuf) -> Self {
        // Taken before returning, so a change made right after can't become the baseline.
        let baseline = signature(&root).await.ok();
        let changed = Arc::new(AtomicBool::new(false));
        let found = Arc::clone(&changed);
        let task = tokio::spawn(async move {
            loop {
                tokio::time::sleep(INTERVAL).await;
                // A failed check, such as Git busy rewriting the index, waits for the next.
                let Ok(now) = signature(&root).await else {
                    continue;
                };
                if baseline != Some(now) {
                    found.store(true, Ordering::Relaxed);
                    crate::tui::WAKE.notify_one();
                    return;
                }
            }
        });
        Self { changed, task }
    }

    /// Whether the working tree has changed since the watcher started.
    pub fn changed(&self) -> bool {
        self.changed.swap(false, Ordering::Relaxed)
    }
}

impl Drop for Watcher {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub struct FileWatcher {
    changed: Arc<AtomicBool>,
    task: JoinHandle<()>,
}

impl FileWatcher {
    pub fn start(path: PathBuf) -> Self {
        let changed = Arc::new(AtomicBool::new(false));
        let found = Arc::clone(&changed);
        let mut seen = std::fs::read(&path).ok();
        let task = tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let now = std::fs::read(&path).ok();
                if now != seen {
                    seen = now;
                    found.store(true, Ordering::Relaxed);
                    crate::tui::WAKE.notify_one();
                }
            }
        });
        Self { changed, task }
    }

    pub fn changed(&self) -> bool {
        self.changed.swap(false, Ordering::Relaxed)
    }
}

impl Drop for FileWatcher {
    fn drop(&mut self) {
        self.task.abort();
    }
}
