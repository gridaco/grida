//! Terminal ownership and a view that can also draw to a headless backend.

use crate::transcript_links::{Link, Links};
use crate::{App, file_picker::FilePicker, printable, protocol::Turn};
use crossterm::event::{
    DisableBracketedPaste, DisableMouseCapture, EnableBracketedPaste, EnableMouseCapture,
};
use crossterm::execute;
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
use grida_agent::workspace_search::{WorkspaceSearchEntry, WorkspaceSearchKind};
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Paragraph, Wrap};
use ratatui::{Frame, Terminal, backend::CrosstermBackend};
use std::borrow::Cow;
use std::io::{self, Stdout};

const MESSAGE_HEIGHT: u16 = 4;
const FIXED_ROWS: u16 = 5; // Header, minimum transcript, and footer.
const REVIEW_DETAILS: usize = 3;

pub(super) struct Screen {
    terminal: Terminal<CrosstermBackend<Stdout>>,
    hits: Vec<(Rect, Link)>,
    mouse: bool,
}

impl Screen {
    pub(super) fn enter() -> io::Result<Self> {
        let terminal = Terminal::new(CrosstermBackend::new(io::stdout()))?;
        let screen = Self {
            terminal,
            hits: Vec::new(),
            mouse: false,
        };
        enable_raw_mode()?;
        execute!(io::stdout(), EnterAlternateScreen, EnableBracketedPaste)?;
        Ok(screen)
    }
    pub(super) fn draw(&mut self, session: &crate::Session, app: &App) -> io::Result<Rect> {
        let links = if session.coordination && !app.navigation_blocked() {
            app.transcript.links(&session.roots, &session.id)
        } else {
            Links::default()
        };
        self.hits.clear();
        let area = self
            .terminal
            .draw(|frame| render_with_links(frame, &session.id, app, &links, &mut self.hits))?
            .area;
        if self.hits.is_empty() && self.mouse {
            execute!(io::stdout(), DisableMouseCapture)?;
            self.mouse = false;
        } else if !self.hits.is_empty() && !self.mouse {
            execute!(io::stdout(), EnableMouseCapture)?;
            self.mouse = true;
        }
        Ok(area)
    }

    pub(super) fn link_at(&self, col: u16, row: u16) -> Option<Link> {
        self.hits
            .iter()
            .find(|(rect, _)| rect.contains((col, row).into()))
            .map(|(_, link)| link.clone())
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        if self.mouse {
            let _ = execute!(io::stdout(), DisableMouseCapture);
        }
        let _ = execute!(io::stdout(), DisableBracketedPaste, LeaveAlternateScreen);
        let _ = self.terminal.show_cursor();
        let _ = disable_raw_mode();
    }
}

#[cfg(test)]
pub(super) fn render(frame: &mut Frame<'_>, session: &str, app: &App) {
    render_with_links(frame, session, app, &Links::default(), &mut Vec::new());
}

