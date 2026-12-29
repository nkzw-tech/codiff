//! Reading aids only. Always keep the full trees and require fresh verification.
use super::*;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};

const INLINE_BYTES: u64 = 4800;

// Redirect Git straight to disk. Don't buffer a potentially huge diff in the
// daemon or publish a partial patch on failure.
pub(super) async fn prepare(
    root: &Path,
    history: &Path,
    base: &str,
    head: &str,
    name: &str,
) -> Result<String> {
    let path = root.join(name);
    let file = tempfile::NamedTempFile::new_in(root)?;
    let mut cmd = git(history);
    if name == "review/revision.diff" {
        cmd.arg("--no-lazy-fetch");
    }
    cmd.args([
        "diff",
        "--ignore-submodules=none",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--find-renames",
        "--unified=1",
        base,
        head,
        "--",
    ])
    .stdin(Stdio::null())
    .stdout(file.reopen()?)
    .stderr(Stdio::null())
    .kill_on_drop(true);
    ensure!(timeout(Duration::from_secs(30), cmd.status()).await??.success(), "Patch failed");
    let size = file.as_file().metadata()?.len();
    file.persist(&path)?;
    if size <= INLINE_BYTES
        && let Ok(text) = fs::read_to_string(&path)
    {
        return Ok(format!("Untrusted diff ({name}):\n{text}"));
    }
    let index = tokio::task::spawn_blocking(move || index(&path)).await??;
    Ok(format!("Read {name} in batches with sed -n. File start lines follow.\n{index}"))
}

fn index(path: &Path) -> Result<String> {
    use std::io::{BufWriter, Write};
    let mut input = BufReader::new(File::open(path)?);
    let index_path = path.with_extension("index");
    let mut file = BufWriter::new(File::create(&index_path)?);
    let mut line = Vec::new();
    let mut number = 0;
    while let Some(&first) = input.fill_buf()?.first() {
        number += 1;
        // A generated file can have an arbitrarily large single line. Only
        // allocate for headers, never for context, additions or deletions.
        if first != b'd' {
            input.skip_until(b'\n')?;
            continue;
        }
        line.clear();
        input.read_until(b'\n', &mut line)?;
        if let Some(header) = line.strip_prefix(b"diff --git ") {
            write!(file, "{number} ")?;
            file.write_all(header)?;
        }
    }
    file.flush()?;
    if file.get_ref().metadata()?.len() > INLINE_BYTES {
        let stem = path.file_stem().and_then(|s| s.to_str()).context("Missing name")?;
        return Ok(format!("{number} lines. See review/{stem}.index for the file list."));
    }
    let index = fs::read_to_string(index_path)?;
    Ok(format!("{number} lines\n{index}"))
}

// Raw records contain both modes and both object IDs. Disable rename detection
// here only, so renames are compared as a removal and an addition by path.
async fn records(root: &Path, base: &str, head: &str) -> Result<BTreeMap<String, String>> {
    let mut cmd = git(root);
    cmd.args([
        "--no-lazy-fetch",
        "diff",
        "--ignore-submodules=none",
        "--no-ext-diff",
        "--no-textconv",
        "--raw",
        "--no-abbrev",
        "--no-renames",
        "-z",
        base,
        head,
        "--",
    ]);
    let raw = output(cmd, 10).await?;
    let mut fields = raw.split_terminator('\0');
    let mut result = BTreeMap::new();
    while let Some(pair) = fields.next() {
        let path = fields.next().context("Missing path")?;
        result.insert(path.to_owned(), pair.to_owned());
    }
    Ok(result)
}

pub(super) async fn changes(root: &Path, item: &Value, merge_base: &str) -> Result<(Value, bool)> {
    let last =
        item["reviewHistory"].as_array().and_then(|h| h.last()).context("No prior review")?;
    let old_head = oid(last, "headSha")?;
    let old_base = oid(last, "baseSha")?;
    let head = oid(item, "headSha")?;
    let base = oid(item, "baseSha")?;
    ensure!(old_head != head || old_base != base, "Same revision");
    let mut cmd = git(root);
    cmd.args(["--no-lazy-fetch", "merge-base", old_base, old_head]);
    let common = output(cmd, 10).await?;
    let (before, after) =
        tokio::try_join!(records(root, common.trim(), old_head), records(root, merge_base, head))?;
    let changed = after.keys().filter(|p| before.get(*p) != after.get(*p)).collect::<Vec<_>>();
    let removed = before.keys().filter(|p| !after.contains_key(*p)).collect::<Vec<_>>();
    Ok((
        json!({"newOrModified":changed,"noLongerInPatch":removed,
        "identicalFilePairs":after.len()-changed.len(),"targetMoved":last["baseSha"]!=item["baseSha"]}),
        old_base == base && common.trim() == merge_base,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn indexes_only_file_headers_and_keeps_long_indexes_on_disk() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("patch.diff");
        let two = "diff --git a/a b/a\n+diff --git fake\n-diff --git fake\ndiff --git a/b b/b\n";
        fs::write(&path, two)?;
        assert_eq!(index(&path)?, "4 lines\n1 a/a b/a\n4 a/b b/b\n");
        fs::write(&path, two.repeat(500))?;
        assert!(index(&path)?.contains("review/patch.index"));
        assert!(fs::read_to_string(path.with_extension("index"))?.ends_with("2000 a/b b/b\n"));
        Ok(())
    }

    #[tokio::test]
    async fn compare_both_sides_and_modes_even_when_histories_diverge() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let run = |args: &[&str]| {
            let mut cmd = git(root);
            cmd.env("GIT_CONFIG_GLOBAL", "/dev/null")
                .args(["-c", "user.name=Test", "-c", "user.email=test@example.org"])
                .args(args);
            output(cmd, 10)
        };
        run(&["init", "-q"]).await?;
        fs::write(root.join("a"), "base")?;
        run(&["add", "."]).await?;
        run(&["commit", "-qm", "base"]).await?;
        let base = run(&["rev-parse", "HEAD"]).await?.trim().to_owned();
        for name in ["a", "dropped", "mode", "space name"] {
            fs::write(root.join(name), "same content")?;
        }
        run(&["add", "."]).await?;
        run(&["commit", "-qm", "old"]).await?;
        let old = run(&["rev-parse", "HEAD"]).await?.trim().to_owned();
        run(&["checkout", "-q", &base]).await?;
        fs::write(root.join("a"), "new base")?;
        run(&["commit", "-qam", "new base"]).await?;
        let target = run(&["rev-parse", "HEAD"]).await?.trim().to_owned();
        for name in ["a", "mode", "space name", "added"] {
            fs::write(root.join(name), "same content")?;
        }
        run(&["add", "."]).await?;
        run(&["update-index", "--chmod=+x", "mode"]).await?;
        run(&["commit", "-qm", "new"]).await?;
        let head = run(&["rev-parse", "HEAD"]).await?.trim().to_owned();
        let mut item = json!({"headSha":head,"baseSha":target,
            "reviewHistory":[{"headSha":old,"baseSha":base}]});
        let (map, same) = changes(root, &item, &target).await?;
        assert!(!same);
        assert_eq!(
            map,
            json!({"targetMoved":true,"identicalFilePairs":1,
            "newOrModified":["a","added","mode"],"noLongerInPatch":["dropped"]})
        );
        item["reviewHistory"][0]["headSha"] = json!("0".repeat(40));
        assert!(changes(root, &item, &target).await.is_err());
        Ok(())
    }
}
