//! Draws the review: a top bar, the file sidebar, the diff, and a key hint line.

use std::ops::Range;
use std::sync::Arc;

use codiff_core::hunks::LineKind;
use codiff_core::repo::{FileStatus, SectionKind};
use codiff_core::summary::LineCount;
use codiff_core::walkthrough::Importance;
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Position, Rect};
use ratatui::style::{Color, Modifier, Style, Stylize};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph};

use super::app::{App, Focus, Status, View};
use super::comments::{CARD_BAR, CommentRef, card_cells};
use super::keys::Action;
use super::narrative::{self, Outline};
use crate::agent::Progress;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

use super::highlight::{LineColors, Palette};
use super::markdown::Part;
use super::rows::{CardLine, CodeLine, DiffStyle, Row, card_title, file_title, side_cells};
use super::search::{Found, Search};
use super::text::{break_lines, fit, keep_end, shown, width};
use super::tree::Entry;

const SIDEBAR_WIDTH: u16 = 34;
const CHECKBOX_CELLS: u16 = 10;
const CHECKBOX_GAP: &str = "  ";

/// Whether the cell `from_right` cells from a header's right end, counting from 1, is on
/// its checkbox.
pub fn on_checkbox(from_right: u16) -> bool {
    (1..=CHECKBOX_CELLS).contains(&from_right)
}

pub fn draw(frame: &mut Frame, app: &mut App) {
    // A terminal with no room, such as a pane squeezed shut, gets nothing until it has some.
    if frame.area().is_empty() {
        app.links.clear();
        return;
    }
    if let Some(browser) = &app.browser {
        app.links.clear();
        browser.draw(frame, &app.palette);
        return;
    }
    let walkthrough = app.view == View::Walkthrough;
    let [top, stepper, body, bottom] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Length(u16::from(walkthrough)),
        Constraint::Fill(1),
        Constraint::Length(1),
    ])
    .areas(frame.area());
    let sidebar_width = match app.sidebar_hidden {
        true => 0,
        false => SIDEBAR_WIDTH.min(body.width / 3),
    };
    let [sidebar, main] =
        Layout::horizontal([Constraint::Length(sidebar_width), Constraint::Fill(1)]).areas(body);
    let [diff, next] =
        Layout::vertical([Constraint::Fill(1), Constraint::Length(u16::from(walkthrough))])
            .areas(main);

    app.rewrap(diff.width);
    draw_top_bar(frame, app, top);
    if walkthrough {
        draw_stepper(frame, app, stepper);
        draw_next(frame, app, next);
    }
    if app.sidebar_hidden {
        app.files_area = Rect::default();
    } else {
        draw_sidebar(frame, app, sidebar);
    }
    app.diff_area = diff;
    // A resize or a style switch can shrink how far the code may scroll.
    app.scroll_x = app.scroll_x.min(app.max_scroll_x());
    app.scroll =
        app.scroll.min(app.rows.rows.len().saturating_sub(usize::from(diff.height).max(1)));
    app.reveal_cursor();
    let input = input_cursor(app);
    // The cursor of the text being written stays in sight.
    if let Some((row, ..)) = input {
        app.reveal_row(row);
    }
    draw_diff(frame, app, diff);
    // A box over the diff leaves nothing beneath it to click.
    let covered =
        app.show_help || app.chooser.is_some() || (app.composer.is_some() && input.is_none());
    app.links = match covered {
        true => Vec::new(),
        false => shown_links(app, diff),
    };
    match input {
        Some(cursor) => {
            draw_composer_hints(frame, app, bottom);
            put_input_cursor(frame, app, diff, cursor);
        }
        None => match &app.search {
            Some(search) => draw_search(frame, search, bottom, &app.palette),
            None => draw_hints(frame, app, bottom),
        },
    }
    if app.show_help {
        draw_help(frame, app);
    }
    if input.is_none() {
        draw_summary_box(frame, app, bottom);
    }
    if let Some(chooser) = &app.chooser {
        let options: Vec<String> =
            chooser.options.iter().map(|(key, _, label)| format!("{key} {label}")).collect();
        let area = Rect { y: bottom.y.saturating_sub(3), height: 3, ..bottom };
        frame.render_widget(Clear, area);
        frame.render_widget(
            Paragraph::new(format!(" {} · esc cancels", options.join(" · ")))
                .block(Block::bordered().title(format!(" {} ", chooser.title))),
            area,
        );
    }
}

/// Text on screen that links somewhere: its first cell, how many cells it takes, and
/// where it goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShownLink {
    pub x: u16,
    pub y: u16,
    pub width: u16,
    pub to: Arc<str>,
}

/// Where the half a card shows in starts, within a diff `cells` wide.
fn half_start(cells: usize, old_side: Option<bool>) -> usize {
    match old_side {
        Some(false) => side_cells(cells, Some(true)) + 1,
        _ => 0,
    }
}

/// The links in the cards on screen, which the event loop makes the terminal open.
fn shown_links(app: &App, area: Rect) -> Vec<ShownLink> {
    let cells = usize::from(area.width);
    let skip = usize::from(app.sticky().is_some());
    let mut links = Vec::new();
    for (offset, row) in
        app.rows.rows[app.scroll..].iter().enumerate().take(usize::from(area.height)).skip(skip)
    {
        for card in row.card_lines() {
            let Row::Comment { kind: CardLine::Text(parts), old_side, .. } = card else {
                continue;
            };
            let start = half_start(cells, *old_side);
            let end = start + side_cells(cells, *old_side);
            let mut x = start + width(CARD_BAR);
            for part in parts {
                let shown = width(&part.text).min(end.saturating_sub(x));
                if let Some(to) = &part.look.link
                    && shown > 0
                {
                    links.push(ShownLink {
                        x: area.x + u16::try_from(x).unwrap_or(u16::MAX),
                        y: area.y + u16::try_from(offset).unwrap_or(u16::MAX),
                        width: u16::try_from(shown).unwrap_or(u16::MAX),
                        to: to.clone(),
                    });
                }
                x += shown;
            }
        }
    }
    links
}

