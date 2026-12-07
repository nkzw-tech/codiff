#![cfg(unix)]

//! `codiff setup rex`, which the launcher runs as `codiff --setup-rex LAUNCHER`, and its
//! `--remove`, against a Rex configuration in a temporary directory, with a stand-in for
//! `rex` that logs how it was called.

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::{Command, Output};

use tempfile::TempDir;

const LAUNCHER: &str = "/Applications/Codiff.app/Contents/Resources/app/bin/codiff-app";

fn setup(config: &Path, rex: &Path) -> Output {
    run(&config.join("init.lua"), rex, &["--setup-rex", LAUNCHER])
}

fn remove(config: &Path, rex: &Path) -> Output {
    run(&config.join("init.lua"), rex, &["--remove-rex"])
}

fn run(init: &Path, rex: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_codiff"))
        .args(args)
        .env("REX_CONFIG", init)
        .env("CODIFF_REX_PATH", rex)
        .env_remove("REX_BLOCK")
        .output()
        .unwrap()
}

fn fake_rex(dir: &Path) -> std::path::PathBuf {
    let path = dir.join("rex");
    let log = dir.join("calls");
    std::fs::write(&path, format!("#!/bin/sh\necho \"$*\" >> '{}'\n", log.display())).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

fn read(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap()
}

#[test]
fn setup_keeps_the_settings_and_remove_takes_everything_out() {
    let config = TempDir::new().unwrap();
    let bin = TempDir::new().unwrap();
    let rex = fake_rex(bin.path());
    let init = config.path().join("init.lua");
    std::fs::write(&init, "rex.bind(\"cmd+d\", \"pane.split\")").unwrap();

    let output = setup(config.path(), &rex);
    assert!(output.status.success(), "{output:?}");
    assert_eq!(read(&init), "require(\"codiff\")\nrex.bind(\"cmd+d\", \"pane.split\")");
    let action = read(&config.path().join("codiff_open.lua"));
    assert!(action.contains(&format!("local BIN = \"{LAUNCHER}\"\n")), "{action}");
    assert!(action.contains("codiff_toggle") && action.contains("\"--tui\""), "{action}");
    assert!(read(&config.path().join("codiff.lua")).contains("shift+cmd+r"));
    assert!(read(&bin.path().join("calls")).contains("config reload"));

    let settings = config.path().join("codiff.lua");
    let edited = format!("{}settings.placement = \"tab\"\n", read(&settings));
    std::fs::write(&settings, &edited).unwrap();
    std::fs::write(
        config.path().join("codiff_open.lua"),
        "-- codiff writes this file. Do not edit it.\nlocal BIN = \"/old/codiff\"\n",
    )
    .unwrap();
    let output = setup(config.path(), &rex);
    assert!(output.status.success(), "{output:?}");
    assert_eq!(read(&settings), edited);
    assert!(read(&config.path().join("codiff_open.lua")).contains(LAUNCHER));
    assert_eq!(read(&init).matches("require(\"codiff\")").count(), 1);

    let output = remove(config.path(), &rex);
    assert!(output.status.success(), "{output:?}");
    assert_eq!(read(&init), "rex.bind(\"cmd+d\", \"pane.split\")");
    assert!(!settings.exists());
    assert!(!config.path().join("codiff_open.lua").exists());
    assert_eq!(read(&bin.path().join("calls")).matches("config reload").count(), 3);
}

#[test]
fn setup_preserves_a_returning_config_and_its_preamble() {
    let config = TempDir::new().unwrap();
    let bin = TempDir::new().unwrap();
    let rex = fake_rex(bin.path());
    let init = config.path().join("init.lua");
    let original = "\u{feff}#!/usr/bin/lua\r\nlocal settings = {}\r\nreturn settings";
    std::fs::write(&init, original).unwrap();
    assert!(setup(config.path(), &rex).status.success());
    assert_eq!(
        read(&init),
        original.replace("local settings", "require(\"codiff\")\r\nlocal settings")
    );
    assert!(remove(config.path(), &rex).status.success());
    assert_eq!(read(&init), original);
}

#[test]
fn setup_refuses_a_rex_config_that_names_codiffs_own_files() {
    let config = TempDir::new().unwrap();
    let bin = TempDir::new().unwrap();
    let rex = fake_rex(bin.path());
    for name in ["codiff.lua", "codiff_open.lua"] {
        let init = config.path().join(name);
        std::fs::write(&init, "rex.bind(\"cmd+d\", \"pane.split\")\n").unwrap();
        let output = run(&init, &rex, &["--setup-rex", LAUNCHER]);
        assert!(!output.status.success(), "{output:?}");
        assert!(String::from_utf8_lossy(&output.stderr).contains("REX_CONFIG"), "{output:?}");
        assert_eq!(read(&init), "rex.bind(\"cmd+d\", \"pane.split\")\n");
        std::fs::remove_file(&init).unwrap();
    }
    assert_eq!(std::fs::read_dir(config.path()).unwrap().count(), 0, "nothing written");
}

#[test]
fn setup_and_remove_leave_files_that_arent_codiffs() {
    let config = TempDir::new().unwrap();
    let bin = TempDir::new().unwrap();
    let rex = fake_rex(bin.path());
    let mine = "-- my own action\n";
    std::fs::write(config.path().join("codiff_open.lua"), mine).unwrap();
    std::fs::write(config.path().join("init.lua"), "keep()\n").unwrap();
    let output = setup(config.path(), &rex);
    assert!(!output.status.success(), "{output:?}");
    assert!(String::from_utf8_lossy(&output.stderr).contains("isn't codiff's"), "{output:?}");
    assert_eq!(read(&config.path().join("codiff_open.lua")), mine);
    assert_eq!(read(&config.path().join("init.lua")), "keep()\n", "nothing written");
    assert!(!config.path().join("codiff.lua").exists());

    std::fs::write(config.path().join("codiff.lua"), "-- my settings\n").unwrap();
    std::fs::write(config.path().join("init.lua"), "keep()\nrequire(\"codiff\")\n").unwrap();
    let output = remove(config.path(), &rex);
    assert!(output.status.success(), "{output:?}");
    assert_eq!(read(&config.path().join("init.lua")), "keep()\n");
    assert_eq!(read(&config.path().join("codiff.lua")), "-- my settings\n");
    assert_eq!(read(&config.path().join("codiff_open.lua")), mine);
    assert!(String::from_utf8_lossy(&output.stdout).contains("isn't codiff's"), "{output:?}");
}

#[test]
fn a_rejected_reload_restores_the_original_files() {
    let config = TempDir::new().unwrap();
    let init = config.path().join("init.lua");
    let action = config.path().join("codiff_open.lua");
    std::fs::write(&init, "return {}").unwrap();
    std::fs::write(&action, "-- codiff writes this file. Previous version").unwrap();
    let result = setup(config.path(), Path::new("/usr/bin/false"));
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("rex config reload failed"));
    assert_eq!(read(&init), "return {}");
    assert_eq!(read(&action), "-- codiff writes this file. Previous version");
    assert!(!config.path().join("codiff.lua").exists());
}

