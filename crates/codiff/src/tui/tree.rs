//! The sidebar's file tree: directories as headings, files indented beneath them.

use codiff_core::repo::ChangedFile;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Entry {
    Directory { name: String, depth: usize },
    File { index: usize, name: String, depth: usize },
}

#[derive(Default)]
struct Node<'a> {
    directories: Vec<(&'a str, Node<'a>)>,
    files: Vec<(usize, &'a str)>,
}

/// Lists the directories and the files that `shown` keeps, in review order. A chain of
/// directories that only holds one directory shares a row, as in `crates/codiff/src/`,
/// so deep paths keep their names.
pub fn build(files: &[ChangedFile], shown: &[bool]) -> Vec<Entry> {
    let mut root = Node::default();
    for (index, file) in
        files.iter().enumerate().filter(|(index, _)| shown.get(*index) != Some(&false))
    {
        let mut parts: Vec<&str> = file.path.split('/').collect();
        let name = parts.pop().unwrap_or_default();
        let mut node = &mut root;
        for part in parts {
            let position =
                match node.directories.iter().position(|(directory, _)| *directory == part) {
                    Some(position) => position,
                    None => {
                        node.directories.push((part, Node::default()));
                        node.directories.len() - 1
                    }
                };
            node = &mut node.directories[position].1;
        }
        node.files.push((index, name));
    }
    let mut entries = Vec::new();
    walk(&root, 0, &mut entries);
    entries
}

/// Review order puts directories before files at every level, so this keeps that order.
fn walk(node: &Node, depth: usize, entries: &mut Vec<Entry>) {
    for (name, child) in &node.directories {
        let mut name = format!("{name}/");
        let mut child = child;
        while let ([(next, grandchild)], []) =
            (child.directories.as_slice(), child.files.as_slice())
        {
            name.push_str(&format!("{next}/"));
            child = grandchild;
        }
        entries.push(Entry::Directory { name, depth });
        walk(child, depth + 1, entries);
    }
    for (index, name) in &node.files {
        entries.push(Entry::File { index: *index, name: (*name).to_owned(), depth });
    }
}

#[cfg(test)]
mod tests {
    use codiff_core::repo::FileStatus;

    use super::*;

    #[test]
    fn joins_single_directory_chains() {
        let paths = [
            "crates/core/src/a.rs",
            "crates/core/src/b.rs",
            "crates/core/tests/c.rs",
            "src/main.rs",
            "README.md",
        ];
        let files: Vec<ChangedFile> = paths
            .iter()
            .map(|path| ChangedFile {
                path: (*path).into(),
                old_path: None,
                status: FileStatus::Modified,
                generated: false,
                sections: Vec::new(),
            })
            .collect();
        let rows: Vec<String> = build(&files, &[])
            .into_iter()
            .map(|entry| match entry {
                Entry::Directory { name, depth } => format!("{}{name}", "  ".repeat(depth)),
                Entry::File { name, depth, .. } => format!("{}{name}", "  ".repeat(depth)),
            })
            .collect();
        assert_eq!(
            rows,
            [
                "crates/core/",
                "  src/",
                "    a.rs",
                "    b.rs",
                "  tests/",
                "    c.rs",
                "src/",
                "  main.rs",
                "README.md"
            ]
        );
        let shown = [false, true, false, false, false];
        assert_eq!(
            build(&files, &shown),
            [
                Entry::Directory { name: "crates/core/src/".into(), depth: 0 },
                Entry::File { index: 1, name: "b.rs".into(), depth: 1 }
            ]
        );
    }
}