/// Where the cursor of the text being written under its line goes: its row, the cells
/// into the card's text, and the side of the card. The text up to the cursor breaks into
/// lines as the whole of it does, since it breaks at any character.
fn input_cursor(app: &App) -> Option<(usize, usize, Option<bool>)> {
    let composer = app.composer.as_ref()?;
    // The card starts with its author, below a gap from any card above it.
    let (author, old_side) = app.rows.rows.iter().enumerate().find_map(|(at, row)| {
        row.card_lines().find_map(|card| match card {
            Row::Comment {
                reference: CommentRef::Input, kind: CardLine::Author, old_side, ..
            } => Some((at, *old_side)),
            _ => None,
        })
    })?;
    let (before, after) = composer.text.split_at(composer.cursor);
    let cells = card_cells(app.rows.wrap_width, old_side);
    let mut lines = break_lines(before, cells);
    // A full line ends in an empty one for the next character, but a line break that comes
    // next starts that line itself, so the cursor stays at the end of the full one.
    let full = !before.is_empty() && !before.ends_with('\n');
    if full && after.starts_with('\n') && lines.last().is_some_and(String::is_empty) {
        lines.pop();
    }
    let column = width(lines.last().map_or("", String::as_str));
    // A character too wide for what is left of the line starts the next one, as the card
    // draws it, so the cursor goes there with it.
    if let Some(next) = after.graphemes(true).next()
        && next != "\n"
        && column > 0
        && column + width(next) > cells
    {
        return Some((author + lines.len() + 1, 0, old_side));
    }
    Some((author + lines.len(), column, old_side))
}

/// What the text being written under its line is for, and its keys, in the bottom bar.
fn draw_composer_hints(frame: &mut Frame, app: &App, area: Rect) {
    let Some(composer) = &app.composer else {
        return;
    };
    let notice = app.notice.as_ref().map(|notice| format!(" {notice} ·")).unwrap_or_default();
    let hints = format!("{notice} {} · enter · shift+enter new line · esc cancels", composer.title);
    frame.render_widget(
        Paragraph::new(fit(&hints, usize::from(area.width))).style(app.palette.bar()),
        area,
    );
}

fn put_input_cursor(
    frame: &mut Frame,
    app: &App,
    area: Rect,
    (row, column, old_side): (usize, usize, Option<bool>),
) {
    if !(app.scroll..app.scroll + usize::from(area.height)).contains(&row) {
        return;
    }
    let cells = usize::from(area.width);
    let from = half_start(cells, old_side);
    let x = (width(CARD_BAR) + column).min(side_cells(cells, old_side).saturating_sub(1));
    frame.set_cursor_position(Position::new(
        area.x + u16::try_from(from + x).unwrap_or(u16::MAX),
        area.y + u16::try_from(row - app.scroll).unwrap_or(u16::MAX),
    ));
}

/// A review's summary being written, in a box over the bottom of the screen.
fn draw_summary_box(frame: &mut Frame, app: &App, bottom: Rect) {
    let Some(composer) = &app.composer else {
        return;
    };
    let area = Rect { y: bottom.y.saturating_sub(3), height: 3, ..bottom };
    let title = format!(" {} · enter · esc cancels ", composer.title);
    let room = usize::from(area.width.saturating_sub(3));
    // The text before the cursor keeps its end in sight, with room for the character after
    // it, which Delete takes, and the rest follows as it fits.
    let (before, after) = composer.text.split_at(composer.cursor);
    let after = after.replace('\n', "⏎");
    let next = after.graphemes(true).next().map_or(1, |next| width(next).max(1));
    let before = keep_end(&before.replace('\n', "⏎"), room.saturating_sub(next));
    let after = fit(&after, room.saturating_sub(width(&before)));
    frame.render_widget(Clear, area);
    frame.render_widget(
        Paragraph::new(format!("{before}{after}")).block(Block::bordered().title(title)),
        area,
    );
    let cursor = area.x + 1 + u16::try_from(width(&before)).unwrap_or(u16::MAX);
    frame
        .set_cursor_position(Position::new(cursor.min(area.right().saturating_sub(2)), area.y + 1));
}

fn draw_top_bar(frame: &mut Frame, app: &App, area: Rect) {
    let root = app.state.root.to_string_lossy();
    let home = std::env::var("HOME").unwrap_or_default();
    let root = match root.strip_prefix(&home) {
        Some(rest) if !home.is_empty() => format!("~{rest}"),
        _ => root.into_owned(),
    };
    let mut style = match app.style {
        DiffStyle::Split => "split",
        DiffStyle::Unified => "unified",
    }
    .to_owned();
    if app.scroll_x > 0 {
        style.push_str(&format!(" →{}", app.scroll_x));
    }
    if app.view == View::Walkthrough {
        style = format!("walkthrough · {style}");
    }
    // The label shows in full when it can, and a long path gives up its start first. A
    // label too long even then, such as a pull request's title, ends in an ellipsis.
    let room = usize::from(area.width).saturating_sub(width(&style) + 2);
    let root = keep_end(&root, room.saturating_sub(width(&app.label) + 7));
    let prefix = clip(&format!(" {root}  ·  "), room);
    let cells = room.saturating_sub(width(&prefix));
    let label = if width(&app.label) < cells {
        fit(&app.label, cells)
    } else {
        clip(&format!("{}… ", fit(&app.label, cells.saturating_sub(2))), cells)
    };
    let line = Line::from(vec![
        Span::raw(prefix).fg(app.palette.muted),
        Span::raw(label).bold(),
        Span::raw(format!("{style}  ")).fg(app.palette.muted),
    ]);
    frame.render_widget(Paragraph::new(line).style(app.palette.bar()), area);
}

/// `text` cut to at most `cells` terminal cells, without the padding [`fit`] adds, so
/// what follows it on the line still shows.
fn clip(text: &str, cells: usize) -> String {
    fit(text, cells.min(width(text)))
}

/// The search at the bottom, with which of its matches is current out of how many, as
/// Codiff counts them.
fn draw_search(frame: &mut Frame, search: &Search, area: Rect, palette: &Palette) {
    let count = match (search.is_blank(), search.found.len()) {
        (true, _) => String::new(),
        (false, 0) => "  0/0".to_owned(),
        (false, total) => format!("  {}/{total}", search.current + 1),
    };
    let label = " Find in diffs: ";
    let keys = "  enter next · shift+enter previous · esc closes";
    let room =
        usize::from(area.width).saturating_sub(width(label) + width(&count) + width(keys) + 1);
    let query = keep_end(&search.query, room);
    let line = format!("{label}{query}{count}{keys}");
    frame.render_widget(
        Paragraph::new(fit(&line, usize::from(area.width))).style(palette.bar()),
        area,
    );
    let x = u16::try_from(width(label) + width(&query)).unwrap_or(u16::MAX);
    frame.set_cursor_position(Position::new(area.x + x.min(area.width.saturating_sub(1)), area.y));
}

