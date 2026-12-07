//! `codiff setup rex`. Rex's `init.lua` requires `codiff.lua`, the reviewer's settings,
//! which is written once, and that requires `codiff_open.lua`, the actions, which are
//! written anew each time, since they come with this version of codiff.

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

fn read(path: &Path) -> Result<Option<String>> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).with_context(|| format!("Could not read {}", path.display())),
    }
}

/// Writes `text` to `path` through a temporary file beside it, so a failure can't leave
/// Rex's configuration half written. A link, such as one into a dotfiles repository,
/// stays a link, and the file it leads to is the one written.
fn write(path: &Path, text: &str) -> Result<()> {
    let failed = || format!("Could not write {}", path.display());
    let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
    let directory = path.parent().unwrap_or(Path::new("."));
    let mut staged = tempfile::NamedTempFile::new_in(directory).with_context(failed)?;
    staged.write_all(text.as_bytes()).with_context(failed)?;
    // The file keeps its permissions, and a new one gets the usual ones rather than
    // the temporary file's private ones.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let permissions = std::fs::metadata(&path)
            .map(|metadata| metadata.permissions())
            .unwrap_or_else(|_| std::fs::Permissions::from_mode(0o644));
        staged.as_file().set_permissions(permissions).with_context(failed)?;
    }
    staged.persist(&path).with_context(failed)?;
    Ok(())
}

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

/// Lua accepts a BOM and a first-line interpreter directive before any statements.
fn split_preamble(text: &str) -> (&str, &str) {
    let body = text.strip_prefix('\u{feff}').unwrap_or(text);
    let body = if body.starts_with('#') {
        body.split_once('\n').map_or("", |(_, rest)| rest)
    } else {
        body
    };
    text.split_at(text.len() - body.len())
}

fn is_require(line: &str) -> bool {
    let line = line.trim();
    line == REQUIRE || line.starts_with(&format!("{REQUIRE} --"))
}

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
    let init_before = read(&init)?;
    let settings_before = read(&settings)?;
    let action_before = read(&action)?;
    if !ours(action_before.as_deref().unwrap_or_default(), ACTION_MARK) {
        bail!(
            "{} isn't codiff's, so codiff setup rex leaves it and stops. Move it, then run codiff setup rex again.",
            action.display()
        );
    }
    let directory = init.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(directory)
        .with_context(|| format!("Could not create {}", directory.display()))?;

    let bin = format!("local BIN = {}", quote(&launcher.to_string_lossy()));
    let mut edits = vec![(
        &action,
        action_before,
        format!(
            "{ACTION_MARK} Do not edit it. Your settings are in {SETTINGS}.\n{bin}\n{ACTION_LUA}"
        ),
    )];
    if settings_before.as_deref().unwrap_or_default().is_empty() {
        edits.push((&settings, settings_before, SETTINGS_LUA.to_owned()));
    }
    let (preamble, body) = split_preamble(init_before.as_deref().unwrap_or_default());
    if !body.lines().any(is_require) {
        // A top-level return must be the final statement in its block.
        let newline = if body.contains("\r\n") { "\r\n" } else { "\n" };
        let separator =
            if preamble.contains('#') && !preamble.ends_with('\n') { newline } else { "" };
        let installed = format!("{preamble}{separator}{REQUIRE}{newline}{body}");
        edits.push((&init, init_before, installed));
    }

    let mut written = 0;
    let result = edits
        .iter()
        .try_for_each(|(path, _, contents)| {
            write(path, contents)?;
            written += 1;
            Ok(())
        })
        .and_then(|()| reload());
    if let Err(error) = result {
        for (path, before, after) in edits[..written].iter().rev() {
            // A concurrent edit belongs to the user.
            if read(path)?.as_ref() == Some(after) {
                if let Some(text) = before {
                    write(path, text)?;
                } else {
                    std::fs::remove_file(path)?;
                }
            }
        }
        return Err(error);
    }
    for (path, _, _) in edits {
        println!("wrote {}", path.display());
    }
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
    let text = read(&init)?.unwrap_or_default();
    let (preamble, body) = split_preamble(&text);
    if body.lines().any(is_require) {
        let kept: String = body.split_inclusive('\n').filter(|line| !is_require(line)).collect();
        write(&init, &format!("{preamble}{kept}"))?;
    }
    for (name, mark) in [(SETTINGS, SETTINGS_MARK), (ACTION, ACTION_MARK)] {
        let path = beside(&init, name);
        if !ours(read(&path)?.as_deref().unwrap_or_default(), mark) {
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
    reload()
}

fn reload() -> Result<()> {
    let reloaded = Command::new(crate::rex::program()).args(["config", "reload"]).output();
    match reloaded {
        Ok(output) if output.status.success() => println!("reloaded Rex's configuration"),
        Ok(output) => bail!(
            "rex config reload failed ({}): {}",
            output.status,
            crate::tui::text::printable(String::from_utf8_lossy(&output.stderr).trim())
        ),
        Err(error) => {
            eprintln!("Reload Rex's configuration yourself: rex config reload ({error})")
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{is_require, quote};

    #[test]
    fn quotes_line_breaks_for_lua() {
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
