use super::*;

#[cfg(target_os = "macos")]
const LABEL: &str = "dev.codiff.inbox";

#[cfg(target_os = "macos")]
fn xml(value: &str) -> String {
    value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

#[cfg(target_os = "macos")]
pub(super) async fn set(db: &Connection, start: bool, initial_review: Option<&str>) -> Result<()> {
    let home = std::env::home_dir().context("Missing home directory")?;
    let dir = home.join("Library/LaunchAgents");
    let path = dir.join(format!("{LABEL}.plist"));
    let mut uid = Command::new("/usr/bin/id");
    uid.arg("-u");
    let domain = format!("gui/{}", output(uid, 5).await?.trim());
    let label = format!("{domain}/{LABEL}");
    let launch = |args: &[&str]| {
        let mut cmd = Command::new("/bin/launchctl");
        cmd.args(args);
        cmd
    };
    if output(launch(&["print", &label]), 8).await.is_ok() {
        output(launch(&["bootout", &label]), 15).await?;
    }
    if start {
        let binary = std::env::current_exe()?;
        let config = crate::config::home().context("Missing config directory")?;
        let search = std::env::var("PATH").unwrap_or_default();
        let search = std::env::split_paths(&search).filter(|p| p.is_absolute()).collect::<Vec<_>>();
        let search = std::env::join_paths(search)?;
        let contents = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>{LABEL}</string>
<key>ProgramArguments</key><array><string>{}</string><string>inbox</string><string>daemon</string></array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>{}</string><key>CODIFF_CONFIG_DIR</key><string>{}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer>
<key>ProcessType</key><string>Background</string>
</dict></plist>"#,
            xml(&binary.to_string_lossy()),
            xml(&search.to_string_lossy()),
            xml(&config.to_string_lossy())
        );
        std::fs::create_dir_all(&dir)?;
        let file = tempfile::NamedTempFile::new_in(dir)?;
        std::fs::write(file.path(), contents)?;
        file.persist(&path)?;
        output(launch(&["bootstrap", &domain, path.to_str().context("Invalid launch path")?]), 15)
            .await?;
        let mut prefs = json!({"enabled":true,"runAtLogin":true});
        if let Some(mode) = initial_review {
            prefs["initialReview"] = json!(mode);
        }
        save_settings(db, &prefs)?;
    } else {
        if path.exists() {
            std::fs::remove_file(path)?;
        }
        save_settings(db, &json!({"runAtLogin":false}))?;
        report(db, "daemon", "Stopped", None, "done", None)?;
    }
    Ok(())
}
#[cfg(not(target_os = "macos"))]
pub(super) async fn set(db: &Connection, start: bool, _: Option<&str>) -> Result<()> {
    ensure!(!start, "Automatic launch requires macOS. Run codiff inbox daemon instead.");
    save_settings(db, &json!({"runAtLogin":false}))
}