fn draw_sidebar(frame: &mut Frame, app: &mut App, area: Rect) {
    let block = Block::new().borders(Borders::RIGHT).border_style(Style::new().dim());
    let inner = block.inner(area);
    frame.render_widget(block, area);
    let [list, totals] =
        Layout::vertical([Constraint::Fill(1), Constraint::Length(5)]).areas(inner);
    app.files_area = list;

    let width = usize::from(list.width);
    if app.view == View::Walkthrough && app.outline_width != list.width {
        if let Some(walkthrough) = &app.walkthrough {
            app.outline =
                narrative::outline(&app.state.files, walkthrough, width.saturating_sub(1));
        }
        app.outline_width = list.width;
    }

    // Bring the selected item into view after it changes.
    let height = usize::from(list.height).max(1);
    let (entries, selected_entry) = match app.view {
        View::Tree => (
            app.tree.len(),
            app.tree.iter().position(|entry| matches!(entry, Entry::File { index, .. } if *index == app.selected)),
        ),
        View::Walkthrough => (
            app.outline.len(),
            app.outline.iter().position(|line| {
                matches!(line, Outline::Stop { item, .. } | Outline::Support { item } if *item == app.selected)
            }),
        ),
    };
    if let Some(entry) = selected_entry
        && app.reveal_selection
    {
        app.tree_scroll = app.tree_scroll.clamp(entry.saturating_sub(height - 1), entry);
    }
    app.reveal_selection = false;
    app.tree_scroll = app.tree_scroll.min(entries.saturating_sub(height));

    let highlight = |line: Line<'static>, selected: bool| match (selected, app.focus) {
        (true, Focus::Files) => line.patch_style(app.palette.selected()).bold(),
        (true, Focus::Diff) => line.bold(),
        _ => line,
    };
    let lines: Vec<Line> = match app.view {
        View::Tree => app
            .tree
            .iter()
            .skip(app.tree_scroll)
            .take(height)
            .map(|entry| match entry {
                Entry::Directory { name, depth } => {
                    Line::from(fit(&format!("{}{name}", "  ".repeat(*depth)), width)).dim()
                }
                Entry::File { index, name, depth } => {
                    let file = &app.state.files[*index];
                    let viewed = app.marks.files[*index];
                    let status = if viewed { '✓' } else { status_letter(file.status) };
                    let label = format!("{}{status} {name}", "  ".repeat(*depth));
                    let line = with_counts(&label, app.counts[*index], width, &app.palette);
                    highlight(if viewed { line.dim() } else { line }, *index == app.selected)
                }
            })
            .collect(),
        View::Walkthrough => app
            .outline
            .iter()
            .skip(app.tree_scroll)
            .take(height)
            .map(|line| match line {
                Outline::Heading(text) => Line::from(fit(text, width)).bold().dim(),
                Outline::Text(text) => Line::from(fit(text, width)),
                Outline::Stop { item, title } => {
                    let label = format!("{}{} {title}", visited_mark(app, *item), item + 1);
                    highlight(Line::from(fit(&label, width)), *item == app.selected)
                }
                Outline::File { name, count, .. } => {
                    with_counts(&format!("    {name}"), *count, width, &app.palette).dim()
                }
                Outline::Support { item } => {
                    let label =
                        format!("{}{} Supporting changes", visited_mark(app, *item), item + 1);
                    highlight(Line::from(fit(&label, width)), *item == app.selected)
                }
            })
            .collect(),
    };
    frame.render_widget(Paragraph::new(lines), list);

    let names = ["Prod", "Tests", "Other", "Total"];
    let mut summary = vec![Line::from("")];
    for (name, count) in names.iter().zip(app.totals) {
        let mut line = Line::from(format!("{name:<6}")).dim();
        line.spans.extend(counts(count, &app.palette).spans);
        summary.push(line);
    }
    frame.render_widget(Paragraph::new(summary), totals);
}

fn draw_diff(frame: &mut Frame, app: &App, area: Rect) {
    frame.buffer_mut().set_style(area, app.palette.code);
    if app.state.files.is_empty() && app.rows.rows.is_empty() {
        frame.render_widget(Paragraph::new("  No changes to review.").dim(), area);
        return;
    }
    if app.rows.rows.is_empty() {
        let empty = match app.search {
            Some(_) => "  No matches in diffs",
            None => "  No matching files",
        };
        frame.render_widget(Paragraph::new(empty).dim(), area);
        return;
    }
    let width = usize::from(area.width);
    let mut lines: Vec<Line> = app.rows.rows[app.scroll..]
        .iter()
        .enumerate()
        .take(usize::from(area.height))
        .map(|(offset, row)| {
            let found: Vec<(&Found, bool)> =
                app.search.iter().flat_map(|search| search.on_row(app.scroll + offset)).collect();
            row_line(app, row, width, &found)
        })
        .collect();
    if let (Some(header), Some(top)) = (app.sticky(), lines.first_mut()) {
        *top = row_line(app, &app.rows.rows[header], width, &[]);
    }
    frame.render_widget(Paragraph::new(lines), area);
    draw_cursor(frame, app, area);
}

