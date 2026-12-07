//! The walkthrough view: each stop with its hunks, then the support section, along with
//! the sidebar outline that lists them.

use std::collections::HashMap;

use codiff_core::hunks::{HunkKind, section_hunks};
use codiff_core::repo::ChangedFile;
use codiff_core::summary::LineCount;
use codiff_core::walkthrough::{HunkGroup, Stop, Walkthrough};

use super::rows::{Code, DiffStyle, Hunk, Row, Rows, push_lines};
use super::search;
use super::text::{sanitize, width, wrap};
use super::viewed::{Folds, Marks};

pub const SUPPORT_PROSE: &str = "Supporting changes grouped outside the main sequence.";

/// Where a hunk id points in the review.
struct Place {
    file: usize,
    section: usize,
    /// The hunk's 1-based place in its section.
    ordinal: usize,
    /// False for a synthetic hunk, which stands for a section without text lines.
    patch: bool,
    summary: Option<String>,
    count: LineCount,
}

impl Place {
    /// The hunk's lines, unless it stands for a section without them.
    fn hunk<'a>(&self, code: &'a Code) -> Option<&'a Hunk> {
        let hunks = code.get(self.file)?.get(self.section)?;
        hunks.get(self.ordinal.checked_sub(1)?).filter(|_| self.patch)
    }
}

/// How a walkthrough's cards fold: as the reader folded them, and open where their code
/// has what a search looks for.
pub struct Folding<'a> {
    pub folds: &'a Folds,
    pub search: Option<&'a [char]>,
}

fn places(files: &[ChangedFile]) -> HashMap<String, Place> {
    let mut places = HashMap::new();
    for (file_index, file) in files.iter().enumerate() {
        for (section_index, section) in file.sections.iter().enumerate() {
            for hunk in section_hunks(file, section) {
                let place = Place {
                    file: file_index,
                    section: section_index,
                    ordinal: hunk.index as usize,
                    patch: hunk.kind == HunkKind::Patch,
                    summary: hunk.summary.clone(),
                    count: LineCount { added: hunk.added, deleted: hunk.deleted },
                };
                places.insert(hunk.id, place);
            }
        }
    }
    places
}

/// The stops in walkthrough order, each with the index of its chapter.
pub fn stops(walkthrough: &Walkthrough) -> Vec<(usize, &Stop)> {
    walkthrough
        .chapters
        .iter()
        .enumerate()
        .flat_map(|(index, chapter)| chapter.stops.iter().map(move |stop| (index, stop)))
        .collect()
}

/// The rows of the walkthrough view, with prose wrapped to fit `wrap_width` cells.
pub fn build(
    files: &[ChangedFile],
    code: &Code,
    walkthrough: &Walkthrough,
    style: DiffStyle,
    wrap_width: u16,
    marks: &Marks,
    folding: Folding,
) -> Rows {
    let places = places(files);
    let mut out = Rows { wrap_width, ..Rows::default() };
    // Prose rows start with three spaces and notes with two, so each wraps to what is left.
    let prose_width = usize::from(wrap_width).saturating_sub(3).max(1);
    let mut builder = Builder {
        code,
        places: &places,
        style,
        largest: 0,
        note_width: usize::from(wrap_width).saturating_sub(2).max(1),
        marks,
        folding,
        files,
    };

    for (index, (_, stop)) in stops(walkthrough).into_iter().enumerate() {
        out.item_starts.push(out.rows.len());
        out.rows.push(Row::StopTitle(index));
        out.rows.extend(wrap(&stop.prose, prose_width).into_iter().map(Row::Prose));
        out.rows.push(Row::Spacer);
        builder.push_group(&mut out, &stop.group, None);
    }
    if !walkthrough.support.is_empty() {
        out.item_starts.push(out.rows.len());
        out.rows.push(Row::SupportTitle);
        out.rows.extend(wrap(SUPPORT_PROSE, prose_width).into_iter().map(Row::Prose));
        out.rows.push(Row::Spacer);
        for item in &walkthrough.support {
            let note = item.note.clone().unwrap_or_else(|| item.reason.clone());
            builder.push_group(&mut out, &item.group, Some(note));
        }
    }
    out.number_width = builder.largest.to_string().len().max(3);
    out
}

struct Builder<'a> {
    code: &'a Code,
    places: &'a HashMap<String, Place>,
    style: DiffStyle,
    /// The largest line number shown, for the gutter.
    largest: u32,
    /// The width notes wrap to.
    note_width: usize,
    marks: &'a Marks,
    folding: Folding<'a>,
    files: &'a [ChangedFile],
}

