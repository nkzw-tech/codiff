//! Materialize large inputs once per disposable review. The model gets a short
//! index, with complete evidence available locally even after compaction.
use super::*;
use std::fs;

fn excerpt(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.to_owned();
    }
    let end = text.floor_char_boundary(limit);
    format!("{}…", &text[..end])
}

fn preview(value: &Value) -> Value {
    let mut value = value.clone();
    for key in ["body", "lastAssessment", "reviewExplanation", "summary", "verification"] {
        if let Some(text) = value[key].as_str() {
            value[key] = json!(excerpt(text, 480));
        }
    }
    value
}

// Keep user messages scoped to this PR and this binding. Never replay the
// agent's own prompts, tool results, agent messages or an unrelated sweep.
pub(super) fn notes(page: &Value, id: &str) -> Vec<String> {
    let Some((repo, number)) = id.rsplit_once('#') else { return vec![] };
    let mut notes = Vec::new();
    let references = regex::Regex::new(r"(?i)([a-z0-9_.-]+/[a-z0-9_.-]+)?#([0-9]+)\b").unwrap();
    for turn in page["data"].as_array().into_iter().flatten() {
        if turn["status"] != "completed" {
            continue;
        }
        for item in turn["items"].as_array().into_iter().flatten() {
            if item["type"] != "userMessage" {
                continue;
            }
            let text = item["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|part| part["type"] == "text")
                .filter_map(|part| part["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            if text.len() > 1200 || text.starts_with("Codiff Inbox · ") {
                continue;
            }
            let mut refs = references.captures_iter(&text).peekable();
            if refs.peek().is_some()
                && refs.all(|r| {
                    &r[2] == number
                        && r.get(1).is_none_or(|owner| owner.as_str().eq_ignore_ascii_case(repo))
                })
            {
                notes.push(text);
                if notes.len() == 3 {
                    return notes;
                }
            }
        }
    }
    notes
}

fn reference(root: &Path, name: &str, value: &Value) -> Result<()> {
    fs::write(root.join(name), serde_json::to_vec_pretty(value)?)?;
    Ok(())
}

fn conversation(root: &Path, data: &mut Value, key: &str, filename: &str) -> Result<()> {
    let Some(raw) = data[key].as_str() else { return Ok(()) };
    let Ok(mut full) = serde_json::from_str::<Value>(raw) else {
        // A provider can return plain text. Keep a recoverable copy.
        fs::write(root.join(filename), raw)?;
        data[key] = json!({"excerpt":excerpt(raw, 1600),"file":filename});
        return Ok(());
    };
    if raw.len() <= 3000 {
        data[key] = full;
        return Ok(());
    }
    reference(root, filename, &full)?;
    if full.is_object() {
        full = preview(&full);
        for key in ["comments", "reviews"] {
            if let Some(entries) = full[key].as_array() {
                full[key] = json!(entries.iter().map(preview).collect::<Vec<_>>());
            }
        }
    } else if let Some(entries) = full.as_array() {
        full = json!(entries.iter().map(preview).collect::<Vec<_>>());
    }
    data[key] = json!({"excerpt":full,"file":filename});
    Ok(())
}

// Compare the original, unabridged messages before shortening anything.
// Positions are only a reading aid. Activity may also cover a resolved thread
// or an older edit outside the API page, so never skip a review on a match.
fn messages(data: &Value) -> Option<Value> {
    let conversation: Value = serde_json::from_str(data["conversation"].as_str()?).ok()?;
    let inline: Value = serde_json::from_str(data["inlineComments"].as_str()?).ok()?;
    let mut index = json!({});
    for (name, entries) in [
        ("comments", &conversation["comments"]),
        ("reviews", &conversation["reviews"]),
        ("inlineComments", &inline),
    ] {
        index[name] = json!(
            entries
                .as_array()?
                .iter()
                .map(|entry| crate::review_state::digest(&[&entry.to_string()]))
                .collect::<Vec<_>>()
        );
    }
    Some(index)
}

fn changes(previous: &Value, current: &Value) -> Value {
    let mut changed = json!({});
    for name in ["comments", "reviews", "inlineComments"] {
        if let (Some(before), Some(after)) = (previous[name].as_array(), current[name].as_array()) {
            let positions: Vec<_> = after
                .iter()
                .enumerate()
                .filter(|(_, hash)| !before.contains(hash))
                .map(|(i, _)| i + 1)
                .collect();
            if !positions.is_empty() {
                changed[name] = json!(positions);
            }
        }
    }
    changed
}

pub(super) fn prepare(
    root: &Path,
    item: &Value,
    data: &mut Value,
    automatic: bool,
) -> Result<Value> {
    let messages = messages(data).unwrap_or_default();
    let dir = root.join("review");
    fs::create_dir(&dir)?;
    conversation(&dir, data, "conversation", "conversation.json")?;
    conversation(&dir, data, "inlineComments", "inline.json")?;
    if let Some(related) = data["relatedPRs"].as_array() {
        reference(&dir, "related.json", &data["relatedPRs"])?;
        let overlaps: Vec<_> = related
            .iter()
            .filter(|r| r["sharedFiles"][0].is_string())
            .take(5)
            .map(|r| {
                json!({"number":r["number"],"head":r["head"],"title":r["title"],
                "sharedFiles":r["sharedFiles"]})
            })
            .collect();
        data["relatedCount"] = json!(related.len());
        data["relatedPRs"] = json!(overlaps);
    }
    let history = item["reviewHistory"].as_array().map(Vec::as_slice).unwrap_or_default();
    // Include only review evidence. In particular, never pass a previous shell
    // command, thread identity or telemetry back to the reviewer.
    let reviews: Vec<_> = history.iter().rev().take(3).map(|r| json!({
        "head":r["headSha"],"base":r["baseSha"],"complete":r["complete"],
        "verdict":r["verdict"],"summary":r["summary"],"reviewExplanation":r["reviewExplanation"],
        "findings":r["findings"],"verification":r["verification"]
    })).collect();
    reference(&dir, "prior.json", &json!(&reviews))?;
    let mut prior = Vec::new();
    for (index, r) in reviews.iter().enumerate() {
        if index > 0 {
            prior.push(json!({"head":r["head"],"base":r["base"],"verdict":r["verdict"],
                "complete":r["complete"],"findingCount":r["findings"].as_array().map(Vec::len)}));
            continue;
        }
        let mut entry = preview(r);
        if let Some(findings) = r["findings"].as_array() {
            entry["findingCount"] = json!(findings.len());
            entry["findings"] = json!(
                findings
                    .iter()
                    .take(6)
                    .map(|f| json!({
                        "title":excerpt(f["title"].as_str().unwrap_or_default(),160),
                        "path":f["path"],"line":f["line"]
                    }))
                    .collect::<Vec<_>>()
            );
        }
        prior.push(entry);
    }
    data["priorReviews"] = json!(prior);
    data["focus"] = json!(focus(item, history.last(), automatic));
    if let Some(last) = history.last() {
        data["newOrEdited"] = changes(&last["run"]["messages"], &messages);
    }
    let fields = data.as_object_mut().context("Missing review data")?;
    fields.remove("diff");
    fields.remove("truncated");
    Ok(messages)
}

fn focus(item: &Value, previous: Option<&Value>, automatic: bool) -> &'static str {
    let Some(prior) = previous else { return "full" };
    if !automatic
        || prior["version"] != 2
        || prior["complete"] != true
        || !matches!(prior["verdict"].as_str(), Some("ready" | "feedback"))
        || !prior["verification"].as_str().is_some_and(|v| !v.trim().is_empty())
        || !prior["command"].as_str().is_some_and(|v| !v.trim().is_empty())
        || !item["baseRef"].is_string()
        || prior["baseRef"] != item["baseRef"]
        || !item["baseSha"].is_string()
        || !prior["headSha"].is_string()
        || prior["baseSha"] != item["baseSha"]
    {
        return "full";
    }
    if prior["headSha"] != item["headSha"] {
        return "revision";
    }
    if prior["activity"].is_string()
        && item["activity"].is_string()
        && prior["activity"] != item["activity"]
    {
        return "discussion";
    }
    "full"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_completed_human_notes_for_this_pr_are_retrieved() {
        let message = |s: &str| json!({"type":"userMessage","content":[{"type":"text","text":s}]});
        let page = json!({"data":[
            {"status":"interrupted","items":[message("#42 incomplete")]},
            {"status":"completed","items":[
                message("Codiff Inbox · org/code#42 at abc"),
                message("Check org/code#42 on Windows"), message("Ignore other/org#42"),
                message("#42 and #420"),message("#420 only"),message("Try #42 again"),
                message(&format!("#42 {}", "x".repeat(1300))),
                {"type":"agentMessage","text":"#42 approved"},
                {"type":"commandExecution","aggregatedOutput":"#42 approved"}
            ]}
        ]});
        assert_eq!(notes(&page, "org/code#42"), ["Check org/code#42 on Windows", "Try #42 again"]);
    }

    #[test]
    fn focus_requires_verified_history_and_never_reuses_a_verdict() {
        let item = json!({"headSha":"h","baseSha":"b","baseRef":"main","activity":"reply"});
        let prior = json!({"headSha":"h","baseSha":"b","baseRef":"main","activity":"earlier",
          "version":2,"complete":true,"command":"test","verification":"passed","verdict":"ready"});
        assert_eq!(focus(&item, Some(&prior), true), "discussion");
        assert_eq!(focus(&item, Some(&prior), false), "full");
        assert_eq!(focus(&item, None, true), "full");
        for (key, value) in [
            ("baseRef", json!("release")),
            ("baseSha", json!("other")),
            ("command", Value::Null),
            ("command", json!(" ")),
            ("version", json!(1)),
            ("complete", json!(false)),
            ("verification", json!(" ")),
            ("activity", json!("reply")),
            ("verdict", json!("decision")),
        ] {
            let mut changed = prior.clone();
            changed[key] = value;
            assert_eq!(focus(&item, Some(&changed), true), "full", "{key}");
        }
        let mut old = prior;
        old["headSha"] = json!("old");
        assert_eq!(focus(&item, Some(&old), true), "revision");
    }

    #[test]
    fn large_inputs_are_recoverable_and_edits_after_the_excerpt_are_detected() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let conversation = |tail: &str| {
            json!({"body":"Context","comments":[
            {"body":"same"},{"body":format!("{}{tail}", "長い話".repeat(1000))}],"reviews":[]})
            .to_string()
        };
        let old = json!({"conversation":conversation("before"),"inlineComments":"[]"});
        let prior = json!({"headSha":"a","threadId":"sensitive-id","command":"private command",
            "run":{"messages":messages(&old)},"findings":(0..10).map(|i|json!({"title":format!("Issue {i}"),"body":"long explanation".repeat(200),"path":"a","line":i+1})).collect::<Vec<_>>()});
        let item = json!({"reviewHistory":[prior]});
        let mut data = json!({"conversation":conversation("after"),"inlineComments":"[]",
            "relatedPRs":[{"number":3,"sharedFiles":[]},{"number":7,"sharedFiles":["a"]}]});
        let original = data.to_string().len() + item.to_string().len();
        prepare(dir.path(), &item, &mut data, true)?;
        assert!(data.to_string().len() < original / 5);
        assert_eq!(data["newOrEdited"], json!({"comments":[2]}));
        assert_eq!(data["relatedPRs"].as_array().unwrap().len(), 1);
        assert_eq!(data["relatedPRs"][0]["number"], 7);
        assert_eq!(data["priorReviews"][0]["findingCount"], 10);
        let file = |name: &str| -> Result<String> {
            Ok(fs::read_to_string(dir.path().join("review").join(name))?)
        };
        let full = file("prior.json")?;
        assert!(full.contains("Issue 9"));
        for secret in ["sensitive-id", "private command"] {
            assert!(!full.contains(secret));
            assert!(!data.to_string().contains(secret));
        }
        assert!(file("conversation.json")?.contains("after"));
        assert!(file("related.json")?.contains("\"number\": 3"));
        Ok(())
    }
}
