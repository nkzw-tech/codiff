//! `codiff setup rex` and its `--remove`: the Rex actions that open and close the terminal
//! review. The codiff command runs them here, since the review's actions come with it.
//!
//! Rex's `init.lua` requires `codiff.lua`, which holds the reviewer's settings and is
//! written once, and which requires `codiff_open.lua`, the actions, written anew each
//! time with the path of the codiff command.

use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};

const REQUIRE: &str = r#"require("codiff")"#;
const SETTINGS: &str = "codiff.lua";
const ACTION: &str = "codiff_open.lua";
const SETTINGS_LUA: &str = include_str!("rex/codiff.lua");
const ACTION_LUA: &str = include_str!("rex/codiff_open.lua");
/// How the files codiff writes start, which tells them from files someone else wrote.
const SETTINGS_MARK: &str = "-- \"codiff setup rex\" wrote this file.";
const ACTION_MARK: &str = "-- codiff writes this file.";

/// Rex's configuration file: `REX_CONFIG`, or `rex/init.lua` in the configuration
/// directory, as the Rex server reads it.
fn init_path() -> Result<PathBuf> {
    if let Some(path) = std::env::var_os("REX_CONFIG").filter(|path| !path.is_empty()) {
        return Ok(PathBuf::from(path));
    }
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|directory| !directory.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|home| home.join(".config")))
        .context("Could not find the home directory.")?;
    Ok(base.join("rex").join("init.lua"))
}

fn beside(init: &Path, name: &str) -> PathBuf {
    init.parent().unwrap_or(Path::new(".")).join(name)
}

/// The text of `path`, or nothing when it doesn't exist.
fn read(path: &Path) -> Result<String> {
    match std::fs::read_to_string(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(String::new()),
        read => read.with_context(|| format!("Could not read {}", path.display())),
    }
}

/// Writes `text` to `path` through a temporary file beside it, so a failure can't leave
/// Rex's configuration half written. A link, such as one into a dotfiles repository,
/// stays a link, and the file it leads to is the one written.
fn write(path: &Path, text: &str) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let failed = || format!("Could not write {}", path.display());
    let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
    let directory = path.parent().unwrap_or(Path::new("."));
    let mut staged = tempfile::NamedTempFile::new_in(directory).with_context(failed)?;
    staged.write_all(text.as_bytes()).with_context(failed)?;
    // The file keeps its permissions, and a new one gets the usual ones rather than
    // the temporary file's private ones.
    let permissions = std::fs::metadata(&path)
        .map(|metadata| metadata.permissions())
        .unwrap_or_else(|_| std::fs::Permissions::from_mode(0o644));
    staged.as_file().set_permissions(permissions).with_context(failed)?;
    staged.persist(&path).with_context(failed)?;
    Ok(())
}

/// Whether `text`, a file's, is missing or codiff's, by `mark`.
fn ours(text: &str, mark: &str) -> bool {
    text.is_empty() || text.starts_with(mark)
}

/// Lua's quoting by hand, since Lua 5.1 has no escapes such as `\u{200b}`.
fn quote(text: &str) -> String {
    let mut quoted = String::from("\"");
    for character in text.chars() {
        match character {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            '\n' => quoted.push_str("\\n"),
            '\r' => quoted.push_str("\\r"),
            '\0' => quoted.push_str("\\0"),
            character => quoted.push(character),
        }
    }
    quoted.push('"');
    quoted
}

fn is_require(line: &str) -> bool {
    let line = line.trim();
    line == REQUIRE || line.starts_with(&format!("{REQUIRE} --"))
}