pub(super) fn render_with_links(
    frame: &mut Frame<'_>,
    session: &str,
    app: &App,
    links: &Links,
    clicks: &mut Vec<(Rect, Link)>,
) {
    if app.chats.visible() {
        return app.chats.render(frame, &app.status);
    }
    if let Some(approval) = &app.state.approval
        && app.pending.is_none()
        && !app.acting
        && app
            .state
            .snapshot
            .as_ref()
            .is_some_and(|snapshot| approval.matches(session, snapshot))
    {
        return approval.render(frame);
    }
    let state = &app.state;
    let question = state.question.as_ref().filter(|_| state.question_focused);
    let area = frame.area();
    let pending = review_actions(app);
    let review_count = pending.clone().count();
    let status_height = status_height(area, app, review_count);
    let picker_height = picker_height(area, app);
    let queue_height = if status_height == 0 && picker_height == 0 {
        6
    } else {
        6.min(available_height(area, app) - status_height - picker_height)
    };
    let [header, history, queue, picker, live_status, input, footer] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Min(2),
        Constraint::Length(queue_height),
        Constraint::Length(picker_height),
        Constraint::Length(status_height),
        Constraint::Length(input_height(app)),
        Constraint::Length(2),
    ])
    .areas(frame.area());
    let current = state
        .snapshot
        .as_ref()
        .and_then(|view| view.current.as_ref());
    let status = match current {
        _ if app.archived => "Archived · restore from Chats",
        Some(turn) => turn.disposition.as_str(),
        None if state.snapshot.is_none() => "loading",
        None => "idle",
    };
    frame.render_widget(
        Paragraph::new(format!(
            "{}  {}  ·  {}",
            crate::transcript::one_line(app.chat_title.as_deref().unwrap_or(if app.chats.side {
                "Side chat"
            } else {
                "Grida Agent"
            })),
            printable(session),
            printable(status)
        )),
        header,
    );
    let border = block("Transcript");
    let inner = border.inner(history);
    let document = app.transcript.document(inner.width, links);
    let visible = document.visible(inner, state.scroll, clicks);
    frame.render_widget(Paragraph::new(visible).block(border), history);

    let queue_label = if let Some(snapshot) = &state.snapshot {
        if snapshot.can_resume_queue() {
            "Queue · F5 Resume"
        } else {
            "Queue"
        }
    } else {
        "Queue"
    };
    let rows = state
        .snapshot
        .as_ref()
        .map(|view| {
            let start = state.selected.saturating_sub(3);
            view.queue
                .iter()
                .enumerate()
                .skip(start)
                .take(4)
                .map(|(index, item)| {
                    let prefix = if index == state.selected { "›" } else { " " };
                    let title = item
                        .preview
                        .as_deref()
                        .and_then(|preview| preview.lines().next())
                        .unwrap_or("[Queued input]");
                    let edit = if item.checkoutable { "  F2 Edit" } else { "" };
                    let steer = if item.steerable { "  F3 Steer" } else { "" };
                    format!("{prefix} {}{edit}{steer}", printable(title))
                })
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();
    frame.render_widget(Paragraph::new(rows).block(block(queue_label)), queue);

    if picker_height > 0 {
        render_file_picker(frame, picker, &app.file_picker);
    }
    if let Some(failure) = terminal_failure(app) {
        let skipped = failure
            .line_count(live_status.width)
            .saturating_sub(live_status.height.into());
        let skipped = u16::try_from(skipped).unwrap_or(u16::MAX);
        frame.render_widget(failure.scroll((skipped, 0)), live_status);
    } else if status_height > 0 {
        let heading = if review_count == 1 {
            "Reviewing approval request".to_owned()
        } else if review_count > 1 {
            format!("Reviewing {review_count} approval requests")
        } else if let Some(retry) = state.provider_retry() {
            format!(
                "Reconnecting to the provider… {}/{}",
                retry.attempt, retry.max_attempts
            )
        } else {
            "Working".to_owned()
        };
        let mut lines = vec![Line::from(heading)];
        let dim = Style::default().add_modifier(Modifier::DIM);
        let overflow = review_count.saturating_sub(REVIEW_DETAILS);
        lines.extend(
            pending
                .take(REVIEW_DETAILS)
                .map(|action| Line::styled(format!("  {action}"), dim)),
        );
        if overflow > 0 {
            lines.push(Line::styled(format!("  +{overflow} more"), dim));
        }
        frame.render_widget(Paragraph::new(lines), live_status);
    }

    let (title, text) = if let Some(question) = question {
        let item = question.current();
        let mut text = format!("{}\n", item.question);
        for (index, option) in item.options.iter().enumerate() {
            text.push_str(&format!("{}. {}\n", index + 1, option.label));
        }
        text.push_str(&format!("> {}", question.text));
        (
            format!(
                "Question {} of {} · F6 Skip",
                question.index + 1,
                question.items.len()
            ),
            text,
        )
    } else if let Some(edit) = &state.edit {
        (
            format!(
                "Edit queued message · {} retained attachment(s) · F4 Restore",
                edit.attachments
            ),
            edit.text.clone(),
        )
    } else if state
        .snapshot
        .as_ref()
        .is_some_and(|view| view.queue_checkout.is_some())
    {
        (
            "Opening queue edit · F4 Restore".into(),
            state.ordinary.clone(),
        )
    } else {
        ("Message".into(), state.ordinary.clone())
    };
    frame.render_widget(
        Paragraph::new(printable(&text))
            .block(Block::default().borders(Borders::ALL).title(title))
            .wrap(Wrap { trim: false }),
        input,
    );
    let shortcuts = if picker_height > 0 {
        "↑/↓ Select · Tab/Enter Insert · Esc Dismiss"
    } else if app.acting || app.awaiting_compaction_snapshot {
        "F8 Refresh · Ctrl+C Quit"
    } else if app.pending.is_some() && app.archived {
        "F9 Restore this chat · Ctrl+C Quit"
    } else if app.pending.is_some() {
        "F7 Retry · F8 Refresh · Ctrl+C Quit"
    } else if state.question_focused {
        "Enter Answer · Tab Focus message · F6 Skip"
    } else if state.question.is_some() && state.edit.is_some() {
        "Enter Save · Tab Focus question · F4 Restore"
    } else if state.question.is_some() {
        "Enter Queue · Tab Focus question · Ctrl+C Quit"
    } else if state.edit.is_some() {
        "Enter Save · F4 Restore · Ctrl+C Quit"
    } else if let Some(view) = &state.snapshot {
        if view.queue_checkout.is_some() {
            "F4 Restore · F8 Refresh · Ctrl+C Quit"
        } else if state.ordinary.trim() == "/compact" {
            if view.busy() {
                "Compaction requires an idle chat · Ctrl+C Quit"
            } else {
                "Enter Compact · Ctrl+C Quit"
            }
        } else if view.steer_target().is_some() {
            "Enter Steer · Tab Queue · F8 Refresh · Ctrl+C Quit"
        } else if view.busy() {
            "Enter/Tab Queue · F8 Refresh · Ctrl+C Quit"
        } else {
            "Enter/Tab Send · F8 Refresh · Ctrl+C Quit"
        }
    } else {
        "F8 Refresh · Ctrl+C Quit"
    };
    let recover = if !app.acting
        && !app.awaiting_compaction_snapshot
        && app.pending.is_none()
        && state.can_switch_drafts()
    {
        "F7 Switch drafts · "
    } else {
        ""
    };
    frame.render_widget(
        Paragraph::new(format!(
            "{}\n{recover}{shortcuts}",
            if app.status.is_empty() && !app.navigation_blocked() {
                if links.entries.is_empty() {
                    app.chats.shortcuts().to_owned()
                } else {
                    format!("F1 Links · {}", app.chats.shortcuts())
                }
            } else {
                printable(&app.status)
            }
        )),
        footer,
    );
}

fn block(title: &str) -> Block<'_> {
    Block::default().borders(Borders::ALL).title(title)
}