/// One diff row drawn `width` cells wide.
fn row_line(app: &App, row: &Row, width: usize, found: &[(&Found, bool)]) -> Line<'static> {
    match row {
        Row::File(index) => file_header(app, *index, width, &on_side(found, None)),
        Row::Section(kind) => {
            let label = match kind {
                SectionKind::Commit => "Committed",
                SectionKind::PullRequest => "Pull request",
                SectionKind::Staged => "Staged",
                SectionKind::Unstaged => "Unstaged",
            };
            Line::from(format!("  {label}")).italic().dim()
        }
        Row::Gap(count) => {
            let unit = if *count == 1 { "line" } else { "lines" };
            Line::from(fit(&format!("  ⋯ {count} unmodified {unit}"), width)).dim()
        }
        Row::Line(line) => unified_line(app, line, width, &on_side(found, None)),
        Row::Pair(left, right) => {
            let half = width.saturating_sub(1) / 2;
            let mut spans = split_side(app, left.as_ref(), half, true, &on_side(found, Some(true)));
            spans.push(Span::raw("│").dim());
            spans.extend(split_side(
                app,
                right.as_ref(),
                width - half - 1,
                false,
                &on_side(found, Some(false)),
            ));
            Line::from(spans)
        }
        Row::Note(text) => Line::from(fit(&format!("  {text}"), width)).italic().dim(),
        Row::Spacer => Line::from(""),
        Row::StopTitle(index) => stop_title(app, *index, width),
        Row::SupportTitle => Line::from(fit(" Support", width)).bold(),
        Row::Prose(text) => prose(text, &on_side(found, None), &app.palette),
        Row::Card { file, section, count, viewed, folded, .. } => card_header(
            app,
            *file,
            *section,
            *count,
            (*viewed, *folded),
            width,
            &on_side(found, None),
        ),
        Row::Comment { old_side, .. } => {
            let card = card_half(row, side_cells(width, *old_side));
            let blank = Span::raw(" ".repeat(side_cells(width, Some(true))));
            let divider = Span::raw("│").dim();
            Line::from(match old_side {
                None => card,
                Some(true) => [card, vec![divider]].concat(),
                Some(false) => [vec![blank, divider], card].concat(),
            })
        }
        Row::Beside(pair) => {
            let left = card_half(&pair.0, side_cells(width, Some(true)));
            let right = card_half(&pair.1, side_cells(width, Some(false)));
            Line::from([left, vec![Span::raw("│").dim()], right].concat())
        }
        Row::Skipped(count) => {
            let unit = if *count == 1 { "line" } else { "lines" };
            Line::from(fit(&format!("  ⋯ {count} {unit} outside this stop"), width)).dim()
        }
    }
}

/// A card's line `cells` cells wide, with its look on each span so it can sit beside
/// another half.
fn card_half(row: &Row, cells: usize) -> Vec<Span<'static>> {
    let blank = |cells: usize| Span::raw(" ".repeat(cells));
    let Row::Comment { reference, text, kind, .. } = row else {
        return vec![blank(cells)];
    };
    if *kind == CardLine::Gap {
        return vec![blank(cells)];
    }
    let agent = matches!(reference, CommentRef::Answer(_))
        && !matches!(kind, CardLine::Author | CardLine::Question);
    let bar = Span::raw(CARD_BAR);
    let bar = match reference {
        CommentRef::Draft(_) => bar.yellow(),
        _ if agent => bar.cyan(),
        _ => bar.dim(),
    };
    let room = cells.saturating_sub(width(CARD_BAR));
    let plain = || Span::raw(fit(text, room).trim_end().to_owned());
    let mut spans = vec![bar];
    match kind {
        CardLine::Author if matches!(reference, CommentRef::Draft(_)) => {
            spans.push(plain().bold().yellow())
        }
        CardLine::Author => spans.push(plain().bold()),
        CardLine::Agent => spans.push(plain().bold().cyan()),
        CardLine::Text(parts) => spans.extend(parts.iter().map(answer_span)),
        CardLine::Code => spans.push(plain().cyan()),
        CardLine::Failed => spans.push(plain().red()),
        CardLine::Waiting => spans.push(plain().dim()),
        CardLine::Question | CardLine::Input | CardLine::Gap => spans.push(plain()),
    }
    let used: usize = spans.iter().map(Span::width).sum();
    spans.push(blank(cells.saturating_sub(used)));
    spans
}

/// Tint the line-number gutter on the cursor's side, keeping the code's syntax and
/// diff colors visible. Rows without numbers get a single marked cell.
fn draw_cursor(frame: &mut Frame, app: &App, area: Rect) {
    let Some(offset) =
        app.cursor.checked_sub(app.scroll).filter(|offset| *offset < usize::from(area.height))
    else {
        return;
    };
    let y = area.y + offset as u16;
    let numbers = app.rows.number_width as u16;
    let right = area.x + area.width.saturating_sub(1) / 2 + 1;
    let (from, cells) = match app.rows.rows.get(app.cursor) {
        Some(Row::Line(_)) => (area.x, 2 * numbers + 1),
        Some(Row::Pair(..)) if app.cursor_old => (area.x, numbers),
        Some(Row::Pair(..)) => (right, numbers),
        row => {
            let on_right = match row {
                Some(Row::Comment { old_side, .. }) => *old_side == Some(false),
                Some(Row::Beside(_)) => !app.cursor_old,
                _ => false,
            };
            let x = match on_right {
                true => right.min(area.right().saturating_sub(1)),
                false => area.x,
            };
            let cell = &mut frame.buffer_mut()[(x, y)];
            if cell.symbol() == " " {
                cell.set_symbol("▌");
            }
            cell.set_style(app.palette.selected().fg(app.palette.focus).bold());
            return;
        }
    };
    let buffer = frame.buffer_mut();
    for x in from..from.saturating_add(cells).min(area.right()) {
        buffer[(x, y)].set_style(app.palette.selected().fg(app.palette.focus).bold());
    }
}

/// A stop's number and title, with a badge for critical or context stops.
fn stop_title(app: &App, index: usize, width: usize) -> Line<'static> {
    let Some((_, stop)) = app
        .walkthrough
        .as_ref()
        .and_then(|walkthrough| narrative::stops(walkthrough).get(index).copied())
    else {
        return Line::from("");
    };
    let title = stop.group.title.clone().unwrap_or_else(|| stop.group.id.clone());
    let badge = match stop.importance {
        Importance::Critical => Some(Span::raw("CRITICAL").fg(app.palette.deleted_sign).bold()),
        Importance::Context => Some(Span::raw("CONTEXT").dim()),
        Importance::Normal => None,
    };
    let room = width.saturating_sub(badge.as_ref().map_or(0, |badge| badge.width() + 1));
    let mut line = Line::from(Span::raw(fit(&format!(" {}  {title}", index + 1), room)).bold());
    line.spans.extend(badge);
    line
}

fn answer_span(part: &Part) -> Span<'static> {
    let mut style = Style::new();
    if part.look.code {
        style = style.fg(Color::Cyan);
    }
    if part.look.bold {
        style = style.add_modifier(Modifier::BOLD);
    }
    if part.look.italic {
        style = style.add_modifier(Modifier::ITALIC);
    }
    if part.look.link.is_some() {
        style = style.add_modifier(Modifier::UNDERLINED);
    }
    Span::styled(part.text.clone(), style)
}

