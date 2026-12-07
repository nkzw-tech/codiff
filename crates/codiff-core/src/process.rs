use std::io;
use std::process::ExitStatus;

#[cfg(windows)]
use process_wrap::tokio::{ChildWrapper, CommandWrap, JobObject, KillOnDrop};
#[cfg(unix)]
use tokio::process::Child;
use tokio::process::{ChildStderr, ChildStdin, ChildStdout, Command};

/// A command and its descendants. Cancelling the caller drops the whole tree.
pub struct Process {
    pub stdin: Option<ChildStdin>,
    pub stdout: Option<ChildStdout>,
    pub stderr: Option<ChildStderr>,
    #[cfg(unix)]
    child: Child,
    #[cfg(unix)]
    group: Option<libc::pid_t>,
    #[cfg(windows)]
    child: Box<dyn ChildWrapper>,
}

#[cfg(unix)]
pub fn spawn(mut command: Command) -> io::Result<Process> {
    let mut child = command.process_group(0).kill_on_drop(true).spawn()?;
    let group = child.id().and_then(|id| libc::pid_t::try_from(id).ok()).filter(|id| *id > 0);
    Ok(Process {
        stdin: child.stdin.take(),
        stdout: child.stdout.take(),
        stderr: child.stderr.take(),
        child,
        group,
    })
}

#[cfg(windows)]
pub fn spawn(command: Command) -> io::Result<Process> {
    let mut command = CommandWrap::from(command);
    command.wrap(KillOnDrop).wrap(JobObject);
    let mut child = command.spawn()?;
    Ok(Process {
        stdin: child.stdin().take(),
        stdout: child.stdout().take(),
        stderr: child.stderr().take(),
        child,
    })
}

impl Process {
    pub fn stop(&mut self) {
        #[cfg(unix)]
        if let Some(group) = self.group.take() {
            // SAFETY: only signal the group we created for this child.
            unsafe { libc::kill(-group, libc::SIGKILL) };
        }
        #[cfg(windows)]
        let _ = self.child.start_kill();
    }

    /// Wait for the leader, then close any pipes its descendants still hold.
    pub async fn wait(&mut self) -> io::Result<ExitStatus> {
        #[cfg(unix)]
        let status = self.child.wait().await;
        #[cfg(windows)]
        let status = self.child.inner_mut().wait().await;
        self.stop();
        status
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        self.stop();
    }
}
