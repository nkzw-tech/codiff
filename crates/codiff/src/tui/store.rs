//! JSON files that every running codiff shares, such as the drafts and the viewed marks.
//! Each change is made under a lock to the file as it is then, so one codiff doesn't undo
//! another's, and a file that can't be read is left alone rather than replaced.

use std::fs::OpenOptions;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde::de::DeserializeOwned;

/// Writes `text` to `path` through a temporary file beside it, so a crash can't leave
/// the file half written.
pub fn replace_file(path: &Path, text: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temporary = path.with_extension(format!("json.{}.tmp", std::process::id()));
    std::fs::write(&temporary, text)?;
    std::fs::rename(temporary, path)
}

/// What is in `path`, or the default when there is no file, or why it can't be read.
pub fn read<T: DeserializeOwned + Default>(path: &Path) -> Result<T, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map_err(|error| unreadable(path, &error)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(T::default()),
        Err(error) => Err(unreadable(path, &error)),
    }
}

fn unreadable(path: &Path, error: &dyn std::fmt::Display) -> String {
    format!(
        "codiff can't read {}, so it leaves the file alone and keeps changes until it quits: {error}",
        path.display()
    )
}

fn lock_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".lock");
    path.with_file_name(name)
}

/// Applies `change` to what is in `path` now, under a lock that other codiff processes
/// take too, and writes the result back.
pub fn update<T: DeserializeOwned + Serialize + Default>(
    path: &Path,
    change: impl FnOnce(&mut T),
) -> Result<(), String> {
    let failed = |error: io::Error| format!("Could not save {}: {error}", path.display());
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(failed)?;
    }
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(lock_path(path))
        .map_err(failed)?;
    // Held until `lock` drops at the end, after the file is replaced.
    lock.lock().map_err(failed)?;
    let mut value = read(path)?;
    change(&mut value);
    let text = serde_json::to_string_pretty(&value).map_err(|error| failed(error.into()))?;
    replace_file(path, &text).map_err(failed)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;

    #[test]
    fn changes_what_is_there_and_leaves_an_unreadable_file_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("store.json");
        let set = |key: &'static str| {
            move |map: &mut BTreeMap<String, u32>| {
                map.insert(key.into(), 1);
            }
        };
        update(&path, set("one")).unwrap();
        update(&path, set("two")).unwrap();
        let map: BTreeMap<String, u32> = read(&path).unwrap();
        assert_eq!(map.keys().collect::<Vec<_>>(), ["one", "two"]);

        std::fs::write(&path, "{ not json").unwrap();
        let error = update(&path, set("three")).unwrap_err();
        assert!(error.contains("leaves the file alone"), "{error}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ not json");
        assert!(read::<BTreeMap<String, u32>>(&path).is_err());
    }
}