fn input_height(app: &App) -> u16 {
    if app.state.question_focused && app.state.question.is_some() {
        9
    } else {
        MESSAGE_HEIGHT
    }
}

fn available_height(area: Rect, app: &App) -> u16 {
    area.height.saturating_sub(input_height(app) + FIXED_ROWS)
}

fn running_turn(app: &App) -> Option<&Turn> {
    app.state
        .snapshot
        .as_ref()
        .and_then(|view| view.current.as_ref())
        .filter(|turn| turn.disposition == "running" && !turn.paused && !turn.cancelled)
}

fn review_actions(app: &App) -> impl Iterator<Item = &str> + Clone {
    app.transcript
        .reviewing(running_turn(app).map(|turn| turn.turn_id.as_str()))
}

fn terminal_failure(app: &App) -> Option<Paragraph<'static>> {
    app.state
        .terminal_failure_text()
        .map(|text| Paragraph::new(printable(text)).wrap(Wrap { trim: false }))
}

fn status_height(area: Rect, app: &App, count: usize) -> u16 {
    let lines = if let Some(failure) = terminal_failure(app) {
        failure.line_count(area.width)
    } else if count == 0 {
        usize::from(running_turn(app).is_some_and(|turn| !turn.input_needed))
    } else {
        1 + count.min(REVIEW_DETAILS) + usize::from(count > REVIEW_DETAILS)
    };
    available_height(area, app).min(u16::try_from(lines).unwrap_or(u16::MAX))
}