impl Builder<'_> {
    /// Adds a note as wrapped rows, so a long one isn't cut off at the pane edge.
    fn push_note(&self, out: &mut Rows, note: &str) {
        out.rows.extend(wrap(note, self.note_width).into_iter().map(Row::Note));
    }

    /// Adds a card for each run of the group's hunks that share a file section, in the
    /// group's order. `note` goes under the first card.
    fn push_group(&mut self, out: &mut Rows, group: &HunkGroup, note: Option<String>) {
        let mut runs: Vec<Vec<(&str, &Place)>> = Vec::new();
        for id in &group.hunk_ids {
            let Some(place) = self.places.get(id) else {
                continue;
            };
            match runs.last_mut() {
                Some(run) if run[0].1.file == place.file && run[0].1.section == place.section => {
                    run.push((id, place));
                }
                _ => runs.push(vec![(id, place)]),
            }
        }

        let mut note = note;
        for run in runs {
            let (file, section) = (run[0].1.file, run[0].1.section);
            let mut count = LineCount::default();
            for (_, place) in &run {
                count += place.count;
            }
            let hunks: Vec<String> = run.iter().map(|(id, _)| (*id).to_owned()).collect();
            let viewed = self.marks.hunks(&hunks);
            let found = |needle: &[char]| {
                let code = run.iter().filter_map(|(_, place)| place.hunk(self.code));
                search::in_hunks(needle, code)
            };
            let folded = self.folding.folds.folded(&self.files[file].path, &hunks, viewed)
                && !self.folding.search.is_some_and(found);
            out.rows.push(Row::Card { file, section, count, hunks, viewed, folded });
            if folded {
                out.rows.push(Row::Spacer);
                continue;
            }
            if let Some(note) = note.take() {
                self.push_note(out, &note);
            }

            // The old line and ordinal where the last shown hunk ended.
            let mut shown = (1, 0);
            for (id, place) in run {
                let hunk_note = group.notes.iter().find(|note| note.hunk_id == id);
                if let Some(note) = hunk_note {
                    self.push_note(out, &note.body);
                }
                let Some(hunk) = place.hunk(self.code) else {
                    let summary =
                        place.summary.clone().unwrap_or_else(|| "No textual changes.".to_owned());
                    self.push_note(out, &summary);
                    continue;
                };
                let gap = hunk.range.old_start().saturating_sub(shown.0);
                if gap > 0 {
                    // Hunks of other stops sit in a gap that skips an ordinal.
                    out.rows.push(if place.ordinal == shown.1 + 1 {
                        Row::Gap(gap)
                    } else {
                        Row::Skipped(gap)
                    });
                }
                shown = (hunk.range.old_end(), place.ordinal);
                out.hunk_starts.push(out.rows.len());
                for code_line in &hunk.lines {
                    let line = &code_line.line;
                    out.longest_line = out.longest_line.max(width(&sanitize(&line.text)));
                    self.largest =
                        [line.old, line.new].into_iter().flatten().fold(self.largest, u32::max);
                }
                push_lines(&mut out.rows, hunk.lines.clone(), self.style);
            }
            out.rows.push(Row::Spacer);
        }
    }
}

/// One line of the walkthrough sidebar. Lines with an `item` select it when clicked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outline {
    Heading(String),
    Text(String),
    Stop { item: usize, title: String },
    File { item: usize, name: String, count: LineCount },
    Support { item: usize },
}

impl Outline {
    pub fn item(&self) -> Option<usize> {
        match self {
            Outline::Stop { item, .. } | Outline::File { item, .. } | Outline::Support { item } => {
                Some(*item)
            }
            Outline::Heading(_) | Outline::Text(_) => None,
        }
    }
}

/// The name of the first file each stop shows, in stop order, for the next-stop footer.
pub fn first_files(files: &[ChangedFile], walkthrough: &Walkthrough) -> Vec<String> {
    let places = places(files);
    stops(walkthrough)
        .into_iter()
        .map(|(_, stop)| {
            let first = stop.group.hunk_ids.iter().find_map(|id| places.get(id));
            first.map_or_else(String::new, |place| {
                files[place.file].path.rsplit('/').next().unwrap_or_default().to_owned()
            })
        })
        .collect()
}

/// The sidebar: the review focus, then each chapter with its stops and their files,
/// then the support section. Text wraps to `width` cells.
pub fn outline(files: &[ChangedFile], walkthrough: &Walkthrough, width: usize) -> Vec<Outline> {
    let places = places(files);
    let mut lines = vec![Outline::Heading("REVIEW FOCUS".to_owned())];
    lines.extend(wrap(&walkthrough.focus, width).into_iter().map(Outline::Text));
    let mut item = 0;
    for chapter in &walkthrough.chapters {
        lines.push(Outline::Text(String::new()));
        lines.push(Outline::Heading(chapter.title.to_uppercase()));
        for stop in &chapter.stops {
            let title = stop.group.title.clone().unwrap_or_else(|| stop.group.id.clone());
            lines.push(Outline::Stop { item, title });
            // Each file once, in the order the stop shows it, with the lines it shows.
            let mut files_shown: Vec<(usize, LineCount)> = Vec::new();
            for place in stop.group.hunk_ids.iter().filter_map(|id| places.get(id)) {
                match files_shown.iter_mut().find(|(file, _)| *file == place.file) {
                    Some((_, count)) => *count += place.count,
                    None => files_shown.push((place.file, place.count)),
                }
            }
            for (file, count) in files_shown {
                let name = files[file].path.rsplit('/').next().unwrap_or_default().to_owned();
                lines.push(Outline::File { item, name, count });
            }
            item += 1;
        }
    }
    if !walkthrough.support.is_empty() {
        lines.push(Outline::Text(String::new()));
        lines.push(Outline::Heading("SUPPORT".to_owned()));
        lines.push(Outline::Support { item });
    }
    lines
}
