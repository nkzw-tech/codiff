//! Only pull comment metadata for PRs sleeping on comments. The regular
//! activity digest also changes for edits, resolutions and empty approvals,
//! and its last comment may obscure an earlier reply by the author.
use super::*;
use rusqlite::{OptionalExtension, params};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

fn matches(pages: &Value, author: Option<&str>, since: i64, review: bool) -> bool {
    pages
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|page| page.as_array().into_iter().flatten())
        .any(|row| {
            let timestamp = if review { "submitted_at" } else { "created_at" };
            row[timestamp]
                .as_str()
                .and_then(|s| OffsetDateTime::parse(s, &Rfc3339).ok())
                .is_some_and(|t| t.unix_timestamp() > since)
                && author.is_none_or(|name| {
                    row["user"]["login"]
                        .as_str()
                        .is_some_and(|login| name.eq_ignore_ascii_case(login))
                })
                && (!review || row["body"].as_str().is_some_and(|body| !body.trim().is_empty()))
        })
}

async fn read(path: String) -> Result<Value> {
    Ok(serde_json::from_str(&read_gh(&["api", &path, "--paginate", "--slurp"]).await?)?)
}

pub(super) async fn check(db: &Connection, item: &Value) -> Result<()> {
    let id = item["id"].as_str().context("Missing item id")?;
    let version = format!("{}:{}", item["updatedAt"], item["activity"]);
    let Some((since, audience)) = db
        .query_row(
            "SELECT since,audience FROM comment_snoozes WHERE id=?1 AND checked IS NOT ?2",
            params![id, version],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?
    else {
        return Ok(());
    };
    let (repo, number) = split_id(id)?;
    let author = if audience == "author" {
        Some(item["author"].as_str().context("Missing PR author")?)
    } else {
        None
    };
    let start = OffsetDateTime::from_unix_timestamp(since)?.format(&Rfc3339)?;
    // Use the creation time, even when GitHub returns old comments edited
    // since snoozing. Read every page, including replies on older threads.
    let (conversation, inline, reviews) = tokio::join!(
        read(format!("repos/{repo}/issues/{number}/comments?since={start}&per_page=100")),
        read(format!("repos/{repo}/pulls/{number}/comments?since={start}&per_page=100")),
        read(format!("repos/{repo}/pulls/{number}/reviews?per_page=100")),
    );
    let wake = [(&conversation, false), (&inline, false), (&reviews, true)].into_iter().any(
        |(result, review)| result.as_ref().is_ok_and(|pages| matches(pages, author, since, review)),
    );
    // A later snooze, removal or restore wins over a slow GitHub response.
    if wake {
        let tx = db.unchecked_transaction()?;
        if tx.execute(
            "DELETE FROM comment_snoozes WHERE id=?1 AND since=?2 AND audience=?3",
            params![id, since, audience],
        )? == 1
        {
            tx.execute(
                "UPDATE items SET snoozed_until=NULL WHERE id=?1 AND snoozed_until=?2",
                params![id, crate::inbox::NEXT_COMMENT],
            )?;
        }
        tx.commit()?;
    } else {
        conversation?;
        inline?;
        reviews?;
        db.execute(
            "UPDATE comment_snoozes SET checked=?4 WHERE id=?1 AND since=?2 AND audience=?3",
            params![id, since, audience, version],
        )?;
    }
    Ok(())
}