pub(super) fn picker_height(area: Rect, app: &App) -> u16 {
    if area.width < 3 {
        return 0;
    }
    // The picker is available only in the message and queue-edit composers.
    app.file_picker
        .height()
        .min(available_height(area, app) - status_height(area, app, review_actions(app).count()))
}

fn render_file_picker(frame: &mut Frame<'_>, area: Rect, picker: &FilePicker) {
    let dim = Style::default().add_modifier(Modifier::DIM);
    let mut rows: Vec<_> = picker
        .visible_paths(area.height)
        .map(|(path, selected)| {
            let (name, _) = path.parts();
            let label = if path.kind == WorkspaceSearchKind::Directory {
                format!("{name}/")
            } else {
                name.to_owned()
            };
            let prefix = if selected { "› " } else { "  " };
            let style = if selected {
                Style::default().add_modifier(Modifier::BOLD)
            } else {
                Style::default()
            };
            let label = Span::styled(label, style);
            let available = usize::from(area.width).saturating_sub(label.width() + 4);
            Line::from(vec![
                Span::styled(prefix, style),
                label,
                Span::styled(format!("  {}", parent_label(picker, path, available)), dim),
            ])
        })
        .collect();
    if rows.is_empty() {
        rows.push(Line::styled("  Searching workspace…", dim));
    }
    frame.render_widget(Paragraph::new(rows), area);
}

fn parent_label<'a>(
    picker: &FilePicker,
    path: &'a WorkspaceSearchEntry,
    width: usize,
) -> Cow<'a, str> {
    let (name, parent) = path.parts();
    let label = elide_parent(parent, width);
    if width < 3 || label == parent {
        return label;
    }
    // If clipping would make two rows identical, spend the space on their
    // differing parent segments instead of repeating the shared suffix.
    let shared_suffix = picker
        .visible_paths(picker.height())
        .filter_map(|(other, _)| {
            let (other_name, other_parent) = other.parts();
            (other_name == name
                && other.kind == path.kind
                && other_parent != parent
                && elide_parent(other_parent, width) == label)
                .then(|| {
                    parent
                        .chars()
                        .rev()
                        .zip(other_parent.chars().rev())
                        .take_while(|(left, right)| left == right)
                        .map(|(character, _)| character.len_utf8())
                        .sum::<usize>()
                })
        })
        .min()
        .unwrap_or(0);
    if shared_suffix == 0 {
        return label;
    }
    let different = &parent[..parent.len() - shared_suffix];
    format!("{}…", elide_parent(different, width - 1)).into()
}

fn elide_parent(parent: &str, width: usize) -> Cow<'_, str> {
    let span = Span::raw(parent);
    if span.width() <= width {
        return parent.into();
    }
    if width == 0 {
        return "".into();
    }
    // Keep the end of the parent visible on narrow screens, especially the nearest directory.
    let mut remaining = width - 1;
    let mut start = parent.len();
    let graphemes: Vec<_> = span.styled_graphemes(Style::default()).collect();
    for grapheme in graphemes.into_iter().rev() {
        let columns = Span::raw(grapheme.symbol).width();
        if columns > remaining {
            break;
        }
        remaining -= columns;
        start -= grapheme.symbol.len();
    }
    format!("…{}", &parent[start..]).into()
}
