use std::io;
use std::process::ExitStatus;
use std::sync::atomic::{AtomicI32, Ordering};

use tokio::process::{Child, Command};

/// Starts `command` in a process group of its own, which goes with all it holds when
/// the returned group is dropped or stopped, since dropping a program stops only the
/// program and not what it started.
pub fn spawn(command: &mut Command) -> io::Result<(Child, Group)> {
    let child = command.process_group(0).kill_on_drop(true).spawn()?;
    // Never 0, which would signal codiff's own group.
    let group = child
        .id()
        .and_then(|id| libc::pid_t::try_from(id).ok())
        .filter(|group| *group > 0)
        .unwrap_or(0);
    Ok((child, Group(AtomicI32::new(group))))
}

/// The process group a program started with [`spawn`] leads.
pub struct Group(AtomicI32);

impl Group {
    /// Stops the group, once.
    pub fn stop(&self) {
        let group = self.0.swap(0, Ordering::Relaxed);
        if group > 0 {
            // SAFETY: kill only sends a signal, to the group this program leads.
            unsafe { libc::kill(-group, libc::SIGKILL) };
        }
    }

    /// Waits for the program to exit, and then stops what it left running, so a
    /// process still holding its output can't keep the reading of it open.
    pub async fn wait(&self, child: &mut Child) -> io::Result<ExitStatus> {
        let status = child.wait().await;
        self.stop();
        status
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        self.stop();
    }
}
