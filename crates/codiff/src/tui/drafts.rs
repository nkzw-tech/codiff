//! Durable drafts use the desktop wire format. Each write compares the body the
//! editor actually saw, so another window's edit or submission cannot be undone.
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use anyhow::{Context, Result, ensure};
use codiff_core::repo::{ReviewState, SectionKind};
use codiff_core::source::Source;
use rusqlite::params;
use serde::{Deserialize, Serialize};

use super::app::App;
use super::comments::Draft;
use crate::review_state::{digest, open};

macro_rules! sql {
    ($name:literal) => {
        include_str!(concat!("../../../../config/review-state/", $name, ".sql"))
    };
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Document {
    id: String,
    body: String,
    file_path: String,
    section_id: String,
    line_number: u32,
    side: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    line_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reviewed_head: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reviewed_base: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_line_number: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_side: Option<String>,
}

fn side(old: bool) -> String {
    if old { "deletions" } else { "additions" }.into()
}

impl Document {
    fn from_draft(draft: &Draft, body: &str) -> Self {
        Self {
            id: draft.shared_id.clone(),
            body: body.into(),
            file_path: draft.path.clone(),
            section_id: draft.section_id.clone(),
            line_number: draft.line,
            side: side(draft.old_side),
            line_text: Some(draft.text.clone()),
            reviewed_head: draft.head_sha.clone(),
            reviewed_base: draft.base_sha.clone(),
            start_line_number: draft.start.map(|(line, _)| line),
            start_side: draft
                .start
                .filter(|(_, old)| *old != draft.old_side)
                .map(|(_, old)| side(old)),
        }
    }

    fn into_draft(self, app: &App) -> Draft {
        let old_side = self.side == "deletions";
        let section =
            app.state.files.iter().find(|file| file.path == self.file_path).and_then(|file| {
                file.sections.iter().find(|section| section.id == self.section_id)
            });
        let kind = section.map(|section| section.kind).or_else(|| {
            self.section_id.rsplit_once(':').map(|(_, kind)| match kind {
                "staged" => SectionKind::Staged,
                "unstaged" => SectionKind::Unstaged,
                _ => SectionKind::Commit,
            })
        });
        Draft {
            id: 0,
            shared_id: self.id,
            body: self.body,
            path: self.file_path,
            section_id: self.section_id,
            head_sha: self.reviewed_head,
            base_sha: self.reviewed_base,
            section: if app.state.pull_request.is_some() { None } else { kind },
            posting: false,
            line: self.line_number,
            old_side,
            text: self.line_text.unwrap_or_default(),
            start: self.start_line_number.map(|line| {
                (line, self.start_side.as_deref().map_or(old_side, |side| side == "deletions"))
            }),
        }
    }
}

pub(super) fn scope(state: &ReviewState, source: Option<&Source>) -> String {
    if let Some(pr) = &state.pull_request {
        return digest(&["draft-v1", "github", &pr.reference.url().to_lowercase()]);
    }
    let root = state.root.to_string_lossy();
    let branch = || {
        let git = |args: &[&str]| {
            std::process::Command::new("git")
                .args(args)
                .current_dir(&state.root)
                .output()
                .ok()
                .filter(|output| output.status.success())
                .map(|output| String::from_utf8_lossy(&output.stdout).trim_end().to_owned())
        };
        git(&["symbolic-ref", "--short", "HEAD"]).unwrap_or_else(|| {
            format!("detached:{}", git(&["rev-parse", "--verify", "HEAD"]).unwrap_or_default())
        })
    };
    match source {
        Some(Source::Commit(reference)) => {
            let sha = state
                .files
                .first()
                .and_then(|file| file.sections.first()?.id.rsplit_once(':'))
                .map_or(reference.as_str(), |(_, r)| r);
            digest(&["draft-v1", &root, "commit", sha])
        }
        Some(Source::Range { base, head, symmetric }) => digest(&[
            "draft-v1",
            &root,
            "range",
            base,
            head,
            if *symmetric { "true" } else { "false" },
        ]),
        Some(Source::Branch(reference)) => {
            digest(&["draft-v1", &root, "branch-working-tree", &branch(), reference])
        }
        _ => digest(&["draft-v1", &root, "working-tree", &branch()]),
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Summary {
    pub id: String,
    pub body: String,
    pub reviewed_head: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewed_base: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
enum Record {
    Inline(Document),
    Summary(Summary),
}
impl Record {
    fn body(&self) -> &str {
        match self {
            Self::Inline(d) => &d.body,
            Self::Summary(s) => &s.body,
        }
    }
}

type Documents = BTreeMap<String, Record>;

fn snapshot(app: &App) -> Documents {
    let mut documents = Documents::new();
    for draft in app.drafts.written().chain(app.refused.iter().map(|(draft, _)| draft)) {
        documents.insert(
            draft.shared_id.clone(),
            Record::Inline(Document::from_draft(draft, &draft.body)),
        );
    }
    if let Some(composer) = &app.composer
        && let Some(draft) = &composer.draft
    {
        if composer.text.trim().is_empty() {
            documents.remove(&draft.shared_id);
        } else {
            documents.insert(
                draft.shared_id.clone(),
                Record::Inline(Document::from_draft(draft, &composer.text)),
            );
        }
    }
    for summary in app.summaries.values() {
        documents.insert(summary.id.clone(), Record::Summary(summary.clone()));
    }
    if let Some(composer) = &app.composer
        && let super::app::Purpose::ReviewBody(event) = composer.purpose
    {
        let id = format!("summary:{}", event.name());
        if composer.text.trim().is_empty() {
            documents.remove(&id);
        } else if let Some(summary) = app.summary(event, &composer.text) {
            documents.insert(id, Record::Summary(summary));
        }
    }
    documents
}

pub struct Store {
    path: PathBuf,
    scope: String,
    saved: Documents,
    // A conflicting edit belongs to the other reviewer, not to this session's next send.
    dismissed: BTreeSet<String>,
}

impl Store {
    pub fn new(path: PathBuf, state: &ReviewState, source: Option<&Source>) -> Self {
        Self {
            path,
            scope: scope(state, source),
            saved: Documents::new(),
            dismissed: BTreeSet::new(),
        }
    }

    pub fn refresh(&mut self, app: &mut App, source: Option<&Source>) -> Result<()> {
        let next = scope(&app.state, source);
        if self.scope != next {
            self.scope = next;
            self.saved.clear();
            self.dismissed.clear();
            app.drafts.drafts.clear();
            app.summaries.clear();
            app.refused.clear();
            app.rebuild_keeping_lines();
        }
        self.restore(app)
    }

    fn has_pending_deletion(&self, app: &App) -> bool {
        if self.saved.is_empty() {
            return false;
        }
        if app.composer.is_some() || !app.refused.is_empty() || !app.summaries.is_empty() {
            let current = snapshot(app);
            return self.saved.keys().any(|id| !current.contains_key(id));
        }
        let ids: BTreeSet<_> = app.drafts.written().map(|draft| &draft.shared_id).collect();
        self.saved.keys().any(|id| !ids.contains(id))
    }

    pub fn restore(&mut self, app: &mut App) -> Result<()> {
        // A failed delete rolls back the whole transaction. Keep just its unsaved
        // changes for retry so other windows' edits and deletions still arrive.
        let mut pending = BTreeSet::new();
        if app.state.pull_request.is_none() && self.has_pending_deletion(app) {
            let current = snapshot(app);
            for id in self.saved.keys().chain(current.keys()) {
                if self.saved.get(id) != current.get(id) {
                    pending.insert(id.clone());
                }
            }
        }
        let mut docs = Vec::new();
        if self.path.exists() {
            let db = open(&self.path)?;
            let mut read = db.prepare(sql!("read-drafts"))?;
            for row in read.query_map([&self.scope], |row| row.get::<_, String>(0))? {
                docs.push(serde_json::from_str::<Record>(&row?)?);
            }
        }
        // Keep local numeric ids stable for the cursor and agent replies.
        let old = std::mem::take(&mut app.drafts.drafts);
        let mut next = old.iter().map(|draft| draft.id).max().unwrap_or_default();
        app.summaries.clear();
        for record in docs {
            let doc = match record {
                Record::Inline(doc)
                    if self.dismissed.contains(&doc.id) || pending.contains(&doc.id) =>
                {
                    continue;
                }
                Record::Inline(doc) => doc,
                Record::Summary(summary) => {
                    app.summaries.insert(summary.id.clone(), summary);
                    continue;
                }
            };
            let mut draft = doc.into_draft(app);
            draft.id = old.iter().find(|item| item.shared_id == draft.shared_id).map_or_else(
                || {
                    next += 1;
                    next
                },
                |item| item.id,
            );
            app.drafts.drafts.push(draft);
        }
        let mut saved = snapshot(app);
        if !pending.is_empty() {
            // Retry against the original bodies, even if a pending draft
            // also changed on disk.
            saved.extend(
                std::mem::take(&mut self.saved).into_iter().filter(|(id, _)| pending.contains(id)),
            );
            app.drafts
                .drafts
                .extend(old.into_iter().filter(|draft| pending.contains(&draft.shared_id)));
        }
        self.saved = saved;
        app.rebuild_keeping_lines();
        Ok(())
    }

    pub fn sync(&mut self, app: &App) -> Result<()> {
        let current = snapshot(app);
        if current == self.saved {
            return Ok(());
        }
        let mut db = open(&self.path)?;
        let tx = db.transaction()?;
        for (id, draft) in &current {
            let old = self.saved.get(id);
            if old == Some(draft) {
                continue;
            }
            let json = serde_json::to_string(draft)?;
            let rows = match old {
                Some(old) => {
                    tx.execute(sql!("edit-draft"), params![json, self.scope, id, old.body()])?
                }
                None => tx.execute(sql!("add-draft"), params![self.scope, id, json])?,
            };
            ensure!(rows == 1, "Draft changed in another review. Copy your edit and refresh.");
        }
        let mut conflicts = Vec::new();
        for (id, old) in &self.saved {
            if !current.contains_key(id)
                && tx.execute(sql!("delete-draft"), params![self.scope, id, old.body()])? == 0
            {
                ensure!(
                    app.state.pull_request.is_none(),
                    "Draft changed in another review. Refresh before deleting."
                );
                conflicts.push(id.clone());
            }
        }
        tx.commit()?;
        self.saved = current;
        if !conflicts.is_empty() {
            self.dismissed.extend(conflicts);
            anyhow::bail!("Draft changed in another review. Reopen to see saved drafts.");
        }
        Ok(())
    }

    pub fn reserve(&self, items: &[(String, String)]) -> Result<i64> {
        let mut db = open(&self.path)?;
        let tx = db.transaction()?;
        let until = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_secs()
            as i64
            + 600;
        for (id, body) in items {
            ensure!(
                tx.execute(sql!("reserve-draft"), params![until, self.scope, id, body])? == 1,
                "Draft changed, submitted, or being sent in another review. Refresh before submitting."
            );
        }
        tx.commit()?;
        Ok(until)
    }

    pub fn finish(&mut self, items: &[(String, String)], until: i64, sent: bool) -> Result<()> {
        let mut db = open(&self.path)?;
        let tx = db.transaction()?;
        for (id, _) in items {
            let query = if sent {
                "DELETE FROM drafts WHERE scope=? AND id=? AND reserved_until=?"
            } else {
                "UPDATE drafts SET reserved_until=0 WHERE scope=? AND id=? AND reserved_until=?"
            };
            ensure!(
                tx.execute(query, params![self.scope, id, until])? == 1,
                "The draft reservation expired."
            );
        }
        tx.commit().context("Could not finalize saved drafts")?;
        if sent {
            for (id, _) in items {
                self.saved.remove(id);
            }
        }
        Ok(())
    }
}