/// A line of prose, with `code` in backticks set apart.
fn prose(text: &str, found: &[(Range<usize>, bool)], palette: &Palette) -> Line<'static> {
    let mut spans = vec![Span::raw("   ")];
    let mut start = 0;
    for (index, part) in text.split('`').enumerate() {
        let span = Span::raw(part.to_owned());
        let span = if index % 2 == 1 { span.fg(Color::Cyan) } else { span };
        // The matches within this part, which starts `start` bytes into the text as it
        // shows, without backticks.
        let end = start + part.len();
        let within: Vec<(Range<usize>, bool)> = found
            .iter()
            .filter(|(at, _)| at.start < end && at.end > start)
            .map(|(at, current)| (at.start.max(start) - start..at.end.min(end) - start, *current))
            .collect();
        match within.is_empty() {
            true => spans.push(span),
            false => spans.extend(set_apart(span, &within, palette)),
        }
        start = end;
    }
    Line::from(spans)
}

/// The header of a file's hunks within a stop, naming the section when the file has more.
fn card_header(
    app: &App,
    file: usize,
    section: usize,
    count: LineCount,
    (viewed, folded): (bool, bool),
    width: usize,
    found: &[(Range<usize>, bool)],
) -> Line<'static> {
    let title = card_title(&app.state.files[file], section);
    header(&title, count, (viewed, folded), width, &app.palette, found)
}

/// A file or card header, with its viewed checkbox at the right end after the line counts,
/// where Codiff puts it so that every header has it in the same place.
fn header(
    title: &str,
    count: LineCount,
    (viewed, folded): (bool, bool),
    width: usize,
    palette: &Palette,
    found: &[(Range<usize>, bool)],
) -> Line<'static> {
    let arrow = if folded { "▸" } else { "▾" };
    let checkbox = if viewed { "[✓] Viewed" } else { "[ ] Viewed" };
    let room = width.saturating_sub(CHECKBOX_GAP.len() + usize::from(CHECKBOX_CELLS));
    let mut line = with_counts(&format!("{arrow} {title}"), count, room, palette);
    if !viewed {
        line.spans[0].style = line.spans[0].style.add_modifier(Modifier::BOLD);
    }
    // Matches in the title, which starts after the arrow and its space.
    let shift = arrow.len() + 1;
    let found: Vec<(Range<usize>, bool)> =
        found.iter().map(|(at, current)| (at.start + shift..at.end + shift, *current)).collect();
    let label = line.spans.remove(0);
    for (at, span) in set_apart(label, &found, palette).into_iter().enumerate() {
        line.spans.insert(at, span);
    }
    line.spans.extend([Span::raw(CHECKBOX_GAP), Span::raw(checkbox)]);
    let line = line.bg(palette.header);
    if viewed { line.dim() } else { line }
}

/// `label` cut to leave room for line counts at the right edge.
fn with_counts(label: &str, count: LineCount, width: usize, palette: &Palette) -> Line<'static> {
    let count = counts(count, palette);
    let room = width.saturating_sub(count.width() + 1);
    let mut line = Line::from(vec![Span::raw(fit(label, room)), Span::raw(" ")]);
    line.spans.extend(count.spans);
    line
}

/// A check for walkthrough items already shown, except the selected one.
fn visited_mark(app: &App, item: usize) -> &'static str {
    match app.visited.get(item) {
        Some(true) if item != app.selected => "✓ ",
        _ => "  ",
    }
}

/// The chapters with a node per stop, then the support section. The current node is
/// highlighted and shown ones are checked. When the line is too long it scrolls to keep
/// the current node in view.
fn draw_stepper(frame: &mut Frame, app: &App, area: Rect) {
    let Some(walkthrough) = &app.walkthrough else {
        return;
    };
    let mut spans: Vec<Span<'static>> = vec![Span::raw(" ")];
    let mut current_at = 0;
    let node = |item: usize, spans: &mut Vec<Span<'static>>, current_at: &mut usize| {
        if item == app.selected {
            *current_at = spans.iter().map(Span::width).sum();
            spans.push(Span::styled(format!(" {} ", item + 1), app.palette.selected().bold()));
        } else if app.visited.get(item) == Some(&true) {
            spans.push(Span::raw(" ✓ ").fg(app.palette.added_sign));
        } else {
            spans.push(Span::raw(format!(" {} ", item + 1)).dim());
        }
    };
    let mut item = 0;
    for (index, chapter) in walkthrough.chapters.iter().enumerate() {
        if index > 0 {
            spans.push(Span::raw(" ─ ").dim());
        }
        spans.push(Span::raw(format!("{} ", chapter.title.to_uppercase())).bold());
        for _ in &chapter.stops {
            node(item, &mut spans, &mut current_at);
            item += 1;
        }
    }
    if !walkthrough.support.is_empty() {
        spans.push(Span::raw(" ─ ").dim());
        spans.push(Span::raw("SUPPORT ").bold());
        node(item, &mut spans, &mut current_at);
    }
    let total: usize = spans.iter().map(Span::width).sum();
    let skip = match total > usize::from(area.width) {
        true => current_at
            .saturating_sub(usize::from(area.width) / 2)
            .min(total - usize::from(area.width)),
        false => 0,
    };
    frame.render_widget(Paragraph::new(Line::from(spans)).scroll((0, skip as u16)), area);
}

/// What comes after the selected walkthrough item.
fn draw_next(frame: &mut Frame, app: &App, area: Rect) {
    let Some(walkthrough) = &app.walkthrough else {
        return;
    };
    let stops = narrative::stops(walkthrough);
    let next = app.selected + 1;
    let (text, file) = match stops.get(next) {
        Some((_, stop)) => {
            let title = stop.group.title.clone().unwrap_or_else(|| stop.group.id.clone());
            let file = app.first_files.get(next).cloned().unwrap_or_default();
            (format!(" Next: {title}"), file)
        }
        None if next == stops.len() && !walkthrough.support.is_empty() => {
            (" Next: Support".to_owned(), String::new())
        }
        None => (" End of the walkthrough".to_owned(), String::new()),
    };
    let width = usize::from(area.width);
    let room = width.saturating_sub(super::text::width(&file) + 2);
    let line = Line::from(vec![Span::raw(fit(&text, room)).bold(), Span::raw(file).dim()]);
    frame.render_widget(Paragraph::new(line), area);
}

