//! Generated-file detection. A generated file collapses into one synthetic hunk.

use std::collections::HashMap;
use std::path::Path;

use super::ChangedFile;
use crate::git::git_bytes;

const ATTRIBUTES: [&str; 2] = ["linguist-generated", "gitlab-generated"];

const DIRECTORY_NAMES: [&str; 2] = ["__generated__", "__snapshots__"];

const BASENAMES: [&str; 11] = [
    "bun.lock",
    "bun.lockb",
    "cargo.lock",
    "gemfile.lock",
    "npm-shrinkwrap.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "poetry.lock",
    "pubspec.lock",
    "uv.lock",
    "yarn.lock",
];

const SUFFIXES: [&str; 27] = [
    ".d.ts.map",
    ".g.dart",
    ".generated.cjs",
    ".generated.css",
    ".generated.js",
    ".generated.jsx",
    ".generated.mjs",
    ".generated.ts",
    ".generated.tsx",
    ".pb.go",
    ".pb.gw.go",
    ".snap",
    ".snapshot",
    "-generated.js",
    "-generated.ts",
    "-generated.tsx",
    ".min.cjs",
    ".min.css",
    ".min.js",
    ".min.mjs",
    ".pb.cc",
    ".pb.h",
    ".pb.rb",
    "_generated.go",
    "_generated.rs",
    "_pb2.py",
    "_pb2_grpc.py",
];

fn path_parts(path: &str) -> Vec<String> {
    path.replace('\\', "/")
        .split('/')
        .filter(|part| !part.is_empty())
        .map(str::to_lowercase)
        .collect()
}

pub fn is_generated_path(path: &str) -> bool {
    let parts = path_parts(path);
    let Some(basename) = parts.last() else {
        return false;
    };
    parts.iter().any(|part| DIRECTORY_NAMES.contains(&part.as_str()))
        || BASENAMES.contains(&basename.as_str())
        || SUFFIXES.iter().any(|suffix| basename.ends_with(suffix))
        || (basename.ends_with(".map") && !basename.ends_with(".importmap"))
}

/// Explains why a generated file is one review unit.
pub fn generated_summary(path: &str) -> &'static str {
    let parts = path_parts(path);
    let basename = parts.last().map(String::as_str).unwrap_or_default();
    if BASENAMES.contains(&basename) {
        "Lockfile collapsed into one generated-file review unit."
    } else if parts.iter().any(|part| part == "__snapshots__")
        || basename.ends_with(".snap")
        || basename.ends_with(".snapshot")
    {
        "Snapshot collapsed into one generated-file review unit."
    } else {
        "Generated file collapsed into one review unit."
    }
}

/// Marks generated files from `.gitattributes`, falling back to path rules. `source` reads
/// attributes at a commit; `None` reads them from the working tree.
pub(super) async fn annotate(
    root: &Path,
    mut files: Vec<ChangedFile>,
    source: Option<&str>,
) -> Vec<ChangedFile> {
    let paths: Vec<&str> = files.iter().map(|file| file.path.as_str()).collect();
    let attributes = read_attribute_states(root, &paths, source).await;
    for file in &mut files {
        file.generated =
            attributes.get(&file.path).copied().unwrap_or_else(|| is_generated_path(&file.path));
    }
    files
}

async fn read_attribute_states(
    root: &Path,
    paths: &[&str],
    source: Option<&str>,
) -> HashMap<String, bool> {
    if paths.is_empty() {
        return HashMap::new();
    }
    let mut args = vec!["check-attr"];
    if let Some(source) = source {
        args.extend(["--source", source]);
    }
    args.extend(["-z", "--stdin"]);
    args.extend(ATTRIBUTES);
    let input = format!("{}\0", paths.join("\0"));
    let output = match git_bytes(root, &args, Some(input.as_bytes())).await {
        Ok(output) => output,
        Err(_) => {
            let Some(source) = source else { return HashMap::new() };
            let Ok(dir) = tempfile::tempdir() else { return HashMap::new() };
            let index = dir.path().join("index");
            use crate::git::git_bytes_with_index as run;
            if run(root, &["read-tree", source], None, Some(&index)).await.is_err() {
                return HashMap::new();
            }
            let args = ["check-attr", "--cached", "-z", "--stdin", ATTRIBUTES[0], ATTRIBUTES[1]];
            let Ok(output) = run(root, &args, Some(input.as_bytes()), Some(&index)).await else {
                return HashMap::new();
            };
            output
        }
    };
    parse_attribute_states(&String::from_utf8_lossy(&output))
}

fn parse_attribute_states(output: &str) -> HashMap<String, bool> {
    let fields: Vec<&str> = output.split('\0').collect();
    let mut states = HashMap::new();
    for [path, _attribute, value] in fields.as_chunks::<3>().0.iter().copied() {
        if path.is_empty() {
            continue;
        }
        if !matches!(value, "unspecified" | "unset" | "false") {
            states.insert(path.to_owned(), true);
        } else if matches!(value, "unset" | "false") && states.get(path) != Some(&true) {
            states.insert(path.to_owned(), false);
        }
    }
    states
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_generated_paths() {
        for path in
            ["Cargo.lock", "web/__snapshots__/a.txt", "dist/app.min.js", "api/x.pb.go", "a.js.map"]
        {
            assert!(is_generated_path(path), "{path}");
        }
        for path in ["src/main.rs", "web/import.importmap", "generated/real.ts"] {
            assert!(!is_generated_path(path), "{path}");
        }
    }

    #[test]
    fn attribute_true_wins_over_false() {
        let output = "a.rs\0linguist-generated\0false\0a.rs\0gitlab-generated\0true\0b.rs\0linguist-generated\0unset\0c.rs\0linguist-generated\0unspecified\0";
        let states = parse_attribute_states(output);
        assert_eq!(states.get("a.rs"), Some(&true));
        assert_eq!(states.get("b.rs"), Some(&false));
        assert_eq!(states.get("c.rs"), None);
    }
}