#[test]
fn setup_says_how_to_reload_when_rex_cannot() {
    let config = TempDir::new().unwrap();
    let output = setup(config.path(), Path::new("/nonexistent/rex"));
    assert!(output.status.success(), "{output:?}");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("rex config reload"), "{stderr}");
    assert_eq!(read(&config.path().join("init.lua")), "require(\"codiff\")\n");
}

#[test]
fn setup_keeps_the_permissions_of_rexs_configuration() {
    let config = TempDir::new().unwrap();
    let bin = TempDir::new().unwrap();
    let rex = fake_rex(bin.path());
    let init = config.path().join("init.lua");
    std::fs::write(&init, "keep()\n").unwrap();
    std::fs::set_permissions(&init, std::fs::Permissions::from_mode(0o640)).unwrap();
    let output = setup(config.path(), &rex);
    assert!(output.status.success(), "{output:?}");
    let mode = |name: &str| {
        std::fs::metadata(config.path().join(name)).unwrap().permissions().mode() & 0o777
    };
    assert_eq!(mode("init.lua"), 0o640, "init.lua keeps its permissions");
    assert_eq!(mode("codiff_open.lua"), 0o644, "a new file gets the usual ones");
}

#[test]
fn setup_and_remove_write_through_a_linked_configuration() {
    let config = TempDir::new().unwrap();
    let dotfiles = TempDir::new().unwrap();
    let bin = TempDir::new().unwrap();
    let rex = fake_rex(bin.path());
    let source = dotfiles.path().join("init.lua");
    std::fs::write(&source, "keep()\n").unwrap();
    let init = config.path().join("init.lua");
    std::os::unix::fs::symlink(&source, &init).unwrap();

    let output = setup(config.path(), &rex);
    assert!(output.status.success(), "{output:?}");
    assert!(init.is_symlink(), "the link stays");
    assert_eq!(read(&source), "require(\"codiff\")\nkeep()\n");

    let output = remove(config.path(), &rex);
    assert!(output.status.success(), "{output:?}");
    assert!(init.is_symlink(), "the link stays");
    assert_eq!(read(&source), "keep()\n");
}

