//! Live evidence omitted from the local Inbox snapshot. None of these reads
//! subscribes a repository, changes an Inbox item or invokes a review agent.
use super::worker::{gh, split_id};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

const CONTEXT: &str = r#"
  item:pullRequest(number:$number) {
    number title url body author{login} state draft:isDraft
    headSha:headRefOid baseSha:baseRefOid baseRef:baseRefName
    createdAt updatedAt mergedAt mergeCommit{oid} autoMergeRequest{enabledAt} mergeQueueEntry{position}
    changedFiles additions deletions
  }"#;
const ISSUE: &str = r#"
  item:issue(number:$number) {
    number title url body author{login} state createdAt updatedAt
    entries:comments(first:100,after:$endCursor) {
      totalCount pageInfo{hasNextPage endCursor}
      nodes{url author{login} body createdAt}
    }
  }"#;
// Keep the original request and most recent reply. Resolved threads count
// toward GitHub's page limit too, so filter only after paginating.
const THREADS: &str = r#"
  item:pullRequest(number:$number) {
    number url headSha:headRefOid
    entries:reviewThreads(first:100,after:$endCursor) {
      totalCount pageInfo{hasNextPage endCursor}
      nodes{
        id isResolved isOutdated path line originalLine
        first:comments(first:1){totalCount nodes{url author{login} body createdAt}}
        last:comments(last:1){nodes{url author{login} body createdAt}}
      }
    }
  }"#;

async fn fetch(repo: &str, number: u64, selection: &str, paginate: bool) -> Result<Value> {
    let (owner, name) = repo.split_once('/').context("Expected owner/repo")?;
    let cursor = if paginate { ",$endCursor:String" } else { "" };
    let query = format!(
        "query=query($owner:String!,$name:String!,$number:Int!{cursor}){{repository(owner:$owner,name:$name){{{selection}}}}}"
    );
    let owner = format!("owner={owner}");
    let name = format!("name={name}");
    let n = format!("number={number}");
    let mut args = vec!["api", "graphql", "-f", &query, "-f", &owner, "-f", &name, "-F", &n];
    if paginate {
        args.extend(["--paginate", "--slurp"]);
    }
    let data: Value = serde_json::from_str(&gh(&args).await?)?;
    let pages = data.as_array().map(Vec::as_slice).unwrap_or(std::slice::from_ref(&data));
    let mut item =
        pages.first().context("No pages returned")?["data"]["repository"]["item"].clone();
    let mut entries = vec![];
    for page in pages {
        ensure!(page["errors"].is_null(), "Incomplete GitHub response for {repo}#{number}");
        let row = &page["data"]["repository"]["item"];
        ensure!(row["number"] == number, "No matching item for {repo}#{number}");
        if paginate {
            ensure!(
                row["headSha"] == item["headSha"] && row["updatedAt"] == item["updatedAt"],
                "Item changed during pagination. Retry the query."
            );
            entries
                .extend_from_slice(row["entries"]["nodes"].as_array().context("Missing entries")?);
        }
    }
    if paginate {
        ensure!(
            item["entries"]["totalCount"] == entries.len(),
            "Incomplete GitHub pages. Retry the query."
        );
        item["entries"] = Value::Array(entries);
    }
    Ok(item)
}

fn flatten_author(value: &mut Value) {
    value["author"] = value["author"]["login"].take();
}

fn discussions(mut item: Value, threads: bool) -> Result<Value> {
    let entries = item
        .as_object_mut()
        .context("Missing item")?
        .remove("entries")
        .context("Missing entries")?;
    if !threads {
        flatten_author(&mut item);
        item["comments"] = entries;
        for comment in item["comments"].as_array_mut().context("Missing comments")? {
            flatten_author(comment);
        }
        return Ok(item);
    }
    let mut unresolved = vec![];
    let threads = entries.as_array().context("Missing threads")?;
    item["totalThreads"] = json!(threads.len());
    for thread in threads {
        if thread["isResolved"].as_bool().context("Missing resolution state")? {
            continue;
        }
        let count = thread["first"]["totalCount"].as_u64().context("Missing comment count")?;
        let mut comments = vec![thread["first"]["nodes"][0].clone()];
        if count > 1 {
            comments.push(thread["last"]["nodes"][0].clone());
        }
        for comment in &mut comments {
            ensure!(comment["url"].is_string(), "Missing review comment");
            flatten_author(comment);
        }
        unresolved.push(json!({
            "id": thread["id"], "path":thread["path"], "line":thread["line"],
            "originalLine":thread["originalLine"], "isOutdated":thread["isOutdated"],
            "url":comments[0]["url"], "commentCount":count, "comments":comments,
            "commentsTruncated":count>2
        }));
    }
    item["threads"] = Value::Array(unresolved);
    Ok(item)
}

fn files(pages: &Value) -> Result<Vec<Value>> {
    let mut files = vec![];
    for page in pages.as_array().context("Missing PR file pages")? {
        for file in page.as_array().context("Missing PR files")? {
            let mut entry = json!({
                "path":file["filename"].as_str().context("Missing filename")?,
                "status":file["status"],"additions":file["additions"],"deletions":file["deletions"],
                "patch":file["patch"]
            });
            if let Some(old) = file["previous_filename"].as_str() {
                entry["previousPath"] = json!(old);
            }
            files.push(entry);
        }
    }
    // Share the excerpt budget so one large generated file cannot crowd out
    // every test. A missing patch (for example a binary) stays explicitly null.
    let limit = 24_000 / files.len().max(1);
    for file in &mut files {
        if let Some(patch) = file["patch"].as_str()
            && patch.len() > limit
        {
            let prefix = &patch[..patch.floor_char_boundary(limit / 2)];
            let suffix = &patch[patch.ceil_char_boundary(patch.len() - limit / 2)..];
            file["patch"] = json!(format!("{prefix}\n…\n{suffix}"));
            file["patchTruncated"] = json!(true);
        }
    }
    Ok(files)
}

pub(super) async fn execute(verb: &str, input: &Value) -> Result<Value> {
    let (repo, number) = split_id(input["id"].as_str().context("Expected owner/repo#number")?)?;
    match verb {
        "issue" => discussions(fetch(repo, number, ISSUE, true).await?, false),
        "threads" => discussions(fetch(repo, number, THREADS, true).await?, true),
        "context" => {
            let include_files = input["fields"].as_str().is_none_or(|list| {
                list.split(',').any(|field| matches!(field.trim(), "files" | "filesTruncated"))
            });
            let read_files = async {
                if !include_files {
                    return Ok(None);
                }
                let endpoint = format!("repos/{repo}/pulls/{number}/files?per_page=100");
                let data = gh(&["api", &endpoint, "--paginate", "--slurp"]).await?;
                files(&serde_json::from_str(&data)?).map(Some)
            };
            let (mut item, files) =
                tokio::try_join!(fetch(repo, number, CONTEXT, false), read_files)?;
            flatten_author(&mut item);
            item["mergeCommit"] = item["mergeCommit"]["oid"].take();
            item["queued"] =
                json!(!item["autoMergeRequest"].is_null() || !item["mergeQueueEntry"].is_null());
            item["inQueue"] = json!(!item["mergeQueueEntry"].is_null());
            let obj = item.as_object_mut().context("Missing pull request")?;
            obj.remove("autoMergeRequest");
            obj.remove("mergeQueueEntry");
            if let Some(files) = files {
                item["filesTruncated"] = json!(item["changedFiles"] != files.len());
                item["files"] = Value::Array(files);
            }
            Ok(item)
        }
        _ => bail!("Unknown GitHub evidence command"),
    }
}