fn file_header(
    app: &App,
    index: usize,
    width: usize,
    found: &[(Range<usize>, bool)],
) -> Line<'static> {
    let file = &app.state.files[index];
    let viewed = app.marks.files[index];
    let folded = app.folds.folded(&file.path, &[], viewed);
    header(&file_title(file), app.counts[index], (viewed, folded), width, &app.palette, found)
}

fn number(value: Option<u32>, width: usize) -> String {
    value.map_or_else(|| " ".repeat(width), |value| format!("{value:>width$}"))
}

/// The sign and code of a line in exactly `width` cells. Syntax colors sit on the
/// line's background, changed words on a stronger one, and the code is shifted left
/// by `scroll_x` cells. `old_side` picks a context line's old-side colors. The work
/// stops at the right edge, so a very long line costs only what fits on screen.
fn code_spans(
    code: &CodeLine,
    colors: &LineColors,
    palette: &Palette,
    width: usize,
    scroll_x: usize,
    found: &[(Range<usize>, bool)],
) -> Vec<Span<'static>> {
    let (sign, sign_color, line, word) = match code.line.kind {
        LineKind::Added => {
            ('+', Some(palette.added_sign), Some(palette.added_line), Some(palette.added_word))
        }
        LineKind::Deleted => (
            '-',
            Some(palette.deleted_sign),
            Some(palette.deleted_line),
            Some(palette.deleted_word),
        ),
        LineKind::Context => (' ', None, None, None),
    };
    let base = line.map_or(Style::new(), |color| Style::new().bg(color));
    let mut spans: Vec<Span<'static>> = Vec::new();
    let mut push = |text: &str, style: Style| match spans.last_mut() {
        Some(span) if span.style == style => span.content.to_mut().push_str(text),
        _ => spans.push(Span::styled(text.to_owned(), style)),
    };
    let mut used = 0;
    if width > 0 {
        push(sign.encode_utf8(&mut [0; 4]), sign_color.map_or(base, |color| base.fg(color)));
        used = 1;
    }

    // The range lists, the matches among them, are sorted, so each advances once across
    // the line.
    let (mut color_at, mut changed_at, mut found_at) = (0, 0, 0);
    let mut skipped = 0;
    let text = code.line.text.strip_suffix('\r').unwrap_or(&code.line.text);
    'line: for (at, grapheme) in text.grapheme_indices(true) {
        while colors.get(color_at).is_some_and(|(range, _)| range.end <= at) {
            color_at += 1;
        }
        while code.changed.get(changed_at).is_some_and(|range| range.end <= at) {
            changed_at += 1;
        }
        let mut style = base;
        if let Some((range, token)) = colors.get(color_at)
            && range.contains(&at)
        {
            style = style.patch(*token);
        }
        // A match or a change inside joined characters sets all of them apart.
        let ends = at + grapheme.len();
        if let Some(color) = word
            && code.changed.get(changed_at).is_some_and(|range| range.start < ends)
        {
            style = style.bg(color);
        }
        while found.get(found_at).is_some_and(|(range, _)| range.end <= at) {
            found_at += 1;
        }
        if let Some((range, current)) = found.get(found_at)
            && range.start < ends
        {
            style = style.patch(palette.found(*current));
        }
        // Characters joined into one, such as an emoji with a skin tone, show as one. A tab
        // or a control character is one of its own, shown as file content is.
        let mut characters = grapheme.chars();
        let single = characters.next().filter(|_| characters.next().is_none());
        let (shown, count) = single.map_or(([' '; 4], 1), shown);
        for shown in &shown[..count] {
            let mut buffer = [0; 4];
            let piece = match single {
                Some(_) => &*shown.encode_utf8(&mut buffer),
                None => grapheme,
            };
            let cells_wide = piece.width();
            if skipped < scroll_x {
                skipped += cells_wide;
                // A wide character cut in half leaves a space for its visible half.
                if skipped > scroll_x && used < width {
                    push(" ", style);
                    used += 1;
                }
                continue;
            }
            if used + cells_wide > width {
                break 'line;
            }
            push(piece, style);
            used += cells_wide;
        }
    }
    for _ in used..width {
        push(" ", base);
    }
    spans
}

/// `span` with the text in `found` set apart as matches are, the current one most.
fn set_apart(
    span: Span<'static>,
    found: &[(Range<usize>, bool)],
    palette: &Palette,
) -> Vec<Span<'static>> {
    let mut spans = Vec::new();
    let mut from = 0;
    let text = span.content.to_string();
    for (at, current) in found {
        let (start, end) = (at.start.min(text.len()), at.end.min(text.len()));
        if start < from || !text.is_char_boundary(start) || !text.is_char_boundary(end) {
            continue;
        }
        spans.push(Span::styled(text[from..start].to_owned(), span.style));
        spans.push(Span::styled(
            text[start..end].to_owned(),
            span.style.patch(palette.found(*current)),
        ));
        from = end;
    }
    spans.push(Span::styled(text[from..].to_owned(), span.style));
    spans.retain(|span| !span.content.is_empty());
    spans
}

/// The matches on one side of a row, or on both for a unified one.
fn on_side(found: &[(&Found, bool)], old_side: Option<bool>) -> Vec<(Range<usize>, bool)> {
    found
        .iter()
        .filter(|(found, _)| old_side.is_none_or(|old_side| found.old_side == old_side))
        .flat_map(|(found, current)| found.at.iter().map(|at| (at.clone(), *current)))
        .collect()
}

fn unified_line(
    app: &App,
    code: &CodeLine,
    width: usize,
    found: &[(Range<usize>, bool)],
) -> Line<'static> {
    let number_width = app.rows.number_width;
    let gutter =
        format!("{} {} ", number(code.line.old, number_width), number(code.line.new, number_width));
    let room = width.saturating_sub(gutter.len());
    let mut spans = vec![Span::raw(gutter).dim()];
    let colors = app.colors[code.id].side(false);
    spans.extend(code_spans(code, colors, &app.palette, room, app.scroll_x, found));
    Line::from(spans)
}