#[test]
fn setup_writes_nothing_when_it_cant_read_rexs_configuration() {
    let config = TempDir::new().unwrap();
    let bin = TempDir::new().unwrap();
    let rex = fake_rex(bin.path());
    std::fs::create_dir(config.path().join("init.lua")).unwrap();
    let output = setup(config.path(), &rex);
    assert!(!output.status.success(), "{output:?}");
    assert!(!config.path().join("codiff_open.lua").exists());
    assert!(!config.path().join("codiff.lua").exists());
}

#[test]
fn setup_keeps_a_link_whose_file_is_gone_and_says_so() {
    let config = TempDir::new().unwrap();
    let bin = TempDir::new().unwrap();
    let rex = fake_rex(bin.path());
    let dotfiles = TempDir::new().unwrap();
    let target = dotfiles.path().join("init.lua");
    let init = config.path().join("init.lua");
    std::os::unix::fs::symlink(&target, &init).unwrap();
    let output = setup(config.path(), &rex);
    assert!(!output.status.success(), "{output:?}");
    assert!(String::from_utf8_lossy(&output.stderr).contains("doesn't exist"), "{output:?}");
    assert!(init.is_symlink(), "the link stays");
    assert!(!target.exists());
    assert!(!config.path().join("codiff_open.lua").exists());
}

#[test]
fn the_launcher_is_quoted_for_lua() {
    let config = TempDir::new().unwrap();
    let bin = TempDir::new().unwrap();
    let rex = fake_rex(bin.path());
    let launcher = "/Users/me/my \"apps\"\\codiff";
    let output = run(&config.path().join("init.lua"), &rex, &["--setup-rex", launcher]);
    assert!(output.status.success(), "{output:?}");
    let action = read(&config.path().join("codiff_open.lua"));
    assert!(action.contains(r#"local BIN = "/Users/me/my \"apps\"\\codiff""#), "{action}");
}

#[test]
fn setup_finds_rexs_configuration_in_the_config_directory() {
    let home = TempDir::new().unwrap();
    let bin = TempDir::new().unwrap();
    let rex = fake_rex(bin.path());
    let output = Command::new(env!("CARGO_BIN_EXE_codiff"))
        .args(["--setup-rex", LAUNCHER])
        .env_remove("REX_CONFIG")
        .env("XDG_CONFIG_HOME", home.path())
        .env("CODIFF_REX_PATH", &rex)
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    let rex_config = home.path().join("rex");
    assert_eq!(read(&rex_config.join("init.lua")), "require(\"codiff\")\n");
    assert!(rex_config.join("codiff_open.lua").exists());
}