/// Writes the actions, which run `launcher`, the settings unless they are there, and the
/// line in `init.lua` that requires them.
pub fn setup(launcher: &Path) -> Result<()> {
    let init = init_path()?;
    // Everything is checked before anything is written.
    if init.file_name().is_some_and(|name| name == SETTINGS || name == ACTION) {
        bail!(
            "REX_CONFIG names {}, which codiff setup rex writes itself. Point REX_CONFIG at Rex's own configuration file.",
            init.display()
        );
    }
    let action = beside(&init, ACTION);
    let settings = beside(&init, SETTINGS);
    // Writing to a link whose file is gone would replace the link with a file.
    for path in [&init, &settings, &action] {
        if let Ok(target) = std::fs::read_link(path)
            && !path.exists()
        {
            bail!(
                "{} is a link to {}, which doesn't exist. Restore the file or remove the link, then run codiff setup rex again.",
                path.display(),
                target.display()
            );
        }
    }
    let mut text = read(&init)?;
    let has_settings = !read(&settings)?.is_empty();
    if !ours(&read(&action)?, ACTION_MARK) {
        bail!(
            "{} isn't codiff's, so codiff setup rex leaves it and stops. Move it, then run codiff setup rex again.",
            action.display()
        );
    }
    let directory = init.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(directory)
        .with_context(|| format!("Could not create {}", directory.display()))?;

    let bin = format!("local BIN = {}", quote(&launcher.to_string_lossy()));
    write(
        &action,
        &format!(
            "{ACTION_MARK} Do not edit it. Your settings are in {SETTINGS}.\n{bin}\n{ACTION_LUA}"
        ),
    )?;
    println!("wrote {}", action.display());

    if has_settings {
        println!("kept your settings in {}", settings.display());
    } else {
        write(&settings, SETTINGS_LUA)?;
        println!("wrote {} with your settings", settings.display());
    }

    if !text.lines().any(is_require) {
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(REQUIRE);
        text.push('\n');
        write(&init, &text)?;
        println!("added {REQUIRE} to {}", init.display());
    }
    reload();
    println!(
        "Press shift+cmd+r, or run \"Toggle Codiff\" from the command palette, to open Codiff."
    );
    Ok(())
}

/// Removes the line that requires codiff first, so a failure never leaves Rex requiring a
/// file that is gone, and then codiff's files. A file of the same name that isn't
/// codiff's stays, and is named.
pub fn remove() -> Result<()> {
    let init = init_path()?;
    let text = read(&init)?;
    if text.lines().any(is_require) {
        let kept: Vec<&str> = text.split('\n').filter(|line| !is_require(line)).collect();
        write(&init, &kept.join("\n"))?;
    }
    for (name, mark) in [(SETTINGS, SETTINGS_MARK), (ACTION, ACTION_MARK)] {
        let path = beside(&init, name);
        if !ours(&read(&path)?, mark) {
            println!("left {}, which isn't codiff's", path.display());
            continue;
        }
        match std::fs::remove_file(&path) {
            Err(error) if error.kind() != ErrorKind::NotFound => {
                return Err(error).with_context(|| format!("Could not remove {}", path.display()));
            }
            _ => {}
        }
    }
    println!("removed the Codiff actions, the key, and the settings from Rex");
    reload();
    Ok(())
}

/// Asks Rex to read its configuration again, or says how to.
fn reload() {
    let reloaded = Command::new(crate::rex::program()).args(["config", "reload"]).output();
    match reloaded {
        Ok(output) if output.status.success() => println!("reloaded Rex's configuration"),
        Ok(output) => eprintln!(
            "Reload Rex's configuration yourself: rex config reload ({})",
            crate::tui::text::printable(String::from_utf8_lossy(&output.stderr).trim())
        ),
        Err(error) => {
            eprintln!("Reload Rex's configuration yourself: rex config reload ({error})")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{is_require, quote};

    #[test]
    fn quotes_for_lua() {
        assert_eq!(quote(r#"/a "b"\c"#), r#""/a \"b\"\\c""#);
        assert_eq!(quote("a\nb"), r#""a\nb""#);
    }

    #[test]
    fn finds_the_require_line() {
        assert!(is_require(r#"  require("codiff")  "#));
        assert!(is_require(r#"require("codiff") -- review"#));
        assert!(!is_require(r#"require("codiff_open")"#));
        assert!(!is_require(r#"-- require("codiff")"#));
    }
}