/// One half of a split row. The old side shows old line numbers, the new side new ones.
fn split_side(
    app: &App,
    code: Option<&CodeLine>,
    width: usize,
    old: bool,
    found: &[(Range<usize>, bool)],
) -> Vec<Span<'static>> {
    let Some(code) = code else {
        return vec![Span::raw(" ".repeat(width))];
    };
    let number_width = app.rows.number_width;
    let gutter =
        format!("{} ", number(if old { code.line.old } else { code.line.new }, number_width));
    let room = width.saturating_sub(gutter.len());
    let mut spans = vec![Span::raw(gutter).dim()];
    let colors = app.colors[code.id].side(old);
    spans.extend(code_spans(code, colors, &app.palette, room, app.scroll_x, found));
    spans
}

fn counts(count: LineCount, palette: &Palette) -> Line<'static> {
    Line::from(vec![
        Span::raw(format!("+{}", count.added)).fg(palette.added_sign),
        Span::raw(" "),
        Span::raw(format!("-{}", count.deleted)).fg(palette.deleted_sign),
    ])
}

fn status_letter(status: FileStatus) -> char {
    match status {
        FileStatus::Added => 'A',
        FileStatus::Untracked => 'U',
        FileStatus::Deleted => 'D',
        FileStatus::Renamed => 'R',
        FileStatus::Conflicted => '!',
        FileStatus::Modified => 'M',
    }
}

fn draw_hints(frame: &mut Frame, app: &App, area: Rect) {
    let walkthrough = if app.view == View::Walkthrough { "tree" } else { "walkthrough" };
    let hints: &[(&[Action], &str)] = match (app.focus, app.view) {
        (Focus::Diff, View::Walkthrough) => &[
            (&[Action::History], "history"),
            (&[Action::PullRequests], "PRs"),
            (&[Action::OpenWalkthrough], walkthrough),
            (&[Action::MoveDown, Action::MoveUp], "move"),
            (&[Action::NextFile, Action::PreviousFile], "stop"),
            (&[Action::NextHunk, Action::PreviousHunk], "hunk"),
            (&[Action::ToggleFocus], "stops"),
            (&[Action::Help], "help"),
            (&[Action::Quit], "quit"),
        ],
        (Focus::Diff, View::Tree) => &[
            (&[Action::History], "history"),
            (&[Action::PullRequests], "PRs"),
            (&[Action::OpenWalkthrough], walkthrough),
            (&[Action::MoveDown, Action::MoveUp], "move"),
            (&[Action::ScrollLeft, Action::ScrollRight], "pan"),
            (&[Action::NextFile, Action::PreviousFile], "file"),
            (&[Action::NextHunk, Action::PreviousHunk], "hunk"),
            (&[Action::SwitchSide], "side"),
            (&[Action::ToggleFocus], "files"),
            (&[Action::Help], "help"),
            (&[Action::Quit], "quit"),
        ],
        (Focus::Files, _) => &[
            (&[Action::History], "history"),
            (&[Action::PullRequests], "PRs"),
            (&[Action::OpenWalkthrough], walkthrough),
            (&[Action::MoveDown, Action::MoveUp], "select"),
            (&[Action::ToggleFocus], "diff"),
            (&[Action::Help], "help"),
            (&[Action::Quit], "quit"),
        ],
    };
    // The change notice comes first because it asks for a key, then a refresh error and
    // the agent's status, and the hints take what room is left.
    let width = usize::from(area.width);
    let mut line = Line::default();
    if app.changed {
        let key = app.keymap.labels(Action::Refresh).first().cloned();
        let notice = match key {
            Some(key) => format!(" Local changes detected: {key} refreshes "),
            None => " Local changes detected ".to_owned(),
        };
        let room = width.saturating_sub(line.width());
        line.push_span(Span::raw(clip(&notice, room)).yellow());
    }
    // The longest wait shows, as the questions are asked in turn.
    if let Some(asked) = app.answers.iter().find(|asked| asked.answer.is_none()) {
        let seconds = asked.started.elapsed().as_secs();
        let status = format!(" Asking {}: {seconds}s ", app.agent);
        let room = width.saturating_sub(line.width());
        line.push_span(Span::raw(clip(&status, room)).yellow());
    }
    if app.refreshing {
        let room = width.saturating_sub(line.width());
        line.push_span(Span::raw(clip(" Refreshing ", room)).yellow());
    }
    if app.sending {
        let room = width.saturating_sub(line.width());
        line.push_span(Span::raw(clip(" Sending to GitHub ", room)).yellow());
    }
    if let Some(error) = &app.send_error {
        let room = width.saturating_sub(line.width());
        line.push_span(Span::raw(clip(&format!(" {error} "), room)).red());
    }
    if let Some(notice) = &app.notice {
        let room = width.saturating_sub(line.width());
        line.push_span(Span::raw(clip(&format!(" {notice} "), room)).yellow());
    }
    if let Some(error) = &app.viewed_error {
        let room = width.saturating_sub(line.width());
        line.push_span(Span::raw(clip(&format!(" {error} "), room)).red());
    }
    if let Some(error) = &app.refresh_error {
        let room = width.saturating_sub(line.width());
        line.push_span(Span::raw(clip(&format!(" {error} "), room)).red());
    }
    // Viewed marks that can't be saved stay only until codiff quits.
    if let Some(problem) = &app.viewed.problem {
        let room = width.saturating_sub(line.width());
        line.push_span(Span::raw(clip(&format!(" {problem} "), room)).red());
    }
    match &app.status {
        Some(Status::Generating { agent, progress, started }) => {
            let doing = match progress {
                Progress::Waiting => "starting",
                Progress::Thinking => "thinking",
                Progress::Writing => "writing",
            };
            let seconds = started.elapsed().as_secs();
            let status = format!(" Writing a walkthrough with {agent}: {doing}, {seconds}s ");
            line.push_span(Span::raw(clip(&status, width.saturating_sub(line.width()))).yellow());
        }
        Some(Status::Failed(error)) => {
            line.push_span(
                Span::raw(clip(&format!(" {error} "), width.saturating_sub(line.width()))).red(),
            );
        }
        None => {}
    }
    // Each hint shows the first key of its actions, and drops out when one is unbound.
    let mut text = String::new();
    let ask: &[(&[Action], &str)] = match app.focus {
        Focus::Diff => &[(&[Action::Ask], "ask")],
        Focus::Files => &[],
    };
    let send: &[(&[Action], &str)] = &[(
        &[Action::SendComments],
        if app.in_rex.is_some() { "send comments" } else { "print comments & quit" },
    )];
    let send = match app.focus == Focus::Diff
        && app.state.pull_request.is_none()
        && app.drafts.written().next().is_some()
    {
        true => send,
        false => &[],
    };
    let (before, after) = hints.split_at(hints.len().saturating_sub(2));
    for (actions, name) in send.iter().chain(before).chain(ask).chain(after) {
        if actions.contains(&Action::OpenWalkthrough)
            && app.walkthrough.is_none()
            && (app.generating() || app.state.files.is_empty())
        {
            continue;
        }
        if actions.contains(&Action::SwitchSide) && app.style != DiffStyle::Split {
            continue;
        }
        let keys: Option<Vec<&str>> = actions
            .iter()
            .map(|action| app.keymap.labels(*action).first().map(String::as_str))
            .collect();
        if let Some(keys) = keys {
            text.push_str(&format!(" {} {name} ", keys.join("/")));
        }
    }
    let room = width.saturating_sub(line.width());
    line.push_span(Span::raw(fit(&text, room)).dim());
    frame.render_widget(Paragraph::new(line), area);
}

fn draw_help(frame: &mut Frame, app: &mut App) {
    let keymap = &app.keymap;
    let mut lines: Vec<Line> = Action::ALL
        .iter()
        .map(|action| {
            let keys = keymap.labels(*action).join(", ");
            let keys = if keys.is_empty() { "(unbound)".to_owned() } else { keys };
            Line::from(vec![
                Span::raw(format!(" {} ", fit(&keys, 20))).bold(),
                Span::raw(action.description()),
            ])
        })
        .collect();
    lines.push(Line::from(vec![
        Span::raw(format!(" {} ", fit("ctrl+c", 20))).bold(),
        Span::raw("quit, always"),
    ]));

    let area = frame.area();
    let height = (lines.len() as u16 + 2).min(area.height);
    let visible = usize::from(height.saturating_sub(2));
    app.help_scroll = app.help_scroll.min(lines.len().saturating_sub(visible));
    let title = if visible < lines.len() {
        let keys: Vec<&str> = [Action::MoveDown, Action::MoveUp]
            .iter()
            .filter_map(|action| keymap.labels(*action).first().map(String::as_str))
            .collect();
        format!(" Keys · {} to scroll ", keys.join("/"))
    } else {
        " Keys ".to_owned()
    };
    let [_, middle, _] =
        Layout::vertical([Constraint::Fill(1), Constraint::Length(height), Constraint::Fill(1)])
            .areas(area);
    let [_, popup, _] =
        Layout::horizontal([Constraint::Fill(1), Constraint::Length(64), Constraint::Fill(1)])
            .areas(middle);
    frame.render_widget(Clear, popup);
    let help = Paragraph::new(lines)
        .block(Block::bordered().title(title))
        .scroll((app.help_scroll as u16, 0));
    frame.render_widget(help, popup);
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use codiff_core::hunks::DiffLine;
    use ratatui::style::Color;

    use super::*;
    use crate::tui::highlight::Mode;

    fn code_line(kind: LineKind, text: &str) -> CodeLine {
        CodeLine {
            line: DiffLine { kind, old: Some(1), new: Some(1), text: text.to_owned() },
            id: 0,
            changed: Vec::new(),
        }
    }

    fn text(spans: &[Span]) -> String {
        spans.iter().map(|span| span.content.as_ref()).collect()
    }

    #[test]
    fn long_lines_cost_only_what_fits() {
        // A minified line: one color range per two characters.
        let line = code_line(LineKind::Added, &"a;".repeat(10_000));
        let colors: LineColors = (0..10_000)
            .map(|token| (token * 2..token * 2 + 2, Style::new().fg(Color::Red)))
            .collect();
        let palette = Palette::new(Mode::Dark);
        let started = Instant::now();
        for _ in 0..20 {
            assert_eq!(text(&code_spans(&line, &colors, &palette, 80, 0, &[])).chars().count(), 80);
            assert_eq!(
                text(&code_spans(&line, &colors, &palette, 80, 19_950, &[])).chars().count(),
                80
            );
        }
        assert!(started.elapsed().as_secs_f64() < 1.0, "took {:?}", started.elapsed());
    }

    #[test]
    fn joined_characters_in_code_take_the_cells_the_terminal_gives_them() {
        let line = code_line(LineKind::Added, "a👍🏽b");
        let palette = Palette::new(Mode::Dark);
        // The sign, then the code padded to the width.
        assert_eq!(text(&code_spans(&line, &Vec::new(), &palette, 8, 0, &[])), "+a👍🏽b   ");
        // Scrolled past the first letter and the thumb, which is the longest line's end.
        assert_eq!(text(&code_spans(&line, &Vec::new(), &palette, 3, 3, &[])), "+b ");
    }

    #[test]
    fn a_match_or_change_inside_joined_characters_sets_them_apart() {
        let family = "👨\u{200d}👩\u{200d}👧";
        let mut line = code_line(LineKind::Added, &format!("a{family}"));
        let woman = 1 + family.find('👩').unwrap();
        let palette = Palette::new(Mode::Dark);
        let shown = |line: &CodeLine, found: &[(Range<usize>, bool)]| {
            let spans = code_spans(line, &Vec::new(), &palette, 6, 0, found);
            spans.into_iter().find(|span| span.content.contains(family)).unwrap().style.bg
        };
        assert_eq!(shown(&line, &[(woman..woman + 4, true)]), palette.search_match.bg);
        line.changed = std::iter::once(woman..woman + 4).collect();
        assert_eq!(shown(&line, &[]), Some(palette.added_word));
    }

    #[test]
    fn long_paths_give_up_their_start() {
        assert_eq!(keep_end("/work/codiff", 20), "/work/codiff");
        assert_eq!(keep_end("/private/var/folders/T/.tmpabc", 10), "…T/.tmpabc");
    }

    #[test]
    fn carriage_returns_inside_a_line_stay_visible() {
        let palette = Palette::new(Mode::Dark);
        let spans =
            code_spans(&code_line(LineKind::Context, "a\rb\r"), &Vec::new(), &palette, 6, 0, &[]);
        assert_eq!(text(&spans), " a·b  ");
    }
}
